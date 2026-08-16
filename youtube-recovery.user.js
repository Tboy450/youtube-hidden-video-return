// ==UserScript==
// @name         YouTube Recent Results Recovery
// @namespace    local.youtube.recovery
// @version      0.1.0
// @description  Adds a fallback recent-results panel when YouTube topic chips or channel recent uploads are missing.
// @match        https://www.youtube.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  const ROOT_ID = "yt-recovery-root";
  const STORAGE_PREFIX = "ytRecovery:";
  const LEGACY_SNAPSHOT_KEY = STORAGE_PREFIX + "seenSnapshots";
  const UI_SNAPSHOT_KEY = STORAGE_PREFIX + "uiSnapshots";
  const SOURCE_SNAPSHOT_KEY = STORAGE_PREFIX + "sourceSnapshots";
  const MISMATCH_KEY = STORAGE_PREFIX + "mismatches";
  const API_BASE = "https://www.googleapis.com/youtube/v3/search";
  const FEED_BASE = "https://www.youtube.com/feeds/videos.xml";
  const MAX_SNAPSHOT_CONTEXTS = 24;
  const MAX_VIDEOS_PER_CONTEXT = 80;
  const MAX_MISMATCH_REPORTS = 30;
  const MIN_CAPTURED_VIDEOS = 3;

  let captureTimer = 0;
  let observerStarted = false;

  const CHIP_PRESETS = [
    { key: "recent", label: "Recent" },
    { key: "music", label: "Music", topicId: "/m/04rlf" },
    { key: "gaming", label: "Gaming", topicId: "/m/0bzvm2" },
    { key: "news", label: "News", videoCategoryId: "25" },
    { key: "sports", label: "Sports", topicId: "/m/06ntj" },
    { key: "learning", label: "Learning", videoCategoryId: "27" },
    { key: "shorts", label: "Shorts", videoDuration: "short" },
  ];

  function getConfig() {
    return {
      apiKey: localStorage.getItem(STORAGE_PREFIX + "apiKey") || "",
      communityApi: localStorage.getItem(STORAGE_PREFIX + "communityApi") || "",
      communitySubmit: localStorage.getItem(STORAGE_PREFIX + "communitySubmit") === "true",
      communitySubmitUi: localStorage.getItem(STORAGE_PREFIX + "communitySubmitUi") === "true",
      region: localStorage.getItem(STORAGE_PREFIX + "region") || "US",
      language: localStorage.getItem(STORAGE_PREFIX + "language") || "en",
      days: Number(localStorage.getItem(STORAGE_PREFIX + "days") || "7") || 7,
    };
  }

  function setConfig(values) {
    for (const [key, value] of Object.entries(values)) {
      localStorage.setItem(STORAGE_PREFIX + key, String(value));
    }
  }

  function cacheKey(kind, data) {
    return STORAGE_PREFIX + kind + ":" + JSON.stringify(data);
  }

  function readCache(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeCache(key, videos) {
    const payload = {
      cachedAt: new Date().toISOString(),
      videos: videos.slice(0, 50),
    };
    try {
      localStorage.setItem(key, JSON.stringify(payload));
    } catch {
      // Ignore quota errors; live recovery still works.
    }
  }

  function readSnapshotStore(storageKey, fallbackKey) {
    try {
      const raw = localStorage.getItem(storageKey) || (fallbackKey ? localStorage.getItem(fallbackKey) : "");
      if (!raw) return { version: 1, contexts: {} };
      const store = JSON.parse(raw);
      if (!store || typeof store !== "object") return { version: 1, contexts: {} };
      return {
        version: 1,
        contexts: store.contexts && typeof store.contexts === "object" ? store.contexts : {},
      };
    } catch {
      return { version: 1, contexts: {} };
    }
  }

  function writeSnapshotStore(storageKey, store) {
    const contexts = Object.values(store.contexts || {})
      .filter((snapshot) => snapshot && snapshot.context && Array.isArray(snapshot.videos))
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
      .slice(0, MAX_SNAPSHOT_CONTEXTS);
    const compact = { version: 1, contexts: {} };
    for (const snapshot of contexts) {
      compact.contexts[snapshot.context.key] = {
        ...snapshot,
        videos: snapshot.videos.slice(0, MAX_VIDEOS_PER_CONTEXT),
      };
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify(compact));
    } catch {
      const smaller = { version: 1, contexts: {} };
      for (const snapshot of contexts.slice(0, Math.max(4, Math.floor(contexts.length / 2)))) {
        smaller.contexts[snapshot.context.key] = {
          ...snapshot,
          videos: snapshot.videos.slice(0, Math.floor(MAX_VIDEOS_PER_CONTEXT / 2)),
        };
      }
      localStorage.setItem(storageKey, JSON.stringify(smaller));
    }
  }

  function readMismatchStore() {
    try {
      const raw = localStorage.getItem(MISMATCH_KEY);
      const store = raw ? JSON.parse(raw) : null;
      if (!store || typeof store !== "object" || !Array.isArray(store.reports)) {
        return { version: 1, reports: [] };
      }
      return { version: 1, reports: store.reports };
    } catch {
      return { version: 1, reports: [] };
    }
  }

  function writeMismatchReport(report) {
    const store = readMismatchStore();
    store.reports.unshift(report);
    store.reports = store.reports
      .filter((item) => item && item.generatedAt)
      .sort((a, b) => String(b.generatedAt).localeCompare(String(a.generatedAt)))
      .slice(0, MAX_MISMATCH_REPORTS);
    try {
      localStorage.setItem(MISMATCH_KEY, JSON.stringify(store));
    } catch {
      store.reports = store.reports.slice(0, Math.max(5, Math.floor(store.reports.length / 2)));
      localStorage.setItem(MISMATCH_KEY, JSON.stringify(store));
    }
  }

  function createRoot() {
    let root = document.getElementById(ROOT_ID);
    if (root) return root;

    root = document.createElement("div");
    root.id = ROOT_ID;
    root.innerHTML = `
      <style>
        #${ROOT_ID} {
          position: fixed;
          z-index: 2147483647;
          top: 68px;
          right: 14px;
          width: min(620px, calc(100vw - 28px));
          pointer-events: none;
          font-family: Roboto, Arial, sans-serif;
          color: #f1f1f1;
        }
        #${ROOT_ID} .yt-recovery-toolbar,
        #${ROOT_ID} .yt-recovery-panel {
          pointer-events: auto;
          background: rgba(15, 15, 15, 0.96);
          border: 1px solid rgba(255, 255, 255, 0.16);
          box-shadow: 0 12px 36px rgba(0, 0, 0, 0.34);
        }
        #${ROOT_ID} .yt-recovery-toolbar {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 6px;
          width: fit-content;
          max-width: 100%;
          margin-left: auto;
          padding: 6px;
          border-radius: 8px;
        }
        #${ROOT_ID} button {
          min-width: 40px;
          height: 32px;
          border: 0;
          border-radius: 6px;
          padding: 0 11px;
          color: #f1f1f1;
          background: #2d2d2d;
          font: 500 13px/32px Roboto, Arial, sans-serif;
          cursor: pointer;
          white-space: nowrap;
        }
        #${ROOT_ID} button:hover { background: #3f3f3f; }
        #${ROOT_ID} button[data-primary="true"] { background: #cc0000; }
        #${ROOT_ID} .yt-recovery-panel {
          display: none;
          margin-top: 8px;
          border-radius: 8px;
          overflow: hidden;
        }
        #${ROOT_ID} .yt-recovery-panel[data-open="true"] { display: block; }
        #${ROOT_ID} .yt-recovery-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 10px 12px;
          border-bottom: 1px solid rgba(255, 255, 255, 0.12);
        }
        #${ROOT_ID} .yt-recovery-title {
          min-width: 0;
          font-size: 14px;
          font-weight: 600;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        #${ROOT_ID} .yt-recovery-close {
          width: 32px;
          min-width: 32px;
          padding: 0;
          font-size: 18px;
        }
        #${ROOT_ID} .yt-recovery-status {
          padding: 12px;
          color: #cfcfcf;
          font-size: 13px;
        }
        #${ROOT_ID} .yt-recovery-list {
          max-height: min(70vh, 740px);
          overflow: auto;
        }
        #${ROOT_ID} .yt-recovery-item {
          display: grid;
          grid-template-columns: 128px 1fr;
          gap: 12px;
          padding: 10px 12px;
          color: #f1f1f1;
          text-decoration: none;
          border-top: 1px solid rgba(255, 255, 255, 0.08);
        }
        #${ROOT_ID} .yt-recovery-item:hover { background: rgba(255, 255, 255, 0.06); }
        #${ROOT_ID} .yt-recovery-thumb {
          width: 128px;
          aspect-ratio: 16 / 9;
          border-radius: 6px;
          object-fit: cover;
          background: #333;
        }
        #${ROOT_ID} .yt-recovery-video-title {
          font-size: 14px;
          font-weight: 600;
          line-height: 1.3;
          margin-bottom: 6px;
        }
        #${ROOT_ID} .yt-recovery-meta {
          color: #b8b8b8;
          font-size: 12px;
          line-height: 1.35;
        }
        @media (max-width: 640px) {
          #${ROOT_ID} {
            top: 58px;
            right: 8px;
            width: calc(100vw - 16px);
          }
          #${ROOT_ID} .yt-recovery-toolbar {
            margin-left: 0;
          }
          #${ROOT_ID} .yt-recovery-item {
            grid-template-columns: 112px 1fr;
          }
          #${ROOT_ID} .yt-recovery-thumb {
            width: 112px;
          }
        }
      </style>
      <div class="yt-recovery-toolbar" aria-label="YouTube recovery toolbar"></div>
      <section class="yt-recovery-panel" aria-live="polite">
        <div class="yt-recovery-head">
          <div class="yt-recovery-title">YouTube Recovery</div>
          <button class="yt-recovery-close" title="Close" aria-label="Close">x</button>
        </div>
        <div class="yt-recovery-status">Ready.</div>
        <div class="yt-recovery-list"></div>
      </section>
    `;
    document.documentElement.appendChild(root);
    root.querySelector(".yt-recovery-close").addEventListener("click", () => {
      panel(root).removeAttribute("data-open");
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") panel(root).removeAttribute("data-open");
    });
    return root;
  }

  function panel(root) {
    return root.querySelector(".yt-recovery-panel");
  }

  function setTitle(root, title) {
    root.querySelector(".yt-recovery-title").textContent = title;
  }

  function setStatus(root, text) {
    root.querySelector(".yt-recovery-status").textContent = text;
  }

  function clearList(root) {
    root.querySelector(".yt-recovery-list").replaceChildren();
  }

  function openPanel(root, title, status) {
    setTitle(root, title);
    setStatus(root, status);
    clearList(root);
    panel(root).setAttribute("data-open", "true");
  }

  function renderToolbar(root) {
    const toolbar = root.querySelector(".yt-recovery-toolbar");
    toolbar.replaceChildren();

    const channelButton = makeButton("Channel Recent", "Read this channel's public uploads feed", true);
    channelButton.addEventListener("click", () => recoverChannel(root));
    toolbar.appendChild(channelButton);

    for (const chip of CHIP_PRESETS) {
      const button = makeButton(chip.label, `Recover recent ${chip.label} results`);
      button.addEventListener("click", () => recoverChip(root, chip));
      toolbar.appendChild(button);
    }

    const seenButton = makeButton("Seen Here", "Restore videos captured from this page context");
    seenButton.addEventListener("click", () => recoverSeen(root));
    toolbar.appendChild(seenButton);

    const compareButton = makeButton("Compare", "Compare YouTube UI against saved/API/feed sources");
    compareButton.addEventListener("click", () => compareCurrentContext(root));
    toolbar.appendChild(compareButton);

    const exportButton = makeButton("Export", "Export captured UI, source, and mismatch data");
    exportButton.addEventListener("click", () => exportSeenCache(root));
    toolbar.appendChild(exportButton);

    const importButton = makeButton("Import", "Import captured UI, source, and mismatch data");
    importButton.addEventListener("click", () => importSeenCache(root));
    toolbar.appendChild(importButton);

    const settingsButton = makeButton("Settings", "Set API key, region, and time window");
    settingsButton.addEventListener("click", configure);
    toolbar.appendChild(settingsButton);
  }

  function makeButton(label, title, primary) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.title = title;
    if (primary) button.dataset.primary = "true";
    return button;
  }

  async function recoverChannel(root) {
    openPanel(root, "Channel Recent Uploads", "Resolving channel id from this page...");
    let channelId = findChannelId();
    if (!channelId) {
      setStatus(root, "No channel id found on this page. Open a channel page or use a /channel/UC... URL.");
      return;
    }

    const key = cacheKey("channel", { channelId });
    const sourceContext = channelSourceContext(channelId);
    try {
      setStatus(root, `Loading public uploads feed for ${channelId}...`);
      const videos = normalizeSourceVideos(await fetchChannelFeed(channelId), sourceContext, "youtube_rss");
      writeCache(key, videos);
      recordSourceSnapshot(sourceContext, videos, "youtube_rss");
      renderVideos(root, videos, `Loaded ${videos.length} public recent uploads.`);
    } catch (error) {
      const cached = readCache(key);
      if (cached && cached.videos && cached.videos.length) {
        renderVideos(root, cached.videos, `Live feed failed, showing local cache from ${cached.cachedAt}.`);
      } else {
        setStatus(root, `Live feed failed and no cache exists: ${error.message || error}`);
      }
    }
  }

  async function recoverChip(root, chip) {
    const config = getConfig();
    if (!config.apiKey) {
      openPanel(root, "API Key Required", "Set a YouTube Data API key in Settings to recover topic chips.");
      return;
    }

    const currentQuery = new URL(location.href).searchParams.get("search_query") || "";
    const cacheData = {
      chip: chip.key,
      query: currentQuery,
      region: config.region,
      language: config.language,
      days: config.days,
    };
    const key = cacheKey("chip", cacheData);
    const sourceContext = searchSourceContext(chip, currentQuery, config);
    openPanel(root, `${chip.label} Recent Results`, "Loading YouTube Data API results...");

    try {
      const videos = normalizeSourceVideos(
        await fetchApiResults(chip, currentQuery, config),
        sourceContext,
        "youtube_data_api"
      );
      writeCache(key, videos);
      recordSourceSnapshot(sourceContext, videos, "youtube_data_api");
      renderVideos(root, videos, `Loaded ${videos.length} results ordered by upload date.`);
    } catch (error) {
      const cached = readCache(key);
      if (cached && cached.videos && cached.videos.length) {
        renderVideos(root, cached.videos, `API failed, showing local cache from ${cached.cachedAt}.`);
      } else {
        setStatus(root, `API failed and no cache exists: ${error.message || error}`);
      }
    }
  }

  function recoverSeen(root) {
    const context = currentContext();
    const store = readSnapshotStore(UI_SNAPSHOT_KEY, LEGACY_SNAPSHOT_KEY);
    const exact = store.contexts[context.key];
    openPanel(root, "Seen Video Cache", "Loading captured videos...");

    if (exact && exact.videos.length) {
      renderVideos(
        root,
        exact.videos,
        `Restored ${exact.videos.length} videos captured for ${exact.context.label} at ${formatDate(exact.updatedAt)}.`
      );
      return;
    }

    const recent = mostRecentSnapshotVideos(store);
    if (recent.length) {
      renderVideos(
        root,
        recent,
        `No exact cache for ${context.label}. Showing ${recent.length} recently captured videos from other contexts.`
      );
      return;
    }

    setStatus(root, "No captured video cache exists yet. Browse while the lists are visible, then use Seen Here if they disappear.");
  }

  async function compareCurrentContext(root) {
    const context = currentContext();
    openPanel(root, "Hidden Candidate Compare", "Comparing the rendered YouTube UI against saved source data...");

    const liveVideos = collectVisibleVideos(context);
    if (liveVideos.length >= MIN_CAPTURED_VIDEOS) {
      recordUiSnapshot(context, liveVideos);
    }

    const uiStore = readSnapshotStore(UI_SNAPSHOT_KEY, LEGACY_SNAPSHOT_KEY);
    const sourceStore = readSnapshotStore(SOURCE_SNAPSHOT_KEY);
    const uiSnapshot = liveVideos.length
      ? makeSnapshot(context, liveVideos, "youtube_ui")
      : uiStore.contexts[context.key];

    let sourceSnapshot = findBestSourceSnapshot(context, sourceStore);
    if (!sourceSnapshot && context.type === "channel" && context.channelId) {
      try {
        setStatus(root, "No source snapshot found. Loading the channel feed now...");
        const sourceContext = channelSourceContext(context.channelId);
        const videos = normalizeSourceVideos(
          await fetchChannelFeed(context.channelId),
          sourceContext,
          "youtube_rss"
        );
        sourceSnapshot = recordSourceSnapshot(sourceContext, videos, "youtube_rss");
      } catch (error) {
        setStatus(root, `Could not load channel source data: ${error.message || error}`);
        return;
      }
    }

    if (!uiSnapshot || !uiSnapshot.videos?.length) {
      setStatus(root, "No UI snapshot exists for this context yet. Browse it while videos are visible, then compare again.");
      return;
    }
    if (!sourceSnapshot || !sourceSnapshot.videos?.length) {
      setStatus(root, "No source snapshot exists yet. Use Channel Recent or an API-backed chip first, then compare.");
      return;
    }

    const report = buildMismatchReport(context, uiSnapshot, sourceSnapshot);
    writeMismatchReport(report);
    if (report.sourceOnly.length) {
      renderVideos(
        root,
        report.sourceOnly,
        `${report.sourceOnly.length} source videos were absent from the current UI snapshot. UI matched ${report.overlapCount}.`
      );
      return;
    }
    renderVideos(
      root,
      sourceSnapshot.videos,
      `No missing source videos found. UI matched ${report.overlapCount}; source total ${sourceSnapshot.videos.length}.`
    );
  }

  async function fetchChannelFeed(channelId) {
    const url = `${FEED_BASE}?channel_id=${encodeURIComponent(channelId)}`;
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const xmlText = await response.text();
    const documentXml = new DOMParser().parseFromString(xmlText, "application/xml");
    const entries = Array.from(documentXml.querySelectorAll("entry"));
    return entries.slice(0, 50).map((entry) => {
      const videoId = entry.querySelector("videoId")?.textContent || "";
      const link = entry.querySelector("link")?.getAttribute("href") || `https://www.youtube.com/watch?v=${videoId}`;
      return {
        videoId,
        title: entry.querySelector("title")?.textContent || "Untitled",
        channelTitle: entry.querySelector("author name")?.textContent || "",
        publishedAt: entry.querySelector("published")?.textContent || "",
        url: link,
        thumbnail: entry.querySelector("thumbnail")?.getAttribute("url") || "",
      };
    });
  }

  async function fetchApiResults(chip, currentQuery, config) {
    const publishedAfter = new Date(Date.now() - config.days * 86400000).toISOString();
    const params = new URLSearchParams({
      part: "snippet",
      type: "video",
      order: "date",
      maxResults: "25",
      safeSearch: "moderate",
      regionCode: config.region,
      relevanceLanguage: config.language,
      publishedAfter,
      key: config.apiKey,
    });
    if (currentQuery) params.set("q", currentQuery);
    if (chip.topicId) params.set("topicId", chip.topicId);
    if (chip.videoCategoryId) params.set("videoCategoryId", chip.videoCategoryId);
    if (chip.videoDuration) params.set("videoDuration", chip.videoDuration);

    const response = await fetch(`${API_BASE}?${params.toString()}`);
    const payload = await response.json();
    if (!response.ok || payload.error) {
      throw new Error(payload.error?.message || `HTTP ${response.status}`);
    }
    return (payload.items || []).map((item) => {
      const snippet = item.snippet || {};
      const thumbs = snippet.thumbnails || {};
      const thumbnail = (thumbs.high || thumbs.medium || thumbs.default || {}).url || "";
      return {
        videoId: item.id?.videoId || "",
        title: snippet.title || "Untitled",
        channelTitle: snippet.channelTitle || "",
        publishedAt: snippet.publishedAt || "",
        url: `https://www.youtube.com/watch?v=${item.id?.videoId || ""}`,
        thumbnail,
      };
    }).filter((video) => video.videoId);
  }

  function renderVideos(root, videos, status) {
    setStatus(root, status);
    const list = root.querySelector(".yt-recovery-list");
    list.replaceChildren();
    if (!videos.length) {
      setStatus(root, status + " No public videos were returned.");
      return;
    }
    for (const video of videos) {
      const item = document.createElement("a");
      item.className = "yt-recovery-item";
      item.href = video.url;
      item.target = "_blank";
      item.rel = "noopener";

      const image = document.createElement("img");
      image.className = "yt-recovery-thumb";
      image.alt = "";
      image.loading = "lazy";
      image.src = video.thumbnail || "";

      const text = document.createElement("div");
      const title = document.createElement("div");
      title.className = "yt-recovery-video-title";
      title.textContent = video.title || "Untitled";
      const meta = document.createElement("div");
      meta.className = "yt-recovery-meta";
      meta.textContent = [
        video.channelTitle,
        formatDate(video.publishedAt || video.observedAt),
        video.contextLabel,
      ].filter(Boolean).join(" | ");
      text.append(title, meta);
      item.append(image, text);
      list.appendChild(item);
    }
  }

  function formatDate(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString();
  }

  function findChannelId() {
    const direct = location.pathname.match(/\/channel\/(UC[a-zA-Z0-9_-]{20,})/);
    if (direct) return direct[1];

    const candidates = [
      document.querySelector('link[type="application/rss+xml"]')?.href || "",
      document.querySelector('link[rel="canonical"]')?.href || "",
      document.documentElement.innerHTML,
    ];
    const patterns = [
      /feeds\/videos\.xml\?channel_id=(UC[a-zA-Z0-9_-]{20,})/,
      /"channelId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"/,
      /"browseId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"/,
      /"externalId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"/,
      /\/channel\/(UC[a-zA-Z0-9_-]{20,})/,
    ];
    for (const text of candidates) {
      for (const pattern of patterns) {
        const match = text.match(pattern);
        if (match) return match[1];
      }
    }
    return "";
  }

  function configure() {
    const config = getConfig();
    const apiKey = prompt("YouTube Data API key for topic-chip recovery:", config.apiKey);
    if (apiKey === null) return;
    const region = prompt("Region code:", config.region);
    if (region === null) return;
    const language = prompt("Language code:", config.language);
    if (language === null) return;
    const days = prompt("Recent window in days:", String(config.days));
    if (days === null) return;
    const communityApi = prompt("Optional community API base URL for public channel/search snapshots:", config.communityApi);
    if (communityApi === null) return;
    const communitySubmit = prompt("Submit public channel/search source snapshots to that API? yes/no:", config.communitySubmit ? "yes" : "no");
    if (communitySubmit === null) return;
    const communitySubmitUi = prompt("Also submit rendered UI snapshots for public channel/search pages? yes/no:", config.communitySubmitUi ? "yes" : "no");
    if (communitySubmitUi === null) return;
    setConfig({
      apiKey: apiKey.trim(),
      region: (region.trim() || "US").toUpperCase(),
      language: language.trim() || "en",
      days: Number(days) > 0 ? Number(days) : 7,
      communityApi: communityApi.trim().replace(/\/+$/, ""),
      communitySubmit: /^y(es)?$/i.test(communitySubmit.trim()),
      communitySubmitUi: /^y(es)?$/i.test(communitySubmitUi.trim()),
    });
  }

  function currentContext() {
    const url = new URL(location.href);
    const selectedChip = selectedChipLabel();
    const channelId = findChannelId();
    const cleanTitle = (document.title || "YouTube").replace(/\s+-\s+YouTube$/, "").trim();

    if (url.pathname === "/results") {
      const query = url.searchParams.get("search_query") || "";
      const chip = selectedChip || "All";
      return {
        type: "search",
        key: ["search", query.toLowerCase(), chip.toLowerCase()].join(":"),
        label: query ? `Search: ${query} / ${chip}` : `Search / ${chip}`,
        publicContext: true,
        url: location.href,
      };
    }

    if (channelId && /^\/(@|channel\/|c\/|user\/)/.test(url.pathname)) {
      const tab = url.pathname.split("/").filter(Boolean).slice(1).join("/") || "home";
      return {
        type: "channel",
        key: ["channel", channelId, tab, selectedChip.toLowerCase()].join(":"),
        label: `Channel ${tab || "home"}${selectedChip ? " / " + selectedChip : ""}`,
        channelId,
        publicContext: true,
        url: location.href,
      };
    }

    return {
      type: "page",
      key: ["page", url.pathname, selectedChip.toLowerCase()].join(":"),
      label: cleanTitle || `${url.pathname}${selectedChip ? " / " + selectedChip : ""}`,
      publicContext: false,
      url: location.href,
    };
  }

  function channelSourceContext(channelId) {
    return {
      type: "channel",
      key: ["channel", channelId, "uploads", ""].join(":"),
      label: `Channel uploads ${channelId}`,
      channelId,
      publicContext: true,
      url: `${FEED_BASE}?channel_id=${encodeURIComponent(channelId)}`,
    };
  }

  function searchSourceContext(chip, currentQuery, config) {
    const query = currentQuery || "";
    const label = chip?.label || "Recent";
    return {
      type: "search",
      key: ["search", query.toLowerCase(), label.toLowerCase()].join(":"),
      label: query ? `Search: ${query} / ${label}` : `Search / ${label}`,
      query,
      chip: chip?.key || "recent",
      region: config.region,
      language: config.language,
      days: config.days,
      publicContext: true,
      url: location.href,
    };
  }

  function makeSnapshot(context, videos, provider) {
    const now = new Date().toISOString();
    return {
      context,
      provider,
      updatedAt: now,
      videos: videos.slice(0, MAX_VIDEOS_PER_CONTEXT).map((video, index) => ({
        ...video,
        rank: index + 1,
        contextKey: context.key,
        contextLabel: context.label,
        source: video.source || provider,
      })),
    };
  }

  function recordUiSnapshot(context, videos) {
    const store = readSnapshotStore(UI_SNAPSHOT_KEY, LEGACY_SNAPSHOT_KEY);
    const previous = store.contexts[context.key]?.videos || [];
    store.contexts[context.key] = makeSnapshot(context, mergeVideos(videos, previous), "youtube_ui");
    writeSnapshotStore(UI_SNAPSHOT_KEY, store);
    submitCommunitySnapshot(store.contexts[context.key]);
    return store.contexts[context.key];
  }

  function recordSourceSnapshot(context, videos, provider) {
    const store = readSnapshotStore(SOURCE_SNAPSHOT_KEY);
    const previous = store.contexts[context.key]?.videos || [];
    store.contexts[context.key] = makeSnapshot(context, mergeVideos(videos, previous), provider);
    writeSnapshotStore(SOURCE_SNAPSHOT_KEY, store);
    submitCommunitySnapshot(store.contexts[context.key]);
    return store.contexts[context.key];
  }

  function normalizeSourceVideos(videos, context, source) {
    return videos.map((video) => ({
      ...video,
      contextKey: context.key,
      contextLabel: context.label,
      source,
    }));
  }

  function findBestSourceSnapshot(context, sourceStore) {
    if (sourceStore.contexts[context.key]) return sourceStore.contexts[context.key];
    const snapshots = Object.values(sourceStore.contexts || {})
      .filter((snapshot) => snapshot && snapshot.context)
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

    if (context.type === "channel" && context.channelId) {
      return snapshots.find((snapshot) => snapshot.context.channelId === context.channelId) || null;
    }
    if (context.type === "search") {
      const query = (new URL(location.href).searchParams.get("search_query") || "").toLowerCase();
      return snapshots.find((snapshot) => {
        return snapshot.context.type === "search" && String(snapshot.context.query || "").toLowerCase() === query;
      }) || null;
    }
    return snapshots[0] || null;
  }

  function buildMismatchReport(context, uiSnapshot, sourceSnapshot) {
    const uiIds = new Set(uiSnapshot.videos.map((video) => video.videoId).filter(Boolean));
    const sourceIds = new Set(sourceSnapshot.videos.map((video) => video.videoId).filter(Boolean));
    const sourceOnly = sourceSnapshot.videos
      .filter((video) => !uiIds.has(video.videoId))
      .map((video) => ({ ...video, contextLabel: `Missing from UI: ${context.label}` }));
    const uiOnly = uiSnapshot.videos
      .filter((video) => !sourceIds.has(video.videoId))
      .map((video) => ({ ...video, contextLabel: `Only in UI: ${context.label}` }));
    return {
      generatedAt: new Date().toISOString(),
      context,
      uiContext: uiSnapshot.context,
      sourceContext: sourceSnapshot.context,
      uiCount: uiSnapshot.videos.length,
      sourceCount: sourceSnapshot.videos.length,
      overlapCount: sourceSnapshot.videos.length - sourceOnly.length,
      sourceOnly,
      uiOnly,
    };
  }

  function submitCommunitySnapshot(snapshot) {
    const config = getConfig();
    if (!config.communityApi || !snapshot.context?.publicContext) return;
    if (snapshot.provider === "youtube_ui" && !config.communitySubmitUi) return;
    if (snapshot.provider !== "youtube_ui" && !config.communitySubmit) return;
    fetch(`${config.communityApi}/api/v1/snapshots`, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schema: 2,
        provider: snapshot.provider,
        observedAt: snapshot.updatedAt,
        context: snapshot.context,
        videos: snapshot.videos.map((video) => ({
          videoId: video.videoId,
          title: video.title,
          channelTitle: video.channelTitle,
          publishedAt: video.publishedAt,
          url: video.url,
          thumbnail: video.thumbnail,
          rank: video.rank,
          source: video.source,
        })),
      }),
    }).catch(() => {
      // Community sync is best-effort. Local recovery must keep working offline.
    });
  }

  function selectedChipLabel() {
    const chips = Array.from(document.querySelectorAll("yt-chip-cloud-chip-renderer"));
    const selected = chips.find((chip) => {
      return chip.hasAttribute("selected")
        || chip.getAttribute("aria-selected") === "true"
        || chip.querySelector('[aria-selected="true"]');
    });
    return normalizeText(selected?.textContent || "");
  }

  function scheduleCapture(delay) {
    clearTimeout(captureTimer);
    captureTimer = setTimeout(recordVisibleVideos, delay);
  }

  function startCaptureObserver() {
    if (observerStarted || !document.body) return;
    observerStarted = true;
    new MutationObserver(() => scheduleCapture(1800)).observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  function recordVisibleVideos() {
    const context = currentContext();
    const videos = collectVisibleVideos(context);
    if (videos.length < MIN_CAPTURED_VIDEOS) return;
    recordUiSnapshot(context, videos);
  }

  function collectVisibleVideos(context) {
    const anchors = Array.from(document.querySelectorAll('a[href*="/watch?v="], a[href^="/shorts/"], a[href*="/shorts/"]'));
    const videos = [];
    const seen = new Set();
    const observedAt = new Date().toISOString();

    for (const anchor of anchors) {
      if (anchor.closest("#" + ROOT_ID)) continue;
      const videoId = extractVideoId(anchor.href || anchor.getAttribute("href") || "");
      if (!videoId || seen.has(videoId)) continue;
      const container = anchor.closest(
        [
          "ytd-video-renderer",
          "ytd-rich-item-renderer",
          "ytd-grid-video-renderer",
          "ytd-compact-video-renderer",
          "ytd-reel-item-renderer",
          "ytd-playlist-video-renderer",
          "yt-lockup-view-model",
        ].join(",")
      );
      const title = findVideoTitle(anchor, container);
      if (!title || title.length < 2) continue;
      seen.add(videoId);
      videos.push({
        videoId,
        title,
        channelTitle: findChannelTitle(container),
        publishedAt: findPublishedText(container),
        url: anchor.href || `https://www.youtube.com/watch?v=${videoId}`,
        thumbnail: findThumbnail(container, videoId),
        observedAt,
        contextKey: context.key,
        contextLabel: context.label,
        source: "seen_cache",
      });
      if (videos.length >= MAX_VIDEOS_PER_CONTEXT) break;
    }

    return videos;
  }

  function extractVideoId(value) {
    try {
      const url = new URL(value, location.origin);
      if (url.pathname === "/watch") return url.searchParams.get("v") || "";
      const shorts = url.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{6,})/);
      if (shorts) return shorts[1];
    } catch {
      const watch = value.match(/[?&]v=([a-zA-Z0-9_-]{6,})/);
      const shorts = value.match(/\/shorts\/([a-zA-Z0-9_-]{6,})/);
      return watch?.[1] || shorts?.[1] || "";
    }
    return "";
  }

  function findVideoTitle(anchor, container) {
    const titleNode = container?.querySelector("#video-title, a#video-title, h3 a, h3") || anchor;
    return normalizeText(titleNode.getAttribute?.("title") || titleNode.textContent || anchor.textContent || "");
  }

  function findChannelTitle(container) {
    const channelNode = container?.querySelector(
      "#channel-name a, ytd-channel-name a, a[href^='/@'], a[href^='/channel/']"
    );
    return normalizeText(channelNode?.textContent || "");
  }

  function findPublishedText(container) {
    const metadata = Array.from(container?.querySelectorAll("#metadata-line span, ytd-video-meta-block span") || [])
      .map((node) => normalizeText(node.textContent || ""))
      .find((text) => /\b(ago|premiere|streamed|scheduled|live|watching)\b/i.test(text));
    return metadata || "";
  }

  function findThumbnail(container, videoId) {
    const image = container?.querySelector("img[src]");
    const src = image?.currentSrc || image?.src || "";
    if (src && !src.startsWith("data:")) return src;
    return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  }

  function mergeVideos(primary, secondary) {
    const merged = [];
    const seen = new Set();
    for (const video of [...primary, ...secondary]) {
      if (!video.videoId || seen.has(video.videoId)) continue;
      seen.add(video.videoId);
      merged.push(video);
      if (merged.length >= MAX_VIDEOS_PER_CONTEXT) break;
    }
    return merged;
  }

  function mostRecentSnapshotVideos(store) {
    const snapshots = Object.values(store.contexts || {})
      .filter((snapshot) => snapshot && Array.isArray(snapshot.videos))
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    const videos = [];
    const seen = new Set();
    for (const snapshot of snapshots) {
      for (const video of snapshot.videos) {
        if (!video.videoId || seen.has(video.videoId)) continue;
        seen.add(video.videoId);
        videos.push({ ...video, contextLabel: snapshot.context?.label || video.contextLabel || "" });
        if (videos.length >= MAX_VIDEOS_PER_CONTEXT) return videos;
      }
    }
    return videos;
  }

  function exportSeenCache(root) {
    const uiSnapshots = readSnapshotStore(UI_SNAPSHOT_KEY, LEGACY_SNAPSHOT_KEY);
    const sourceSnapshots = readSnapshotStore(SOURCE_SNAPSHOT_KEY);
    const mismatches = readMismatchStore();
    const payload = {
      version: 2,
      exportedAt: new Date().toISOString(),
      uiSnapshots,
      sourceSnapshots,
      mismatches,
    };
    const filename = `youtube-hidden-video-return-${new Date().toISOString().slice(0, 10)}.json`;
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    URL.revokeObjectURL(link.href);
    link.remove();
    openPanel(
      root,
      "Video Recovery Export",
      `Exported ${Object.keys(uiSnapshots.contexts || {}).length} UI contexts, ${Object.keys(sourceSnapshots.contexts || {}).length} source contexts, and ${mismatches.reports.length} mismatch reports.`
    );
  }

  function importSeenCache(root) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/json,.json";
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const imported = JSON.parse(await file.text());
        const importedUi = imported.uiSnapshots || imported;
        const importedSource = imported.sourceSnapshots || { version: 1, contexts: {} };
        const uiCount = mergeSnapshotStores(UI_SNAPSHOT_KEY, importedUi, LEGACY_SNAPSHOT_KEY);
        const sourceCount = mergeSnapshotStores(SOURCE_SNAPSHOT_KEY, importedSource);
        let mismatchCount = 0;
        if (imported.mismatches?.reports?.length) {
          const existing = readMismatchStore();
          existing.reports = [...imported.mismatches.reports, ...existing.reports]
            .filter((report) => report && report.generatedAt)
            .sort((a, b) => String(b.generatedAt).localeCompare(String(a.generatedAt)))
            .slice(0, MAX_MISMATCH_REPORTS);
          localStorage.setItem(MISMATCH_KEY, JSON.stringify(existing));
          mismatchCount = imported.mismatches.reports.length;
        }
        openPanel(root, "Video Recovery Import", `Imported ${uiCount} UI contexts, ${sourceCount} source contexts, and ${mismatchCount} mismatch reports.`);
      } catch (error) {
        openPanel(root, "Video Recovery Import", `Import failed: ${error.message || error}`);
      }
    });
    input.click();
  }

  function mergeSnapshotStores(storageKey, imported, fallbackKey) {
    const store = readSnapshotStore(storageKey, fallbackKey);
    const incoming = imported?.contexts && typeof imported.contexts === "object" ? imported.contexts : {};
    let count = 0;
    for (const snapshot of Object.values(incoming)) {
      if (!snapshot?.context?.key || !Array.isArray(snapshot.videos)) continue;
      const existing = store.contexts[snapshot.context.key];
      const videos = mergeVideos(snapshot.videos, existing?.videos || []);
      store.contexts[snapshot.context.key] = {
        ...snapshot,
        updatedAt: maxIso(snapshot.updatedAt, existing?.updatedAt),
        videos,
      };
      count++;
    }
    writeSnapshotStore(storageKey, store);
    return count;
  }

  function maxIso(left, right) {
    if (!left) return right || new Date().toISOString();
    if (!right) return left;
    return String(left) > String(right) ? left : right;
  }

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function init() {
    const root = createRoot();
    renderToolbar(root);
    startCaptureObserver();
    scheduleCapture(1200);
  }

  init();
  window.addEventListener("yt-navigate-finish", init);
})();

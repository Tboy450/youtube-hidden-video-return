#!/usr/bin/env python3
"""Recover recent public YouTube video metadata outside the YouTube UI.

This tool intentionally uses public, documented surfaces where possible:

* Channel mode resolves a channel id and reads YouTube's public Atom feed.
* Search mode uses the YouTube Data API search endpoint with order=date.

It cannot recover deleted, private, unavailable, or account-restricted videos.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import html
import json
import os
import re
import sys
import textwrap
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any


CHANNEL_ID_RE = re.compile(r"UC[a-zA-Z0-9_-]{20,}")
YOUTUBE_ORIGIN = "https://www.youtube.com"
YOUTUBE_FEED = f"{YOUTUBE_ORIGIN}/feeds/videos.xml"
YOUTUBE_SEARCH_API = "https://www.googleapis.com/youtube/v3/search"

CACHE_DIR = (
    Path(os.environ["XDG_CACHE_HOME"])
    if "XDG_CACHE_HOME" in os.environ
    else Path.home() / ".cache"
) / "youtube_recent_recovery"

TOPIC_IDS = {
    "music": "/m/04rlf",
    "gaming": "/m/0bzvm2",
    "games": "/m/0bzvm2",
    "sports": "/m/06ntj",
    "entertainment": "/m/02jjt",
    "lifestyle": "/m/019_rr",
    "technology": "/m/07c1v",
    "politics": "/m/05qt0",
    "knowledge": "/m/01k8wb",
}

VIDEO_CATEGORY_IDS = {
    "film": "1",
    "autos": "2",
    "vehicles": "2",
    "music": "10",
    "pets": "15",
    "animals": "15",
    "sports": "17",
    "travel": "19",
    "gaming": "20",
    "games": "20",
    "people": "22",
    "blogs": "22",
    "comedy": "23",
    "entertainment": "24",
    "news": "25",
    "politics": "25",
    "education": "27",
    "learning": "27",
    "science": "28",
    "technology": "28",
}


class RecoveryError(RuntimeError):
    """Expected failure with a user-facing message."""


def http_get_text(url: str, timeout: int = 20) -> str:
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": (
                "Mozilla/5.0 (X11; Linux x86_64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/126.0 Safari/537.36"
            ),
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read()
        charset = response.headers.get_content_charset() or "utf-8"
        return body.decode(charset, errors="replace")


def normalize_channel_input(value: str) -> str:
    value = value.strip()
    match = CHANNEL_ID_RE.search(value)
    if match:
        return match.group(0)
    if value.startswith("@"):
        return f"{YOUTUBE_ORIGIN}/{value}"
    if value.startswith("youtube.com/") or value.startswith("www.youtube.com/"):
        return f"https://{value}"
    if not re.match(r"https?://", value):
        return f"{YOUTUBE_ORIGIN}/@{value.lstrip('@')}"
    return value


def extract_channel_id(text: str) -> str | None:
    patterns = [
        r"feeds/videos\.xml\?channel_id=(UC[a-zA-Z0-9_-]{20,})",
        r'"channelId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"',
        r'"browseId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"',
        r"/channel/(UC[a-zA-Z0-9_-]{20,})",
        r'"externalId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"',
    ]
    for pattern in patterns:
        match = re.search(pattern, text)
        if match:
            return match.group(1)
    return None


def resolve_channel_id(value: str) -> str:
    normalized = normalize_channel_input(value)
    match = CHANNEL_ID_RE.fullmatch(normalized)
    if match:
        return normalized

    urls = [normalized]
    if re.match(r"https?://", normalized) and not normalized.rstrip("/").endswith("/videos"):
        urls.append(normalized.rstrip("/") + "/videos")

    last_error: Exception | None = None
    for url in urls:
        try:
            page = http_get_text(url)
        except (urllib.error.URLError, TimeoutError) as exc:
            last_error = exc
            continue
        channel_id = extract_channel_id(page)
        if channel_id:
            return channel_id

    if last_error:
        raise RecoveryError(f"Could not load channel page: {last_error}") from last_error
    raise RecoveryError(
        "Could not resolve a channel id. Pass a /channel/UC... URL or channel id directly."
    )


def parse_rss_feed(xml_text: str) -> list[dict[str, Any]]:
    namespace = {
        "atom": "http://www.w3.org/2005/Atom",
        "yt": "http://www.youtube.com/xml/schemas/2015",
        "media": "http://search.yahoo.com/mrss/",
    }
    root = ET.fromstring(xml_text)
    videos: list[dict[str, Any]] = []
    for entry in root.findall("atom:entry", namespace):
        video_id = text_or_empty(entry.find("yt:videoId", namespace))
        title = text_or_empty(entry.find("atom:title", namespace))
        published_at = text_or_empty(entry.find("atom:published", namespace))
        updated_at = text_or_empty(entry.find("atom:updated", namespace))
        author = entry.find("atom:author", namespace)
        channel_title = text_or_empty(author.find("atom:name", namespace)) if author is not None else ""
        link = entry.find("atom:link", namespace)
        url = link.attrib.get("href", "") if link is not None else ""
        thumbnail = ""
        media_group = entry.find("media:group", namespace)
        if media_group is not None:
            media_thumb = media_group.find("media:thumbnail", namespace)
            if media_thumb is not None:
                thumbnail = media_thumb.attrib.get("url", "")
        if video_id:
            videos.append(
                {
                    "video_id": video_id,
                    "title": title,
                    "channel_title": channel_title,
                    "published_at": published_at,
                    "updated_at": updated_at,
                    "url": url or f"{YOUTUBE_ORIGIN}/watch?v={video_id}",
                    "thumbnail": thumbnail,
                    "source": "youtube_rss",
                }
            )
    return videos


def text_or_empty(element: ET.Element | None) -> str:
    return element.text.strip() if element is not None and element.text else ""


def load_channel_videos(channel: str, limit: int) -> tuple[str, list[dict[str, Any]]]:
    channel_id = resolve_channel_id(channel)
    feed_url = f"{YOUTUBE_FEED}?{urllib.parse.urlencode({'channel_id': channel_id})}"
    xml_text = http_get_text(feed_url)
    return channel_id, parse_rss_feed(xml_text)[:limit]


def api_search(args: argparse.Namespace) -> list[dict[str, Any]]:
    api_key = args.api_key or os.environ.get("YOUTUBE_API_KEY")
    if not api_key:
        raise RecoveryError("Search mode requires --api-key or YOUTUBE_API_KEY.")

    params: dict[str, str] = {
        "part": "snippet",
        "type": "video",
        "order": "date",
        "maxResults": str(args.limit),
        "safeSearch": args.safe_search,
        "key": api_key,
    }
    if args.query:
        params["q"] = args.query
    if args.region:
        params["regionCode"] = args.region
    if args.language:
        params["relevanceLanguage"] = args.language
    if args.days is not None:
        published_after = dt.datetime.now(dt.UTC) - dt.timedelta(days=args.days)
        params["publishedAfter"] = published_after.isoformat(timespec="seconds").replace(
            "+00:00", "Z"
        )
    if args.channel:
        params["channelId"] = resolve_channel_id(args.channel)
    if args.chip:
        apply_chip_filter(params, args.chip)
    if args.topic:
        params["topicId"] = resolve_topic(args.topic)
    if args.category:
        params["videoCategoryId"] = resolve_category(args.category)
    if args.duration:
        params["videoDuration"] = args.duration

    url = f"{YOUTUBE_SEARCH_API}?{urllib.parse.urlencode(params)}"
    payload = json.loads(http_get_text(url))
    if "error" in payload:
        error = payload["error"]
        message = error.get("message", "YouTube API request failed")
        raise RecoveryError(message)
    videos = []
    for item in payload.get("items", []):
        video_id = item.get("id", {}).get("videoId")
        snippet = item.get("snippet", {})
        thumbnails = snippet.get("thumbnails", {})
        thumbnail = (
            thumbnails.get("high", {})
            or thumbnails.get("medium", {})
            or thumbnails.get("default", {})
        ).get("url", "")
        if video_id:
            videos.append(
                {
                    "video_id": video_id,
                    "title": snippet.get("title", ""),
                    "channel_title": snippet.get("channelTitle", ""),
                    "channel_id": snippet.get("channelId", ""),
                    "published_at": snippet.get("publishedAt", ""),
                    "description": snippet.get("description", ""),
                    "url": f"{YOUTUBE_ORIGIN}/watch?v={video_id}",
                    "thumbnail": thumbnail,
                    "source": "youtube_data_api",
                }
            )
    return videos


def resolve_topic(value: str) -> str:
    value = value.strip()
    if value.startswith("/m/"):
        return value
    try:
        return TOPIC_IDS[value.lower()]
    except KeyError as exc:
        known = ", ".join(sorted(TOPIC_IDS))
        raise RecoveryError(f"Unknown topic '{value}'. Known topics: {known}") from exc


def resolve_category(value: str) -> str:
    value = value.strip()
    if value.isdigit():
        return value
    try:
        return VIDEO_CATEGORY_IDS[value.lower()]
    except KeyError as exc:
        known = ", ".join(sorted(VIDEO_CATEGORY_IDS))
        raise RecoveryError(f"Unknown category '{value}'. Known categories: {known}") from exc


def apply_chip_filter(params: dict[str, str], chip: str) -> None:
    chip = chip.lower().strip()
    if chip in {"recent", "latest", "uploads"}:
        return
    if chip in {"short", "shorts"}:
        params["videoDuration"] = "short"
        return
    if chip in {"news", "education", "learning"}:
        params["videoCategoryId"] = resolve_category(chip)
        return
    if chip in TOPIC_IDS:
        params["topicId"] = TOPIC_IDS[chip]
        return
    if chip in VIDEO_CATEGORY_IDS:
        params["videoCategoryId"] = VIDEO_CATEGORY_IDS[chip]
        return
    known = ", ".join(["recent", "shorts", *sorted(set(TOPIC_IDS) | set(VIDEO_CATEGORY_IDS))])
    raise RecoveryError(f"Unknown chip '{chip}'. Known chips: {known}")


def cache_path(namespace: str, key_parts: dict[str, Any]) -> Path:
    raw = json.dumps(key_parts, sort_keys=True, default=str)
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    return CACHE_DIR / f"{namespace}_{digest}.json"


def read_cache(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def write_cache(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def format_json(videos: list[dict[str, Any]], metadata: dict[str, Any]) -> str:
    return json.dumps({"metadata": metadata, "videos": videos}, indent=2, ensure_ascii=False)


def format_markdown(videos: list[dict[str, Any]], metadata: dict[str, Any]) -> str:
    header = [
        f"# YouTube Recent Video Recovery",
        "",
        f"- Source: {metadata.get('source', 'unknown')}",
        f"- Generated: {metadata['generated_at']}",
    ]
    if metadata.get("stale_cache"):
        header.append("- Note: shown from local cache because the live request failed.")
    header.append("")
    body = []
    for index, video in enumerate(videos, start=1):
        body.extend(
            [
                f"{index}. [{video['title']}]({video['url']})",
                f"   - Channel: {video.get('channel_title', '')}",
                f"   - Published: {video.get('published_at', '')}",
            ]
        )
    return "\n".join(header + body) + "\n"


def format_html(videos: list[dict[str, Any]], metadata: dict[str, Any]) -> str:
    cards = []
    for video in videos:
        thumbnail = html.escape(video.get("thumbnail", ""), quote=True)
        title = html.escape(video.get("title", ""))
        url = html.escape(video.get("url", ""), quote=True)
        channel = html.escape(video.get("channel_title", ""))
        published = html.escape(video.get("published_at", ""))
        image = f'<img src="{thumbnail}" alt="">' if thumbnail else ""
        cards.append(
            textwrap.dedent(
                f"""
                <article class="card">
                  <a class="thumb" href="{url}">{image}</a>
                  <div>
                    <h2><a href="{url}">{title}</a></h2>
                    <p>{channel}</p>
                    <time>{published}</time>
                  </div>
                </article>
                """
            ).strip()
        )
    stale = "<p class=\"warn\">Shown from local cache because the live request failed.</p>" if metadata.get("stale_cache") else ""
    return textwrap.dedent(
        f"""\
        <!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>YouTube Recent Video Recovery</title>
          <style>
            body {{ margin: 0; font: 16px/1.45 system-ui, sans-serif; background: #f7f7f7; color: #151515; }}
            main {{ max-width: 920px; margin: 0 auto; padding: 32px 16px; }}
            h1 {{ font-size: 28px; margin: 0 0 8px; }}
            .meta {{ color: #555; margin-bottom: 24px; }}
            .warn {{ background: #fff4ce; border: 1px solid #e1c15c; padding: 10px 12px; border-radius: 6px; }}
            .card {{ display: grid; grid-template-columns: 168px 1fr; gap: 16px; padding: 14px 0; border-top: 1px solid #ddd; }}
            .thumb {{ display: block; width: 168px; aspect-ratio: 16 / 9; background: #ddd; overflow: hidden; border-radius: 6px; }}
            .thumb img {{ width: 100%; height: 100%; object-fit: cover; display: block; }}
            h2 {{ font-size: 18px; margin: 0 0 8px; }}
            a {{ color: #0645ad; text-decoration: none; }}
            a:hover {{ text-decoration: underline; }}
            p, time {{ color: #555; margin: 0 0 4px; }}
            @media (max-width: 620px) {{
              .card {{ grid-template-columns: 1fr; }}
              .thumb {{ width: 100%; }}
            }}
          </style>
        </head>
        <body>
          <main>
            <h1>YouTube Recent Video Recovery</h1>
            <p class="meta">Source: {html.escape(metadata.get("source", "unknown"))} | Generated: {html.escape(metadata["generated_at"])}</p>
            {stale}
            {''.join(cards)}
          </main>
        </body>
        </html>
        """
    )


def write_or_print(text: str, output: str | None) -> None:
    if output:
        Path(output).write_text(text, encoding="utf-8")
    else:
        print(text, end="")


def run_with_cache(namespace: str, key: dict[str, Any], fetch: Any, no_cache: bool) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    path = cache_path(namespace, key)
    generated_at = dt.datetime.now(dt.UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    metadata = {"source": namespace, "generated_at": generated_at, "cache_path": str(path)}
    try:
        videos = fetch()
    except Exception as exc:
        if no_cache:
            raise
        cached = read_cache(path)
        if cached:
            metadata.update(cached.get("metadata", {}))
            metadata["generated_at"] = generated_at
            metadata["stale_cache"] = True
            metadata["live_error"] = str(exc)
            return cached.get("videos", []), metadata
        raise
    payload = {"metadata": metadata, "videos": videos}
    if not no_cache:
        write_cache(path, payload)
    return videos, metadata


def add_output_options(parser: argparse.ArgumentParser, *, defaults: bool) -> None:
    default = None if defaults else argparse.SUPPRESS
    parser.add_argument(
        "--format",
        choices=["markdown", "json", "html"],
        default="markdown" if defaults else default,
        help="Output format.",
    )
    parser.add_argument(
        "--output",
        default=default,
        help="Write output to this file instead of stdout.",
    )
    parser.add_argument(
        "--no-cache",
        action="store_true",
        default=False if defaults else default,
        help="Do not write or read local cache.",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Recover recent public YouTube video metadata when UI tabs/chips disappear."
    )
    add_output_options(parser, defaults=True)
    subparsers = parser.add_subparsers(dest="mode", required=True)

    channel = subparsers.add_parser("channel", help="Read a channel's public uploads feed.")
    add_output_options(channel, defaults=False)
    channel.add_argument("channel", help="Channel id, /channel/ URL, @handle, or channel URL.")
    channel.add_argument("--limit", type=int, default=25, help="Maximum videos to return.")

    search = subparsers.add_parser("search", help="Use YouTube Data API search ordered by date.")
    add_output_options(search, defaults=False)
    search.add_argument("--api-key", help="YouTube Data API key. Defaults to YOUTUBE_API_KEY.")
    search.add_argument("--query", "-q", help="Optional search query.")
    search.add_argument("--chip", help="Preset chip such as recent, music, gaming, news, sports, shorts.")
    search.add_argument("--topic", help="Curated topic key or /m/... topic id.")
    search.add_argument("--category", help="Video category key or numeric category id.")
    search.add_argument("--channel", help="Restrict search to a channel id, @handle, or channel URL.")
    search.add_argument("--duration", choices=["any", "long", "medium", "short"])
    search.add_argument("--days", type=float, default=7, help="Only include videos from the last N days.")
    search.add_argument("--region", default="US", help="ISO 3166-1 alpha-2 region code.")
    search.add_argument("--language", default="en", help="ISO 639-1 relevance language.")
    search.add_argument(
        "--safe-search",
        choices=["moderate", "none", "strict"],
        default="moderate",
        help="YouTube API safeSearch setting.",
    )
    search.add_argument("--limit", type=int, default=25, help="Maximum videos to return, up to 50.")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if getattr(args, "limit", 25) < 1 or getattr(args, "limit", 25) > 50:
        parser.error("--limit must be between 1 and 50")

    try:
        if args.mode == "channel":
            channel_id = resolve_channel_id(args.channel)

            def fetch_channel() -> list[dict[str, Any]]:
                _, videos = load_channel_videos(channel_id, args.limit)
                return videos

            videos, metadata = run_with_cache(
                "channel_feed",
                {"channel_id": channel_id, "limit": args.limit},
                fetch_channel,
                args.no_cache,
            )
            metadata["channel_id"] = channel_id
        else:
            key = {
                "query": args.query,
                "chip": args.chip,
                "topic": args.topic,
                "category": args.category,
                "channel": args.channel,
                "duration": args.duration,
                "days": args.days,
                "region": args.region,
                "language": args.language,
                "safe_search": args.safe_search,
                "limit": args.limit,
            }
            videos, metadata = run_with_cache("api_search", key, lambda: api_search(args), args.no_cache)

        if args.format == "json":
            output = format_json(videos, metadata)
        elif args.format == "html":
            output = format_html(videos, metadata)
        else:
            output = format_markdown(videos, metadata)
        write_or_print(output, args.output)
    except (RecoveryError, urllib.error.URLError, TimeoutError, ET.ParseError, json.JSONDecodeError) as exc:
        print(f"youtube_recent_recovery: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

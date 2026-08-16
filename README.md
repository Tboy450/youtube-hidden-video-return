# YouTube Hidden Video Return

This is a Return YouTube Dislike-style recovery project for hidden or missing
YouTube video-list results.

Return YouTube Dislike works because it keeps its own database keyed by YouTube
video IDs. This project uses the same broad idea, but for lists:

- record what the YouTube UI actually rendered;
- record what public metadata paths such as channel RSS or the YouTube Data API
  returned;
- compare the two and save videos that appear in one source but not the other;
- optionally submit public channel/search snapshots to a shared API.

It does not change YouTube's servers or restore private/deleted videos. It
rebuilds a separate list from public metadata, rendered UI snapshots, imported
community snapshots, and local cache.

## Browser Userscript

Install `youtube-recovery.user.js` in a userscript manager such as Tampermonkey,
then open YouTube. A small recovery toolbar appears on YouTube pages.

- `Channel Recent` works on channel pages without an API key by reading the
  channel's public RSS upload feed.
- `Recent`, `Music`, `Gaming`, `News`, `Sports`, `Learning`, and `Shorts` use
  the YouTube Data API and need an API key in `Settings`.
- `Seen Here` restores videos captured from the rendered YouTube UI.
- `Compare` shows source/API/feed videos that are absent from the current or
  saved YouTube UI snapshot.
- `Export` and `Import` move UI snapshots, source snapshots, and mismatch
  reports between installs.
- If a live request fails, the userscript can show the last locally cached result
  list for that same channel or chip.

The userscript is local-only by default. Optional community submission is
configured in `Settings` and should only be used for public channel/search
contexts.

## Optional Shared API

The public/shared backend is in `server/hidden_video_api.py`. It uses only the
Python standard library and SQLite:

```bash
python3 server/hidden_video_api.py --host 127.0.0.1 --port 8765
```

Then configure the userscript's community API URL as:

```text
http://127.0.0.1:8765
```

See `API.md` and `server/README.md` for endpoint details.

## Command Line

Channel upload recovery does not require an API key:

```bash
python3 cli/youtube_recent_recovery.py channel https://www.youtube.com/@GoogleDevelopers --limit 20
```

Topic/chip-style recovery requires a YouTube Data API key:

```bash
YOUTUBE_API_KEY=your_key_here \
python3 cli/youtube_recent_recovery.py search --chip gaming --days 2 --limit 25 --format html --output gaming.html
```

Useful examples:

```bash
python3 cli/youtube_recent_recovery.py channel UC_x5XG1OV2P6uZZ5FSM9Ttw --format json
python3 cli/youtube_recent_recovery.py search --chip music --query "live performance" --days 7
python3 cli/youtube_recent_recovery.py search --category news --region US --days 1
```

## Limits

Recoverable:

- Public channel uploads that are missing because the channel page UI changed or
  failed to render.
- Public API search results ordered by upload date for supported topic/category
  filters.
- Videos previously captured from the rendered UI.
- Imported/shared public channel/search snapshots.
- Last successful results cached by the userscript or CLI.

Not recoverable:

- Deleted videos.
- Private videos.
- Unlisted videos that are not present in public feeds or API responses.
- Region, age, copyright, or account-restricted results that YouTube does not
  return to the current request.
- YouTube's exact recommendation ranking behind the native home-page chips.
- Direct restoration inside the native YouTube mobile app without an overlay,
  companion app, or unsupported app patching.

The stable metadata path for channel uploads is the channel's uploads feed or
uploads playlist. The stable metadata path for Music/Gaming/etc. is the YouTube
Data API `search.list` endpoint with `order=date` plus topic/category filters.

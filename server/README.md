# Hidden Video Return API

This is the optional public/shared backend for the YouTube recovery userscript.
It is intentionally small: Python standard library plus SQLite.

Run locally:

```bash
python3 server/hidden_video_api.py --host 127.0.0.1 --port 8765
```

Health check:

```bash
curl http://127.0.0.1:8765/health
```

Submit a snapshot:

```bash
curl -X POST http://127.0.0.1:8765/api/v1/snapshots \
  -H 'content-type: application/json' \
  -d '{
    "schema": 2,
    "provider": "youtube_rss",
    "observedAt": "2026-08-16T00:00:00Z",
    "context": {
      "key": "channel:UC_x5XG1OV2P6uZZ5FSM9Ttw:uploads:",
      "type": "channel",
      "label": "Google for Developers uploads",
      "channelId": "UC_x5XG1OV2P6uZZ5FSM9Ttw",
      "publicContext": true
    },
    "videos": [
      {
        "videoId": "example12345",
        "title": "Example video",
        "channelTitle": "Example channel",
        "publishedAt": "2026-08-16T00:00:00Z",
        "url": "https://www.youtube.com/watch?v=example12345",
        "rank": 1,
        "source": "youtube_rss"
      }
    ]
  }'
```

Read aggregate records:

```bash
curl 'http://127.0.0.1:8765/api/v1/contexts'
curl 'http://127.0.0.1:8765/api/v1/context?key=channel:UC_x5XG1OV2P6uZZ5FSM9Ttw:uploads:'
curl 'http://127.0.0.1:8765/api/v1/mismatches?key=channel:UC_x5XG1OV2P6uZZ5FSM9Ttw:uploads:'
```

## Privacy Rules

Do not submit private surfaces such as the home feed, subscriptions feed, watch
history, account pages, or personalized recommendation panels. The userscript is
local-only by default and only submits channel/search snapshots when explicitly
configured.

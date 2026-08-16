# Public API Sketch

The project mirrors the useful part of Return YouTube Dislike's architecture:
a browser client records what it sees, a backend stores records by stable IDs,
and the client injects a recovered view back into YouTube.

For hidden video lists, the stable key is not only `videoId`; it is:

- `context.key`: normalized page/search/channel/chip context.
- `videoId`: YouTube video ID.
- `provider`: `youtube_ui`, `youtube_rss`, `youtube_data_api`, or another source.
- `observedAt`: when that provider saw the video in that context.

## Endpoints

`POST /api/v1/snapshots`

Stores a public channel/search snapshot.

`GET /api/v1/contexts`

Lists recently observed contexts.

`GET /api/v1/context?key=...`

Returns aggregate videos for one context.

`GET /api/v1/mismatches?key=...`

Compares source providers against `youtube_ui` for one exact context and returns
`sourceOnly` plus `uiOnly` lists.

## What This Can Prove

It can show that one metadata path or one user's UI saw a public video while
another UI snapshot did not.

It cannot prove why YouTube omitted a video. A mismatch may come from ranking,
pagination, region/account restrictions, age gates, cache timing, experiments,
or an actual UI/result omission.

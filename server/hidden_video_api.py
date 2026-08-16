#!/usr/bin/env python3
"""Small opt-in API for pooling public YouTube video-list snapshots.

The service stores two kinds of snapshots:

* youtube_ui: videos rendered in the YouTube web UI.
* youtube_rss/youtube_data_api/etc.: videos returned by metadata paths.

It deliberately accepts only contexts marked public by the client. Do not use it
for private home feeds, subscriptions, account pages, cookies, or watch history.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sqlite3
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse


MAX_BODY_BYTES = 1_000_000
MAX_VIDEOS = 100

SCHEMA = """
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  context_key TEXT NOT NULL,
  context_type TEXT NOT NULL,
  context_label TEXT NOT NULL,
  context_json TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS videos (
  video_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  channel_title TEXT NOT NULL,
  published_at TEXT NOT NULL,
  url TEXT NOT NULL,
  thumbnail TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshot_videos (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  video_id TEXT NOT NULL REFERENCES videos(video_id) ON DELETE CASCADE,
  rank INTEGER NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, video_id)
);

CREATE INDEX IF NOT EXISTS idx_snapshots_context ON snapshots(context_key, provider, observed_at);
CREATE INDEX IF NOT EXISTS idx_snapshot_videos_video ON snapshot_videos(video_id);
"""


def utc_now() -> str:
    return dt.datetime.now(dt.UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def open_db(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(path)
    connection.row_factory = sqlite3.Row
    connection.executescript(SCHEMA)
    return connection


def clean_text(value: Any, limit: int = 500) -> str:
    return str(value or "").replace("\x00", "").strip()[:limit]


def normalize_video(item: dict[str, Any], rank: int) -> dict[str, Any] | None:
    video_id = clean_text(item.get("videoId") or item.get("video_id"), 32)
    if not video_id:
        return None
    return {
        "video_id": video_id,
        "title": clean_text(item.get("title"), 300) or "Untitled",
        "channel_title": clean_text(item.get("channelTitle") or item.get("channel_title"), 200),
        "published_at": clean_text(item.get("publishedAt") or item.get("published_at"), 80),
        "url": clean_text(item.get("url"), 500) or f"https://www.youtube.com/watch?v={video_id}",
        "thumbnail": clean_text(item.get("thumbnail"), 500),
        "rank": int(item.get("rank") or rank),
        "source": clean_text(item.get("source"), 80),
    }


def validate_snapshot(payload: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    provider = clean_text(payload.get("provider"), 80)
    context = payload.get("context") if isinstance(payload.get("context"), dict) else {}
    videos = payload.get("videos") if isinstance(payload.get("videos"), list) else []

    if not provider:
        raise ValueError("provider is required")
    if context.get("publicContext") is not True:
        raise ValueError("context.publicContext must be true")
    if context.get("type") not in {"channel", "search"}:
        raise ValueError("only public channel/search contexts are accepted")
    if not clean_text(context.get("key"), 300):
        raise ValueError("context.key is required")

    normalized_context = {
        "key": clean_text(context.get("key"), 300),
        "type": clean_text(context.get("type"), 40),
        "label": clean_text(context.get("label"), 300),
        "channelId": clean_text(context.get("channelId"), 80),
        "query": clean_text(context.get("query"), 200),
        "chip": clean_text(context.get("chip"), 80),
        "region": clean_text(context.get("region"), 8),
        "language": clean_text(context.get("language"), 12),
        "days": context.get("days"),
        "publicContext": True,
    }

    normalized_videos = []
    for index, item in enumerate(videos[:MAX_VIDEOS], start=1):
        if isinstance(item, dict):
            video = normalize_video(item, index)
            if video:
                normalized_videos.append(video)
    if not normalized_videos:
        raise ValueError("videos must contain at least one video")

    snapshot = {
        "provider": provider,
        "context": normalized_context,
        "observed_at": clean_text(payload.get("observedAt"), 80) or utc_now(),
    }
    return snapshot, normalized_videos


class HiddenVideoHandler(BaseHTTPRequestHandler):
    server_version = "HiddenVideoReturn/0.1"

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_cors_headers()
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        try:
            if parsed.path == "/health":
                self.send_json({"ok": True, "time": utc_now()})
            elif parsed.path == "/api/v1/contexts":
                self.send_json({"contexts": self.list_contexts()})
            elif parsed.path == "/api/v1/context":
                key = clean_text(first(query, "key"), 300)
                if not key:
                    self.send_error_json(400, "key is required")
                    return
                limit = bounded_int(first(query, "limit"), 50, 1, 100)
                self.send_json({"key": key, "videos": self.aggregate_context(key, limit)})
            elif parsed.path == "/api/v1/mismatches":
                key = clean_text(first(query, "key"), 300)
                if not key:
                    self.send_error_json(400, "key is required")
                    return
                self.send_json(self.compute_mismatches(key))
            else:
                self.send_error_json(404, "not found")
        except Exception as exc:  # noqa: BLE001 - keep API error JSON simple.
            self.send_error_json(500, str(exc))

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path != "/api/v1/snapshots":
            self.send_error_json(404, "not found")
            return

        content_length = int(self.headers.get("content-length") or 0)
        if content_length <= 0 or content_length > MAX_BODY_BYTES:
            self.send_error_json(413, "request body is empty or too large")
            return

        try:
            payload = json.loads(self.rfile.read(content_length))
            snapshot, videos = validate_snapshot(payload)
            snapshot_id = self.store_snapshot(snapshot, videos)
            self.send_json({"ok": True, "snapshotId": snapshot_id, "videoCount": len(videos)}, status=201)
        except json.JSONDecodeError:
            self.send_error_json(400, "invalid JSON")
        except ValueError as exc:
            self.send_error_json(400, str(exc))
        except Exception as exc:  # noqa: BLE001 - keep API error JSON simple.
            self.send_error_json(500, str(exc))

    def store_snapshot(self, snapshot: dict[str, Any], videos: list[dict[str, Any]]) -> int:
        received_at = utc_now()
        context = snapshot["context"]
        with open_db(self.server.db_path) as db:  # type: ignore[attr-defined]
            cursor = db.execute(
                """
                INSERT INTO snapshots (
                  provider, context_key, context_type, context_label, context_json,
                  observed_at, received_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    snapshot["provider"],
                    context["key"],
                    context["type"],
                    context["label"],
                    json.dumps(context, sort_keys=True),
                    snapshot["observed_at"],
                    received_at,
                ),
            )
            snapshot_id = int(cursor.lastrowid)
            for video in videos:
                db.execute(
                    """
                    INSERT INTO videos (
                      video_id, title, channel_title, published_at, url, thumbnail, last_seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(video_id) DO UPDATE SET
                      title=excluded.title,
                      channel_title=excluded.channel_title,
                      published_at=excluded.published_at,
                      url=excluded.url,
                      thumbnail=excluded.thumbnail,
                      last_seen_at=excluded.last_seen_at
                    """,
                    (
                        video["video_id"],
                        video["title"],
                        video["channel_title"],
                        video["published_at"],
                        video["url"],
                        video["thumbnail"],
                        received_at,
                    ),
                )
                db.execute(
                    """
                    INSERT OR IGNORE INTO snapshot_videos (snapshot_id, video_id, rank, source)
                    VALUES (?, ?, ?, ?)
                    """,
                    (snapshot_id, video["video_id"], video["rank"], video["source"] or snapshot["provider"]),
                )
            db.commit()
        return snapshot_id

    def list_contexts(self) -> list[dict[str, Any]]:
        with open_db(self.server.db_path) as db:  # type: ignore[attr-defined]
            rows = db.execute(
                """
                SELECT context_key, context_type, context_label, MAX(received_at) AS last_received_at,
                       COUNT(*) AS snapshot_count
                FROM snapshots
                GROUP BY context_key, context_type, context_label
                ORDER BY last_received_at DESC
                LIMIT 100
                """
            ).fetchall()
        return [dict(row) for row in rows]

    def aggregate_context(self, key: str, limit: int) -> list[dict[str, Any]]:
        with open_db(self.server.db_path) as db:  # type: ignore[attr-defined]
            rows = db.execute(
                """
                SELECT v.video_id, v.title, v.channel_title, v.published_at, v.url, v.thumbnail,
                       MIN(sv.rank) AS best_rank,
                       MAX(s.observed_at) AS last_observed_at,
                       GROUP_CONCAT(DISTINCT s.provider) AS providers,
                       COUNT(DISTINCT s.id) AS snapshot_count
                FROM snapshot_videos sv
                JOIN snapshots s ON s.id = sv.snapshot_id
                JOIN videos v ON v.video_id = sv.video_id
                WHERE s.context_key = ?
                GROUP BY v.video_id
                ORDER BY best_rank ASC, last_observed_at DESC
                LIMIT ?
                """,
                (key, limit),
            ).fetchall()
        return [dict(row) for row in rows]

    def compute_mismatches(self, key: str) -> dict[str, Any]:
        with open_db(self.server.db_path) as db:  # type: ignore[attr-defined]
            source_rows = db.execute(
                """
                SELECT DISTINCT v.video_id, v.title, v.channel_title, v.published_at, v.url, v.thumbnail
                FROM snapshot_videos sv
                JOIN snapshots s ON s.id = sv.snapshot_id
                JOIN videos v ON v.video_id = sv.video_id
                WHERE s.context_key = ? AND s.provider != 'youtube_ui'
                """,
                (key,),
            ).fetchall()
            ui_rows = db.execute(
                """
                SELECT DISTINCT v.video_id, v.title, v.channel_title, v.published_at, v.url, v.thumbnail
                FROM snapshot_videos sv
                JOIN snapshots s ON s.id = sv.snapshot_id
                JOIN videos v ON v.video_id = sv.video_id
                WHERE s.context_key = ? AND s.provider = 'youtube_ui'
                """,
                (key,),
            ).fetchall()

        source_by_id = {row["video_id"]: dict(row) for row in source_rows}
        ui_by_id = {row["video_id"]: dict(row) for row in ui_rows}
        source_only = [video for video_id, video in source_by_id.items() if video_id not in ui_by_id]
        ui_only = [video for video_id, video in ui_by_id.items() if video_id not in source_by_id]
        return {
            "key": key,
            "sourceCount": len(source_by_id),
            "uiCount": len(ui_by_id),
            "overlapCount": len(set(source_by_id) & set(ui_by_id)),
            "sourceOnly": source_only,
            "uiOnly": ui_only,
        }

    def send_json(self, payload: dict[str, Any], status: int = 200) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_cors_headers()
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_error_json(self, status: int, message: str) -> None:
        self.send_json({"ok": False, "error": message}, status=status)

    def send_cors_headers(self) -> None:
        self.send_header("access-control-allow-origin", "*")
        self.send_header("access-control-allow-methods", "GET, POST, OPTIONS")
        self.send_header("access-control-allow-headers", "content-type")

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"{self.address_string()} - {fmt % args}")


def first(query: dict[str, list[str]], key: str) -> str:
    values = query.get(key) or []
    return values[0] if values else ""


def bounded_int(value: str, default: int, minimum: int, maximum: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, parsed))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run the YouTube Hidden Video Return API.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--db", default="youtube-hidden-video-return.sqlite3")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    db_path = Path(args.db).expanduser().resolve()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with open_db(db_path):
        pass

    server = HTTPServer((args.host, args.port), HiddenVideoHandler)
    server.db_path = db_path  # type: ignore[attr-defined]
    print(f"Hidden Video Return API listening on http://{args.host}:{args.port}")
    print(f"SQLite database: {db_path}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

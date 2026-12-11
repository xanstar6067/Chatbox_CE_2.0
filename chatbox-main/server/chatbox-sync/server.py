"""Personal, end-to-end encrypted Chatbox sync. Python 3.12+, no packages required.

Only opaque ciphertext and deletion markers are stored here. Bind to loopback
and put a trusted HTTPS reverse proxy in front of this service.
"""

import base64
import hashlib
import json
import os
import re
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

MAX_BODY = 32 * 1024 * 1024
MAX_VAULT_BYTES = 512 * 1024 * 1024
MAX_TOTAL_BYTES = 1024 * 1024 * 1024
ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,160}\Z")
TOKEN_PATTERN = re.compile(r"Bearer [a-f0-9]{64}\Z")


class Store:
    def __init__(self, path):
        self.path = str(path)
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS vaults (id TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS records (
                    vault TEXT NOT NULL REFERENCES vaults(id),
                    id TEXT NOT NULL, revision INTEGER NOT NULL,
                    value TEXT, PRIMARY KEY (vault, id));
                CREATE TABLE IF NOT EXISTS sequence (value INTEGER NOT NULL);
                INSERT INTO sequence SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM sequence);
                CREATE INDEX IF NOT EXISTS changes ON records(vault, revision);
            """)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def exists(self, vault):
        with self.connect() as db:
            return db.execute("SELECT 1 FROM vaults WHERE id=?", (vault,)).fetchone() is not None

    def create(self, vault):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if self.exists(vault):
                return 200
            if db.execute("SELECT COUNT(*) FROM vaults").fetchone()[0] >= 32:
                return 507
            db.execute("INSERT INTO vaults VALUES (?)", (vault,))
            return 201

    def revision(self, vault):
        with self.connect() as db:
            return db.execute("SELECT COALESCE(MAX(revision),0) FROM records WHERE vault=?", (vault,)).fetchone()[0]

    def get(self, vault, record_id):
        with self.connect() as db:
            row = db.execute("SELECT id,revision,value FROM records WHERE vault=? AND id=?", (vault, record_id)).fetchone()
            return dict(zip(("id", "revision", "value"), row)) if row else None

    def changes(self, vault, cursor, metadata=False):
        with self.connect() as db:
            # Bound both count and bytes; a single large record may exceed the
            # page budget, but never MAX_BODY. Latest rows are sufficient because
            # tombstones are retained permanently and revisions never repeat.
            rows, size = [], 0
            selection = "id,revision,value IS NULL" if metadata else "id,revision,value"
            for row in db.execute(
                f"SELECT {selection} FROM records WHERE vault=? AND revision>? ORDER BY revision LIMIT 100",
                (vault, cursor),
            ):
                if metadata:
                    record = {"id": row[0], "revision": row[1]}
                    if row[2]:
                        record["value"] = None
                    rows.append(record)
                else:
                    rows.append(dict(zip(("id", "revision", "value"), row)))
                    size += len(row[2] or "")
                if size >= 2 * 1024 * 1024:
                    break
            next_cursor = rows[-1]["revision"] if rows else cursor
            more = db.execute(
                "SELECT 1 FROM records WHERE vault=? AND revision>? LIMIT 1", (vault, next_cursor)
            ).fetchone() is not None
            return {"records": rows, "cursor": next_cursor, "hasMore": more}

    def put(self, vault, record_id, base_revision, value):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            old = db.execute(
                "SELECT revision, LENGTH(CAST(value AS BLOB)) FROM records WHERE vault=? AND id=?", (vault, record_id)
            ).fetchone()
            if (old[0] if old else 0) != base_revision:
                return 409, {"error": "revision_conflict"}
            growth = len(value or "") - (old[1] or 0) if old else len(value or "")
            if growth > 0:
                # Ciphertext is ASCII. BLOB length uses SQLite's stored size,
                # rather than reading every chat body to count text characters.
                used = db.execute("SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB))),0) FROM records WHERE vault=?", (vault,)).fetchone()[0]
                total = db.execute("SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB))),0) FROM records").fetchone()[0]
                if used + growth > MAX_VAULT_BYTES or total + growth > MAX_TOTAL_BYTES:
                    return 507, {"error": "storage_full"}
            if not old and db.execute("SELECT COUNT(*) FROM records WHERE vault=?", (vault,)).fetchone()[0] >= 10000:
                return 507, {"error": "record_limit"}
            db.execute("UPDATE sequence SET value=value+1")
            revision = db.execute("SELECT value FROM sequence").fetchone()[0]
            db.execute("INSERT OR REPLACE INTO records VALUES (?, ?, ?, ?)", (vault, record_id, revision, value))
            return 200, {"revision": revision}


class SyncServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, store):
        self.store = store
        self.slots = threading.BoundedSemaphore(8)
        self.rate_lock = threading.Lock()
        self.rate = {}
        self.changed = threading.Condition()
        # Reserve request slots for writes and downloads even with many devices.
        self.watchers = threading.BoundedSemaphore(4)
        super().__init__(address, Handler)

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()


class Handler(BaseHTTPRequestHandler):
    server_version = "ChatboxSync/1"

    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def log_message(self, fmt, *args):
        # Never log authorization, ciphertext or conversation IDs.
        pass

    def reply(self, status, data):
        body = json.dumps(data, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.reply(200, {})

    def do_GET(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch()

    def do_PUT(self):
        self.dispatch()

    def dispatch(self):
        try:
            self.route()
        except (ValueError, KeyError, TypeError, UnicodeError):
            self.reply(400, {"error": "invalid_request"})
        except (TimeoutError, BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            self.reply(500, {"error": "server_error"})

    def route(self):
        url = urlsplit(self.path)
        if self.command == "GET" and url.path == "/health":
            return self.reply(200, {"service": "chatbox-sync", "version": 1})
        auth = self.headers.get("Authorization", "")
        if not TOKEN_PATTERN.fullmatch(auth):
            return self.reply(401, {"error": "unauthorized"})
        vault = hashlib.sha256(auth.encode()).hexdigest()
        # Limit per credential, including requests for nonexistent vaults.
        # A separate global concurrency cap bounds resource use as well.
        now = time.monotonic()
        with self.server.rate_lock:
            self.server.rate = {key: val for key, val in self.server.rate.items() if now - val[0] < 60}
            start, count = self.server.rate.get(vault, (now, 0))
            if count >= 600 or (vault not in self.server.rate and len(self.server.rate) >= 1024):
                return self.reply(429, {"error": "rate_limited"})
            self.server.rate[vault] = (start, count + 1)
        if url.path == "/v1/vault" and self.command == "POST":
            return self.reply(self.server.store.create(vault), {"version": 1})
        if not self.server.store.exists(vault):
            return self.reply(404, {"error": "vault_not_found"})
        if url.path == "/v1/vault" and self.command == "GET":
            return self.reply(200, {"version": 1})
        if url.path == "/v1/head" and self.command == "GET":
            return self.reply(200, {"revision": self.server.store.revision(vault)})
        if url.path == "/v1/watch" and self.command == "GET":
            after = int(parse_qs(url.query).get("revision", ["0"])[0])
            if after < 0:
                raise ValueError()
            if not self.server.watchers.acquire(blocking=False):
                return self.reply(429, {"error": "watch_limit"})
            try:
                deadline = time.monotonic() + 25
                with self.server.changed:
                    revision = self.server.store.revision(vault)
                    while revision == after and time.monotonic() < deadline:
                        self.server.changed.wait(deadline - time.monotonic())
                        revision = self.server.store.revision(vault)
                return self.reply(200, {"revision": revision})
            finally:
                self.server.watchers.release()
        if url.path == "/v1/changes" and self.command == "GET":
            query = parse_qs(url.query)
            cursor = int(query.get("cursor", ["0"])[0])
            if cursor < 0:
                raise ValueError()
            return self.reply(200, self.server.store.changes(vault, cursor, query.get("metadata") == ["1"]))
        if url.path.startswith("/v1/records/") and self.command == "GET":
            record_id = url.path.removeprefix("/v1/records/")
            if not ID_PATTERN.fullmatch(record_id):
                raise ValueError()
            record = self.server.store.get(vault, record_id)
            return self.reply(200, record) if record else self.reply(404, {"error": "not_found"})
        if url.path.startswith("/v1/records/") and self.command == "PUT":
            record_id = url.path.removeprefix("/v1/records/")
            if not ID_PATTERN.fullmatch(record_id):
                raise ValueError()
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_BODY:
                return self.reply(413, {"error": "record_too_large"})
            body = json.loads(self.rfile.read(length))
            revision, value = body["baseRevision"], body["value"]
            if type(revision) is not int or revision < 0:
                raise ValueError()
            if value is not None:
                if not isinstance(value, str) or not value.startswith("v1."):
                    raise ValueError()
                encrypted = base64.b64decode(value[3:], validate=True)
                if len(encrypted) < 28:
                    raise ValueError()
            status, result = self.server.store.put(vault, record_id, revision, value)
            if status == 200:
                with self.server.changed:
                    self.server.changed.notify_all()
            return self.reply(status, result)
        self.reply(404, {"error": "not_found"})


if __name__ == "__main__":
    os.umask(0o077)
    path = Path(os.environ.get("CHATBOX_SYNC_DB", "/var/lib/chatbox-sync/sync.sqlite3"))
    path.parent.mkdir(parents=True, exist_ok=True)
    server = SyncServer(("127.0.0.1", int(os.environ.get("CHATBOX_SYNC_PORT", "5210"))), Store(path))
    server.serve_forever()

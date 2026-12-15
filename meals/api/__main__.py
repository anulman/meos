"""Private, systemd socket-activated HTTP API for the meals store."""
import json
import os
import socket
import socketserver
import sys
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlsplit

MAX_BODY = 150_000


def number(query, key, default, minimum, maximum):
    raw = query.get(key, [str(default)])[0]
    if not raw.isascii() or not raw.isdecimal() or len(raw) > 10:
        raise ValueError("Invalid pagination")
    value = int(raw)
    if not minimum <= value <= maximum:
        raise ValueError("Invalid pagination")
    return value


def command(value):
    if not isinstance(value, dict) or set(value) - {
        "op", "table", "id", "revision", "fields", "idempotencyKey"
    }:
        raise ValueError("Invalid command")
    op = value.get("op")
    if op not in ("create", "update", "delete"):
        raise ValueError("Invalid operation")
    def require_string(key):
        if not isinstance(value.get(key), str) or not value[key].strip():
            raise ValueError("Missing or invalid identity")
    require_string("table")
    require_string("idempotencyKey")
    if op != "create":
        require_string("id")
        if type(value.get("revision")) is not int or value["revision"] < 1:
            raise ValueError("Missing or invalid revision")
    else:
        if "revision" in value:
            raise ValueError("Create must not include revision")
        if "id" in value:
            require_string("id")
    if "fields" in value and not isinstance(value["fields"], dict):
        raise ValueError("Invalid fields")
    if op == "delete" and "fields" in value:
        raise ValueError("Delete must not include fields")
    return value


def invalid_constant(_):
    raise ValueError("Invalid JSON constant")


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(5)
        super().setup()

    def log_message(self, *_):
        pass  # Do not log query strings, payloads, or local principal data.

    def reply(self, status, value):
        body = json.dumps(value, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def dispatch(self):
        target = urlsplit(self.path)
        if not self.path.startswith("/") or self.path.startswith("//") or target.fragment:
            raise ValueError("Invalid request target")
        db, store = self.server.db, self.server.store
        if self.command == "GET":
            if target.path == "/api/meals/workflow" and not target.query:
                return 200, store.workflow(db)
            if target.path == "/api/meals/catalog" and not target.query:
                return 200, store.catalog(db)
            if target.path == "/api/meals/rows":
                query = parse_qs(target.query, keep_blank_values=True, strict_parsing=True,
                                 max_num_fields=4, errors="strict")
                if set(query) - {"table", "view", "offset", "limit"} or any(
                    len(values) != 1 or not values[0] for values in query.values()
                ) or "table" not in query:
                    raise ValueError("Invalid rows query")
                return 200, store.rows(
                    db, query["table"][0], query.get("view", [None])[0],
                    number(query, "offset", 0, 0, 2147483647),
                    number(query, "limit", 100, 1, 100),
                )
        if self.command == "POST" and target.path == "/api/meals/mutate" and not target.query:
            if self.headers.get_content_type() != "application/json":
                return 415, {"error": "application/json required"}
            sizes = self.headers.get_all("Content-Length", [])
            if self.headers.get("Transfer-Encoding") or len(sizes) != 1:
                raise ValueError("Invalid body framing")
            if not sizes[0].isascii() or not sizes[0].isdecimal() or len(sizes[0]) > 10:
                raise ValueError("Invalid body size")
            length = int(sizes[0])
            if length > MAX_BODY:
                return 413, {"error": "Request too large"}
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("Incomplete body")
            return 200, store.mutate(db, command(json.loads(raw, parse_constant=invalid_constant)))
        return 404, {"error": "Not found"}

    def handle_api(self):
        try:
            status, payload = self.dispatch()
        except (ValueError, RecursionError):
            status, payload = 400, {"error": "Invalid meals request or stale revision"}
        except Exception:
            status, payload = 500, {"error": "Meals store unavailable"}
        try:
            self.reply(status, payload)
        except (ValueError, TypeError, RecursionError):
            self.reply(500, {"error": "Invalid meals store response"})

    do_GET = do_POST = handle_api


class Server(socketserver.UnixStreamServer):
    def __init__(self, listener, db, store):
        super().__init__(listener.getsockname(), Handler, bind_and_activate=False)
        self.socket.close()
        self.socket = listener
        self.db = db
        self.store = store

    def handle_error(self, *_):
        pass  # Socket failures must not print private request data.


def main():
    import meals.store as store

    if len(sys.argv) != 2 or not os.path.isabs(sys.argv[1]):
        raise SystemExit("Usage: python3 -m meals.api /absolute/database.sqlite")
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise SystemExit("Exactly one systemd Unix listener is required")
    listener = socket.socket(fileno=3)
    if (listener.family != socket.AF_UNIX or listener.type != socket.SOCK_STREAM
            or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)
            or not os.path.isabs(listener.getsockname())):
        raise SystemExit("A filesystem Unix stream listener is required")
    os.set_inheritable(3, False)
    os.umask(0o077)
    with Server(listener, sys.argv[1], store) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()

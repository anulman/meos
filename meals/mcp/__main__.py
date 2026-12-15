"""A newline-delimited MCP stdio client of the private meals HTTP service."""
import http.client
import json
import os
import socket
import sys
from urllib.parse import urlencode

MAX_MESSAGE = 200_000
MAX_RESPONSE = 64 * 1024 * 1024
VERSIONS = {"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}
STRING = {"type": "string", "minLength": 1}


def schema(properties=None, required=()):
    return {"type": "object", "properties": properties or {},
            "required": list(required), "additionalProperties": False}


TOOLS = [
    {"name": "meals_catalog", "description": "List meal tables, views and fields.",
     "inputSchema": schema()},
    {"name": "meals_rows", "description": "Read one page of a meal table or view.",
     "inputSchema": schema({"table": STRING, "view": STRING,
                            "offset": {"type": "integer", "minimum": 0},
                            "limit": {"type": "integer", "minimum": 1, "maximum": 100}},
                           ("table",))},
    {"name": "meals_mutate",
     "description": "Create, update or delete a row. Use Airtable field names; update/delete require the current revision. Retry with the same idempotency key and exactly the same command.",
     "inputSchema": schema({"op": {"enum": ["create", "update", "delete"]},
                            "table": STRING, "id": STRING,
                            "revision": {"type": "integer", "minimum": 1},
                            "fields": {"type": "object"}, "idempotencyKey": STRING},
                           ("op", "table", "idempotencyKey"))},
]


class Connection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=15)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def call(path, name, args):
    expected = next((tool["inputSchema"] for tool in TOOLS if tool["name"] == name), None)
    if expected is None or not isinstance(args, dict) or (
        args.keys() - expected["properties"].keys() or set(expected["required"]) - args.keys()
    ):
        raise ValueError("Unknown tool or invalid arguments")
    conn = Connection(path)
    try:
        if name == "meals_catalog":
            conn.request("GET", "/api/meals/catalog")
        elif name == "meals_rows":
            for key, value in args.items():
                if key in ("offset", "limit"):
                    if type(value) is not int:
                        raise ValueError("Invalid pagination arguments")
                elif not isinstance(value, str):
                    raise ValueError("Invalid table or view")
            conn.request("GET", "/api/meals/rows?" + urlencode(args))
        else:
            conn.request("POST", "/api/meals/mutate", json.dumps(args, allow_nan=False),
                         {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status >= 500:
            raise RuntimeError("Meals service unavailable")
        if response.status != 200:
            raise ValueError("Invalid meals request or stale revision")
        raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise RuntimeError("Meals response too large")
        return json.loads(raw)
    finally:
        conn.close()


def emit(id_, **message):
    print(json.dumps({"jsonrpc": "2.0", "id": id_, **message}, allow_nan=False), flush=True)


def main():
    if len(sys.argv) != 2 or not os.path.isabs(sys.argv[1]):
        raise SystemExit("Usage: python3 -m meals.mcp /absolute/meals.sock")
    initialized = False
    while raw := sys.stdin.buffer.readline(MAX_MESSAGE + 1):
        if len(raw) > MAX_MESSAGE:
            raise SystemExit("MCP input exceeded limit")
        try:
            request = json.loads(raw)
        except (ValueError, RecursionError):
            emit(None, error={"code": -32700, "message": "Parse error"})
            continue
        if (not isinstance(request, dict) or request.get("jsonrpc") != "2.0"
                or not isinstance(request.get("method"), str)
                or ("id" in request and type(request["id"]) not in (int, str))):
            emit(None, error={"code": -32600, "message": "Invalid request"})
            continue
        if "id" not in request:
            continue
        id_, method = request["id"], request["method"]
        params = request.get("params", {})
        if not isinstance(params, dict):
            emit(id_, error={"code": -32602, "message": "Invalid parameters"})
        elif method == "initialize" and isinstance(params.get("protocolVersion"), str):
            version = params["protocolVersion"]
            initialized = True
            emit(id_, result={"protocolVersion": version if version in VERSIONS else "2025-11-25",
                              "capabilities": {"tools": {}},
                              "serverInfo": {"name": "meos-meals", "version": "1.0.0"}})
        elif method == "ping":
            emit(id_, result={})
        elif not initialized:
            emit(id_, error={"code": -32002, "message": "Initialize first"})
        elif method == "tools/list":
            emit(id_, result={"tools": TOOLS})
        elif method == "tools/call":
            try:
                value = call(sys.argv[1], params.get("name"), params.get("arguments", {}))
                result = {"content": [{"type": "text", "text": json.dumps(value, allow_nan=False)}]}
                if isinstance(value, dict):
                    result["structuredContent"] = value
            except (ValueError, RecursionError):
                result = {"isError": True, "content": [{"type": "text", "text": "Invalid meals request or stale revision"}]}
            except (OSError, http.client.HTTPException, RuntimeError):
                result = {"isError": True, "content": [{"type": "text", "text": "Meals service unavailable"}]}
            emit(id_, result=result)
        else:
            emit(id_, error={"code": -32601, "message": "Method not found"})


if __name__ == "__main__":
    main()

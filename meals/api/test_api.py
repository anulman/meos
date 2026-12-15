"""Integration tests using synthetic data and a real local socket."""
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace

from meals.api.__main__ import Server
from meals.mcp.__main__ import Connection


class CompanionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = os.path.join(tmp.name, "meals.sock")
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(self.path)
        listener.listen()
        self.commands = []
        store = SimpleNamespace(
            workflow=lambda db: {"tables": {"menu": "tbl"}, "menu": [],
                                 "recipes": [], "uses": [], "inventory": []},
            catalog=lambda db: {"tables": [{"id": "tbl", "name": "Meals", "views": [], "fields": []}]},
            rows=lambda db, table, view, offset, limit: {"rows": [
                {"id": "rec", "revision": offset + limit, "fields": {"Linked": [view]}}
            ], "total": 77},
            mutate=self.mutate,
        )
        server = Server(listener, "/fake.db", store)
        self.addCleanup(server.server_close)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)

    def mutate(self, db, command):
        self.assertEqual(db, "/fake.db")
        self.commands.append(command)
        return {"id": "rec", "revision": 2, "fields": command.get("fields", {})}

    def fetch(self, method, path, body=None, headers=None):
        conn = Connection(self.path)
        try:
            conn.request(method, path, body, headers or {})
            response = conn.getresponse()
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    def test_http_pagination_and_validation(self):
        status, value = self.fetch("GET", "/api/meals/rows?table=tbl&view=vi&offset=2&limit=3")
        self.assertEqual((status, value["rows"][0]["revision"], value["rows"][0]["fields"]), (200, 5, {"Linked": ["vi"]}))
        for query in ("", "?table=tbl&table=another", "?table=tbl&limit=0", "?table=tbl&offset=-1"):
            self.assertEqual(self.fetch("GET", "/api/meals/rows" + query)[0], 400)
        self.assertEqual(self.fetch("POST", "/api/meals/mutate", "{}")[0], 415)
        self.assertEqual(self.fetch("POST", "/api/meals/mutate", "{}",
                                    {"Content-Type": "application/json"})[0], 400)
        self.assertFalse(self.commands)

    def test_http_workflow(self):
        self.assertEqual(self.fetch("GET", "/api/meals/workflow"),
                         (200, {"tables": {"menu": "tbl"}, "menu": [],
                                "recipes": [], "uses": [], "inventory": []}))
        self.assertEqual(self.fetch("GET", "/api/meals/workflow?table=tbl")[0], 404)

    def test_mcp_over_stdio(self):
        cmd = {"op": "update", "table": "tbl", "id": "rec", "revision": 1,
               "fields": {"Flags": [True, 7]}, "idempotencyKey": "test-key"}
        requests = [
            ("initialize", {"protocolVersion": "2025-03-26"}),
            ("tools/list", {}),
            ("tools/call", {"name": "meals_catalog"}),
            ("tools/call", {"name": "meals_rows", "arguments": {"table": "tbl", "limit": 3}}),
            ("tools/call", {"name": "meals_mutate", "arguments": cmd}),
            ("tools/call", {"name": "meals_mutate", "arguments": {**cmd, "revision": True}}),
        ]
        data = "".join(json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": args}) + "\n"
                       for i, (method, args) in enumerate(requests))
        proc = subprocess.run([sys.executable, "-m", "meals.mcp", self.path], input=data,
                              text=True, capture_output=True, timeout=10, check=True)
        self.assertEqual(proc.stderr, "")
        results = [json.loads(line)["result"] for line in proc.stdout.splitlines()]
        self.assertEqual(results[0]["protocolVersion"], "2025-03-26")
        self.assertEqual(len(results[1]["tools"]), 3)
        self.assertEqual(results[2]["structuredContent"]["tables"][0]["id"], "tbl")
        self.assertEqual(results[3]["structuredContent"]["total"], 77)
        self.assertEqual(results[4]["structuredContent"]["fields"], cmd["fields"])
        self.assertTrue(results[5]["isError"])
        self.assertEqual(self.commands, [cmd])

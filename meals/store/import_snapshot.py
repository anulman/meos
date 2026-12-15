"""Initialize and verify a new private meal planner SQLite file."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import tempfile

from . import _json, _rows, catalog
from .calculations import project

DDL = """
CREATE TABLE meta(schema TEXT NOT NULL);
CREATE TABLE records(position INTEGER PRIMARY KEY AUTOINCREMENT, tid TEXT NOT NULL, rid TEXT NOT NULL,
                     revision INTEGER NOT NULL, fields TEXT NOT NULL, UNIQUE(tid,rid));
CREATE TABLE members(vid TEXT NOT NULL, position INTEGER NOT NULL, rid TEXT NOT NULL,
                     PRIMARY KEY(vid,position), UNIQUE(vid,rid));
CREATE TABLE receipts(key TEXT PRIMARY KEY, request TEXT NOT NULL, response TEXT NOT NULL);
CREATE TABLE tombstones(tid TEXT NOT NULL, rid TEXT NOT NULL, PRIMARY KEY(tid,rid));
"""


def initialize(snapshot, db):
    db = Path(db)
    if db.parent.stat().st_mode & 0o077:
        raise ValueError("Database parent must be private (0700)")
    fd, temp = tempfile.mkstemp(dir=db.parent)
    os.close(fd)
    try:
        _populate(snapshot, temp)
        verify(snapshot, temp)
        os.link(temp, db)
    finally:
        os.unlink(temp)


def _populate(snapshot, db):
    schema = snapshot["schema"]["tables"]
    tables = {t["id"]: {r["id"]: r for r in snapshot["records"][t["id"]]} for t in schema}
    field_ids = {f["id"]: f["name"] for t in schema for f in t["fields"]}
    with sqlite3.connect(db) as conn:
        conn.executescript(DDL)
        conn.execute("INSERT INTO meta VALUES (?)", (_json(snapshot["schema"]),))
        for t in schema:
            tid = t["id"]
            data = snapshot["records"][tid]
            conn.executemany("INSERT INTO records(tid,rid,revision,fields) VALUES (?,?,1,?)",
                             ((tid, r["id"], _json(r["fields"])) for r in data))
            for field in t["fields"]:
                if field["type"] != "multipleRecordLinks":
                    continue
                opts = field["options"]
                targets = tables[opts["linkedTableId"]]
                inverse = field_ids[opts["inverseLinkFieldId"]]
                for row in data:
                    links = row["fields"].get(field["name"], [])
                    if len(links) != len(set(links)) or any(
                        rid not in targets or row["id"] not in targets[rid]["fields"].get(inverse, [])
                        for rid in links
                    ):
                        raise ValueError("Snapshot contains dangling, duplicate, or nonreciprocal links")
            for view in t.get("views", []):
                vid = view["id"]
                members = snapshot["views"][vid]
                if not set(members) <= tables[tid].keys():
                    raise ValueError("Snapshot contains a view member not in its table")
                conn.executemany("INSERT INTO members VALUES (?,?,?)",
                                 ((vid, position, rid) for position, rid in enumerate(members)))


def verify(snapshot, db):
    def require(condition, message):
        if not condition:
            raise ValueError(message)

    def read_all(tid, view=None):
        data, offset, total = [], 0, None
        while total is None or offset < total:
            page = _rows(db, tid, view, offset, 100, live=False)
            require(total is None or total == page["total"], "Unstable total across pages")
            total = page["total"]
            require(page["rows"] or offset == total, "Short read before total")
            data.extend(page["rows"])
            offset = len(data)
        require(len(data) == total, "Page total mismatch")
        return data

    schema = snapshot["schema"]["tables"]
    expected = {"tables": [
        {"id": t["id"], "name": t["name"],
         "views": [{k: v[k] for k in ("id", "name")} for v in t.get("views", [])],
         "fields": [{k: f[k] for k in ("id", "name", "type")} for f in t["fields"]]}
        for t in schema]}
    require(catalog(db, live=False) == expected, "Catalog mismatch")
    summary = {}
    for t in schema:
        tid = t["id"]
        orig = [{"id": item["id"], "revision": 1, "fields": item["fields"]}
                for item in snapshot["records"][tid]]
        require(read_all(tid) == orig, "Table rows mismatch")
        indexed = {item["id"]: item for item in orig}
        for view in t.get("views", []):
            vid = view["id"]
            require(read_all(tid, vid) == [indexed[rid] for rid in snapshot["views"][vid]],
                    "View rows or order mismatch")
        summary[t["name"]] = {"rows": len(orig), "views": len(t.get("views", []))}
    return summary


def projection_differences(snapshot):
    """Counts by field only; never emit private record content."""
    import copy
    from collections import Counter

    schema = snapshot["schema"]["tables"]
    original = {t["id"]: {r["id"]: r for r in snapshot["records"][t["id"]]} for t in schema}
    projected = copy.deepcopy(original)
    project(schema, projected)
    result = {}
    for t in schema:
        mismatches = Counter()
        for rid, row in original[t["id"]].items():
            before, after = row["fields"], projected[t["id"]][rid]["fields"]
            mismatches.update(k for k in before.keys() | after.keys()
                              if before.get(k) != after.get(k))
        result[t["name"]] = dict(mismatches)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("db", type=Path)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    with args.snapshot.open(encoding="utf-8") as f:
        snapshot = json.load(f)
    if not args.verify_only:
        initialize(snapshot, args.db)
    print(json.dumps({"verified": verify(snapshot, args.db),
                      "projectionDifferences": projection_differences(snapshot)}, sort_keys=True))


if __name__ == "__main__":
    main()

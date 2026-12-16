"""Titlecase Menu Tags and collapse the legacy dinner/Dinner collision. Defaults to a read-only plan."""
import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import sqlite3

from . import _json

CANONICAL = "Dinner"
TITLECASE = {name.casefold(): name for name in
             ("Special", "Light", "Make-Ahead", "Starter", "Main", "Side")}


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _plan(conn):
    meta = conn.execute("SELECT schema FROM meta").fetchall()
    _require(len(meta) == 1, "Expected exactly one schema row")
    raw = meta[0][0]
    schema = json.loads(raw)
    fields = [(table, field) for table in schema["tables"] for field in table["fields"]
              if field["name"] == "Tags"]
    _require(len(fields) == 1, "Unexpected Tags fields; inspect schema")
    table, tags = fields[0]
    _require(table["name"] == "Menu" and tags["type"] == "multipleSelects",
             "Unexpected Menu Tags identity")
    menu_id = table["id"]
    choices = tags["options"]["choices"]
    counts = Counter(choice["name"] for choice in choices)
    _require(counts[CANONICAL] == 1 and all(n == 1 for n in counts.values()),
             "Expected one canonical Dinner choice and unique exact choice names")
    _require(len({name.casefold() for name in counts if name.casefold() != "dinner"})
             == sum(name.casefold() != "dinner" for name in counts),
             "Unexpected unrelated Tags case collision; inspect choices")
    removed = [name for name in counts if name != CANONICAL and name.casefold() == "dinner"]
    renames = {name: TITLECASE[name.casefold()] for name in counts
               if name.casefold() in TITLECASE and name != TITLECASE[name.casefold()]}
    aliases = {name.casefold(): TITLECASE.get(name.casefold(), name) for name in counts}
    aliases["dinner"] = CANONICAL
    changes = []
    canonical_records = 0
    for rid, rev, original in conn.execute(
            "SELECT rid, revision, fields FROM records WHERE tid=? ORDER BY position", (menu_id,)):
        record = json.loads(original)
        if "Tags" not in record:
            continue
        before = record["Tags"]
        _require(isinstance(before, list) and all(isinstance(tag, str) for tag in before),
                 "Expected Tags to contain a list of names")
        _require(all(tag.casefold() in aliases for tag in before),
                 "Unexpected unknown tag value; inspect records")
        after = list(dict.fromkeys(aliases[tag.casefold()] for tag in before))
        canonical_records += CANONICAL in after
        if before != after:
            record["Tags"] = after
            changes.append((rid, rev, original, _json(record)))
    tags["options"]["choices"] = [
        {**choice, "name": renames[choice["name"]]} if choice["name"] in renames else choice
        for choice in choices if choice["name"] not in removed
    ]
    return menu_id, raw, _json(schema), changes, removed, renames, canonical_records


def migrate(db, *, apply=False):
    mode = "rw" if apply else "ro"
    uri = Path(db).resolve().as_uri() + "?mode=" + mode
    with closing(sqlite3.connect(uri, uri=True)) as conn, conn:
        conn.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
        menu_id, raw, updated, changes, removed, renames, canonical_records = _plan(conn)
        if apply and (changes or removed or renames):
            for rid, rev, original, replacement in changes:
                cursor = conn.execute(
                    "UPDATE records SET fields=?, revision=revision+1 "
                    "WHERE tid=? AND rid=? AND revision=? AND fields=?",
                    (replacement, menu_id, rid, rev, original))
                _require(cursor.rowcount == 1, "Record write guard failed")
                observed = conn.execute(
                    "SELECT revision, fields FROM records WHERE tid=? AND rid=?",
                    (menu_id, rid)).fetchone()
                _require(observed == (rev + 1, replacement), "Record verification failed")
            _require(not _plan(conn)[3], "Tag record cleanup is incomplete")
            if removed or renames:
                cursor = conn.execute("UPDATE meta SET schema=? WHERE schema=?", (updated, raw))
                _require(cursor.rowcount == 1, "Schema write guard failed")
                _require(conn.execute("SELECT schema FROM meta").fetchall() == [(updated,)],
                         "Schema verification failed")
            _, _, _, remaining_changes, remaining_choices, remaining_renames, observed_count = _plan(conn)
            _require(not remaining_changes and not remaining_choices and not remaining_renames
                     and observed_count == canonical_records, "Final verification failed")
    return {"mode": "apply" if apply else "dry-run",
            "records_to_update" if not apply else "records_updated": len(changes),
            "choices_to_remove" if not apply else "choices_removed": removed,
            "choices_renamed" if apply else "choices_to_rename": renames,
            "canonical_records_after": canonical_records}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("db", type=Path)
    parser.add_argument("--apply", action="store_true", help="Commit after in-transaction verification")
    args = parser.parse_args()
    print(json.dumps(migrate(args.db, apply=args.apply), sort_keys=True))


if __name__ == "__main__":
    main()

"""SQLite-backed meal planner. No network access is needed at runtime."""
from contextlib import closing, contextmanager
from datetime import date, datetime, timezone
import json
import math
import sqlite3
import uuid

from .calculations import (LEFTOVER_FROM, leftover_source, matches, menu_incomplete, project,
                           valid_leftover_source)


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


@contextmanager
def _open(db, write=False):
    with closing(sqlite3.connect(db, uri=False)) as conn, conn:
        if write:
            conn.execute("BEGIN IMMEDIATE")
        else:
            conn.execute("BEGIN")
        yield conn


def _schema(conn, *, live=True):
    schema = json.loads(conn.execute("SELECT schema FROM meta").fetchone()[0])["tables"]
    for table in schema:
        if live and table["name"] == "Menu":
            names = {field["name"] for field in table["fields"]}
            if LEFTOVER_FROM not in names:
                table["fields"].append({"id": "fldMeOSLeftoverFrom", "name": LEFTOVER_FROM,
                                        "type": "singleLineText"})
            if "Notes" not in names:
                table["fields"].append({"id": "fldMeOSMenuNotes", "name": "Notes", "type": "multilineText"})
    return schema


def _table(schema, tid):
    for t in schema:
        if t["id"] == tid:
            return t
    raise ValueError("Unknown table")


def catalog(db, *, live=True):
    with _open(db) as conn:
        return {"tables": [
            {"id": t["id"], "name": t["name"],
             "views": [{k: v[k] for k in ("id", "name")} for v in t.get("views", [])],
             "fields": [{k: f[k] for k in ("id", "name", "type")} for f in t["fields"]]}
            for t in _schema(conn, live=live)]}


def _records(conn, schema):
    tables = {t["id"]: {} for t in schema}
    for tid, rid, rev, fields in conn.execute("SELECT tid,rid,revision,fields FROM records ORDER BY position"):
        tables[tid][rid] = {"id": rid, "revision": rev, "fields": json.loads(fields)}
    return tables


def workflow(db):
    """Read and project the mobile workflow from one SQLite snapshot."""
    with _open(db) as conn:
        schema = _schema(conn)
        by_name = {t["name"]: t["id"] for t in schema}
        tables = {key: by_name[name] for key, name in (
            ("menu", "Menu"), ("recipes", "Recipes"),
            ("uses", "Ingredient Uses"), ("inventory", "Inventory"),
        )}
        records = _records(conn, schema)
        project(schema, records, _today())
        result = {key: list(records[tid].values()) for key, tid in tables.items()}
        source_fields = {"Name", "Date", "Status", "Yield Leftovers?", "Component Recipes"}
        result["leftoverSources"] = [
            {**row, "fields": {name: value for name, value in row["fields"].items()
                               if name in source_fields}}
            for row in result["menu"] if leftover_source(row["fields"])
        ]
        result["menu"] = [row for row in result["menu"] if menu_incomplete(row["fields"])]
        result["uses"] = [row for row in result["uses"]
                          if matches("Ingredient Uses", "SHOPPING LIST", row["fields"], False)]
        return {"tables": tables, **result}


def rows(db, table, view=None, offset=0, limit=100):
    return _rows(db, table, view, offset, limit, live=True)


def _today():
    return datetime.now(timezone.utc).date()


def _rows(db, table, view, offset, limit, *, live):
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 100:
        raise ValueError("offset must be nonnegative and limit must be 1–100")
    with _open(db) as conn:
        schema = _schema(conn)
        t = _table(schema, table)
        v = next((v for v in t.get("views", []) if v["id"] == view), None)
        if view is not None and v is None:
            raise ValueError("Unknown view")
        today = _today()
        edited = live and conn.execute("SELECT EXISTS(SELECT 1 FROM receipts)").fetchone()[0]
        menu = next((t for t in schema if t["name"] == "Menu"), None)
        rolled = live and not edited and menu and conn.execute("""
            SELECT EXISTS(SELECT 1 FROM records WHERE tid=? AND
                json_extract(fields, '$."Is Today or Later?"') IS NOT
                CASE WHEN json_extract(fields, '$.Date') >= ?
                     THEN json_extract(fields, '$.Date') END)
        """, (menu["id"], today.isoformat())).fetchone()[0]
        if not edited and not rolled:
            source = ("FROM members m JOIN records r ON r.tid=? AND r.rid=m.rid WHERE m.vid=?"
                      if v else "FROM records r WHERE r.tid=?")
            params = (table, view) if v else (table,)
            total = conn.execute("SELECT COUNT(*) " + source, params).fetchone()[0]
            order = "m.position" if v else "r.position"
            page = conn.execute(
                "SELECT r.rid,r.revision,r.fields " + source + " ORDER BY " + order + " LIMIT ? OFFSET ?",
                (*params, limit, offset))
            return {"rows": [{"id": rid, "revision": rev, "fields": json.loads(fields)}
                             for rid, rev, fields in page], "total": total}

        records = _records(conn, schema)
        project(schema, records, today)
        table_rows = records[table]
        if v:
            original = [r[0] for r in conn.execute(
                "SELECT rid FROM members WHERE vid=? ORDER BY position", (view,))]
            prior = set(original)
            ids = [
                rid for rid in dict.fromkeys([*original, *table_rows])
                if rid in table_rows and matches(t["name"], v["name"], table_rows[rid]["fields"], rid in prior)
            ]
            if (t["name"], v["name"]) == ("Recipes", "Popular"):
                ids.sort(key=lambda rid: table_rows[rid]["fields"].get("Times Cooked", 0), reverse=True)
        else:
            ids = list(table_rows)
        return {"rows": [table_rows[rid] for rid in ids[offset:offset + limit]], "total": len(ids)}


def _string(value):
    return isinstance(value, str) and bool(value.strip())


def _valid(field, value):
    kind = field["type"]
    choices = {c["name"] for c in field.get("options", {}).get("choices", [])}
    if kind not in ("singleLineText", "multilineText", "url", "date", "number", "checkbox",
                    "singleSelect", "multipleSelects", "multipleRecordLinks"):
        raise ValueError(f"Field {field['name']} is read-only")
    if value is None:
        return
    if kind in ("singleLineText", "multilineText", "url"):
        ok = isinstance(value, str)
    elif kind == "date":
        try:
            ok = isinstance(value, str) and date.fromisoformat(value).isoformat() == value
        except ValueError:
            ok = False
    elif kind == "number":
        try:
            ok = type(value) in (float, int) and math.isfinite(value)
        except OverflowError:
            ok = False
    elif kind == "checkbox":
        ok = type(value) is bool
    elif kind == "singleSelect":
        ok = isinstance(value, str) and value in choices
    else:
        ok = (isinstance(value, list) and all(_string(v) for v in value)
              and len(set(value)) == len(value)
              and (kind != "multipleSelects" or set(value) <= choices))
    if not ok:
        raise ValueError(f"Invalid {kind} value for {field['name']}")


def _validate_menu_recipes(before, after):
    old = set(before.get("Component Recipes", []))
    new = set(after.get("Component Recipes", []))
    if len(new) > 1 and not new <= old:
        raise ValueError("A meal may link at most one recipe")


def _validate_menu(menu, rid, before, after):
    if after is not None:
        _validate_menu_recipes(before, after)
        reference = after.get(LEFTOVER_FROM)
        tagged = "Leftovers" in after.get("Tags", [])
        legacy_unlinked = "Leftovers" in before.get("Tags", []) and not before.get(LEFTOVER_FROM)
        if tagged and reference:
            seen = {rid}
            parent = reference
            while parent in menu:
                if parent in seen:
                    raise ValueError("Circular leftover source")
                seen.add(parent)
                parent = menu[parent]["fields"].get(LEFTOVER_FROM)
        if tagged and not reference and not legacy_unlinked:
            raise ValueError("Leftovers require a source meal")
        if reference and (reference == rid or reference not in menu
                          or not valid_leftover_source(menu[reference]["fields"], after)):
            raise ValueError("Invalid leftover source meal")
    for other_id, row in menu.items():
        dependent = row["fields"]
        if other_id != rid and dependent.get(LEFTOVER_FROM) == rid and (
            after is None or not valid_leftover_source(after, dependent)
        ):
            raise ValueError("This source meal is linked from another meal")


def _canonical_tags(field, tags):
    if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
        return tags
    canonical = {}
    for choice in field.get("options", {}).get("choices", []):
        name = choice["name"]
        key = name.casefold()
        if key not in canonical or (name.istitle() and not canonical[key].istitle()):
            canonical[key] = name
    return list(dict.fromkeys(canonical.get(tag.casefold(), tag) for tag in tags))


def mutate(db, command):
    if not isinstance(command, dict) or set(command) - {"op", "table", "id", "revision", "fields", "idempotencyKey"}:
        raise ValueError("Invalid command keys")
    op, tid, key = (command.get(k) for k in ("op", "table", "idempotencyKey"))
    if op not in ("create", "update", "delete") or not _string(tid) or not _string(key):
        raise ValueError("Valid op, table and idempotencyKey are required")
    rid, rev, patch = command.get("id"), command.get("revision"), command.get("fields", {})
    if (not isinstance(patch, dict) or ("id" in command and not _string(rid))
            or (op == "create" and "revision" in command)
            or (op != "create" and (not _string(rid) or type(rev) is not int or rev < 1))
            or (op == "delete" and "fields" in command)):
        raise ValueError("Invalid id, fields or revision")
    with _open(db, write=True) as conn:
        schema = _schema(conn)
        t = _table(schema, tid)
        definitions = {f["name"]: f for f in t["fields"]}
        if "Tags" in patch and definitions.get("Tags", {}).get("type") == "multipleSelects":
            patch = {**patch, "Tags": _canonical_tags(definitions["Tags"], patch["Tags"])}
        for name, value in patch.items():
            if name not in definitions:
                raise ValueError("Unknown field")
            _valid(definitions[name], value)
        request = _json(command)
        receipt = conn.execute("SELECT request,response FROM receipts WHERE key=?", (key,)).fetchone()
        if receipt:
            if request != receipt[0]:
                raise ValueError("Idempotency key already used by a different command")
            return json.loads(receipt[1])

        rid = rid or ("rec" + uuid.uuid4().hex)
        records = _records(conn, schema)
        old = records[tid].get(rid)
        if op == "create":
            if old or conn.execute("SELECT 1 FROM tombstones WHERE tid=? AND rid=?", (tid, rid)).fetchone():
                raise ValueError("Record already exists or was deleted")
        elif not old or old["revision"] != rev:
            raise ValueError("Record not found or stale revision")
        fields = (old or {}).get("fields", {}).copy()
        for name, value in patch.items():
            if value is None or value is False or value == [] or value == "":
                fields.pop(name, None)
            else:
                fields[name] = value
        if (t["name"] == "Menu" and LEFTOVER_FROM in patch
                and patch[LEFTOVER_FROM] is not None and not _string(patch[LEFTOVER_FROM])):
            raise ValueError("Leftover From must be a meal ID or null")
        if t["name"] == "Menu":
            _validate_menu(records[tid], rid, (old or {}).get("fields", {}),
                           None if op == "delete" else fields)
            if "Leftovers" in fields.get("Tags", []) and fields.get(LEFTOVER_FROM):
                fields.pop("Name", None)
        inverse_changes = set()
        for name, field in definitions.items():
            if field["type"] != "multipleRecordLinks" or (op != "delete" and name not in patch):
                continue
            opts = field["options"]
            linked = opts["linkedTableId"]
            target_table = _table(schema, linked)
            inverse = next(f["name"] for f in target_table["fields"] if f["id"] == opts["inverseLinkFieldId"])
            before = (old or {}).get("fields", {}).get(name, [])
            after = [] if op == "delete" else fields.get(name, [])
            if not set(after) <= records[linked].keys():
                raise ValueError("Link references an unknown record")
            for target in dict.fromkeys([*before, *after]):
                if (target in before) == (target in after) or target not in records[linked]:
                    continue
                other = records[linked][target]["fields"]
                ids = [i for i in other.get(inverse, []) if i != rid]
                if target in after:
                    ids.append(rid)
                if target_table["name"] == "Menu" and inverse == "Component Recipes":
                    _validate_menu_recipes(other, {inverse: ids})
                if ids:
                    other[inverse] = ids
                else:
                    other.pop(inverse, None)
                inverse_changes.add((linked, target))
        for linked, target in sorted(inverse_changes):
            conn.execute("UPDATE records SET revision=revision+1,fields=? WHERE tid=? AND rid=?",
                         (_json(records[linked][target]["fields"]), linked, target))
        revision = (rev or 0) + 1
        if op == "delete":
            conn.execute("DELETE FROM records WHERE tid=? AND rid=?", (tid, rid))
            conn.execute("INSERT INTO tombstones VALUES (?,?)", (tid, rid))
            del records[tid][rid]
            result = {"id": rid, "revision": revision, "deleted": True}
        else:
            result = {"id": rid, "revision": revision, "fields": fields}
            if old:
                conn.execute("UPDATE records SET revision=?,fields=? WHERE tid=? AND rid=?",
                             (revision, _json(fields), tid, rid))
            else:
                conn.execute("INSERT INTO records(tid,rid,revision,fields) VALUES (?,?,?,?)",
                             (tid, rid, revision, _json(fields)))
            records[tid][rid] = result
            project(schema, records, _today())
        conn.execute("INSERT INTO receipts VALUES (?,?,?)", (key, request, _json(result)))
        return result

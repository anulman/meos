"""Read an Airtable base and every view using GET requests only."""
import argparse
import json
import os
from pathlib import Path
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


def export(base, token):
    def get(path, params=()):
        url = "https://api.airtable.com/v0/" + path + "?" + urlencode(params)
        for attempt in range(4):
            try:
                with urlopen(Request(url, headers={"Authorization": "Bearer " + token}), timeout=60) as response:
                    return json.load(response)
            except HTTPError as exc:
                if exc.code not in (429, 500, 502, 503, 504) or attempt == 3:
                    raise RuntimeError(f"Airtable GET failed: HTTP {exc.code}") from None
                time.sleep(31 if exc.code == 429 else 2 ** attempt)

    def records(table, view=None):
        path = quote(base, safe="") + "/" + quote(table, safe="")
        params = {"pageSize": 100}
        if view:
            params["view"] = view
        while True:
            page = get(path, params)
            yield from page["records"]
            if not page.get("offset"):
                return
            params["offset"] = page["offset"]

    schema = get("meta/bases/" + quote(base, safe="") + "/tables")
    result = {"schema": schema, "records": {}, "views": {}}
    for table in schema["tables"]:
        tid = table["id"]
        rows = list(records(tid))
        result["records"][tid] = sorted(rows, key=lambda r: r["id"])
        ids = {row["id"] for row in rows}
        for view in table.get("views", []):
            members = [row["id"] for row in records(tid, view["id"])]
            if not set(members) <= ids or len(members) != len(set(members)):
                raise ValueError("View membership changed during export; retry")
            result["views"][view["id"]] = members
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    if args.output.parent.stat().st_mode & 0o077:
        parser.error("Output parent must be private (0700)")
    data = export(args.base, os.environ["AIRTABLE_MEALPLAN_API_TOKEN"])
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=args.output.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            json.dump(data, f, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
            os.replace(temp, args.output)
        finally:
            temp.unlink(missing_ok=True)


if __name__ == "__main__":
    main()

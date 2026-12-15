"""Opt-in parity and shopping smoke test; never mutates the canonical import."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest

from . import mutate, rows, workflow
from .import_snapshot import verify


@unittest.skipUnless(os.environ.get("MEALS_BACKUP_DIR"), "Private export not configured")
class RealSnapshotTest(unittest.TestCase):
    def test_import_and_shopping(self):
        directory = Path(os.environ["MEALS_BACKUP_DIR"])
        db = directory / "meals.sqlite3"
        with (directory / "airtable.json").open(encoding="utf-8") as file:
            snapshot = json.load(file)
        schema = {t["name"]: t for t in snapshot["schema"]["tables"]}
        ids = {name: table["id"] for name, table in schema.items()}
        inv = ids["Inventory"]
        view = next(v["id"] for v in schema["Inventory"]["views"] if v["name"] == "Shopping List by Date")
        with tempfile.TemporaryDirectory(dir=directory) as temporary:
            copy = Path(temporary) / "smoke.sqlite3"
            shutil.copyfile(db, copy)
            verify(snapshot, copy)
            initial = workflow(copy)
            self.assertEqual(len(initial["recipes"]), len(snapshot["records"][ids["Recipes"]]))
            self.assertEqual(len(initial["inventory"]), len(snapshot["records"][inv]))
            before = rows(copy, inv, view)
            recipe = next(r for r in snapshot["records"][ids["Recipes"]]
                          if r["fields"].get("Yield (servings)", 0) > 0 and r["fields"].get("Ingredient Uses"))
            tomorrow = (datetime.now(timezone.utc).date() + timedelta(days=1)).isoformat()
            command = dict(op="create", table=ids["Menu"], idempotencyKey="smoke-create", fields={
                "Name": "Synthetic qualification meal", "Component Recipes": [recipe["id"]],
                "Date": tomorrow, "Status": "planned", "Servings Required": recipe["fields"]["Yield (servings)"] * 2})
            created = mutate(copy, command)
            self.assertEqual(mutate(copy, command), created)
            active = workflow(copy)
            self.assertIn(created, active["menu"])
            self.assertGreater(len(active["uses"]), len(initial["uses"]))
            after = rows(copy, inv, view)
            baseline_ids = {row["id"] for row in before["rows"]}
            added = [item["fields"] for item in after["rows"] if item["id"] not in baseline_ids]
            self.assertGreater(after["total"], before["total"])
            self.assertTrue(added)
            self.assertTrue(all(f["Amounts Required"] and f["Next Used"] == tomorrow for f in added))
            mutate(copy, dict(op="update", table=ids["Menu"], id=created["id"], revision=1,
                              idempotencyKey="smoke-eaten", fields={"Status": "Eaten"}))
            completed = workflow(copy)
            self.assertEqual(completed["uses"], initial["uses"])
            self.assertNotIn(created["id"], {r["id"] for r in completed["menu"]})
            recovered = rows(copy, inv, view)
            self.assertEqual([r["fields"] for r in recovered["rows"]], [r["fields"] for r in before["rows"]])

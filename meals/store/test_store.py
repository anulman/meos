from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from . import catalog, mutate, rows, workflow
from .import_snapshot import initialize, verify


def fixture():
    definitions = {
        "Menu": [("Name", "singleLineText"), ("Date", "date"), ("Status", "singleSelect"),
                 ("Tags", "multipleSelects"),
                 ("Yield Leftovers?", "checkbox"), ("Servings Required", "number"),
                 ("Component Recipes", "link", "Recipes", "Meal Plan"), ("Shop for yield", "formula")],
        "Recipes": [("Name", "singleLineText"), ("Yield (servings)", "number"),
                    ("Meal Plan", "link", "Menu", "Component Recipes"),
                    ("Ingredient Uses", "link", "Ingredient Uses", "Recipes")],
        "Ingredient Uses": [("Name", "singleLineText"), ("Quantity", "number"), ("Max Range", "number"),
                            ("Unit", "singleSelect"), ("Preparation", "singleLineText"), ("Notes", "singleLineText"),
                            ("Recipes", "link", "Recipes", "Ingredient Uses"),
                            ("Ingredient", "link", "Inventory", "Ingredient Uses")],
        "Inventory": [("Name", "singleLineText"), ("In Inventory?", "checkbox"),
                      ("Ingredient Uses", "link", "Ingredient Uses", "Ingredient")],
    }
    view_names = {
        "Menu": ["Upcoming", "Calendar", "Relevant", "Grid view"],
        "Recipes": ["Grid view", "Never Cooked", "Popular"],
        "Ingredient Uses": ["Grid view", "Data Entry", "PREP LIST"],
        "Inventory": ["Shopping List by Date", "Planned Inventory"],
    }
    result = {"schema": {"tables": []}, "records": {}, "views": {}}
    for title, fields in definitions.items():
        t = {"name": title, "id": title, "fields": [], "views": []}
        result["schema"]["tables"].append(t)
        result["records"][title] = []
        for name in view_names.get(title, ["Grid view"]):
            t["views"].append({"id": title + name, "name": name})
            result["views"][title + name] = []
        for name, kind, *meta in fields:
            f = {"name": name, "id": title + name, "type": kind}
            if kind == "link":
                f.update(type="multipleRecordLinks", options={
                    "linkedTableId": meta[0], "inverseLinkFieldId": meta[0] + meta[1]})
            if kind == "singleSelect":
                f["options"] = {"choices": [{"name": k} for k in ("Purchased", "Prepped", "Eaten", "Dropped", "planned", "cancelled / dropped", "cup")]}
            if kind == "multipleSelects":
                f["options"] = {"choices": [{"name": "Leftovers"}, {"name": "dinner"}, {"name": "Dinner"}, {"name": "Make-Ahead"}]}
            t["fields"].append(f)
    return result


class PlannerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / "meal.db"
        self.snapshot = fixture()
        self.seq = 0
        initialize(self.snapshot, self.db)

    def edit(self, op, table, rid, fields=None, revision=None):
        self.seq += 1
        command = dict(op=op, table=table, id=rid, idempotencyKey=str(self.seq))
        if fields is not None:
            command["fields"] = fields
        if revision is not None:
            command["revision"] = revision
        return mutate(self.db, command)

    def test_menu_tags_normalize_case_before_validation(self):
        row = self.edit("create", "Menu", "meal", {"Tags": ["dinner", "DINNER", "Dinner", "MAKE-AHEAD"]})
        self.assertEqual(row["fields"]["Tags"], ["Dinner", "Make-Ahead"])
        with self.assertRaisesRegex(ValueError, "Invalid multipleSelects"):
            self.edit("update", "Menu", "meal", {"Tags": ["Dinner", "unknown"]}, 1)

    def test_menu_notes_round_trip(self):
        today = datetime.now(timezone.utc).date().isoformat()
        self.edit("create", "Menu", "cook", {"Date": today, "Name": "Soup", "Yield Leftovers?": True})
        note = "Pack separately.\n  Reheat for lunch."
        self.edit("create", "Menu", "repeat", {"Date": today, "Tags": ["Leftovers"],
                                                "Leftover From": "cook", "Notes": note})
        self.edit("update", "Menu", "repeat", {"Servings Required": 2}, 1)
        current = next(row for row in workflow(self.db)["menu"] if row["id"] == "repeat")
        self.assertEqual(current["fields"]["Notes"], note)
        self.assertEqual(current["fields"]["Leftover From"], "cook")
        self.edit("update", "Menu", "repeat", {"Notes": None}, 2)
        current = next(row for row in rows(self.db, "Menu")["rows"] if row["id"] == "repeat")
        self.assertNotIn("Notes", current["fields"])

    def test_import_order_and_no_overwrite(self):
        self.snapshot["records"]["Menu"] = [
            {"id": "x", "fields": {"Name": "First"}},
            {"id": "y", "fields": {"Name": "Second"}},
        ]
        self.snapshot["views"]["MenuCalendar"] = ["y", "x"]
        other = self.db.with_name("ordered.db")
        initialize(self.snapshot, other)
        self.assertEqual(os.stat(other).st_mode & 0o777, 0o600)
        self.assertEqual(verify(self.snapshot, other)["Menu"]["rows"], 2)
        self.assertEqual(rows(other, "Menu", "MenuCalendar", 1, 1)["rows"][0]["id"], "x")
        self.assertEqual(catalog(other)["tables"][0]["name"], "Menu")
        with self.assertRaises(FileExistsError):
            initialize(self.snapshot, other)
        for args in (("other",), ("Menu", "wrong"), ("Menu", None, -1), ("Menu", None, 0, 101)):
            with self.assertRaises(ValueError):
                rows(other, *args)

    def test_named_view_membership(self):
        self.edit("create", "Recipes", "a")
        self.edit("create", "Recipes", "b")
        self.edit("create", "Menu", "m", {"Component Recipes": ["b"]})
        self.edit("create", "Ingredient Uses", "u")
        self.assertEqual(rows(self.db, "Menu", "MenuRelevant")["total"], 1)
        self.assertEqual(rows(self.db, "Menu", "MenuGrid view")["total"], 1)
        self.assertEqual(rows(self.db, "Recipes", "RecipesNever Cooked")["total"], 2)
        self.assertEqual(rows(self.db, "Recipes", "RecipesPopular")["rows"][0]["id"], "b")
        self.assertEqual(rows(self.db, "Ingredient Uses", "Ingredient UsesPREP LIST")["total"], 1)
        self.assertEqual(rows(self.db, "Ingredient Uses", "Ingredient UsesData Entry")["total"], 1)
        self.edit("create", "Inventory", "i")
        self.edit("update", "Ingredient Uses", "u", {"Ingredient": ["i"]}, 1)
        self.assertEqual(rows(self.db, "Ingredient Uses", "Ingredient UsesData Entry")["total"], 0)
        self.edit("update", "Menu", "m", {"Status": "Dropped"}, 1)
        self.assertEqual(rows(self.db, "Menu", "MenuRelevant")["total"], 0)
        self.assertEqual(rows(self.db, "Menu", "MenuGrid view")["total"], 1)

    def test_utc_rollover_without_writes(self):
        today = datetime.now(timezone.utc).date()
        when = today.isoformat()
        self.snapshot["records"]["Menu"] = [
            {"id": "m", "fields": {"Date": when, "Is Today or Later?": when}},
        ]
        self.snapshot["views"]["MenuUpcoming"] = ["m"]
        other = self.db.with_name("rollover.db")
        initialize(self.snapshot, other)
        with patch("meals.store._today", return_value=today):
            self.assertEqual(rows(other, "Menu", "MenuUpcoming")["total"], 1)
        with patch("meals.store._today", return_value=today + timedelta(days=1)):
            self.assertEqual(rows(other, "Menu", "MenuUpcoming")["total"], 0)
            self.assertNotIn("Is Today or Later?", rows(other, "Menu")["rows"][0]["fields"])
            verify(self.snapshot, other)

    def test_shopping_updates_stock_status_and_delete(self):
        today = datetime.now(timezone.utc).date()
        someday = (today + timedelta(days=12)).isoformat()
        self.edit("create", "Inventory", "i", {"Name": "rice"})
        self.edit("create", "Recipes", "r", {"Name": "pilaf", "Yield (servings)": 4})
        self.edit("create", "Ingredient Uses", "u", {
            "Recipes": ["r"], "Ingredient": ["i"], "Quantity": 1, "Max Range": 1.5,
            "Unit": "cup", "Preparation": "rinse", "Notes": "plain"})
        self.edit("create", "Menu", "m", {"Component Recipes": ["r"], "Date": someday,
                                           "Servings Required": 8})
        shop = "InventoryShopping List by Date"
        f = rows(self.db, "Inventory", shop)["rows"][0]
        self.assertEqual(f["fields"]["Amounts Required"], ["2 - 3 cup rice"])
        self.assertEqual(f["fields"]["Used In"], "pilaf")
        self.assertEqual(f["fields"]["Next Used"], someday)
        self.assertEqual(f["fields"]["Preparation Rollup (from Ingredient Uses)"], ["rinse"])
        self.edit("update", "Inventory", "i", {"In Inventory?": True}, f["revision"])
        self.assertEqual(rows(self.db, "Inventory", shop)["total"], 0)
        planned = "InventoryPlanned Inventory"
        self.assertEqual(rows(self.db, "Inventory", planned)["total"], 1)
        self.edit("update", "Menu", "m", {"Status": "Eaten"}, 1)
        self.assertEqual(rows(self.db, "Inventory", planned)["total"], 0)
        self.edit("update", "Menu", "m", {"Status": "Purchased", "Servings Required": 2,
                                           "Yield Leftovers?": True}, 2)
        self.assertEqual(rows(self.db, "Inventory", planned)["rows"][0]["fields"]["Amounts Required"],
                         ["1 - 1.5 cup rice"])
        r = rows(self.db, "Recipes")["rows"][0]
        self.assertGreater(r["revision"], 1)
        self.edit("delete", "Recipes", "r", revision=r["revision"])
        self.assertNotIn("Component Recipes", rows(self.db, "Menu")["rows"][0]["fields"])
        self.assertNotIn("Recipes", rows(self.db, "Ingredient Uses")["rows"][0]["fields"])
        self.assertEqual(rows(self.db, "Inventory", planned)["total"], 0)

    def test_workflow_active_status_dates_and_restore(self):
        today = datetime.now(timezone.utc).date()
        later = (today + timedelta(days=1)).isoformat()
        self.edit("create", "Inventory", "i", {"Name": "rice"})
        self.edit("create", "Recipes", "r", {"Yield (servings)": 2})
        self.edit("create", "Ingredient Uses", "u", {
            "Recipes": ["r"], "Ingredient": ["i"], "Quantity": 1, "Unit": "cup"})
        for rid, when, status in (("early", today.isoformat(), "planned"), ("late", later, None)):
            self.edit("create", "Menu", rid, {"Date": when, "Status": status,
                                              "Component Recipes": ["r"], "Servings Required": 2})
        all_rows = workflow(self.db)
        self.assertEqual(all_rows["tables"], {"menu": "Menu", "recipes": "Recipes",
                                             "uses": "Ingredient Uses", "inventory": "Inventory"})
        self.assertEqual([r["id"] for r in all_rows["menu"]], ["early", "late"])
        self.assertEqual(all_rows["uses"][0]["fields"]["What's Needed"], "2 cup rice")
        for revision, status in enumerate(("cancelled / dropped", "Dropped", "Eaten"), 1):
            self.edit("update", "Menu", "early", {"Status": status}, revision)
            active = workflow(self.db)
            self.assertEqual([r["id"] for r in active["menu"]], ["late"])
            self.assertEqual(active["uses"][0]["fields"]["What's Needed"], "1 cup rice")
            self.assertEqual(active["uses"][0]["fields"]["Next Used"], later)
            self.assertEqual(active["inventory"][0]["fields"]["Next Used"], later)

        self.edit("update", "Menu", "late", {"Status": "Eaten"}, 1)
        empty = workflow(self.db)
        self.assertEqual(empty["menu"], [])
        self.assertEqual(empty["uses"], [])
        self.assertEqual(empty["recipes"][0]["id"], "r")
        self.assertEqual(empty["inventory"][0]["fields"]["Amounts Required"], [])
        self.edit("update", "Menu", "early", {"Status": "planned"}, 4)
        self.assertEqual(workflow(self.db)["uses"][0]["fields"]["Next Used"], today.isoformat())
        with patch("meals.store._today", return_value=today + timedelta(days=1)):
            self.assertEqual(workflow(self.db)["uses"], [])
            self.assertEqual(workflow(self.db)["menu"][0]["id"], "early")

    def test_invalid_edits_are_atomic_and_retries_safe(self):
        self.edit("create", "Recipes", "r", {"Name": "Recipe"})
        for fields in [{"Component Recipes": ["r", "missing"]}, {"Component Recipes": ["r", "r"]},
                       {"Date": "tomorrow"}, {"Servings Required": True}, {"Shop for yield": None},
                       {"Status": "Unknown"}, {"Name": 3}, {"Other": 5}]:
            with self.assertRaises(ValueError):
                self.edit("create", "Menu", "m", fields)
        self.assertEqual(rows(self.db, "Menu")["total"], 0)
        self.assertEqual(rows(self.db, "Recipes")["rows"][0]["revision"], 1)
        command = {"op": "create", "table": "Menu", "fields": {"Name": "Test"}, "idempotencyKey": "repeat"}
        created = mutate(self.db, command)
        rid = created["id"]
        self.edit("update", "Menu", rid, {"Name": "New"}, 1)
        self.assertEqual(mutate(self.db, command), created)
        with self.assertRaises(ValueError):
            mutate(self.db, {**command, "fields": {}})
        with self.assertRaises(ValueError):
            self.edit("update", "Menu", rid, {"Name": "Stale"}, 1)
        self.edit("delete", "Menu", rid, revision=2)
        with self.assertRaises(ValueError):
            self.edit("create", "Menu", rid, {})

    def test_derived_name(self):
        today = datetime.now(timezone.utc).date().isoformat()
        self.edit("create", "Menu", "source", {"Date": today, "Name": "Soup", "Yield Leftovers?": True})
        result = self.edit("create", "Menu", "repeat", {"Date": today, "Name": "Ignored",
            "Tags": ["Leftovers"], "Leftover From": "source"})
        self.assertEqual(result["fields"]["Name"], "LEFTOVER: Soup")
        self.edit("update", "Menu", "source", {"Name": "Chowder"}, 1)
        self.assertEqual(next(r for r in workflow(self.db)["menu"] if r["id"] == "repeat")["fields"]["Name"], "LEFTOVER: Chowder")

    def test_linked_leftovers_and_recipe_specific_shopping(self):
        today = datetime.now(timezone.utc).date().isoformat()
        for recipe in ("main", "extra"):
            self.edit("create", "Recipes", recipe, {"Yield (servings)": 2})
        self.edit("create", "Menu", "cook", {
            "Date": today, "Component Recipes": ["main"], "Yield Leftovers?": True,
            "Name": "Source", "Servings Required": 1,
        })
        fields = {"Date": today, "Tags": ["Leftovers"], "Servings Required": 3}
        for source in (None, "", [], "missing", "same"):
            with self.assertRaises(ValueError):
                self.edit("create", "Menu", "same", {**fields, "Leftover From": source})
        self.edit("create", "Menu", "same", {
            **fields, "Leftover From": "cook", "Component Recipes": ["main"],
        })
        self.edit("create", "Menu", "variant", {
            **fields, "Leftover From": "cook", "Component Recipes": ["extra"],
        })
        self.assertEqual({r["id"]: r["fields"]["Servings Required"]
                          for r in workflow(self.db)["recipes"]}, {"main": 2, "extra": 3})
        for invalid in ({"Yield Leftovers?": False}, {"Status": "Dropped"},
                        {"Date": "9999-12-31"}, {"Date": None}):
            with self.assertRaises(ValueError):
                self.edit("update", "Menu", "cook", invalid, 1)
        with self.assertRaises(ValueError):
            self.edit("delete", "Menu", "cook", revision=1)
        with self.assertRaises(ValueError):
            self.edit("update", "Menu", "same", {"Leftover From": None}, 1)
        with self.assertRaises(ValueError):
            self.edit("update", "Menu", "same", {"Date": "1900-01-01"}, 1)
        self.edit("update", "Menu", "cook", {"Status": "Eaten"}, 1)
        snapshot = workflow(self.db)
        self.assertNotIn("cook", [row["id"] for row in snapshot["menu"]])
        self.assertEqual([r["id"] for r in snapshot["leftoverSources"]], ["cook"])
        self.assertNotIn("Servings Required", snapshot["leftoverSources"][0]["fields"])
        self.edit("update", "Menu", "same", {"Status": "Dropped"}, 1)
        self.edit("update", "Menu", "same", {"Status": None}, 2)
        self.edit("update", "Menu", "same", {"Tags": [], "Leftover From": None}, 3)
        self.assertEqual(workflow(self.db)["recipes"][0]["fields"]["Servings Required"], 3)

    def test_new_multi_recipe_rejected_but_legacy_can_cancel_and_undo(self):
        self.snapshot["records"]["Recipes"] = [
            {"id": rid, "fields": {"Meal Plan": ["legacy"]} if rid != "c" else {}}
            for rid in ("a", "b", "c")
        ]
        self.snapshot["records"]["Menu"] = [
            {"id": "legacy", "fields": {"Component Recipes": ["a", "b"], "Tags": ["Leftovers"]}},
        ]
        self.db = self.db.with_name("legacy.db")
        initialize(self.snapshot, self.db)
        with self.assertRaises(ValueError):
            self.edit("create", "Menu", "new", {"Component Recipes": ["a", "b"]})
        with self.assertRaises(ValueError):
            self.edit("update", "Recipes", "c", {"Meal Plan": ["legacy"]}, 1)
        self.edit("update", "Menu", "legacy", {"Status": "Dropped"}, 1)
        self.edit("update", "Menu", "legacy", {"Status": None}, 2)
        self.edit("update", "Menu", "legacy", {"Component Recipes": ["a"]}, 3)
        with self.assertRaises(ValueError):
            self.edit("update", "Menu", "legacy", {"Component Recipes": ["a", "b"]}, 4)

import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest

from .import_snapshot import DDL
from .migrate_tags import migrate

MENU_ID = "fixtureMenu"
TAGS_ID = "fixtureTags"


class MigrateTagsTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "store.sqlite"
        self.conn = sqlite3.connect(self.db)
        self.addCleanup(self.conn.close)
        self.choices = [
            {"id": "lunch", "name": "Lunch"},
            {"id": "lower", "name": "dinner"},
            {"id": "title", "name": "Dinner", "color": "red"},
            {"id": "snack", "name": "Snack"},
            {"id": "prep", "name": "make-ahead", "color": "blue"},
        ]
        schema = {"tables": [{"id": MENU_ID, "name": "Menu", "fields": [
            {"name": "Tags", "type": "multipleSelects", "id": TAGS_ID,
             "options": {"choices": self.choices}},
        ]}]}
        with self.conn:
            self.conn.executescript(DDL)
            self.conn.execute("INSERT INTO meta VALUES (?)", (json.dumps(schema),))
            self.conn.executemany("INSERT INTO records(tid,rid,revision,fields) VALUES (?,?,?,?)", [
                (MENU_ID, "changed", 3, '{"Tags":["Snack","dinner","Lunch","Dinner","MAKE-AHEAD","make-ahead"],"Notes":"keep"}'),
                (MENU_ID, "stable", 7, '{"Tags": ["Dinner", "Lunch"]}'),
                (MENU_ID, "blank", 2, '{}'),
                ("other", "unrelated", 1, '{"Tags":["dinner"]}'),
            ])
            self.conn.execute("INSERT INTO members VALUES ('view', 0, 'changed')")
            self.conn.execute("INSERT INTO receipts VALUES ('key', '{}', '{\"Tags\":[\"dinner\"]}')")
            self.conn.execute("INSERT INTO tombstones VALUES (?, 'deleted')", (MENU_ID,))

    def state(self):
        return {table: self.conn.execute("SELECT * FROM " + table).fetchall()
                for table in ("meta", "records", "members", "receipts", "tombstones", "sqlite_sequence")}

    def test_preview_apply_and_rerun(self):
        before = self.state()
        self.assertEqual(migrate(self.db), {"mode": "dry-run", "records_to_update": 1,
                                           "choices_to_remove": ["dinner"],
                                           "choices_to_rename": {"make-ahead": "Make-Ahead"}, "canonical_records_after": 2})
        self.assertEqual(self.state(), before)
        self.assertEqual(migrate(self.db, apply=True)["records_updated"], 1)
        after = self.state()
        self.assertEqual(after["records"][1:], before["records"][1:])
        first = after["records"][0]
        self.assertEqual(first[:4], (*before["records"][0][:3], 4))
        self.assertEqual(json.loads(first[4]), {"Tags": ["Snack", "Dinner", "Lunch", "Make-Ahead"], "Notes": "keep"})
        for table in ("members", "receipts", "tombstones", "sqlite_sequence"):
            self.assertEqual(after[table], before[table])
        self.assertEqual(json.loads(after["meta"][0][0])["tables"][0]["fields"][0]["options"]["choices"],
                         [self.choices[i] for i in (0, 2, 3)] + [{**self.choices[4], "name": "Make-Ahead"}])
        self.assertEqual(migrate(self.db, apply=True), {"mode": "apply", "records_updated": 0,
                                                       "choices_removed": [], "choices_renamed": {}, "canonical_records_after": 2})
        self.assertEqual(self.state(), after)

    def test_schema_failure_rolls_back_record_writes(self):
        with self.conn:
            self.conn.execute("CREATE TRIGGER block_meta BEFORE UPDATE ON meta "
                              "BEGIN SELECT RAISE(ABORT,'test failure'); END")
        before = self.state()
        with self.assertRaisesRegex(sqlite3.IntegrityError, "test failure"):
            migrate(self.db, apply=True)
        self.assertEqual(self.state(), before)

    def test_missing_canonical_choice_refuses(self):
        before = self.state()
        with self.conn:
            self.conn.execute("UPDATE meta SET schema=replace(schema, 'Dinner', 'Supper')")
        with self.assertRaisesRegex(ValueError, "canonical Dinner"):
            migrate(self.db, apply=True)
        self.assertEqual(self.state()["records"], before["records"])


if __name__ == "__main__":
    unittest.main()

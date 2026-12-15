# Meal planner store

Python 3.9+ and SQLite; no pip packages. From the repository root, with a read-only
Airtable token in the environment and the correct base ID:

```sh
. ~/.profile
export MEALS_BACKUP_DIR="$HOME/.openclaw/workspace/private-backups/meals-47464"
install -d -m 700 "$MEALS_BACKUP_DIR"
python3 -m meals.store.export "$AIRTABLE_BASE_ID" "$MEALS_BACKUP_DIR/airtable.json"
python3 -m meals.store.import_snapshot "$MEALS_BACKUP_DIR/airtable.json" "$MEALS_BACKUP_DIR/meals.sqlite3"
python3 -m meals.store.import_snapshot "$MEALS_BACKUP_DIR/airtable.json" "$MEALS_BACKUP_DIR/meals.sqlite3" --verify-only
python3 -m unittest meals.store.test_store meals.store.test_real_snapshot -v
```

The exporter only uses GET, paginates each table and view, and emits stable JSON
ordering given identical source responses. Airtable has no transactional export:
avoid concurrent edits while exporting. The export includes private data; never
stage it or the SQLite database. Import validates reciprocal links and verifies
the full catalog, raw fields and ordered view membership before publishing the
database at mode 0600. It never overwrites an existing database. Use a separate
working copy if you want to retain a pristine verifiable import. The opt-in smoke
test uses a disposable copy and expects the cutover snapshot to leave room for a
new upcoming recipe to add shopping items; the synthetic tests are date-relative.

## API

- `catalog(db)` returns table, view, and field IDs and names, plus field types.
- `rows(db, table, view=None, offset=0, limit=100)` accepts IDs and returns
  `{"rows": [{"id", "revision", "fields"}], "total": n}`. Fields use Airtable
  names, links are ID arrays, and empty fields may be absent. Page through all
  results for client-side global sorting/search. Avoid paging across writes if
  you need a consistent scan.
- `mutate(db, command)` creates, updates, or deletes one row. Include table ID,
  operation, a unique idempotency key, and for update/delete the row ID and
  current revision. For create an ID is optional. Supply writable fields by name
  (use null to clear). Links are validated and updated on both ends in the same
  transaction. Direct and reciprocal changes advance revisions; derived changes
  don't advance unrelated rows' revisions. Retrying exactly the same command
  returns the original receipt even after subsequent edits. Invalid commands
  raise `ValueError`. Delete returns an ID, a revision and `deleted: true`.

## What is and isn't reproduced

Import verification checks the exact exported values and ordered membership
independently of the live clock. Public reads use that snapshot while it is
untouched and its date flags still match UTC today. After a write or when those
flags go stale, reads recompute the planner's named formulas and views. Only
upcoming meals contribute to live recipe shopping quantities.

- Menu Relevant excludes Eaten and Dropped; Menu Grid excludes Eaten.
  Both include blank status. The export confirms the match for statuses used
  then, not the behavior of blank, Purchased, Prepped, or planned statuses.
- Ingredient Uses Data Entry is missing an Ingredient link (59 snapshot rows).
  PREP LIST had every row, so it includes new uses regardless of prep text.
- Recipes Never Cooked and Popular both contained every recipe, including
  recipes cooked before. Never Cooked keeps snapshot order and appends new
  recipes; its sort isn't known. Popular sorts by descending Times Cooked,
  with ties stable in snapshot order and then insertion order.
- Shopping and Upcoming views recalculate membership. Existing members keep
  their relative order unless a live sort is documented above; newly qualifying
  rows append. Use client-side sorting for other live orderings.

Pristine reads page in SQL; live reads resolve the linked planner and then
slice the requested page. On the 4,972-row import, local 100-row reads across
all tables/views measured 2.8 ms median (5.3 ms p95) pristine and 49.4 ms
median (70.9 ms p95) after a write, excluding HTTP and MCP overhead.

Airtable's metadata API doesn't expose the saved view filters/sorts or the
rollup aggregation expressions. The local rules use minimum upcoming dates,
summed servings and recipe scales, and ordered lists for quantities and
preparation/notes; these are explicit reconstructions, not a general Airtable
interpreter. The exported snapshot matched every projected value, but had no
active shopping entries, so populated formatting, multi-link edge cases, view
criteria and timezone equivalence aren't proven against Airtable. Shopping
behavior is tested locally with synthetic edits. Airtable automations and view
presentation settings are not implemented.

# Meals UI

The protected /meals route defaults to Plan. The view search parameter selects plan, inventory, or shop; meal opens an active meal by ID. Read-only TanStack tables live at /meals/sql, linked from Settings only. The tables page still uses paginated catalog views and resolves linked names; it does not execute SQL.

Meals starts after the standard owner bootstrap. The shared authenticated browser transport sends only same-origin requests and refuses redirects. The web/API layer independently verifies the owner. Demo mode does not call the Meals API. No records enter the static build.

Plan, Inventory and Shop use one workflow snapshot. Writes use record revisions and an idempotency key; a stale response refreshes records without discarding the edit draft. Identical retries after an uncertain result use the same command. Completion and cancellation only update Status. Undo records live in the authenticated query cache for this page session; reloading clears them.

From the repository root:

```sh
pnpm build
pnpm typecheck
pnpm run licenses
pnpm test:browser:meals
```

The test uses an ephemeral loopback server and synthetic records only. Set CHROMIUM_PATH to override Chromium, TMPDIR=/tmp if the system Chromium cannot write the default temporary directory, and MEALS_SCREENSHOTS to save captures.

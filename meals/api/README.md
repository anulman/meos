# MeOS meals companion
The browser uses the existing MeOS origin and its normal session bootstrap.
The production web adapter checks its existing Cloudflare Access issuer,
audience and owner email policy, then checks the native session against
`runtime.json` → `access.ownerId`. No separate browser credentials are used.
POST requires exact Origin plus application/json, and neither browser cookies
nor the Access assertion reach the meals process. Never expose the backend
socket as an independent network listener.

## Host wiring
* Stage the updated `backend/node-web-server.mjs` and
  `scripts/serve-real.mjs` together with `meals/api/web-route.mjs`; the
  production stage allowlist and qualification source inventory must include
  the new module. The production handler also serves the existing SPA shell
  for authenticated requests to `/meals`.
* Create a dedicated systemd socket/service pair. The socket uses
  `ListenStream=/run/meos/meals/meals.sock`, `Accept=no`, `SocketMode=0660`.
  Use a root-controlled directory (not writable by web or MCP), a dedicated
  meals socket group, and grant Web UID 61002 and the selected MCP principal
  access with scoped ACLs or socket owner/group assignment. The web launcher
  deliberately clears supplementary groups, so merely adding the web account
  to a supplementary group does not work. Directory traversal and socket
  write access must both be granted. Since the web unit has a private /run,
  add `BindReadOnlyPaths=/run/meos/meals:/run/meos/meals` to the web unit.
  Bind the directory, not the socket inode, so replacement remains visible.
  Start the socket before starting the web unit with this bind mount.
* Set the companion service's `WorkingDirectory` to the application source
  root and `ExecStart=/usr/bin/python3 -B -m meals.api /absolute/private/meals.sqlite`.
  Stage `meals/api/__main__.py` and the full `meals/store/` runtime closure.
  Run with a dedicated service identity, no network access and write access
  only to the private state directory. Keep the database (including SQLite
  sidecars) readable/writable only by that service identity. The API takes
  exactly one systemd-owned, filesystem Unix stream listener on fd 3.
  Start the socket as a unit, not the Python service directly.
* Use a filesystem namespace where the MCP process can see and connect to the
  private socket. Do not let untrusted processes run as the granted principal.

## HTTP contract
* GET `/api/meals/workflow`: one consistent snapshot with `menu`, `recipes`,
  `uses`, and `inventory` arrays plus a `tables` map keyed by those same names.
  Each row is `{id, revision, fields}`. Menu excludes completed and dropped
  meals; ingredient uses are limited to current ingredient demand (stock
  status is available in inventory). Recipes and inventory are unpaginated.
* GET `/api/meals/catalog`
* GET `/api/meals/rows?table=<table-id>&view=<optional-view-id>&offset=0&limit=100`.
  Limit is 1–100. Page to total before client-side search or sort. Fields are
  keyed by original Airtable names and linked records are represented by IDs.
* POST `/api/meals/mutate`: `op`, `table`, `idempotencyKey`, plus `id`
  and `revision` for update/delete; optional `fields` for create/update.
  Use the latest row revision. Reuse the same key and identical command on
  uncertain transport outcomes; do not reuse a key for a different command.
* 400 covers invalid input and stale revisions; refetch before retrying an
  edited command. 401 means bootstrap or renew the native owner session.
  403 means Access or same-origin checks failed. 503 means unavailable.

## MCP
Use stdio with command `/usr/bin/python3`, args
`["-B","-m","meals.mcp","/run/meos/meals/meals.sock"]`, launched from the
application source root (or set a trusted PYTHONPATH to that root). Tools:
`meals_catalog`, `meals_rows`, `meals_mutate`. This principal receives full
meals read/write scope only and does not receive access to MeOS API credentials
or the SQLite file. Tool results carry JSON text and structuredContent.

## Verify locally
```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest meals.api.test_api -v
node --test meals/api/test-web-route.mjs
```

# Current City web mounts

The production web adapter serves `/api/meos/v1/current-city` after
both Cloudflare Access and the native owner session are validated.
Mount a dedicated persistent directory owned by the web runtime
UID/GID (61002) with mode 0700 at `/run/meos/current-city-preferences`
using a writable bind. Keep it with the deployment's private state
and its backups. It stores only the owner's manual city, mode and
revision, never an observed location. Do not delete or restore this
directory when switching or rolling back the web bundle.

The existing authenticated location-feed publisher owns
`/var/lib/meos-current-city`. Bind that **directory**, not the
individual file, read-only at `/run/meos/current-city` so atomic
publisher replacements show up without restarting the web adapter.
The web UID needs traversal on the directory and read access to
`current.json`. The document must contain only
`{"city":"Toronto","observedAt":"2026-12-16T21:00:00Z"}` (example),
where the timestamp is the UTC observation time, never the processing
time. A fix is usable for 30 minutes. Missing, unsupported, future or
invalid fixes do not inherit the last detected city. The adapter sends
no coordinates and makes no geocoding or other outbound network calls.

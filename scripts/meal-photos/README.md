# Generate Plan recipe photos

Keep a private JSON file outside the checkout. Set its permissions to owner-only. Use the same current policy for preparation and generation:

```json
{"recipe_urls": [], "domains": []}
```

Add HTTPS recipe URLs to `recipe_urls` to deny those paths. Matching ignores the query, fragment and trailing slash. Add a bare domain to `domains` to deny it and its subdomains, including image CDNs. The generator applies both lists on every request, including redirects. A policy change does not update a previously packaged cache. Generate and package a fresh cache to remove revoked photos.

On the Gateway, run this from the generator directory. Set `POLICY` and `SCRATCH` to paths outside the checkout. Use a new, private scratch directory.

```sh
set -eo pipefail
umask 077
curl -fsS --noproxy '*' --max-time 15 \
  --unix-socket /run/meos/meals/meals.sock http://localhost/api/meals/workflow |
  python3 -B generate.py prepare "$SCRATCH/requests.json" --policy "$POLICY"
```

Transfer `generate.py`, `test_generate.py`, `requests.json` and the current policy to private scratch on the Rex iMac. Do not save or transfer the raw workflow. The prepared map contains only eligible public HTTPS paths and SHA-256 digests of the corresponding trimmed Source strings.

On the iMac, use a new output directory. The generator uses macOS `sips` and needs no packages.

```sh
python3 -B generate.py generate output --policy policy.json < requests.json
python3 -B generate.py verify output
python3 -B -m unittest -v test_generate
(cd output && shasum -a 256 *)
```

Use Rex to transfer only the manifest and verified PNGs. Compare the transferred hashes with the iMac hashes before packaging them in the client assets directory. Keep the policy, prepared requests and assets out of Git. Remove the prepared requests from scratch when done.

Public HTTPS recipe pages do not require publisher registration. The generator considers recipes linked to active Plan rows and their leftover cooks, including cooks no longer on the Plan. It does not send URL queries, fragments, credentials or cookies. It resolves every destination and pins the connection to a checked public IP while preserving hostname-based TLS verification. Each fetch has a 15-second deadline, at most four HTTP requests and a response byte limit. If a page fails or none of its first four eligible image candidates produce a usable photo, the source has no manifest entry.

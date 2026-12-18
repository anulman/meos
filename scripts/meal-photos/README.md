# Generate Plan recipe photos

1. Pass the authorized read-only Meals workflow response to `generate.py prepare requests.json` on the Gateway. Pipe the response directly. Do not save it.
2. Transfer the generator and `requests.json` to private scratch space on the Rex iMac. The request file contains only sanitized public recipe paths and exact Source URL digests.
3. On the iMac, run `python3 -B generate.py generate output < requests.json`. Use a new output directory. The generator uses macOS `sips`; it needs no packages.
4. On the iMac, run `python3 -B generate.py verify output` and `python3 -B test_generate.py -v`. The tests expect the generated output in the current directory.
5. Transfer the verified output through Rex. Place its files under the client assets directory when packaging a release. Keep the assets and the request file out of Git.

The generator reads recipe sources linked to active Plan rows and to their leftover cooks, including cooks no longer visible on the Plan. To admit another site, review its public recipe path pattern and the image hosts it uses. Each redirect passes the same checks as its initial request. The generator sends no queries, fragments, cookies, or credentials. A source without a usable photo has no manifest entry.

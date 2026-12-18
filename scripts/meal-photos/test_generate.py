import hashlib
import ipaddress
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from generate import Policy, candidates, fetch, generate, prepare, public_address, public_url, resize, verify


class PhotoCacheTest(unittest.TestCase):
    def test_public_https_without_credentials_query_or_fragment(self):
        allow = 'https://www.publisher.com/any-new-recipe/'
        self.assertEqual(public_url(allow + '?token=not-sent#anchor'), allow)
        for url in (allow.replace('https:', 'http:'),
                    allow.replace('.com/', '.com:443/'),
                    allow.replace('www.', 'password@www.'),
                    allow + 'private', allow + '%2e%2e', 'https://127.0.0.1/example'):
            self.assertIsNone(public_url(url))
        self.assertIsNone(public_url('https://static01.nyt.com/api/image.png'))

    def test_prepare_hashes_exact_trimmed_source_for_active_meals(self):
        url = 'https://www.publisher.com/any-new-recipe/?source=test'
        recipes = [{'id': 'synthetic', 'fields': {'Source': '\u00a0' + url + '\ufeff'}}]
        link = {'Component Recipes': ['synthetic']}
        menu = [{'fields': row} for row in (
            link, {**link, 'Leftover From': 'outside-plan'}, {**link, 'Tags': ['Leftovers']},
            {**link, 'Status': 'Dropped'}, {},
        )]
        requests, stats = prepare({'recipes': recipes, 'menu': menu}, Policy())
        self.assertEqual(requests, {hashlib.sha256(url.encode()).hexdigest():
                                   'https://www.publisher.com/any-new-recipe/'})
        self.assertEqual(stats['leftover_rows'], 2)
        self.assertEqual(stats['rows_with_eligible_sources'], 3)
        self.assertEqual(stats['leftover_rows_with_eligible_sources'], 2)
        self.assertEqual(stats['inactive_rows'], 1)
        self.assertEqual(stats['rows_without_recipes'], 1)

    def test_active_leftover_includes_hidden_cook_and_own_recipes(self):
        sources = {
            key: f'https://cooking.nytimes.com/recipes/{i}-{key}'
            for i, key in enumerate(('cook', 'own', 'legacy', 'inactive', 'unreferenced'), 1)
        }
        recipes = [{'id': key, 'fields': {'Source': url}} for key, url in sources.items()]
        menu = [{'fields': fields} for fields in (
            {'Leftover From': 'old', 'Component Recipes': ['own', 'cook']},
            {'Tags': ['leftovers'], 'Component Recipes': ['legacy']},
            {'Leftover From': 'old', 'Status': 'Eaten', 'Component Recipes': ['inactive']},
            {'Leftover From': 'dropped'},
        )]
        cooks = [{'id': key, 'fields': {'Status': 'Eaten', 'Component Recipes': [recipe]}}
                 for key, recipe in [('old', 'cook'), ('unneeded', 'unreferenced')]]
        cooks.append({'id': 'dropped', 'fields': {'Status': 'Dropped', 'Component Recipes': ['inactive']}})
        requests, stats = prepare({'recipes': recipes, 'menu': menu, 'leftoverSources': cooks}, Policy())
        self.assertEqual(set(requests.values()), {sources[key] for key in ('cook', 'own', 'legacy')})
        self.assertEqual(stats['leftover_rows_with_eligible_sources'], 2)
        self.assertEqual(stats['linked_recipes'], 3)

    def test_legacy_workflow_resolves_cook_from_menu(self):
        url = 'https://www.publisher.com/any-new-recipe/'
        recipes = [{'id': 'recipe', 'fields': {'Source': url}}]
        menu = [
            {'id': 'old', 'fields': {'Yield Leftovers?': True, 'Status': 'Eaten',
                                     'Component Recipes': ['recipe']}},
            {'id': 'leftover', 'fields': {'Leftover From': 'old'}},
        ]
        requests, stats = prepare({'recipes': recipes, 'menu': menu}, Policy())
        self.assertEqual(list(requests.values()), [url])
        self.assertEqual(stats['rows_with_eligible_sources'], 1)

    def test_recipe_image_precedes_open_graph(self):
        html = b'''
        <meta property="og:image" content="https://static01.nyt.com/og.jpg">
        <script type="application/ld+json">{"@graph":[{"@type":"Recipe","image":[
           "https://external.invalid/image.jpg",
           {"contentUrl":"https://images.another-publisher.com/recipe.jpg?not-sent=1"}]}]}</script>
        '''
        self.assertEqual(list(candidates(html, 'https://www.publisher.com/any-new-recipe/', Policy())),
                         ['https://images.another-publisher.com/recipe.jpg', 'https://static01.nyt.com/og.jpg'])

    def test_private_policy_filters_prepared_sources_and_images(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'policy.json'
            path.write_text(json.dumps({
                'recipe_urls': ['https://publisher.com/recipe/?source=old'],
                'domains': ['Blocked-CDN.com'],
            }))
            policy = Policy.load(path)
        self.assertIsNone(policy.admit('https://publisher.com/recipe?source=new'))
        self.assertIsNone(policy.admit('https://sub.blocked-cdn.com/photo.jpg'))
        self.assertIsNotNone(policy.admit('https://not-blocked-cdn.com/photo.jpg'))
        recipes = [{'id': 'revoked', 'fields': {'Source': 'https://publisher.com/recipe'}}]
        menu = [{'fields': {'Component Recipes': ['revoked']}}]
        self.assertEqual(prepare({'recipes': recipes, 'menu': menu}, policy)[0], {})
        html = b'<meta property="og:image" content="//sub.blocked-cdn.com/photo.jpg">'
        self.assertEqual(list(candidates(html, 'https://publisher.com/other', policy)), [])

    def test_generate_honors_policy_changes_after_prepare(self):
        requests = {'a' * 64: 'https://publisher.com/recipe'}
        policy = Policy(domains=frozenset({'publisher.com'}))
        with tempfile.TemporaryDirectory() as directory, patch('generate.fetch') as fetch:
            result = generate(requests, Path(directory) / 'output', policy)
        self.assertEqual(result['manifest_entries'], 0)
        self.assertEqual(result['revoked_sources'], 1)
        fetch.assert_not_called()

    def test_redirect_rechecks_revocation_before_resolving(self):
        url = 'https://publisher.com/start?private=discarded#anchor'
        policy = Policy(domains=frozenset({'blocked-cdn.com'}))
        with (patch('generate.resolve', return_value='8.8.8.8') as resolve,
              patch('generate.pinned_connect') as pinned,
              patch('generate.http.client.HTTPSConnection') as connection):
            conn = connection.return_value
            response = conn.getresponse.return_value
            response.status = 302
            response.getheader.return_value = 'https://sub.blocked-cdn.com/image.png'
            with self.assertRaisesRegex(ValueError, 'blocked URL'):
                fetch(url, policy, {'image/png'}, 1024)
            resolve.assert_called_once_with('publisher.com')
            pinned.assert_called_once_with('8.8.8.8')
            self.assertEqual(conn.request.call_args.args, ('GET', '/start'))
            self.assertNotIn('Cookie', conn.request.call_args.kwargs['headers'])

    def test_mixed_public_and_private_dns_does_not_connect(self):
        with (patch('generate.subprocess.run') as runner,
              patch('generate.http.client.HTTPSConnection') as connection):
            runner.return_value.stdout = '8.8.8.8\n10.0.0.1\n'
            with self.assertRaisesRegex(ValueError, 'nonpublic DNS result'):
                fetch('https://publisher.com/recipe', Policy(), {'text/html'}, 1024)
            connection.assert_not_called()

    def test_special_use_addresses_are_not_public(self):
        for ip in ('127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254',
                   '192.0.0.9', '198.18.0.1', '224.1.2.3', '::1', 'fc00::1',
                   'fe80::1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', '2002:7f00:1::'):
            with self.subTest(ip=ip):
                self.assertFalse(public_address(ipaddress.ip_address(ip)))
        self.assertTrue(public_address(ipaddress.ip_address('8.8.8.8')))
        self.assertTrue(public_address(ipaddress.ip_address('2606:4700::1111')))

    @unittest.skipUnless(Path('output/meal-photos.json').is_file(), 'requires a generated photo cache')
    def test_verified_real_assets_and_stable_resize(self):
        output = Path('output')
        result = verify(output)
        self.assertGreater(result['manifest_entries'], 0)
        for path in output.glob('meal-*.png'):
            with tempfile.TemporaryDirectory() as scratch:
                img = path.read_bytes()
                self.assertEqual(resize(img, Path(scratch)), resize(img, Path(scratch)))


if __name__ == '__main__':
    unittest.main()

import hashlib
from pathlib import Path
import tempfile
import unittest

from generate import IMAGE_HOSTS, PAGE_HOSTS, candidates, prepare, public_url, resize, verify


class PhotoCacheTest(unittest.TestCase):
    def test_only_public_recipe_paths_without_query(self):
        allow = 'https://cooking.nytimes.com/recipes/123-example'
        self.assertEqual(public_url(allow + '?token=not-sent#anchor', PAGE_HOSTS), allow)
        for url in (allow.replace('.com/', '.com.attacker.test/'),
                    allow.replace('.com/', '.com:443/'),
                    allow.replace('cooking.', 'password@cooking.'),
                    allow + '/private', allow + '/%2e%2e', 'https://127.0.0.1/example'):
            self.assertIsNone(public_url(url, PAGE_HOSTS))
        self.assertIsNone(public_url('https://static01.nyt.com/api/image.png', IMAGE_HOSTS))

    def test_prepare_hashes_exact_trimmed_source_only_for_first_cook(self):
        url = 'http://cooking.nytimes.com/recipes/123-example?source=test'
        recipes = [{'id': 'synthetic', 'fields': {'Source': '\u00a0' + url + '\ufeff'}}]
        link = {'Component Recipes': ['synthetic']}
        menu = [{'fields': row} for row in (
            link, {**link, 'Leftover From': 'outside-plan'}, {**link, 'Tags': ['Leftovers']},
            {**link, 'Status': 'Dropped'}, {},
        )]
        requests, stats = prepare({'recipes': recipes, 'menu': menu})
        self.assertEqual(requests, {hashlib.sha256(url.encode()).hexdigest():
                                   'https://cooking.nytimes.com/recipes/123-example'})
        self.assertEqual(stats['leftover_rows'], 2)
        self.assertEqual(stats['inactive_rows'], 1)
        self.assertEqual(stats['rows_without_recipes'], 1)

    def test_recipe_image_precedes_open_graph(self):
        html = b'''
        <meta property="og:image" content="https://static01.nyt.com/og.jpg">
        <script type="application/ld+json">{"@graph":[{"@type":"Recipe","image":[
           "https://external.invalid/image.jpg",
           {"contentUrl":"https://static01.nyt.com/recipe.jpg?not-sent=1"}]}]}</script>
        '''
        self.assertEqual(list(candidates(html, 'https://cooking.nytimes.com/recipes/123-example')),
                         ['https://static01.nyt.com/recipe.jpg', 'https://static01.nyt.com/og.jpg'])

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

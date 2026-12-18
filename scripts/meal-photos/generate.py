#!/usr/bin/env python3
import argparse
from collections import Counter
from contextlib import closing
import hashlib
from html.parser import HTMLParser
import http.client
import ipaddress
import json
from pathlib import Path
import re
import socket
import struct
import subprocess
import tempfile
from urllib.parse import urljoin, urlsplit, urlunsplit
import zlib

PAGE_HOSTS = frozenset({
    'cooking.nytimes.com', 'www.epicurious.com', 'epicurious.com',
})
IMAGE_HOSTS = PAGE_HOSTS | {
    'static01.nyt.com', 'static02.nyt.com', 'nytcooking.nytimes.com',
    'assets.epicurious.com', 'media.epicurious.com', 'www.epicurious.com',
    'assets.bonappetit.com', 'media.bonappetit.com',
}
HEX = re.compile(r'[0-9a-f]{64}')
JS_SPACE = '\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
MAX_EDGE = 480
PNG = b'\x89PNG\r\n\x1a\n'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def public_url(raw, hosts):
    if not isinstance(raw, str):
        return None
    raw = raw.strip(JS_SPACE)
    if not raw or re.search(r'[\x00-\x20\x7f\\]', raw):
        return None
    try:
        url = urlsplit(raw)
        if (url.scheme not in {'http', 'https'} or url.hostname not in hosts
                or url.netloc.lower() != url.hostname or len(url.path) > 1000):
            return None
    except ValueError:
        return None
    path = url.path
    if not re.fullmatch(r'/[A-Za-z0-9_./,:=+%-]+', path) or '%' in path or '//' in path:
        return None
    if any(p in {'.', '..'} or re.fullmatch(r'[a-zA-Z0-9_-]{65,}', p)
           for p in path.split('/')):
        return None
    if re.search(r'(?i)/(?:api|account|auth|login|admin|private|preview|share|token|session)(?:/|$)', path):
        return None
    if hosts == PAGE_HOSTS and not re.fullmatch(
            r'/recipes/\d+-[a-z0-9-]+/?|/recipes/food/views/[a-z0-9-]+/?', path):
        return None
    return urlunsplit(('https', url.hostname, path, '', ''))


def prepare(workflow):
    sources = {row['id']: row['fields'].get('Source') for row in workflow['recipes']}
    stats = Counter(active_rows=len(workflow['menu']), catalog_recipes=len(sources))
    source_rows = workflow.get('leftoverSources', [
        row for row in workflow['menu'] if row['fields'].get('Yield Leftovers?') is True
    ])
    cooks = {row['id']: row['fields'] for row in source_rows
             if str(row['fields'].get('Status', '')).lower() not in {'dropped', 'cancelled / dropped'}}
    requests = {}
    for row in workflow['menu']:
        fields = row['fields']
        if str(fields.get('Status', '')).lower() in {'eaten', 'dropped', 'cancelled / dropped'}:
            stats['inactive_rows'] += 1
            continue
        parent = fields.get('Leftover From')
        leftover = bool(parent) or any(t.lower() == 'leftovers' for t in fields.get('Tags', []))
        if leftover:
            stats['leftover_rows'] += 1
        links = dict.fromkeys([
            *cooks.get(parent, {}).get('Component Recipes', []),
            *fields.get('Component Recipes', []),
        ])
        eligible = False
        if not links:
            stats['rows_without_recipes'] += 1
        for link in links:
            stats['linked_recipes'] += 1
            source = sources.get(link)
            if not isinstance(source, str) or not source.strip(JS_SPACE):
                stats['missing_sources'] += 1
            elif url := public_url(source, PAGE_HOSTS):
                requests[digest(source.strip(JS_SPACE).encode('utf-8'))] = url
                eligible = True
            else:
                stats['ineligible_sources'] += 1
        if eligible:
            stats['rows_with_eligible_sources'] += 1
            if leftover:
                stats['leftover_rows_with_eligible_sources'] += 1
    stats['unique_eligible_sources'] = len(requests)
    stats['unique_eligible_pages'] = len(set(requests.values()))
    return requests, dict(stats)


class Metadata(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts, self.images, self.script = [], [], None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'script' and (a.get('type') or '').split(';')[0].strip().lower() == 'application/ld+json':
            self.script = []
        if tag == 'meta' and (a.get('property') or a.get('name')) in {'og:image', 'og:image:secure_url'}:
            self.images.append(a.get('content'))

    def handle_data(self, data):
        if self.script is not None:
            self.script.append(data)

    def handle_endtag(self, tag):
        if tag == 'script' and self.script is not None:
            self.scripts.append(''.join(self.script))
            self.script = None


def recipe_images(data):
    if isinstance(data, list):
        for item in data:
            yield from recipe_images(item)
    if isinstance(data, dict):
        types = data.get('@type')
        if not isinstance(types, list):
            types = [types]
        if any(t in ('Recipe', 'https://schema.org/Recipe', 'http://schema.org/Recipe') for t in types):
            yield data.get('image')
        for key in ('@graph', 'mainEntity'):
            yield from recipe_images(data.get(key))


def image_values(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        yield from image_values([value.get('contentUrl'), value.get('url')])
    elif isinstance(value, list):
        for item in value:
            yield from image_values(item)


def candidates(html, page):
    meta = Metadata()
    meta.feed(html.decode('utf-8', errors='replace'))
    pools = []
    for script in meta.scripts:
        try:
            pools.extend(recipe_images(json.loads(script)))
        except (ValueError, RecursionError):
            continue
    seen = set()
    for value in image_values(pools + meta.images):
        try:
            url = public_url(urljoin(page, value.strip()), IMAGE_HOSTS)
        except ValueError:
            continue
        if url and url not in seen:
            yield url
            seen.add(url)


def fetch(url, hosts, types, limit):
    for _ in range(4):
        url = public_url(url, hosts)
        if not url:
            raise ValueError('blocked URL')
        target = urlsplit(url)
        addresses = socket.getaddrinfo(target.hostname, 443, type=socket.SOCK_STREAM)
        ips = [a[4][0] for a in addresses]
        if not ips or any(not ipaddress.ip_address(ip).is_global or ipaddress.ip_address(ip).is_multicast for ip in ips):
            raise ValueError('nonpublic DNS result')
        conn = http.client.HTTPSConnection(target.hostname, timeout=10)
        conn._create_connection = lambda _address, timeout, source_address: socket.create_connection(
            (ips[0], 443), timeout, source_address)
        with closing(conn):
            conn.request('GET', target.path, headers={
                'User-Agent': 'MeOS Recipe Photo Cache/1.0', 'Accept': ', '.join(sorted(types)),
            })
            response = conn.getresponse()
            if response.status in {301, 302, 303, 307, 308} and response.getheader('Location'):
                url = urljoin(url, response.getheader('Location'))
                continue
            if response.status != 200:
                raise ValueError(f'HTTP {response.status}')
            if response.headers.get_content_type() not in types:
                raise ValueError('unexpected content type')
            data = response.read(limit + 1)
            if len(data) > limit:
                raise ValueError('response exceeds byte limit')
            return url, data
    raise ValueError('redirect limit')


def png_chunks(data):
    if not data.startswith(PNG):
        raise ValueError('not PNG')
    pos = len(PNG)
    while pos + 12 <= len(data):
        size, kind = struct.unpack_from('>I4s', data, pos)
        end = pos + size + 12
        if end > len(data) or zlib.crc32(data[pos + 4:end - 4]) != struct.unpack_from('>I', data, end - 4)[0]:
            raise ValueError('invalid PNG chunk')
        yield kind, data[pos + 8:end - 4], data[pos:end]
        pos = end
        if kind == b'IEND' and pos == len(data):
            return
    raise ValueError('invalid PNG end')


def resize(image, scratch):
    original, output = scratch / 'original', scratch / 'small.png'
    original.write_bytes(image)
    result = subprocess.run(
        ['/usr/bin/sips', '-g', 'pixelWidth', '-g', 'pixelHeight', str(original)],
        capture_output=True, timeout=15, text=True, check=True,
    )
    dims = re.findall(r'pixel(?:Width|Height): (\d+)', result.stdout)
    if len(dims) != 2 or not all(1 <= int(d) <= 8000 for d in dims) or int(dims[0]) * int(dims[1]) > 24_000_000:
        raise ValueError('image dimensions rejected')
    subprocess.run(['/usr/bin/sips', '-s', 'format', 'png', '-Z', str(MAX_EDGE),
                    str(original), '--out', str(output)], capture_output=True, timeout=15, check=True)
    chunks = list(png_chunks(output.read_bytes()))
    width, height = struct.unpack_from('>II', chunks[0][1])
    if not (0 < width <= MAX_EDGE and 0 < height <= MAX_EDGE):
        raise ValueError('resize bounds')
    return PNG + b''.join(chunk for kind, _, chunk in chunks
                          if kind in {b'IHDR', b'PLTE', b'tRNS', b'IDAT', b'IEND'})


IMAGE_TYPES = {'image/jpeg', 'image/png', 'image/webp'}
FAILURE = (ValueError, OSError, http.client.HTTPException, subprocess.SubprocessError, RecursionError)


def generate(requests, output):
    if not isinstance(requests, dict) or len(requests) > 100:
        raise ValueError('invalid request map')
    output.mkdir(mode=0o700)
    index, counts = {}, Counter()
    with tempfile.TemporaryDirectory() as directory:
        for source, url in sorted(requests.items()):
            if not HEX.fullmatch(source) or public_url(url, PAGE_HOSTS) != url:
                raise ValueError('invalid prepared source')
            try:
                page, html = fetch(url, PAGE_HOSTS, {'text/html'}, 3_000_000)
            except FAILURE as error:
                counts['page_' + failure_name(error)] += 1
                continue
            options = list(candidates(html, page))[:4]
            if not options:
                counts['no_allowed_image'] += 1
                continue
            for image in options:
                try:
                    _, original = fetch(image, IMAGE_HOSTS, IMAGE_TYPES, 8_000_000)
                    png = resize(original, Path(directory))
                except FAILURE as error:
                    counts['image_attempt_' + failure_name(error)] += 1
                    continue
                photo = digest(png)
                (output / f'meal-{photo}.png').write_bytes(png)
                index[source] = photo
                break
            else:
                counts['no_usable_image'] += 1
    (output / 'meal-photos.json').write_text(json.dumps(index, sort_keys=True, indent=2) + '\n', encoding='ascii')
    return {**counts, **verify(output)}


def failure_name(error):
    if isinstance(error, ValueError) and re.fullmatch(r'HTTP [1-5]\d\d', str(error)):
        return str(error).replace(' ', '_')
    return type(error).__name__


def verify(output):
    index = json.loads((output / 'meal-photos.json').read_text(encoding='ascii'))
    if not isinstance(index, dict) or not all(HEX.fullmatch(k) and HEX.fullmatch(v) for k, v in index.items()):
        raise ValueError('invalid manifest')
    names = {f'meal-{h}.png': h for h in index.values()}
    if {f.name for f in output.iterdir()} != {*names, 'meal-photos.json'}:
        raise ValueError('unexpected asset files')
    for name, expected in names.items():
        image = (output / name).read_bytes()
        chunks = list(png_chunks(image))
        width, height = struct.unpack_from('>II', chunks[0][1])
        if digest(image) != expected or not (0 < width <= MAX_EDGE and 0 < height <= MAX_EDGE):
            raise ValueError('invalid image asset')
    return {'manifest_entries': len(index), 'png_files': len(names)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('prepare', 'generate', 'verify'))
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    import sys
    try:
        if args.action == 'prepare':
            requests, result = prepare(json.load(sys.stdin))
            with args.output.open('x', encoding='ascii') as file:
                json.dump(requests, file, sort_keys=True)
        elif args.action == 'generate':
            result = generate(json.load(sys.stdin), args.output)
        else:
            result = verify(args.output)
    except FAILURE + (TypeError, KeyError, AttributeError, struct.error) as error:
        sys.exit('Photo cache failed: ' + failure_name(error))
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    main()

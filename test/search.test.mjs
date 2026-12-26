import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchMovies, parseQuery, sanitize, isMagnet } from '../src/search.mjs';

const H = (c) => c.repeat(40);

const catalog = (movies, extra = {}) => ({
  status: 'ok',
  data: { movie_count: movies.length, movies, ...extra },
});

const movie = (title, year, torrents) => ({ title, year, torrents });
const file = (hash, quality, seeds, extra = {}) => ({
  hash,
  quality,
  seeds,
  size_bytes: 1_500_000_000,
  video_codec: 'x264',
  type: 'web',
  ...extra,
});

// Mock fetch: returns the queued responses in order and records calls.
function mockRequest(...responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(url, init);
    return { ok: true, status: 200, text: async () => JSON.stringify(next) };
  };
  fn.calls = calls;
  return fn;
}

const OPTS = { endpoints: ['https://a.test', 'https://b.test'] };

test('returns contract-shaped results with valid magnets', async () => {
  const request = mockRequest(
    catalog([
      movie('Inception', 2010, [
        file(H('A'), '1080p', 900),
        file(H('b'), '720p', 300, { video_codec: 'x265' }),
      ]),
    ]),
  );
  const results = await searchMovies('inception', { ...OPTS, request });
  assert.equal(results.length, 2);
  const [top] = results;
  assert.deepEqual(Object.keys(top).sort(), [
    'codec',
    'hash',
    'magnet',
    'quality',
    'seeds',
    'size',
    'title',
    'year',
  ]);
  assert.equal(top.title, 'Inception');
  assert.equal(top.year, 2010);
  assert.equal(top.quality, '1080p');
  assert.equal(top.size, 1_500_000_000);
  assert.ok(Number.isInteger(top.size));
  assert.equal(top.seeds, 900);
  assert.equal(top.hash, H('a'), 'hash lowercased');
  assert.equal(top.codec, 'x264');
  assert.ok(isMagnet(top.magnet));
  assert.ok(top.magnet.startsWith(`magnet:?xt=urn:btih:${H('a')}&dn=`));
  assert.equal(results[1].codec, 'x265');
});

test('genuine empty result resolves []', async () => {
  const request = mockRequest({ status: 'ok', data: { movie_count: 0 } });
  assert.deepEqual(await searchMovies('zzzz nothing', { ...OPTS, request }), []);
  assert.equal(request.calls.length, 1, 'does not fall through to next endpoint');
});

test('filtered-out results resolve [] rather than throwing', async () => {
  const request = mockRequest(catalog([movie('Dune', 2021, [file(H('c'), '720p', 5)])]));
  assert.deepEqual(await searchMovies('dune 2160p', { ...OPTS, request }), []);
});

test('provider unavailable throws after trying every endpoint', async () => {
  const req = mockRequest(new TypeError('fetch failed'), () => ({ ok: false, status: 503 }));
  await assert.rejects(
    searchMovies('dune', { ...OPTS, request: req }),
    /Movie search unavailable \(HTTP 503\)/,
  );
  assert.equal(req.calls.length, 2);
});

test('malformed payloads count as unavailable, then falls back', async () => {
  const bad = { status: 'error', data: null };
  const good = catalog([movie('Heat', 1995, [file(H('d'), '1080p', 10)])]);
  const request = mockRequest(bad, good);
  const results = await searchMovies('heat', { ...OPTS, request });
  assert.equal(results.length, 1);
  assert.equal(request.calls[1].url.hostname, 'b.test');

  await assert.rejects(
    searchMovies('heat', {
      ...OPTS,
      request: mockRequest(bad, () => ({ ok: true, text: async () => '<html>' })),
    }),
    /unavailable \(Invalid JSON\)/,
  );
  // files present but none have a readable hash
  const junk = catalog([movie('Heat', 1995, [file('nothex', '1080p', 1)])]);
  await assert.rejects(
    searchMovies('heat', { ...OPTS, request: mockRequest(junk, junk) }),
    /No readable files/,
  );
});

test('inline year and quality, 4k alias, explicit options override', async () => {
  const data = catalog([
    movie('Dune', 2021, [file(H('1'), '2160p', 50), file(H('2'), '1080p', 80)]),
    movie('Dune', 1984, [file(H('3'), '2160p', 70)]),
  ]);
  let request = mockRequest(data);
  let r = await searchMovies('Dune (2021) 4K', { ...OPTS, request });
  assert.deepEqual(
    r.map((x) => x.hash),
    [H('1')],
  );
  const url = request.calls[0].url;
  assert.equal(url.searchParams.get('query_term'), 'Dune');
  assert.equal(url.searchParams.get('quality'), '2160p');
  assert.equal(url.pathname, '/api/v2/list_movies.json');

  request = mockRequest(data);
  r = await searchMovies('dune 2021', { ...OPTS, request, year: 1984, quality: '4k' });
  assert.deepEqual(
    r.map((x) => x.hash),
    [H('3')],
  );
});

test('parseQuery keeps numeric titles', () => {
  assert.deepEqual(parseQuery('Blade Runner 2049'), {
    title: 'Blade Runner 2049',
    year: undefined,
    quality: undefined,
  });
  assert.deepEqual(parseQuery('1917'), { title: '1917', year: undefined, quality: undefined });
  assert.deepEqual(parseQuery('2012 720p'), { title: '2012', year: undefined, quality: '720p' });
  assert.deepEqual(parseQuery('Alien 1979 1080p'), { title: 'Alien', year: '1979', quality: '1080p' });
  assert.deepEqual(parseQuery('4k'), { title: '4k', year: undefined, quality: undefined });
});

test('exact title first, then seeds; limit and dedupe applied', async () => {
  const request = mockRequest(
    catalog([
      movie('Alien Covenant', 2017, [file(H('4'), '1080p', 5000)]),
      movie('Alien', 1979, [file(H('5'), '720p', 10), file(H('6'), '1080p', 400)]),
      movie('Aliens', 1986, [file(H('7'), '1080p', 900), file(H('6'), '1080p', 400)]),
    ]),
  );
  const r = await searchMovies('alien', { ...OPTS, request, limit: 3 });
  assert.deepEqual(
    r.map((x) => x.hash),
    [H('6'), H('5'), H('4')],
  );
  assert.equal(new Set(r.map((x) => x.hash)).size, r.length);
});

test('sanitizes terminal escapes and control chars from provider fields', async () => {
  const evil = '\u001b[2J\u001b]0;pwned\u0007Evil\u202e\u0000 Movie\r\n';
  const request = mockRequest(
    catalog([
      movie(evil, 2020, [file(H('e'), '1080p\u001b[31m', 3, { video_codec: 'x264\u001b[0m\u0007' })]),
      movie('Ok', 2020, [file(H('f'), '1080p', 'lots', { size_bytes: undefined, size: '1.5 GB' })]),
    ]),
  );
  const r = await searchMovies('movie', { ...OPTS, request });
  const e = r.find((x) => x.hash === H('e'));
  assert.equal(e.title, 'Evil Movie');
  assert.equal(e.quality, '1080p');
  assert.equal(e.codec, 'x264');
  for (const x of r) assert.doesNotMatch(JSON.stringify(x), /\\u001b|\\u0007|\u202e/);
  const ok = r.find((x) => x.hash === H('f'));
  assert.equal(ok.seeds, 0);
  assert.equal(ok.size, Math.round(1.5 * 1024 ** 3));
  assert.equal(sanitize('a\u001b[1mb\u200bc'), 'ab c');
});

test('requests are bounded: timeout signal, no redirects, size cap', async () => {
  const request = mockRequest(catalog([]));
  await searchMovies('x', { ...OPTS, request });
  const { init } = request.calls[0];
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.redirect, 'error');

  const huge = () => ({
    ok: true,
    headers: new Headers({ 'content-length': String(50 * 1024 * 1024) }),
    text: async () => '{}',
  });
  await assert.rejects(
    searchMovies('x', { ...OPTS, request: mockRequest(huge, huge) }),
    /Response too large/,
  );

  const big = 'x'.repeat(1024 * 1024);
  const streamed = () =>
    new Response(
      new ReadableStream({
        pull(c) {
          c.enqueue(new TextEncoder().encode(big));
        },
      }),
    );
  await assert.rejects(
    searchMovies('x', { ...OPTS, request: mockRequest(streamed, streamed) }),
    /Response too large/,
  );

  const slow = (_url, init) =>
    new Promise((_, reject) => {
      const keepAlive = setTimeout(() => {}, 5000);
      init.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(keepAlive);
          reject(init.signal.reason);
        },
        { once: true },
      );
    });
  await assert.rejects(
    searchMovies('x', { ...OPTS, request: mockRequest(slow, slow), timeoutMs: 20 }),
    /timed out/,
  );
});

test('rejects bad input', async () => {
  const request = mockRequest();
  await assert.rejects(searchMovies('', { request }), /Enter a movie title/);
  await assert.rejects(searchMovies('a'.repeat(201), { request }), /too long/);
  await assert.rejects(searchMovies(42, { request }), /must be a string/);
  await assert.rejects(searchMovies('dune', { request, quality: '8k' }), /Unsupported quality/);
  await assert.rejects(searchMovies('dune', { request, year: 3000 }), /Invalid year/);
  assert.equal(request.calls.length, 0);
});

test('isMagnet validation', () => {
  assert.ok(isMagnet(`magnet:?xt=urn:btih:${H('a')}`));
  assert.ok(!isMagnet(`magnet:?xt=urn:btih:${H('A')}`));
  assert.ok(!isMagnet(`magnet:?xt=urn:btih:${H('a')}&dn=a b`));
  assert.ok(!isMagnet('http://example.com'));
});

test('recognizes years which are part of the title', async () => {
  const request = mockRequest(catalog([movie('Wonder Woman 1984', 2020, [file(H('f'), '1080p', 4)])]));
  const [row] = await searchMovies('Wonder Woman 1984', { ...OPTS, request });
  assert.equal(row.year, 2020);
});

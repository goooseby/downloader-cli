import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  HttpError,
  downloadHttp,
  filenameFromContentDisposition,
  sanitizeFilename,
} from '../src/http.mjs';

// ---------- fixtures ----------

const SIZE = 64 * 1024;
const CHUNK = 4 * 1024;

let server;
let base;
let routes;
let requests;
let tmpRoot;

/** Serve body with Range + If-Range support, optional slow chunking and a mid-body drop. */
function sendResource(req, res, body, opts = {}) {
  const {
    etag,
    lastModified,
    chunkDelayMs = 0,
    dropAfter = null,
    headers = {},
    ignoreRange = false,
    noLength = false,
  } = opts;
  let start = 0;
  let status = 200;
  const ifRange = req.headers['if-range'];
  const validatorMatches = !ifRange || ifRange === etag || ifRange === lastModified;
  const rangeMatch = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
  if (rangeMatch && validatorMatches && !ignoreRange) {
    start = Number(rangeMatch[1]);
    if (start >= body.length) {
      res.writeHead(416, { 'content-range': `bytes */${body.length}` });
      res.end();
      return;
    }
    status = 206;
  }
  const out = { 'accept-ranges': 'bytes', ...headers };
  if (!noLength) out['content-length'] = body.length - start;
  if (etag) out.etag = etag;
  if (lastModified) out['last-modified'] = lastModified;
  if (status === 206) out['content-range'] = `bytes ${start}-${body.length - 1}/${body.length}`;
  res.writeHead(status, out);

  const slice = body.subarray(start);
  const limit = dropAfter ?? slice.length;
  let pos = 0;
  const tick = () => {
    if (res.destroyed) return;
    if (pos >= limit) {
      if (dropAfter != null)
        res.socket.destroy(); // simulate a network drop mid-body
      else res.end();
      return;
    }
    const chunk = slice.subarray(pos, Math.min(pos + CHUNK, limit));
    pos += chunk.length;
    res.write(chunk);
    setTimeout(tick, chunkDelayMs);
  };
  tick();
}

function route(pathname, handler) {
  routes.set(pathname, handler);
  return `${base}${pathname}`;
}

async function tmpDir() {
  return mkdtemp(path.join(tmpRoot, 'case-'));
}

async function listDir(dir) {
  return (await readdir(dir)).sort();
}

function stateFilesIn(names) {
  return names.filter((n) => n.startsWith('.dl-'));
}

before(async () => {
  routes = new Map();
  requests = [];
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'downloader-http-test-'));
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    requests.push({ path: pathname, headers: { ...req.headers } });
    const handler = routes.get(pathname);
    if (!handler) {
      res.writeHead(404, { 'content-length': 9 });
      res.end('not found');
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(tmpRoot, { recursive: true, force: true });
});

function requestsFor(pathname) {
  return requests.filter((r) => r.path === pathname);
}

// ---------- tests ----------

describe('basic downloads', () => {
  test('saves the file named after the URL path and reports progress', async () => {
    const body = randomBytes(SIZE);
    const url = route('/files/data%20set.bin', (req, res) =>
      sendResource(req, res, body, { etag: '"a1"' }),
    );
    const dir = await tmpDir();
    const progress = [];
    const result = await downloadHttp(url, { dir, onProgress: (p) => progress.push(p) });

    assert.equal(result.path, path.join(dir, 'data set.bin'));
    assert.equal(result.bytes, SIZE);
    assert.deepEqual(await readFile(result.path), body);
    assert.deepEqual(progress.at(-1), { received: SIZE, total: SIZE });
    assert.ok(progress.every((p) => typeof p.received === 'number' && p.total === SIZE));
    assert.deepEqual(stateFilesIn(await listDir(dir)), [], 'no state files left behind');
  });

  test('creates missing nested folders', async () => {
    const body = randomBytes(1000);
    const url = route('/nested.txt', (req, res) => sendResource(req, res, body));
    const dir = path.join(await tmpDir(), 'a', 'b', 'c');
    const result = await downloadHttp(url, { dir });
    assert.equal(result.path, path.join(dir, 'nested.txt'));
    assert.deepEqual(await readFile(result.path), body);
  });

  test('uses the explicit name option', async () => {
    const body = randomBytes(500);
    const url = route('/whatever', (req, res) => sendResource(req, res, body));
    const dir = await tmpDir();
    const result = await downloadHttp(url, { dir, name: 'chosen.dat' });
    assert.equal(result.path, path.join(dir, 'chosen.dat'));
  });

  test('falls back to "download" when nothing names the file', async () => {
    const body = randomBytes(10);
    routes.set('/', (req, res) => sendResource(req, res, body));
    const dir = await tmpDir();
    const result = await downloadHttp(`${base}/`, { dir });
    assert.equal(result.path, path.join(dir, 'download'));
  });

  test('handles responses without Content-Length (total null)', async () => {
    const body = randomBytes(20_000);
    const url = route('/chunked.bin', (req, res) => sendResource(req, res, body, { noLength: true }));
    const dir = await tmpDir();
    const progress = [];
    const result = await downloadHttp(url, { dir, onProgress: (p) => progress.push(p) });
    assert.equal(result.bytes, body.length);
    assert.deepEqual(await readFile(result.path), body);
    assert.ok(progress.every((p) => p.total === null));
  });

  test('follows redirects and names the file from the final URL', async () => {
    const body = randomBytes(300);
    route('/real/target.txt', (req, res) => sendResource(req, res, body));
    const url = route('/old-link', (req, res) => {
      res.writeHead(302, { location: '/real/target.txt' });
      res.end();
    });
    const dir = await tmpDir();
    const result = await downloadHttp(url, { dir });
    assert.equal(result.path, path.join(dir, 'target.txt'));
    assert.deepEqual(await readFile(result.path), body);
  });
});

describe('safe file names', () => {
  test('Content-Disposition cannot escape the folder', async () => {
    const body = randomBytes(100);
    const url = route('/cd-traversal', (req, res) =>
      sendResource(req, res, body, {
        headers: { 'content-disposition': 'attachment; filename="../../evil name.txt"' },
      }),
    );
    const dir = await tmpDir();
    const result = await downloadHttp(url, { dir });
    assert.equal(result.path, path.join(dir, 'evil name.txt'));
    assert.equal(path.dirname(result.path), dir);
  });

  test('Content-Disposition filename* (UTF-8) wins over filename', async () => {
    const body = randomBytes(100);
    const url = route('/cd-utf8', (req, res) =>
      sendResource(req, res, body, {
        headers: {
          'content-disposition': `attachment; filename="fallback.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`,
        },
      }),
    );
    const dir = await tmpDir();
    const result = await downloadHttp(url, { dir });
    assert.equal(path.basename(result.path), 'résumé.pdf');
  });

  test('rejects unsafe explicit names', async () => {
    const dir = await tmpDir();
    for (const name of ['../x', 'a/b', 'a\\b', '.', '..', '', 'nul\0byte']) {
      await assert.rejects(
        downloadHttp(`${base}/x`, { dir, name }),
        { code: 'EUNSAFENAME' },
        `name ${JSON.stringify(name)}`,
      );
    }
  });

  test('sanitizeFilename strips paths, reserved characters and device names', () => {
    assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeFilename('..\\..\\win.ini'), 'win.ini');
    assert.equal(sanitizeFilename('a<b>c:d"e|f?g*h'), 'a_b_c_d_e_f_g_h');
    assert.equal(sanitizeFilename('.hidden'), 'hidden');
    assert.equal(sanitizeFilename('CON.txt'), '_CON.txt');
    assert.equal(sanitizeFilename('...'), null);
    assert.equal(sanitizeFilename('tab\there'), 'tab_here');
    const long = sanitizeFilename(`${'é'.repeat(300)}.mp4`);
    assert.ok(Buffer.byteLength(long) <= 200);
    assert.ok(long.endsWith('.mp4'));
  });

  test('filenameFromContentDisposition parses common forms', () => {
    assert.equal(filenameFromContentDisposition('attachment; filename=plain.txt'), 'plain.txt');
    assert.equal(filenameFromContentDisposition('attachment; filename="q\\"uote.txt"'), 'q"uote.txt');
    assert.equal(
      filenameFromContentDisposition("attachment; filename*=iso-8859-1'en'%E9t%E9.txt"),
      'été.txt',
    );
    assert.equal(filenameFromContentDisposition('inline'), null);
    assert.equal(filenameFromContentDisposition(undefined), null);
  });
});

describe('no clobber', () => {
  test('never overwrites existing files', async () => {
    const body = randomBytes(256);
    const url = route('/report.pdf', (req, res) => sendResource(req, res, body));
    const dir = await tmpDir();
    await writeFile(path.join(dir, 'report.pdf'), 'original');

    const first = await downloadHttp(url, { dir });
    const second = await downloadHttp(url, { dir });

    assert.equal(first.path, path.join(dir, 'report (1).pdf'));
    assert.equal(second.path, path.join(dir, 'report (2).pdf'));
    assert.equal(await readFile(path.join(dir, 'report.pdf'), 'utf8'), 'original');
    assert.deepEqual(await readFile(second.path), body);
  });
});

describe('input validation', () => {
  test('rejects relative or missing dir', async () => {
    await assert.rejects(downloadHttp(`${base}/x`, { dir: 'relative/dir' }), { code: 'EBADDIR' });
    await assert.rejects(downloadHttp(`${base}/x`, {}), { code: 'EBADDIR' });
  });

  test('rejects URLs with credentials and non-http protocols', async () => {
    const dir = await tmpDir();
    await assert.rejects(downloadHttp(`http://user:pw@127.0.0.1/x`, { dir }), { code: 'ECREDENTIALS' });
    await assert.rejects(downloadHttp(`http://user@127.0.0.1/x`, { dir }), { code: 'ECREDENTIALS' });
    await assert.rejects(downloadHttp('ftp://127.0.0.1/x', { dir }), { code: 'EPROTOCOL' });
    await assert.rejects(downloadHttp('file:///etc/passwd', { dir }), { code: 'EPROTOCOL' });
    await assert.rejects(downloadHttp('not a url', { dir }), { code: 'EINVALIDURL' });
  });

  test('rejects redirects to unsupported protocols', async () => {
    const url = route('/to-file', (req, res) => {
      res.writeHead(302, { location: 'file:///etc/passwd' });
      res.end();
    });
    await assert.rejects(downloadHttp(url, { dir: await tmpDir() }), { code: 'EPROTOCOL' });
  });

  test('HTTP errors reject with HttpError and leave no state files', async () => {
    const dir = await tmpDir();
    await assert.rejects(downloadHttp(`${base}/missing`, { dir, retries: 0 }), (err) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 404);
      return true;
    });
    assert.deepEqual(await listDir(dir), []);
  });

  test('an already aborted signal rejects before any request', async () => {
    const before = requests.length;
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(downloadHttp(`${base}/x`, { dir: await tmpDir(), signal: ac.signal }), {
      name: 'AbortError',
    });
    assert.equal(requests.length, before);
  });
});

/** Start a download and abort it once at least `threshold` bytes arrived. */
async function pauseAt(url, dir, threshold) {
  const ac = new AbortController();
  await assert.rejects(
    downloadHttp(url, {
      dir,
      signal: ac.signal,
      onProgress: ({ received }) => {
        if (received >= threshold) ac.abort();
      },
    }),
    { name: 'AbortError' },
  );
  const names = await listDir(dir);
  const part = names.find((n) => n.endsWith('.part'));
  assert.ok(part, 'partial file kept after pause');
  assert.ok(!names.some((n) => n.endsWith('.lock')), 'lock released after pause');
  assert.deepEqual(
    names.filter((n) => !n.startsWith('.dl-')),
    [],
    'no final file while paused',
  );
  return (await stat(path.join(dir, part))).size;
}

describe('pause and resume', () => {
  test('resumes with Range + If-Range (ETag) and produces identical bytes', async () => {
    const body = randomBytes(SIZE);
    const url = route('/pause-etag.bin', (req, res) =>
      sendResource(req, res, body, { etag: '"v1"', chunkDelayMs: 5 }),
    );
    const dir = await tmpDir();

    const partSize = await pauseAt(url, dir, 16 * 1024);
    assert.ok(partSize > 0 && partSize < SIZE, `partial size ${partSize}`);

    const progress = [];
    const result = await downloadHttp(url, { dir, onProgress: (p) => progress.push(p) });
    const resumeReq = requestsFor('/pause-etag.bin').at(-1);
    assert.equal(resumeReq.headers.range, `bytes=${partSize}-`);
    assert.equal(resumeReq.headers['if-range'], '"v1"');
    assert.equal(progress[0].received, partSize, 'progress starts at the resumed offset');
    assert.deepEqual(await readFile(result.path), body);
    assert.equal(result.bytes, SIZE);
    assert.deepEqual(stateFilesIn(await listDir(dir)), []);
  });

  test('resumes with Last-Modified when there is no ETag', async () => {
    const body = randomBytes(SIZE);
    const lastModified = 'Wed, 01 Jan 2025 00:00:00 GMT';
    const url = route('/pause-lm.bin', (req, res) =>
      sendResource(req, res, body, { lastModified, chunkDelayMs: 5 }),
    );
    const dir = await tmpDir();
    await pauseAt(url, dir, 16 * 1024);
    const result = await downloadHttp(url, { dir });
    assert.equal(requestsFor('/pause-lm.bin').at(-1).headers['if-range'], lastModified);
    assert.deepEqual(await readFile(result.path), body);
  });

  test('restarts cleanly when the resource changed while paused', async () => {
    let body = randomBytes(SIZE);
    let etag = '"v1"';
    const url = route('/changes.bin', (req, res) =>
      sendResource(req, res, body, { etag, chunkDelayMs: 5 }),
    );
    const dir = await tmpDir();
    await pauseAt(url, dir, 16 * 1024);

    body = randomBytes(SIZE + 123);
    etag = '"v2"';
    const result = await downloadHttp(url, { dir });
    assert.deepEqual(await readFile(result.path), body, 'new content only, nothing spliced');
    assert.equal(result.bytes, SIZE + 123);
  });

  test('without any validator the partial is discarded, never spliced', async () => {
    const body = randomBytes(SIZE);
    const url = route('/no-validator.bin', (req, res) =>
      sendResource(req, res, body, { chunkDelayMs: 5 }),
    );
    const dir = await tmpDir();
    await pauseAt(url, dir, 16 * 1024);
    const result = await downloadHttp(url, { dir });
    assert.equal(requestsFor('/no-validator.bin').at(-1).headers.range, undefined);
    assert.deepEqual(await readFile(result.path), body);
  });

  test('works when the server ignores Range', async () => {
    const body = randomBytes(SIZE);
    const url = route('/ignores-range.bin', (req, res) =>
      sendResource(req, res, body, { etag: '"r1"', chunkDelayMs: 5, ignoreRange: true }),
    );
    const dir = await tmpDir();
    await pauseAt(url, dir, 16 * 1024);
    const result = await downloadHttp(url, { dir });
    assert.deepEqual(await readFile(result.path), body);
  });

  test('finishes from a complete partial when the server answers 416', async () => {
    const body = randomBytes(8 * 1024);
    const url = route('/complete-partial.bin', (req, res) =>
      sendResource(req, res, body, { etag: '"c1"', chunkDelayMs: 5 }),
    );
    const dir = await tmpDir();
    // Abort on the very last progress call: every byte is on disk but the file is not finalized.
    const partSize = await pauseAt(url, dir, body.length);
    assert.equal(partSize, body.length, 'every reported byte is on disk after a pause');
    const result = await downloadHttp(url, { dir });
    assert.equal(requestsFor('/complete-partial.bin').at(-1).headers.range, `bytes=${body.length}-`);
    assert.deepEqual(await readFile(result.path), body);
  });

  test('a second concurrent call for the same download is refused', async () => {
    const body = randomBytes(SIZE);
    const url = route('/busy.bin', (req, res) =>
      sendResource(req, res, body, { etag: '"b1"', chunkDelayMs: 5 }),
    );
    const dir = await tmpDir();
    const first = downloadHttp(url, { dir });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(downloadHttp(url, { dir }), { code: 'EBUSY' });
    const result = await first;
    assert.deepEqual(await readFile(result.path), body);
  });
});

describe('interruptions', () => {
  test('a dropped connection is retried and resumed automatically', async () => {
    const body = randomBytes(SIZE);
    let calls = 0;
    const url = route('/drop-once.bin', (req, res) => {
      calls += 1;
      sendResource(req, res, body, {
        etag: '"d1"',
        chunkDelayMs: 5,
        dropAfter: calls === 1 ? 10_000 : null,
      });
    });
    const dir = await tmpDir();
    const result = await downloadHttp(url, { dir });
    assert.deepEqual(await readFile(result.path), body);
    const reqs = requestsFor('/drop-once.bin');
    assert.equal(reqs.length, 2);
    assert.match(reqs[1].headers.range ?? '', /^bytes=[1-9]\d*-$/);
  });

  test('with retries: 0 the drop rejects, and the next call resumes', async () => {
    const body = randomBytes(SIZE);
    let calls = 0;
    const url = route('/drop-noretry.bin', (req, res) => {
      calls += 1;
      sendResource(req, res, body, {
        etag: '"d2"',
        chunkDelayMs: 5,
        dropAfter: calls === 1 ? 20_000 : null,
      });
    });
    const dir = await tmpDir();
    await assert.rejects(downloadHttp(url, { dir, retries: 0 }), (err) => {
      assert.ok(
        ['ECONNRESET', 'EINCOMPLETE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(err.code),
        err.code,
      );
      return true;
    });
    const result = await downloadHttp(url, { dir });
    assert.equal(requestsFor('/drop-noretry.bin').at(-1).headers.range?.startsWith('bytes='), true);
    assert.deepEqual(await readFile(result.path), body);
  });

  test('retries 503 and then succeeds', async () => {
    const body = randomBytes(1000);
    let calls = 0;
    const url = route('/flaky.bin', (req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(503, { 'content-length': 0 });
        res.end();
        return;
      }
      sendResource(req, res, body);
    });
    const result = await downloadHttp(url, { dir: await tmpDir() });
    assert.deepEqual(await readFile(result.path), body);
    assert.equal(calls, 2);
  });
});

describe('sha256 verification', () => {
  test('returns the digest when it matches', async () => {
    const body = randomBytes(5000);
    const digest = createHash('sha256').update(body).digest('hex');
    const url = route('/checksum.bin', (req, res) => sendResource(req, res, body));
    const dir = await tmpDir();
    const result = await downloadHttp(url, { dir, sha256: digest.toUpperCase() });
    assert.equal(result.sha256, digest);
    assert.deepEqual(await readFile(result.path), body);
  });

  test('rejects on mismatch and leaves no file behind', async () => {
    const body = randomBytes(5000);
    const wrong = createHash('sha256').update('other').digest('hex');
    const url = route('/checksum-bad.bin', (req, res) => sendResource(req, res, body));
    const dir = await tmpDir();
    await assert.rejects(downloadHttp(url, { dir, sha256: wrong }), {
      code: 'ESHA256MISMATCH',
    });
    assert.deepEqual(await listDir(dir), []);
  });

  test('rejects a malformed digest before any request', async () => {
    const dir = await tmpDir();
    await assert.rejects(downloadHttp(`${base}/checksum.bin`, { dir, sha256: 'abc' }), {
      code: 'ESHA256',
    });
  });
});

test('filenames cannot hide extensions behind directional controls', () => {
  assert.equal(sanitizeFilename('invoice\u202efdp.exe'), 'invoice_fdp.exe');
});

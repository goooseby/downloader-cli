// Direct HTTP/HTTPS download engine. Node 22+, ESM, no dependencies.
//
// Contract:
//   downloadHttp(url, { dir, name?, sha256?, signal?, onProgress?, retries?, timeoutMs? })
//     -> Promise<{ path, bytes, sha256? }>
//
// - url: http: or https: only. URLs carrying a username or password are rejected.
// - dir: absolute folder. Created (recursively) if missing.
// - name: optional base file name. Must not contain path separators or be "." / "..".
//   Without it the name comes from Content-Disposition, then the final URL path, then "download".
// - signal: AbortSignal. Aborting pauses: the partial data is kept and the promise rejects
//   with signal.reason. Calling downloadHttp again with the same url, dir and name resumes.
// - onProgress({ received, total }): bytes on disk so far (including resumed bytes) and the
//   full size, or null when the server does not say.
// - Existing files are never overwritten: "a.txt" becomes "a (1).txt", "a (2).txt", ...
// - Resume uses a Range request guarded by If-Range with the strong ETag or Last-Modified
//   saved from the first response. With no validator the partial data is discarded and the
//   download restarts, so a changed resource can never be spliced into an old one.
// - Network drops mid-transfer are retried (default 3 times) and resume where they stopped.
// - sha256: optional expected SHA-256 hex digest. The finished file is hashed before it is
//   moved into place; a mismatch rejects and removes the partial data. On success the
//   actual digest is returned as sha256.

import { createHash, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const MAX_REDIRECTS = 10;
const MAX_RESTARTS = 3;
const MAX_NAME_BYTES = 200;
const MAX_EXT_CHARS = 16;
const MAX_UNIQUE_TRIES = 10_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30_000;
const META_VERSION = 1;
const USER_AGENT = 'downloader-cli';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RETRIABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRIABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ERR_STREAM_PREMATURE_CLOSE',
  'EINCOMPLETE',
]);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const RESTART = Symbol('restart');

export class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} for ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.code = 'EHTTP';
    this.retriable = RETRIABLE_STATUSES.has(status);
  }
}

function codedError(message, code, ErrorClass = Error) {
  return Object.assign(new ErrorClass(message), { code });
}

/** Parse and validate a download URL. Throws TypeError for anything unsafe. */
export function parseDownloadUrl(input) {
  let url;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(String(input));
  } catch {
    throw codedError(`Invalid URL: ${input}`, 'EINVALIDURL', TypeError);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw codedError(
      `Unsupported protocol ${url.protocol} (http and https only)`,
      'EPROTOCOL',
      TypeError,
    );
  }
  if (url.username || url.password) {
    throw codedError('URLs with embedded credentials are not allowed', 'ECREDENTIALS', TypeError);
  }
  return url;
}

function truncateUtf8(text, maxBytes) {
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

/**
 * Turn any untrusted string into a safe base file name, or null if nothing usable is left.
 * Keeps only the last path segment, replaces control and reserved characters, strips
 * leading dots (no hidden files, no "..") and trailing dots/spaces, caps the length.
 */
export function sanitizeFilename(raw) {
  if (raw == null) return null;
  let name = String(raw).normalize('NFC').split(/[/\\]/).pop();
  name = name.replace(
    /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff<>:"|?*]/g,
    '_',
  );
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) return null;
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) {
    const ext = path.extname(name);
    const keepExt = ext.length > 1 && ext.length <= MAX_EXT_CHARS ? ext : '';
    const base = keepExt ? name.slice(0, -keepExt.length) : name;
    name =
      truncateUtf8(base, MAX_NAME_BYTES - Buffer.byteLength(keepExt)).replace(/[.\s]+$/, '') + keepExt;
  }
  return name || null;
}

/** Extract the raw (unsanitized) file name from a Content-Disposition header value. */
export function filenameFromContentDisposition(value) {
  if (!value) return null;
  const extended = /(?:^|;)\s*filename\*\s*=\s*("?)([^";]*)\1/i.exec(value);
  if (extended) {
    const match = /^([^']*)'[^']*'(.*)$/.exec(extended[2].trim());
    if (match) {
      const charset = match[1].toLowerCase();
      try {
        if (charset === 'utf-8' || charset === '') return decodeURIComponent(match[2]);
        if (charset === 'iso-8859-1') {
          return match[2].replace(/%([0-9a-f]{2})/gi, (_, hex) =>
            String.fromCharCode(parseInt(hex, 16)),
          );
        }
      } catch {
        // Malformed percent-encoding: fall through to the plain filename parameter.
      }
    }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i.exec(value);
  if (!plain) return null;
  const result = plain[1] !== undefined ? plain[1].replace(/\\(.)/g, '$1') : plain[2].trim();
  return result || null;
}

function filenameFromUrl(url) {
  const segment = url.pathname.split('/').filter(Boolean).pop();
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function validateName(name) {
  if (name == null) return null;
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || /[/\\\0]/.test(name)) {
    throw codedError(`Unsafe file name: ${JSON.stringify(name)}`, 'EUNSAFENAME', TypeError);
  }
  const safe = sanitizeFilename(name);
  if (!safe) throw codedError(`Unsafe file name: ${JSON.stringify(name)}`, 'EUNSAFENAME', TypeError);
  return safe;
}

export function validateSha256(value) {
  if (value == null) return undefined;
  const digest = String(value).trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(digest)) {
    throw codedError('--sha256 must be a 64 character hex digest', 'ESHA256', TypeError);
  }
  return digest;
}

async function hashFile(filePath) {
  const hash = createHash('sha256');
  const file = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
  return hash.digest('hex');
}

async function verifySha256(ctx) {
  if (!ctx.sha256) return undefined;
  const actual = await hashFile(ctx.files.part);
  if (actual !== ctx.sha256) {
    await removeQuietly(ctx.files.part, ctx.files.meta);
    throw codedError(
      `SHA-256 mismatch: expected ${ctx.sha256}, got ${actual}`,
      'ESHA256MISMATCH',
    );
  }
  return actual;
}

function validateDir(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
    throw codedError('dir must be an absolute path', 'EBADDIR', TypeError);
  }
  return path.resolve(dir);
}

function stateFiles(dir, url, name) {
  const key = createHash('sha256')
    .update(`${url.href}\0${name ?? ''}`)
    .digest('hex')
    .slice(0, 16);
  const stem = path.join(dir, `.dl-${key}`);
  return { part: `${stem}.part`, meta: `${stem}.json`, lock: `${stem}.lock` };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lockPath, String(process.pid), { flag: 'wx' });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const pid = Number((await readFile(lockPath, 'utf8').catch(() => '')).trim());
      if (!Number.isSafeInteger(pid) || pid <= 0 || processAlive(pid)) break;
      await unlink(lockPath).catch(() => {});
    }
  }
  throw codedError('This download is already running in another call or process', 'EBUSY');
}

async function removeQuietly(...files) {
  await Promise.all(files.map((file) => unlink(file).catch(() => {})));
}

async function readMeta(metaPath, url) {
  try {
    const meta = JSON.parse(await readFile(metaPath, 'utf8'));
    if (
      meta?.v !== META_VERSION ||
      meta.url !== url.href ||
      typeof meta.name !== 'string' ||
      sanitizeFilename(meta.name) !== meta.name
    )
      return null;
    return meta;
  } catch {
    return null;
  }
}

async function writeMeta(metaPath, meta) {
  const tmp = `${metaPath}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(meta), { flag: 'wx', mode: 0o600 });
  await rename(tmp, metaPath);
}

function strongEtag(headers) {
  const etag = headers.etag;
  return typeof etag === 'string' && etag && !etag.startsWith('W/') ? etag : null;
}

function parseLength(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  return Number(value);
}

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value ?? '');
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  };
}

function httpGet(url, headers, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.get(url, { headers, signal }, resolve);
    req.on('error', reject);
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(codedError(`No data received for ${timeoutMs} ms`, 'ETIMEDOUT'));
      });
    }
  });
}

async function openResponse(startUrl, headers, signal, timeoutMs) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await httpGet(current, headers, signal, timeoutMs);
    if (!REDIRECT_STATUSES.has(res.statusCode) || !res.headers.location) {
      return { res, finalUrl: current };
    }
    res.resume();
    const next = parseDownloadUrl(new URL(res.headers.location, current));
    if (current.protocol === 'https:' && next.protocol === 'http:') {
      throw codedError(`Refusing redirect from https to http: ${next.href}`, 'EDOWNGRADE');
    }
    current = next;
  }
  throw codedError(`Too many redirects (more than ${MAX_REDIRECTS})`, 'EREDIRECTS');
}

// Chunks are written one at a time and reported only after they are on disk, so when a
// pause (abort) arrives every byte the caller saw in onProgress is kept for the resume.
async function writeBody(res, partPath, offset, total, onProgress, signal) {
  const onAbort = () => res.destroy(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const flags =
    fsConstants.O_WRONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (offset > 0 ? fsConstants.O_APPEND : fsConstants.O_CREAT | fsConstants.O_TRUNC);
  const file = await open(partPath, flags, 0o600);
  let received = offset;
  try {
    for await (const chunk of res) {
      await file.writeFile(chunk);
      received += chunk.length;
      onProgress?.({ received, total });
    }
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    res.destroy();
    await file.sync().catch(() => {});
    await file.close();
  }
  return received;
}

async function finalize(dir, name, partPath) {
  const ext = path.extname(name);
  const base = ext && ext !== name ? name.slice(0, -ext.length) : name;
  const plainExt = base === name ? '' : ext;
  for (let i = 0; i < MAX_UNIQUE_TRIES; i += 1) {
    const candidate = path.join(dir, i === 0 ? name : `${base} (${i})${plainExt}`);
    try {
      await link(partPath, candidate); // atomic, fails with EEXIST instead of overwriting
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      if (!['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS', 'EACCES'].includes(err.code)) throw err;
      try {
        await copyFile(partPath, candidate, fsConstants.COPYFILE_EXCL);
      } catch (copyErr) {
        if (copyErr.code === 'EEXIST') continue;
        throw copyErr;
      }
    }
    await unlink(partPath);
    return candidate;
  }
  throw codedError(`No free file name for ${name} in ${dir}`, 'EEXIST');
}

async function attempt(ctx) {
  const { url, dir, files, name, signal, onProgress, timeoutMs } = ctx;
  const meta = await readMeta(files.meta, url);
  const partInfo = await lstat(files.part).catch(() => null);
  if (partInfo && (!partInfo.isFile() || partInfo.nlink !== 1)) {
    throw codedError(`Partial file is not a regular file: ${files.part}`, 'ENOTFILE');
  }
  const validator = meta?.etag ?? meta?.lastModified ?? null;
  let offset = partInfo && validator ? partInfo.size : 0;
  if (meta?.total != null && offset > meta.total) offset = 0;

  const headers = { 'accept-encoding': 'identity', 'user-agent': USER_AGENT };
  if (offset > 0) {
    headers.range = `bytes=${offset}-`;
    headers['if-range'] = validator;
  }

  const { res, finalUrl } = await openResponse(url, headers, signal, timeoutMs);
  const status = res.statusCode;

  if (status === 416 && offset > 0) {
    res.resume();
    const unsatisfied = /^bytes\s+\*\/(\d+)$/i.exec(res.headers['content-range'] ?? '');
    const serverTotal = unsatisfied ? Number(unsatisfied[1]) : meta.total;
    if (meta.total != null && offset === meta.total && serverTotal === offset) {
      onProgress?.({ received: offset, total: offset });
      const sha256 = await verifySha256(ctx);
      const result = { path: await finalize(dir, meta.name, files.part), bytes: offset };
      if (sha256) result.sha256 = sha256;
      return result;
    }
    await removeQuietly(files.part, files.meta);
    return RESTART;
  }

  if (status === 206 && offset > 0) {
    const range = parseContentRange(res.headers['content-range']);
    const etag = strongEtag(res.headers);
    const changed =
      !range ||
      range.start !== offset ||
      range.end < offset ||
      range.total == null ||
      range.end !== range.total - 1 ||
      (meta.lastModified &&
        !meta.etag &&
        res.headers['last-modified'] &&
        meta.lastModified !== res.headers['last-modified']) ||
      (meta.total != null && range.total !== meta.total) ||
      (meta.etag && etag && etag !== meta.etag);
    if (changed) {
      res.destroy();
      await removeQuietly(files.part, files.meta);
      return RESTART;
    }
    return receive(ctx, res, offset, meta.total ?? range.total, meta.name);
  }

  if (status !== 200) {
    res.resume();
    throw new HttpError(status, finalUrl.href);
  }

  // Fresh download (first try, server ignored Range, or If-Range said the resource changed).
  const total = parseLength(res.headers['content-length']);
  const resolvedName =
    name ??
    sanitizeFilename(filenameFromContentDisposition(res.headers['content-disposition'])) ??
    sanitizeFilename(filenameFromUrl(finalUrl)) ??
    'download';
  // Discard obsolete bytes before writing the new validator, even if interrupted.
  if (partInfo) await unlink(files.part);
  await writeMeta(files.meta, {
    v: META_VERSION,
    url: url.href,
    etag: strongEtag(res.headers),
    lastModified: res.headers['last-modified'] ?? null,
    total,
    name: resolvedName,
  });
  return receive(ctx, res, 0, total, resolvedName);
}

async function receive(ctx, res, offset, total, resolvedName) {
  const { dir, files, signal, onProgress } = ctx;
  onProgress?.({ received: offset, total });
  const received = await writeBody(res, files.part, offset, total, onProgress, signal);
  const onDisk = (await stat(files.part)).size;
  if (total != null && onDisk < total) {
    throw codedError(`Connection ended at ${onDisk} of ${total} bytes`, 'EINCOMPLETE');
  }
  if (total != null && onDisk > total) {
    await removeQuietly(files.part, files.meta);
    throw codedError(`Server sent ${onDisk} bytes, expected ${total}`, 'ELENGTH');
  }
  const sha256 = await verifySha256(ctx);
  const finalPath = await finalize(dir, resolvedName, files.part);
  await removeQuietly(files.meta);
  const result = { path: finalPath, bytes: total ?? Math.max(received, onDisk) };
  if (sha256) result.sha256 = sha256;
  return result;
}

function isRetriable(err) {
  if (err instanceof HttpError) return err.retriable;
  return RETRIABLE_CODES.has(err?.code);
}

/**
 * Download url into dir. Resolves { path, bytes }. See the contract at the top of this file.
 */
export async function downloadHttp(url, options = {}) {
  const {
    dir: rawDir,
    name: rawName,
    sha256: rawSha256,
    signal,
    onProgress,
    retries = DEFAULT_RETRIES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;
  const parsedUrl = parseDownloadUrl(url);
  const dir = validateDir(rawDir);
  const name = validateName(rawName);
  const sha256 = validateSha256(rawSha256);
  if (onProgress != null && typeof onProgress !== 'function') {
    throw new TypeError('onProgress must be a function');
  }
  signal?.throwIfAborted();

  await mkdir(dir, { recursive: true });
  const files = stateFiles(dir, parsedUrl, name);
  await acquireLock(files.lock);
  const ctx = { url: parsedUrl, dir, files, name, sha256, signal, onProgress, timeoutMs };
  try {
    let failures = 0;
    let highWater = 0;
    let restarts = 0;
    for (;;) {
      try {
        const result = await attempt(ctx);
        if (result !== RESTART) return result;
        restarts += 1;
        if (restarts > MAX_RESTARTS) {
          throw codedError('Server kept answering resume requests inconsistently', 'ERESUME');
        }
      } catch (err) {
        if (signal?.aborted) throw signal.reason ?? err;
        if (!isRetriable(err)) throw err;
        const bytes = (await stat(files.part).catch(() => null))?.size ?? 0;
        if (bytes > highWater) {
          highWater = bytes;
          failures = 0;
        }
        if (failures >= retries) throw err;
        failures += 1;
        await sleep(Math.min(250 * 2 ** (failures - 1), 4000), undefined, { signal });
      }
    }
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err;
    throw err;
  } finally {
    await removeQuietly(files.lock);
  }
}

// Web Clipboard: a shared clipboard for devices on the same private network.
// Plain Node, no dependencies. Clips live in DATA_DIR: index.json plus one file per upload.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';

const HOUR = 3600_000;
const MB = 1024 * 1024;
const GB = 1024 * MB;
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
// Only these are ever shown in the page. Everything else (SVG and HTML included) is download-only.
const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const DEVICES = new Set(['iPhone', 'iPad', 'Android', 'Mac', 'Windows PC', 'Linux PC']);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function createApp({
  dataDir,
  allowedHosts = [],
  lifetimeMs = 24 * HOUR,
  maxText = 512 * 1024,
  maxFile = 5 * GB,
  maxTotal = 10 * GB,
  minDiskFree = 5 * GB, // never fill the disk: other things on the server need it
  maxClips = 300,
}) {
  const filesDir = path.join(dataDir, 'files');
  const indexFile = path.join(dataDir, 'index.json');
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  let clips = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : [];
  const listeners = new Set();
  const uploads = new Set(); // { expected, written } for each upload in progress

  const known = new Set(clips.map((c) => c.id));
  for (const f of fs.readdirSync(filesDir)) if (!known.has(f)) fs.rmSync(path.join(filesDir, f));

  // Write a new copy and swap it in, so a crash can't leave half an index
  function save() {
    fs.writeFileSync(indexFile + '.tmp', JSON.stringify(clips), { mode: 0o600 });
    fs.renameSync(indexFile + '.tmp', indexFile);
    for (const res of listeners) res.write('event: changed\ndata: \n\n');
  }

  function remove(shouldRemove) {
    const gone = clips.filter(shouldRemove);
    if (!gone.length) return 0;
    clips = clips.filter((c) => !gone.includes(c));
    save();
    for (const c of gone) if (c.type === 'file') fs.rmSync(path.join(filesDir, c.id), { force: true });
    return gone.length;
  }

  const expired = (c) => !c.kept && c.expires <= Date.now();

  function checkRoom(bytes) {
    if (clips.length >= maxClips) throw new HttpError(507, 'The clipboard is full. Delete something first.');
    if (bytes > room()) throw new HttpError(507, 'Not enough space left. Delete some files first.');
  }

  // Bytes that can still be added, counting uploads in progress as if they had finished
  function room() {
    const used = clips.reduce((n, c) => n + c.size, 0);
    let expected = 0;
    let toWrite = 0;
    for (const u of uploads) { expected += u.expected; toWrite += u.expected - u.written; }
    const disk = fs.statfsSync(dataDir);
    return Math.max(0, Math.min(maxTotal - used - expected, disk.bavail * disk.bsize - minDiskFree - toWrite));
  }

  function add(req, clip) {
    const device = DEVICES.has(req.headers['x-device']) ? req.headers['x-device'] : null;
    const now = Date.now();
    const full = { id: randomUUID(), ...clip, device, created: now, expires: now + lifetimeMs, kept: false };
    clips.unshift(full);
    save();
    return full;
  }

  // There's no sign-in, so other websites open in the same browser must not be able to reach this.
  // Requiring an IP address (or a listed name) as the host stops DNS rebinding; the origin check stops cross-site writes.
  function checkCaller(req) {
    let host;
    try { host = new URL(`http://${req.headers.host}`); } catch { throw new HttpError(400, 'Bad host'); }
    const name = host.hostname.replace(/^\[|\]$/g, '');
    if (!isIP(name) && name !== 'localhost' && !allowedHosts.includes(name)) throw new HttpError(403, 'Unknown host');
    if (req.method !== 'GET' && req.headers.origin) {
      let origin;
      try { origin = new URL(req.headers.origin).host; } catch { /* "null" origins fall through and are refused */ }
      if (origin !== host.host) throw new HttpError(403, 'Requests from other sites are not allowed');
    }
  }

  async function readJson(req, limit) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Expected JSON');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new HttpError(413, 'That text is too long.');
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks)) ?? {}; } catch { throw new HttpError(400, 'Bad JSON'); }
  }

  async function addText(req) {
    const { text } = await readJson(req, maxText * 6); // JSON escaping can make text up to 6x longer
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'There was no text to save.');
    const size = Buffer.byteLength(text);
    if (size > maxText) throw new HttpError(413, 'That text is too long.');
    checkRoom(size);
    return add(req, { type: 'text', text, size });
  }

  async function addFile(req) {
    if (req.headers['content-type'] !== 'application/octet-stream') throw new HttpError(415, 'Expected a file');
    const expected = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(expected)) throw new HttpError(411, 'The file size is missing.');
    if (!expected) throw new HttpError(400, 'That file is empty.');
    if (expected > maxFile) throw new HttpError(413, `Files can be up to ${maxFile / GB} GB.`);
    checkRoom(expected);
    let name = '';
    try { name = decodeURIComponent(req.headers['x-file-name'] ?? ''); } catch { /* keep the fallback name */ }
    name = name.replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200) || 'file';
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(req.headers['x-file-type'] ?? '') ? req.headers['x-file-type'] : 'application/octet-stream';

    const id = randomUUID();
    const dest = path.join(filesDir, id);
    const upload = { expected, written: 0 };
    const count = new Transform({
      transform(chunk, _enc, done) { upload.written += chunk.length; done(null, chunk); },
    });
    uploads.add(upload);
    try {
      await pipeline(req, count, fs.createWriteStream(dest, { mode: 0o600 }));
    } catch (err) {
      fs.rmSync(dest, { force: true });
      throw err;
    } finally {
      uploads.delete(upload);
    }
    return add(req, { id, type: 'file', name, mime, size: upload.written, image: INLINE_IMAGES.has(mime) });
  }

  function sendFile(res, id, download) {
    const clip = clips.find((c) => c.id === id && c.type === 'file' && !expired(c));
    if (!clip) throw new HttpError(404, 'That file has gone.');
    const inline = clip.image && !download;
    res.writeHead(200, {
      'Content-Type': clip.image ? clip.mime : 'application/octet-stream',
      'Content-Length': clip.size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(clip.name.toWellFormed()).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    });
    pipeline(fs.createReadStream(path.join(filesDir, id)), res).catch(() => res.destroy());
  }

  function listen(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write('retry: 2000\n\n');
    listeners.add(res);
    res.on('close', () => listeners.delete(res));
  }

  function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function route(req, res) {
    checkCaller(req);
    const url = new URL(req.url, 'http://local');
    const [, id] = url.pathname.match(/^\/(?:api\/clips|files)\/([0-9a-f-]{36})$/) ?? [];
    const at = `${req.method} ${id ? url.pathname.replace(id, ':id') : url.pathname}`;

    switch (at) {
      case 'GET /api/health': return json(res, 200, { ok: true });
      case 'GET /api/events': return listen(req, res);
      case 'GET /api/clips': return json(res, 200, { clips: clips.filter((c) => !expired(c)), maxFile, room: room() });
      case 'POST /api/clips': return json(res, 201, await addText(req));
      case 'POST /api/files': return json(res, 201, await addFile(req));
      case 'DELETE /api/clips': return json(res, 200, { deleted: remove((c) => !c.kept) });
      case 'GET /files/:id': return sendFile(res, id, url.searchParams.has('download'));
      case 'DELETE /api/clips/:id': return json(res, 200, { deleted: remove((c) => c.id === id) });
      case 'PATCH /api/clips/:id': {
        const { kept } = await readJson(req, 1024);
        const clip = clips.find((c) => c.id === id);
        if (!clip) throw new HttpError(404, 'That item has gone.');
        if (typeof kept !== 'boolean') throw new HttpError(400, 'Expected kept to be true or false');
        clip.kept = kept;
        if (!kept) clip.expires = Date.now() + lifetimeMs; // a full day again, not instantly gone
        save();
        return json(res, 200, clip);
      }
    }
    const page = req.method === 'GET' && Object.hasOwn(STATIC, url.pathname) && STATIC[url.pathname];
    if (!page) throw new HttpError(404, 'Not found');
    res.writeHead(200, { 'Content-Type': page[1], 'Cache-Control': 'no-cache' });
    res.end(await fs.promises.readFile(path.join(PUBLIC_DIR, page[0])));
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    try {
      await route(req, res);
    } catch (err) {
      if (!err.status && !req.destroyed) console.error(err);
      if (res.headersSent || res.destroyed) return res.destroy();
      res.setHeader('Connection', 'close'); // the rest of a refused upload is never read
      json(res, err.status ?? 500, { error: err.status ? err.message : 'Something went wrong on the server.' });
    }
  });

  server.requestTimeout = 0; // Node's default cuts off any upload longer than 5 minutes

  const sweep = setInterval(() => remove(expired), 60_000);
  const heartbeat = setInterval(() => { for (const res of listeners) res.write(': still here\n\n'); }, 25_000);
  server.on('close', () => { clearInterval(sweep); clearInterval(heartbeat); });
  remove(expired);
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3010;
  const host = process.env.HOST || '127.0.0.1';
  const server = createApp({
    dataDir: path.resolve(process.env.DATA_DIR || 'data'),
    allowedHosts: (process.env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean),
  });
  server.listen(port, host, () => console.log(`Web Clipboard on http://${host}:${port}`));
  process.on('SIGTERM', () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
}

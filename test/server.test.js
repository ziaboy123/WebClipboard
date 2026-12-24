import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server.js';

async function start(t, options = {}) {
  const dataDir = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
  const server = createApp({ dataDir, ...options });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const stop = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
  t.after(stop);
  const base = `http://127.0.0.1:${server.address().port}`;
  const addText = (text, headers = {}) => fetch(`${base}/api/clips`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ text }),
  });
  const addFile = (body, name, type) => fetch(`${base}/api/files`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), 'X-File-Type': type }, body,
  });
  const list = async () => (await (await fetch(`${base}/api/clips`)).json()).clips;
  return { base, dataDir, stop, addText, addFile, list };
}

test('text comes back exactly as saved, newest first', async (t) => {
  const app = await start(t);
  const text = '  two\n\tlines <b>&amp;</b> 🐉 ';
  await app.addText('first');
  assert.equal((await app.addText(text, { 'X-Device': 'iPhone' })).status, 201);
  const clips = await app.list();
  assert.deepEqual(clips.map((c) => c.text), [text, 'first']);
  assert.equal(clips[0].device, 'iPhone');
});

test('blank and oversized text is refused', async (t) => {
  const app = await start(t, { maxText: 10 });
  assert.equal((await app.addText('  \n')).status, 400);
  assert.equal((await app.addText('x'.repeat(11))).status, 413);
  assert.equal((await app.list()).length, 0);
});

test('files download with the same bytes and name', async (t) => {
  const app = await start(t);
  const bytes = Buffer.from([0, 255, 1, 2, 3]);
  const clip = await (await app.addFile(bytes, "résumé (1)'.pdf", 'application/pdf')).json();
  const res = await fetch(`${app.base}/files/${clip.id}`);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  assert.match(res.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''r%C3%A9sum%C3%A9%20%281%29%27\.pdf$/);
});

test('HTML and SVG uploads can never run as a page', async (t) => {
  const app = await start(t);
  for (const type of ['text/html', 'image/svg+xml']) {
    const clip = await (await app.addFile('<script>1</script>', 'x', type)).json();
    const res = await fetch(`${app.base}/files/${clip.id}`);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition'), /^attachment/);
  }
});

test('an oversized file is refused and leaves nothing behind', async (t) => {
  const app = await start(t, { maxFile: 1000 });
  const status = await app.addFile(Buffer.alloc(5000), 'big', 'application/zip').then((r) => r.status);
  assert.equal(status, 413);
  assert.equal(fs.readdirSync(path.join(app.dataDir, 'files')).length, 0);
});

test('uploads are refused when space runs out', async (t) => {
  const full = await start(t, { maxTotal: 1000 });
  assert.equal((await full.addFile(Buffer.alloc(800), 'a', 'application/zip')).status, 201);
  assert.equal((await full.addFile(Buffer.alloc(800), 'b', 'application/zip')).status, 507);
  const lowDisk = await start(t, { minDiskFree: Number.MAX_SAFE_INTEGER });
  assert.equal((await lowDisk.addFile(Buffer.alloc(10), 'c', 'application/zip')).status, 507);
});

test('clips expire unless kept, and clearing leaves kept ones', async (t) => {
  const app = await start(t, { lifetimeMs: 300 });
  const kept = await (await app.addText('keep me')).json();
  await app.addText('temporary');
  await fetch(`${app.base}/api/clips/${kept.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"kept":true}' });
  await new Promise((r) => setTimeout(r, 350));
  assert.deepEqual((await app.list()).map((c) => c.text), ['keep me']);
  await fetch(`${app.base}/api/clips`, { method: 'DELETE' });
  assert.equal((await app.list()).length, 1);
});

test('deleting a file removes it from disk', async (t) => {
  const app = await start(t);
  const clip = await (await app.addFile('hello', 'a.txt', 'text/plain')).json();
  await fetch(`${app.base}/api/clips/${clip.id}`, { method: 'DELETE' });
  assert.equal(fs.readdirSync(path.join(app.dataDir, 'files')).length, 0);
  assert.equal((await fetch(`${app.base}/files/${clip.id}`)).status, 404);
});

test('clips survive a restart', async (t) => {
  const app = await start(t);
  await app.addText('still here');
  await app.addFile('hello', 'a.txt', 'text/plain');
  await app.stop();
  const again = await start(t, { dataDir: app.dataDir });
  const [file, text] = await again.list();
  assert.equal(text.text, 'still here');
  assert.equal(await (await fetch(`${again.base}/files/${file.id}`)).text(), 'hello');
});

test('other websites cannot write to it or read it by DNS rebinding', async (t) => {
  const app = await start(t);
  for (const origin of ['https://evil.example', 'null']) assert.equal((await app.addText('x', { Origin: origin })).status, 403);
  const { port } = new URL(app.base);
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/api/clips', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(status, 403);
});

test('open pages are told when something changes', async (t) => {
  const app = await start(t);
  const res = await fetch(`${app.base}/api/events`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  await app.addText('ping');
  assert.match((await reader.read()).value, /event: changed/);
});

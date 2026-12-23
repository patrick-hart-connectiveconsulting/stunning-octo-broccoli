// Regression tests for the lower-risk hardening items.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApp } from '../src/server.js';
import { renderMarkdown } from '../public/ui/core.js';

const TOKEN = 'hard-token';
let dir;
let app;
let base;
let port;

async function call(path, { method = 'GET', json, token = TOKEN } = {}) {
  const headers = {};
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hard-'));
  app = await createApp({ dataDir: join(dir, 'data'), token: TOKEN, maxFileSize: 1024, schedulerIntervalMs: 50 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  port = app.server.address().port;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  app.close();
  await rm(dir, { recursive: true, force: true });
});

test('admin pages send a strict Content-Security-Policy and refuse framing', async () => {
  for (const path of ['/', '/streams.html']) {
    const r = await fetch(base + path);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'(;|$)/, path);
    assert.match(csp, /frame-ancestors 'none'/, path);
    assert.match(csp, /object-src 'none'/, path);
    assert.equal(r.headers.get('x-frame-options'), 'DENY', path);
    assert.equal(r.headers.get('referrer-policy'), 'same-origin', path);
  }
  const demo = await fetch(`${base}/ui/demo.html`);
  assert.match(demo.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const js = await fetch(`${base}/ui/streams-ui.js`);
  assert.equal(js.headers.get('content-security-policy'), null); // scripts themselves get no page policy
});

test('oversized bodies get a 413 response, not a dropped connection', async () => {
  const send = (path, headers, bytes) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { Authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, connection: res.headers.connection }));
    });
    req.on('error', reject);
    req.end(Buffer.alloc(bytes, 'a'));
  });
  // JSON limit (1 MB), declared up front.
  const json = await send('/api/streams', { 'Content-Type': 'application/json' }, 2 * 1024 * 1024);
  assert.equal(json.status, 413);
  assert.match(JSON.parse(json.body).error.message, /Payload too large/);
  assert.equal(json.connection, 'close');
  // Chunked upload with no Content-Length: the limit is found while reading.
  const chunked = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/upload', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'multipart/form-data; boundary=x', 'Transfer-Encoding': 'chunked' } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    const chunk = Buffer.alloc(64 * 1024, 'b');
    let sent = 0;
    const pump = () => {
      while (sent < 4 * 1024 * 1024) {
        sent += chunk.length;
        if (!req.write(chunk)) return req.once('drain', pump);
      }
      req.end();
    };
    req.on('response', () => {}); // the answer may arrive before we finish sending
    pump();
  }).catch((err) => ({ status: 'error', body: err.message }));
  assert.equal(chunked.status, 413, chunked.body);
});

test('generated UIDs stay within maxLength', async () => {
  await call('/api/streams', { method: 'POST', json: { name: 'Short', fields: [{ name: 'title', type: 'string' }, { name: 'slug', type: 'uid', targetField: 'title', maxLength: 10 }] } });
  const slugs = [];
  for (let i = 0; i < 12; i++) slugs.push((await call('/api/streams/short/items', { method: 'POST', json: { data: { title: 'abcdefghijklmnop' } } })).data.data.slug);
  for (const s of slugs) assert.ok(s.length <= 10, s);
  assert.equal(new Set(slugs).size, slugs.length);
  assert.deepEqual(slugs.slice(0, 3), ['abcd', 'abcd-2', 'abcd-3']);
  assert.equal(slugs[10], 'abcd-11');
});

test('anonymous readers do not see scheduling details', async () => {
  await call('/api/streams', { method: 'POST', json: { name: 'News', draftAndPublish: true } });
  const item = (await call('/api/streams/news/items', { method: 'POST', json: { data: { t: 1 }, publish: true, unpublishAt: new Date(Date.now() + 3600000).toISOString() } })).data;
  const anonList = (await call('/api/streams/news/items', { token: null })).data.data[0];
  const anonOne = (await call(`/api/streams/news/items/${item.id}`, { token: null })).data;
  for (const v of [anonList, anonOne]) {
    assert.equal('unpublishAt' in v, false);
    assert.equal('publishAt' in v, false);
  }
  assert.ok((await call(`/api/streams/news/items/${item.id}`)).data.unpublishAt);
});

test('publish and unpublish due in the same tick end consistently', async () => {
  const soon = (ms) => new Date(Date.now() + ms).toISOString();
  const item = (await call('/api/streams/news/items', { method: 'POST', json: { data: { t: 2 }, publishAt: soon(60), unpublishAt: soon(80) } })).data;
  await new Promise((r) => setTimeout(r, 400));
  const after = (await call(`/api/streams/news/items/${item.id}`)).data;
  assert.equal(after.publishedAt, null);
  assert.equal(after.publishAt, null);
  assert.equal(after.unpublishAt, null);
});

test('a stale temporary file cannot keep loose permissions', { skip: process.platform === 'win32' }, async () => {
  const db = join(dir, 'data', 'db.json');
  await writeFile(`${db}.${process.pid}.tmp`, 'stale', { mode: 0o644 });
  await call('/api/streams', { method: 'POST', json: { name: 'Perm' } });
  assert.equal((await stat(db)).mode & 0o777, 0o600);
});

test('deeply nested quotes render without a stack overflow', () => {
  const html = renderMarkdown(`${'>'.repeat(50000)} deep <b>x</b>`);
  assert.equal((html.match(/<blockquote>/g) || []).length, 9);
  assert.ok(!html.includes('<b>'));
});

// ---- fixes from the review of 0.8.1 ---------------------------------------------

test('another spelling of an admin page address gets the same policy', async () => {
  const get = (path) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => { res.resume(); resolve(res); }).on('error', reject);
  });
  for (const path of ['/ui%2F..%2Fstreams.html', '/x%2F..%2Findex.html', '/index.html', '/streams.html/']) {
    const res = await get(path);
    if (res.statusCode !== 200) continue; // not served at all is fine too
    assert.match(res.headers['content-security-policy'], /script-src 'self'(;|$)/, path);
    assert.equal(res.headers['x-frame-options'], 'DENY', path);
  }
  assert.equal((await get('/ui%2F..%2Fstreams.html')).statusCode, 200); // the case this guards is really served
  // Images hosted elsewhere show in the Embed preview, as they would on a website.
  assert.match((await get('/streams.html')).headers['content-security-policy'], /img-src [^;]*https:/);
});

test('Markdown: a line separator in a heading does not hang, and the function works as a callback', () => {
  for (const sep of ['\u2028', '\u2029']) {
    const html = renderMarkdown(`# Title${sep}more text\n\nNext`);
    assert.match(html, /^<h1>Title/);
    assert.match(html, /<p>Next<\/p>$/);
  }
  const out = Array.from({ length: 12 }, () => '> **bold** quote').map(renderMarkdown);
  assert.equal(out[11], out[0]);
  assert.match(out[11], /<strong>bold<\/strong>/);
});

test('generated UIDs work with a short maxLength, and say so when nothing fits', async () => {
  for (const max of [1, 3, 5, 6]) {
    const made = await call('/api/streams', { method: 'POST', json: { name: `Tiny${max}`, fields: [{ name: 'title', type: 'string' }, { name: 'slug', type: 'uid', targetField: 'title', maxLength: max }] } });
    assert.equal(made.status, 201);
    const first = await call(`/api/streams/tiny${max}/items`, { method: 'POST', json: { data: { title: 'abcdefghijkl' } } });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(first.data.data.slug, 'a');
  }
  // maxLength 3: "a", then "a-2" … "a-9"; "a-10" does not fit.
  const slugs = [];
  for (let i = 0; i < 8; i++) slugs.push((await call('/api/streams/tiny3/items', { method: 'POST', json: { data: { title: 'abcdefghijkl' } } })).data.data.slug);
  assert.deepEqual(slugs, ['a-2', 'a-3', 'a-4', 'a-5', 'a-6', 'a-7', 'a-8', 'a-9']);
  const full = await call('/api/streams/tiny3/items', { method: 'POST', json: { data: { title: 'abcdefghijkl' } } });
  assert.equal(full.status, 400);
  assert.match(JSON.stringify(full.data.error.details), /no unused value fits in 3 characters/);
  // maxLength 1 has no room for any suffix.
  assert.equal((await call('/api/streams/tiny1/items', { method: 'POST', json: { data: { title: 'abc' } } })).status, 400);
});

test('live feed client: stops on a final error, and joins a line ending split across chunks', async () => {
  const { openEventStream } = await import('../public/ui/sse.js');
  let hits = 0;
  const feed = http.createServer((req, res) => {
    hits++;
    if (req.url === '/gone') {
      if (hits > 1) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('retry: 20\n\n'); // closes at once: the client reconnects after 20 ms
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: created\r');
    setTimeout(() => res.write('\ndata: {"a":1}\r\n\r\n'), 60);
  });
  await new Promise((r) => feed.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${feed.address().port}`;
  try {
    const errors = [];
    const gone = openEventStream(`${at}/gone`, { onError: (e) => errors.push(e) });
    await new Promise((r) => setTimeout(r, 500));
    gone.close();
    assert.equal(hits, 2, 'one reconnect, then no more requests after the 404');
    assert.equal(errors.at(-1).status, 404);
    assert.equal(errors.at(-1).fatal, true);

    const events = [];
    const split = openEventStream(`${at}/split`, { onEvent: (type, data) => events.push([type, data]) });
    await new Promise((r) => setTimeout(r, 400));
    split.close();
    assert.deepEqual(events, [['created', '{"a":1}']]);
  } finally {
    feed.closeAllConnections();
    feed.close();
  }
});

test('the POC website stays out of production', async () => {
  const { execFile } = await import('node:child_process');
  const { readFile, readdir } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const refused = await new Promise((r) => execFile(process.execPath, [join(root, 'poc-site', 'server.js')], { env: { ...process.env, NODE_ENV: 'production' }, timeout: 10000 }, (err, out, stderr) => r({ code: err?.code, stderr })));
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /local testing only/);
  for (const name of await readdir(join(root, 'src'))) assert.doesNotMatch(await readFile(join(root, 'src', name), 'utf8'), /poc-site/, name);
  for (const path of ['/poc-site/server.js', '/..%2Fpoc-site%2Fserver.js']) assert.equal((await fetch(base + path)).status, 404, path);
  const { files } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.ok(files.length && !files.some((f) => /poc|test|^\.$|^\*/.test(f)));
});

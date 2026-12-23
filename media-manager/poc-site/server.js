#!/usr/bin/env node
// A small website that uses Media Manager the way a real one would, to try everything by hand.
//
//   npm run poc                              the website on :1340, Media Manager on :1338
//   npm run poc -- --reset                   delete the POC data first (also makes the dates fresh)
//   npm run poc -- --port=4000 --cms-port=4001
//
// Both servers accept connections from this computer only. The POC keeps its own data in
// data-poc/, apart from the data/ folder that `npm run start:local` uses.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApp } from '../src/server.js';
import { HttpError, readBody, readJsonObject, send } from '../src/http.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = 'dev-token'; // same as start:local; only this computer can reach the servers
const HOOK_PATH = '/hooks/media-manager';
const HOOKED = ['demo-blog', 'demo-events'];
const MAX_PHOTO = 20 * 1024 * 1024;
const OUTSIDE_IMAGE = 'https://raw.githubusercontent.com/github/explore/main/topics/nodejs/nodejs.png';
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

// URL -> page file. A trailing ":x" segment is read by the component on the page.
const PAGES = [
  [/^\/$/, 'home'],
  [/^\/events$/, 'events'],
  [/^\/events\/[^/]+$/, 'event'],
  [/^\/blog$/, 'blog'],
  [/^\/blog\/[^/]+$/, 'post'],
  [/^\/about$/, 'about'],
  [/^\/preview$/, 'preview'],
  [/^\/preview\/([0-9a-f-]{36})$/, 'preview-post'],
  [/^\/test$/, 'test'],
];

const listen = (server, port) => new Promise((ok, fail) => {
  server.once('error', fail);
  server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(server.address().port); });
});

const inMs = (ms) => new Date(Date.now() + ms).toISOString();
const clock = () => new Date().toLocaleTimeString('en-GB');

export async function startPoc({ port = 1340, cmsPort = 1338, dataDir = join(HERE, '..', 'data-poc'), reset = false, quiet = false } = {}) {
  const stateFile = join(dataDir, 'poc-site.json');
  const deliveries = []; // webhooks received, newest first
  let state = { previewKey: null, formKey: null, added: [] };
  let secrets = [];
  let cms = null; // set when Media Manager is ready
  let origin = null;

  const saveState = () => writeFile(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });

  async function api(path, { method = 'GET', json, body, token = TOKEN } = {}) {
    const res = await fetch(cms + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: json !== undefined ? JSON.stringify(json) : body,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const errors = data?.error?.details?.errors ?? data?.error?.details;
      throw new HttpError(res.status, data?.error?.message || `Media Manager answered ${res.status}`, errors);
    }
    return data;
  }

  /** Creates an item and remembers it, so that "Remove what I added" can find it. */
  async function add(stream, item, { token, check = false } = {}) {
    const created = await api(`/api/streams/${stream}/items`, { method: 'POST', json: item, token });
    state.added.push({ stream, id: created.id, ...(check ? { check } : {}) });
    await saveState();
    return created;
  }

  // ---- the actions of the test page ------------------------------------------

  const post = (title, excerpt, more = {}) => ({ title, excerpt, body: `${excerpt}\n\nAdded from the test page at ${clock()}.`, tags: ['test'], ...more });
  const ACTIONS = {
    post: (check) => add('demo-blog', { data: post(`Live post ${clock()}`, 'This appeared without a page reload.'), publish: true }, { check }),
    draft: (check) => add('demo-blog', { data: post(`Draft ${clock()}`, 'Only the preview page shows this.') }, { check }),
    schedule: () => add('demo-blog', { data: post(`Scheduled post ${clock()}`, 'This publishes itself, then takes itself down.'), publishAt: inMs(20000), unpublishAt: inMs(80000) }),
    // Used by the automatic checks: due at once, published by the next scheduler run.
    'schedule-soon': () => add('demo-blog', { data: post(`Schedule check ${clock()}`, 'Made by the automatic checks.'), publishAt: inMs(1500) }, { check: true }),
    event: () => add('demo-events', {
      data: { title: `Pop-up meetup ${clock()}`, start: inMs(3600000), end: inMs(7200000), venue: 'Dockside, Copenhagen', location: { lat: 55.6761, lng: 12.5683, label: 'Copenhagen' }, description: 'Added from the test page.', tags: ['test'] },
      publish: true,
    }),
    banner: () => add('demo-announcements', { data: { message: `Announcement sent at ${clock()}`, level: 'success' }, publish: true }),
    'outside-image': () => add('demo-blog', {
      data: post('Post with an image from another website', 'The picture below is not in the Media Library.', { body: `The picture below is not in the Media Library.\n\n![Node.js logo](${OUTSIDE_IMAGE})` }),
      publish: true,
    }),
    // A script tag, a javascript: link and an event handler: all of it must show as harmless text.
    unsafe: (check) => add('demo-blog', {
      data: post('Post with unsafe content', 'None of the code in this post may run.', { body: '<script>window.__unsafe = 1</script>\n\n<img src=x onerror="window.__unsafe = 1">\n\n[Do not run](javascript:window.__unsafe=1)' }),
      publish: true,
    }, { check }),
  };

  async function uploadPhoto(req) {
    const bytes = await readBody(req, MAX_PHOTO);
    if (!bytes.length) throw new HttpError(400, 'Choose a picture first');
    const type = String(req.headers['content-type'] || '');
    if (!type.startsWith('image/')) throw new HttpError(400, 'That file is not a picture');
    let name;
    try { name = decodeURIComponent(req.headers['x-file-name'] || 'photo'); } catch { name = 'photo'; }
    const form = new FormData();
    form.append('files', new Blob([bytes], { type }), name);
    form.append('fileInfo', JSON.stringify({ alternativeText: 'A picture added from the test page' }));
    const [file] = await api('/api/upload', { method: 'POST', body: form });
    return add('demo-blog', { data: post(`Photo post ${clock()}`, 'Its cover is the picture you chose.', { cover: file.id }), publish: true });
  }

  /** Deletes what was added. The automatic checks remove only their own items. */
  async function removeAdded(checksOnly) {
    let removed = 0;
    const targets = state.added.filter((a) => !checksOnly || a.check);
    for (const { stream, id } of targets) {
      try {
        await api(`/api/streams/${stream}/items/${id}`, { method: 'DELETE' });
        removed++;
      } catch (err) {
        if (err.status !== 404) throw err; // already deleted in the admin page
      }
    }
    state.added = state.added.filter((a) => !targets.includes(a));
    await saveState();
    return { removed };
  }

  // ---- webhook receiver --------------------------------------------------------

  async function receiveWebhook(req, res) {
    const raw = await readBody(req, 1024 * 1024);
    const ts = req.headers['x-webhook-timestamp'] || '';
    const given = Buffer.from(String(req.headers['x-webhook-signature'] || ''));
    const fresh = Math.abs(Date.now() / 1000 - Number(ts)) <= 300;
    const verified = fresh && secrets.some((secret) => {
      const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${ts}.`).update(raw).digest('hex')}`);
      return expected.length === given.length && timingSafeEqual(expected, given);
    });
    if (!verified) throw new HttpError(401, 'The signature is not valid');
    const { id, type, stream, item } = JSON.parse(raw.toString('utf8'));
    if (!deliveries.some((d) => d.id === id)) {
      deliveries.unshift({ id, type, stream: stream.name, itemId: item?.id ?? null, title: item?.data?.title ?? null, at: new Date().toISOString() });
      deliveries.length = Math.min(deliveries.length, 50);
    }
    send(res, 200, { received: true });
  }

  // ---- pages -------------------------------------------------------------------

  async function page(res, name, path, status = 200) {
    const [layout, content] = await Promise.all(['_layout', name].map((n) => readFile(join(HERE, 'pages', `${n}.html`), 'utf8')));
    const title = /<!--\s*title:\s*(.*?)\s*-->/.exec(content)?.[1] ?? 'Halyard';
    const values = {
      TITLE: title,
      CONTENT: content,
      CMS: cms,
      SITE: origin,
      TOKEN,
      PREVIEW_KEY: name.startsWith('preview') ? state.previewKey : '',
      ITEM_ID: /^\/preview\/([0-9a-f-]{36})$/.exec(path)?.[1] ?? '',
    };
    const fill = (html) => html.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in values ? values[k] : m));
    const section = `/${path.split('/')[1]}`;
    const html = fill(fill(layout)).replace(`<a href="${section}">`, `<a href="${section}" aria-current="page">`);
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // The policy a site needs to use the components (UI.md, section 5).
      'Content-Security-Policy': [
        "default-src 'self'", `script-src 'self' ${cms}`, `style-src 'self' 'unsafe-inline' ${cms}`,
        `img-src 'self' data: blob: https: ${cms}`, `connect-src 'self' ${cms}`, "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
      ].join('; '),
    });
    res.end(html);
  }

  async function route(req, res) {
    const path = new URL(req.url, 'http://site').pathname;
    if (!cms) throw new HttpError(503, 'Starting. Try again in a moment.');
    // Other websites, and names that only resolve to this computer, can't use the site.
    if (!hosts.includes(req.headers.host)) throw new HttpError(403, `Open ${origin}`);

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/test/hooks') return send(res, 200, { data: deliveries });
      if (path === '/test/config') return send(res, 200, { previewKey: state.previewKey, outsideImage: OUTSIDE_IMAGE, added: state.added.length });
      const asset = /^\/assets\/([a-z-]+\.(?:css|js))$/.exec(path);
      if (asset) {
        const body = await readFile(join(HERE, 'assets', asset[1])).catch(() => { throw new HttpError(404, 'Not found'); });
        res.writeHead(200, { 'Content-Type': TYPES[extname(asset[1])], 'Cache-Control': 'no-store' });
        return res.end(body);
      }
      const match = PAGES.find(([re]) => re.test(path));
      return page(res, match ? match[1] : 'not-found', path, match ? 200 : 404);
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (path === HOOK_PATH) return receiveWebhook(req, res);
    if (!hosts.some((h) => req.headers.origin === `http://${h}`)) throw new HttpError(403, 'Requests from other websites are refused');
    if (path === '/suggest') {
      // The public form: this server holds a key that can only create events, and saves a draft.
      const { title, start, venue, description } = await readJsonObject(req);
      const item = await add('demo-events', { data: { title, start, venue: venue || null, description: description || null, tags: ['suggested'] } }, { token: state.formKey });
      return send(res, 201, { id: item.id });
    }
    if (path === '/test/do') {
      const { action, check } = await readJsonObject(req);
      if (!Object.hasOwn(ACTIONS, action)) throw new HttpError(400, 'Unknown action');
      const item = await ACTIONS[action](check === true);
      return send(res, 201, { id: item.id, slug: item.data.slug ?? null, title: item.data.title ?? null });
    }
    if (path === '/test/photo') {
      const item = await uploadPhoto(req);
      return send(res, 201, { id: item.id, slug: item.data.slug, title: item.data.title });
    }
    if (path === '/test/remove') return send(res, 200, await removeAdded((await readJsonObject(req)).check === true));
    throw new HttpError(404, 'Not found');
  }

  let hosts = [];
  const site = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      if (res.headersSent) return res.destroy();
      if (err.closeConnection) {
        res.setHeader('Connection', 'close');
        res.on('finish', () => req.destroy());
      }
      send(res, status, { error: { status, message: status === 500 ? 'Internal error: see the terminal' : err.message, ...(err.details ? { details: err.details } : {}) } });
    });
  });

  // ---- start -------------------------------------------------------------------

  let app = null;
  const close = () => {
    site.closeAllConnections();
    site.close();
    app?.close();
  };

  try {
    const sitePort = await listen(site, port);
    origin = `http://localhost:${sitePort}`;
    hosts = [`localhost:${sitePort}`, `127.0.0.1:${sitePort}`];
    if (reset) await rm(dataDir, { recursive: true, force: true }); // only now: the port is ours, so no other POC is using the data
    app = await createApp({ dataDir, token: TOKEN, cors: hosts.map((h) => `http://${h}`).join(','), publicUrl: cmsPort ? `http://localhost:${cmsPort}` : null, allowPrivateWebhooks: true });
    const url = `http://localhost:${await listen(app.server, cmsPort)}`;

    try { state = { ...state, ...JSON.parse(await readFile(stateFile, 'utf8')) }; } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const direct = url.replace('localhost', '127.0.0.1');
    const existing = await (await fetch(`${direct}/api/streams?pageSize=500`)).json();
    if (!HOOKED.every((slug) => existing.data.some((s) => s.slug === slug))) {
      if (!quiet) console.log('First start: making the demo content…');
      await new Promise((ok, fail) => {
        const child = spawn(process.execPath, [join(HERE, '..', 'scripts', 'seed-demo.js'), `--url=${direct}`, `--token=${TOKEN}`], { stdio: ['ignore', 'ignore', 'inherit'] });
        child.on('error', fail);
        child.on('exit', (code) => (code ? fail(new Error('Could not make the demo content')) : ok()));
      });
    }

    cms = direct; // for the setup calls below
    // Keys are shown only once, so make new ones if ours are missing or were revoked.
    const ensureKey = async (field, slug, name, scope) => {
      const { data } = await api(`/api/streams/${slug}/keys`);
      if (state[field] && data.some((k) => state[field].startsWith(k.prefix))) return;
      state[field] = (await api(`/api/streams/${slug}/keys`, { method: 'POST', json: { name, scopes: [scope] } })).key;
    };
    await ensureKey('previewKey', 'demo-blog', 'POC preview page', 'read');
    await ensureKey('formKey', 'demo-events', 'POC suggest form', 'create');
    await saveState();
    for (const slug of HOOKED) {
      const stream = await api(`/api/streams/${slug}`);
      const target = `http://127.0.0.1:${sitePort}${HOOK_PATH}`;
      const ours = stream.webhooks.find((w) => w.url.endsWith(HOOK_PATH));
      const others = stream.webhooks.filter((w) => w !== ours);
      const updated = await api(`/api/streams/${slug}`, { method: 'PATCH', json: { webhooks: [...others, { ...(ours ? { id: ours.id } : {}), url: target, enabled: true }] } });
      secrets.push(updated.webhooks.find((w) => w.url === target).secret);
    }
    cms = url;
  } catch (err) {
    close();
    throw err;
  }
  return { url: origin, cms, token: TOKEN, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.NODE_ENV === 'production') {
    console.error('The POC website is for local testing only. It does not start when NODE_ENV is "production".');
    process.exit(1);
  }
  const options = {};
  for (const arg of process.argv.slice(2)) {
    const m = /^--(port|cms-port)=(\d+)$/.exec(arg);
    if (m) options[m[1] === 'port' ? 'port' : 'cmsPort'] = Number(m[2]);
    else if (arg === '--reset') options.reset = true;
    else {
      console.error(`Unknown option "${arg}". Supported: --reset, --port=…, --cms-port=…`);
      process.exit(1);
    }
  }
  try {
    const poc = await startPoc(options);
    console.log(`
POC website     ${poc.url}
Test page       ${poc.url}/test
Admin pages     ${poc.cms}/streams.html   (API token: ${poc.token})

Press Ctrl+C to stop.`);
    const stop = () => { poc.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (err) {
    console.error(err.code === 'EADDRINUSE'
      ? `Port ${err.port} is already in use. Stop the other program (perhaps "npm run start:local"), or use other ports: npm run poc -- --port=4000 --cms-port=4001`
      : err.message);
    process.exit(1);
  }
}

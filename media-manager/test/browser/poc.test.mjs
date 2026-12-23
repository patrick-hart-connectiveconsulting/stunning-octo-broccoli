// Browser tests for the POC website (optional: needs Playwright).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startPoc } from '../../poc-site/server.js';

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('Playwright is not installed. To run the browser tests:\n  npm install --no-save playwright\n  npx playwright install chromium');
  process.exit(1);
}

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
let dir;
let poc;
let browser;
let page;
const errors = [];

const start = () => startPoc({ port: 0, cmsPort: 0, dataDir: dir, quiet: true });

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'poc-'));
  poc = await start();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // The tests do not depend on other servers.
  await ctx.route(/openstreetmap\.org|githubusercontent\.com/, (route) => route.fulfill({ contentType: 'image/png', body: PIXEL }));
  page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (/Content Security Policy|CORS/i.test(m.text())) errors.push(m.text()); });
});

after(async () => {
  await browser?.close();
  poc?.close();
  await rm(dir, { recursive: true, force: true });
});

test('every page shows its content and fits a phone', async () => {
  for (const path of ['/', '/events', '/events/design-systems-meetup', '/blog', '/blog/five-ways-to-style-a-calendar', '/about', '/test']) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(poc.url + path);
    await page.waitForFunction(() => [...document.querySelectorAll('main *')].filter((e) => /^stream-/.test(e.localName)).every((e) => e.items?.length), null, { timeout: 10000 });
    await page.setViewportSize({ width: 375, height: 800 });
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= 375, `${path} is ${width}px wide on a phone`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(poc.url);
  await page.waitForFunction(() => document.querySelector('stream-cards').items?.length);
  const columns = () => page.evaluate(() => getComputedStyle(document.querySelector('stream-cards').shadowRoot.querySelector('.sui-cards')).gridTemplateColumns.split(' ').length);
  assert.equal(await columns(), 3); // columns="3" still gives three on a wide screen
  assert.equal((await fetch(`${poc.url}/nope`)).status, 404);
  assert.deepEqual(errors, []);
});

test('the automatic checks all pass and leave other items alone', async () => {
  await page.goto(`${poc.url}/test`);
  await page.click('[data-do=draft]');
  await page.waitForFunction(() => /Draft saved/.test(document.querySelector('#action-note').textContent));
  await page.click('#run');
  await page.waitForFunction(() => /passed/.test(document.querySelector('#check-summary').textContent), null, { timeout: 60000 });
  const failed = await page.locator('#checks [data-state=fail]').allInnerTexts();
  assert.deepEqual(failed, []);
  await page.goto(`${poc.url}/preview`);
  await page.waitForFunction(() => document.querySelector('#drafts').items?.length === 1); // the draft made by hand
  await page.goto(`${poc.url}/preview/${await page.evaluate(() => document.querySelector('#drafts').items[0].id)}`);
  await page.waitForFunction(() => /Draft/.test(document.querySelector('stream-item').shadowRoot?.querySelector('h1')?.textContent));
  assert.deepEqual(errors, []);
});

test('a suggestion becomes a draft event', async () => {
  await page.goto(`${poc.url}/events`);
  await page.fill('[name=title]', 'Rust for beginners');
  await page.fill('[name=start]', '2030-05-01T18:00');
  await page.click('#suggest-form button');
  await page.waitForFunction(() => /Thank you/.test(document.querySelector('.form-note').textContent));
  const drafts = await fetch(`${poc.cms}/api/streams/demo-events/items?status=draft`, { headers: { Authorization: `Bearer ${poc.token}` } }).then((r) => r.json());
  assert.deepEqual(drafts.data.map((d) => d.data.title), ['Rust for beginners']);
});

test('a photo is uploaded and shown, and everything can be removed', async () => {
  await page.goto(`${poc.url}/test`);
  await page.setInputFiles('#photo', { name: 'café.png', mimeType: 'image/png', buffer: PIXEL });
  await page.click('#action-note a');
  await page.waitForFunction(() => document.querySelector('stream-item').shadowRoot?.querySelector('img')?.naturalWidth === 1);
  await page.goto(`${poc.url}/test`);
  await page.click('#remove');
  await page.waitForFunction(() => /Removed 3 items/.test(document.querySelector('#action-note').textContent));
});

test('refuses other websites and forged webhooks, and starts again with the same data', async () => {
  const post = (path, headers, body = '{}') => fetch(poc.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body }).then((r) => r.status);
  assert.equal(await post('/test/do', { Origin: 'https://evil.example' }, '{"action":"post"}'), 403);
  assert.equal(await post('/test/remove', {}), 403);
  assert.equal(await post('/hooks/media-manager', { 'X-Webhook-Timestamp': String(Math.floor(Date.now() / 1000)), 'X-Webhook-Signature': 'sha256=00' }), 401);

  const blog = async () => (await fetch(`${poc.cms}/api/streams/demo-blog`, { headers: { Authorization: `Bearer ${poc.token}` } })).json();
  const first = await blog();
  poc.close();
  poc = await start();
  const second = await blog();
  assert.equal(second.itemCount, first.itemCount);
  assert.equal(second.webhooks.length, 1);
  assert.equal(second.apiKeys.length, 1);
});

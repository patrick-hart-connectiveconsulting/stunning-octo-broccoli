// The test page: automatic checks, action buttons, received webhooks and a manual checklist.
const $ = (s) => document.querySelector(s);
const { cms, site } = $('#test').dataset;
const BLOG = `${cms}/api/streams/demo-blog`;
const EVENTS = `${cms}/api/streams/demo-events`;
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, json) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json ?? {}) });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message || `HTTP ${res.status}`);
  return body;
}
const getJson = async (url, headers) => {
  const res = await fetch(url, { headers, cache: 'no-store' });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
};
const expect = (ok, why) => { if (!ok) throw new Error(why); };
const expectStatus = (res, status) => expect(res.status === status, `Expected HTTP ${status}, got ${res.status}`);
async function until(test, ms, why) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(why);
    await sleep(400);
  }
}
const loadImage = (src, why) => new Promise((ok, fail) => {
  const img = new Image();
  const timer = setTimeout(() => fail(new Error(`${why} (no answer after 15 seconds)`)), 15000);
  img.onload = () => { clearTimeout(timer); ok(img); };
  img.onerror = () => { clearTimeout(timer); fail(new Error(why)); };
  img.src = src;
});

// ---- automatic checks ------------------------------------------------------------

const ELEMENTS = ['list', 'cards', 'carousel', 'calendar', 'timeline', 'table', 'map', 'gallery', 'item', 'next', 'filter', 'banner'];
const WRITE = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { title: 'Must be refused', body: 'x' } }) };
let shared = {};

const CHECKS = [
  ['Media Manager answers this website (CORS)', async () => {
    shared.config = await getJson('/test/config');
    expect((await getJson(`${cms}/api/config`)).corsOrigins.includes(location.origin), `${location.origin} is not in the list of allowed websites`);
  }],
  ['The component library loads', async () => {
    const missing = ELEMENTS.filter((n) => !customElements.get(`stream-${n}`));
    expect(!missing.length, `Missing: ${missing.join(', ')}`);
  }],
  ['Visitors cannot write', async () => expectStatus(await fetch(`${BLOG}/items`, WRITE), 401)],
  ['Visitors cannot read drafts', async () => {
    expectStatus(await fetch(`${BLOG}/items?status=draft`), 401);
    shared.draft = await post('/test/do', { action: 'draft', check: true });
    expectStatus(await fetch(`${BLOG}/items/${shared.draft.id}`), 404);
  }],
  ['The preview key reads drafts, but cannot write', async () => {
    const auth = { Authorization: `Bearer ${shared.config.previewKey}` };
    const draft = await getJson(`${BLOG}/items/${shared.draft.id}`, auth);
    expect(draft.publishedAt === null, 'The draft is published');
    expectStatus(await fetch(`${BLOG}/items`, { ...WRITE, headers: { ...WRITE.headers, ...auth } }), 403);
    expectStatus(await fetch(`${EVENTS}/items?status=draft`, { headers: auth }), 401);
  }],
  ['A new post arrives on the live feed', async () => {
    const source = new EventSource(`${BLOG}/subscribe`);
    try {
      await new Promise((ok, fail) => {
        source.onopen = ok;
        source.onerror = () => fail(new Error('Could not open the live feed'));
      });
      const seen = [];
      source.addEventListener('created', (e) => seen.push(JSON.parse(e.data).id));
      shared.post = await post('/test/do', { action: 'post', check: true });
      await until(() => seen.includes(shared.post.id), 5000, 'The post did not arrive within 5 seconds');
      expect(!seen.includes(shared.draft.id), 'The live feed shows a draft to visitors');
    } finally {
      source.close();
    }
  }],
  ['The post gets its own web address (slug)', async () => {
    const { data } = await getJson(`${BLOG}/items?filter[slug]=${encodeURIComponent(shared.post.slug)}`);
    expect(data.length === 1 && data[0].id === shared.post.id, `Found ${data.length} posts for ${shared.post.slug}`);
  }],
  ['A signed webhook reaches this website', async () => {
    await until(async () => (await getJson('/test/hooks')).data.some((d) => d.itemId === shared.post.id), 8000, 'No webhook with a valid signature within 8 seconds');
  }],
  ['A post with unsafe content stays harmless', async () => {
    delete window.__unsafe;
    const bad = await post('/test/do', { action: 'unsafe', check: true });
    const item = document.createElement('stream-item');
    item.setAttribute('src', BLOG);
    item.setAttribute('item-id', bad.id);
    item.hidden = true;
    const loaded = new Promise((ok, fail) => {
      item.addEventListener('stream-load', ok);
      item.addEventListener('stream-error', (e) => fail(e.detail.error));
    });
    document.body.append(item);
    try {
      await loaded;
      await sleep(300);
      expect(window.__unsafe === undefined, 'Code from the post was run');
      expect(!item.shadowRoot.querySelector('script, [onerror], a[href^="javascript:"]'), 'The page contains active code from the post');
    } finally {
      item.remove();
    }
  }],
  ['Calendar, RSS, JSON, map and spreadsheet feeds work', async () => {
    const text = async (url) => {
      const res = await fetch(url);
      expect(res.ok, `${url} answered ${res.status}`);
      return res.text();
    };
    const ics = await text(`${EVENTS}/feed.ics`);
    expect(ics.startsWith('BEGIN:VCALENDAR') && ics.includes('BEGIN:VEVENT'), 'feed.ics is not a calendar');
    const rss = new DOMParser().parseFromString(await text(`${BLOG}/feed.rss?link=${encodeURIComponent(site)}/blog/{slug}`), 'application/xml');
    expect(!rss.querySelector('parsererror') && rss.querySelector('item'), 'feed.rss is not valid');
    expect(rss.querySelector('item > link').textContent.startsWith(`${site}/blog/`), 'The RSS links do not point to this website');
    expect(JSON.parse(await text(`${BLOG}/feed.json`)).items.length > 0, 'feed.json is empty');
    expect(JSON.parse(await text(`${EVENTS}/feed.geojson`)).features.length > 0, 'feed.geojson is empty');
    expect((await text(`${EVENTS}/items.csv`)).trim().split('\n').length > 1, 'items.csv is empty');
  }],
  ['Pictures load from the Media Library', async () => {
    const { data } = await getJson(`${BLOG}/items?populate=cover&pageSize=50`);
    const cover = data.map((p) => p.data.cover).find(Boolean);
    expect(cover, 'No post has a cover picture');
    await loadImage(new URL(cover.url, cms).href, 'The picture did not load');
  }],
  ['Street map backgrounds load (needs internet)', () => loadImage('https://tile.openstreetmap.org/4/8/5.png', 'The OpenStreetMap server did not send the picture')],
  ['Pictures from other websites load (needs internet)', () => loadImage(shared.config.outsideImage, 'The picture did not load')],
  ['A scheduled post publishes itself', async () => {
    const item = await post('/test/do', { action: 'schedule-soon', check: true });
    expectStatus(await fetch(`${BLOG}/items/${item.id}`), 404);
    await until(async () => (await fetch(`${BLOG}/items/${item.id}`, { cache: 'no-store' })).ok, 25000, 'Still hidden after 25 seconds');
  }],
  ['Deleted posts disappear', async () => {
    await post('/test/remove', { check: true });
    expectStatus(await fetch(`${BLOG}/items/${shared.post.id}`, { cache: 'no-store' }), 404);
  }],
];

const LABELS = { idle: 'Not run', run: 'Running', pass: 'Passed', fail: 'Failed' };
let results = CHECKS.map(() => ({ state: 'idle' }));
const rows = CHECKS.map(([name]) => {
  const row = el('li', {}, el('span', { className: 'state' }), el('span', { textContent: name }));
  $('#checks').append(row);
  return row;
});
function show(i, state, why = '') {
  results[i] = { state, why };
  rows[i].dataset.state = state;
  rows[i].querySelector('.state').textContent = LABELS[state];
  rows[i].querySelector('.why')?.remove();
  if (why) rows[i].append(el('span', { className: 'why', textContent: why }));
}
rows.forEach((_, i) => show(i, 'idle'));

async function runChecks() {
  const button = $('#run');
  button.disabled = true;
  shared = {};
  rows.forEach((_, i) => show(i, 'idle'));
  for (let i = 0; i < CHECKS.length; i++) {
    show(i, 'run');
    $('#check-summary').textContent = `Check ${i + 1} of ${CHECKS.length}…`;
    try {
      await CHECKS[i][1]();
      show(i, 'pass');
    } catch (err) {
      show(i, 'fail', err.message);
    }
  }
  const failed = results.filter((r) => r.state === 'fail').length;
  $('#check-summary').textContent = failed ? `${CHECKS.length - failed} of ${CHECKS.length} passed, ${failed} failed.` : `All ${CHECKS.length} checks passed.`;
  button.disabled = false;
}
$('#run').addEventListener('click', runChecks);

// ---- actions -----------------------------------------------------------------------

const note = (text, bad = false, link = null) => {
  const p = $('#action-note');
  p.className = bad ? 'form-note bad' : 'form-note';
  p.replaceChildren(text, ...(link ? [' ', el('a', { href: link[0], textContent: link[1] })] : []));
};
const DONE = {
  post: (r) => ['Published.', [`/blog/${r.slug}`, 'Open the post']],
  draft: () => ['Draft saved.', ['/preview', 'Open the draft preview']],
  schedule: () => ['Scheduled. Watch the live list: it appears in 20 to 35 seconds.', ['/preview', 'See it waiting']],
  event: (r) => ['Event added.', [`/events/${r.slug}`, 'Open the event']],
  banner: () => ['Announcement sent. Look at the top of the page.', null],
  'outside-image': (r) => ['Published.', [`/blog/${r.slug}`, 'Open the post']],
  unsafe: (r) => ['Published.', [`/blog/${r.slug}`, 'Open the post']],
};
async function act(control, work) {
  control.disabled = true;
  try {
    await work();
  } catch (err) {
    note(`That did not work: ${err.message}`, true);
  } finally {
    control.disabled = false;
  }
}
for (const button of document.querySelectorAll('[data-do]')) {
  button.addEventListener('click', () => act(button, async () => {
    const [text, link] = DONE[button.dataset.do](await post('/test/do', { action: button.dataset.do }));
    note(text, false, link);
  }));
}
$('#photo').addEventListener('change', (e) => act(e.target, async () => {
  const file = e.target.files[0];
  if (!file) return;
  const res = await fetch('/test/photo', { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file });
  const body = await res.json();
  e.target.value = '';
  if (!res.ok) throw new Error(body.error?.message || `HTTP ${res.status}`);
  note('Photo posted.', false, [`/blog/${body.slug}`, 'Open the post']);
}));
$('#remove').addEventListener('click', (e) => act(e.currentTarget, async () => {
  const { removed } = await post('/test/remove');
  note(removed ? `Removed ${removed} ${removed === 1 ? 'item' : 'items'}. Uploaded photos stay in the Media Library.` : 'There was nothing to remove.');
}));

// ---- received webhooks -----------------------------------------------------------------

async function showHooks() {
  try {
    const { data } = await getJson('/test/hooks');
    $('#hooks').replaceChildren(...(data.length
      ? data.map((d) => el('li', {}, el('time', { dateTime: d.at, textContent: new Date(d.at).toLocaleTimeString() }), `${d.type} in ${d.stream}: ${d.title ?? 'no title'}`))
      : [el('li', { textContent: 'None yet. Publish a post to get one.' })]));
  } catch { /* the server was stopped: try again */ }
  setTimeout(showHooks, 2000);
}
showHooks();

// ---- manual checklist --------------------------------------------------------------------

const MANUAL = [
  ['map', 'The map shows streets, not a grey background, and the pins open.', '/events', 'Events'],
  ['calendar', 'The calendar changes month, switches to Agenda, and opens an event.', '/events', 'Events'],
  ['live', 'With the home page open in a second window, "Publish a post" makes the post appear there without a reload.', '/', 'Home page'],
  ['suggest', 'A suggested event shows as a draft in the admin pages, and on the calendar after you publish it.', '/events#suggest', 'Suggest an event'],
  ['edit', 'Changing a post in the admin pages changes it on this site.', `${cms}/streams.html?stream=demo-blog`, 'Demo blog in the admin'],
  ['preview', 'Drafts show on the draft preview, and not on the blog.', '/preview', 'Draft preview'],
  ['embed', 'After "Post an image from another website": the picture shows in the Embed preview when you choose Single item.', `${cms}/streams.html?stream=demo-blog&tab=embed`, 'Embed tab'],
  ['library', 'Uploading, renaming and deleting a file works in the Media Library.', `${cms}/`, 'Media Library'],
  ['phone', 'The pages stay readable in a narrow window.', '/', 'Home page'],
  ['ics', 'The calendar feed file opens in your calendar app.', `${EVENTS}/feed.ics`, 'Calendar feed'],
];
const STORE = 'halyard-test-marks';
let marks = {};
try { marks = JSON.parse(localStorage.getItem(STORE)) || {}; } catch { /* storage unavailable */ }
const saveMarks = () => { try { localStorage.setItem(STORE, JSON.stringify(marks)); } catch { /* storage unavailable */ } };

function showManual() {
  $('#manual').replaceChildren(...MANUAL.map(([id, text, href, label]) => {
    const mark = (value, title) => el('label', {}, el('input', {
      type: 'radio', name: `mark-${id}`, checked: marks[id]?.value === value,
      onchange: () => { marks[id] = { ...marks[id], value }; saveMarks(); },
    }), ` ${title}`);
    const comment = el('input', { type: 'text', placeholder: 'What did you see?', value: marks[id]?.note || '', oninput: (e) => { marks[id] = { ...marks[id], note: e.target.value }; saveMarks(); } });
    comment.setAttribute('aria-label', `Note: ${text}`);
    return el('li', {}, `${text} `, el('a', { href, target: '_blank', rel: 'noopener', textContent: label }), el('div', { className: 'marks' }, mark('works', 'Works'), mark('broken', 'Broken'), comment));
  }));
}
showManual();

$('#clear').addEventListener('click', () => { marks = {}; saveMarks(); showManual(); });
$('#copy').addEventListener('click', async () => {
  const lines = [
    `Media Manager POC results, ${new Date().toLocaleString('en-GB')}`,
    navigator.userAgent,
    '',
    'Automatic checks',
    ...CHECKS.map(([name], i) => `- ${LABELS[results[i].state]}: ${name}${results[i].why ? ` (${results[i].why})` : ''}`),
    '',
    'Checked by hand',
    ...MANUAL.map(([id, text]) => `- ${{ works: 'Works', broken: 'BROKEN' }[marks[id]?.value] ?? 'Not checked'}: ${text}${marks[id]?.note ? ` Note: ${marks[id].note}` : ''}`),
  ].join('\n');
  try {
    await navigator.clipboard.writeText(lines);
    $('#copy-note').textContent = 'Copied. Paste it into your message.';
    $('#copy-text').hidden = true;
  } catch {
    $('#copy-note').textContent = 'The browser did not allow copying. Copy this text:';
    $('#copy-text').hidden = false;
    $('#copy-text').value = lines;
    $('#copy-text').select();
  }
});

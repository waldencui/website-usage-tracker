// Run the actual userscript in separate browser-like contexts, with one shared
// GM store, a controlled wall clock and independently delivered focus events.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const source = fs.readFileSync(__dirname + '/website-usage-tracker.user.js', 'utf8');
const start = new Date(2026, 11, 30, 12).getTime();
const date = '2026-12-30';
const config = 'websiteUsageTracker.config.v1';
const legacy = 'websiteUsageTracker.v1';
const tick = () => new Promise(resolve => setImmediate(resolve));

function browser(initial = start) {
  let time = initial;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [time])); }
    static now() { return time; }
  }
  const store = new Map([[config, { rules: ['news.test = HN', 'x.test = X'] }]]);
  const GM = {
    getValue: async (key, fallback) => structuredClone(store.get(key) ?? fallback),
    listValues: async () => [...store.keys()],
    setValue: async (key, value) => store.set(key, structuredClone(value)),
    deleteValue: async key => store.delete(key),
  };
  function tab(host = 'news.test', { storage = new Map(), focus = true, frame = false, url } = {}) {
    const handlers = {};
    const listen = (name, fn) => { handlers[name] = fn; };
    const target = { dataset: { day: date } };
    const frames = [];
    const doc = {
      title: 'secret title', visibilityState: 'visible', hasFocus: () => focus,
      querySelectorAll: selector => selector === 'iframe' ? frames : [],
      addEventListener: listen, readyState: 'complete', getElementById: () => target,
    };
    const win = {
      addEventListener: listen, removeEventListener: name => delete handlers[name],
      self: {}, innerWidth: 1280, innerHeight: 720,
    };
    if (!frame) win.top = win.self;
    const session = {
      getItem: key => storage.get(key) || null,
      removeItem: key => storage.delete(key),
      setItem: (key, value) => storage.set(key, value),
    };
    const code = source.replace(/\}\)\(\);\s*$/, 'window.inspect = { readDb, resetUsage, renderDay }; })();');
    new Function('Date', 'GM', 'window', 'document', 'location', 'setInterval', 'sessionStorage', code)(
      Clock, { ...GM, registerMenuCommand: listen }, win, doc, new URL(url || 'https://' + host + '/secret?private=yes'),
      fn => listen('heartbeat', fn), session,
    );
    return {
      ...win.inspect, storage, target, handlers, win, frames,
      async fire(event, details = {}) {
        if (event === 'focus' || event === 'blur') focus = event === 'focus';
        if (event === 'hidden' || event === 'visible') {
          doc.visibilityState = event;
          event = 'visibilitychange';
        }
        await handlers[event]({ isTrusted: true, persisted: true, ...details });
        await tick();
      },
      async day(key = date) { return (await win.inspect.readDb()).days[key]; },
    };
  }
  return { tab, store, advance: seconds => { time += seconds * 1000; } };
}

test('Configure tracked sites keeps rules separate in a single-line prompt', async () => {
  const b = browser();
  const { win, handlers } = b.tab('untracked.test');
  b.store.set(config, { rules: ['news.test = HN', '*.example.test'] });
  const defaults = [];
  win.prompt = (_, value) => {
    defaults.push(value);
    return value.replace(/[\r\n]/g, '');
  };
  win.alert = () => {};
  await handlers['Configure tracked sites']();
  await handlers['Configure tracked sites']();
  const expected = 'news.test = HN, *.example.test';
  assert.deepEqual(defaults, [expected, expected]);
  assert.deepEqual(b.store.get(config).rules, [
    { pattern: 'news.test', label: 'HN' },
    { pattern: '*.example.test', label: '' },
  ]);
});

test('concurrent tabs retain sessions and merge overlaps once at both levels', async () => {
  const b = browser();
  const a = b.tab(), background = b.tab('news.test', { focus: false });
  await tick();
  b.advance(30);
  const second = b.tab();
  await tick();
  b.advance(30);
  await a.fire('hidden');
  const x = b.tab('x.test');
  await tick();
  b.advance(30);
  await Promise.all([second.fire('blur'), background.fire('heartbeat')]);
  b.advance(30);
  await x.fire('heartbeat');
  const day = await a.day();
  assert.equal(day.sites.HN.opens, 3);
  assert.deepEqual(day.sites.HN.visits.map(v => v.durationMs).sort(), [0, 60000, 60000]);
  assert.equal(day.sites.HN.totalMs, 90000);
  assert.equal(day.sites.X.totalMs, 60000);
  assert.equal(day.totalMs, 120000);
  const el = {};
  a.renderDay(el, {days: {[date]: day}}, date);
  assert.match(el.innerHTML, /<strong>2m 0s<\/strong><span>Total active time/);
  const report = b.tab('', { url: 'http://127.0.0.1:1234/website-usage/' + 'a'.repeat(43) });
  await tick();
  const result = JSON.parse(report.target.textContent);
  assert.equal(result.activeMs, 120000);
  assert.deepEqual(result.sites, [{site: 'HN', sessions: 3, activeMs: 90000},
    {site: 'X', sessions: 1, activeMs: 60000}]);
  assert.doesNotMatch(report.target.textContent, /secret|intervals|openedAt|news.test|x.test/);
  assert.doesNotMatch(JSON.stringify([...b.store]), /secret|private/);
});

test('idle is capped across heartbeats and activity does not retroactively fill gaps', async () => {
  const b = browser(), a = b.tab();
  await tick();
  for (let n = 0; n < 40; n++) { b.advance(15); await a.fire('heartbeat'); }
  assert.equal((await a.day()).totalMs, 300000);
  b.advance(120);
  await a.fire('keydown');
  b.advance(10);
  await a.fire('hidden');
  assert.equal((await a.day()).totalMs, 310000);
});

function player(overrides = {}) {
  return {
    localName: 'video', paused: false, ended: false, seeking: false, playbackRate: 1, readyState: 4,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360 }),
    ...overrides,
  };
}

test('an hour of visible video counts across a tab switch, excluding the time away', async () => {
  const b = browser(), a = b.tab(), target = player();
  await tick();
  async function play(seconds) {
    for (let n = 0; n < seconds; n++) {
      a.handlers.timeupdate({ isTrusted: true, target });
      b.advance(1);
      if (n % 15 === 14) await a.fire('heartbeat');
    }
  }
  await play(1800);
  await a.fire('blur');
  await play(300);
  await a.fire('hidden');
  await play(300);
  await a.fire('visible');
  await a.fire('focus');
  await play(1800);
  const site = (await a.day()).sites.HN;
  assert.equal(site.opens, 1);
  assert.equal(site.totalMs, 3600000);
  assert.deepEqual(site.visits[0].intervals, [[start, start + 1800000], [start + 2400000, start + 4200000]]);
});

test('late playback leaves idle gaps intact and stops promptly without progress', async () => {
  const b = browser(), a = b.tab(), target = player();
  await tick();
  b.advance(600);
  await a.fire('playing', { target });
  for (let n = 0; n < 10; n++) {
    b.advance(1);
    await a.fire('timeupdate', { target });
  }
  for (const props of [{ paused: true }, { ended: true }, { seeking: true }, { readyState: 2 },
    { playbackRate: 0 }, { localName: 'audio' }, { checkVisibility: () => false },
    { getBoundingClientRect: () => ({ ...target.getBoundingClientRect(), top: 800, bottom: 1160 }) }]) {
    b.advance(10);
    await a.fire('timeupdate', { target: player(props) });
  }
  await a.fire('timeupdate', { target, isTrusted: false });
  b.advance(600);
  await a.fire('heartbeat');
  assert.deepEqual((await a.day()).sites.HN.visits[0].intervals, [
    [start, start + 300000], [start + 600000, start + 612000],
  ]);
  await a.fire('keydown');
  await a.fire('playing', { target });
  b.advance(400);
  await a.fire('heartbeat');
  assert.equal((await a.day()).totalMs, 612000);
});

test('only a visible child frame can relay playback to its tracked parent', async () => {
  const b = browser(), a = b.tab(), child = b.tab('player.test', { frame: true });
  await tick();
  const frame = player({ localName: 'iframe', contentWindow: child.win });
  a.frames.push(frame);
  child.win.postMessage = data => child.handlers.message({ source: a.win, data });
  let message;
  child.win.parent = a.win;
  a.win.postMessage = data => {
    message = data;
    a.handlers.message({ source: child.win, data });
  };
  assert.equal(child.handlers.timeupdate, undefined);
  await a.fire('load', { target: frame });
  b.advance(400);
  await child.fire('timeupdate', { target: player() });
  b.advance(10);
  frame.checkVisibility = () => false;
  await child.fire('timeupdate', { target: player() });
  b.advance(10);
  frame.checkVisibility = () => true;
  await a.fire('message', { source: {}, data: message });
  b.advance(10);
  await a.fire('heartbeat');
  assert.equal((await a.day()).totalMs, 302000);
  assert.equal(child.handlers.heartbeat, undefined);
});

test('focus, visibility, back/forward cache, and partial heartbeat intervals', async () => {
  const b = browser(), a = b.tab();
  await tick();
  for (const [s, event] of [[10, 'hidden'], [30, 'visible'], [7, 'blur'], [50, 'heartbeat'],
    [10, 'focus'], [8, 'pagehide'], [80, 'pageshow'], [9, 'heartbeat']]) {
    b.advance(s); await a.fire(event);
  }
  assert.equal((await a.day()).totalMs, 34000);
});

test('split at local midnight without a page load', async () => {
  const b = browser(new Date(2026, 11, 30, 23, 59, 55).getTime()), a = b.tab();
  await tick();
  b.advance(15);
  await a.fire('heartbeat');
  assert.equal((await a.day()).totalMs, 5000);
  assert.equal((await a.day('2026-12-31')).totalMs, 10000);
});

test('reload resumes a session, duplicated live tab gets a separate session', async () => {
  const b = browser(), a = b.tab();
  await tick();
  b.advance(10); await a.fire('pagehide');
  b.advance(1);
  const reloaded = b.tab('news.test', {storage: a.storage});
  await tick();
  const duplicate = b.tab('news.test', {storage: new Map(a.storage)});
  await tick();
  b.advance(4); await reloaded.fire('heartbeat'); await duplicate.fire('heartbeat');
  const day = await a.day();
  assert.equal(day.sites.HN.opens, 2);
  assert.equal(day.totalMs, 14000);
  assert.deepEqual(day.sites.HN.visits.map(v => v.durationMs).sort(), [14000, 4000]);
});

test('legacy totals remain intact, reset cannot restore old intervals on next heartbeat', async () => {
  const b = browser();
  const old = {days: {[date]: {sites: {HN: {label: 'HN', opens: 1, totalMs: 9000, visits: [{id: 'old', durationMs: 9000}]}}}}};
  b.store.set(legacy, old);
  const a = b.tab();
  await tick();
  b.advance(5); await a.fire('heartbeat');
  const day = await a.day();
  assert.equal(day.hasLegacy, true);
  assert.equal(day.totalMs, 14000);
  assert.equal(day.sites.HN.opens, 2);
  assert.equal(b.store.get(legacy), old);
  await a.resetUsage(date);
  b.advance(2); await a.fire('heartbeat');
  assert.equal((await a.day()).totalMs, 2000);
  assert.ok(b.store.has(config));
});

test('third-party fragments cannot open reports and embedded frames do not track', async () => {
  const b = browser(), a = b.tab('news.test', {frame: true});
  const other = b.tab('', {url: 'https://elsewhere.test/#website-usage-tracker'});
  await tick();
  assert.equal(a.handlers.heartbeat, undefined);
  assert.equal(other.target.textContent, undefined);
  assert.equal(await other.day(), undefined);
});

test('randomized overlapping sessions agree with counting distinct active seconds', async () => {
  let seed = 713;
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const b = browser();
  const reader = b.tab('untracked.test');
  const seconds = { HN: new Set(), X: new Set(), all: new Set() };
  for (let i = 0; i < 75; i++) {
    const site = i % 2 ? 'HN' : 'X';
    const intervals = [];
    for (let j = 0; j < 5; j++) {
      const from = random(3600);
      const to = from + random(22);
      intervals.push([start + from * 1000, start + to * 1000]);
      for (let t = from; t < to; t++) {
        seconds[site].add(t);
        seconds.all.add(t);
      }
    }
    b.store.set('websiteUsageTracker.visit.v2.' + date + '.' + i, {
      id: String(i), date, site, intervals, lastSeenAt: new Date(start + 3700000).toISOString(),
    });
  }
  const day = await reader.day();
  for (const site of ['HN', 'X']) assert.equal(day.sites[site].totalMs, seconds[site].size * 1000);
  assert.equal(day.totalMs, seconds.all.size * 1000);
});

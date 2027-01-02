// ==UserScript==
// @name         Website Usage Tracker
// @namespace    local.website-usage-tracker
// @version      2.1.0
// @description  Track daily sessions, opening times, per-session duration, and total time for configured websites.
// @author       local
// @match        *://*/*
// @run-at       document-start
// @grant        GM.listValues
// @grant        GM_listValues
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM.registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  const SETTINGS = {
    storageKey: 'websiteUsageTracker.v1',
    configKey: 'websiteUsageTracker.config.v1',
    tabSessionKey: 'websiteUsageTracker.handoff.v2',
    heartbeatMs: 15_000,
    idleAfterMs: 5 * 60_000,
    playbackGraceMs: 2_000,
    resumeWithinMs: 2 * 60_000,
    visitPrefix: 'websiteUsageTracker.visit.v2.',
    resetKey: 'websiteUsageTracker.resets.v2',
  };

  const now = () => Date.now();
  const createVisitId = () => `${now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const page = {
    host: location.hostname.toLowerCase(),
  };

  const DEFAULT_TRACKING_CONFIG = {
    version: 1,
    rules: [],
  };

  // Frames only relay video activity when their parent requests it. They
  // never read the tracking configuration, create visits or write storage.
  const watchMessage = 'websiteUsageTracker.watchVideo.v1';
  const playbackMessage = 'websiteUsageTracker.videoPlaying.v1';
  if (window.top !== window.self) {
    window.addEventListener('message', function enable(event) {
      if (event.source !== window.parent || event.data !== watchMessage) return;
      window.removeEventListener('message', enable);
      watchVideos(() => window.parent.postMessage(playbackMessage, '*'));
    });
    return;
  }

  let currentVisit = null;
  let started = false;
  let suspended = false;
  let activeSince = null;
  let activeUntil = 0;
  let pending = Promise.resolve();
  const writerId = createVisitId();
  let dirty = false;

  registerMenuCommands();
  if (isReportPage()) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', publishSummary, { once: true });
    } else {
      publishSummary();
    }
  } else {
    initializeTracking();
  }

  async function initializeTracking() {
    const config = await readTrackingConfig();
    const matchedRule = getMatchedTrackingRule(config);
    if (matchedRule) startTracking(getSiteLabel(matchedRule));
  }

  function foreground() {
    return !suspended && document.visibilityState === 'visible' && document.hasFocus();
  }

  function startTracking(siteLabel) {
    if (started) return;
    started = true;
    const time = now();
    const previous = takeHandoff(siteLabel, time);
    beginVisit(siteLabel, time, previous?.id);
    if (foreground()) markActiveFor(SETTINGS.idleAfterMs);
    persist();

    window.addEventListener('focus', syncFocus);
    window.addEventListener('blur', pause);
    for (const type of ['mousemove', 'keydown', 'wheel', 'pointerdown', 'touchmove']) {
      window.addEventListener(type, event => {
        if (event.isTrusted && foreground()) markActiveFor(SETTINGS.idleAfterMs);
      }, { capture: true, passive: true });
    }
    watchVideos(() => {
      if (foreground()) markActiveFor(SETTINGS.playbackGraceMs);
    });
    document.addEventListener('visibilitychange', syncFocus);
    window.addEventListener('pagehide', hidePage);
    window.addEventListener('pageshow', () => {
      if (!suspended) return;
      suspended = false;
      currentVisit.closedAt = null;
      dirty = true;
      syncFocus();
    });
    setInterval(flushVisit, SETTINGS.heartbeatMs);
  }

  function onScreen(element) {
    if (element.checkVisibility && !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
      rect.left < window.innerWidth && rect.top < window.innerHeight;
  }

  function watchVideos(onPlayback) {
    // Media events don't bubble. Capture also covers players added later.
    // Require fresh playback signals so a stalled or removed player can't
    // keep the clock running. No media URLs or user data cross frames.
    let lastSignal = -Infinity;
    function signal(element) {
      const time = now();
      if (document.visibilityState !== 'visible' || time - lastSignal < SETTINGS.playbackGraceMs / 2 ||
          !onScreen(element)) return;
      lastSignal = time;
      onPlayback();
    }
    function playback(event) {
      const video = event.target;
      if (event.isTrusted && video.localName === 'video' && !video.paused && !video.ended &&
          !video.seeking && video.playbackRate !== 0 && video.readyState >= 3) {
        signal(video);
      }
    }
    document.addEventListener('playing', playback, true);
    document.addEventListener('timeupdate', playback, true);

    // Walk frame boundaries one at a time, checking visibility at each one.
    window.addEventListener('message', event => {
      if (event.data !== playbackMessage || !event.source) return;
      for (const frame of document.querySelectorAll('iframe')) {
        if (frame.contentWindow === event.source) return signal(frame);
      }
    });
    function enableFrame(frame) {
      frame.contentWindow?.postMessage(watchMessage, '*');
    }
    document.addEventListener('load', event => {
      if (event.target.localName === 'iframe') enableFrame(event.target);
    }, true);
    for (const frame of document.querySelectorAll('iframe')) enableFrame(frame);
  }

  function beginVisit(site, time, id = createVisitId()) {
    const openedAt = new Date(time);
    currentVisit = {
      id, site, host: page.host, date: localDateKey(openedAt),
      openedAt: openedAt.toISOString(), closedAt: null, intervals: [],
    };
    dirty = true;
  }

  // Only pass a logical session ID on navigation. A cloned live tab has no
  // handoff. Each document writes its own record even if it resumes an ID.
  function takeHandoff(site, time) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(SETTINGS.tabSessionKey));
      sessionStorage.removeItem(SETTINGS.tabSessionKey);
      if (saved?.site === site && saved.date === localDateKey(new Date(time)) &&
          typeof saved.id === 'string' && time >= saved.time && time - saved.time <= SETTINGS.resumeWithinMs) {
        return saved;
      }
    } catch (_) { /* Storage may be disabled. */ }
    return null;
  }

  function hidePage() {
    const time = now();
    accrue(time);
    activeSince = null;
    suspended = true;
    currentVisit.closedAt = new Date(time).toISOString();
    dirty = true;
    const { id, site, date } = currentVisit;
    try {
      sessionStorage.setItem(SETTINGS.tabSessionKey, JSON.stringify({ id, site, date, time }));
    } catch (_) { /* A reload will start a separate session. */ }
    return persist();
  }

  function pause() {
    if (suspended) return pending;
    accrue(now());
    activeSince = null;
    return persist();
  }

  function syncFocus() {
    if (!foreground()) return pause();
    if (activeSince === null) markActiveFor(SETTINGS.idleAfterMs);
    return persist();
  }

  function markActiveFor(duration) {
    const time = now();
    if (activeSince === null || time > activeUntil) {
      // Close the old interval before extending the deadline. Playback
      // starting after an idle spell must not fill in the gap.
      accrue(time);
      activeSince = time;
      activeUntil = time + duration;
    } else {
      activeUntil = Math.max(activeUntil, time + duration);
    }
  }

  function accrue(time) {
    if (activeSince === null) return;
    let start = activeSince;
    const stop = Math.min(time, activeUntil);
    activeSince = time;
    while (start < stop) {
      const date = new Date(start);
      if (currentVisit.date !== localDateKey(date)) {
        currentVisit.closedAt = new Date(new Date(currentVisit.date + 'T00:00:00').setHours(24)).toISOString();
        dirty = true;
        persist();
        beginVisit(currentVisit.site, start);
      }
      const end = Math.min(stop, date.setHours(24, 0, 0, 0));
      const intervals = currentVisit.intervals;
      const last = intervals.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else intervals.push([start, end]);
      dirty = true;
      start = end;
    }
  }

  function flushVisit() {
    if (!currentVisit || suspended) return pending;
    if (!foreground()) return pause();
    if (activeSince === null) return syncFocus();
    accrue(now());
    return persist();
  }

  // Never read-modify-write a shared history blob. Separate document keys
  // prevent concurrent tabs (even across origins) from overwriting each other.
  function persist() {
    if (!dirty) return pending;
    dirty = false;
    const key = SETTINGS.visitPrefix + currentVisit.date + '.' + writerId;
    const record = { ...currentVisit, intervals: currentVisit.intervals.map(pair => [...pair]),
      lastSeenAt: new Date().toISOString() };
    pending = pending.then(() => setValue(key, record)).catch(error => {
      dirty = true;
      console.error('Website Usage Tracker: save failed', error);
    });
    return pending;
  }

  function registerMenuCommands() {
    const register = getMenuRegister();
    if (!register) return;

    register('Track this site', trackCurrentSite);
    register('Configure tracked sites', configureTrackedSites);
    register('Show website usage stats', showDashboard);
    register('Export website usage JSON', exportJson);
    register('Reset website usage data', resetAllData);
  }

  async function trackCurrentSite() {
    const config = await readTrackingConfig();
    const existingRule = config.rules.find((rule) => matchesTrackingRule(rule, location.href, page.host, location.pathname));
    if (existingRule) {
      window.alert(`${page.host} is already tracked by "${existingRule.pattern}".`);
      return;
    }

    const label = window.prompt(`Optional dashboard label for ${page.host}:`, '');
    if (label === null) return;

    const rule = { pattern: page.host, label: label.trim() };
    config.rules.push(rule);
    await writeTrackingConfig(config);

    if (!started) startTracking(getSiteLabel(rule));
    window.alert(`${page.host} is now tracked.`);
  }

  async function configureTrackedSites() {
    const config = await readTrackingConfig();
    const input = window.prompt(
      [
        'Separate tracked sites with commas.',
        'Use "pattern = Label" to set a dashboard label.',
        'Examples: app.posthog.com = PostHog, *.reddit.com',
      ].join('\n'),
      serializeTrackingConfig(config),
    );

    if (input === null) return;

    const nextConfig = {
      version: 1,
      rules: parseTrackingConfigText(input),
    };

    await writeTrackingConfig(nextConfig);
    const matchedRule = getMatchedTrackingRule(nextConfig);
    if (!started && matchedRule) startTracking(getSiteLabel(matchedRule));
    window.alert('Tracked sites saved. Reload any open tracked tabs to apply changes there.');
  }

  async function showDashboard() {
    await flushVisit();

    const existing = document.getElementById('wut-dashboard');
    if (existing) {
      existing.remove();
      return;
    }

    const db = await readDb();
    const root = document.createElement('div');
    root.id = 'wut-dashboard';
    const shadow = root.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          color-scheme: light dark;
          font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }

        .backdrop {
          position: fixed;
          inset: 0;
          z-index: 2147483647;
          background: rgba(15, 23, 42, 0.45);
          display: flex;
          align-items: flex-start;
          justify-content: center;
          padding: 6vh 16px;
          box-sizing: border-box;
        }

        .panel {
          width: min(980px, 100%);
          max-height: 88vh;
          overflow: auto;
          background: Canvas;
          color: CanvasText;
          border: 1px solid color-mix(in srgb, CanvasText 18%, transparent);
          border-radius: 8px;
          box-shadow: 0 18px 60px rgba(0, 0, 0, 0.25);
        }

        header {
          position: sticky;
          top: 0;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 14px 16px;
          background: Canvas;
          border-bottom: 1px solid color-mix(in srgb, CanvasText 14%, transparent);
        }

        h1 {
          margin: 0;
          font-size: 18px;
          line-height: 1.25;
          font-weight: 650;
        }

        .actions {
          display: flex;
          gap: 8px;
          flex-wrap: wrap;
          justify-content: flex-end;
        }

        button,
        select {
          min-height: 34px;
          border: 1px solid color-mix(in srgb, CanvasText 22%, transparent);
          border-radius: 6px;
          background: Canvas;
          color: CanvasText;
          font: inherit;
          font-size: 13px;
          padding: 0 10px;
        }

        button {
          cursor: pointer;
        }

        main {
          padding: 16px;
        }

        .summary {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
          gap: 10px;
          margin-bottom: 16px;
        }

        .metric {
          border: 1px solid color-mix(in srgb, CanvasText 12%, transparent);
          border-radius: 8px;
          padding: 12px;
        }

        .metric strong {
          display: block;
          font-size: 20px;
          line-height: 1.2;
        }

        .metric span {
          display: block;
          margin-top: 3px;
          color: color-mix(in srgb, CanvasText 68%, transparent);
          font-size: 12px;
        }

        table {
          width: 100%;
          border-collapse: collapse;
          font-size: 13px;
        }

        th,
        td {
          padding: 9px 8px;
          text-align: left;
          border-bottom: 1px solid color-mix(in srgb, CanvasText 11%, transparent);
          vertical-align: top;
        }

        th {
          font-size: 12px;
          color: color-mix(in srgb, CanvasText 70%, transparent);
          font-weight: 650;
        }

        .muted {
          color: color-mix(in srgb, CanvasText 62%, transparent);
        }

        .visit-list {
          margin: 0;
          padding: 0;
          list-style: none;
        }

        .visit-list li + li {
          margin-top: 5px;
        }

        .url {
          max-width: 340px;
          overflow-wrap: anywhere;
        }

        @media (max-width: 680px) {
          .backdrop {
            padding: 0;
          }

          .panel {
            min-height: 100vh;
            max-height: 100vh;
            border-radius: 0;
            border: 0;
          }

          header {
            align-items: flex-start;
            flex-direction: column;
          }

          th:nth-child(3),
          td:nth-child(3) {
            display: none;
          }
        }
      </style>
      <div class="backdrop" part="backdrop">
        <section class="panel" role="dialog" aria-modal="true" aria-label="Website usage statistics">
          <header>
            <h1>Website Usage</h1>
            <div class="actions">
              <select id="date-select" aria-label="Date"></select>
              <button id="export">Export JSON</button>
              <button id="reset-today">Reset Day</button>
              <button id="close">Close</button>
            </div>
          </header>
          <main id="content"></main>
        </section>
      </div>
    `;

    document.documentElement.appendChild(root);

    const dateSelect = shadow.getElementById('date-select');
    const content = shadow.getElementById('content');
    const dates = Object.keys(db.days || {}).sort().reverse();
    const today = localDateKey(new Date());
    const selectedDate = dates.includes(today) ? today : dates[0] || today;

    if (!dates.includes(today)) dates.unshift(today);
    for (const date of dates) {
      const option = document.createElement('option');
      option.value = date;
      option.textContent = date;
      dateSelect.appendChild(option);
    }
    dateSelect.value = selectedDate;

    const render = () => renderDay(content, db, dateSelect.value);
    dateSelect.addEventListener('change', render);
    shadow.getElementById('close').addEventListener('click', () => root.remove());
    shadow.querySelector('.backdrop').addEventListener('click', (event) => {
      if (event.target === event.currentTarget) root.remove();
    });
    shadow.getElementById('export').addEventListener('click', exportJson);
    shadow.getElementById('reset-today').addEventListener('click', async () => {
      if (!window.confirm(`Reset usage data for ${dateSelect.value}?`)) return;
      await resetUsage(dateSelect.value);
      root.remove();
      showDashboard();
    });

    render();
  }

  function renderDay(container, db, date) {
    const day = db.days[date] || { sites: {} };
    const sites = Object.values(day.sites || {}).sort((a, b) => (b.totalMs || 0) - (a.totalMs || 0));
    const totalSessions = sites.reduce((sum, site) => sum + (site.opens || 0), 0);
    const totalMs = day.totalMs || 0;

    container.innerHTML = `
      <section class="summary">
        <div class="metric"><strong>${sites.length}</strong><span>Tracked sites</span></div>
        <div class="metric"><strong>${totalSessions}</strong><span>Total sessions</span></div>
        <div class="metric"><strong>${formatDuration(totalMs)}</strong><span>Total active time</span></div>
      </section>
      ${day.hasLegacy ? '<p class="muted">Includes older totals recorded without overlap detection.</p>' : ''}
      ${
        sites.length
          ? `<table>
              <thead>
                <tr>
                  <th>Site</th>
                  <th>Sessions</th>
                  <th>Total</th>
                  <th>Session details</th>
                </tr>
              </thead>
              <tbody>
                ${sites.map(renderSiteRow).join('')}
              </tbody>
            </table>`
          : '<p class="muted">No visits recorded for this day.</p>'
      }
    `;
  }

  function renderSiteRow(site) {
    const visits = [...(site.visits || [])].sort((a, b) => String(a.openedAt).localeCompare(String(b.openedAt)));
    return `
      <tr>
        <td>
          <strong>${escapeHtml(site.label || site.host)}</strong>
          <div class="muted">${escapeHtml(site.host || '')}</div>
        </td>
        <td>${site.opens || visits.length}</td>
        <td>${formatDuration(site.totalMs || 0)}</td>
        <td>
          <ul class="visit-list">
            ${visits
              .map(
                (visit) => `
                  <li>
                    <strong>${formatTime(visit.openedAt)}</strong>
                    <span class="muted">for ${formatDuration(visit.durationMs || 0)}</span>
                    <div class="url">${escapeHtml(visit.url || '')}</div>
                  </li>
                `,
              )
              .join('')}
          </ul>
        </td>
      </tr>
    `;
  }

  async function exportJson() {
    await flushVisit();
    const db = await readDb();
    const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `website-usage-${localDateKey(new Date())}.json`;
    link.style.display = 'none';
    document.documentElement.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function resetAllData() {
    if (!window.confirm('Reset all website usage data?')) return;
    await resetUsage();
  }

  async function readTrackingConfig() {
    const value = await getValue(SETTINGS.configKey, DEFAULT_TRACKING_CONFIG);
    return normalizeTrackingConfig(value);
  }

  async function writeTrackingConfig(config) {
    await setValue(SETTINGS.configKey, normalizeTrackingConfig(config));
  }

  function normalizeTrackingConfig(value) {
    const rules = Array.isArray(value?.rules) ? value.rules : Array.isArray(value?.sites) ? value.sites : [];
    return {
      version: 1,
      rules: rules.map(normalizeTrackingRule).filter(Boolean),
    };
  }

  function normalizeTrackingRule(rule) {
    if (typeof rule === 'string') return parseTrackingRuleLine(rule);
    if (!rule || typeof rule !== 'object') return null;

    const pattern = String(rule.pattern || '').trim();
    if (!pattern) return null;

    return {
      pattern,
      label: String(rule.label || '').trim(),
    };
  }

  function parseTrackingConfigText(text) {
    return String(text)
      .split(/[\n,]+/)
      .map(parseTrackingRuleLine)
      .filter(Boolean);
  }

  function parseTrackingRuleLine(line) {
    const trimmed = String(line).trim();
    if (!trimmed || trimmed.startsWith('#')) return null;

    const labelMatch = trimmed.match(/^(.+?)\s+=\s+(.+)$/);
    const pattern = (labelMatch ? labelMatch[1] : trimmed).trim();
    if (!pattern) return null;

    return {
      pattern,
      label: labelMatch ? labelMatch[2].trim() : '',
    };
  }

  function serializeTrackingConfig(config) {
    return normalizeTrackingConfig(config)
      .rules.map((rule) => (rule.label ? `${rule.pattern} = ${rule.label}` : rule.pattern))
      .join(', ');
  }

  function getMatchedTrackingRule(config) {
    return normalizeTrackingConfig(config).rules.find((rule) =>
      matchesTrackingRule(rule, location.href, page.host, location.pathname),
    );
  }

  function matchesTrackingRule(rule, url, host, path) {
    const pattern = String(rule?.pattern || '').trim().toLowerCase();
    if (!pattern) return false;

    if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
      try {
        return new RegExp(pattern.slice(1, -1)).test(url);
      } catch (_error) {
        return false;
      }
    }

    if (pattern.includes('*') && pattern.includes('://')) {
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      return new RegExp(`^${escaped}$`, 'i').test(url);
    }

    if (pattern.startsWith('http://') || pattern.startsWith('https://')) {
      try {
        const parsed = new URL(pattern);
        const expectedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
        const currentPath = path.replace(/\/+$/, '');
        return (
          location.protocol === parsed.protocol &&
          host === parsed.hostname.toLowerCase() &&
          (!expectedPath || currentPath === expectedPath || currentPath.startsWith(`${expectedPath}/`))
        );
      } catch (_error) {
        return false;
      }
    }

    if (pattern.startsWith('*.')) {
      const domain = pattern.slice(2);
      return host.endsWith(`.${domain}`);
    }

    return host === pattern || host.endsWith(`.${pattern}`);
  }

  function unionMs(intervals) {
    let total = 0;
    let through = 0;
    for (const [start, end] of intervals.slice().sort((a, b) => a[0] - b[0])) {
      total += Math.max(0, end - Math.max(through, start));
      through = Math.max(through, end);
    }
    return total;
  }

  async function listKeys() {
    if (typeof GM_listValues === 'function') return GM_listValues();
    if (typeof GM !== 'undefined' && GM.listValues) return GM.listValues();
    throw new Error('Website Usage Tracker requires GM.listValues');
  }

  async function readLegacy() {
    return (await getValue(SETTINGS.storageKey, null)) || { version: 1, days: {} };
  }

  async function readDb(onlyDate) {
    const [legacy, keys, resets] = await Promise.all([
      readLegacy(), listKeys(), getValue(SETTINGS.resetKey, {}),
    ]);
    const db = { version: 2, days: {}, updatedAt: legacy.updatedAt };
    // v1 has durations only. Keep those numbers as a separate baseline.
    for (const [date, old] of Object.entries(legacy.days)) {
      if (onlyDate && date !== onlyDate) continue;
      const sites = old.sites || {};
      for (const site of Object.values(sites)) site.legacyMs = site.totalMs || 0;
      db.days[date] = { sites, hasLegacy: Object.keys(sites).length > 0 };
    }
    const prefix = SETTINGS.visitPrefix + (onlyDate ? onlyDate + '.' : '');
    const records = keys.filter(key => key.startsWith(prefix));
    // Limit concurrent extension requests on long histories.
    for (let i = 0; i < records.length; i += 32) {
      const batch = await Promise.all(records.slice(i, i + 32).map(key => getValue(key, null)));
      for (const record of batch) {
        if (!record) continue;
        const { date, site: label, host, lastSeenAt } = record;
        const cutoff = Math.max(resets.all || 0, resets[date] || 0);
        if (Date.parse(lastSeenAt) <= cutoff) continue;
        const day = db.days[date] ||= { sites: {}, hasLegacy: false };
        if (!Object.hasOwn(day.sites, label)) {
          Object.defineProperty(day.sites, label, {
            value: { label, host, opens: 0, visits: [], legacyMs: 0 }, enumerable: true,
          });
        }
        const site = day.sites[label];
        const intervals = record.intervals.filter(([, end]) => end > cutoff)
          .map(([start, end]) => [Math.max(start, cutoff), end]);
        const visit = site.visits.find(item => item.id === record.id && item.intervals);
        if (visit) {
          visit.intervals.push(...intervals);
          if (record.openedAt < visit.openedAt) visit.openedAt = record.openedAt;
          if (lastSeenAt >= visit.lastSeenAt) {
            visit.lastSeenAt = lastSeenAt;
            visit.closedAt = record.closedAt;
          }
        } else {
          site.visits.push({ ...record, intervals });
          site.opens++;
        }
        if (!db.updatedAt || lastSeenAt > db.updatedAt) db.updatedAt = lastSeenAt;
      }
    }

    for (const day of Object.values(db.days)) {
      const all = [];
      let legacyMs = 0;
      for (const site of Object.values(day.sites)) {
        const intervals = [];
        for (const visit of site.visits) {
          if (!visit.intervals) continue;
          visit.intervals.sort((a, b) => a[0] - b[0]);
          visit.durationMs = unionMs(visit.intervals);
          intervals.push(...visit.intervals);
        }
        site.totalMs = site.legacyMs + unionMs(intervals);
        legacyMs += site.legacyMs;
        all.push(...intervals);
      }
      day.totalMs = legacyMs + unionMs(all);
    }
    return db;
  }

  async function resetUsage(date) {
    const cutoff = now();
    const resets = date ? await getValue(SETTINGS.resetKey, {}) : {};
    resets[date || 'all'] = cutoff;
    // An already-open tab can write again. Ignore its pre-reset intervals.
    await setValue(SETTINGS.resetKey, resets);
    if (date) {
      const legacy = await readLegacy();
      delete legacy.days[date];
      await setValue(SETTINGS.storageKey, legacy);
    } else {
      await deleteValue(SETTINGS.storageKey);
    }
    const prefix = SETTINGS.visitPrefix + (date ? date + '.' : '');
    for (const key of await listKeys()) {
      if (!key.startsWith(prefix)) continue;
      const record = await getValue(key, null);
      if (record && Date.parse(record.lastSeenAt) <= cutoff) await deleteValue(key);
    }
  }

  function isReportPage() {
    return location.protocol === 'http:' && page.host === '127.0.0.1' &&
      /^\/website-usage\/[A-Za-z0-9_-]{43}$/.test(location.pathname);
  }

  async function publishSummary() {
    const target = document.getElementById('website-usage-summary');
    const date = target?.dataset.day;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const config = await readTrackingConfig();
    const db = await readDb(date);
    const day = db.days[date];
    const sites = Object.values(day?.sites || {}).map(({ label, opens, totalMs }) =>
      ({ site: label, sessions: opens, activeMs: totalMs }));
    target.textContent = JSON.stringify({
      version: 2, day: date, sites, activeMs: day?.totalMs || 0, hasLegacy: !!day?.hasLegacy,
      sessions: sites.reduce((sum, row) => sum + row.sessions, 0),
      labels: config.rules.map(rule => rule.label || rule.pattern).filter(label => /^[\w .()-]+$/.test(label)),
    });
  }

  function getSiteLabel(rule) {
    const configuredLabel = String(rule?.label || '').trim();
    if (configuredLabel) return configuredLabel;

    const pattern = String(rule?.pattern || '').trim();
    if (!pattern || pattern.includes('*') || pattern.startsWith('/') || pattern.includes('://')) {
      return page.host;
    }

    return pattern.replace(/^\*\./, '').toLowerCase();
  }

  function localDateKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function formatTime(iso) {
    if (!iso) return 'open';
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    if (hours) return `${hours}h ${minutes}m ${secs}s`;
    if (minutes) return `${minutes}m ${secs}s`;
    return `${secs}s`;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => {
      const entities = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;',
      };
      return entities[char];
    });
  }

  function getMenuRegister() {
    if (typeof GM_registerMenuCommand === 'function') return GM_registerMenuCommand;
    if (typeof GM !== 'undefined' && typeof GM.registerMenuCommand === 'function') {
      return (name, callback) => GM.registerMenuCommand(name, callback);
    }
    return null;
  }

  async function getValue(key, defaultValue) {
    if (typeof GM_getValue === 'function') return GM_getValue(key, defaultValue);
    if (typeof GM !== 'undefined' && typeof GM.getValue === 'function') return GM.getValue(key, defaultValue);
    throw new Error('Userscript storage unavailable');
  }

  async function setValue(key, value) {
    if (typeof GM_setValue === 'function') return GM_setValue(key, value);
    if (typeof GM !== 'undefined' && typeof GM.setValue === 'function') return GM.setValue(key, value);
    throw new Error('Userscript storage unavailable');
  }

  async function deleteValue(key) {
    if (typeof GM_deleteValue === 'function') return GM_deleteValue(key);
    if (typeof GM !== 'undefined' && typeof GM.deleteValue === 'function') return GM.deleteValue(key);
    throw new Error('Userscript storage unavailable');
  }
})();

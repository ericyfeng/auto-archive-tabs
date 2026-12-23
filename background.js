import { HOUR, archivableTabs, getArchive, getSettings, hostOf, searchArchive, timeAgo } from './shared.js';

const TICK = 'tick';
const TICK_MINUTES = 5;
const MAX_ARCHIVED = 5000;
const CARRY_LIFETIME = 15 * 60 * 1000;
const CLOSE_TIMEOUT = 2000;

const { local, session } = chrome.storage;

// chrome.storage.local
//   settings  { hours, excluded: string[] }
//   archive   [{ id, url, title, at, batch?, group?: { id, title, color } }], newest first
//   used      { [tabId]: { url, at } }   when each open tab was last used
//   active    { [windowId]: tabId }      so we can stamp a tab when you leave it
//   carry     [{ id, url, at }]          `used` from the previous browser session
// chrome.storage.session
//   startedAt                            when this browser session began
//   closing   { [tabId]: item }          tabs we asked to close that may still be open
//   undo      { batch, places, replaced } how to reverse the last sweep

// ---------------------------------------------------------------------------
// Everything that writes goes through one queue, so events that arrive together
// (closing 20 tabs, say) can't overwrite each other.

let queue = Promise.resolve();

function enqueue(task) {
  const result = queue.then(ensureSession).then(task);
  queue = result.catch((error) => console.error('Auto Archive Tabs:', error));
  return result;
}

// Tab ids change when Chrome restarts. Session storage is empty after a restart, which is
// how we notice; the old records are set aside so restored tabs can reclaim them by URL.
async function ensureSession() {
  const { startedAt } = await session.get('startedAt');
  if (startedAt) return;
  const { used = {}, carry = [] } = await local.get(['used', 'carry']);
  const previous = Object.entries(used).map(([id, record]) => ({ id: Number(id), ...record }));
  // Keep unclaimed records too, in case Chrome restarts again before its tabs are back.
  await local.set({ carry: [...previous, ...carry], used: {}, active: {} });
  await session.set({ startedAt: Date.now() });
}

// ---------------------------------------------------------------------------
// Tracking when tabs were last used

async function onActivated({ tabId, windowId }) {
  const { used = {}, active = {} } = await local.get(['used', 'active']);
  const now = Date.now();
  const previous = active[windowId];
  if (used[previous]) used[previous].at = now;
  used[tabId] = { url: used[tabId]?.url ?? '', at: now };
  active[windowId] = tabId;
  await local.set({ used, active });
}

/** Brings `used` in line with the tabs that are really open. Returns the fresh records. */
async function syncTabs() {
  const [tabs, stored, { startedAt }] = await Promise.all([
    chrome.tabs.query({}),
    local.get(['used', 'carry']),
    session.get('startedAt'),
  ]);
  const { used = {} } = stored;
  const now = Date.now();
  let carry = now - startedAt < CARRY_LIFETIME ? (stored.carry ?? []) : [];
  const next = {};
  const active = {};

  for (const tab of tabs) {
    const url = tab.url || tab.pendingUrl || '';
    if (tab.active) active[tab.windowId] = tab.id;
    // Being on screen or playing audio both count as being used.
    if (tab.active || tab.audible) {
      next[tab.id] = { url, at: now };
    } else if (used[tab.id]) {
      next[tab.id] = { url, at: used[tab.id].at };
    } else if (url) {
      next[tab.id] = { url, at: claim(tab, url) ?? now };
    }
  }

  function claim(tab, url) {
    const sameTab = carry.find((c) => c.id === tab.id && c.url === url);
    // Several tabs can share a URL. Take the most recently used, to err on keeping tabs open.
    const match = sameTab ?? carry.filter((c) => c.url === url).sort((a, b) => b.at - a.at)[0];
    if (!match) return undefined;
    carry = carry.filter((c) => c !== match);
    // Same id means Chrome kept running while we were off, so trust its own record too.
    return sameTab ? Math.max(match.at, tab.lastAccessed ?? 0) : match.at;
  }

  await local.set({ used: next, active, carry });
  return next;
}

// ---------------------------------------------------------------------------
// Archiving

/** Saves tabs to the archive and closes them. `batch` ties a sweep's tabs together. */
async function archiveTabs(tabs, batch) {
  const [archive, groups, { closing = {} }] = await Promise.all([
    getArchive(),
    chrome.tabGroups.query({}),
    session.get('closing'),
  ]);
  const groupById = new Map(groups.map(({ id, title = '', color }) => [id, { id, title, color }]));
  const now = Date.now();

  const added = tabs.map((tab) => {
    const item = { id: crypto.randomUUID(), url: tab.url, title: tab.title || hostOf(tab.url), at: now };
    if (batch) item.batch = batch;
    if (groupById.has(tab.groupId)) item.group = groupById.get(tab.groupId);
    closing[tab.id] = item;
    return item;
  });

  const urls = new Set(added.map((item) => item.url));
  const replaced = archive.filter((item) => urls.has(item.url));
  const kept = archive.filter((item) => !urls.has(item.url));

  // Save first, close second: if saving fails, no tab is lost.
  await local.set({ archive: [...added, ...kept].slice(0, MAX_ARCHIVED) });
  await session.set({ closing });
  // A page showing "Leave site?" never reports back, so don't wait on it. See dropUnclosed.
  await Promise.race([
    Promise.allSettled(tabs.map((tab) => chrome.tabs.remove(tab.id))),
    new Promise((resolve) => setTimeout(resolve, CLOSE_TIMEOUT)),
  ]);
  return { added, replaced };
}

/**
 * A page can refuse to close ("Leave site?"). While its tab is still open it isn't archived,
 * but it stays in `closing` in case the answer turns out to be "Leave". See onRemoved.
 */
async function dropUnclosed() {
  const { closing = {} } = await session.get('closing');
  if (!Object.keys(closing).length) return;
  const open = (await chrome.tabs.query({})).filter((tab) => closing[tab.id]);
  await session.set({ closing: Object.fromEntries(open.map((tab) => [tab.id, closing[tab.id]])) });
  if (!open.length) return;

  const archive = await getArchive();
  const ids = new Set(open.map((tab) => closing[tab.id].id));
  const kept = archive.filter((item) => !ids.has(item.id));
  if (kept.length === archive.length) return; // already dropped last time
  const { used = {} } = await local.get('used');
  for (const tab of open) used[tab.id] = { url: tab.url, at: Date.now() };
  await local.set({ used, archive: kept });
}

/** Puts back an item that dropUnclosed removed, if its tab closes after all. */
async function onRemoved(tabId) {
  const { closing = {} } = await session.get('closing');
  const item = closing[tabId];
  if (!item) return;
  const archive = await getArchive();
  if (!archive.some((other) => other.id === item.id)) {
    await local.set({ archive: [{ ...item, at: Date.now() }, ...archive] });
  }
  delete closing[tabId];
  await session.set({ closing });
}

async function archiveIdleTabs() {
  await dropUnclosed();
  const used = await syncTabs();
  const settings = await getSettings();
  const cutoff = Date.now() - settings.hours * HOUR;
  const tabs = await archivableTabs({}, settings);
  const idle = tabs.filter((tab) => used[tab.id]?.at <= cutoff);
  if (idle.length) await archiveTabs(idle);
}

async function sweep({ windowId }) {
  await dropUnclosed();
  const used = await syncTabs();
  const tabs = await archivableTabs({ windowId }, await getSettings());
  if (!tabs.length) return { count: 0 };
  const batch = crypto.randomUUID();
  const { added, replaced } = await archiveTabs(tabs, batch);
  const places = added.map((item, i) => ({
    id: item.id,
    index: tabs[i].index,
    windowId,
    usedAt: used[tabs[i].id]?.at,
  }));
  await session.set({ undo: { batch, places, replaced } });
  return { count: tabs.length, batch };
}

// ---------------------------------------------------------------------------
// Restoring

async function findGroup({ id, title, color }) {
  const groups = await chrome.tabGroups.query({ color });
  const same = groups.filter((g) => (g.title ?? '') === title);
  return same.find((g) => g.id === id) ?? (title ? same[0] : undefined);
}

/** Opens one archived item, putting it back in its group. Mutates `archive` group ids. */
async function openItem(item, archive, { windowId, active = false, index, reuseTab } = {}) {
  const group = item.group && (await findGroup(item.group));
  const target = group?.windowId ?? windowId;
  let tab;
  if (reuseTab && (!group || group.windowId === reuseTab.windowId)) {
    tab = await chrome.tabs.update(reuseTab.id, { url: item.url });
  } else {
    tab = await chrome.tabs.create({ url: item.url, active, windowId: target, index });
  }

  if (group) {
    await chrome.tabs.group({ tabIds: tab.id, groupId: group.id });
    if (active && target !== windowId) await chrome.windows.update(target, { focused: true });
  } else if (item.group) {
    const { id: oldId, title, color } = item.group;
    const newId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(newId, { title, color });
    // Point the group's other archived tabs at the new one, so they rejoin it too.
    for (const other of archive) {
      if (other.group?.id === oldId && other.group.title === title && other.group.color === color) {
        other.group.id = newId;
      }
    }
  }
  return tab;
}

/** Opens items one at a time, removing each from the archive only once its tab exists. */
async function restore(pick, options) {
  const archive = await getArchive();
  const items = archive.filter(pick);
  const opened = new Set();
  try {
    for (const item of items) {
      await openItem(item, archive, options);
      opened.add(item);
    }
  } finally {
    await local.set({ archive: archive.filter((item) => !opened.has(item)) });
  }
}

async function undo({ batch }) {
  const { undo: record } = await session.get('undo');
  if (record?.batch !== batch) return;
  await dropUnclosed();
  await session.remove('closing');
  const archive = await getArchive();
  const { used = {} } = await local.get('used');
  const windows = new Set((await chrome.windows.getAll()).map((w) => w.id));
  const opened = new Set();
  try {
    // Lowest index first, so every tab lands exactly where it was.
    for (const place of [...record.places].sort((a, b) => a.index - b.index)) {
      const item = archive.find((i) => i.id === place.id);
      if (!item) continue;
      const where = windows.has(place.windowId) ? { windowId: place.windowId, index: place.index } : {};
      const tab = await openItem(item, archive, where);
      used[tab.id] = { url: item.url, at: place.usedAt ?? Date.now() };
      opened.add(item);
    }
  } finally {
    const rest = archive.filter((item) => !opened.has(item));
    const present = new Set(rest.map((item) => item.url));
    const putBack = record.replaced.filter((item) => !present.has(item.url));
    await local.set({ used, archive: [...rest, ...putBack].sort((a, b) => b.at - a.at) });
    await session.remove('undo');
  }
}

// ---------------------------------------------------------------------------
// Requests from the popup

const actions = {
  sweep,
  undo,
  open: ({ id, windowId, active }) => restore((item) => item.id === id, { windowId, active }),
  openBatch: ({ batch, windowId }) => restore((item) => item.batch === batch, { windowId }),
  remove: async ({ id }) => local.set({ archive: (await getArchive()).filter((item) => item.id !== id) }),
  clear: async () => {
    await local.set({ archive: [] });
    await session.remove('undo');
  },
  settings: async ({ patch }) => local.set({ settings: { ...(await getSettings()), ...patch } }),
};

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  const action = actions[message.type];
  if (!action) return false;
  enqueue(() => action(message)).then(
    (result) => respond({ ok: true, ...result }),
    (error) => respond({ ok: false, error: String(error?.message ?? error) }),
  );
  return true;
});

// ---------------------------------------------------------------------------
// Address bar: "aat", Tab, then a search

const XML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const escapeXml = (text) =>
  text.replace(/[\u0000-\u001f\ufffe\uffff]|\p{Surrogate}/gu, ' ').replace(/[&<>"']/g, (c) => XML[c]);

const describe = (item) =>
  `${escapeXml(item.title)} <dim>${escapeXml(hostOf(item.url))} · ${timeAgo(item.at)}</dim>`;

async function matches(text, limit) {
  const seen = new Set();
  return searchArchive(await getArchive(), text)
    .filter((item) => !seen.has(item.url) && seen.add(item.url))
    .slice(0, limit);
}

const showHint = () => chrome.omnibox.setDefaultSuggestion({ description: 'Search archived tabs' });

chrome.omnibox.onInputStarted.addListener(showHint);

chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
  if (!text.trim()) return showHint();
  // The first row is what Enter opens, so it shows the best match.
  const [first, ...rest] = await matches(text, 6);
  chrome.omnibox.setDefaultSuggestion({ description: first ? describe(first) : 'No archived tabs match' });
  suggest(rest.map((item) => ({ content: item.url, description: describe(item) })));
});

chrome.omnibox.onInputEntered.addListener((text, disposition) => {
  if (!text.trim()) return;
  enqueue(async () => {
    const item = (await getArchive()).find((i) => i.url === text) ?? (await matches(text, 1))[0];
    if (!item) return;
    const [current] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    // Fill the blank tab you're searching from, but never replace a page you're reading.
    const blank = /^chrome:\/\/(newtab|new-tab-page)/.test(current?.url ?? '');
    await restore((i) => i.id === item.id, {
      windowId: current?.windowId,
      active: disposition !== 'newBackgroundTab',
      reuseTab: blank && disposition === 'currentTab' ? current : undefined,
    });
  });
});

// ---------------------------------------------------------------------------
// Events

chrome.tabs.onActivated.addListener((info) => enqueue(() => onActivated(info)));
chrome.tabs.onRemoved.addListener((tabId) => enqueue(() => onRemoved(tabId)));

// Chrome can swap a tab's id, for example when Memory Saver unloads it.
chrome.tabs.onReplaced.addListener((addedId, removedId) =>
  enqueue(async () => {
    const { used = {} } = await local.get('used');
    if (!used[removedId]) return;
    used[addedId] = used[removedId];
    delete used[removedId];
    await local.set({ used });
  }),
);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === TICK) enqueue(archiveIdleTabs);
});

const schedule = () => chrome.alarms.create(TICK, { delayInMinutes: 0.5, periodInMinutes: TICK_MINUTES });
chrome.runtime.onStartup.addListener(schedule);
chrome.runtime.onInstalled.addListener(() => {
  schedule();
  enqueue(syncTabs);
});
chrome.alarms.get(TICK).then((alarm) => alarm ?? schedule());

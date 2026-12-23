import { archivableTabs, getArchive, getSettings, parseSite, searchArchive, timeAgo } from './shared.js';

const $ = (id) => document.getElementById(id);
const MAX_HOURS = 365 * 24;
const PAGE = 150; // rows added at a time, so a huge archive still opens instantly
const GROUP_COLORS = {
  grey: '#7a8085', blue: '#2f6fd0', red: '#d3392f', yellow: '#d99a00', green: '#27834a',
  pink: '#cf2f86', purple: '#9147d6', cyan: '#0b8793', orange: '#e0742a',
};

let archive = [];
let settings;
let sweepable = 0;
let swept = null; // { count, batch } while Undo is on offer
let results = [];
let selected = -1;
let shown = PAGE;
let editingCustom = false;
let confirmingClear = false;
const expanded = new Set();
const { id: windowId } = await chrome.windows.getCurrent();

async function send(type, data) {
  const reply = await chrome.runtime.sendMessage({ type, ...data });
  if (!reply?.ok) console.error(`Auto Archive Tabs: "${type}" failed.`, reply?.error);
  return reply;
}

// ---------------------------------------------------------------------------
// Small DOM helpers. Titles and URLs come from web pages, so they're only ever set as text.

function el(tag, props = {}, ...children) {
  const { data, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  Object.assign(node.dataset, data);
  node.append(...children);
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

// Chrome's own icon cache, so showing the list never contacts a website.
function faviconUrl(pageUrl) {
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', '32');
  return url.href;
}

const favicon = (pageUrl) => el('img', { src: faviconUrl(pageUrl), alt: '' });

/**
 * The cache only matches exact hosts: YouTube's icon is under www.youtube.com, GitHub's is
 * under github.com. Try the plain site first, and "www." if all that gives is the blank globe.
 */
async function findSiteIcon(site) {
  const read = async (pageUrl) => (await fetch(faviconUrl(pageUrl))).text();
  const [plain, blank] = await Promise.all([read(`https://${site}`), read('https://blank.invalid')]);
  return faviconUrl(plain === blank ? `https://www.${site}` : `https://${site}`);
}

const siteIcons = new Map();
function siteIcon(site) {
  const img = el('img', { alt: '' });
  if (siteIcons.has(site)) {
    img.src = siteIcons.get(site);
  } else {
    findSiteIcon(site).then((src) => {
      siteIcons.set(site, src);
      img.src = src;
    });
  }
  return img;
}

const plural = (count, noun) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
const duration = (hours) =>
  hours >= 48 && hours % 24 === 0 ? plural(hours / 24, 'day') : plural(hours, 'hour');

function dayLabel(time) {
  const midnight = (t) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(Date.now()) - midnight(time)) / 86400000);
  if (days < 1) return 'Today';
  if (days < 2) return 'Yesterday';
  const date = new Date(time);
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: 'long' });
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: sameYear ? undefined : 'numeric' });
}

// ---------------------------------------------------------------------------
// Archive view

function itemRow(item, nested) {
  const open = el(
    'button',
    { className: 'open', title: `${item.title}\n${item.url}`, data: { open: item.id } },
    favicon(item.url),
    el('span', { className: 'title', textContent: item.title }),
  );
  if (item.group) {
    const dot = el('span', { className: 'dot', title: `Group: ${item.group.title || 'unnamed'}` });
    dot.style.background = GROUP_COLORS[item.group.color] ?? GROUP_COLORS.grey;
    open.append(dot);
  }
  open.append(el('span', { className: 'ago', textContent: timeAgo(item.at) }));
  const remove = el('button', { className: 'extra remove', ariaLabel: `Delete ${item.title}`, data: { remove: item.id } }, icon('close'));
  return el('div', { className: `row${nested ? ' nested' : ''}` }, open, remove);
}

function batchRow(batch, items) {
  return el(
    'div',
    { className: 'row' },
    el(
      'button',
      { className: 'open', ariaExpanded: String(expanded.has(batch)), data: { batch } },
      icon('archive'),
      el('span', { className: 'title', textContent: `Swept ${plural(items.length, 'tab')}` }),
      el('span', { className: 'ago', textContent: timeAgo(items[0].at) }),
    ),
    el('button', { className: 'extra link', textContent: 'Reopen all', data: { openBatch: batch } }),
  );
}

/** What the list shows, top to bottom: day headings, sweeps and tabs. */
function buildEntries() {
  if ($('search').value.trim()) return searchArchive(archive, $('search').value).map((item) => ({ item }));
  const batches = Map.groupBy(archive.filter((item) => item.batch), (item) => item.batch);
  const entries = [];
  let day;
  for (const item of archive) {
    const siblings = batches.get(item.batch);
    const collapsible = siblings?.length > 1;
    if (collapsible && siblings[0] !== item) continue; // listed with the first one
    const label = dayLabel(item.at);
    if (label !== day) entries.push({ day: (day = label) });
    if (!collapsible) {
      entries.push({ item });
      continue;
    }
    entries.push({ batch: item.batch, items: siblings });
    if (expanded.has(item.batch)) entries.push(...siblings.map((sibling) => ({ item: sibling, nested: true })));
  }
  return entries;
}

function renderList() {
  const query = $('search').value.trim();
  const entries = buildEntries();
  results = entries.filter((entry) => !entry.day);
  selected = Math.min(selected, results.length - 1);

  $('search').placeholder = archive.length ? `Search ${plural(archive.length, 'archived tab')}` : 'Search archived tabs';
  const list = $('list');
  const { scrollTop } = list;
  list.replaceChildren(
    ...entries.slice(0, shown).map((entry) => {
      if (entry.day) return el('h2', { className: 'day', textContent: entry.day });
      const row = entry.items ? batchRow(entry.batch, entry.items) : itemRow(entry.item, entry.nested);
      row.classList.toggle('selected', results[selected] === entry);
      return row;
    }),
  );
  list.scrollTop = scrollTop;
  list.dataset.more = entries.length > shown ? 'true' : '';

  list.hidden = !entries.length;
  $('empty').hidden = !!entries.length;
  if (!entries.length) {
    $('empty').replaceChildren(
      ...(archive.length
        ? [`No archived tabs match “${query}”`]
        : [
            icon('archive'),
            el('b', { textContent: 'No archived tabs' }),
            `Tabs you haven't used for ${duration(settings.hours)} will show up here.`,
          ]),
    );
  }
}

function renderSweep() {
  $('sweep').hidden = !!swept;
  $('swept').hidden = !swept;
  $('sweep').disabled = !sweepable;
  $('sweep').querySelector('span').textContent = sweepable ? `Sweep ${plural(sweepable, 'tab')}` : 'Nothing to sweep';
  if (swept) $('swept').querySelector('span').textContent = `Swept ${plural(swept.count, 'tab')}`;
}

// Runs whenever any tab changes, so it leaves the list alone: redrawing it could swallow a click.
async function countSweepable() {
  sweepable = (await archivableTabs({ windowId }, settings)).length;
  renderSweep();
}

async function open(id, background) {
  await send('open', { id, windowId, active: !background });
  if (!background) window.close();
}

function toggleBatch(batch) {
  if (!expanded.delete(batch)) expanded.add(batch);
  renderList();
}

$('sweep').addEventListener('click', async () => {
  $('sweep').disabled = true; // one sweep per click
  const reply = await send('sweep', { windowId });
  if (reply?.count) swept = reply;
  $('list').scrollTop = 0;
  await countSweepable();
});

$('undo').addEventListener('click', async () => {
  const { batch } = swept;
  swept = null;
  await send('undo', { batch });
  await countSweepable();
});

$('list').addEventListener('click', (event) => {
  const data = event.target.closest('button')?.dataset;
  if (!data) return;
  if (data.open) open(data.open, event.metaKey || event.ctrlKey);
  else if (data.remove) send('remove', { id: data.remove });
  else if (data.batch) toggleBatch(data.batch);
  else if (data.openBatch) {
    if (swept?.batch === data.openBatch) swept = null;
    send('openBatch', { batch: data.openBatch, windowId });
  }
});

$('list').addEventListener('scroll', ({ target }) => {
  if (target.dataset.more && target.scrollTop + target.clientHeight > target.scrollHeight - 400) {
    shown += PAGE;
    renderList();
  }
});

$('search').addEventListener('input', () => {
  selected = $('search').value.trim() ? 0 : -1;
  shown = PAGE;
  $('list').scrollTop = 0;
  renderList();
});

$('search').addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    selected = Math.max(0, Math.min(results.length - 1, selected + step));
    if (selected > shown - PAGE / 2) shown += PAGE;
    renderList();
    $('list').querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter' && results[selected]) {
    const { item, batch } = results[selected];
    if (item) open(item.id, event.metaKey || event.ctrlKey);
    else toggleBatch(batch);
  }
});

// ---------------------------------------------------------------------------
// Settings view

/** Shows the saved time in whichever unit reads best: 7 days, not 168 hours. */
function showCustom() {
  const unit = settings.hours % 24 === 0 ? 24 : 1;
  $('unit').value = String(unit);
  $('amount').value = settings.hours / unit;
}

function renderTime() {
  const presets = [...$('presets').querySelectorAll('button:not(.custom)')];
  const isPreset = (button) => button.dataset.hours === String(settings.hours);
  const custom = editingCustom || !presets.some(isPreset);
  for (const button of presets) button.setAttribute('aria-pressed', String(!custom && isPreset(button)));
  $('custom-button').hidden = custom;
  $('custom').hidden = !custom;
  // Leave the field alone while it's being edited: 24 hours shouldn't turn into 1 day mid-typing.
  if (custom && !$('custom').contains(document.activeElement)) showCustom();
  const one = $('amount').value === '1';
  $('unit').options[0].textContent = one ? 'hour' : 'hours';
  $('unit').options[1].textContent = one ? 'day' : 'days';
}

function renderSettings() {
  renderTime();
  $('sites').replaceChildren(
    ...settings.excluded.map((site) =>
      el(
        'div',
        { className: 'site' },
        siteIcon(site),
        el('span', { className: 'title', textContent: site }),
        el('button', { className: 'remove', ariaLabel: `Remove ${site}`, data: { site } }, icon('close')),
      ),
    ),
  );

  const button = (textContent, clear, className = 'pill') => el('button', { className, textContent, data: { clear } });
  const count = archive.length.toLocaleString();
  $('clear').replaceChildren(
    ...(confirmingClear
      ? [
          el('h2', { textContent: archive.length === 1 ? 'Delete it for good?' : `Delete all ${count} for good?` }),
          button('Cancel', 'cancel'),
          button('Delete', 'confirm', 'pill danger'),
        ]
      : [
          el('h2', {}, 'Archived tabs', ...(archive.length ? [el('span', { textContent: count })] : [])),
          ...(archive.length ? [button('Clear', 'ask')] : []),
        ]),
  );
}

async function saveSettings(patch) {
  settings = { ...settings, ...patch };
  renderSettings();
  await send('settings', { patch });
}

function showSettings(show) {
  $('archive-view').hidden = show;
  $('settings-view').hidden = !show;
  confirmingClear = false;
  editingCustom = false;
  if (show) {
    renderSettings();
  } else {
    renderList(); // mentions the time limit when empty
    countSweepable(); // exclusions may have changed
    $('search').focus();
  }
}

$('open-settings').addEventListener('click', () => showSettings(true));
$('close-settings').addEventListener('click', () => showSettings(false));

function saveCustom() {
  const hours = Math.floor(Number($('amount').value)) * Number($('unit').value);
  if (hours >= 1 && hours <= MAX_HOURS) saveSettings({ hours });
}

$('presets').addEventListener('click', (event) => {
  const { hours } = event.target.closest('button')?.dataset ?? {};
  if (!hours) return;
  editingCustom = hours === 'custom';
  if (editingCustom) {
    renderSettings();
    $('amount').select();
  } else {
    saveSettings({ hours: Number(hours) });
  }
});

$('amount').addEventListener('input', () => {
  editingCustom = true;
  saveCustom();
});
$('unit').addEventListener('change', () => {
  editingCustom = true;
  saveCustom();
});
$('amount').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('amount').blur();
});
// Leaving the field with something unusable in it goes back to the saved time. This must not
// redraw the rest of the screen, or the button you clicked to leave would vanish mid-click.
$('custom').addEventListener('focusout', (event) => {
  if (!$('custom').contains(event.relatedTarget)) {
    showCustom();
    renderTime();
  }
});

$('add-site').addEventListener('submit', (event) => {
  event.preventDefault();
  const site = parseSite($('site').value);
  $('site-error').hidden = !!site;
  if (!site) return;
  $('site').value = '';
  if (!settings.excluded.includes(site)) saveSettings({ excluded: [site, ...settings.excluded] });
});
$('site').addEventListener('input', () => ($('site-error').hidden = true));

$('sites').addEventListener('click', (event) => {
  const site = event.target.closest('button')?.dataset.site;
  if (site) saveSettings({ excluded: settings.excluded.filter((s) => s !== site) });
});

$('clear').addEventListener('click', async ({ target }) => {
  const step = target.dataset.clear;
  if (!step) return;
  confirmingClear = step === 'ask';
  if (step === 'confirm') {
    swept = null;
    await send('clear');
  }
  renderSettings();
});

// ---------------------------------------------------------------------------

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.archive) return;
  archive = changes.archive.newValue ?? [];
  // Nothing left to undo once every swept tab has been reopened or deleted.
  if (swept && !archive.some((item) => item.batch === swept.batch)) swept = null;
  renderList();
  renderSweep();
  if (!$('settings-view').hidden) renderSettings();
});
for (const event of ['onCreated', 'onUpdated', 'onRemoved', 'onActivated', 'onAttached', 'onDetached']) {
  chrome.tabs[event].addListener(() => countSweepable());
}

[archive, settings] = await Promise.all([getArchive(), getSettings()]);
renderList();
await countSweepable();
$('search').focus();

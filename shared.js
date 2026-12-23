// Helpers used by both the service worker and the popup.

export const HOUR = 60 * 60 * 1000;
const DEFAULT_SETTINGS = { hours: 12, excluded: [] };

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...settings };
}

export async function getArchive() {
  const { archive = [] } = await chrome.storage.local.get('archive');
  return archive;
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Turns "https://www.GitHub.com/foo" into "github.com". Returns '' if it isn't a site. */
export function parseSite(input) {
  const text = input.trim();
  if (!text) return '';
  const host = hostOf(text.includes('://') ? text : `https://${text}`);
  return host === 'localhost' || /^[^.\s]+(\.[^.\s]+)+$/.test(host) ? host : '';
}

function isExcluded(url, excluded) {
  const host = hostOf(url);
  return excluded.some((site) => host === site || host.endsWith(`.${site}`));
}

/**
 * The tabs that are allowed to be archived, regardless of how long they've been idle.
 * Never includes: visible tabs, pinned tabs, tabs playing audio, excluded sites,
 * non-web pages, or tabs in shared groups (closing those would close them for everyone).
 */
export async function archivableTabs(query, settings) {
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({ windowType: 'normal', ...query }),
    chrome.tabGroups.query({}),
  ]);
  const sharedGroups = new Set(groups.filter((g) => g.shared).map((g) => g.id));
  // In split view two tabs are visible, but only one of them is "active".
  const visibleSplits = new Set(
    tabs.filter((t) => t.active && t.splitViewId > -1).map((t) => t.splitViewId),
  );
  return tabs.filter(
    (tab) =>
      /^https?:\/\//.test(tab.url ?? '') &&
      !tab.active &&
      !tab.pinned &&
      !tab.audible &&
      !visibleSplits.has(tab.splitViewId) &&
      !sharedGroups.has(tab.groupId) &&
      !isExcluded(tab.url, settings.excluded),
  );
}

/** Every word must appear in the title, URL or group name. */
export function searchArchive(archive, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return archive;
  return archive.filter((item) => {
    const text = `${item.title} ${item.url} ${item.group?.title ?? ''}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function timeAgo(time) {
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 60 / 24)}d`;
}

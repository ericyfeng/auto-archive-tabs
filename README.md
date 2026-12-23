# Auto Archive Tabs

A small Chrome extension that archives tabs you haven't used in a while, like Arc does. No account, no build step, no dependencies.

## Install

1. [Download the code](https://github.com/ericyfeng/auto-archive-tabs/archive/refs/heads/main.zip) and unzip it, or clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the folder.
4. Pin the extension from the puzzle-piece menu so its icon stays visible.

Needs Chrome 121 or later.

## What it does

- **Auto-archive.** A tab you haven't used for 12 hours is closed and saved to the archive. You can change the time in Settings. The timer starts when you leave a tab or its audio stops, and keeps counting while Chrome is closed. When you first install, every tab starts fresh.
- **Sweep.** Archives all of the window's background tabs at once. Undo puts them back where they were.
- **Restore.** Click a tab in the popup to reopen it. If it was in a tab group, it goes back to that group, which is recreated if it's gone. Cmd/Ctrl-click opens it in the background.
- **Search from the address bar.** Type `aat`, press Tab, then type what you're looking for.

Never archived: pinned tabs, visible tabs, tabs playing audio, sites you exclude, Chrome's own pages, and tabs in groups shared with other people. Tabs and windows you close yourself aren't archived either.

## Good to know

- A restored tab reloads its page. Back history, scroll position and unsaved form text aren't kept.
- If a page asks "Leave site?" and you stay, the tab is kept open and dropped from the archive.
- If you close a tab group while some of its tabs are archived, restoring one can create a second group with the same name. Chrome doesn't let extensions reopen saved groups. To avoid it, open the saved group first.
- The archive holds 5,000 tabs. After that, the oldest are removed. Archiving a page that's already there moves it to the top.

## Privacy

Everything is stored on your computer with `chrome.storage.local`. The extension makes no network requests and doesn't run in Incognito. Clearing your browsing history doesn't clear the archive; use **Clear** in Settings. Uninstalling deletes everything.

| Permission | Why |
|---|---|
| `tabs` | Read tab titles and URLs, and close and reopen tabs |
| `tabGroups` | Put restored tabs back in their group |
| `storage` | Save the archive and settings |
| `alarms` | Check for idle tabs every 5 minutes |
| `favicon` | Show site icons from Chrome's local cache |

## Code

- `background.js`: tracks when tabs were last used, archives, restores, handles address bar search. The only file that changes the archive.
- `popup.html`, `popup.css`, `popup.js`: the popup and settings.
- `shared.js`: rules and helpers used by both.

[MIT licensed](LICENSE).

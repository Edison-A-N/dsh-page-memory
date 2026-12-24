# dsh-page-memory

> Per-tab memory for DSH Web: the active main panel, the collapsed sidebar and your reading position in a conversation all survive a full page reload. Tabs never mix.

[中文说明](README.zh-CN.md)

After a full page reload, DSH Web forgets where you were: the main panel you had open (e.g. Workbench) falls back to the conversation, a collapsed sidebar re-expands, and a long conversation jumps back to its bottom. This plugin remembers all three **per browser tab** and restores each of them after a reload. Tabs never mix. No changes to DSH itself, nothing to configure.

## Install

Requires DSH `>=0.3.0-rc.4 <0.5.0-0` (the 0.3.x line from 0.3.0-rc.4 and the whole 0.4 series, including 0.4 prereleases; not 0.5).

0.4 support is based on a static review of the DSH 0.4.0-alpha.1 source. On the first upgrade to 0.4.0-alpha.1, please verify in a real browser that a full reload restores the main panel, the collapsed sidebar and the reading position in a long conversation.

```bash
dsh plugin --profile <profile> add github:Edison-A-N/dsh-page-memory
```

Or add it from **Plugins → Add plugin** in the Web UI. Restart DSH or let it hot-reload.

## Behavior

- **Main panel**: after a reload you are back on the panel you were on. Going back to the conversation clears the memory.
- **Left sidebar**: if you collapsed it, it stays collapsed after a reload. Expanded is the default, so it is not remembered.
- **Reading position in a conversation**: the anchor is the message at the top of the viewport, not a pixel offset, so it still lines up after a window resize. If you were reading history older than the default load window, the plugin loads history down to that point first. Nothing is remembered while you are at the bottom, and scrolling back to the bottom clears it.
- Everything is stored in this tab's `sessionStorage` (`dsh-page-memory.panel` / `.sidebar` / `.scroll`). It stays in your browser and is never sent anywhere. A new tab starts from the default state.
- If you scroll while a position is being restored, the restore stops immediately and your position wins.

## Known limits

- For about half a second after a reload you see the official default (conversation page / bottom of the transcript) before the remembered state is applied; about 2.5 seconds when older history has to be loaded first.
- Restoring a collapsed sidebar goes through the official `toggleSidebar()`, which also writes the sidebar width into DSH's origin-shared settings. If another tab had resized the sidebar, its custom width is reset to the default on its next reload (official behavior). Collapsed/expanded itself stays per tab.
- When the URL carries `?workspace=`, the workspace navigation completes after the panel restore and clears the panel memory.
- Reading-position restore relies on a set of internal `ui-chat` DOM markers and the `loadThrough` / `turnOutline` APIs. If a DSH upgrade breaks them, the only symptom is "stays at the bottom after reload"; nothing errors and no other feature is affected.

## Development

```bash
node --check index.js && node --check lib/client.js
node --test tests/*.test.mjs
```

## License

MIT

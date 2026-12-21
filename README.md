# dsh-page-memory

> Per-tab memory for DSH Web: the active main panel, the collapsed sidebar and your reading position in a conversation all survive a full page reload. Tabs never mix.

DSH Web 整页刷新后，当前所在的全局面板（如工作台）、左侧栏的收起状态、会话里读到的位置都会丢：面板回到会话首页，侧栏重新展开，长会话被甩到最底部。这个插件把这三样按 **Chrome 标签页** 分别记住，刷新后各自恢复，标签页之间互不干扰。不改 DSH 本体，无需配置。

## 安装

要求 DSH 0.3.0-rc.4。

```bash
dsh plugin --profile <profile> add github:Edison-A-N/dsh-page-memory
```

或在 Web 的「插件 → 添加插件」里添加。安装后重启 DSH 或等它热加载。

## 行为

- **主面板**：刷新后回到刷新前所在的全局面板；主动回到会话页就清掉记忆。
- **左侧栏**：收起后刷新仍收起；展开是默认状态，不用记。
- **会话阅读位置**：记视口顶部那条消息的锚点，而不是像素偏移，所以换窗口宽度也能对回去。如果读到的位置比默认加载的历史更早，会自动把历史加载到那里再定位。停在底部时不记，滚回底部就清掉。
- 三样都存在本标签页的 `sessionStorage` 里（`dsh-page-memory.panel` / `.sidebar` / `.scroll`），只在你自己的浏览器里，不发往任何服务器。新开标签页从默认状态开始。
- 恢复过程中你若在会话里滚动，立即以你为准，不会和你抢滚动条。

## 已知边界

- 刷新后会先看到官方默认的会话页/尾部约 0.5 秒，再对齐到记忆位置；需要补加载历史时约 2.5 秒。
- 收起侧栏的恢复要经过官方的 `toggleSidebar()`，官方会顺带把侧栏宽度写进它那个全源共享的设置里；其它标签页若拖过侧栏宽度，下次刷新会被官方还原为默认宽度。收起/展开本身仍按标签页独立。
- URL 带 `?workspace=` 时，工作区打开完成的跳转会晚于面板恢复并清掉面板记忆。
- 会话阅读位置的恢复依赖官方 `ui-chat` 的一组内部 DOM 标记和 `loadThrough` / `turnOutline` 接口，DSH 升级后若失效，表现只是「刷新后停在底部」，不会报错或影响其它功能。

## 开发

```bash
node --check index.js && node --check lib/client.js
node --test tests/*.test.mjs
```

## 许可证

MIT

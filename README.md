# dsh-page-memory

> Per-tab memory for DSH Web: the active main panel (e.g. Workbench), the collapsed state of the left sidebar, and your reading position inside a conversation all survive a full page reload. Tabs never mix.

按浏览器标签页分别记住 DSH Web 的全局主面板（`main` 槽里的页面，例如工作台）、左侧栏的收起状态，以及会话里读到的位置，整页刷新后各自保持原样：每个标签页回到自己原来的页面、自己收起过的侧栏仍然收起、会话停在刷新前读到的那段消息，标签页之间互不干扰。不再总是落回会话首页、侧栏被重新展开、长会话刷新后被甩到最底部。

## 为什么需要它

DSH 官方的布局状态（`@deepseek-ai/dsh-client-ui-layout`）有两处刷新后记不住：

1. 「当前选中的全局面板」`activePanelId` 只存在内存里，`null` 表示会话页。整页刷新会重建这个 store，无论桌面端还是 Web 端都回到会话页。
2. 侧栏收起时官方确实把 `{"sidebar": 0}` 写进了 localStorage 的 `dsh.layout.widths`，但 `restoreWidths()` 故意把 `0` 当成「用默认宽度重新打开」；刷新后侧栏又展开。见官方 `stores.ts` 的 `restoreWidths` 注释。而且这个 key 是整个源共享的：一个标签页收起写 0，另一个标签页收起再展开又写 280，刷新时互相覆盖。

3. 会话里的阅读位置：官方 `ui-chat` 把每个会话的滚动锚点存在 `apply.ts` 里的模块级 `Map<SessionId, ChatScrollPosition>`（`anchorKey + anchorTop`），只活在内存里；刷新后 Map 是空的，`useChatReading.restore()` 读到 `null` 就直接 `followTail()` 跳到底部。所以长会话翻到中间段再刷新，总是看到尾段。

这个插件在浏览器侧补上这三份记忆，不改 DSH 本体，也不依赖桌面壳：

- 主面板：订阅 `ctx.layout.panelInfo` 记录当前主面板 id，刷新后等启动导航稳定、目标面板注册完成，再调用 `ctx.layout.selectPanel(id)` 选回去。
- 会话阅读位置（按标签页、按会话）：值存在本标签页自己的 `sessionStorage`（键 `dsh-page-memory.scroll`，`{ [sessionId]: { anchorKey, anchorTop, scrollTop, turn } }`，最多记 30 个会话）。插件监听滚动事件（160ms 防抖）捕获当前会话视口顶部第一条可见的顶层消息行（`data-chat-anchor-key` 的稳定锚点键 + 相对滚动容器顶部的偏移 `anchorTop`）和它所属的 `turn`。只有真正离开尾部（距底 > 25px 且不是 follow-tail 状态）才记；停在底部不记，回到尾部会清掉旧锚点。切到其它主面板/刷新前会在 DOM 还在时先保存一次。
  - 整页刷新后等该会话的 Chat 视图挂载、锚点行出现，把该行对齐回原来的视口偏移；然后对一个合成 `scrollend` 让官方的 `onScrollEnd → flushSample` 立刻采样并把 `followingTail` 置为 false，后续内容增长不会再把用户弹回尾部。
  - 如果锚点行在刷新后形状变了/找不到，回退到同一 `turn` 的第一条可见顶层行，按官方 turn 跳转的 24px 顶部偏移对齐。
  - 如果刷新时当前在别的全局面板上，会话视图被遮住，恢复会等你回到会话页再做，不会因为等不到视图而丢掉记忆。
- 如果记住的 `turn` 比刷新时默认加载的历史窗口更早，锚点行一开始不在 DOM 里：通过会话的 `turnOutline` 投影（`[{turn, seq, prompt, response}]`）找到那一轮的 `turn/start` 的 `seq`，调用 `session.loadThrough(seq)` 向前翻页；Session 还在打开时该调用会直接 no-op，所以每 350ms 重试直到行出现（最多 40 次 / 总恢复 20 秒），行一出现就对齐并退出尾部跟随，随后等窗口加载完也不会被弹走。这复用了官方「点击 turn 导航」的加载通路。
  - 恢复对齐过程中（刷新后约 0.9~2.5 秒内）若用户在会话视口里真实地滚轮/触摸/按翻页键/鼠标按下，立即取消自动对齐并以用户当前位置为准，记忆保留，用户之后的滚动位置会成为新的记忆。点侧栏会话行等视口外的操作不会取消恢复或清掉记忆。
  - 只记会话里的 Chat 视口；会话页里的主面板、右栏、设置等不动。
- 左侧栏（按标签页）：值存在本标签页自己的 `sessionStorage`（键 `dsh-page-memory.sidebar`，`collapsed` / `expanded`），不直接读写官方共享的 `dsh.layout.widths`（但恢复收起时经由官方 `toggleSidebar()`，官方会照常把宽度 0 写进这个共享键）。插件用 `MutationObserver` 观察 AppFrame 实际渲染的 `data-sidebar-collapsed` 属性来记录本标签页的明确选择（净宽 `>=1024` 时）；刷新时只有本标签页上次选了 `collapsed`，才等 AppFrame 挂载、页面当前确实展开时调用一次 `ctx.layout.toggleSidebar()` 收起。本标签页上次是展开、没有选择、或者新开的标签页，都什么都不做。窄屏（`<1024`）的官方自动收起是响应式行为，不记作本标签的选择；窄屏下的自动收起也不会被插件反过来展开。之后每次手动展开/收起继续由 observer 记进本标签页的 sessionStorage，供下次刷新使用。

## 行为

- **按标签页记忆**：值存在 `sessionStorage`（键 `dsh-page-memory.panel`）。同一标签页 F5 / 重载 / 地址栏回车 / 离开再回都保留；新开标签页、关闭后重开从会话页开始。多个标签页各自独立，不会互相抢页面。注意浏览器规范允许「复制标签页」或带 opener 的 `window.open` 克隆 sessionStorage，那种新标签会带上原值；带 `noopener` 的新标签不带。
- **跟踪所有全局主面板**：工作台、插件、MCP、上下文洞察、自动化任务等只注册在 `main` 槽的页面都适用，不绑定某个具体插件。
- **记住的是当前面板 id**：如果目标面板的插件被停用/卸载，启动完成后等 15 秒仍未注册就放弃并清掉记忆，不打扰当前页面。
- **等启动导航稳定后再恢复**：刷新时除了布局，工作区和会话也会异步恢复；`dsh-deeplink` 读到 URL 的 `?session=` 后调用 `openSession`，最终会在 `replaceMain(..., 'reveal')` 里调用 `layout.selectPanel(null)`。插件先订阅 `sessions.list` / `workspaces.list`，等两边都就绪、并且主视图已保留会话（或列表就绪后的短回退等待）再在下一个微任务里选回记住的面板。因此恢复发生在这些启动期 `selectPanel(null)` 之后，不靠 5 秒墙钟或手势时效去猜。
- **主动回会话页会清掉记忆**：启动完成后，用户点击会话行、新建会话（包括异步完成的）、系统通知跳会话、或任何其它把界面带回会话页的 `selectPanel(null)`，刷新后都停在会话页，不会再跳回旧面板。
- **启动未完成时用户手势优先**：如果列表已就绪但记住的面板插件还没注册（启动尚未 settle），用户此时点会话/新建会话或按任何指针/键盘按键，会取消这次恢复并清掉记忆，不会让迟到的面板注册把用户从会话页拉回去。
- **打开插件前已经在主面板上**：以当时页面为准并记下，不会被旧的记忆覆盖。
- 存储不可用（隐私模式等）时静默降级：本次页面里仍跟踪，但不跨刷新保留。

## 安装

要求 DSH 0.3.0-rc.4（当前实测版本）。三种方式任选：

```bash
# 1. 从本地目录安装
dsh plugin --profile <profile> add /path/to/dsh-page-memory

# 2. 从 GitHub 安装
dsh plugin --profile <profile> add github:Edison-A-N/dsh-page-memory
```

或在 Web 的「插件 → 添加插件」里选择本目录。安装后重启 DSH 或让它热加载。无需任何配置。

安装后会在当前浏览器的 `sessionStorage` 里写入三个键：`dsh-page-memory.panel`、`dsh-page-memory.sidebar`、`dsh-page-memory.scroll`。它们只存在于你自己的浏览器标签页里，不会发往任何服务器。

## 验证

```bash
cd plugins/dsh-page-memory
node --check index.js && node --check lib/client.js
node --test tests/*.test.mjs
```

单测用与 DSH Web 相同的 `window.__ModuleLoader__.load` 形态加载 `lib/client.js`，假 `slots.subscribe` 按官方实现做成 microtask 批处理，假 sessions/workspaces 按 phase 驱动。覆盖：主面板恢复（列表就绪+主视图保留后恢复、晚注册面板恢复、主视图晚到立即 settle、空 profile 回退等待、切换面板、主动回会话清除、启动未完成时手势取消等待、加载期手势不算意图、异步新建会话（>1.5s）清除、启动同轮 `selectPanel(null)` 不丢恢复、`selectPanel` 抛错重试、已激活面板优先、存储异常与销毁清理）；侧栏按标签页记忆（本标签收起→刷新恢复、恢复后手动展开→刷新保持展开、两个标签页同源共享 localStorage 时各自的收起/展开选择互不混淆、新标签页不继承别的标签的收起、窄屏自动收起不记为选择、已自动收起不重复切换、等待晚挂载 AppFrame、无 rAF 回退 setTimeout、非法/不可读存储忽略、toggle 失败不循环、销毁取消观察与定时、与主面板恢复互不影响）；会话滚动定位（记录顶部可见行锚点+偏移而非原始 scrollTop、停在尾部不记且回到尾部清旧锚点、刷新后锚点对齐并派发 scrollend 退出尾部跟随、锚点行形状变了回退到同 turn 首行 24px、历史 turn 不在窗口时按 turnOutline.seq 反复 loadThrough 直到行出现、用户手势取消在途恢复并清旧记忆、会话位置不写共享 localStorage）。

真实 DSH Web 0.3.0-rc.4（装有 `dsh-deeplink`）上实测：进入「上下文洞察」→ F5 → 仍在「上下文洞察」；切到「MCP」→ F5 → 仍在「MCP」；同浏览器另开标签页互不影响；刷新加载期间点击页面仍恢复；点会话行回到对话后刷新仍在对话。侧栏（单标签）：点击收起（`data-sidebar-collapsed="true"`，宽 56px）→ F5 → 仍收起（56px）；再手动展开（280px）→ F5 → 仍展开；在对话页收起后刷新 → 仍在对话且侧栏收起；两个记忆同时生效。会话滚动：在一个 47 轮、滚动高度约 6000px 的长会话里滚到中间段（scrollTop 2646、顶部可见 `9:turn-tail42` top −14px）→ F5：约 1.0s 首次渲染在尾部，1.40s 恢复到 scrollTop 2646、同一行 top −14px、`followingTail=false`，此后保持；滚到最早的第 1 轮历史（刷新前窗口 447 行、scrollTop 750）→ F5：先尾部，约 2.2s `loadThrough` 补齐同为 447 行的历史窗口，2.5s 恢复到 `14:assistant-step1:5`、top −567px、scrollTop 750、非尾随并保持；在尾部刷新保持尾部（`saved={}`）；同浏览器另开标签打开同一会话停在尾部，不影响 A 的中间位置，A 刷新后仍回中间、B 仍在尾部；打开 MCP 面板再点回同一会话仍停在中间；刷新恢复中（1.28s）真实滚轮后停在新位置、不跳回旧锚点且新位置成为记忆。多标签（同一 Chrome，三个 tab A/B/C 共享 localStorage）：A 选「上下文洞察」并收起侧栏（官方 localStorage 写 0）；新开 B 选「MCP」，B 收起再展开（官方写 280）；各自刷新：B 保持 MCP+展开，A 仍保持 上下文洞察+收起（尽管官方共享值已被 B 写成 280）；A 手动展开再刷新保持展开；B 再次收起并刷新保持收起，此时 A 刷新仍保持展开（官方共享值为 0 也不影响 A）；新开 C 时官方值为 0，C 仍是会话页+展开。全程无 page-memory 告警，三标签各自的面板和侧栏状态互不混淆。

## 已知边界

- 只记 `main` 槽的全局页面；会话内部的 Chat / 轨迹 / 记忆 / 上下文等 tab、右栏标签页、弹窗和设置面板不归它管（会话视图的选择由官方会话状态自行持久化）。
- 不跨新标签页或浏览器重启记忆；需要“打开 Web 就固定进某个页面”时属于另一类需求（可参考 `dsh-workbase` 的「启动打开首页」，但那只在桌面壳里生效）。
- 判断启动完成依赖 `sessions.list.phase === 'ready'` 与 `workspaces.list.phase === 'ready'`，以及任一 session 的 `retainedBy.mainView > 0`（主视图已保留会话）；列表都就绪但 600ms 内仍无主视图（空 profile 或 Host RPC 慢）时按回退定时器 settle。这是当前 DSH 0.3.0-rc.4 的公开快照字段，宿主未来若改动需同步适配。
- 启动完成信号以当前浏览器页面的这一次 boot 为准；不是跨刷新持久化。
- 侧栏记忆依赖 AppFrame 渲染的 `data-sidebar-collapsed` 属性与官方 `SIDEBAR_AUTO_COLLAPSE = 1024` 断点；如果宿主以后改属性名或断点，需要同步适配。
- 会话滚动记忆依赖官方 `ui-chat` 的 `data-chat-anchor-key` / `data-chat-turn` / `data-chat-flow-kind` / `data-chat-following-tail` / `data-chat-flow` / `data-conversation-scroll` / `data-conversation-session` 等 DOM 标记、`onScrollEnd` 对合成 `scrollend` 的采样，以及 `session.projections.faceOf('turnOutline')` 与 `session.loadThrough(seq)`；宿主升级若改变这些需同步适配。
- 恢复时中途会先看到官方默认的尾部（实测约 0.4~0.5 秒后对齐到记忆位置；深历史在 1.0s 首次渲染尾部后约 2.5s 完成加载与对齐）；若历史分页或目标面板加载更慢，最长等 20 秒。目标 turn 行不存在或恢复超时就保持在默认尾部，不猜测原始像素偏移。
- 记忆锚点按标签页存在 sessionStorage，按会话 id 区分；同标签内切换不同会话各自记忆。新开标签页或浏览器重启不继承（复制标签页可能克隆 sessionStorage，属浏览器规范行为）。
- 如果刷新后会议话被压缩/折叠形态变化导致原锚点行不可见，会回退到同一 turn 首行（偏移 24px），视觉位置可能与刷新前略有差异。
- 侧栏记录的是「用户在宽屏布局下的明确选择」；窄屏（<1024）由官方按视口自动收起/展开，不记作个人选择。若你在窄屏下手动展开，这属于官方 `narrowExpanded` 临时状态，刷新后不保留（官方本来也不保留）。
- `sessionStorage` 是按源隔离的；同一浏览器不同 DSH 地址/端口是各自独立的。
- 侧栏宽度偏好是官方按源共享的：若本标签页记忆为「收起」，刷新恢复时会经官方 `toggleSidebar()` 把共享宽度写成 0；其它标签页若曾把侧栏拖到自定义宽度，它们下次刷新会被官方还原为默认宽度（官方本来就会把 0 还原）。收起/展开的选择本身仍按标签页独立。
- 在窄窗口（<1024）刷新时侧栏本来就被官方自动收起，插件不会再切换；此时把窗口拉宽，官方按默认宽度展开，插件会把这次展开记为本标签页的新选择。
- 只兼容 `?session=` 深链与面板记忆同时存在的情况；URL 带 `?workspace=` 时，工作区打开是异步的，它完成的 `selectPanel(null)` 会晚于面板恢复并把本标签页的面板记忆清掉（页面停在该工作区的会话页）。

## 许可证

MIT

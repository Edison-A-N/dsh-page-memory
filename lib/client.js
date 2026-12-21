// dsh-page-memory — remember which global main panel this browser tab is on,
// and restore it after a full page reload.
//
// DSH's ui-layout keeps `activePanelId` in a memory-only store: `null` selects
// the Conversation, and only column widths are persisted. A whole-page reload
// recreates the store at `null`, so a Workbench / market / any other main
// panel is lost on refresh. The layout service already publishes the current
// selection (`ctx.layout.panelInfo`) and accepts `selectPanel(id)` once the
// target panel is registered, so this plugin bridges the gap entirely in the
// browser: it records the selected panel id in this tab's sessionStorage and
// re-selects it on the next load.
//
// Why boot readiness is observed instead of restoring immediately: during a
// reload DSH also restores the current Workspace and Session. Some paths call
// `layout.selectPanel(null)` while doing so — most visibly dsh-deeplink, which
// opens `?session=` via `uiWorkspace.openSession` and ends in
// `replaceMain(..., 'reveal') -> selectPanel(null)` after this plugin's own
// apply has already run. Restoring only after the session/workspace lists are
// ready and a mainView is retained (or a short fallback after both lists are
// ready) puts our selection after those startup navigations. From then on a
// `null` selection is a real navigation (Conversation, a Session row, a
// notification, a settings change) and clears the remembered id.
//
// Scope: one browser tab (sessionStorage survives F5 / reload / navigating
// back to the app in the same tab; a fresh tab starts on Conversation, while
// browser-cloned tabs may inherit sessionStorage per the Web Storage spec).
// Only global main panels (the keyed `main` slot) are tracked; Conversation is
// the absence of one and clears the remembered id.
//
// Sidebar collapsed state is ALSO remembered per tab, in this tab's
// sessionStorage — never in the official `dsh.layout.widths` localStorage key.
// That key is shared by every tab on the origin: one tab collapsing writes
// `sidebar: 0`, another tab collapsing and re-expanding writes 280, and reading
// it on reload made tabs overwrite each other's layout. Instead this plugin
// records this tab's own explicit toggles from the `data-sidebar-collapsed`
// attribute AppFrame renders, and re-collapses on reload only when THIS tab
// previously chose collapsed.
//
// Inside a Conversation, official ui-chat keeps each Session's reading anchor
// in a module-local `Map<SessionId, ChatScrollPosition>` (anchorKey +
// anchorTop) and drops it on reload; with no saved position its restore path
// calls followTail(), which is why a long transcript always comes back at the
// bottom. This plugin remembers the active transcript's top visible top-level
// row (data-chat-anchor-key + offset) per Session in this tab's sessionStorage,
// and on the next load re-aligns that row once it is rendered. If the row
// belongs to older history outside the initially loaded window, it asks the
// Session's own `loadThrough(seq)` using the Host `turnOutline` projection,
// waits for the row, scrolls it into place and tells ui-chat's viewport that
// the reader left the tail (scrollend) so later growth does not snap back.
// Positions at the tail are not stored (default behavior already follows it).

window.__ModuleLoader__.load({
  id: 'dsh-page-memory',
  factory: (require) => {
    'use strict';

    const STORAGE_KEY = 'dsh-page-memory.panel';
    /** Per-tab sidebar choice: 'collapsed' | 'expanded', in this tab's sessionStorage. */
    const SIDEBAR_KEY = 'dsh-page-memory.sidebar';
    /** Official ui-layout auto-collapse threshold (SIDEBAR_AUTO_COLLAPSE); below it a collapsed sidebar is automatic. */
    const SIDEBAR_AUTO_COLLAPSE = 1024;
    /** After boot is settled, how long to wait for a remembered panel to register. */
    const RESTORE_WAIT_MS = 15000;
    /** Fallback settle delay after both lists are ready when no mainView is retained yet. */
    const READY_FALLBACK_MS = 600;
    /** Bounded number of animation frames to wait for the AppFrame DOM to mount. */
    const SIDEBAR_MOUNT_WAIT_FRAMES = 300;
    /** Per-tab map: { [sessionId]: { anchorKey, anchorTop, scrollTop, turn } }. */
    const SCROLL_KEY = 'dsh-page-memory.scroll';
    const MAX_REMEMBERED_SESSIONS = 30;
    /** Matches official ScrollFollow's near-bottom threshold (25px). */
    const FOLLOW_THRESHOLD = 25;
    const SCROLL_IDLE_MS = 160;
    const RESTORE_MAX_MS = 20000;
    const LOG_PREFIX = '[dsh-page-memory]';

    function readSaved() {
      try {
        const value = window.sessionStorage.getItem(STORAGE_KEY);
        if (typeof value !== 'string' || value.length === 0 || value.length > 512) return null;
        // Conversation is represented by null, never by a made-up panel id.
        return value === 'conversation' ? null : value;
      } catch {
        return null;
      }
    }

    function writeSaved(id) {
      try {
        if (window.sessionStorage.getItem(STORAGE_KEY) !== id) window.sessionStorage.setItem(STORAGE_KEY, id);
      } catch {
        // Storage can be unavailable or full; tracking still works for this load.
      }
    }

    function clearSaved() {
      try {
        window.sessionStorage.removeItem(STORAGE_KEY);
      } catch {
        // See writeSaved.
      }
    }

    function readSidebarChoice() {
      try {
        const value = window.sessionStorage.getItem(SIDEBAR_KEY);
        return value === 'collapsed' || value === 'expanded' ? value : null;
      } catch {
        return null;
      }
    }

    function writeSidebarChoice(collapsed) {
      try {
        const value = collapsed ? 'collapsed' : 'expanded';
        if (window.sessionStorage.getItem(SIDEBAR_KEY) !== value) window.sessionStorage.setItem(SIDEBAR_KEY, value);
      } catch {
        // Storage unavailable: collapse still applies for this load.
      }
    }

    function frameMounted() {
      return typeof document !== 'undefined'
        && document.querySelector('[data-shell-overlay], [data-sidebar-toggle], [data-sidebar-opener]') !== null;
    }

    function sidebarCollapsedInDom() {
      return typeof document !== 'undefined' && document.querySelector('[data-sidebar-collapsed="true"]') !== null;
    }

    function readScrollEntries() {
      try {
        const raw = window.sessionStorage.getItem(SCROLL_KEY);
        if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200000) return {};
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const entries = {};
        for (const [sessionId, value] of Object.entries(parsed)) {
          if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200) continue;
          if (value === null || typeof value !== 'object') continue;
          const { anchorKey, anchorTop, scrollTop, turn } = value;
          if (typeof anchorKey !== 'string' || anchorKey.length === 0 || anchorKey.length > 512) continue;
          if (typeof anchorTop !== 'number' || !Number.isFinite(anchorTop)) continue;
          if (typeof scrollTop !== 'number' || !Number.isFinite(scrollTop) || scrollTop < 0) continue;
          if (!Number.isInteger(turn) || turn < 0) continue;
          entries[sessionId] = { anchorKey, anchorTop, scrollTop, turn };
        }
        return entries;
      } catch {
        return {};
      }
    }

    function apply(ctx) {
      const { layout, slots, sessions, workspaces } = ctx;
      let disposed = false;
      let saved = readSaved();
      const initial = layout.panelInfo.getSnapshot().activePanelId ?? null;
      // A selection already made before this plugin applied (another plugin's
      // boot choice, or installing this bundle into a live page) is authoritative.
      if (initial !== null) {
        saved = initial;
        writeSaved(initial);
      }
      // Drop a stale or malformed value left by an older plugin version instead
      // of carrying it forward indefinitely.
      if (saved === null && initial === null) clearSaved();
      // Restoring is pending only while boot holds the layout at its initial
      // Conversation state. Once resolved, `null` genuinely means "user chose
      // Conversation" and clears the saved id.
      let pending = saved !== null && initial === null;
      /** Boot's own session/workspace navigation is done; a null now is real. */
      let bootSettled = !pending;
      let settleTimer = null;
      let settleQueued = false;
      let expiryTimer = null;
      let cancelSidebarFrame = null;
      let sidebarMountAttempts = 0;
      let scrollEntries = readScrollEntries();
      let scrollObserver = null;
      let scrollScanTimer = null;
      let scrollSaveTimer = null;
      let lastChatLocation = null;

      const persistScrollEntries = () => {
        try {
          window.sessionStorage.setItem(SCROLL_KEY, JSON.stringify(scrollEntries));
        } catch {
          // Storage unavailable/full: positions are still remembered for this load only by ui-chat itself.
        }
      };
      const forgetScroll = sessionId => {
        if (!Object.prototype.hasOwnProperty.call(scrollEntries, sessionId)) return;
        delete scrollEntries[sessionId];
        persistScrollEntries();
      };
      const rememberScroll = (sessionId, entry) => {
        // Re-insert so Object.keys order tracks recency for the bounded trim.
        if (Object.prototype.hasOwnProperty.call(scrollEntries, sessionId)) delete scrollEntries[sessionId];
        scrollEntries[sessionId] = entry;
        const ids = Object.keys(scrollEntries);
        while (ids.length > MAX_REMEMBERED_SESSIONS) {
          const oldest = ids.shift();
          if (oldest !== sessionId) delete scrollEntries[oldest];
        }
        persistScrollEntries();
      };

      // The official scroller: the Conversation content marked with the
      // Session id, showing the Chat view, and currently laid out. Hidden
      // cached Session views and global main panels never qualify.
      const queryActiveChat = () => {
        if ((layout.panelInfo.getSnapshot().activePanelId ?? null) !== null) return null;
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
        const contents = document.querySelectorAll('[data-conversation-content][data-conversation-session]');
        for (const content of contents) {
          const sessionId = content.getAttribute('data-conversation-session');
          if (typeof sessionId !== 'string' || sessionId.length === 0) continue;
          const flow = content.querySelector('[data-chat-flow]');
          if (flow === null) continue;
          const scroller = flow.closest('[data-conversation-scroll]');
          if (scroller === null) continue;
          if (typeof scroller.getClientRects === 'function' && scroller.getClientRects().length === 0) continue;
          if (scroller.clientHeight <= 0 || scroller.clientWidth <= 0) continue;
          return { content, flow, scroller, sessionId };
        }
        return null;
      };

      const scrollEntriesBound = new WeakMap();

      const findAnchorRow = (flow, key) => {
        for (const row of flow.querySelectorAll('[data-chat-anchor-key]')) {
          if (row.getAttribute('data-chat-anchor-key') !== key) continue;
          if (row.closest('[hidden]') !== null) continue;
          if (row.getBoundingClientRect().height <= 0) continue;
          return row;
        }
        return null;
      };

      const topLevelRows = flow => {
        const slot = flow.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? flow;
        return [...slot.children].filter(row =>
          row.hasAttribute('data-chat-anchor-key')
          && !row.hasAttribute('hidden')
          && row.getAttribute('data-chat-flow-kind') !== 'turn-process'
          && row.getBoundingClientRect().height > 0);
      };

      // Mirror the visible top-level transcript rows a reader is looking at.
      // Returns null for the tail (nothing to save; official follow handles it).
      const captureScrollAnchor = (scroller, flow) => {
        const rect = scroller.getBoundingClientRect();
        const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (floor <= 0) return null;
        if (floor - scroller.scrollTop <= FOLLOW_THRESHOLD) return null;
        if (flow.closest('[data-chat-following-tail]') !== null) return null;
        const rows = topLevelRows(flow);
        if (rows.length === 0) return null;
        let anchor = null;
        for (const row of rows) {
          const r = row.getBoundingClientRect();
          if (r.bottom > rect.top + 1) {
            anchor = row;
            break;
          }
        }
        if (anchor === null) return null;
        const key = anchor.getAttribute('data-chat-anchor-key');
        if (typeof key !== 'string' || key.length === 0) return null;
        const turnValue = anchor.getAttribute('data-chat-turn');
        const turn = turnValue !== null && /^\d+$/.test(turnValue) ? Number(turnValue) : NaN;
        if (!Number.isSafeInteger(turn)) return null;
        const r = anchor.getBoundingClientRect();
        return {
          anchorKey: key,
          anchorTop: Math.round(r.top - rect.top),
          scrollTop: Math.round(scroller.scrollTop),
          turn,
        };
      };

      const alignRow = (scroller, row, offset) => {
        const rect = scroller.getBoundingClientRect();
        const r = row.getBoundingClientRect();
        const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const target = Math.max(0, Math.min(floor, scroller.scrollTop + (r.top - rect.top) - offset));
        if (Math.abs(scroller.scrollTop - target) > 0.5) scroller.scrollTop = target;
        return Math.abs(scroller.scrollTop - target) <= 1;
      };

      // ui-chat samples reader movement on a 500ms timer after scroll events;
      // a synthetic scrollend makes it sample now, so followingTail flips to
      // false before any streaming growth can call followTail() and override us.
      const settleAsReader = scroller => {
        try {
          if (typeof Event === 'function') scroller.dispatchEvent(new Event('scrollend'));
        } catch {
          // Native scrollend still arrives; this is only the immediate path.
        }
      };

      const cancelScrollRestore = (state, byUser) => {
        if (state === null || state.status !== 'restoring') return;
        state.status = 'done';
        if (state.cancelFrame !== null) {
          state.cancelFrame();
          state.cancelFrame = null;
        }
        state.saved = null;
        if (byUser === true) forgetScroll(state.sessionId);
      };

      const finishScrollRestore = (chat, state, ok) => {
        if (state.status !== 'restoring') return;
        state.status = 'done';
        if (state.cancelFrame !== null) {
          state.cancelFrame();
          state.cancelFrame = null;
        }
        state.saved = null;
        if (ok) settleAsReader(chat.scroller);
      };

      const beginScrollRestore = (chat, state) => {
        state.status = 'restoring';
        state.startedAt = Date.now();
        state.stable = 0;
        state.loadAttempts = 0;
        state.loadInFlight = false;
        state.lastLoadAttemptAt = undefined;
        state.fallbackRow = null;
        state.saved = scrollEntries[chat.sessionId];
        if (!state.saved) {
          state.status = 'done';
          return;
        }
        const tick = () => {
          state.cancelFrame = null;
          if (disposed || state.status !== 'restoring') return;
          const current = queryActiveChat();
          if (current === null || current.scroller !== chat.scroller || current.flow !== state.flow || current.sessionId !== state.sessionId) {
            // Session view hidden behind a global panel; stop ticking but keep
            // both the memory and a "pending" mark so the position is restored
            // when the user returns to the conversation (scanActiveChat re-arms).
            state.idleFrames = (state.idleFrames ?? 0) + 1;
            if (state.idleFrames > 600) {
              state.status = 'done';
              state.saved = null;
              state.awaitingVisibility = true;
              return;
            }
            state.cancelFrame = scheduleFrame(tick);
            return;
          }
          state.idleFrames = 0;
          if (Date.now() - state.startedAt > RESTORE_MAX_MS) {
            finishScrollRestore(chat, state, false);
            return;
          }
          const saved = state.saved;
          if (!saved) { state.status = 'done'; return; }
          let row = findAnchorRow(chat.flow, saved.anchorKey);
          let offset = saved.anchorTop;
          if (row === null) {
            // The exact row can be inside a folded group or another rendering
            // shape after reload. Fall back to the first visible top-level row
            // of the remembered Turn, aligned at the official turn-jump offset.
            const turnRows = topLevelRows(chat.flow).filter(candidate => candidate.getAttribute('data-chat-turn') === String(saved.turn));
            if (turnRows.length > 0) {
              row = turnRows[0];
              offset = 24;
              state.fallbackRow = true;
            }
          }
          if (row !== null) {
            const aligned = alignRow(chat.scroller, row, offset);
            state.stable = aligned ? state.stable + 1 : 0;
            if (state.stable >= 2) {
              finishScrollRestore(chat, state, true);
              return;
            }
            state.cancelFrame = scheduleFrame(tick);
            return;
          }
          // Anchor is outside the initially loaded window. Use the Host
          // projection (turnOutline: [{turn, seq, prompt, response}]) to find
          // the durable turn/start seq, then page older history through it.
          // While the Session is still opening (openState 'loading'), all its
          // history fields read hasMore=false and loadThrough() returns
          // immediately without doing anything. So retry on a timed loop
          // until the row appears; never treat one no-op call as final.
          if (state.loadInFlight === true) {
            state.cancelFrame = scheduleFrame(tick);
            return;
          }
          let binding;
          try {
            binding = sessions.binding(chat.sessionId);
          } catch (error) {
            binding = undefined;
          }
          const session = binding && binding.session;
          if (!session) {
            state.cancelFrame = scheduleFrame(tick);
            return;
          }
          let outline;
          try {
            const face = session.projections && typeof session.projections.faceOf === 'function'
              ? session.projections.faceOf('turnOutline') : null;
            outline = face && typeof face.getSnapshot === 'function' ? face.getSnapshot() : undefined;
          } catch (error) {
            outline = undefined;
          }
          if (!Array.isArray(outline) || outline.length === 0) {
            // Host projection still arriving: try again next frame.
            state.cancelFrame = scheduleFrame(tick);
            return;
          }
          const target = outline.find(entry => entry && entry.turn === saved.turn);
          if (target === undefined) {
            finishScrollRestore(chat, state, false);
            return;
          }
          const now = Date.now();
          if (state.lastLoadAttemptAt === undefined || now - state.lastLoadAttemptAt >= 350) {
            state.lastLoadAttemptAt = now;
            state.loadAttempts = (state.loadAttempts ?? 0) + 1;
            if (state.loadAttempts > 40 || typeof session.loadThrough !== 'function') {
              finishScrollRestore(chat, state, false);
              return;
            }
            state.loadInFlight = true;
            const attempt = state.loadAttempts;
            Promise.resolve(session.loadThrough(target.seq)).catch(error => {
              console.warn(`${LOG_PREFIX} could not load history for the remembered conversation position:`, error);
            }).finally(() => {
              if (state.loadAttempts === attempt) state.loadInFlight = false;
            });
          }
          state.cancelFrame = scheduleFrame(tick);
        };
        state.cancelFrame = scheduleFrame(tick);
      };

      const scanActiveChat = () => {
        scrollScanTimer = null;
        if (disposed) return;
        const chat = queryActiveChat();
        if (chat === null) {
          // Leaving a Conversation view (panel opened, view hidden, unmounted):
          // capture the last laid-out position before forgetting the location.
          if (lastChatLocation !== null) saveScrollNow(lastChatLocation);
          lastChatLocation = null;
          return;
        }
        if (lastChatLocation !== null && (lastChatLocation.scroller !== chat.scroller || lastChatLocation.sessionId !== chat.sessionId)) {
          saveScrollNow(lastChatLocation);
        }
        lastChatLocation = { scroller: chat.scroller, flow: chat.flow, sessionId: chat.sessionId };
        let state = scrollEntriesBound.get(chat.scroller);
        if (state === undefined || state.sessionId !== chat.sessionId || state.flow !== chat.flow) {
          state = {
            sessionId: chat.sessionId, flow: chat.flow, status: 'done',
            cancelFrame: null, stable: 0, saved: null, loadAttempts: 0, loadInFlight: false, lastLoadAttemptAt: undefined,
          };
          scrollEntriesBound.set(chat.scroller, state);
          if (Object.prototype.hasOwnProperty.call(scrollEntries, chat.sessionId)) beginScrollRestore(chat, state);
        } else if (state.status === 'done' && state.awaitingVisibility === true
          && Object.prototype.hasOwnProperty.call(scrollEntries, chat.sessionId)) {
          state.awaitingVisibility = false;
          beginScrollRestore(chat, state);
        }
      };

      const scheduleScrollScan = () => {
        if (disposed || scrollScanTimer !== null) return;
        scrollScanTimer = setTimeout(() => { scrollScanTimer = null; scanActiveChat(); }, 0);
      };

      function saveScrollNow(location) {
        if (disposed || location === null) return;
        const state = scrollEntriesBound.get(location.scroller);
        if (state === undefined || state.sessionId !== location.sessionId || state.flow !== location.flow) return;
        if (state.status !== 'done') return;
        // Only save when this scroller is still laid out; a hidden cached view
        // has zero geometry and would otherwise erase a good remembered anchor.
        if (location.scroller.getClientRects().length === 0 || location.scroller.clientHeight <= 0) return;
        // capture returns null at the tail; a remembered mid position is then
        // intentionally forgotten because the reader chose the tail again.
        const anchor = captureScrollAnchor(location.scroller, location.flow);
        if (anchor === null) forgetScroll(location.sessionId);
        else rememberScroll(location.sessionId, anchor);
      }

      const onConversationScroll = event => {
        if (disposed) return;
        const chat = queryActiveChat();
        if (chat === null || event.target !== chat.scroller) return;
        if (lastChatLocation === null || lastChatLocation.scroller !== chat.scroller || lastChatLocation.sessionId !== chat.sessionId || lastChatLocation.flow !== chat.flow) {
          scheduleScrollScan();
          return;
        }
        const state = scrollEntriesBound.get(chat.scroller);
        if (state === undefined || state.status !== 'done') return;
        if (scrollSaveTimer !== null) clearTimeout(scrollSaveTimer);
        const location = { scroller: chat.scroller, flow: chat.flow, sessionId: chat.sessionId };
        scrollSaveTimer = setTimeout(() => {
          scrollSaveTimer = null;
          saveScrollNow(location);
        }, SCROLL_IDLE_MS);
      };

      // A reader gesture cancels any in-flight automatic alignment so we never
      // fight a real wheel/touch/key gesture. (Synthetic scrollend and our own
      // scrollTop writes do not trigger these listeners.)
      const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
      // Only a gesture inside the transcript itself (wheel/touch over it, a
      // pointer press in it, or a scrolling key) counts as the reader taking
      // over. Clicking a Session row, the sidebar or any other chrome must not
      // cancel or forget this transcript's remembered position.
      const gestureInsideTranscript = event => {
        const chat = queryActiveChat();
        if (chat === null) return null;
        if (event.type === 'keydown') {
          const target = event.target !== null && typeof event.target?.closest === 'function' ? event.target : null;
          if (target !== null && target.closest('[data-composer-seat]') !== null) return null;
          return SCROLL_KEYS.has(event.key) ? chat : null;
        }
        const target = event.target;
        if (target !== null && typeof target?.closest === 'function') {
          if (target.closest('[data-composer-seat]') !== null) return null;
          // Wheel/touch/pointer anywhere over the conversation scrollport.
          if (target.closest('[data-conversation-scroll]') === chat.scroller) return chat;
        }
        return null;
      };
      const onConversationReaderIntent = event => {
        if (disposed || event == null) return;
        const chat = gestureInsideTranscript(event);
        if (chat === null) return;
        const state = scrollEntriesBound.get(chat.scroller);
        if (state !== undefined && state.status === 'restoring') {
          // The reader takes over: stop aligning, keep the memory so the next
          // reload (and the debounced save that follows their scroll) is theirs.
          cancelScrollRestore(state, false);
        }
      };

      const flushConversationScroll = () => {
        if (scrollSaveTimer !== null) {
          clearTimeout(scrollSaveTimer);
          scrollSaveTimer = null;
        }
        if (lastChatLocation !== null) saveScrollNow(lastChatLocation);
      };

      let sidebarChoice = readSidebarChoice();
      let sidebarObserver = null;

      const scheduleFrame = fn => {
        if (typeof window.requestAnimationFrame === 'function') {
          const id = window.requestAnimationFrame(fn);
          return () => {
            if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id);
          };
        }
        const id = setTimeout(fn, 0);
        return () => clearTimeout(id);
      };

      // Record THIS tab's explicit wide-layout sidebar toggles from the state
      // AppFrame actually renders. Official ui-layout persists the raw width in
      // the origin-shared `dsh.layout.widths`, so it cannot tell two tabs
      // apart; the per-tab sessionStorage value above can. While the viewport
      // is narrow (<1024) AppFrame auto-collapses regardless of the user's wide
      // preference, so snapshot changes there are not recorded.
      const onSidebarAttributeChange = () => {
        if (disposed) return;
        if (!(typeof window.innerWidth === 'number' && window.innerWidth >= SIDEBAR_AUTO_COLLAPSE)) return;
        const collapsed = sidebarCollapsedInDom();
        sidebarChoice = collapsed ? 'collapsed' : 'expanded';
        writeSidebarChoice(collapsed);
      };

      // Restore the left sidebar's collapsed state for this tab. Official
      // restoreWidths() turns a saved 0 back into the default width on every
      // reload, so a collapsed sidebar comes back expanded. Re-apply only this
      // tab's own 'collapsed' choice, after AppFrame has mounted and only when
      // it is currently showing an expanded sidebar: narrow viewports already
      // auto-collapse, and expanded is already the default. No DOM polling
      // beyond the mount wait; after boot the observer above records toggles
      // in this tab's sessionStorage for the next reload.
      const restoreCollapsedSidebar = () => {
        cancelSidebarFrame = null;
        if (disposed) return;
        if (sidebarChoice !== 'collapsed') return; // this tab's last choice was open, or no choice yet
        if (sidebarCollapsedInDom()) return; // already collapsed (including narrow auto-collapse)
        if (!frameMounted()) {
          if (sidebarMountAttempts++ < SIDEBAR_MOUNT_WAIT_FRAMES) {
            cancelSidebarFrame = scheduleFrame(restoreCollapsedSidebar);
          }
          return;
        }
        try {
          layout.toggleSidebar();
        } catch (error) {
          console.warn(`${LOG_PREFIX} could not restore the collapsed sidebar:`, error);
        }
      };

      const hasPanel = id => slots.entries('main').some(entry => entry.options && entry.options.key === id);

      const listsReady = () => {
        const sessionList = sessions?.list?.getSnapshot?.();
        const workspaceList = workspaces?.list?.getSnapshot?.();
        return sessionList?.phase === 'ready' && workspaceList?.phase === 'ready';
      };
      const hasMainView = () => {
        const sessionList = sessions?.list?.getSnapshot?.();
        const byId = sessionList?.byId ?? {};
        return Object.values(byId).some(row => ((row?.retainedBy?.mainView ?? 0) > 0));
      };

      const cancelTimers = () => {
        if (settleTimer !== null) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        settleQueued = false;
        if (expiryTimer !== null) {
          clearTimeout(expiryTimer);
          expiryTimer = null;
        }
      };
      const cancelPending = () => {
        pending = false;
        bootSettled = true;
        cancelTimers();
      };

      let trying = false;
      const tryRestore = () => {
        if (disposed || !pending || trying || saved === null) return;
        if (!bootSettled) return; // boot's own session restoration is still allowed to run
        if (!hasPanel(saved)) return; // wait for the panel's plugin to register
        trying = true;
        try {
          const target = saved;
          layout.selectPanel(target);
          if (layout.panelInfo.getSnapshot().activePanelId === target) cancelPending();
        } catch (error) {
          // A panel that vanished between the registry check and the call must
          // not break boot; keep waiting for a later registration change.
          console.warn(`${LOG_PREFIX} could not restore main panel "${saved}":`, error);
        } finally {
          trying = false;
        }
      };

      const settleBoot = () => {
        if (!settleQueued && settleTimer === null) return;
        settleQueued = false;
        settleTimer = null;
        if (disposed || !pending || bootSettled) return;
        bootSettled = true;
        tryRestore();
        if (!pending || disposed) return;
        // Target registered late (or never). A gesture after settle cancels the
        // pending restore; this bound only forgets a panel that never appears.
        if (expiryTimer === null) {
          expiryTimer = setTimeout(() => {
            expiryTimer = null;
            if (disposed || !pending) return;
            pending = false;
            saved = null;
            clearSaved();
          }, RESTORE_WAIT_MS);
        }
      };

      const queueSettle = () => {
        if (settleQueued || disposed || !pending || bootSettled) return;
        settleQueued = true;
        // Leave the list store's notification turn before selecting a panel.
        queueMicrotask(settleBoot);
      };

      const reconcileBoot = () => {
        if (disposed || !pending || bootSettled) return;
        if (!listsReady()) return;
        // Both lists ready means plugins such as dsh-deeplink have run their
        // openSession (or are finishing it in this same notification turn).
        // Once a mainView is retained, boot's default restore has committed;
        // a microtask lets the remaining synchronous listeners (and any
        // reveal -> selectPanel(null) from them) finish before we select.
        // When no session is retained yet (empty profile or slower workspace
        // RPC), the fallback gives the default restore a moment first.
        if (hasMainView()) {
          if (settleTimer !== null) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
          queueSettle();
          return;
        }
        if (settleTimer !== null || settleQueued) return;
        settleTimer = setTimeout(settleBoot, READY_FALLBACK_MS);
      };

      const onPanelChange = () => {
        if (disposed) return;
        const current = layout.panelInfo.getSnapshot().activePanelId ?? null;
        // Leaving the Conversation for a global panel: flush the reader
        // position while the transcript DOM is still laid out. Coming back is
        // NOT a flush point — the transcript re-renders at the official tail
        // first, and saving there would erase the position we are about to
        // restore; scanActiveChat re-arms the restore instead.
        if (current !== null) flushConversationScroll();
        else lastChatLocation = null;
        if (pending) {
          if (current === null) return; // boot noise; keep waiting for bootSettled
          // Another panel became active first (another plugin's boot choice or
          // a deliberate navigation). Respect what is actually on screen.
          cancelPending();
          if (current !== saved) {
            saved = current;
            writeSaved(current);
          }
          return;
        }
        if (current === null) {
          saved = null;
          clearSaved();
        } else if (current !== saved) {
          saved = current;
          writeSaved(current);
        }
      };

      // Once the app's lists are ready a pointer/key gesture means the user is
      // driving the visible page. If boot has not restored the panel yet, a
      // click on a Session / New Session / Conversation wins: stop waiting and
      // forget the old panel instead of letting a late registration steal the
      // page back. After boot settled, the wait only continues for a panel
      // whose plugin has not registered yet; any interaction ends that wait.
      // Gestures while the lists are still loading are not intent.
      const onUserGesture = () => {
        if (disposed || !pending) return;
        if (!bootSettled && !listsReady()) return;
        cancelPending();
        saved = null;
        clearSaved();
      };

      ctx.effect(() => {
        window.addEventListener('pointerdown', onUserGesture, true);
        window.addEventListener('keydown', onUserGesture, true);
        window.addEventListener('pointerdown', onConversationReaderIntent, true);
        window.addEventListener('keydown', onConversationReaderIntent, true);
        window.addEventListener('wheel', onConversationReaderIntent, true);
        window.addEventListener('touchstart', onConversationReaderIntent, true);
        window.addEventListener('scroll', onConversationScroll, true);
        window.addEventListener('pagehide', flushConversationScroll);
        const offPanel = layout.panelInfo.subscribe(onPanelChange);
        const offSlots = slots.subscribe('main', tryRestore);
        const onSessionsChange = () => { reconcileBoot(); scheduleScrollScan(); };
        const offSessions = sessions.list.subscribe(onSessionsChange);
        const offWorkspaces = workspaces.list.subscribe(reconcileBoot);
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
          sidebarObserver = new MutationObserver(onSidebarAttributeChange);
          sidebarObserver.observe(document.documentElement, {
            subtree: true,
            attributes: true,
            attributeFilter: ['data-sidebar-collapsed'],
          });
        }
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
          scrollObserver = new MutationObserver(scheduleScrollScan);
          scrollObserver.observe(document.body, { childList: true, subtree: true });
        }
        if (sidebarChoice === 'collapsed') cancelSidebarFrame = scheduleFrame(restoreCollapsedSidebar);
        tryRestore();
        reconcileBoot();
        scheduleScrollScan();
        return () => {
          disposed = true;
          cancelTimers();
          if (scrollScanTimer !== null) { clearTimeout(scrollScanTimer); scrollScanTimer = null; }
          if (scrollSaveTimer !== null) { clearTimeout(scrollSaveTimer); scrollSaveTimer = null; }
          if (scrollObserver !== null) scrollObserver.disconnect();
          scrollObserver = null;
          if (cancelSidebarFrame !== null) cancelSidebarFrame();
          cancelSidebarFrame = null;
          if (sidebarObserver !== null) sidebarObserver.disconnect();
          sidebarObserver = null;
          window.removeEventListener('pointerdown', onUserGesture, true);
          window.removeEventListener('keydown', onUserGesture, true);
          window.removeEventListener('pointerdown', onConversationReaderIntent, true);
          window.removeEventListener('keydown', onConversationReaderIntent, true);
          window.removeEventListener('wheel', onConversationReaderIntent, true);
          window.removeEventListener('touchstart', onConversationReaderIntent, true);
          window.removeEventListener('scroll', onConversationScroll, true);
          window.removeEventListener('pagehide', flushConversationScroll);
          offPanel();
          offSlots();
          offSessions();
          offWorkspaces();
        };
      }, 'dsh-page-memory: remember the active main panel');
    }

    return { inject: ['layout', 'slots', 'sessions', 'workspaces'], apply };
  },
});

// Exercises the shipped browser bundle (lib/client.js) through the same
// window.__ModuleLoader__ factory shape the DSH web client uses.
// Run: node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = resolve(HERE, '../lib/client.js');
const KEY = 'dsh-page-memory.panel';
const SIDEBAR_KEY = 'dsh-page-memory.sidebar';

let captured = null;
function mutableStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    api: {
      getItem: key => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => { map.set(key, String(value)); },
      removeItem: key => { map.delete(key); },
    },
  };
}

const defaultStorage = mutableStorage();
globalThis.window = {
  __ModuleLoader__: { load(def) { captured = def; } },
  sessionStorage: defaultStorage.api,
};
await import(pathToFileURL(CLIENT).href + '?test=' + Date.now());

const plugin = captured.factory(id => { throw new Error(`unexpected require: ${id}`); });

/** Minimal snapshot store with the same subscribe/publish shape as the host's. */
function snapshotStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    set(next) { state = next; for (const listener of [...listeners]) listener(); },
    listenerCount: () => listeners.size,
  };
}

// Fake MutationObserver used by the plugin to watch AppFrame's
// `data-sidebar-collapsed` attribute; each observed target is a per-tab token.
const observedTargets = new Map(); // target -> Set<{cb}>
class FakeMutationObserver {
  constructor(cb) { this.cb = cb; this.target = null; }
  observe(target) {
    this.target = target;
    if (!observedTargets.has(target)) observedTargets.set(target, new Set());
    observedTargets.get(target).add(this);
  }
  disconnect() {
    if (this.target !== null) observedTargets.get(this.target)?.delete(this);
    this.target = null;
  }
}
globalThis.MutationObserver = FakeMutationObserver;
function notifyAttribute(target) {
  for (const observer of [...(observedTargets.get(target) ?? [])]) observer.cb([{ type: 'attributes', attributeName: 'data-sidebar-collapsed' }]);
}

function harness({
  registered = [], active = null, stored = null, storage = null,
  sessionPhase = 'ready', workspacePhase = 'ready', mainView = true,
  sidebarCollapsed = false, framePresent = true, viewportWidth = 1440,
  rafMissing = false, localStorageThrows = false, sharedLayout = null, initialScroll = null,
} = {}) {
  let store = storage;
  if (store === null) store = mutableStorage({ ...(stored === null ? {} : { [KEY]: stored }), ...(initialScroll === null ? {} : { 'dsh-page-memory.scroll': JSON.stringify(initialScroll) }) });

  // One browser tab: its own window/document/DOM/sessionStorage, sharing the
  // origin's localStorage with sibling tabs when `sharedLayout` is passed.
  const layoutStorage = sharedLayout ?? mutableStorage();
  const layoutStorageApi = localStorageThrows ? {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
    removeItem() { throw new Error('denied'); },
  } : layoutStorage.api;

  const dom = { framePresent, collapsed: sidebarCollapsed, documentElement: { tab: Symbol('tab') } };
  // Optional fake Conversation DOM (set by tests that exercise scroll memory).
  // doc.__chat = { scroller, flow, sessionId } or null.
  const doc = {
    documentElement: dom.documentElement,
    body: { nodeType: 1 },
    __chat: null,
    querySelector(selector) {
      if (selector === '[data-shell-overlay], [data-sidebar-toggle], [data-sidebar-opener]') {
        return dom.framePresent ? { nodeType: 1 } : null;
      }
      if (selector === '[data-sidebar-collapsed="true"]') {
        return dom.framePresent && dom.collapsed ? { nodeType: 1 } : null;
      }
      throw new Error(`unexpected selector: ${selector}`);
    },
    querySelectorAll(selector) {
      if (selector === '[data-conversation-content][data-conversation-session]') {
        return doc.__chat ? [doc.__chat.content] : [];
      }
      throw new Error(`unexpected selector: ${selector}`);
    },
  };
  const windowListeners = new Map();
  const win = {
    sessionStorage: store.api,
    localStorage: layoutStorageApi,
    innerWidth: viewportWidth,
    addEventListener: (type, listener) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(listener);
    },
    removeEventListener: (type, listener) => { windowListeners.get(type)?.delete(listener); },
    dispatchEvent: event => { for (const listener of [...(windowListeners.get(event.type) ?? [])]) listener(event); return true; },
  };

  // Fake requestAnimationFrame: callbacks fire when the test calls flushRaf().
  const rafQueue = new Map();
  let rafSeq = 0;
  if (rafMissing) {
    delete win.requestAnimationFrame;
    delete win.cancelAnimationFrame;
  } else {
    win.requestAnimationFrame = fn => { const id = ++rafSeq; rafQueue.set(id, fn); return id; };
    win.cancelAnimationFrame = id => { rafQueue.delete(id); };
  }
  const flushRaf = () => {
    activate();
    for (const [id, fn] of [...rafQueue]) {
      rafQueue.delete(id);
      fn(16);
    }
  };

  const activate = () => {
    globalThis.window = win;
    globalThis.document = doc;
  };
  activate();

  // Official ui-layout persist behaviour: saveLayoutWidths writes sidebar 0
  // while collapsed and 280 when open into the origin-shared localStorage.
  const persistOfficialWidth = (collapsed) => {
    try {
      const raw = layoutStorageApi.getItem('dsh.layout.widths');
      const parsed = raw === null ? {} : JSON.parse(raw);
      parsed.sidebar = collapsed ? 0 : 280;
      layoutStorageApi.setItem('dsh.layout.widths', JSON.stringify(parsed));
    } catch { /* storage may throw in tests */ }
  };

  const entries = new Map(registered.map(id => [id, { options: { key: id } }]));
  // Real SlotCore.subscribe is microtask-batched; keep a queue we can flush.
  let slotFlushQueued = false;
  const slotListeners = new Set();
  const queueSlotNotify = () => {
    if (slotFlushQueued) return;
    slotFlushQueued = true;
    queueMicrotask(() => {
      slotFlushQueued = false;
      for (const listener of [...slotListeners]) listener();
    });
  };

  const panel = snapshotStore({ activePanelId: active });
  const selectCalls = [];
  let throwSelects = 0;
  const toggleCalls = [];
  let throwToggles = 0;
  const layout = {
    panelInfo: { getSnapshot: () => panel.getSnapshot(), subscribe: panel.subscribe },
    selectPanel(id) {
      selectCalls.push(id);
      if (throwSelects > 0) { throwSelects -= 1; throw new Error('transient registry race'); }
      if (id !== null && !entries.has(id)) throw new Error(`layout.selectPanel: main panel "${id}" is not registered`);
      panel.set({ activePanelId: id });
    },
    // LayoutController.toggleSidebar -> root action -> AppFrame attribute mutation
    // + official shared-width persistence. Only this tab's DOM changes.
    toggleSidebar() {
      activate();
      toggleCalls.push('toggle');
      if (throwToggles > 0) { throwToggles -= 1; throw new Error('transient toggle failure'); }
      dom.collapsed = !dom.collapsed;
      if (dom.framePresent) notifyAttribute(dom.documentElement);
      persistOfficialWidth(dom.collapsed);
    },
  };
  const slots = {
    entries(key) {
      if (key !== 'main') throw new Error(`unexpected slot read: ${key}`);
      return [...entries.values()];
    },
    subscribe(key, listener) {
      if (key !== 'main') throw new Error(`unexpected slot subscription: ${key}`);
      slotListeners.add(listener);
      return () => slotListeners.delete(listener);
    },
  };

  const sessionList = snapshotStore({
    phase: sessionPhase,
    byId: mainView ? { s1: { id: 's1', retainedBy: { mainView: 1 } } } : {},
  });
  const workspaceList = snapshotStore({ phase: workspacePhase, items: [] });
  const sessions = { list: { getSnapshot: () => sessionList.getSnapshot(), subscribe: sessionList.subscribe } };
  const workspaces = { list: { getSnapshot: () => workspaceList.getSnapshot(), subscribe: workspaceList.subscribe } };

  const cleanups = [];
  const ctx = {
    layout, slots, sessions, workspaces,
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {};
    },
  };
  return {
    ctx, layout, slots, sessions, workspaces, storage: store, selectCalls, toggleCalls, dom, layoutStorage, win, doc,
    activate,
    apply() { activate(); plugin.apply(ctx); return this; },
    dispose() { while (cleanups.length > 0) cleanups.pop()(); },
    registerMain(id) { entries.set(id, { options: { key: id } }); queueSlotNotify(); },
    notifyMain() { queueSlotNotify(); },
    setPanel(id) { panel.set({ activePanelId: id }); },
    setSessions(patch) { sessionList.set({ ...sessionList.getSnapshot(), ...patch }); },
    setWorkspaces(patch) { workspaceList.set({ ...workspaceList.getSnapshot(), ...patch }); },
    retainMainView() { sessionList.set({ ...sessionList.getSnapshot(), byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } }); },
    dropMainView() { sessionList.set({ ...sessionList.getSnapshot(), byId: { s1: { id: 's1', retainedBy: { mainView: 0 } } } }); },
    gesture(type = 'pointerdown') {
      for (const listener of [...(windowListeners.get(type) ?? [])]) listener({ type });
    },
    emitWindow(type, event = {}) {
      for (const listener of [...(windowListeners.get(type) ?? [])]) listener({ type, ...event });
    },
    windowListenerCount: () => [...windowListeners.values()].reduce((sum, set) => sum + set.size, 0),
    counts: () => ({ panels: panel.listenerCount(), sessions: sessionList.listenerCount(), workspaces: workspaceList.listenerCount(), slots: slotListeners.size }),
    throwNextSelects(count) { throwSelects = count; },
    throwNextToggles(count) { throwToggles = count; },
    setFramePresent(value) { dom.framePresent = value; },
    setSidebarCollapsed(value) { dom.collapsed = value; },
    flushRaf,
    rafPending: () => rafQueue.size,
  };
}

// Flush Promise jobs and one real macrotask turn (setImmediate is never mocked
// here). A zero-delay plugin timer (setTimeout(fn, 0)) runs in that turn.
const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
  // Two check-phase turns let a zero-delay timer queued during one turn run
  // in the following timers phase, then resume the test after that phase.
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
  await Promise.resolve();
};

test('loader contract: id and injected services match the manifest expectations', () => {
  assert.equal(captured.id, 'dsh-page-memory');
  assert.deepEqual(plugin.inject, ['layout', 'slots', 'sessions', 'workspaces']);
  assert.equal(typeof plugin.apply, 'function');
});

test('restores the remembered panel after boot navigation settles, and again on the next reload', async () => {
  const h = harness({ registered: ['dsh-workbase', 'other'], stored: 'dsh-workbase' }).apply();
  try {
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    assert.deepEqual(h.selectCalls, []);
    assert.equal(h.storage.map.get(KEY), 'dsh-workbase');
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'dsh-workbase');
    assert.deepEqual(h.selectCalls, ['dsh-workbase']);
    assert.equal(h.storage.map.get(KEY), 'dsh-workbase');

    h.dispose();
    const again = harness({ registered: ['dsh-workbase', 'other'], storage: h.storage }).apply();
    try {
      await tick();
      assert.equal(again.layout.panelInfo.getSnapshot().activePanelId, 'dsh-workbase');
      assert.deepEqual(again.selectCalls, ['dsh-workbase']);
    } finally { again.dispose(); }
  } finally { h.dispose(); }
});

test('waits for lists ready, then for a later selectPanel(null) from a deep link before restoring', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({
    registered: ['dsh-workbase', 'other'], stored: 'dsh-workbase',
    sessionPhase: 'pending', workspacePhase: 'pending', mainView: false,
  }).apply();
  try {
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    await tick();
    t.mock.timers.tick(1000);
    assert.deepEqual(h.selectCalls, []); // still loading lists
    h.setSessions({ phase: 'ready' });
    await tick();
    t.mock.timers.tick(1000);
    assert.deepEqual(h.selectCalls, []); // workspace list not ready
    h.setWorkspaces({ phase: 'ready' });
    // Loading finished; dsh-deeplink's openSession runs in the same ready turn:
    h.setPanel(null); // no visible change, still null; must not be treated as intent
    h.retainMainView(); // openSession retained a session for the main view
    assert.equal(h.storage.map.get(KEY), 'dsh-workbase');
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'dsh-workbase');
    assert.deepEqual(h.selectCalls, ['dsh-workbase']);
    assert.equal(h.storage.map.get(KEY), 'dsh-workbase');
  } finally { h.dispose(); }
});

test('if boot already restored a session (mainView retained) it settles immediately and restore wins after the null reveal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['alpha'], stored: 'alpha', mainView: false }).apply();
  try {
    // Simulate ui-workspace finishing its async reveal after our subscription installed.
    // Not retained yet at apply -> fallback would settle at READY_FALLBACK_MS.
    await tick();
    t.mock.timers.tick(599);
    assert.deepEqual(h.selectCalls, []);
    h.retainMainView(); // default restore retains now, before the fallback fires
    assert.deepEqual(h.selectCalls, []); // rescheduled to the next microtask, not inside the store notification
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
  } finally { h.dispose(); }
});

test('fallback settle when no session is ever retained (empty profile)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['alpha'], stored: 'alpha', mainView: false }).apply();
  try {
    await tick();
    t.mock.timers.tick(599);
    assert.deepEqual(h.selectCalls, []);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
  } finally { h.dispose(); }
});

test('automatically remembers panels; a user return to Conversation clears it', async () => {
  const h = harness({ registered: ['alpha', 'beta'] }).apply();
  try {
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    assert.deepEqual(h.selectCalls, []);
    assert.equal(h.storage.map.has(KEY), false);

    h.layout.selectPanel('alpha');
    assert.equal(h.storage.map.get(KEY), 'alpha');
    h.layout.selectPanel('beta');
    assert.equal(h.storage.map.get(KEY), 'beta');

    // Any real return to Conversation clears the memory.
    h.layout.selectPanel(null);
    assert.equal(h.storage.map.has(KEY), false);
  } finally { h.dispose(); }
});

test('a panel selected by someone else after apply becomes the remembered panel', async () => {
  const h = harness({ registered: ['alpha', 'beta'], stored: 'alpha' }).apply();
  try {
    h.layout.selectPanel('beta');
    assert.equal(h.storage.map.get(KEY), 'beta');
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'beta');
    assert.deepEqual(h.selectCalls, ['beta']);
  } finally { h.dispose(); }
});

test('a remembered panel that never registers is forgotten after the wait following boot settle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['other'], stored: 'ghost' }).apply();
  try {
    await tick();
    t.mock.timers.tick(14999);
    assert.equal(h.storage.map.get(KEY), 'ghost');
    t.mock.timers.tick(1);
    assert.equal(h.storage.map.has(KEY), false);
    h.registerMain('ghost');
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    assert.deepEqual(h.selectCalls, []);
  } finally { h.dispose(); }
});

test('a user gesture after boot cancel a pending restore, even if the target panel registers later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['other'], stored: 'ghost' }).apply();
  try {
    await tick();
    h.gesture('pointerdown'); // e.g. clicks a Session row / New Session
    h.layout.selectPanel(null);
    assert.equal(h.storage.map.has(KEY), false);
    h.selectCalls.length = 0; // the line above is the simulated user action, not a plugin call
    h.registerMain('ghost');
    await tick();
    t.mock.timers.tick(20000);
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    assert.deepEqual(h.selectCalls, []);
  } finally { h.dispose(); }
});

test('gestures while lists are still loading are not treated as intent to leave', async () => {
  const h = harness({
    registered: ['alpha'], stored: 'alpha', sessionPhase: 'pending', workspacePhase: 'pending', mainView: false,
  }).apply();
  try {
    h.gesture('pointerdown'); // user clicked while the page was still loading
    h.setSessions({ phase: 'ready' });
    h.setWorkspaces({ phase: 'ready' });
    h.retainMainView();
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
  } finally { h.dispose(); }
});

test('a user gesture after boot does not block the restore itself; the restore waits for its own completion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['alpha'], stored: 'alpha' }).apply();
  try {
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
    // Real user return to Conversation after boot works immediately.
    h.gesture('keydown');
    h.layout.selectPanel(null);
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    assert.equal(h.storage.map.has(KEY), false);
  } finally { h.dispose(); }
});

test('a slow async New Session reveal after a gesture is a real navigation and clears the memory', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['alpha'], stored: 'alpha' }).apply();
  try {
    await tick();
    t.mock.timers.tick(0);
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
    h.gesture('pointerdown'); // click New Session; host RPC takes >1.5s
    t.mock.timers.tick(3000);
    h.layout.selectPanel(null); // openWorkspaceSession -> replaceMain(...,'reveal')
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    assert.equal(h.storage.map.has(KEY), false);
    t.mock.timers.tick(100);
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
  } finally { h.dispose(); }
});

test('gestures during list loading are ignored; a same-turn deeplink reveal still restores afterwards', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({
    registered: ['alpha'], stored: 'alpha', mainView: false,
    sessionPhase: 'pending', workspacePhase: 'pending',
  }).apply();
  try {
    h.gesture('pointerdown'); // a real click while the lists are still loading
    await tick();
    t.mock.timers.tick(200);
    h.gesture('pointerdown'); // any gesture while lists aren't ready is ignored
    h.setSessions({ phase: 'ready' });
    h.setWorkspaces({ phase: 'ready' });
    // dsh-deeplink's openSession runs in this ready turn: retains a mainView,
    // then replaceMain(...,'reveal') calls selectPanel(null) in the same stack.
    h.retainMainView();
    h.setPanel(null);
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
    assert.equal(h.storage.map.get(KEY), 'alpha');
  } finally { h.dispose(); }
});

test('a throwing selectPanel is retried when the main registry changes, and still gives up after the wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => {});
  const h = harness({ registered: ['alpha'], stored: 'alpha' });
  h.throwNextSelects(1);
  h.apply();
  try {
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    assert.deepEqual(h.selectCalls, ['alpha']);
    assert.equal(h.storage.map.get(KEY), 'alpha');
    assert.equal(warn.mock.callCount(), 1);
    h.notifyMain();
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
    assert.deepEqual(h.selectCalls, ['alpha', 'alpha']);
  } finally { h.dispose(); }
});

test('a remembered panel that registers late (within the post-settle wait) is restored', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['other'], stored: 'late' }).apply();
  try {
    await tick();
    t.mock.timers.tick(10000); // 10s after boot settled, still waiting
    assert.equal(h.storage.map.get(KEY), 'late');
    h.registerMain('late');
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'late');
    assert.deepEqual(h.selectCalls, ['late']);
    assert.equal(h.storage.map.get(KEY), 'late');
  } finally { h.dispose(); }
});

test('an already-active panel when the plugin applies is recorded instead of being overwritten by saved state', async () => {
  const h = harness({ registered: ['alpha', 'beta'], stored: 'alpha', active: 'beta' }).apply();
  try {
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'beta');
    assert.deepEqual(h.selectCalls, []);
    assert.equal(h.storage.map.get(KEY), 'beta');
  } finally { h.dispose(); }
});

test('empty, oversized, conversation, and unreadable storage values are ignored', async () => {
  for (const stored of ['', 'x'.repeat(513), 'conversation']) {
    const h = harness({ registered: ['alpha'], stored }).apply();
    try {
      await tick();
      assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
      assert.deepEqual(h.selectCalls, []);
      assert.equal(h.storage.map.has(KEY), false);
    } finally { h.dispose(); }
  }

  const throwing = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
    removeItem() { throw new Error('denied'); },
  };
  const h = harness({ registered: ['alpha'], storage: { map: new Map(), api: throwing } }).apply();
  try {
    await tick();
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
    h.layout.selectPanel('alpha'); // storage writes throw, tracking still works in memory
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
    h.layout.selectPanel(null);
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
  } finally { h.dispose(); }
});

test('dispose removes listeners and timers without clearing the tab memory', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['alpha'], stored: 'ghost' }).apply();
  assert.deepEqual(h.counts(), { panels: 1, sessions: 1, workspaces: 1, slots: 1 });
  assert.equal(h.windowListenerCount(), 8);
  h.dispose();
  assert.deepEqual(h.counts(), { panels: 0, sessions: 0, workspaces: 0, slots: 0 });
  assert.equal(h.windowListenerCount(), 0);
  await tick();
  t.mock.timers.tick(60000);
  assert.equal(h.storage.map.get(KEY), 'ghost');
  h.registerMain('ghost');
  await tick();
  assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, null);
});

// --- Left sidebar collapse memory: per browser tab (sessionStorage), never the shared official key ---

const sidebarStorage = (choice) => mutableStorage(choice === null ? {} : { [SIDEBAR_KEY]: choice });

test('sidebar: a tab remembers its own collapse and restores it after reload', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = mutableStorage();
  const a = harness({ sharedLayout: shared }).apply();
  assert.equal(a.rafPending(), 0);
  a.layout.toggleSidebar(); // user clicks 收起
  assert.equal(a.dom.collapsed, true);
  assert.equal(a.storage.map.get(SIDEBAR_KEY), 'collapsed');
  assert.equal(JSON.parse(shared.map.get('dsh.layout.widths')).sidebar, 0);

  // Reload the same tab (same sessionStorage, DOM freshly rendered expanded).
  a.dispose();
  const reload = harness({ sharedLayout: shared, storage: a.storage, sidebarCollapsed: false }).apply();
  try {
    assert.equal(reload.rafPending(), 1);
    reload.flushRaf();
    assert.deepEqual(reload.toggleCalls, ['toggle']);
    assert.equal(reload.dom.collapsed, true);
    assert.equal(reload.storage.map.get(SIDEBAR_KEY), 'collapsed');
  } finally { reload.dispose(); }
});

test('sidebar: expanding after a restored collapse is remembered as open on the next reload', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = mutableStorage();
  const first = harness({ sharedLayout: shared, storage: sidebarStorage('collapsed') }).apply();
  first.flushRaf();
  assert.equal(first.dom.collapsed, true);
  first.layout.toggleSidebar(); // user clicks 展开
  assert.equal(first.dom.collapsed, false);
  assert.equal(first.storage.map.get(SIDEBAR_KEY), 'expanded');
  first.dispose();

  const reload = harness({ sharedLayout: shared, storage: first.storage, sidebarCollapsed: false }).apply();
  try {
    assert.equal(reload.rafPending(), 0);
    reload.flushRaf();
    assert.deepEqual(reload.toggleCalls, []);
    assert.equal(reload.dom.collapsed, false);
  } finally { reload.dispose(); }
});

test('sidebar: tabs in the same browser do not mix their collapsed state or choices', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = mutableStorage();
  const a = harness({ sharedLayout: shared }).apply();
  const b = harness({ sharedLayout: shared }).apply();
  try {
    // Tab A collapses: official localStorage now says sidebar 0 (shared).
    a.layout.toggleSidebar();
    assert.equal(a.dom.collapsed, true);
    assert.equal(JSON.parse(shared.map.get('dsh.layout.widths')).sidebar, 0);
    assert.equal(b.dom.collapsed, false); // B's DOM untouched
    assert.equal(b.storage.map.get(SIDEBAR_KEY), undefined); // B made no choice

    // Tab B is reloaded: it must NOT pick up A's collapse from shared storage.
    b.activate();
    const bReload = harness({ sharedLayout: shared, storage: b.storage, sidebarCollapsed: false }).apply();
    assert.equal(bReload.rafPending(), 0);
    bReload.flushRaf();
    assert.deepEqual(bReload.toggleCalls, []);
    assert.equal(bReload.dom.collapsed, false);
    bReload.dispose();

    // Tab B now collapses then expands: official shared localStorage says 280.
    b.activate();
    b.layout.toggleSidebar(); // collapse
    b.layout.toggleSidebar(); // expand
    assert.equal(b.dom.collapsed, false);
    assert.equal(b.storage.map.get(SIDEBAR_KEY), 'expanded');
    assert.equal(JSON.parse(shared.map.get('dsh.layout.widths')).sidebar, 280);
    assert.equal(a.dom.collapsed, true); // A's DOM still collapsed

    // Reload A: its own session says collapsed, so it must stay collapsed even
    // though shared official storage currently says open (280).
    a.activate();
    a.dispose();
    const aReload = harness({ sharedLayout: shared, storage: a.storage, sidebarCollapsed: false }).apply();
    try {
      assert.equal(aReload.rafPending(), 1);
      aReload.flushRaf();
      assert.deepEqual(aReload.toggleCalls, ['toggle']);
      assert.equal(aReload.dom.collapsed, true);
      assert.equal(aReload.storage.map.get(SIDEBAR_KEY), 'collapsed');
    } finally { aReload.dispose(); }
  } finally { b.dispose(); a.dispose(); }
});

test('sidebar: a brand-new tab starts expanded even when another tab left the shared official width at 0', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = mutableStorage({ 'dsh.layout.widths': JSON.stringify({ sidebar: 0, rightbar: null }) });
  const fresh = harness({ sharedLayout: shared, sidebarCollapsed: false }).apply();
  try {
    assert.equal(fresh.storage.map.get(SIDEBAR_KEY), undefined);
    assert.equal(fresh.rafPending(), 0);
    fresh.flushRaf();
    assert.deepEqual(fresh.toggleCalls, []);
    assert.equal(fresh.dom.collapsed, false);
  } finally { fresh.dispose(); }
  // Same shared official value but this tab's own earlier choice was collapsed:
  const own = harness({ sharedLayout: shared, storage: sidebarStorage('collapsed') }).apply();
  try {
    assert.equal(own.rafPending(), 1);
    own.flushRaf();
    assert.deepEqual(own.toggleCalls, ['toggle']);
    assert.equal(own.dom.collapsed, true);
  } finally { own.dispose(); }
});

test('sidebar: an expanded choice is the default and is left alone', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = mutableStorage({ 'dsh.layout.widths': JSON.stringify({ sidebar: 0, rightbar: null }) });
  for (const choice of ['expanded', null, 'bogus']) {
    const h = harness({ sharedLayout: shared, storage: sidebarStorage(choice), sidebarCollapsed: false }).apply();
    try {
      assert.equal(h.rafPending(), 0, `choice=${choice}`);
      h.flushRaf();
      assert.deepEqual(h.toggleCalls, []);
      assert.equal(h.dom.collapsed, false);
    } finally { h.dispose(); }
  }
});

test('sidebar: no toggle when the frame is already collapsed (narrow auto-collapse)', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ storage: sidebarStorage('collapsed'), sidebarCollapsed: true }).apply();
  try {
    h.flushRaf();
    assert.deepEqual(h.toggleCalls, []);
    assert.equal(h.dom.collapsed, true);
  } finally { h.dispose(); }
});

test('sidebar: narrow viewport auto-collapse is responsive and is not recorded as the tab choice', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ viewportWidth: 900, sidebarCollapsed: true }).apply();
  try {
    h.flushRaf();
    assert.deepEqual(h.toggleCalls, []);
    // AppFrame attribute mutations while narrow do not write a choice.
    notifyAttribute(h.dom.documentElement);
    assert.equal(h.storage.map.get(SIDEBAR_KEY), undefined);
    // Widening removes the auto-collapse; the observer sees an expanded wide
    // layout and records that neutral state (not a bogus 'collapsed' choice).
    h.dom.collapsed = false;
    h.win.innerWidth = 1440;
    notifyAttribute(h.dom.documentElement);
    assert.equal(h.storage.map.get(SIDEBAR_KEY), 'expanded');
    // Then a real wide-layout collapse is recorded.
    h.layout.toggleSidebar();
    assert.equal(h.storage.map.get(SIDEBAR_KEY), 'collapsed');
  } finally { h.dispose(); }
});

test('sidebar: waits for a late-mounted AppFrame, bounded by the frame budget', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ storage: sidebarStorage('collapsed'), sidebarCollapsed: false, framePresent: false }).apply();
  try {
    for (let i = 0; i < 5; i++) h.flushRaf();
    assert.deepEqual(h.toggleCalls, []);
    h.setFramePresent(true);
    h.flushRaf();
    assert.deepEqual(h.toggleCalls, ['toggle']);
    assert.equal(h.dom.collapsed, true);
  } finally { h.dispose(); }
});

test('sidebar: falls back to setTimeout when requestAnimationFrame is unavailable', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ storage: sidebarStorage('collapsed'), sidebarCollapsed: false, rafMissing: true }).apply();
  try {
    assert.deepEqual(h.toggleCalls, []);
    t.mock.timers.tick(0);
    assert.deepEqual(h.toggleCalls, ['toggle']);
    assert.equal(h.dom.collapsed, true);
  } finally { h.dispose(); }
});

test('sidebar: malformed sessionStorage choices are ignored and unreadable storage does not crash', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const raw of ['', '0', 'true', '284px', 'Collapsed']) {
    const h = harness({ storage: mutableStorage({ [SIDEBAR_KEY]: raw }), sidebarCollapsed: false }).apply();
    try {
      assert.equal(h.rafPending(), 0, `raw=${raw}`);
      h.flushRaf();
      assert.deepEqual(h.toggleCalls, []);
    } finally { h.dispose(); }
  }
  const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  const h = harness({ storage: { map: new Map(), api: throwing }, sidebarCollapsed: false, localStorageThrows: true }).apply();
  try {
    h.flushRaf();
    assert.deepEqual(h.toggleCalls, []);
    h.layout.toggleSidebar();
    assert.equal(h.dom.collapsed, true);
  } finally { h.dispose(); }
});

test('sidebar: a failed toggle does not crash boot and is not retried forever', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => {});
  const h = harness({ storage: sidebarStorage('collapsed') });
  h.throwNextToggles(1);
  h.apply();
  try {
    h.flushRaf();
    assert.deepEqual(h.toggleCalls, ['toggle']);
    assert.equal(warn.mock.callCount(), 1);
    h.flushRaf();
    assert.deepEqual(h.toggleCalls, ['toggle']);
  } finally { h.dispose(); }
});

test('sidebar: dispose cancels a pending collapse restoration and stops observing toggles', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ storage: sidebarStorage('collapsed') }).apply();
  assert.equal(h.rafPending(), 1);
  h.dispose();
  assert.equal(h.rafPending(), 0);
  h.flushRaf();
  assert.deepEqual(h.toggleCalls, []);
  assert.equal(h.dom.collapsed, false);
  // After unload, a sidebar attribute mutation is not recorded by the plugin.
  h.dom.collapsed = true;
  notifyAttribute(h.dom.documentElement);
  assert.equal(h.storage.map.get(SIDEBAR_KEY), 'collapsed'); // unchanged old value, not a new write
});

test('sidebar: collapse restoration is independent of main-panel memory', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ registered: ['alpha'], storage: mutableStorage({ [KEY]: 'alpha', [SIDEBAR_KEY]: 'collapsed' }), sidebarCollapsed: false }).apply();
  try {
    h.flushRaf();
    await tick();
    assert.equal(h.dom.collapsed, true);
    assert.equal(h.layout.panelInfo.getSnapshot().activePanelId, 'alpha');
    assert.equal(h.storage.map.get(KEY), 'alpha');
  } finally { h.dispose(); }
});

// --- Conversation scroll-position memory (official ui-chat keeps its Map in memory only) ---

const SCROLL_KEY = 'dsh-page-memory.scroll';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeChat({ sessionId = 's1', top = 0, scrollHeight = 3000, clientHeight = 800, following = false, rows = [] } = {}) {
  const scroller = {
    scrollTop: top,
    scrollHeight,
    clientHeight,
    clientWidth: 1000,
    events: [],
    getBoundingClientRect() { return { top: 100, bottom: 100 + this.clientHeight, left: 0, right: 1000, width: 1000, height: this.clientHeight }; },
    getClientRects() { return this.clientHeight > 0 ? [{ width: 1000, height: this.clientHeight }] : []; },
    dispatchEvent(event) { this.events.push(event.type); return true; },
  };
  const makeRow = ({ key, turn = 1, baseTop = 0, height = 60, kind = 'assistant-step' }) => ({
    _hidden: false,
    key,
    turn,
    baseTop,
    height,
    getAttribute(name) {
      if (name === 'data-chat-anchor-key') return key;
      if (name === 'data-chat-turn') return String(turn);
      if (name === 'data-chat-flow-kind') return kind;
      return null;
    },
    hasAttribute(name) { return name === 'data-chat-anchor-key' || name === 'data-chat-turn' || name === 'data-chat-flow-kind' || (name === 'hidden' && this._hidden); },
    closest(selector) { return selector === '[hidden]' ? (this._hidden ? this : null) : null; },
    getBoundingClientRect() {
      const top = 100 + this.baseTop - scroller.scrollTop;
      return { top, bottom: top + this.height, left: 0, right: 500, width: 500, height: this.height };
    },
    getClientRects() { return this._hidden ? [] : [{ width: 500, height: this.height }]; },
  });
  const flow = {
    rows: rows.map(makeRow),
    following,
    querySelector(selector) {
      if (selector === ':scope > [data-slot="conversation.chat.flow"]') return null;
      throw new Error(`unexpected flow query: ${selector}`);
    },
    querySelectorAll(selector) {
      if (selector === '[data-chat-anchor-key]') return this.rows.filter(row => !row._hidden);
      throw new Error(`unexpected flow queryAll: ${selector}`);
    },
    closest(selector) {
      if (selector === '[data-chat-following-tail]') return flow.following ? { tag: 'following' } : null;
      if (selector === '[data-conversation-scroll]') return scroller;
      if (selector === '[hidden]') return null;
      throw new Error(`unexpected flow closest: ${selector}`);
    },
  };
  Object.defineProperty(flow, 'children', { get: () => flow.rows });
  const content = {
    getAttribute(name) { return name === 'data-conversation-session' ? sessionId : null; },
    querySelector(selector) {
      if (selector === '[data-chat-flow]') return flow;
      throw new Error(`unexpected content query: ${selector}`);
    },
  };
  return { content, flow, scroller, sessionId, addRow: spec => { const row = makeRow(spec); flow.rows.push(row); return row; }, makeRow };
}

function withChat(h, chat) {
  h.activate();
  h.doc.__chat = chat;
  // Trigger the plugin's scheduled scan via a sessions-list notification.
  h.setSessions({ phase: 'ready' });
  return h;
}

test('scroll: remembers the top visible row and offset (not raw scrollTop) of an active conversation', async () => {
  const h = harness({ registered: ['alpha'] }).apply();
  try {
    const chat = makeChat({
      top: 600, scrollHeight: 3000, clientHeight: 800, following: false,
      rows: [
        { key: 'row-top', turn: 2, baseTop: 100, height: 400 },
        { key: 'row-anchor', turn: 3, baseTop: 650, height: 80 },
        { key: 'row-tail', turn: 4, baseTop: 2200, height: 100 },
      ],
    });
    withChat(h, chat);
    await sleep(30);
    h.flushRaf();
    h.emitWindow('scroll', { target: chat.scroller });
    await sleep(260);
    const saved = JSON.parse(h.storage.map.get(SCROLL_KEY));
    assert.deepEqual(saved.s1, { anchorKey: 'row-anchor', anchorTop: 50, scrollTop: 600, turn: 3 });
  } finally { h.dispose(); }
});

test('scroll: at the tail nothing is remembered, and scrolling back to the tail clears the old anchor', async () => {
  const h = harness().apply();
  try {
    const floor = 2200;
    const chat = makeChat({
      top: 600, scrollHeight: 3000, clientHeight: 800, following: false,
      rows: [{ key: 'row-anchor', turn: 3, baseTop: 650, height: 80 }, { key: 'row-tail', turn: 4, baseTop: 2700, height: 100 }],
    });
    withChat(h, chat);
    await sleep(30);
    h.flushRaf();
    h.emitWindow('scroll', { target: chat.scroller });
    await sleep(260);
    assert.equal(JSON.parse(h.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'row-anchor');
    // Reader scrolls all the way back to the floor: ui-chat re-enters follow-tail mode.
    chat.flow.following = true;
    chat.scroller.scrollTop = floor;
    h.emitWindow('scroll', { target: chat.scroller });
    await sleep(260);
    assert.deepEqual(JSON.parse(h.storage.map.get(SCROLL_KEY)), {});
  } finally { h.dispose(); }
});

test('scroll: after reload, a remembered mid-transcript row is aligned back to the same viewport offset and followingTail is released', async () => {
  const h = harness({ initialScroll: { s1: { anchorKey: 'row-mid', anchorTop: 40, scrollTop: 1100, turn: 5 } } }).apply();
  try {
    const chat = makeChat({
      top: 2200, scrollHeight: 3000, clientHeight: 800, following: true,
      rows: [
        { key: 'row-old', turn: 3, baseTop: 200, height: 300 },
        { key: 'row-mid', turn: 5, baseTop: 1400, height: 120 },
        { key: 'row-tail', turn: 9, baseTop: 2600, height: 300 },
      ],
    });
    withChat(h, chat);
    await sleep(30);
    h.flushRaf();
    // The anchored row sits at baseTop - scrollTop = 1400 - 2200 = -800 relative to the scroller.
    assert.equal(chat.scroller.scrollTop, 1400 - 40);
    h.flushRaf(); // second stable frame finishes the restore
    assert.equal(chat.scroller.scrollTop, 1400 - 40);
    assert.deepEqual(chat.scroller.events, ['scrollend']);
    assert.deepEqual(JSON.parse(h.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'row-mid');
    // After restore, the DOM attribute is no longer "following" (fake ui-chat updates it on scrollend).
    chat.flow.following = false;
    await sleep(260);
    assert.equal(JSON.parse(h.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'row-mid');
  } finally { h.dispose(); }
});

test('scroll: a remembered row that changed shape falls back to a visible row of the remembered Turn', async () => {
  const h = harness({ initialScroll: { s1: { anchorKey: 'gone-key', anchorTop: 40, scrollTop: 900, turn: 5 } } }).apply();
  try {
    const chat = makeChat({
      top: 2200, scrollHeight: 4200, clientHeight: 800, following: true,
      rows: [
        { key: 'row-old', turn: 3, baseTop: 200, height: 300 },
        { key: 'turn5-first-visible', turn: 5, baseTop: 1500, height: 120 },
        { key: 'row-tail', turn: 9, baseTop: 3900, height: 300 },
      ],
    });
    withChat(h, chat);
    await sleep(30);
    h.flushRaf(); h.flushRaf();
    // Official turn-jump uses a 24px top offset.
    assert.equal(chat.scroller.scrollTop, 1500 - 24);
    assert.deepEqual(chat.scroller.events, ['scrollend']);
  } finally { h.dispose(); }
});

test('scroll: far-away history is paged through loadThrough using the turnOutline seq until the anchor row is rendered', async () => {
  const h = harness({ initialScroll: { s1: { anchorKey: 'old-row', anchorTop: 30, scrollTop: 500, turn: 2 } } }).apply();
  try {
    const chat = makeChat({
      top: 2200, scrollHeight: 3000, clientHeight: 800, following: true,
      rows: [{ key: 'row-tail', turn: 47, baseTop: 2600, height: 300 }],
    });
    const loadCalls = [];
    let opened = false;
    h.sessions.binding = () => ({
      session: {
        projections: { faceOf: key => ({ getSnapshot: () => key === 'turnOutline' ? [{ turn: 1, seq: 4, prompt: '', response: '' }, { turn: 2, seq: 12, prompt: '', response: '' }, { turn: 47, seq: 900, prompt: '', response: '' }] : undefined }) },
        loadThrough(seq) {
          loadCalls.push(seq);
          if (!opened) return Promise.resolve(); // Session still opening: official no-op
          chat.flow.rows.unshift(chat.makeRow({ key: 'older-row', turn: 1, baseTop: 300, height: 200 }), chat.makeRow({ key: 'old-row', turn: 2, baseTop: 900, height: 150 }));
          return Promise.resolve();
        },
      },
    });
    withChat(h, chat);
    await sleep(30);
    h.flushRaf(); // first tick: projection is ready, ask to load seq 12
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(loadCalls, [12]);
    assert.deepEqual(chat.scroller.events, []); // no-op load did not align anything, and did not give up
    opened = true;
    await sleep(380); // retry interval elapses
    h.flushRaf(); // retry: loads the older rows
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(loadCalls, [12, 12]);
    h.flushRaf(); // anchor now exists: align to 900 - 30
    assert.equal(chat.scroller.scrollTop, 900 - 30);
    h.flushRaf(); // second stable frame finishes
    assert.deepEqual(chat.scroller.events, ['scrollend']);
  } finally { h.dispose(); }
});

test('scroll: a reader gesture inside the transcript cancels alignment but keeps the memory', async () => {
  const h = harness({ initialScroll: { s1: { anchorKey: 'row-mid', anchorTop: 40, scrollTop: 1100, turn: 5 } } }).apply();
  try {
    const chat = makeChat({
      top: 2200, scrollHeight: 3000, clientHeight: 800, following: true,
      rows: [{ key: 'row-mid', turn: 5, baseTop: 1400, height: 120 }, { key: 'row-tail', turn: 9, baseTop: 2600, height: 300 }],
    });
    // The scroller answers closest() for events that originate inside it.
    chat.scroller.closest = selector => (selector === '[data-conversation-scroll]' || selector === '[data-composer-seat]') ? (selector === '[data-conversation-scroll]' ? chat.scroller : null) : null;
    withChat(h, chat);
    await sleep(30);
    h.emitWindow('wheel', { target: chat.scroller });
    h.flushRaf();
    assert.equal(chat.scroller.scrollTop, 2200); // alignment cancelled
    assert.deepEqual(chat.scroller.events, []);
    assert.equal(JSON.parse(h.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'row-mid'); // memory kept
  } finally { h.dispose(); }
});

test('scroll: a click outside the transcript (e.g. another Session row) neither cancels nor forgets', async () => {
  const h = harness({ initialScroll: { s1: { anchorKey: 'row-mid', anchorTop: 40, scrollTop: 1100, turn: 5 } } }).apply();
  try {
    const chat = makeChat({
      top: 2200, scrollHeight: 3000, clientHeight: 800, following: true,
      rows: [{ key: 'row-mid', turn: 5, baseTop: 1400, height: 120 }],
    });
    chat.scroller.closest = selector => (selector === '[data-conversation-scroll]' ? chat.scroller : null);
    withChat(h, chat);
    await sleep(30);
    const outside = { closest: () => null };
    h.emitWindow('pointerdown', { target: outside });
    h.flushRaf();
    assert.equal(chat.scroller.scrollTop, 1400 - 40); // restore went ahead
    h.flushRaf();
    assert.deepEqual(chat.scroller.events, ['scrollend']);
    assert.equal(JSON.parse(h.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'row-mid');
  } finally { h.dispose(); }
});

test('scroll: when a global panel hides the transcript past the idle budget, the position is restored on returning to the conversation', async () => {
  const h = harness({ initialScroll: { s1: { anchorKey: 'row-mid', anchorTop: 40, scrollTop: 1100, turn: 5 } } }).apply();
  try {
    const chat = makeChat({
      top: 2200, scrollHeight: 3000, clientHeight: 800, following: true,
      rows: [{ key: 'row-mid', turn: 5, baseTop: 1400, height: 120 }],
    });
    withChat(h, chat);
    await sleep(30);
    // The transcript goes hidden (a global panel took the main slot) before the first frame.
    h.setPanel('alpha'); // another plugin's selection hides the transcript
    h.doc.__chat = null; // not laid out any more
    for (let i = 0; i < 602; i++) h.flushRaf();
    assert.equal(chat.scroller.scrollTop, 2200); // nothing aligned while hidden
    assert.equal(JSON.parse(h.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'row-mid'); // memory intact
    // User returns to the conversation: the view is laid out again and scanned.
    h.setPanel(null);
    withChat(h, chat);
    await sleep(30);
    h.flushRaf(); h.flushRaf();
    assert.equal(chat.scroller.scrollTop, 1400 - 40);
    assert.deepEqual(chat.scroller.events, ['scrollend']);
  } finally { h.dispose(); }
});

test('scroll: positions are per tab in sessionStorage and do not touch shared localStorage or another tab', async () => {
  const shared = mutableStorage();
  // Node tests share one global window; browser tabs are separate realms. Run
  // tab A's lifetime, dispose it, then tab B with its own sessionStorage.
  const a = harness({ sharedLayout: shared }).apply();
  const chatA = makeChat({ top: 600, scrollHeight: 3000, clientHeight: 800, rows: [{ key: 'a-row', turn: 2, baseTop: 650, height: 80 }] });
  withChat(a, chatA);
  a.flushRaf();
  await sleep(30);
  a.activate();
  a.emitWindow('scroll', { target: chatA.scroller });
  await sleep(260);
  assert.equal(JSON.parse(a.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'a-row');
  const storedA = new Map(a.storage.map);
  a.dispose();

  const b = harness({ sharedLayout: shared }).apply();
  try {
    // A fresh tab starts with empty sessionStorage.
    assert.equal(b.storage.map.has(SCROLL_KEY), false);
    const chatB = makeChat({ top: 900, scrollHeight: 3000, clientHeight: 800, rows: [{ key: 'b-row', turn: 4, baseTop: 980, height: 80 }] });
    withChat(b, chatB);
    b.flushRaf();
    await sleep(30);
    b.activate();
    b.emitWindow('scroll', { target: chatB.scroller });
    await sleep(260);
    assert.equal(JSON.parse(b.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'b-row');
    // Tab A's own memory is untouched by B.
    assert.deepEqual(a.storage.map, storedA);
    assert.equal(JSON.parse(a.storage.map.get(SCROLL_KEY)).s1.anchorKey, 'a-row');
    assert.equal(shared.map.has(SCROLL_KEY), false); // never in the origin-shared localStorage
  } finally { b.dispose(); }
});

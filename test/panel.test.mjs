/**
 * Integration checks against the *shipped* bundle (`lib/client.js`), not the sources: the
 * bundle is what DSH loads, and it owns the only live copies of i18n, actions and geometry.
 *
 * jsdom performs no layout, so `getBoundingClientRect` is answered from a table keyed by the
 * same class names the real 0.2.1 shell produces; the host API is recorded through `fetch`.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const BUNDLE = join(here, '..', 'lib', 'client.js');
const PKG = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));

const WORKSPACE = 'ws_one';
const TOPIC = 'tp_one';
const API = '/dsh-better-workspace/api';

/**
 * Routes a test does not care about still have to answer: the picker glyphs moved off `/state`
 * onto their own cached route, so without this the create/edit dialogs would render only the
 * "no marker" swatch.
 */
const DEFAULT_RESPONSES = {
  [`${API}/emojis?v=${encodeURIComponent(PKG.version)}`]: () => ({ ok: true, result: { emojis: ['\u{1F4C1}', '\u{1F4A1}', '\u{1F3A8}', '\u{1F680}'] } }),
  // The stock open-in-app catalog (document-relative, not this plugin's API prefix).
  'open-in-app/apps': () => ({ apps: ['explorer'] }),
};

let dom;
let window;
let document;
let container;
let root;
let React;
let act;
let calls;
let responseOverrides;
let sessionSource;
let sessionStatusSource;
/**
 * Which host shape the fake exposes for the session-status table: `'0.2.3'` (default) serves it as
 * the `uiSession.sessionStatus` service and makes the nested `uiSession.sessionStatus` read throw;
 * `'legacy'` serves the 0.2.2 shape, where it was a plain member of `uiSession`.
 */
let sessionStatusHost = '0.2.3';
let workspaceSource;
let environmentSource;
let editProjectImpl;
let searchStreamImpl;
let disposers;
/** Per-test override for `archiveSession`, so the "needs a stop" path can be exercised. */
let archiveImpl;
let startSessionImpl;
let startSessionCalls = 0;
let startSessionArgs = [];
let forkSessionImpl;
let forkSessionCalls = [];
let forkSessionOptions;
/**
 * The panel observes the host's own fork command (`client/fork-hook.js`), because DSH 0.2.1-rc.3
 * stopped stamping a fork with its source. `hostSessions` is the service instance the panel
 * resolved, so a test can invoke the wrapped `fork` exactly as the stock shortcut or the chat
 * branch would; `forkHostCalls` records what reached it.
 */
let hostSessions;
let forkHostCalls = [];
let forkHostChildId = 'ses_stock_fork';
let openSessionCalls = 0;
let toggleSidebarCalls = 0;
let workspaceRenameCalls = [];
/** `sessions.using` calls: `[sessionId, source]`, and the titles the host rename stub received. */
let sessionRenameCalls = [];
let sessionRenameTitles = [];
let workspaceDeleteCalls = [];
let workspaceCreateCalls = [];
let pickDirectoryCalls = 0;
let sessionRefreshCalls = 0;
/** Per-test override for `pinSession`, so a click can move the host's pin set. */
let pinImpl;
/** Optional `remoteAccess` stand-in; absent means "no access service, everything allowed". */
let remoteAccessImpl = null;
/** Global scheduled-task catalog the fake Remote face answers with. */
let scheduleCatalog;
let scheduleReaders;
/** Live `schedule/changed` listeners; the schedule store releases them while paused. */
let scheduleSubscribers;

function makeSessions(count, offset = 0) {
  const byId = {};
  const ids = [];
  for (let index = 0; index < count; index++) {
    const id = `ses_${index + offset}`;
    ids.push(id);
    byId[id] = { id, displayTitle: `会话 ${index + offset}`, cwd: 'D:/work/one', updatedAt: 1_700_000_000_000 + index, blank: false };
  }
  return { ids, byId, current: ids[0], phase: 'ready' };
}

function stateResult() {
  return {
    ok: true,
    result: {
      enabled: true,
      deleteAvailable: true,
      revision: 4,
      updatedAt: 1,
      readOnly: false,
      warning: null,
      workspaces: {
        [WORKSPACE]: {
          topics: [
            { id: 'tp_default', name: '默认分组', emoji: '', order: -1, createdAt: 0, system: true },
            { id: TOPIC, name: '设计', emoji: '\u{1F4A1}', order: 0, createdAt: 1 },
          ],
          assignments: { ses_0: TOPIC },
        },
      },
    },
  };
}

function makeSource(value) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      value = next;
      listeners.forEach((listener) => listener(next));
    },
    /** Live subscriber count — the only way to observe a suspended `useSnapshot`. */
    listenerCount: () => listeners.size,
  };
}

/** The fake class-name → rect table; a test can add the shell pieces it needs. */
let layoutRects;

function installFakeLayout() {
  layoutRects = new Map([
    ['BynINW_frame', { x: 0, y: 0, width: 1600, height: 900 }],
    ['BynINW_sidebarCol', { x: 0, y: 0, width: 280, height: 900 }],
    ['BynINW_overlayLayer', { x: 0, y: 0, width: 1600, height: 900 }],
    ['_2H3hWW_regionArea', { x: 0, y: 200, width: 272, height: 700 }],
    ['_9lTDKa_root', { x: 0, y: 200, width: 268, height: 700 }],
    ['_9lTDKa_sectionHeader', { x: 0, y: 200, width: 268, height: 28 }],
    ['_9lTDKa_list', { x: 0, y: 230, width: 268, height: 660 }],
    ['Hqq-bq_workspaceRow', { x: 600, y: 500, width: 700, height: 28 }],
    ['Hqq-bq_workspace', { x: 608, y: 504, width: 120, height: 20 }],
  ]);
  window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    const classes = (this.className || '').toString().split(/\s+/);
    let rect = { x: 0, y: 0, width: 0, height: 0 };
    for (const name of classes) {
      if (layoutRects.has(name)) {
        rect = layoutRects.get(name);
        break;
      }
    }
    return { ...rect, top: rect.y, left: rect.x, right: rect.x + rect.width, bottom: rect.y + rect.height, toJSON: () => rect };
  };
}

function installShell() {
  const frame = document.createElement('div');
  frame.className = 'BynINW_frame';
  const col = document.createElement('div');
  col.className = 'BynINW_sidebarCol';
  const region = document.createElement('div');
  region.className = '_2H3hWW_regionArea';
  const browserRoot = document.createElement('div');
  browserRoot.className = '_9lTDKa_root';
  const header = document.createElement('div');
  header.className = '_9lTDKa_sectionHeader';
  header.textContent = '工作区';
  const list = document.createElement('div');
  list.className = '_9lTDKa_list';
  list.setAttribute('role', 'tree');
  browserRoot.append(header, list);
  region.append(browserRoot);
  col.append(region);
  const layer = document.createElement('div');
  layer.className = 'BynINW_overlayLayer';
  layer.setAttribute('data-shell-overlay', '');
  frame.append(col, layer);
  const composerRow = document.createElement('div');
  composerRow.className = 'Hqq-bq_workspaceRow';
  const picker = document.createElement('button');
  picker.className = 'Hqq-bq_workspace';
  picker.setAttribute('aria-label', '选择工作区');
  picker.textContent = 'One';
  composerRow.append(picker);
  document.body.append(frame, composerRow);
  container = document.createElement('div');
  layer.append(container);
  return { frame, region, layer };
}

function makeDataTransfer(ids, text) {
  const store = new Map();
  if (ids) store.set('application/x-dsh-topic-sessions', JSON.stringify(ids));
  if (text !== undefined) store.set('text/plain', text);
  return {
    setData: (type, value) => store.set(type, value),
    getData: (type) => store.get(type) ?? '',
    effectAllowed: '',
    dropEffect: '',
  };
}

const tick = (ms = 30) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

function find(selector, text) {
  const nodes = [...container.querySelectorAll(selector)];
  return text ? nodes.find((node) => node.textContent.includes(text)) : nodes[0];
}

function findAnywhere(selector, text) {
  const nodes = [...document.querySelectorAll(selector)];
  return text ? nodes.find((node) => node.textContent.includes(text)) : nodes[0];
}

/** Topic creation now lives in the workspace menu; the row's hover plus starts a session. */
async function openTopicCreateDialog() {
  const menu = find('.dts-row--group').querySelector('.dts-row__actions .dts-iconbtn[aria-label="更多操作"]');
  await act(async () => {
    menu.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '新建分组')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
}

/** The host icon set, as the 0.2.1 client exposes it (components take no required props). */
function primitivesStub() {
  const icon = (name) => {
    const Component = ({ className }) => React.createElement('svg', { 'data-icon': name, className });
    Component.displayName = name;
    return Component;
  };
  return {
    IconFolderOpenRegular: icon('folder-open'),
    IconFolderCloseRegular: icon('folder-close'),
    IconTriangleRightFillRegular: icon('caret'),
    IconNewChatOutlineRegular: icon('new-chat'),
    StateDot: ({ state }) => React.createElement('span', { 'data-state': state, className: 'host-state-mark' }),
  };
}

/** Loads the shipped bundle the way the DSH client loader does, and returns its exports. */
function loadBundle(onElement) {
  const source = readFileSync(BUNDLE, 'utf8');
  let definition = null;
  // Observe the rendered host elements, without depending on minified component names
  // or adding profiling hooks to the shipped bundle.
  const react = onElement ? {
    ...React,
    createElement(type, props, ...children) {
      if (typeof type === 'string' && props) onElement(type, props);
      return React.createElement(type, props, ...children);
    },
  } : React;
  // The bundle runs in the page realm: `window`/`document` come from the globals above, and
  // only `require` is handed in by the loader.
  window.__ModuleLoader__ = { load: (entry) => { definition = entry; } };
  const require = (id) => {
    if (id === 'react') return react;
    if (id === 'react-dom') return global.__reactDom;
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return global.__noIcons ? {} : primitivesStub();
    throw new Error(`unexpected require: ${id}`);
  };
  new Function('require', source)(require);
  assert.ok(definition, 'the bundle registered itself with the module loader');
  const mod = definition.factory(require);
  assert.deepEqual(Object.keys(mod).sort(), ['apply', 'inject'], 'the client half exports apply/inject');
  return mod;
}

/** Runs the plugin's `apply(ctx)` against a fake slot host and returns the mounted component. */
function applyPlugin(mod) {
  const registered = [];
  /**
   * One instance, like a Cordis service: `ctx.get('sessions')` must answer the same object every
   * time, or a test's fork would reach an unwrapped copy and never be observed.
   */
  const sessionsService = {
    list: sessionSource,
    searchStream: searchStreamImpl,
    refresh() { sessionRefreshCalls += 1; },
    /**
     * The host's own rename path (`ui-workspace/src/client/index.ts`):
     * `sessions.using(id, {source:'workspaceOperation'}, ref => ref.binding.session.rename(title))`.
     * `uiWorkspace.renameSession` deliberately does not exist on this fake, exactly like 0.2.1.
     */
    async using(sessionId, options, run) {
      sessionRenameCalls.push([sessionId, options?.source]);
      return run({
        binding: {
          session: {
            async rename(title) {
              sessionRenameTitles.push(title);
              return { ok: true, value: { title } };
            },
          },
        },
      });
    },
    /**
     * The one funnel every fork surface uses in 0.2.2 (`uiWorkspace.forkSession` → navigation →
     * `sessions.fork`; the stock shortcut and the chat branch call it directly). The panel wraps
     * this method to learn the source/child pair, so a test can play the host by calling it.
     */
    fork(options) {
      forkHostCalls.push(options);
      return Promise.resolve(forkHostChildId);
    },
  };
  const ctx = {
    effect: (run) => {
      const dispose = run();
      disposers.push(typeof dispose === 'function' ? dispose : () => {});
      return { dispose: () => {} };
    },
    get: (name) => {
      if (name === 'sessions') return sessionsService;
      /**
       * 0.2.3 promoted the status table to its own Client service, `uiSession.sessionStatus`.
       * The dotted name is read from the service store (`ctx.get`, no inject requirement), and
       * the old nested read on `uiSession` throws exactly like Cordis does when the plugin does
       * not declare `'uiSession.sessionStatus'` in its inject list. `sessionStatusHost` switches
       * this back to the 0.2.2 shape (a plain member, no separate service) for the legacy test.
       */
      if (name === 'uiSession.sessionStatus') return sessionStatusHost === 'legacy' ? undefined : sessionStatusSource;
      if (name === 'uiSession') {
        if (sessionStatusHost === 'legacy') return { sessionStatus: sessionStatusSource };
        return {
          get sessionStatus() {
            throw new Error('cannot get property "uiSession.sessionStatus" without inject');
          },
        };
      }
      if (name === 'workspaces') {
        return {
          list: workspaceSource,
          environments: environmentSource,
          async rename(workspaceId, title) {
            workspaceRenameCalls.push([workspaceId, title]);
          },
          async delete(workspaceId) {
            workspaceDeleteCalls.push(workspaceId);
          },
          async create(input) {
            workspaceCreateCalls.push(input);
          },
        };
      }
      if (name === 'uiWorkspace') {
        return {
          editProject: editProjectImpl,
          openSession() { openSessionCalls += 1; },
          startSession(workspaceId) {
            startSessionCalls += 1;
            startSessionArgs.push(workspaceId);
            return startSessionImpl ? startSessionImpl(workspaceId) : undefined;
          },
          forkSession(sessionId, onCreated, options) {
            forkSessionCalls.push(sessionId);
            forkSessionOptions = options;
            return Promise.resolve(forkSessionImpl ? forkSessionImpl(sessionId) : undefined);
          },
          archiveSession: async (id) => (archiveImpl ? archiveImpl(id) : undefined),
          unarchiveSession: async () => {},
          pinSession: async (id) => (pinImpl ? pinImpl(id) : undefined),
          unpinSession: async () => {},
          pickDirectory: async () => {
            pickDirectoryCalls += 1;
            return null;
          },
        };
      }
      if (name === 'layout') return { toggleSidebar() { toggleSidebarCalls += 1; } };
      if (name === 'remote.schedule') {
        // The namespace is its own Cordis service, exactly as the Client assembly mounts it.
        return {
          async catalog() {
            scheduleReaders += 1;
            return { ok: true, value: scheduleCatalog };
          },
        };
      }
      if (name === 'remote') {
        return {
          // The facade carries forwarded events only. Reaching for a namespace as a property
          // is a bug: Cordis throws `cannot get property "remote.schedule" without inject`.
          get schedule() {
            throw new Error('cannot get property "remote.schedule" without inject');
          },
          // The schedule plugin subscribes to this invalidation; tracked live so a test can see
          // the store release it while the panel is hidden.
          $on: (event, listener) => {
            scheduleSubscribers.add(listener);
            return () => scheduleSubscribers.delete(listener);
          },
        };
      }
      if (name === 'remoteAccess' && remoteAccessImpl) return remoteAccessImpl;
      throw new Error(`no such service: ${name}`);
    },
    slots: {
      inject: (name, factory) => {
        registered.push(factory());
      },
      register: (options, component) => ({ options, component }),
    },
  };
  mod.apply(ctx, {});
  assert.equal(registered.length, 1, 'exactly one slot entry was registered');
  const [entry] = registered;
  assert.equal(entry.options.name, 'shell.overlay');
  return { Component: entry.component, props: entry.options.inject(), sessions: sessionsService };
}

async function mount(onElement) {
  const mod = loadBundle(onElement);
  const { Component, props, sessions } = applyPlugin(mod);
  hostSessions = sessions;
  const ReactDOMClient = await import('react-dom/client');
  await act(async () => {
    root = ReactDOMClient.createRoot(container);
    root.render(React.createElement(Component, props));
  });
  await tick();
}

beforeEach(async () => {
  calls = [];
  responseOverrides = {};
  disposers = [];
  archiveImpl = null;
  pinImpl = null;
  remoteAccessImpl = null;
  environmentSource = undefined;
  editProjectImpl = undefined;
  searchStreamImpl = undefined;
  startSessionImpl = null;
  startSessionCalls = 0;
  startSessionArgs = [];
  forkSessionImpl = null;
  forkSessionCalls = [];
  forkSessionOptions = undefined;
  hostSessions = undefined;
  forkHostCalls = [];
  forkHostChildId = 'ses_stock_fork';
  openSessionCalls = 0;
  toggleSidebarCalls = 0;
  workspaceRenameCalls = [];
  sessionRenameCalls = [];
  sessionRenameTitles = [];
  workspaceDeleteCalls = [];
  workspaceCreateCalls = [];
  pickDirectoryCalls = 0;
  delete globalThis.__DSH_DIRECTORY_PICKER__;
  sessionRefreshCalls = 0;
  scheduleCatalog = [];
  scheduleReaders = 0;
  scheduleSubscribers = new Set();
  const sessionsFixture = makeSessions(3);
  sessionSource = makeSource(sessionsFixture);
  sessionStatusSource = makeSource(new Map());
  sessionStatusHost = '0.2.3';
  workspaceSource = makeSource({
    items: [{ workspaceId: WORKSPACE, path: 'D:/work/one', title: 'One', sessionIds: sessionsFixture.ids, createdAt: 1, updatedAt: 1 }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
    state: 'idle',
  });

  dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', { url: 'http://127.0.0.1:8791/', pretendToBeVisual: true });
  window = dom.window;
  document = window.document;
  global.window = window;
  global.document = document;
  // Node 24 exposes `navigator` as a getter-only global; redefine rather than assign.
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });
  global.localStorage = window.localStorage;
  global.MutationObserver = window.MutationObserver;
  global.Element = window.Element;
  global.HTMLElement = window.HTMLElement;
  global.Node = window.Node;
  global.Event = window.Event;
  global.KeyboardEvent = window.KeyboardEvent;
  global.getComputedStyle = window.getComputedStyle;
  global.requestAnimationFrame = window.requestAnimationFrame.bind(window);
  global.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
  global.IS_REACT_ACT_ENVIRONMENT = true;
  installFakeLayout();
  installShell();

  React = await import('react');
  global.__reactDom = await import('react-dom');
  // React 19 moved `act` from `react-dom/test-utils` to `react`; the host runs React 19, so the
  // harness does too. The fallback keeps an older checkout runnable.
  act = React.act ?? (await import('react-dom/test-utils')).act;

  global.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url: String(url), method: options.method ?? 'GET', body });
    const handler = responseOverrides[String(url).replace(/^\/api/, '')] ?? DEFAULT_RESPONSES[String(url)] ?? (() => ({ ok: true, result: {} }));
    const payload = await handler(body);
    return { ok: payload.ok !== false, status: payload.status ?? 200, json: async () => payload };
  };
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = null;
  // `apply()` registers plugin-scoped effects (styles, language watcher); the loader owns
  // their disposal, so the fake context has to run them or they leak into the next test.
  while (disposers.length) {
    const dispose = disposers.pop();
    await act(async () => dispose());
  }
  dom?.window?.close?.();
});

test('the bundle mounts over the workspace region and inert the native list', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const overlay = find('.dts-overlay');
  assert.ok(overlay, 'the panel mounted');
  assert.ok(document.head.querySelector(`style[data-plugin="${PKG.name}"]`), 'the loader can find the panel stylesheet');
  assert.equal(overlay.dataset.reason, 'ok');
  assert.equal(overlay.style.width, '272px', 'it covers the region width');
  assert.equal(overlay.style.top, '200px', 'it starts at the region top');
  assert.equal(overlay.getAttribute('data-dts-bars'), 'quiet', 'the panel bar starts as a pointer affordance');
  assert.equal(document.querySelector('[class*="_regionArea"]').hasAttribute('inert'), true);
  assert.equal(document.querySelector('[class*="_regionArea"]').getAttribute('aria-hidden'), 'true');
  assert.ok(find('.dts-row--topic', '设计'));
  assert.equal(container.querySelectorAll('.dts-row--session').length, 3);
  assert.ok(
    calls.some((call) => call.url.includes('/emojis?v=')),
    'the cached glyph table is versioned by the release, so a plugin upgrade cannot serve yesterday’s copy',
  );
});

test('the tree is one tab stop and its popovers are named and focused', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const tree = container.querySelector('.dts-tree[role="tree"]');
  assert.equal(tree.getAttribute('tabindex'), '0', 'the tree itself is the single tab stop');
  assert.ok(
    [...tree.querySelectorAll('[role="treeitem"]')].every((node) => node.getAttribute('tabindex') === '-1'),
    'rows are reached with the arrow keys, not one Tab per row',
  );
  assert.ok(tree.querySelector('[role="treeitem"]'), 'the tree has rows');
  // The hand-off itself (`first.focus()` from the keydown handler) is exercised in a browser;
  // jsdom's native focus implementation allocates without bound on this tree fixture, so the
  // integration test pins the tab-stop contract instead.

  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const menu = document.querySelector('.dts-pop--menu');
  assert.equal(menu.getAttribute('aria-label'), '更多操作', 'the popover has an accessible name');
  assert.ok(menu.querySelector('.dts-menu__item') === document.activeElement, 'focus moves into the menu');
});

test('the cover is clipped to the sidebar scroll viewport so the footer stays uncovered', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  assert.equal(find('.dts-overlay').style.height, '700px', 'the unclipped region is covered whole');

  // The real shell puts the panel list and the workspace section inside one scroll viewport:
  // that viewport's box is shorter than the region's own box (the region overflows it), and
  // the sidebar footer sits directly below it. Painting the raw region box covered the footer.
  const region = document.querySelector('[class*="_regionArea"]');
  const viewport = document.createElement('div');
  viewport.className = '_9lTDKa_scrollArea';
  layoutRects.set('_9lTDKa_scrollArea', { x: 0, y: 120, width: 280, height: 730 });
  await act(async () => {
    region.parentElement.insertBefore(viewport, region);
    viewport.append(region);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await tick(150);

  const overlay = find('.dts-overlay');
  assert.ok(overlay, 'the panel still covers the visible region');
  assert.equal(overlay.style.top, '200px', 'the cover still starts at the region top');
  assert.equal(overlay.style.height, '650px', 'it stops at the scroll viewport bottom (850px), not the footer (900px)');
});

test('the cover fills the sidebar viewport when the native section is shorter than it', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  // Native `.root:not(.rail)` is content-sized (`flex: none; max-height: 100cqh`). With every
  // native group collapsed the workspace region is much shorter than the sidebar viewport. The
  // panel's own tree is not content-sized — it must still get the whole available seat, or the
  // collapsed height of the stock list becomes an arbitrary cap that leaves usable space blank.
  layoutRects.set('_2H3hWW_regionArea', { x: 0, y: 200, width: 272, height: 260 });
  const region = document.querySelector('[class*="_regionArea"]');
  const viewport = document.createElement('div');
  viewport.className = '_9lTDKa_scrollArea';
  // The shell marks the one scroll viewport; the panel must extend to its bottom, not to the
  // content-sized section inside it.
  viewport.setAttribute('data-sidebar-scrollport', '');
  layoutRects.set('_9lTDKa_scrollArea', { x: 0, y: 120, width: 280, height: 730 });
  await act(async () => {
    region.parentElement.insertBefore(viewport, region);
    viewport.append(region);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await tick(150);

  const overlay = find('.dts-overlay');
  assert.ok(overlay, 'the panel still covers the region');
  assert.equal(overlay.style.top, '200px', 'it still starts at the workspace header');
  assert.equal(overlay.style.height, '650px', 'it fills the viewport down to the footer, not the short native section');
  assert.equal(overlay.style.width, '280px', 'and its right edge reaches the sidebar viewport so the native list bar is covered');

  const seat = find('.dts-scroll');
  assert.ok(seat, 'the panel keeps its own scroll seat at the stock bar position');
});

test('a native dialog rendered inside the covered region hands the region back until it closes', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const region = document.querySelector('[class*="_regionArea"]');
  assert.equal(region.hasAttribute('data-dts-covered'), true, 'the panel marks the region it owns');

  const modal = document.createElement('div');
  modal.setAttribute('aria-modal', 'true');
  await act(async () => {
    region.querySelector('[role="tree"]').append(modal);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(region.hasAttribute('inert'), false, 'the native dialog can be typed into');
  assert.equal(region.getAttribute('aria-hidden'), null, 'and is exposed to assistive tech');
  assert.equal(region.hasAttribute('data-dts-covered'), false, 'the stylesheet stops hiding it');

  await act(async () => {
    modal.remove();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(region.hasAttribute('inert'), true, 'closing the dialog restores the inert cover');
  assert.equal(region.getAttribute('aria-hidden'), 'true');
  assert.equal(region.hasAttribute('data-dts-covered'), true);
});

test('macOS desktop keeps the sidebar gradient and hides the native region instead of repainting it', async () => {
  document.documentElement.dataset.platform = 'darwin';
  let region;
  try {
    responseOverrides[`${API}/state`] = stateResult;
    await mount();
    const overlay = find('.dts-overlay');
    region = document.querySelector('[class*="_regionArea"]');
    assert.equal(getComputedStyle(overlay).backgroundColor, 'rgba(0, 0, 0, 0)', 'the cover does not paint the sidebar fill over the vibrancy');
    assert.equal(getComputedStyle(region).opacity, '0', 'the native region is hidden behind the clear cover');
  } finally {
    delete document.documentElement.dataset.platform;
  }
  assert.equal(getComputedStyle(region).opacity, '1', 'the hiding is scoped to the macOS shell');
});

test('status and locate updates only render the affected branch', async (t) => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  t.mock.method(Date, 'now', () => now);
  responseOverrides[`${API}/state`] = stateResult;
  const workspace = workspaceSource.getSnapshot();
  const extra = { workspaceId: 'ws_other', path: '/other', title: 'Other', sessionIds: [] };
  workspaceSource.set({ ...workspace, items: [...workspace.items, extra] });
  let titleReads = 0;
  const sibling = sessionSource.getSnapshot().byId.ses_2;
  const title = sibling.displayTitle;
  Object.defineProperty(sibling, 'displayTitle', { get() { titleReads++; return title; } });
  const sections = [];
  const sessions = [];
  let headers = 0;
  await mount((type, props) => {
    if (props['data-dts-motion'] === 'topic') sections.push(props['data-dts-key']);
    if (props['data-dts-motion'] === 'session') sessions.push(props['data-dts-key']);
    if (props.className?.includes('dts-row--group')) headers += 1;
  });
  assert.ok(sections.length >= 3 && headers >= 2 && sessions.length >= 3);
  assert.ok(titleReads > 0);
  titleReads = 0;
  sections.length = sessions.length = headers = 0;
  await act(async () => sessionStatusSource.set(new Map([['ses_1', { running: true }]])));
  assert.equal(titleReads, 0, 'a status publish skips title and grouping work even within the affected section');
  assert.deepEqual(sections, [`${WORKSPACE}:topic:tp_default`], 'siblings keep stable props');
  assert.deepEqual(sessions, ['ses_1']);
  assert.equal(headers, 1, 'the unrelated workspace header is skipped');
  sections.length = sessions.length = headers = 0;
  await pickHeaderMenuItem('定位当前会话');
  await tick(60);
  assert.deepEqual(sections, [`${WORKSPACE}:topic:${TOPIC}`], 'only the landing section receives the id');
  assert.deepEqual(sessions, ['ses_0']);
  assert.equal(headers, 0);
});

test('catalog refreshes redraw only changed clock counts and keep hover details live', async (t) => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  t.mock.method(Date, 'now', () => now);
  responseOverrides[`${API}/state`] = stateResult;
  const task = {
    id: 'sch_1', target: { kind: 'session', sessionId: 'ses_1' }, status: 'active',
    title: '早上', kind: 'every', everySeconds: 600, scheduledAt: new Date(Date.now() + 600_000).toISOString(),
  };
  const rendered = [];
  await mount((type, props) => {
    if (['topic', 'session'].includes(props['data-dts-motion'])) rendered.push(props['data-dts-key']);
  });
  const refresh = async (records) => {
    rendered.length = 0;
    scheduleCatalog = records;
    await act(async () => { for (const listener of scheduleSubscribers) listener(); });
    return [...rendered].sort();
  };
  const expected = ['ses_1', `${WORKSPACE}:topic:tp_default`].sort();
  assert.deepEqual(await refresh([task]), expected);
  const row = find('.dts-row--session', '会话 1');
  assert.deepEqual(await refresh([task, { ...task, id: 'sch_2' }]), expected);
  assert.equal(row.querySelector('.dts-row__schedule').getAttribute('aria-label'), '2 个自动化任务');
  assert.deepEqual(await refresh([]), expected);
  assert.equal(row.querySelector('.dts-row__schedule'), null);
  assert.deepEqual(await refresh([task]), expected);
  const renamed = { ...task, title: '更新后的任务' };
  assert.deepEqual(await refresh([renamed]), [], 'the row only displays the count');
  await act(async () => row.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, view: window })));
  await tick(520);
  assert.match(findAnywhere('.dts-tip').textContent, /更新后的任务/);
  await refresh([task]);
  assert.match(findAnywhere('.dts-tip').textContent, /早上/);
  assert.doesNotMatch(findAnywhere('.dts-tip').textContent, /更新后的任务/);
});

test('scheduled sessions keep the stock clock mark and hover task block', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  scheduleCatalog = [{
    id: 'sch_one',
    target: { kind: 'session', sessionId: 'ses_0' },
    status: 'active',
    kind: 'daily',
    title: '每天早上发送问候',
    prompt: '问候',
    time: '09:00:00.000',
    timeZone: 'Asia/Shanghai',
    scheduledAt: new Date(Date.now() + 21 * 3_600_000).toISOString(),
  }];
  await mount();
  await tick();

  assert.equal(scheduleReaders, 1, 'one catalog read serves every row');
  const marked = find('.dts-row--session', '会话 0');
  const mark = marked.querySelector('.dts-row__schedule');
  assert.ok(mark, 'the idle row shows the clock in its leading cell');
  assert.equal(mark.getAttribute('aria-label'), '1 个自动化任务');
  assert.equal(find('.dts-row--session', '会话 1').querySelector('.dts-row__schedule'), null, 'only the task session is marked');

  await act(async () => {
    marked.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, view: window }));
  });
  await tick(520);

  const tip = findAnywhere('.dts-tip');
  assert.ok(tip, 'the hover card opened');
  assert.equal(tip.querySelectorAll('.dts-tip__task').length, 1);
  assert.match(tip.textContent, /每天早上发送问候/);
  assert.match(tip.textContent, /每天 09:00（UTC\+08:00/, 'the rule keeps the host frequency copy');
  assert.match(tip.textContent, /\(21小时后\)|\(20小时后\)/, 'the distance sits in parentheses like the stock card');
});

test('a running session keeps its status dot and the hover block still lists the task', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  sessionStatusSource.set(new Map([['ses_0', { running: true }]]));
  scheduleCatalog = [{
    id: 'sch_one',
    target: { kind: 'session', sessionId: 'ses_0' },
    status: 'active',
    kind: 'every',
    title: '构建巡检',
    everySeconds: 3_600,
    scheduledAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  }];
  await mount();
  await tick();

  const row = find('.dts-row--session', '会话 0');
  assert.equal(row.querySelector('.dts-row__schedule'), null, 'live work keeps the leading cell');
  assert.ok(row.querySelector('[data-state="ongoing"]'), 'the status dot wins the cell');

  await act(async () => {
    row.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, view: window }));
  });
  await tick(520);
  const tip = findAnywhere('.dts-tip');
  assert.match(tip.textContent, /构建巡检/);
  assert.match(tip.textContent, /1小时一次/);
});

test('the status table is read from the 0.2.3 uiSession.sessionStatus service, not the guarded member', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  // The fake's `uiSession` getter throws on `.sessionStatus` exactly like Cordis does without an
  // inject entry, so a single panel render already proves which path was used: a nested read
  // would crash the slot entry instead of drawing rows.
  sessionStatusSource.set(new Map([['ses_0', { running: true }]]));
  await mount();

  assert.equal(container.querySelectorAll('.dts-row--session').length, 3, 'the panel mounted');
  assert.ok(find('.dts-row--session', '会话 0').querySelector('[data-state="ongoing"]'), 'the running dot comes from the service table');
});

test('an older host that only has the uiSession member still feeds the status table', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  sessionStatusHost = 'legacy';
  sessionStatusSource.set(new Map([['ses_0', { running: true }]]));
  await mount();

  assert.equal(container.querySelectorAll('.dts-row--session').length, 3, 'the panel mounted');
  assert.ok(find('.dts-row--session', '会话 0').querySelector('[data-state="ongoing"]'), 'the legacy member is read as the fallback');
});

test('dragging a session onto a topic files it there', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 1');
  const topicRow = find('.dts-row--topic', '设计');

  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_1']);
    row.dispatchEvent(start);
  });
  await act(async () => {
    const over = new window.Event('dragover', { bubbles: true, cancelable: true });
    over.dataTransfer = makeDataTransfer(['ses_1']);
    topicRow.dispatchEvent(over);
  });
  assert.ok(topicRow.classList.contains('is-drop-ok'), 'the topic row highlights as a valid target');

  await act(async () => {
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer(['ses_1']);
    topicRow.dispatchEvent(drop);
  });
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the drop wrote an assignment');
  assert.deepEqual(assign.body.sessionIds, ['ses_1']);
  assert.equal(assign.body.topicId, TOPIC);
  assert.equal(assign.body.workspaceId, WORKSPACE);
});

test('dropping onto the default group re-files the session there', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const unfiled = find('.dts-row--topic', '默认分组');
  assert.ok(unfiled, 'the default group renders like any other topic');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_2']);
    find('.dts-row--session', '会话 2').dispatchEvent(start);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer(['ses_2']);
    unfiled.dispatchEvent(drop);
  });
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.equal(assign.body.topicId, 'tp_default', 'the drop lands in the reserved default group');
});

test('a foreign drop payload writes nothing', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const topicRow = find('.dts-row--topic', '设计');
  await act(async () => {
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer(null, '["ses_attacker"]');
    topicRow.dispatchEvent(drop);
  });
  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'no assignment was sent for a non-session drop');
});

test('double-clicking a topic renames it inline', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/topics/update`] = () => ({ ok: true, result: { revision: 5, result: { topic: { id: TOPIC, name: '新名字' } } } });
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').dispatchEvent(new window.Event('dblclick', { bubbles: true }));
  });
  const input = find('.dts-input--inline');
  assert.ok(input, 'an inline editor replaced the label');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '新名字');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  const update = calls.find((call) => call.url.endsWith('/topics/update'));
  assert.ok(update, 'the rename reached the host');
  assert.equal(update.body.name, '新名字');
  assert.equal(update.body.topicId, TOPIC);
});

test('hovering a topic name shows the name, not the rename hint', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const rows = [...container.querySelectorAll('.dts-row--topic')];
  assert.ok(rows.length >= 2, 'both topics rendered');
  for (const row of rows) {
    const name = row.querySelector('.dts-row__text').textContent;
    assert.equal(row.querySelector('.dts-row__title').getAttribute('title'), name, `the tooltip for 「${name}」 is its name`);
  }
  assert.equal(rows.some((row) => row.getAttribute('title') === '双击分组名可直接改名'), false, 'the instructional hint is gone');
});

test('a rejected rename keeps the old label and reports the conflict', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/topics/update`] = () => ({ ok: false, error: '该工作区已有同名分组', code: 'topic-name-taken', status: 400 });
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').dispatchEvent(new window.Event('dblclick', { bubbles: true }));
  });
  const input = find('.dts-input--inline');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '设计');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await tick();
  assert.equal(find('.dts-input--inline'), undefined, 'the editor closes even when the host rejects');
  assert.ok(find('.dts-row--topic', '设计'), 'the topic keeps its old name in the tree');
});

test('long buckets render progressively and expand on demand', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const many = makeSessions(70);
  sessionSource.set(many);
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [{ workspaceId: WORKSPACE, path: 'D:/work/one', title: 'One', sessionIds: many.ids, createdAt: 1, updatedAt: 1 }] });
  await mount();
  const unfiledSection = [...container.querySelectorAll('.dts-section--topic')].find((node) => node.querySelector('.dts-row--topic')?.textContent.includes('默认分组'));
  assert.equal(unfiledSection.querySelectorAll('.dts-row--session').length, 60, 'only the first 60 rows of the long bucket mount');
  assert.equal(container.querySelectorAll('.dts-row--session').length, 61, 'plus the one row filed under the topic');
  const button = find('.dts-reveal');
  assert.ok(button, 'a reveal control appears past the limit');
  await act(async () => {
    button.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  assert.equal(container.querySelectorAll('.dts-row--session').length, 70);
});

test('selection and reveal reuse the tree, status changes reuse membership, new snapshots refresh both', async (t) => {
  // A minute tick legitimately rebuilds the tree. Keep it outside this interaction.
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  t.mock.method(Date, 'now', () => now);
  responseOverrides[`${API}/state`] = stateResult;
  const list = makeSessions(62);
  let cwdReads = 0;
  let statusReads = 0;
  let cwd = 'D:/work/one';
  // ses_61 is accounted for solely by cwd. The composer follows ses_0.
  Object.defineProperty(list.byId.ses_61, 'cwd', { get() { cwdReads += 1; return cwd; } });
  sessionSource.set(list);
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, items: [{ ...workspace.items[0], sessionIds: list.ids.slice(0, -1) }] });
  sessionStatusSource.set({ get() { statusReads += 1; } });
  await mount();
  assert.ok(statusReads > 0 && cwdReads > 0);
  statusReads = cwdReads = 0;
  await act(async () => find('.dts-header .dts-iconbtn[title="批量选择"]').click());
  await act(async () => find('.dts-reveal').click());
  assert.equal(container.querySelectorAll('.dts-row--session').length, 62);
  assert.equal(statusReads, 0, 'neither preference changes the tree projection');
  await act(async () => sessionStatusSource.set(new Map([['ses_61', { running: true }]])));
  assert.ok(find('.dts-row--group').classList.contains('has-status'));
  assert.equal(cwdReads, 0, 'status-only publishes reuse the path index');
  cwd = 'D:/another';
  await act(async () => sessionSource.set({ ...list }));
  assert.ok(cwdReads > 0, 'a new list invalidates even a reused byId map');
  assert.ok(find('.dts-row--group', '未分组').classList.contains('has-status'));
  const extra = { workspaceId: 'ws_another', title: 'Another', path: cwd, sessionIds: [] };
  await act(async () => workspaceSource.set({ ...workspace, items: [...workspaceSource.getSnapshot().items, extra] }));
  assert.equal(find('.dts-row--group', '未分组'), undefined);
  assert.ok(find('.dts-row--group', 'Another').classList.contains('has-status'));
});

test('collapsing a revealed bucket also folds its hidden selection', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const many = makeSessions(70);
  sessionSource.set(many);
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [{ workspaceId: WORKSPACE, path: 'D:/work/one', title: 'One', sessionIds: many.ids, createdAt: 1, updatedAt: 1 }] });
  await mount();
  const headerButton = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '批量选择');
  await act(async () => headerButton.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  const reveal = find('.dts-reveal');
  await act(async () => reveal.dispatchEvent(new window.Event('click', { bubbles: true })));
  const section = [...container.querySelectorAll('.dts-section--topic')].find((node) => node.textContent.includes('默认分组'));
  const selectAll = section.querySelector('.dts-row__check input');
  await act(async () => selectAll.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window })));
  await tick();
  assert.match(container.querySelector('.dts-selectbar__count').textContent, /69/);
  await act(async () => find('.dts-reveal').dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.match(container.querySelector('.dts-selectbar__count').textContent, /60/);
  await act(async () => section.querySelector('.dts-row__check input').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window })));
  await tick();
  assert.match(container.querySelector('.dts-selectbar__count').textContent, /0/);
});

test('workspace and topic menus and header checkboxes share the current reveal limit', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const list = makeSessions(65);
  sessionSource.set(list);
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, items: [{ ...workspace.items[0], sessionIds: list.ids }] });
  await mount();
  const click = async (target) => act(async () => target.click());
  const selectFrom = async (row) => {
    await click(row.querySelector('[aria-label="更多操作"]'));
    await click(findAnywhere('.dts-pop--menu .dts-menu__item', '选择此分组全部会话'));
  };
  const count = () => find('.dts-selectbar__count').textContent;
  await selectFrom(find('.dts-row--topic', '默认分组'));
  assert.equal(count(), '已选 60 个会话');
  await click(find('[title="退出选择"]'));
  await selectFrom(find('.dts-row--group'));
  assert.equal(count(), '已选 61 个会话');
  await click(find('.dts-reveal'));
  const checkbox = () => find('.dts-row--group input[type="checkbox"]');
  assert.equal(checkbox().indeterminate, true);
  await click(checkbox());
  assert.equal(count(), '已选 65 个会话');
  await click(find('.dts-reveal'));
  assert.equal(count(), '已选 61 个会话');
  assert.equal(checkbox().checked, true);
  await click(checkbox());
  assert.equal(count(), '已选 0 个会话');
  await click(checkbox());
  assert.equal(count(), '已选 61 个会话', 'an expanded scope cannot survive folding');
});

test('a session started from a topic is filed into it', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();
  const plus = find('.dts-row--topic', '设计').querySelector('.dts-row__actions .dts-iconbtn[title="在此分组下新建会话"]');
  assert.ok(plus, 'the topic row offers a direct new-session button');
  assert.equal(plus.getAttribute('aria-label'), '在「设计」下新建会话');
  assert.equal(plus.querySelector('svg').getAttribute('data-icon'), 'new-chat', 'it uses the native new-session glyph');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.deepEqual(startSessionArgs, [WORKSPACE], 'the button starts the session in the topic workspace');
  assert.equal(find('.dts-row--topic', '设计').className.includes('is-collapsed'), false, 'and leaves the row expanded');

  const before = sessionSource.getSnapshot();
  const created = { id: 'ses_new', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_new'], byId: { ...before.byId, ses_new: created }, current: 'ses_new' });
  });
  await tick();
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the new session was filed into the topic');
  assert.deepEqual(assign.body.sessionIds, ['ses_new']);
  assert.equal(assign.body.topicId, TOPIC);
});

/** Opens a row's ⋯ menu and picks the command with the given label. */
async function runRowCommand(rowText, label) {
  const row = find('.dts-row--session', rowText);
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const item = [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
    .find((node) => node.querySelector('.dts-menu__label')?.textContent.trim() === label);
  assert.ok(item, `the row menu offers ${label}`);
  await act(async () => {
    item.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
}

test('a forked session is filed into the group its source sits in', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  forkSessionImpl = async () => 'ses_fork';
  await mount();
  await runRowCommand('会话 0', '分叉会话');

  assert.deepEqual(forkSessionCalls, ['ses_0'], 'the host command forks the clicked row');
  assert.deepEqual(forkSessionOptions, { allowMigration: false }, 'the stock preflight is preserved: a migrating source is refused, not silently forked');
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the child is filed instead of falling into the default group');
  assert.equal(assign.body.workspaceId, WORKSPACE);
  assert.deepEqual(assign.body.sessionIds, ['ses_fork']);
  assert.equal(assign.body.topicId, TOPIC, 'the child stays in the source row\'s group');
  assert.equal(openSessionCalls, 1, 'the child still opens');
});

test('a fork of a default-group session needs no assignment write', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  forkSessionImpl = async () => 'ses_fork_default';
  await mount();
  await runRowCommand('会话 1', '分叉会话');

  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'an unassigned child already renders in the default group');
  assert.equal(openSessionCalls, 1, 'the child still opens');
});

test('a fork created outside the row menu is filed into its source group', async () => {
  // The stock fork shortcut and the chat view's branch command create the child without going
  // through this panel's menu. DSH 0.2.1-rc.3 stopped recording the source on the child, so the
  // summary below carries no `parentId` at all: the observed host `fork` call is the only signal.
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  forkHostChildId = 'ses_stock_child';
  await mount();
  const before = sessionSource.getSnapshot();
  const child = { id: 'ses_stock_child', displayTitle: '会话 0 的分叉', cwd: 'D:/work/one', updatedAt: Date.now(), blank: false };
  await act(async () => {
    sessionSource.set({ ...before, ids: [child.id, ...before.ids], byId: { ...before.byId, [child.id]: child } });
    // The shortcut path: `navigation.forkSession` → `sessions.fork` with no callbacks.
    await hostSessions.fork({ sessionId: 'ses_0', increaseTitle: true });
  });
  await tick();

  assert.deepEqual(forkHostCalls, [{ sessionId: 'ses_0', increaseTitle: true }], 'the panel wraps the host fork without changing its arguments');
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'a lineage-less fork is still filed');
  assert.equal(assign.body.workspaceId, WORKSPACE);
  assert.deepEqual(assign.body.sessionIds, ['ses_stock_child']);
  assert.equal(assign.body.topicId, TOPIC);
});

test('a fork is filed before the child reaches the session list', async () => {
  // The host resolves the fork and publishes the child in either order; filing must not depend on
  // seeing the child row, or the chat view's branch command would sometimes leave it unfiled.
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  forkHostChildId = 'ses_early_child';
  await mount();
  await act(async () => {
    await hostSessions.fork({ sessionId: 'ses_0', atSeq: 7, increaseTitle: true });
  });
  await tick();

  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the unknown child id is written from the observed pair');
  assert.deepEqual(assign.body.sessionIds, ['ses_early_child']);
  assert.equal(assign.body.topicId, TOPIC);
});

test('a branch made from a message of a default-group session needs no write', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  forkHostChildId = 'ses_branch_default';
  await mount();
  await act(async () => {
    await hostSessions.fork({ sessionId: 'ses_1', atSeq: 3, increaseTitle: true });
  });
  await tick();

  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'an unfiled child already renders in the default group');
});

test('a fork of a hidden child with no owning conversation is never filed', async () => {
  // A subagent that is not a side conversation (a Task child, or a synopsis whose parent the
  // list does not carry) keeps the old rule: nothing promises such a child is a conversation the
  // user can see, so no group is invented for it. The side-conversation case has its own test.
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();
  const before = sessionSource.getSnapshot();
  const subagent = { id: 'ses_sub_source', displayTitle: '子智能体', cwd: 'D:/work/one', updatedAt: Date.now(), blank: false, origin: 'subagent' };
  await act(async () => {
    sessionSource.set({ ...before, ids: [subagent.id, ...before.ids], byId: { ...before.byId, [subagent.id]: subagent } });
    await hostSessions.fork({ sessionId: subagent.id, increaseTitle: true });
  });
  await tick();

  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'subagents are filtered out of the tree');
});

test('a side conversation saved as a main conversation joins its conversation group', async () => {
  // dsh-better-sidebar's "保存为主对话" calls exactly this host command on the thread id. The
  // thread is a hidden child, so the panel reads the source/child pair from the observed fork and
  // places the new conversation in the group of the conversation that owns the thread.
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  forkHostChildId = 'ses_promoted';
  await mount();
  const before = sessionSource.getSnapshot();
  const thread = {
    id: 'ses_thread',
    displayTitle: 'Side: 先看看缓存',
    cwd: 'D:/work/one',
    updatedAt: Date.now(),
    blank: false,
    origin: 'subagent',
    parentId: 'ses_0',
    running: true,
  };
  await act(async () => {
    sessionSource.set({ ...before, ids: [thread.id, ...before.ids], byId: { ...before.byId, [thread.id]: thread } });
  });
  await tick();
  await act(async () => {
    await hostSessions.fork({ sessionId: 'ses_thread', increaseTitle: true });
  });
  await tick();

  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the saved conversation is filed instead of landing in the default bucket');
  assert.equal(assign.body.workspaceId, WORKSPACE);
  assert.deepEqual(assign.body.sessionIds, ['ses_promoted']);
  assert.equal(assign.body.topicId, TOPIC, 'it joins the group of the conversation that owns the thread');
});

test('a side conversation saved from a default-group conversation needs no write', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  forkHostChildId = 'ses_promoted_default';
  await mount();
  const before = sessionSource.getSnapshot();
  const thread = {
    id: 'ses_thread_default',
    displayTitle: 'Side: 随便聊聊',
    cwd: 'D:/work/one',
    updatedAt: Date.now(),
    blank: false,
    origin: 'subagent',
    parentId: 'ses_1',
  };
  await act(async () => {
    sessionSource.set({ ...before, ids: [thread.id, ...before.ids], byId: { ...before.byId, [thread.id]: thread } });
  });
  await tick();
  await act(async () => {
    await hostSessions.fork({ sessionId: 'ses_thread_default', increaseTitle: true });
  });
  await tick();

  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'an unfiled conversation already renders in the default group');
});


test('the row menu fork is filed once, even though the host fork is observed too', async () => {
  // A real host funnels `uiWorkspace.forkSession` through `sessions.fork`, so both the observed
  // pair and the menu's own call see the same child. The in-flight guard keeps it one write.
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  forkHostChildId = 'ses_menu_child';
  forkSessionImpl = async (sessionId) => {
    await hostSessions.fork({ sessionId, increaseTitle: true });
    return forkHostChildId;
  };
  await mount();
  await runRowCommand('会话 0', '分叉会话');
  await tick();

  const assigns = calls.filter((call) => call.url.endsWith('/assign'));
  assert.equal(assigns.length, 1, 'one child, one assignment write');
  assert.deepEqual(assigns[0].body.sessionIds, ['ses_menu_child']);
});

test('a fork from an older host (carrying parentId) still follows its source group', async () => {
  // Artifacts written before DSH 0.2.1-rc.3 keep their lineage; the panel keeps placing them.
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();
  const before = sessionSource.getSnapshot();
  const child = { id: 'ses_child', displayTitle: '会话 0 的分叉', cwd: 'D:/work/one', updatedAt: Date.now(), blank: false, parentId: 'ses_0' };
  await act(async () => {
    sessionSource.set({ ...before, ids: [child.id, ...before.ids], byId: { ...before.byId, [child.id]: child } });
  });
  await tick();

  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the parented child is filed');
  assert.equal(assign.body.workspaceId, WORKSPACE);
  assert.deepEqual(assign.body.sessionIds, ['ses_child']);
  assert.equal(assign.body.topicId, TOPIC);
});

test('a fork renders inside its source group without a default-group flash', async () => {
  // The mocked `/state` never reports the child's assignment, so the placement below can only
  // come from the tree deriving the group from the retained lineage — the path a legacy artifact
  // (and the first paint after an observed fork's write) uses.
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();
  const before = sessionSource.getSnapshot();
  const child = { id: 'ses_visible_fork', displayTitle: '会话 0 的分叉', cwd: 'D:/work/one', updatedAt: Date.now(), blank: false, parentId: 'ses_0' };
  await act(async () => {
    sessionSource.set({ ...before, ids: [child.id, ...before.ids], byId: { ...before.byId, [child.id]: child }, current: child.id });
  });
  await tick(60);

  const sections = [...container.querySelectorAll('.dts-section--topic')];
  const sectionOf = (label) => sections.find((node) => node.querySelector('.dts-row--topic')?.textContent.includes(label));
  assert.ok(sectionOf('设计').textContent.includes('会话 0 的分叉'), 'the child is rendered under its source group');
  assert.equal(sectionOf('默认分组').textContent.includes('会话 0 的分叉'), false, 'and never passes through the default group');

  // The chip and the group counts are the same derivation as the row: an unfiled fork must not be
  // named "default" by the composer while the tree shows it under its source, and the picker
  // counts must agree with the rows.
  const chipLabel = document.querySelector('.dts-composer-topic .dts-composer-topic__label')?.textContent?.trim();
  assert.match(String(chipLabel), /设计/, 'the open child is labelled with the group it renders in');
  await act(async () => {
    document.querySelector('.dts-composer-topic').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const counts = [...document.querySelectorAll('.dts-pop--composer .dts-menu__item')].map((node) => ({
    name: node.querySelector('.dts-menu__label')?.textContent?.trim(),
    count: node.querySelector('.dts-menu__hint')?.textContent?.trim(),
  }));
  assert.equal(counts.find((entry) => entry.name === '设计')?.count, '2', 'the source group counts the child');
  assert.equal(counts.find((entry) => entry.name === '默认分组')?.count, '2', 'and the default group does not');
});

test('the legacy lineage watcher leaves default-group parents and subagent children alone', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();
  const before = sessionSource.getSnapshot();
  const fromDefault = { id: 'ses_default_child', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: false, parentId: 'ses_1' };
  const subagent = { id: 'ses_sub_child', displayTitle: '子智能体', cwd: 'D:/work/one', updatedAt: Date.now(), blank: false, parentId: 'ses_0', origin: 'subagent' };
  await act(async () => {
    sessionSource.set({
      ...before,
      ids: [fromDefault.id, ...before.ids],
      byId: { ...before.byId, [fromDefault.id]: fromDefault, [subagent.id]: subagent },
    });
  });
  await tick();

  assert.equal(
    calls.some((call) => call.url.endsWith('/assign')),
    false,
    'neither an unfiled parent\'s fork nor a subagent child is written to the sidecar',
  );
});

test('an unrelated session appearing later is not claimed by a pending topic', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').querySelector('.dts-row__actions .dts-iconbtn[title="在此分组下新建会话"]').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  const before = sessionSource.getSnapshot();
  const opened = { id: 'ses_old2', displayTitle: '既有会话', cwd: 'D:/work/one', updatedAt: Date.now(), blank: false };
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_old2'], byId: { ...before.byId, ses_old2: opened }, current: 'ses_old2' });
  });
  await tick();
  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'a non-blank session is left alone');
});

test('a blank from the stock New Session button stays un-filed, which puts it first', async () => {
  responseOverrides[`${API}/state`] = () => {
    const payload = stateResult();
    payload.result.workspaces = {
      [WORKSPACE]: {
        topics: [
          { id: TOPIC, name: '设计', emoji: '\u{1F4A1}', order: 0, createdAt: 100 },
          { id: 'tp_newest', name: '最新分组', emoji: '', order: 1, createdAt: 900 },
        ],
        assignments: { ses_0: TOPIC },
      },
    };
    return payload;
  };
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();

  const before = sessionSource.getSnapshot();
  const created = { id: 'ses_fresh', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_fresh'], byId: { ...before.byId, ses_fresh: created }, current: 'ses_fresh' });
  });
  await tick();

  assert.equal(
    calls.some((call) => call.url.endsWith('/assign')),
    false,
    'an implicit new session is not filed into a topic the user was not looking at',
  );
  const buckets = [...container.querySelectorAll('.dts-row--topic')].map((node) => node.querySelector('.dts-row__text')?.textContent);
  assert.deepEqual(buckets, ['默认分组', '设计', '最新分组'], 'and the newest group stays last, where a file would have hidden the row');
  const firstSection = container.querySelector('.dts-collapse');
  assert.ok(firstSection.querySelector('.dts-row--session').textContent.includes('新会话'), 'the blank leads the first bucket');
});

test('a reused blank that starts its first turn leads its group and keeps that slot', async () => {
  // The host reuses the blank it already owns instead of minting a new id, so the row is only
  // first while `blank` floats it; the stock list keeps it on top by promoting activity, and the
  // panel has to do the same or the row drops to its attach slot on the first message.
  responseOverrides[`${API}/state`] = stateResult;
  const sessions = makeSessions(3);
  const blank = { id: 'ses_fresh', displayTitle: '', cwd: 'D:/work/one', updatedAt: 1_700_000_000_500, blank: true, retainedBy: { mainView: 1 } };
  const list = {
    ids: [...sessions.ids, 'ses_fresh'],
    byId: { ...sessions.byId, ses_fresh: blank },
    current: 'ses_fresh',
    phase: 'ready',
  };
  sessionSource = makeSource(list);
  workspaceSource = makeSource({
    items: [{ workspaceId: WORKSPACE, path: 'D:/work/one', title: 'One', sessionIds: ['ses_0', 'ses_1', 'ses_fresh', 'ses_2'], createdAt: 1, updatedAt: 1 }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    phase: 'ready',
    state: 'idle',
  });
  await mount();

  const bucket = () => container.querySelector('.dts-section--topic');
  const titles = () => [...bucket().querySelectorAll('.dts-row--session .dts-row__text')].map((node) => node.textContent);
  assert.deepEqual(titles(), ['新会话', '会话 1', '会话 2'], 'the blank leads the default group while it is blank');

  await act(async () => {
    sessionSource.set({
      ...list,
      byId: { ...list.byId, ses_fresh: { ...blank, blank: false, displayTitle: '刚建好的', updatedAt: 1_700_000_009_000 } },
    });
  });
  await tick();

  assert.deepEqual(titles(), ['刚建好的', '会话 1', '会话 2'], 'the first turn promotes it instead of dropping it to its attach slot');
  const stored = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1'));
  assert.deepEqual(stored.sessionOrder[WORKSPACE][0], 'ses_fresh', 'and the promotion is persisted, so it survives the next build');
});

test('a blank created while a topic filter is active joins that topic', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();

  // "Only this topic" — the filter lives in prefs, so drive it through the topic row menu.
  await act(async () => {
    find('.dts-row--topic', '设计').dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.includes('只看此分组'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  const before = sessionSource.getSnapshot();
  const created = { id: 'ses_filtered', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_filtered'], byId: { ...before.byId, ses_filtered: created }, current: 'ses_filtered' });
  });
  await tick();

  const assigns = calls.filter((call) => call.url.endsWith('/assign'));
  assert.equal(assigns.length, 1, 'the blank is filed into the topic being looked at');
  assert.deepEqual(assigns[0].body.sessionIds, ['ses_filtered']);
  assert.equal(assigns[0].body.topicId, TOPIC);
});

test('a blank created in another workspace is not written into the filtered topic', async () => {
  // Two real workspaces: without the workspace guard the blank of `ws_two` would be filed into
  // `ws_one`'s topic id — a cross-workspace assignment, which is what the drag guard refuses.
  responseOverrides[`${API}/state`] = () => {
    const payload = stateResult();
    payload.result.workspaces = {
      ...payload.result.workspaces,
      ws_two: {
        topics: [{ id: 'tp_default', name: '默认分组', emoji: '', order: -1, createdAt: 0, system: true }],
        assignments: {},
      },
    };
    return payload;
  };
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  const one = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...one,
    items: [
      one.items[0],
      { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: ['ses_other_ws'], createdAt: 2, updatedAt: 2 },
    ],
  });
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.includes('只看此分组'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  const before = sessionSource.getSnapshot();
  const foreign = { id: 'ses_other_ws2', displayTitle: '', cwd: 'D:/work/two', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  const two = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...two,
    items: two.items.map((item) => (item.workspaceId === 'ws_two' ? { ...item, sessionIds: [...item.sessionIds, 'ses_other_ws2'] } : item)),
  });
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_other_ws2'], byId: { ...before.byId, ses_other_ws2: foreign }, current: 'ses_other_ws2' });
  });
  await tick();
  assert.equal(
    calls.some((call) => call.url.endsWith('/assign')),
    false,
    'filing it into another workspace’s topic is the assignment the drag guard refuses',
  );
});

test('a pending topic does not claim a blank created in another workspace', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  const one = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...one,
    items: [
      one.items[0],
      { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 },
    ],
  });
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').querySelector('.dts-row__actions .dts-iconbtn[title="在此分组下新建会话"]').dispatchEvent(new window.Event('click', { bubbles: true }));
  });

  // Another window starts a blank in ws_two while ws_one's topic arm is still pending.
  const before = sessionSource.getSnapshot();
  const foreign = { id: 'ses_foreign', displayTitle: '', cwd: 'D:/work/two', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_foreign'], byId: { ...before.byId, ses_foreign: foreign }, current: 'ses_foreign' });
  });
  await tick();
  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'the foreign blank is never written into ws_one');

  const own = { id: 'ses_own', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  await act(async () => {
    const current = sessionSource.getSnapshot();
    sessionSource.set({ ...current, ids: [...current.ids, 'ses_own'], byId: { ...current.byId, ses_own: own }, current: 'ses_own' });
  });
  await tick();
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the blank from the clicked workspace is still claimed');
  assert.deepEqual(assign.body.sessionIds, ['ses_own']);
  assert.equal(assign.body.topicId, TOPIC);
});

test('a blank that is not yet placed waits for a later snapshot instead of being forgotten', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.includes('只看此分组'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  const before = sessionSource.getSnapshot();
  const late = { id: 'ses_late', displayTitle: '', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_late'], byId: { ...before.byId, ses_late: late }, current: 'ses_late' });
  });
  await tick();
  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'no workspace or cwd yet, so the panel must wait');

  await act(async () => {
    const current = sessionSource.getSnapshot();
    sessionSource.set({
      ...current,
      byId: { ...current.byId, ses_late: { ...late, cwd: 'D:/work/one' } },
    });
  });
  await tick();
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the next snapshot with cwd lets the blank be filed');
  assert.deepEqual(assign.body.sessionIds, ['ses_late']);
  assert.equal(assign.body.topicId, TOPIC);
});

test('a blank restored with the first snapshot is not re-filed', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_restored'],
    byId: { ...base.byId, ses_restored: { id: 'ses_restored', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true } },
  });
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, items: [{ ...workspace.items[0], sessionIds: [...base.ids, 'ses_restored'] }] });
  await mount();
  await tick();
  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'an unsaved session from before the mount keeps its place');
});

test('the panel follows the host language through <html lang>', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  sessionSource.getSnapshot().byId.ses_0.updatedAt = 0;
  await mount();
  assert.equal(find('.dts-header__label').textContent, '工作区');
  await act(async () => {
    document.documentElement.lang = 'en-US';
  });
  await tick(60);
  assert.equal(find('.dts-header__label').textContent, 'Workspaces');
  assert.equal(find('.dts-row--session', '会话 0').querySelector('.dts-row__act').title, 'Session actions',
    'a row with an unchanged time and custom topic still re-localizes its controls');
  assert.ok(findAnywhere('.dts-row--topic', '设计'), 'topic names are user data and keep their original text');
  assert.ok(findAnywhere('.dts-row--topic', 'Default'), 'tree labels re-localize with the panel');
  assert.equal(findAnywhere('.dts-row--topic', '默认分组'), undefined, 'and the old locale is not left behind');
});

test('the panel asks the host to repair workspace membership once per page load', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/sessions/adopt`] = () => ({ ok: true, result: { available: true, adopted: ['ses_lost', 'ses_lost2'], skipped: 3, failed: [] } });
  await mount();
  await tick();

  const adopts = () => calls.filter((call) => call.url.endsWith('/sessions/adopt'));
  assert.equal(adopts().length, 1, 'a single repair call on the first on-screen pass');
  assert.equal(sessionRefreshCalls, 1, 'and the host session list is re-read so the rows move');
  assert.ok(findAnywhere('.dts-toast')?.textContent.includes('2'), 'the user is told how many sessions moved');
});

test('a repair that cannot run yet is retried instead of being forgotten', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  let attempt = 0;
  responseOverrides[`${API}/sessions/adopt`] = () => {
    attempt += 1;
    return attempt === 1
      ? { ok: true, result: { available: false, adopted: [], moved: [], failed: [] } }
      : { ok: true, result: { available: true, adopted: ['ses_lost'], moved: ['ses_lost'], failed: [] } };
  };
  await mount();
  await tick();
  const adopts = () => calls.filter((call) => call.url.endsWith('/sessions/adopt'));
  assert.equal(adopts().length, 1, 'the first pass asks once');

  await tick(700);
  assert.equal(adopts().length, 2, 'a boot-race available:false is retried');
  assert.ok(findAnywhere('.dts-toast')?.textContent.includes('1'), 'and the eventual repair is announced');
});

test('a failed repair stays silent instead of turning into a banner', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/sessions/adopt`] = () => ({ ok: false, status: 500, statusText: 'boom', error: 'boom', code: 'internal' });
  await mount();
  await tick();
  assert.equal(container.querySelector('.dts-banner'), null, 'a repair that cannot run is not a state change');
  assert.equal(findAnywhere('.dts-toast'), undefined, 'and it toasts nothing');
});

test('a repair that moved, refused and deferred reports all three in one toast', async () => {
  // `flash` replaces the previous message, so three separate calls used to leave only the last
  // line on screen — the moved count and the refusals vanished.
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/sessions/adopt`] = () => ({
    ok: true,
    result: {
      available: true,
      adopted: ['ses_a'],
      moved: ['ses_a'],
      failed: [{ sessionId: 'ses_b', error: 'directory moved' }],
      skipped: 0,
      deferred: 2,
    },
  });
  await mount();
  await tick();
  const toast = findAnywhere('.dts-toast');
  assert.ok(toast, 'the repair is announced');
  assert.ok(toast.textContent.includes('已把 1 个会话'), `which sessions moved: ${toast.textContent}`);
  assert.ok(toast.textContent.includes('1 个会话无法归位'), 'which were refused');
  assert.ok(toast.textContent.includes('还有 2 个'), 'and how many wait for the next refresh');
  assert.ok(toast.className.includes('is-bad'), 'a refusal keeps the warning tone');
});

test('a hidden panel does not ask for a repair', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  // Rail mode before mount: the overlay never paints, so the once-per-load effect never runs.
  document.querySelector('.BynINW_frame').setAttribute('data-sidebar-collapsed', '');
  await mount();
  await tick(200);
  assert.equal(calls.some((call) => call.url.endsWith('/sessions/adopt')), false);
});

test('the panel stays hidden when the native region cannot be measured', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  assert.ok(find('.dts-overlay'));
  await act(async () => {
    document.querySelector('[class*="_regionArea"]').classList.add('_9lTDKa_root');
    document.querySelector('.BynINW_frame').setAttribute('data-sidebar-collapsed', '');
  });
  await tick(1200);
  assert.equal(find('.dts-overlay'), undefined, 'the cover steps aside in rail mode');
  assert.equal(document.querySelector('[class*="_regionArea"]').hasAttribute('inert'), false, 'and hands the region back');
});

test('the ＋ menu offers only a session starter and adding a workspace, neither greyed', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  assert.ok(plus, 'the create button exists');
  assert.equal(plus.disabled, false, 'it is never disabled for lack of a workspace selection');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const items = [...document.querySelectorAll('.dts-pop--create .dts-menu__item')];
  const labels = items.map((node) => node.textContent.trim());
  assert.deepEqual(labels, ['新会话', '添加工作区…']);
  assert.equal(items.every((node) => !node.disabled), true);
});

test('adding a workspace delegates to the host’s own control so the composed picker runs', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const region = document.querySelector('[class*="_regionArea"]');
  const nativeAdd = document.createElement('button');
  nativeAdd.setAttribute('aria-label', '添加工作区');
  let nativeClicks = 0;
  nativeAdd.addEventListener('click', () => {
    nativeClicks += 1;
  });
  region.append(nativeAdd);
  assert.equal(region.hasAttribute('inert'), true, 'the stock control sits under the inert cover');

  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')]
      .find((node) => node.textContent.includes('添加工作区'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  assert.equal(nativeClicks, 1, 'the host flow owns the picker it actually composed (native or browse)');
  assert.equal(pickDirectoryCalls, 0, 'the plugin never calls the native-only RPC itself');
  assert.deepEqual(workspaceCreateCalls, [], 'the host creates the workspace in its own flow');
});

test('the delegated add control is found by shortcut when the label is another locale', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const region = document.querySelector('[class*="_regionArea"]');
  const nativeAdd = document.createElement('button');
  nativeAdd.setAttribute('aria-label', 'Añadir área de trabajo');
  nativeAdd.setAttribute('aria-keyshortcuts', 'Control+Alt+O');
  let nativeClicks = 0;
  nativeAdd.addEventListener('click', () => {
    nativeClicks += 1;
  });
  region.append(nativeAdd);

  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')]
      .find((node) => node.textContent.includes('添加工作区'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  assert.equal(nativeClicks, 1);
  assert.equal(pickDirectoryCalls, 0);
});

test('a busy host add control is not replaced by a second picker', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const region = document.querySelector('[class*="_regionArea"]');
  const nativeAdd = document.createElement('button');
  nativeAdd.setAttribute('aria-label', '添加工作区');
  nativeAdd.disabled = true;
  let nativeClicks = 0;
  nativeAdd.addEventListener('click', () => {
    nativeClicks += 1;
  });
  region.append(nativeAdd);

  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')]
      .find((node) => node.textContent.includes('添加工作区'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  assert.equal(nativeClicks, 0, 'the disabled host control already owns an open flow');
  assert.equal(pickDirectoryCalls, 0, 'no second chooser is opened on top');
});

test('adding a workspace falls back to the shell’s window-owned picker without a host control', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const bridge = {
    calls: 0,
    pick: async () => {
      bridge.calls += 1;
      return 'D:/work/two';
    },
  };
  globalThis.__DSH_DIRECTORY_PICKER__ = bridge;
  try {
    await mount();
    const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
    await act(async () => {
      plus.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();
    await act(async () => {
      [...document.querySelectorAll('.dts-pop--create .dts-menu__item')]
        .find((node) => node.textContent.includes('添加工作区'))
        .dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();

    assert.equal(bridge.calls, 1, 'the Desktop bridge opens the same window-owned sheet the host uses');
    assert.equal(pickDirectoryCalls, 0, 'the detached remote panel is not opened');
    assert.deepEqual(workspaceCreateCalls, [{ path: 'D:/work/two' }], 'the picked path becomes a workspace');
  } finally {
    delete globalThis.__DSH_DIRECTORY_PICKER__;
  }
});

test('adding a workspace falls back to the remote picker without the desktop bridge', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')]
      .find((node) => node.textContent.includes('添加工作区'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  assert.equal(pickDirectoryCalls, 1, 'the host command is the Web fallback');
  assert.deepEqual(workspaceCreateCalls, [], 'a cancelled pick creates nothing');
});

test('starting a session into a topic from the header files the new blank session', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 7, result: { changed: 1 } } });
  await mount();
  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('新会话')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const topicStep = [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].map((node) => node.textContent.trim());
  assert.ok(topicStep.some((label) => label.includes('设计')), 'the topic list is offered');
  assert.ok(topicStep.some((label) => label.includes('默认分组')), 'and so is the default group');
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('设计')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });

  const before = sessionSource.getSnapshot();
  const created = { id: 'ses_from_header', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_from_header'], byId: { ...before.byId, ses_from_header: created }, current: 'ses_from_header' });
  });
  await tick();
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.deepEqual(assign.body.sessionIds, ['ses_from_header']);
  assert.equal(assign.body.topicId, TOPIC);
});

test('choosing 默认分组 from the header files the blank into the default group', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 7, result: { changed: 1 } } });
  await mount();
  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('新会话')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('默认分组')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });

  const before = sessionSource.getSnapshot();
  const created = { id: 'ses_default', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } };
  await act(async () => {
    sessionSource.set({ ...before, ids: [...before.ids, 'ses_default'], byId: { ...before.byId, ses_default: created }, current: 'ses_default' });
  });
  await tick();
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the explicit default choice is honoured');
  assert.equal(assign.body.topicId, 'tp_default');
});

test('a reused blank is filed into the chosen group', async () => {
  // The host reuses an existing blank in the workspace (`createInWorkspace`) rather than
  // minting a new id, so a claim keyed only on new ids would leave it unfiled.
  responseOverrides[`${API}/state`] = stateResult;
  const sessions = makeSessions(3);
  sessions.ids = [...sessions.ids, 'ses_reused'];
  sessions.byId = {
    ...sessions.byId,
    ses_reused: { id: 'ses_reused', displayTitle: '', cwd: 'D:/work/one', updatedAt: 1, blank: true, retainedBy: { mainView: 1 } },
  };
  sessions.current = 'ses_reused';
  sessionSource.set(sessions);
  const one = workspaceSource.getSnapshot();
  workspaceSource.set({ ...one, items: [{ ...one.items[0], sessionIds: sessions.ids }] });
  const assignBodies = [];
  responseOverrides[`${API}/assign`] = (body) => {
    assignBodies.push(body);
    return { ok: true, result: { revision: 6, result: { changed: 1 } } };
  };
  await mount();

  await act(async () => {
    find('.dts-row--topic', '默认分组')
      .querySelector('.dts-row__actions .dts-iconbtn[title="在此分组下新建会话"]')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  assert.deepEqual(startSessionArgs, [WORKSPACE], 'the host is asked for a session in the clicked workspace');
  const assign = assignBodies.find((body) => body.sessionIds?.includes('ses_reused'));
  assert.ok(assign, 'the reused blank is filed into the chosen group');
  assert.equal(assign.topicId, 'tp_default');
});

test('the default group renders as a system topic row', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--topic', '默认分组');
  assert.ok(row, 'the default group is listed');
  assert.equal(row.className.includes('is-bucket'), false, 'it is a topic row, not a trailing bucket');
  const mark = row.querySelector('.dts-dash');
  assert.ok(mark, 'and carries the no-marker dash');
  assert.equal(mark.textContent, '-', 'which is the literal - symbol');
});

test('workspace editing delegates by id and follows the host environment even before the list updates', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const edits = [];
  editProjectImpl = (id) => edits.push(id);
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, items: [{ ...workspace.items[0], defaultEnvironmentId: 'env_1' }] });
  const folders = (...paths) => [{ environmentId: 'env_1', resources: paths.map((path) => ({ kind: 'dir', path })) }];
  environmentSource = makeSource(folders('D:/work/one', 'D:/shared'));
  await mount();
  const title = () => find('.dts-row--group .dts-row__title');
  assert.equal(title().title, 'D:/work/one\nD:/shared');
  await act(async () => find('.dts-row--group .dts-row__actions button').click());
  const edit = findAnywhere('.dts-pop--menu .dts-menu__item', '编辑工作区');
  assert.ok(edit);
  assert.equal(findAnywhere('.dts-pop--menu .dts-menu__item', '重命名'), undefined);
  await act(async () => edit.click());
  assert.deepEqual(edits, [WORKSPACE]);
  assert.deepEqual(workspaceRenameCalls, []);
  assert.equal(document.querySelector('.dts-pop--menu, .dts-dialog'), null);

  await act(async () => environmentSource.set(folders('D:/work/one', 'D:/extra')));
  assert.equal(title().title, 'D:/work/one\nD:/extra', 'a change to only a secondary directory refreshes the cached group');
  await act(async () => environmentSource.set(folders('D:/extra', 'D:/work/one')));
  assert.equal(title().title, 'D:/extra\nD:/work/one');
  await act(async () => find('.dts-header button[aria-label="当前工作区"]').click());
  const path = findAnywhere('.dts-workspace__path');
  assert.equal(path.title, title().title);
  assert.equal(path.textContent, '2 个目录 · D:/extra');
  assert.equal(container.querySelectorAll('.dts-row--session').length, 3);
});

test('a denied workspace/rename hides the editor without falling back to a local rename', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  editProjectImpl = () => assert.fail('editor must not be opened');
  remoteAccessImpl = {
    source: (kind, id, action) => makeSource(!(kind === 'workspace' && id === WORKSPACE && action === 'workspace/rename')),
  };
  await mount();
  await act(async () => find('.dts-row--group .dts-row__actions button').click());
  const menu = findAnywhere('.dts-pop--menu');
  assert.ok(menu);
  assert.doesNotMatch(menu.textContent, /编辑工作区|重命名/);
});

test('the workspace menu keeps the native rename and delete commands', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const openMenu = async () => {
    const menu = find('.dts-row--group').querySelector('.dts-row__actions .dts-iconbtn[aria-label="更多操作"]');
    await act(async () => {
      menu.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();
  };
  await openMenu();
  const labels = [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')].map((node) => node.querySelector('.dts-menu__label').textContent.trim());
  assert.deepEqual(labels, ['工作区:One', '选择此分组全部会话', '新建分组', '重命名', '在文件夹显示', '删除工作区'], 'the row + owns the new-session action, not this menu');

  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')].find((node) => node.textContent.trim() === '重命名').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog__title').textContent, '重命名工作区');
  const input = document.querySelector('.dts-dialog .dts-input');
  assert.equal(input.value, 'One', 'the dialog starts from the current workspace name');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setter.call(input, 'One Renamed');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    [...document.querySelectorAll('.dts-dialog__foot .dts-btn')].find((node) => node.textContent.trim() === '重命名').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.deepEqual(workspaceRenameCalls, [[WORKSPACE, 'One Renamed']], 'the rename goes through the host workspace service');
  assert.equal(document.querySelector('.dts-dialog'), null, 'and the dialog closes');

  await openMenu();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')].find((node) => node.textContent.trim() === '删除工作区').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog__title').textContent, '删除工作区');
  assert.ok(document.querySelector('.dts-dialog__description').textContent.includes('One'));
  await act(async () => {
    document.querySelector('.dts-dialog__foot .dts-btn--danger').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.deepEqual(workspaceDeleteCalls, [WORKSPACE], 'the delete goes through the host workspace service');
});

test('clicking the same row or header trigger toggles its menu closed', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();

  const rowTrigger = find('.dts-row--session', '会话 1').querySelector('.dts-row__actions .dts-iconbtn');
  await act(async () => rowTrigger.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.ok(document.querySelector('.dts-pop--menu'), 'the row menu opens');
  await act(async () => rowTrigger.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.equal(document.querySelector('.dts-pop--menu'), null, 'a second click on the same row trigger closes it');

  const headerTrigger = container.querySelector('.dts-header .dts-iconbtn[aria-label="更多操作"]');
  await act(async () => headerTrigger.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.ok(document.querySelector('.dts-pop--menu'), 'the header menu opens');
  await act(async () => headerTrigger.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.equal(document.querySelector('.dts-pop--menu'), null, 'a second click on the same header trigger closes it');
});

/**
 * The reported regression: opening the ⋯ menu left the row with no "selected" presentation, so
 * moving the pointer onto the surface dropped the very strip that opened it (the timestamp came
 * back, ⋯/archive/pin vanished) and the row no longer said which record the commands acted on.
 * The stock sidebar keeps that row presented; the tree mirrors it with `is-menu-open`, and only
 * the owner may carry it.
 */
test('the row that owns an open menu keeps its action strip presented', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();

  const row = find('.dts-row--session', '会话 1');
  const trigger = row.querySelector('.dts-row__actions .dts-iconbtn');
  await act(async () => trigger.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.ok(document.querySelector('.dts-pop--menu'), 'the row menu opens');
  assert.ok(row.classList.contains('is-menu-open'), 'the owner row keeps the presentation the pointer left behind');
  assert.equal(find('.dts-row--session', '会话 0').classList.contains('is-menu-open'), false, 'no other row adopts the state');

  // Escape closes the menu; the row must go back to its resting presentation.
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-pop--menu'), null, 'Escape closes the menu');
  assert.equal(row.classList.contains('is-menu-open'), false, 'and releases the row');
});

test('group and topic menus present their own header row', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();

  const groupRow = find('.dts-row--group', 'One');
  const groupTrigger = groupRow.querySelector('.dts-row__actions .dts-iconbtn[aria-label="更多操作"]');
  await act(async () => groupTrigger.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.ok(groupRow.classList.contains('is-menu-open'), 'the workspace whose ⋯ opened stays presented');
  assert.equal(find('.dts-row--topic', '设计').classList.contains('is-menu-open'), false, 'its topic rows do not');
  await act(async () => groupTrigger.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.equal(groupRow.classList.contains('is-menu-open'), false);

  const topicRow = find('.dts-row--topic', '设计');
  await act(async () => {
    topicRow.dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  assert.ok(topicRow.classList.contains('is-menu-open'), 'a right-clicked topic keeps the same presentation');
  assert.equal(groupRow.classList.contains('is-menu-open'), false, 'and the workspace header does not');
});

test('the topic menu no longer offers a new-session item', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  const labels = [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')].map((node) => node.querySelector('.dts-menu__label').textContent.trim());
  assert.deepEqual(labels, ['只看此分组', '选择此分组全部会话', '重命名分组', '在文件夹显示', '删除分组'], 'the row + owns the new-session action, not this menu');
});

test('choosing a workspace in the create menu continues into the topic step', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const extra = { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 };
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [...workspaceSource.getSnapshot().items, extra] });
  await mount();
  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('新会话')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  let labels = [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].map((node) => node.textContent.trim());
  assert.ok(labels.some((label) => label.startsWith('Two')), 'the workspace chooser appears because two workspaces are ambiguous');
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.trim().startsWith('One')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  labels = [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].map((node) => node.textContent.trim());
  assert.ok(labels.some((label) => label.includes('设计')), 'and picking a workspace lands on the topic list');
  assert.ok(labels.some((label) => label.includes('默认分组')));
});

test('the create menu re-measures when it grows into the workspace picker', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const snapshot = workspaceSource.getSnapshot();
  const extras = Array.from({ length: 10 }, (_, index) => ({
    workspaceId: `ws_extra_${index}`,
    path: `D:/work/extra-${index}`,
    title: `Extra ${index}`,
    sessionIds: [],
    createdAt: 10 + index,
    updatedAt: 10 + index,
  }));
  workspaceSource.set({ ...snapshot, items: [...snapshot.items, ...extras] });

  /**
   * jsdom performs no layout, so report what the browser reports for this surface: a flex column
   * whose scrollable list absorbs the overflow reports the height it is laid out at — its natural
   * content height, clamped by the inline max-height it carries at that moment. That is the loop
   * the bug lived in: the two-item ＋ root measured ≈76px, the taller workspace step inherited
   * the 76px cap, its list shrank to zero, and re-measuring confirmed 76px again.
   */
  const proto = window.HTMLElement.prototype;
  const naturalHeight = (node) => {
    const items = node.querySelectorAll('.dts-menu__item').length;
    const head = node.querySelector('.dts-pop__head') ? 28 : 0;
    const foot = node.querySelector('.dts-pop__foot') ? 34 : 0;
    const empty = node.querySelector('.dts-pop__empty') ? 16 : 0;
    return 8 + head + foot + empty + items * 34;
  };
  const restores = ['scrollHeight', 'offsetWidth'].map((name) => {
    const original = Object.getOwnPropertyDescriptor(proto, name);
    Object.defineProperty(proto, name, {
      configurable: true,
      get() {
        if (!this.classList?.contains('dts-pop--create')) return 0;
        if (name === 'offsetWidth') return 252;
        const content = naturalHeight(this);
        const cap = Number.parseFloat(this.style.maxHeight);
        return Number.isFinite(cap) ? Math.min(content, cap) : content;
      },
    });
    return () => {
      if (original) Object.defineProperty(proto, name, original);
      else delete proto[name];
    };
  });

  try {
    await mount();
    const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
    await act(async () => {
      plus.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();
    const rootMenu = document.querySelector('.dts-pop--create');
    assert.equal(rootMenu.style.maxHeight, `${naturalHeight(rootMenu)}px`, 'the root menu measures itself');
    assert.equal(naturalHeight(rootMenu), 76, 'the two-entry root is short enough to be the cap that used to leak');

    await act(async () => {
      [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('新会话')).dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();
    const picker = document.querySelector('.dts-pop--create');
    assert.equal(picker.querySelector('.dts-pop__head')?.textContent, '先选择工作区', 'the workspace step is open');
    const offered = [...picker.querySelectorAll('.dts-pop__list .dts-menu__item')].map((node) => node.textContent.trim());
    assert.equal(offered.length, 11, 'every workspace is offered');
    assert.equal(picker.style.maxHeight, `${naturalHeight(picker)}px`, 'the taller surface is not capped by the shorter step it replaced');
  } finally {
    while (restores.length) restores.pop()();
  }
});

test('each create-menu step takes focus into the new list', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const extra = { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 };
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [...workspaceSource.getSnapshot().items, extra] });
  await mount();
  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.ok(document.activeElement?.closest('.dts-pop--create'), 'the root menu holds focus');
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('新会话')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.ok(document.activeElement?.closest('.dts-pop--create'), 'the workspace step takes focus instead of dropping it to the page');
  assert.ok(document.activeElement.textContent.trim().startsWith('One') || document.activeElement.textContent.trim().startsWith('Two'));
});

test('a workspace without a sidecar document still owns the default group', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const extra = { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 };
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [...workspaceSource.getSnapshot().items, extra] });
  await mount();

  const group = [...container.querySelectorAll('.dts-row--group')].find((node) => node.textContent.includes('Two'));
  assert.ok(group, 'the second workspace renders');
  const defaultRow = group.parentElement.querySelector('.dts-row--topic');
  assert.ok(defaultRow?.textContent.includes('默认分组'), 'the tree injects its system default group even before the first write');

  const plus = [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === '创建');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('新会话')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.trim().startsWith('Two')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const labels = [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].map((node) => node.textContent.trim());
  assert.ok(labels.some((label) => label.includes('默认分组')), 'and the new-session picker offers it');
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--create .dts-menu__item')].find((node) => node.textContent.includes('默认分组')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.deepEqual(startSessionArgs, ['ws_two'], 'picking it starts the session in that workspace');
});

test('a filter on the virtual default group survives reconciliation', async () => {
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ topicFilter: 'tp_default' }));
  responseOverrides[`${API}/state`] = () => ({
    ok: true,
    result: {
      enabled: true,
      deleteAvailable: true,
      revision: 4,
      updatedAt: 1,
      readOnly: false,
      warning: null,
      emojis: [],
      workspaces: {},
    },
  });
  await mount();
  await tick(60);
  const chips = [...container.querySelectorAll('.dts-chip')];
  assert.ok(chips.some((chip) => chip.textContent.includes('默认分组')), 'the virtual default group remains a valid filter target');
  assert.ok(find('.dts-row--topic', '默认分组'), 'and the tree still shows that group');
});

test('a persisted custom-topic filter survives the first paint', async () => {
  // The workspace list is a host snapshot that is ready on the first frame, while the topic
  // document is a separate read. Reconciling on the list alone made `topicsOf()` answer with
  // just the virtual default group, so a filter on a real group looked deleted and was cleared
  // — and persisted that way. `tp_default` never showed it (it is virtual), so the sibling test
  // above passed.
  window.localStorage.setItem(
    'dsh-better-workspace:prefs:v1',
    JSON.stringify({ workspaceFilter: WORKSPACE, topicFilter: TOPIC, topicFilterWorkspace: WORKSPACE }),
  );
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  responseOverrides[`${API}/state`] = () => gate.then(() => stateResult());
  await mount();
  await tick(40);
  const early = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1'));
  assert.equal(early.topicFilter, TOPIC, 'the filter is not judged before the document has arrived');

  release();
  await tick(120);
  const chips = [...container.querySelectorAll('.dts-chip')].map((chip) => chip.textContent);
  assert.ok(chips.some((text) => text.includes('设计')), 'and it resolves to its group once the document lands');
  assert.ok(chips.some((text) => text.includes('One')), 'with the workspace lock it was paired with');
  const saved = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1'));
  assert.equal(saved.topicFilter, TOPIC, 'the preference was never rewritten');
  assert.equal(saved.topicFilterWorkspace, WORKSPACE);
  assert.equal(container.querySelectorAll('.dts-row--group').length, 1, 'the tree stays scoped to that workspace');
  assert.ok(find('.dts-row--topic', '设计'), 'and the filtered group renders');
});

test('a default-group filter is scoped to the workspace it was opened from', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const extra = { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 };
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [...workspaceSource.getSnapshot().items, extra] });
  await mount();
  const twoHeader = [...container.querySelectorAll('.dts-row--group')].find((node) => node.textContent.includes('Two'));
  assert.ok(twoHeader, 'the second workspace renders');
  const twoDefault = twoHeader.parentElement.querySelector('.dts-row--topic');
  assert.ok(twoDefault?.textContent.includes('默认分组'), 'both workspaces show their default group');
  const filter = twoDefault.querySelector('.dts-row__actions .dts-iconbtn[aria-label="只看此分组"]');
  assert.ok(filter, 'the default group can be filtered');
  await act(async () => {
    filter.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const groups = [...container.querySelectorAll('.dts-row--group')];
  assert.equal(groups.length, 1, 'the filter scopes to one workspace');
  assert.ok(groups[0].textContent.includes('Two'), 'and it is the workspace whose group was clicked');
  const chips = [...container.querySelectorAll('.dts-chip')].map((chip) => chip.textContent);
  assert.ok(chips.some((text) => text.includes('Two')), 'the workspace lock is visible in the chips');
  assert.ok(chips.some((text) => text.includes('默认分组')), 'the topic chip stays visible');
  const saved = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1'));
  assert.equal(saved.workspaceFilter, 'ws_two');
  assert.equal(saved.topicFilter, 'tp_default');
  assert.equal(saved.topicFilterWorkspace, 'ws_two', 'the filter records which workspace owns that group id');
  const tinted = container.querySelectorAll('.dts-folder.is-active');
  assert.equal(tinted.length, 1, 'the filtered workspace folder is tinted');
  assert.ok(groups[0].parentElement.contains(tinted[0]));

  const activeGroup = [...container.querySelectorAll('.dts-row--topic')].find((node) => node.textContent.includes('默认分组'));
  const filterAgain = activeGroup.querySelector('.dts-row__actions .dts-iconbtn[aria-label="只看此分组"]');
  assert.ok(filterAgain, 'the active group still offers the filter toggle');
  await act(async () => {
    filterAgain.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(container.querySelectorAll('.dts-row--group').length, 2, 'cancelling releases the workspace lock too');
  assert.equal(container.querySelector('.dts-header__chips'), null, 'both filter chips disappear');
  const cleared = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1'));
  assert.equal(cleared.workspaceFilter, null);
  assert.equal(cleared.topicFilter, null);
});

test('deleting the last workspace clears a stale filter', async () => {
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ workspaceFilter: 'ws_one', topicFilter: 'tp_default' }));
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  assert.ok(container.querySelector('.dts-header__chips'), 'the filter starts valid');
  const snapshot = workspaceSource.getSnapshot();
  await act(async () => {
    workspaceSource.set({ ...snapshot, items: [] });
  });
  await tick(60);
  assert.equal(container.querySelector('.dts-header__chips'), null, 'a filter pointing at no live workspace is dropped');
  assert.ok(find('.dts-row--group', '未分组'), 'the orphaned sessions remain reachable in 未分组');
});

test('unselected workspaces carry no background and only the current one tints its folder', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const extra = { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: ['ses_two'], createdAt: 2, updatedAt: 2 };
  const base = sessionSource.getSnapshot();
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [...workspaceSource.getSnapshot().items, extra] });
  sessionSource.set({ ...base, ids: [...base.ids, 'ses_two'], byId: { ...base.byId, ses_two: { id: 'ses_two', displayTitle: 'Two 会话', cwd: 'D:/work/two', updatedAt: Date.now() } } });
  await mount();
  const groups = [...container.querySelectorAll('.dts-row--group')];
  assert.equal(groups.length, 2);
  const active = groups.filter((node) => getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)' && node.className.includes('is-active'));
  assert.equal(active.length, 0, 'no group row is background-highlighted');
  const tinted = [...container.querySelectorAll('.dts-folder.is-active')];
  assert.equal(tinted.length, 1, 'exactly one folder is tinted');
  assert.ok(groups[0].contains(tinted[0]), 'it is the workspace that owns the current session');

  await act(async () => {
    groups[0].dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(container.querySelectorAll('.dts-folder.is-active').length, 0, 'collapsing the workspace returns the folder to gray');
  await act(async () => {
    groups[0].dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(container.querySelectorAll('.dts-folder.is-active').length, 1, 'and expanding it restores the tint');
});

test('workspace rows use the native folder icons and swap to the caret on hover', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const group = find('.dts-row--group');
  const folder = group.querySelector('.dts-folder svg');
  assert.ok(folder, 'a folder icon renders in the row slot');
  assert.equal(folder.getAttribute('data-icon'), 'folder-open', 'expanded workspaces show the open folder');
  assert.ok(group.querySelector('.dts-caret svg'), 'and a caret exists for the hover swap');
  const collapsed = find('.dts-row--group');
  await act(async () => {
    collapsed.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(find('.dts-row--group .dts-folder svg').getAttribute('data-icon'), 'folder-close');
  assert.equal((find('.dts-row--group .dts-caret svg').getAttribute('class') ?? '').includes('is-open'), false, 'the caret stops rotating once collapsed');
});

test('a host build without the icon exports still renders via local fallbacks', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const original = global.__noIcons;
  global.__noIcons = true;
  try {
    await mount();
    assert.ok(find('.dts-row--group'), 'the tree still mounts');
    assert.ok(find('.dts-row--group .dts-folder svg'), 'a fallback glyph is drawn');
    assert.ok(find('.dts-row--group .dts-folder svg').querySelectorAll('path').length > 0, 'the open folder has real geometry');
    const select = find('.dts-header .dts-iconbtn[title="批量选择"] svg');
    assert.ok(select?.querySelectorAll('path').length > 0, 'the header batch-select glyph has real geometry too');

    const one = workspaceSource.getSnapshot();
    workspaceSource.set({ ...one, pinnedSessionIds: ['ses_1'] });
    await tick();
    const pin = find('.dts-row--session', '会话 1').querySelector('.dts-row__pin svg');
    assert.ok(pin?.querySelectorAll('path').length > 0, 'the pinned marker is not an empty svg');

    await act(async () => {
      find('.dts-row--group').dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();
    const closed = find('.dts-row--group .dts-folder svg');
    assert.ok(closed?.querySelectorAll('path').length > 0, 'the collapsed folder is not an empty svg');
  } finally {
    global.__noIcons = original;
  }
});

test('topics show their emoji and the default bucket shows a dash', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const topicRow = find('.dts-row--topic', '设计');
  const mark = topicRow.querySelector('.dts-emoji');
  assert.ok(mark, 'the topic renders its emoji');
  assert.equal(mark.textContent, '\u{1F4A1}');
  assert.equal(topicRow.querySelector('.dts-dash'), null);

  const bucket = find('.dts-row--topic', '默认分组');
  const dash = bucket.querySelector('.dts-dash');
  assert.ok(dash, 'the default group carries a plain dash');
  assert.equal(dash.textContent, '-', 'the dash is the - symbol');
  assert.equal(bucket.querySelector('.dts-emoji'), null);
});

test('session statuses mirror the native row and roll up to topic and workspace slots', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const topicRow = () => find('.dts-row--topic', '设计');
  const defaultRow = () => find('.dts-row--topic', '默认分组');
  const workspaceRow = () => find('.dts-row--group', 'One');
  const apply = async (entries) => {
    await act(async () => {
      sessionStatusSource.set(new Map(entries));
    });
    await tick();
  };

  assert.equal(workspaceRow().querySelector('.dts-workspace-status'), null, 'an idle workspace shows its folder');
  assert.equal(workspaceRow().className.includes('has-status'), false);
  assert.equal(workspaceRow().className.includes('is-active-workspace'), false);

  await apply([['ses_0', { running: true, pendingInteraction: { kind: 'question' } }]]);
  const pendingRow = find('.dts-row--session', '会话 0');
  assert.ok(pendingRow.querySelector('.dts-state-mark [data-state="warning"]'), 'the pending row uses the host warning dot');
  assert.equal(pendingRow.querySelector('.dts-row__time').textContent, '待回答', 'and its compact native label replaces the time');
  assert.ok(topicRow().querySelector('.dts-section-status [data-state="warning"]'), 'the topic indicator sits in the caret slot');
  assert.ok(workspaceRow().querySelector('.dts-workspace-status [data-state="warning"]'), 'the workspace carries the same status');
  assert.ok(workspaceRow().className.includes('has-status'), 'and knows it outranks the folder');
  assert.ok(workspaceRow().className.includes('is-active-workspace'), 'the active workspace keeps a visible highlight');
  assert.ok(workspaceRow().getAttribute('aria-label').includes('待回答'), 'the workspace announces its status');
  assert.ok(workspaceRow().getAttribute('aria-label').includes('3 个会话'), 'and keeps the session count in its name');
  assert.equal(pendingRow.querySelector('.dts-visually-hidden'), null, 'the compact label already names the pending state');
  assert.ok(topicRow().getAttribute('aria-label').includes('待回答'), 'the aggregate status is announced');

  await apply([
    ['ses_0', { completionUnread: true }],
    ['ses_1', { running: true }],
  ]);
  const completedRow = find('.dts-row--session', '会话 0');
  assert.ok(completedRow.querySelector('.dts-state-mark [data-state="done"]'), 'an unread completion uses the host success dot');
  assert.notEqual(completedRow.querySelector('.dts-row__time').textContent, '待回答');
  assert.equal(completedRow.querySelector('.dts-visually-hidden').textContent, '已完成', 'the completion is announced too');
  assert.equal(find('.dts-row--session', '会话 1').querySelector('.dts-visually-hidden').textContent, '进行中');
  assert.ok(topicRow().getAttribute('aria-label').includes('已完成'));
  assert.ok(topicRow().querySelector('.dts-section-status [data-state="done"]'), 'the topic indicator follows its completion');
  assert.ok(defaultRow().querySelector('.dts-section-status [data-state="ongoing"]'), 'the running default group uses the native spinner');
  assert.ok(find('.dts-row--session', '会话 1').querySelector('.dts-state-mark [data-state="ongoing"]'), 'the running row uses the native spinner');
  assert.ok(workspaceRow().querySelector('.dts-workspace-status [data-state="done"]'), 'completion outranks running on the workspace');
  assert.ok(workspaceRow().getAttribute('aria-label').includes('已完成'));

  await apply([
    ['ses_0', { completionUnread: true }],
    ['ses_1', { running: true, pendingInteraction: { kind: 'approval' } }],
  ]);
  assert.ok(topicRow().querySelector('.dts-section-status [data-state="done"]'), 'design keeps its completion indicator');
  assert.ok(defaultRow().querySelector('.dts-section-status [data-state="warning"]'), 'pending outranks completion in the default group');
  assert.ok(defaultRow().getAttribute('aria-label').includes('待审批'), 'and the pending label reaches assistive tech');
  assert.ok(workspaceRow().querySelector('.dts-workspace-status [data-state="warning"]'), 'pending outranks completion on the workspace');
  assert.ok(workspaceRow().getAttribute('aria-label').includes('待审批'));
  assert.equal(find('.dts-row--session', '会话 1').querySelector('.dts-row__time').textContent, '待审批');
});

test('the status marker falls back to the native spinner geometry without host primitives', async () => {
  const original = global.__noIcons;
  global.__noIcons = true;
  try {
    responseOverrides[`${API}/state`] = stateResult;
    await mount();
    await act(async () => {
      sessionStatusSource.set(new Map([['ses_0', { running: true }]]));
    });
    await tick();
    assert.ok(find('.dts-row--session', '会话 0').querySelector('.dts-spinner'), 'running falls back to a spinner');
    assert.ok(find('.dts-row--topic', '设计').querySelector('.dts-section-status .dts-spinner'), 'the group slot shares the fallback');
    assert.ok(find('.dts-row--group').querySelector('.dts-workspace-status .dts-spinner'), 'the workspace slot shares the fallback');

    await act(async () => {
      sessionStatusSource.set(new Map([
        ['ses_0', { running: true }],
        ['ses_1', { running: true, pendingInteraction: { kind: 'question' } }],
      ]));
    });
    await tick();
    assert.ok(find('.dts-row--session', '会话 1').querySelector('.dts-state-dot--warning'), 'pending falls back to the warning dot');
    assert.ok(find('.dts-row--group').querySelector('.dts-workspace-status .dts-state-dot--warning'), 'the workspace falls back to the warning dot');
  } finally {
    global.__noIcons = original;
  }
});

test('the workspace row plus starts a new session in that workspace', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const actionTitles = [...find('.dts-row--group').querySelectorAll('.dts-row__actions .dts-iconbtn')].map((node) => node.getAttribute('title'));
  assert.deepEqual(actionTitles, ['更多操作', '新会话'], 'the hover strip follows the native order: menu, then new session');
  const plus = find('.dts-row--group').querySelector('.dts-row__actions .dts-iconbtn[title="新会话"]');
  assert.equal(plus.getAttribute('aria-label'), '在「One」中新建会话');
  assert.equal(plus.querySelector('svg').getAttribute('data-icon'), 'new-chat', 'it uses the native new-session glyph');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.deepEqual(startSessionArgs, [WORKSPACE], 'the plus starts the session in the row workspace');
  assert.equal(document.querySelector('.dts-dialog'), null, 'and never opens the topic dialog');
});

test('the archived bucket has no new-session button', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_archived'],
    byId: { ...base.byId, ses_archived: { id: 'ses_archived', displayTitle: '旧会话', cwd: 'D:/work/one', updatedAt: 1, blank: false } },
  });
  workspaceSource.set({ ...workspaceSource.getSnapshot(), archivedSessionIds: ['ses_archived'] });
  await mount();
  await act(async () => {
    container.querySelector('.dts-header .dts-iconbtn[aria-label="更多操作"]').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')].find((node) => node.textContent.includes('显示已归档')).dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const archived = find('.dts-row--topic', '已归档');
  assert.ok(archived, 'the archived bucket renders');
  assert.equal(archived.querySelector('.dts-row__actions [title="在此分组下新建会话"]'), null, 'but a bucket is not a topic');
});

test('the create dialog picks the workspace from a dropdown', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const extra = { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 };
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [...workspaceSource.getSnapshot().items, extra] });
  await mount();
  await openTopicCreateDialog();
  const select = document.querySelector('.dts-dialog--settings .dts-select select');
  assert.ok(select, 'a dropdown replaces the segmented switch');
  assert.equal(select.querySelectorAll('option').length, 2, 'one option per workspace');
  assert.equal(select.selectedOptions[0]?.value, WORKSPACE, 'opening from a workspace row preselects it');
});

test('the attach picker hides the provisional New Session', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_blank'],
    byId: { ...base.byId, ses_blank: { id: 'ses_blank', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } } },
  });
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, items: [{ ...workspace.items[0], sessionIds: [...base.ids, 'ses_blank'] }] });
  await mount();
  await openTopicCreateDialog();
  const picker = document.querySelector('.dts-picker');
  assert.ok(picker, 'the attach picker renders');
  const titles = [...picker.querySelectorAll('.dts-picker__title')].map((node) => node.textContent.trim());
  assert.equal(titles.includes('新会话'), false, 'the blank row is not attachable');
  assert.equal(titles.includes('会话 1'), true, 'ordinary sessions stay attachable');
});

test('the attach picker labels each row with its current group', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await openTopicCreateDialog();
  const picker = document.querySelector('.dts-picker');
  const labels = [...picker.querySelectorAll('.dts-picker__row')].map((row) => ({
    title: row.querySelector('.dts-picker__title').textContent.trim(),
    group: row.querySelector('.dts-picker__group').textContent.trim(),
  }));
  assert.deepEqual(labels, [
    { title: '会话 1', group: '默认分组' },
    { title: '会话 2', group: '默认分组' },
    { title: '会话 0', group: '设计' },
  ]);
  assert.equal(labels.some((entry) => entry.group === 'One'), false, 'the workspace title is not repeated on every row');
});

test('the selection toolbar greys out actions that conflict with the selection', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ showArchived: true }));
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_arch2'],
    byId: { ...base.byId, ses_arch2: { id: 'ses_arch2', displayTitle: '归档项2', cwd: 'D:/work/one', updatedAt: Date.now() } },
  });
  workspaceSource.set({ ...workspaceSource.getSnapshot(), archivedSessionIds: ['ses_arch2'] });
  await mount();
  const headerButton = (title) => [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === title);
  await act(async () => {
    headerButton('批量选择').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const toggle = (title) => {
    const row = find('.dts-row--session', title);
    row.querySelector('.dts-check input').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  };
  await act(async () => {
    toggle('会话 1');
    toggle('归档项2');
  });
  await tick();
  const buttonByLabel = (label) => [...container.querySelectorAll('.dts-selectbar .dts-iconbtn')].find((node) => node.getAttribute('aria-label') === label);
  assert.equal(container.querySelector('.dts-selectbar__count').textContent.trim(), '已选 2 个会话');
  assert.equal(buttonByLabel('归档').disabled, true, 'an archived row in the selection blocks 归档');
  assert.equal(buttonByLabel('取消归档').disabled, true, 'an unarchived row in the selection blocks 取消归档');
  assert.equal(buttonByLabel('移动到分组').disabled, true, 'archived rows cannot be re-filed');
  assert.equal(buttonByLabel('永久删除').disabled, false, 'deleting stays available for both kinds');
  assert.equal(container.querySelector('.dts-selectbar__hint').textContent.trim(), '已归档与未归档会话不能一起处理');
  await act(async () => {
    toggle('归档项2');
  });
  await tick();
  assert.equal(buttonByLabel('归档').disabled, false, 'unarchived-only selection can archive');
  assert.equal(buttonByLabel('取消归档').disabled, true, 'and still cannot unarchive');
  assert.equal(buttonByLabel('移动到分组').disabled, false);
  assert.equal(container.querySelector('.dts-selectbar__hint'), null, 'the mixed-state hint clears with the selection');
});

test('selection mode leaves the provisional New Session out of the batch', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    current: 'ses_blank',
    ids: [...base.ids, 'ses_blank'],
    byId: {
      ...base.byId,
      ses_blank: { id: 'ses_blank', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } },
    },
  });
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, items: [{ ...workspace.items[0], sessionIds: [...base.ids, 'ses_blank'] }] });
  await mount();
  assert.ok(find('.dts-row--session', '新会话'), 'the placeholder renders at rest');
  const headerButton = (title) => [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === title);
  await act(async () => {
    headerButton('批量选择').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(find('.dts-row--session', '新会话'), undefined, 'the placeholder steps out of the selection list');
  assert.equal(container.querySelector('.dts-selectbar__count').textContent.trim(), '已选 0 个会话');
  await act(async () => {
    find('.dts-row--topic', '默认分组').dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '选择此分组全部会话')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(container.querySelector('.dts-selectbar__count').textContent.trim(), '已选 2 个会话', 'selecting the group skips the placeholder');
});

test('batch move is disabled when the selection includes an ungrouped session', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_stray'],
    byId: { ...base.byId, ses_stray: { id: 'ses_stray', displayTitle: '游离会话', cwd: 'D:/elsewhere', updatedAt: Date.now() } },
  });
  await mount();
  const headerButton = (title) => [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === title);
  await act(async () => {
    headerButton('批量选择').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const toggle = (title) => {
    const row = find('.dts-row--session', title);
    row.querySelector('.dts-check input').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  };
  await act(async () => {
    toggle('会话 1');
    toggle('游离会话');
  });
  await tick();
  const buttonByLabel = (label) => [...container.querySelectorAll('.dts-selectbar .dts-iconbtn')].find((node) => node.getAttribute('aria-label') === label);
  const move = buttonByLabel('移动到分组');
  assert.equal(move.disabled, true, 'an ungrouped row has no workspace to move within');
  assert.equal(move.title, '未分组会话没有工作区，不能移动到分组');
  assert.equal(buttonByLabel('归档').disabled, false, 'archive remains available');
  await act(async () => {
    toggle('游离会话');
  });
  await tick();
  assert.equal(buttonByLabel('移动到分组').disabled, false, 'the remaining workspace-only selection can move');
});

test('batch move is disabled when the selection spans two workspaces', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_two'],
    byId: { ...base.byId, ses_two: { id: 'ses_two', displayTitle: 'Two 会话', cwd: 'D:/work/two', updatedAt: Date.now() } },
  });
  const snapshot = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...snapshot,
    items: [...snapshot.items, { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: ['ses_two'], createdAt: 2, updatedAt: 2 }],
  });
  await mount();
  const headerButton = (title) => [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === title);
  await act(async () => headerButton('批量选择').dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  const toggle = (title) => find('.dts-row--session', title)
    .querySelector('.dts-check input')
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  await act(async () => {
    toggle('会话 1');
    toggle('Two 会话');
  });
  await tick();
  const buttonByLabel = (label) => [...container.querySelectorAll('.dts-selectbar .dts-iconbtn')].find((node) => node.getAttribute('aria-label') === label);
  assert.equal(buttonByLabel('移动到分组').disabled, true, 'a cross-workspace selection cannot be moved as one batch');
  assert.equal(buttonByLabel('移动到分组').title, '所选会话来自多个工作区，不能一次移动分组');
  await act(async () => toggle('Two 会话'));
  await tick();
  assert.equal(buttonByLabel('移动到分组').disabled, false, 'one workspace remains movable');
});

test('exiting selection mode clears the selection', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const headerButton = (title) => [...container.querySelectorAll('.dts-header .dts-iconbtn')].find((node) => node.getAttribute('title') === title);
  await act(async () => {
    headerButton('批量选择').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    const row = find('.dts-row--session', '会话 1');
    row.querySelector('.dts-check input').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await tick();
  assert.ok(container.querySelector('.dts-row--session.is-selected'), 'the row highlights while selected');
  await act(async () => {
    headerButton('退出选择').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(container.querySelector('.dts-row--session.is-selected'), null, 'no stale highlight survives the exit');
  assert.equal(container.querySelector('.dts-selectbar'), null);
});

test('an empty topic name explains itself once the field is touched', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await openTopicCreateDialog();
  const input = document.querySelector('.dts-dialog .dts-input');
  assert.equal(document.querySelector('.dts-dialog .dts-field__hint.is-error'), null, 'an untouched field stays quiet');
  await act(async () => {
    input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
  });
  await tick();
  const hint = document.querySelector('.dts-dialog .dts-field__hint.is-error');
  assert.ok(hint, 'the touched empty field explains what is missing');
  assert.equal(hint.textContent, '请填写分组名称');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '有名字了');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog .dts-field__hint.is-error'), null, 'typing clears the hint');
});

test('a name that is taken or illegal is refused in the field', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await openTopicCreateDialog();
  const input = document.querySelector('.dts-dialog .dts-input');
  const createButton = () => [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.trim() === '创建');
  const hint = () => document.querySelector('.dts-dialog .dts-field__hint.is-error');
  const type = (value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  await act(async () => type('设计'));
  await tick();
  assert.equal(hint().textContent, '该工作区已有同名分组', 'a duplicate name is called out in the field');
  assert.equal(createButton().disabled, true);
  assert.equal(calls.some((call) => call.url.endsWith('/topics/create')), false, 'nothing is sent');
  await act(async () => type('非法\u0001字符'));
  await tick();
  assert.equal(hint().textContent, '分组名称不能包含控制字符', 'control characters are illegal');
  assert.equal(createButton().disabled, true);
  await act(async () => type('真的新分组'));
  await tick();
  assert.equal(hint(), null, 'a usable name clears the hint');
  assert.equal(createButton().disabled, false);
});

test('Enter cannot submit the same create dialog twice while the first request is in flight', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  let release;
  responseOverrides[`${API}/topics/create`] = () => new Promise((resolve) => { release = resolve; });
  await mount();
  await openTopicCreateDialog();
  const input = document.querySelector('.dts-dialog .dts-input');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setter.call(input, '只创建一次');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await tick();
  const creates = () => calls.filter((call) => call.url.endsWith('/topics/create'));
  await act(async () => {
    for (let index = 0; index < 2; index += 1) {
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }
  });
  await tick();
  assert.equal(creates().length, 1, 'the synchronous busy gate drops the second Enter');
  await act(async () => {
    release({
      ok: true,
      result: {
        revision: 5,
        result: { topic: { id: 'tp_once', name: '只创建一次', emoji: '', order: 1, createdAt: 1 } },
      },
    });
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog'), null, 'the successful request closes the dialog');
});

test('dragging a workspace row reorders the workspaces', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const snapshot = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...snapshot,
    items: [...snapshot.items, { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 }],
  });
  await mount();
  const titles = () => [...container.querySelectorAll('.dts-row--group .dts-row__text')].map((node) => node.textContent);
  assert.deepEqual(titles(), ['One', 'Two']);
  const rows = [...container.querySelectorAll('.dts-row--group')];
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    rows[0].dispatchEvent(start);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer([]);
    rows[1].dispatchEvent(drop);
  });
  await tick();
  assert.deepEqual(titles(), ['Two', 'One'], 'the dragged workspace lands where it was dropped');
});

test('dragging a topic row reorders the topics of that workspace', async () => {
  responseOverrides[`${API}/state`] = () => ({
    ok: true,
    result: {
      ...stateResult().result,
      workspaces: {
        [WORKSPACE]: {
          topics: [
            { id: 'tp_default', name: '默认分组', emoji: '', order: -1, createdAt: 0, system: true },
            { id: 'tp_a', name: 'A', emoji: '', order: 0, createdAt: 1 },
            { id: TOPIC, name: '设计', emoji: '', order: 1, createdAt: 2 },
          ],
          assignments: {},
        },
      },
    },
  });
  responseOverrides[`${API}/topics/reorder`] = () => ({ ok: true, result: { revision: 5, result: { topics: [] } } });
  await mount();
  const rows = [...container.querySelectorAll('.dts-row--topic')];
  assert.equal(rows.length, 3, 'default group plus two topics');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    rows[1].dispatchEvent(start);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer([]);
    rows[2].dispatchEvent(drop);
  });
  await tick();
  const call = calls.find((entry) => entry.url.endsWith('/topics/reorder'));
  assert.ok(call, 'the new order is written to the sidecar');
  assert.deepEqual(call.body.topicIds, ['tp_default', TOPIC, 'tp_a']);
  assert.equal(call.body.workspaceId, WORKSPACE);

  // The default group drags too: being first is only its starting position.
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    rows[0].dispatchEvent(start);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer([]);
    rows[2].dispatchEvent(drop);
  });
  await tick();
  const last = calls.filter((entry) => entry.url.endsWith('/topics/reorder')).pop();
  assert.deepEqual(last.body.topicIds, ['tp_a', TOPIC, 'tp_default'], 'the default group can be filed anywhere');
});

test('a topic drag marks only the default group of the workspace being dragged in', async () => {
  // `tp_default` is the same id in every workspace; matching the insertion line on the id
  // alone drew it beside every workspace's default group.
  responseOverrides[`${API}/state`] = () => {
    const payload = stateResult();
    payload.result.workspaces = {
      ...payload.result.workspaces,
      ws_two: {
        topics: [{ id: 'tp_default', name: '默认分组', emoji: '', order: -1, createdAt: 0, system: true }],
        assignments: {},
      },
    };
    return payload;
  };
  const one = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...one,
    items: [
      one.items[0],
      { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 },
    ],
  });
  await mount();

  const groups = [...container.querySelectorAll('.dts-group')];
  const [oneDefault, oneTopic] = groups[0].querySelectorAll('.dts-row--topic');
  const twoDefault = groups[1].querySelector('.dts-row--topic');
  assert.ok(oneDefault.textContent.includes('默认分组'));
  assert.ok(twoDefault.textContent.includes('默认分组'));

  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    oneTopic.dispatchEvent(start);
    const over = new window.Event('dragover', { bubbles: true, cancelable: true });
    over.dataTransfer = makeDataTransfer([]);
    oneDefault.dispatchEvent(over);
  });
  await tick();

  const marked = (row) => row.classList.contains('is-dropbefore') || row.classList.contains('is-dropafter');
  assert.equal(marked(oneDefault), true, 'the hovered workspace default group shows the insertion line');
  assert.equal(marked(twoDefault), false, 'the other workspace default group stays clean');

  await act(async () => oneTopic.dispatchEvent(new window.Event('dragend', { bubbles: true })));
  await tick();
  assert.equal(marked(oneDefault), false, 'ending the drag clears the line');
});

test('dragging a session onto another session reorders them', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const rowFor = (title) => find('.dts-row--session', title);
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_1']);
    rowFor('会话 1').dispatchEvent(start);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer(['ses_1']);
    rowFor('会话 2').dispatchEvent(drop);
  });
  await tick();
  assert.equal(calls.some((entry) => entry.url.endsWith('/assign')), false, 'reordering is not a re-file');
  const order = [...container.querySelectorAll('.dts-row--session .dts-row__text')].map((node) => node.textContent);
  assert.equal(order.indexOf('会话 2') < order.indexOf('会话 1'), true, 'the dropped row follows its target');
  const saved = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1')).sessionOrder;
  // The whole workspace order is persisted (not just the rows one topic section happened to
  // show), so a reorder can never drop a session out of the manual order.
  assert.deepEqual(saved[WORKSPACE], ['ses_0', 'ses_2', 'ses_1']);
});

test('a session drag opts a sibling row into the reorder drop and clears the hint on dragend', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const source = find('.dts-row--session', '会话 1');
  const target = find('.dts-row--session', '会话 2');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_1']);
    source.dispatchEvent(start);
  });
  const over = new window.Event('dragover', { bubbles: true, cancelable: true });
  over.dataTransfer = makeDataTransfer(['ses_1']);
  await act(async () => target.dispatchEvent(over));
  assert.equal(over.defaultPrevented, true, 'the sibling row allows the drop, which is what makes drop fire in a browser');
  assert.equal(target.classList.contains('is-dropafter'), true, 'the insertion line marks where the row would land');
  await act(async () => source.dispatchEvent(new window.Event('dragend', { bubbles: true })));
  await tick();
  assert.equal(target.classList.contains('is-dropafter'), false, 'cancelling the drag clears the insertion line');
});

test('a session dragged from another topic can be dropped on a row of that topic', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const source = find('.dts-row--session', '会话 1');
  const target = find('.dts-row--session', '会话 0');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_1']);
    source.dispatchEvent(start);
  });
  const over = new window.Event('dragover', { bubbles: true, cancelable: true });
  over.dataTransfer = makeDataTransfer(['ses_1']);
  await act(async () => target.dispatchEvent(over));
  assert.equal(over.defaultPrevented, true, 'a row of a different topic accepts a file drop');

  await act(async () => {
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer(['ses_1']);
    target.dispatchEvent(drop);
  });
  const assign = calls.find((entry) => entry.url.endsWith('/assign'));
  assert.ok(assign, 'dropping on the row files the session');
  assert.equal(assign.body.topicId, TOPIC);
});

test('dragging a topic folds its siblings on the slow, staggered curve', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const source = find('.dts-row--topic', '设计');
  const sibling = find('.dts-row--topic', '默认分组');
  const siblingSection = sibling.closest('.dts-section');
  const collapse = siblingSection.querySelector('.dts-collapse');
  assert.equal(sibling.getAttribute('aria-expanded'), 'true');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    source.dispatchEvent(start);
  });
  await tick();
  assert.equal(source.getAttribute('aria-expanded'), 'false', 'the dragged group folds too, so its body stops covering the targets');
  assert.equal(sibling.getAttribute('aria-expanded'), 'false', 'other groups in the workspace fold away');
  assert.ok(collapse.classList.contains('is-collapsed'), 'their bodies close');
  assert.ok(collapse.classList.contains('is-focusing'), 'the fold uses the slower drag curve');
  assert.equal(collapse.style.getPropertyValue('--dts-collapse-delay'), '60ms', 'and waits its turn in the wave');
  assert.ok(siblingSection.querySelector('.dts-row--session'), 'the folded body stays mounted so the height can animate');
  const sourceSection = source.closest('.dts-section');
  const sourceCollapse = sourceSection.querySelector('.dts-collapse');
  assert.ok(sourceCollapse.classList.contains('is-collapsed'), 'the dragged body closes as well');
  assert.equal(sourceCollapse.style.getPropertyValue('--dts-collapse-delay'), '40ms', 'the wave starts at the dragged row');
  assert.equal(sourceSection.getAttribute('data-dragging'), 'true', 'the lifted section is marked, body included');

  await act(async () => source.dispatchEvent(new window.Event('dragend', { bubbles: true })));
  await tick();
  assert.equal(source.getAttribute('aria-expanded'), 'true', 'releasing restores the dragged group');
  assert.equal(sibling.getAttribute('aria-expanded'), 'true', 'and the rest of the previous fold state');
  assert.equal(collapse.classList.contains('is-focusing'), false, 'and the slow drag curve is gone');
});

test('dragging a session folds the other groups but keeps its own rows', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const source = find('.dts-row--session', '会话 1');
  const ownGroup = find('.dts-row--topic', '默认分组');
  const otherGroup = find('.dts-row--topic', '设计');
  const collapse = otherGroup.closest('.dts-section').querySelector('.dts-collapse');
  assert.equal(otherGroup.getAttribute('aria-expanded'), 'true');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_1']);
    source.dispatchEvent(start);
  });
  await tick();
  assert.equal(ownGroup.getAttribute('aria-expanded'), 'true', 'the source topic keeps its rows, which are the reorder area');
  assert.equal(source.isConnected, true, 'the dragged row stays in the list');
  assert.equal(otherGroup.getAttribute('aria-expanded'), 'false', 'the other groups of the workspace fold away');
  assert.ok(collapse.classList.contains('is-focusing'), 'with the slower drag curve');
  assert.equal(collapse.style.getPropertyValue('--dts-collapse-delay'), '60ms', 'and waits its turn in the wave');
  assert.equal(find('.dts-row--group').getAttribute('aria-expanded'), 'true', 'the workspace itself stays open');

  await act(async () => source.dispatchEvent(new window.Event('dragend', { bubbles: true })));
  await tick();
  assert.equal(otherGroup.getAttribute('aria-expanded'), 'true', 'releasing restores the fold');
  assert.equal(collapse.classList.contains('is-focusing'), false, 'and the drag curve is gone');
});

test('a strip under the last topic appends a dragged topic to the end', async () => {
  responseOverrides[`${API}/state`] = () => ({
    ok: true,
    result: {
      ...stateResult().result,
      workspaces: {
        [WORKSPACE]: {
          topics: [
            { id: 'tp_default', name: '默认分组', emoji: '', order: -1, createdAt: 0, system: true },
            { id: 'tp_a', name: 'A', emoji: '', order: 0, createdAt: 1 },
            { id: TOPIC, name: '设计', emoji: '\u{1F4A1}', order: 1, createdAt: 2 },
          ],
          assignments: {},
        },
      },
    },
  });
  responseOverrides[`${API}/topics/reorder`] = () => ({ ok: true, result: { revision: 5, result: { topics: [] } } });
  await mount();
  const source = find('.dts-row--topic', 'A');
  const last = find('.dts-row--topic', '设计');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    source.dispatchEvent(start);
  });
  await tick();
  const tail = container.querySelector('.dts-drop-tail');
  assert.ok(tail, 'a taller append target appears under the last group');

  const over = new window.Event('dragover', { bubbles: true, cancelable: true });
  over.dataTransfer = makeDataTransfer([]);
  await act(async () => tail.dispatchEvent(over));
  assert.equal(over.defaultPrevented, true, 'the strip accepts the drop');
  assert.equal(last.classList.contains('is-dropafter'), true, 'the insertion line sits after the last group');

  await act(async () => {
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer([]);
    tail.dispatchEvent(drop);
  });
  await tick();
  const call = calls.find((entry) => entry.url.endsWith('/topics/reorder'));
  assert.ok(call, 'the drop writes the new order');
  assert.deepEqual(call.body.topicIds, ['tp_default', TOPIC, 'tp_a'], 'the dragged topic lands last');
  assert.equal(container.querySelector('.dts-drop-tail'), null, 'the strip disappears with the drag');
});

test('dragging a workspace folds the others on the slow, staggered curve', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const snapshot = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...snapshot,
    items: [...snapshot.items, { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 }],
  });
  await mount();
  const [source, sibling] = [...container.querySelectorAll('.dts-row--group')];
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    source.dispatchEvent(start);
  });
  await tick();
  assert.equal(source.getAttribute('aria-expanded'), 'false', 'the dragged workspace folds too, so its body stops covering the other headers');
  assert.equal(sibling.getAttribute('aria-expanded'), 'false', 'the other workspace folds away');
  const collapse = sibling.closest('.dts-group').querySelector('.dts-collapse');
  assert.ok(collapse.classList.contains('is-focusing'), 'with the slower drag curve');
  assert.equal(collapse.style.getPropertyValue('--dts-collapse-delay'), '60ms', 'and a wave delay of its own');
  const sourceCollapse = source.closest('.dts-group').querySelector('.dts-collapse');
  assert.ok(sourceCollapse.classList.contains('is-collapsed'), 'the dragged body closes as well');
  assert.equal(sourceCollapse.style.getPropertyValue('--dts-collapse-delay'), '40ms', 'the wave starts at the dragged row');
  assert.equal(source.closest('.dts-group').getAttribute('data-dragging'), 'true', 'the dragged block reads as lifted');
  assert.equal(source.getAttribute('data-dragging'), null, 'not only its header');
  await act(async () => source.dispatchEvent(new window.Event('dragend', { bubbles: true })));
  await tick();
  assert.equal(source.getAttribute('aria-expanded'), 'true', 'releasing restores the dragged workspace');
  assert.equal(sibling.getAttribute('aria-expanded'), 'true', 'and the others');
  assert.equal(source.closest('.dts-group').getAttribute('data-dragging'), null, 'and the lifted state is cleared');
});

test('a workspace drop glides the whole group, not just its header', async () => {
  // jsdom has no layout and no Web Animations API, so the reorder glide was never executed by
  // the suite — which is how "the attribute sits on the 34px header" survived: the animations
  // ran on the row that moves while the body it belongs to jumped. Both are stubbed here.
  responseOverrides[`${API}/state`] = stateResult;
  const sessions = sessionSource.getSnapshot();
  sessionSource.set({
    ...sessions,
    ids: [...sessions.ids, 'ses_two'],
    byId: { ...sessions.byId, ses_two: { id: 'ses_two', displayTitle: '会话 two', cwd: 'D:/work/two', updatedAt: 1_700_000_000_500, blank: false } },
  });
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...workspace,
    items: [
      { ...workspace.items[0], sessionIds: sessions.ids },
      { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: ['ses_two'], createdAt: 2, updatedAt: 2 },
    ],
  });
  await mount();
  const titles = () => [...container.querySelectorAll('.dts-group')].map((group) => group.querySelector('.dts-row--group .dts-row__text').textContent);
  assert.deepEqual(titles(), ['One', 'Two'], 'two groups are on screen');

  const motionRows = () => [...document.querySelectorAll('[data-dts-motion]')];
  const hostRect = window.Element.prototype.getBoundingClientRect;
  const animated = [];
  window.Element.prototype.getBoundingClientRect = function measure() {
    // Motion rows get a position derived from their document order (40px per row); everything
    // else keeps the shell geometry the rest of the panel is mounted against.
    if (this.hasAttribute?.('data-dts-motion')) {
      const top = motionRows().indexOf(this) * 40;
      return { top, left: 0, width: 200, height: 40, bottom: top + 40, right: 200, x: 0, y: top, toJSON: () => ({}) };
    }
    return hostRect.call(this);
  };
  window.Element.prototype.animate = function animate() {
    const entry = { element: this, motion: this.getAttribute('data-dts-motion'), key: this.getAttribute('data-dts-key'), cancelled: false };
    animated.push(entry);
    return { onfinish: null, cancel: () => { entry.cancelled = true; } };
  };
  const swap = async () => {
    const items = workspaceSource.getSnapshot().items;
    workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [...items].reverse() });
    await tick(50);
  };
  try {
    await swap();
    assert.deepEqual(titles(), ['Two', 'One'], 'the drop reordered the groups');
    assert.deepEqual(animated.map((entry) => entry.key).sort(), ['ws_one', 'ws_two'], 'both groups glide');
    for (const entry of animated) {
      assert.equal(entry.motion, 'workspace');
      assert.ok(entry.element.classList.contains('dts-group'), 'the animated element is the whole group block');
      assert.ok(entry.element.querySelector('.dts-row--group'), 'the block starts at its header');
      assert.ok(entry.element.querySelector('.dts-row--session'), 'and carries the body, not only the header');
    }

    const first = animated.splice(0);
    await swap();
    assert.deepEqual(titles(), ['One', 'Two'], 'a second drop swaps them back');
    assert.equal(animated.length, 2, 'the second drop animates again');
    assert.ok(first.every((entry) => entry.cancelled), 'the in-flight glide is cancelled instead of stacking');
  } finally {
    window.Element.prototype.getBoundingClientRect = hostRect;
    delete window.Element.prototype.animate;
  }
});

test('sessions outside every workspace trail in a virtual 未分组 group', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_stray'],
    byId: { ...base.byId, ses_stray: { id: 'ses_stray', displayTitle: '游离会话', cwd: 'D:/elsewhere', updatedAt: Date.now(), blank: false } },
  });
  await mount();
  const groups = [...container.querySelectorAll('.dts-row--group')];
  const virtual = groups[groups.length - 1];
  assert.ok(virtual.textContent.includes('未分组'), 'the trailing group is 未分组');
  const virtualGroup = virtual.closest('.dts-group');
  assert.ok([...virtualGroup.querySelectorAll('.dts-row--session')].some((row) => row.textContent.includes('游离会话')), 'it lives in the virtual group');
  assert.equal(virtual.getAttribute('draggable') !== 'true', true, '未分组 cannot be dragged');
  assert.equal(virtual.querySelector('.dts-row__actions'), null, 'it offers no workspace actions');
  assert.equal(virtualGroup.querySelector('.dts-row--topic'), null, '未分组 shows no group row');

  await act(async () => {
    virtualGroup.querySelector('.dts-row--session .dts-row__actions .dts-iconbtn').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-pop--menu').textContent.includes('移动到分组'), false, 'a session with no workspace cannot be moved to a topic');
});

test('sessions inside 未分组 reorder against its own full set, not an empty baseline', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_stray_a', 'ses_stray_b'],
    byId: {
      ...base.byId,
      ses_stray_a: { id: 'ses_stray_a', displayTitle: '游离 A', cwd: 'D:/elsewhere', updatedAt: 1_700_000_002_000, blank: false },
      ses_stray_b: { id: 'ses_stray_b', displayTitle: '游离 B', cwd: 'D:/elsewhere', updatedAt: 1_700_000_001_000, blank: false },
    },
  });
  await mount();
  const rowFor = (title) => find('.dts-row--session', title);
  assert.equal([...container.querySelectorAll('.dts-row--session')].filter((row) => row.textContent.includes('游离 A')).length, 1, 'the virtual group renders the strays');

  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_stray_a']);
    rowFor('游离 A').dispatchEvent(start);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer(['ses_stray_a']);
    rowFor('游离 B').dispatchEvent(drop);
  });
  await tick();

  const saved = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1')).sessionOrder;
  assert.deepEqual(saved.__ungrouped__, ['ses_stray_b', 'ses_stray_a'], 'the drop persists the reordered bucket');
  assert.deepEqual(saved[WORKSPACE], undefined, 'and does not invent a workspace order');
  const titles = [...container.querySelectorAll('.dts-row--session')]
    .map((row) => row.querySelector('.dts-row__text').textContent)
    .filter((title) => title.startsWith('游离'));
  assert.deepEqual(titles, ['游离 B', '游离 A'], 'the rendered rows follow the saved order');
});

test('archived orphans get their own bucket under the virtual 未分组 group', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_orphan'],
    byId: {
      ...base.byId,
      ses_orphan: { id: 'ses_orphan', displayTitle: '归档孤儿', cwd: '', updatedAt: Date.now(), blank: false },
    },
  });
  workspaceSource.set({ ...workspaceSource.getSnapshot(), archivedSessionIds: ['ses_orphan'] });
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ showArchived: true }));
  await mount();
  assert.ok(find('.dts-row--group', '未分组'), 'an archived orphan still needs a home');
  assert.ok(find('.dts-row--topic', '已归档'), 'it renders in an archived bucket');
  assert.ok(find('.dts-row--session', '归档孤儿'), 'so it can be selected and unarchived');
});

test('dragging a workspace can drop just above the virtual 未分组 group', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_stray'],
    byId: { ...base.byId, ses_stray: { id: 'ses_stray', displayTitle: '游离会话', cwd: 'D:/elsewhere', updatedAt: Date.now(), blank: false } },
  });
  const snapshot = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...snapshot,
    items: [...snapshot.items, { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 }],
  });
  await mount();
  const groups = [...container.querySelectorAll('.dts-row--group')];
  const source = groups[0];
  const lastReal = groups[1];
  assert.ok(groups[2].textContent.includes('未分组'));
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    source.dispatchEvent(start);
  });
  await tick();
  const tail = container.querySelector('.dts-drop-tail');
  assert.ok(tail, 'a workspace-sized end strip appears');
  assert.ok(tail.nextElementSibling.querySelector('.dts-row--group').textContent.includes('未分组'), 'it sits directly above 未分组');

  const overVirtual = new window.Event('dragover', { bubbles: true, cancelable: true });
  overVirtual.dataTransfer = makeDataTransfer([]);
  await act(async () => groups[2].dispatchEvent(overVirtual));
  assert.equal(overVirtual.defaultPrevented, false, '未分组 itself stays outside the workspace order');

  const over = new window.Event('dragover', { bubbles: true, cancelable: true });
  over.dataTransfer = makeDataTransfer([]);
  await act(async () => tail.dispatchEvent(over));
  assert.equal(over.defaultPrevented, true, 'the strip accepts the drop');
  assert.equal(lastReal.classList.contains('is-dropafter'), true, 'the line marks the end of the draggable workspaces');

  await act(async () => {
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    drop.dataTransfer = makeDataTransfer([]);
    tail.dispatchEvent(drop);
  });
  await tick();
  const saved = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1')).workspaceOrder;
  assert.deepEqual(saved, ['ws_two', WORKSPACE], 'the dropped workspace lands above 未分组');
  assert.ok(!saved.includes('__ungrouped__'), 'the virtual group never enters the workspace order');
});

test('a clipped session title makes one linear CSS pass to its end and resets on leave', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 1');
  const text = row.querySelector('.dts-row__text');
  const scroll = row.querySelector('.dts-row__scroll');
  Object.defineProperties(text, { scrollWidth: { value: 240 }, clientWidth: { value: 120 } });
  await act(async () => {
    row.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, view: window }));
  });

  // jsdom exposes the animation declaration but doesn't advance CSS timelines. The underlying
  // transform is also the final position once the animation ends or motion is reduced.
  assert.equal(text.style.getPropertyValue('--dts-marquee-x'), '-120px');
  assert.equal(text.style.getPropertyValue('--dts-marquee-duration'), '4000ms');
  const moving = getComputedStyle(scroll);
  assert.equal(moving.animation, 'dts-marquee-travel var(--dts-marquee-duration) linear');
  assert.equal(moving.transform, 'translateX(var(--dts-marquee-x))');
  assert.equal(getComputedStyle(text).textOverflow, 'clip');

  await act(async () => {
    row.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, view: window }));
  });
  assert.equal(getComputedStyle(scroll).transform, 'none');
  assert.equal(getComputedStyle(text).textOverflow, 'ellipsis');
  assert.equal(text.style.getPropertyValue('--dts-marquee-duration'), '');
});

test('a title clipped by less than the dead zone does not move', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 1');
  const text = row.querySelector('.dts-row__text');
  Object.defineProperties(text, { scrollWidth: { value: 124 }, clientWidth: { value: 120 } });
  await act(async () => {
    row.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, view: window }));
  });
  assert.equal(text.classList.contains('is-marquee'), false);
  assert.equal(getComputedStyle(text).textOverflow, 'ellipsis');
});

test('the collapsed rail routes its new session and search through the panel', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  assert.ok(container.querySelector('.dts-header'), 'the panel starts visible');

  const frame = document.querySelector('[data-shell-overlay]').parentElement;
  frame.setAttribute('data-sidebar-collapsed', '');
  await tick(200);
  assert.equal(container.querySelector('.dts-header'), null, 'the panel steps aside for the rail');

  const railButton = (className, label) => {
    const button = document.createElement('button');
    button.className = className;
    button.setAttribute('aria-label', label);
    frame.append(button);
    return button;
  };
  const newSessionButton = railButton('_2H3hWW_newSession', '新建会话');
  let hostNewSessionClicks = 0;
  newSessionButton.addEventListener('click', () => { hostNewSessionClicks += 1; });
  await act(async () => {
    newSessionButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await tick();
  assert.equal(hostNewSessionClicks, 0, 'the rail’s new session is fully handled by the plugin');
  assert.equal(toggleSidebarCalls, 1, 'the rail’s new session reopens the sidebar first');
  assert.equal(startSessionCalls, 1, 'and then runs the host command the panel re-files');
  assert.equal(startSessionArgs[0], undefined, 'without a workspace hint, exactly like the expanded button');

  const addWorkspaceButton = railButton('_2H3hWW_addWorkspace', '添加工作区');
  let hostAddWorkspaceClicks = 0;
  addWorkspaceButton.addEventListener('click', () => { hostAddWorkspaceClicks += 1; });
  await act(async () => {
    addWorkspaceButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await tick();
  assert.equal(hostAddWorkspaceClicks, 1, 'the host’s own picker flow still receives the click');
  assert.equal(toggleSidebarCalls, 1, 'the sidebar stays collapsed while the rail picker is open');

  const baseWorkspace = workspaceSource.getSnapshot();
  await act(async () => {
    workspaceSource.set({
      ...baseWorkspace,
      items: [...baseWorkspace.items, { workspaceId: 'ws_added', path: 'D:/work/added', title: 'Added', sessionIds: [], createdAt: 3, updatedAt: 3 }],
    });
  });
  await tick();
  assert.equal(toggleSidebarCalls, 2, 'and reopens as soon as the new workspace lands');

  const searchButton = railButton('_9lTDKa_searchButton', '搜索会话');
  await act(async () => {
    searchButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await tick();
  assert.equal(toggleSidebarCalls, 3, 'and its search reopens the sidebar');

  frame.removeAttribute('data-sidebar-collapsed');
  await tick(200);
  await tick(300);
  assert.ok(container.querySelector('.dts-header__search'), 'where the panel opens its own search');
});

test('a cancelled rail add does not expand for a later workspace addition', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const frame = document.querySelector('[data-shell-overlay]').parentElement;
  frame.setAttribute('data-sidebar-collapsed', '');
  await tick(200);
  const railButton = (className, label) => {
    const button = document.createElement('button');
    button.className = className;
    button.setAttribute('aria-label', label);
    frame.append(button);
    return button;
  };
  const add = railButton('_2H3hWW_addWorkspace', '添加工作区');
  await act(async () => {
    add.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await tick();
  assert.equal(toggleSidebarCalls, 0, 'the picker stays in the rail');

  const newSession = railButton('_2H3hWW_newSession', '新建会话');
  await act(async () => {
    newSession.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await tick();
  assert.equal(toggleSidebarCalls, 1, 'the explicit new session expands once');

  const base = workspaceSource.getSnapshot();
  await act(async () => {
    workspaceSource.set({
      ...base,
      items: [...base.items, { workspaceId: 'ws_late', path: 'D:/work/late', title: 'Late', sessionIds: [], createdAt: 3, updatedAt: 3 }],
    });
  });
  await tick();
  assert.equal(toggleSidebarCalls, 1, 'the abandoned add intent was cleared by the new session');
});

test('the create dialog offers the host emoji list and submits the chosen glyph', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/topics/create`] = () => ({ ok: true, result: { revision: 9, result: { topic: { id: 'tp_new', name: 'x' } } } });
  await mount();
  await openTopicCreateDialog();
  const dialog = document.querySelector('.dts-dialog');
  assert.ok(dialog.classList.contains('dts-dialog--settings'), 'the create dialog uses the settings shell');
  assert.ok(dialog.querySelector('.dts-dialog__description'), 'with a settings-style introduction');
  assert.ok(dialog.textContent.includes('工作区'), 'and names the workspace field');
  const swatches = [...document.querySelectorAll('.dts-emojis__item')];
  assert.equal(swatches.length, 5, 'four host glyphs plus the no-marker option');
  const none = swatches[0].querySelector('.dts-dash');
  assert.ok(none, 'the first choice clears the marker');
  assert.equal(none.textContent, '-', 'and shows the - symbol');
  await act(async () => {
    swatches[3].dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  const input = document.querySelector('.dts-dialog .dts-input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '图标测试');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.trim() === '创建').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const create = calls.find((call) => call.url.endsWith('/topics/create'));
  assert.ok(create, 'the create request reached the host');
  assert.equal(create.body.name, '图标测试');
  assert.equal(create.body.emoji, '\u{1F3A8}', 'the third glyph was submitted');
});

test('clicking the icon field label does not clear the topic marker', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '重命名分组')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const picker = document.querySelector('.dts-dialog .dts-emojis');
  assert.ok(picker, 'the edit dialog offers the marker picker');
  const label = picker.closest('.dts-field').querySelector('.dts-field__label');
  const activeBefore = picker.querySelector('.dts-emojis__item.is-active')?.textContent.trim();
  await act(async () => label.dispatchEvent(new window.Event('click', { bubbles: true })));
  assert.equal(
    picker.querySelector('.dts-emojis__item.is-active')?.textContent.trim(),
    activeBefore,
    'clicking the label must not activate the first (no-marker) radio',
  );
});

test('a failed delete retry is visible in the result phase', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/delete/preview`] = () => ({
    ok: true,
    result: {
      items: [{ sessionId: 'ses_1', blockers: [] }],
      rootAvailable: true,
      hardBlocked: false,
      running: 0,
      subagents: 0,
      bytes: 1,
    },
  });
  let executions = 0;
  responseOverrides[`${API}/delete/execute`] = () => {
    executions += 1;
    if (executions === 1) {
      return {
        ok: true,
        result: {
          summary: { deleted: 0, skipped: 0, failed: 1, partial: 0, subagents: 0 },
          items: [{ sessionId: 'ses_1', status: 'failed', code: 'boom', error: 'first failure', notes: [], subagentsRemoved: [] }],
        },
      };
    }
    return { ok: false, status: 500, error: 'retry failed', code: 'internal' };
  };
  await mount();
  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '永久删除')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const ack = document.querySelector('.dts-ack input');
  await act(async () => ack.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window })));
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.trim() === '永久删除')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const retry = [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.includes('重试'));
  assert.ok(retry, 'the failed item is offered for retry');
  await act(async () => retry.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.equal(executions, 2);
  assert.match(document.querySelector('.dts-dialog')?.textContent ?? '', /retry failed/, 'the retry error is rendered instead of silently swallowed');
});

test('the create dialog refuses more than the sidecar batch limit', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const many = makeSessions(205);
  sessionSource.set(many);
  workspaceSource.set({
    ...workspaceSource.getSnapshot(),
    items: [{ workspaceId: WORKSPACE, path: 'D:/work/one', title: 'One', sessionIds: many.ids, createdAt: 1, updatedAt: 1 }],
  });
  await mount();
  await openTopicCreateDialog();
  const input = document.querySelector('.dts-dialog .dts-input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '超限测试');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    document.querySelector('.dts-picker__bar .dts-linkbtn').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const create = [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.trim() === '创建');
  assert.equal(create.disabled, true, 'the create button is disabled above the sidecar cap');
  assert.ok(
    document.querySelector('.dts-dialog .dts-field__hint.is-error')?.textContent.includes('200'),
    'and the limit explains why',
  );
});

test('creating a topic from the move dialog files the sessions in one write', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/topics/create`] = () => ({
    ok: true,
    result: { revision: 9, result: { topic: { id: 'tp_new', name: '移动组', emoji: '' } } },
  });
  await mount();
  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.includes('移动到分组'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-dialog .dts-btn')]
      .find((node) => node.textContent.includes('新建分组并放入'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const input = document.querySelector('.dts-dialog .dts-input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '移动组');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    [...document.querySelectorAll('.dts-dialog .dts-btn')]
      .find((node) => node.textContent.trim() === '创建')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const create = calls.find((call) => call.url.endsWith('/topics/create'));
  assert.ok(create, 'the group is created');
  assert.deepEqual(create.body.sessionIds, ['ses_1'], 'with the selected session in the same write');
  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'no second, independently-failing write');
});

test('a blocked delete offers a recheck instead of forcing a reopen', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  let previews = 0;
  responseOverrides[`${API}/delete/preview`] = () => {
    previews += 1;
    return {
      ok: true,
      result: {
        items: [{ sessionId: 'ses_1', blockers: [{ code: 'locked', severity: 'hard', message: '刚被写入' }] }],
        rootAvailable: true,
        hardBlocked: true,
        running: 0,
        subagents: 0,
        bytes: 0,
      },
    };
  };
  await mount();
  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '永久删除')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const recheck = [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.trim() === '重新检查');
  assert.ok(recheck, 'the ready phase offers a recheck for a hard-blocked item');
  const ack = document.querySelector('.dts-ack input');
  await act(async () => { ack.click(); });
  await tick();
  assert.equal(ack.checked, true, 'the acknowledgement can be given');
  await act(async () => recheck.dispatchEvent(new window.Event('click', { bubbles: true })));
  await tick();
  assert.equal(previews, 2, 'the preview is re-read');
  assert.equal(
    document.querySelector('.dts-ack input').checked,
    false,
    'and the old acknowledgement does not survive a fresh preview',
  );
});

test('a session that starts running after the preview is not deleted silently', async () => {
  // A running session is only a *soft* blocker: the host stops it and deletes it. The
  // acknowledgement belongs to the list on screen, so a session that started a turn after that
  // read must force a re-confirmation instead of being killed behind the summary's back.
  responseOverrides[`${API}/state`] = stateResult;
  let previews = 0;
  const preview = (running) => ({
    ok: true,
    result: {
      items: [{ sessionId: 'ses_1', running, blockers: [] }],
      rootAvailable: true,
      hardBlocked: false,
      running: running ? 1 : 0,
      subagents: 0,
      bytes: 0,
    },
  });
  responseOverrides[`${API}/delete/preview`] = () => {
    previews += 1;
    return preview(previews > 1);
  };
  // A valid execute answer, so a regression shows up as "it deleted" instead of a render crash.
  responseOverrides[`${API}/delete/execute`] = () => ({
    ok: true,
    result: {
      summary: { deleted: 1, skipped: 0, failed: 0, partial: 0, subagents: 0 },
      items: [{ sessionId: 'ses_1', status: 'deleted', blockers: [], subagentsRemoved: [] }],
    },
  });
  await mount();
  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '永久删除')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  await act(async () => { document.querySelector('.dts-ack input').click(); });
  await tick();
  const confirm = [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.trim() === '永久删除');
  assert.ok(confirm, 'the confirm button is armed');
  await act(async () => { confirm.dispatchEvent(new window.Event('click', { bubbles: true })); });
  await tick(60);

  assert.equal(previews, 2, 'confirming re-reads the preview');
  assert.equal(calls.some((call) => call.url.endsWith('/delete/execute')), false, 'nothing is deleted');
  assert.equal(document.querySelector('.dts-ack input').checked, false, 'the acknowledgement is withdrawn');
  const summary = document.querySelector('.dts-dialog .dts-result__summary')?.textContent ?? '';
  assert.ok(summary.includes('1'), `the fresh summary shows the running session: ${summary}`);
  assert.ok(
    document.querySelector('.dts-dialog .dts-error')?.textContent.includes('1 个会话开始运行'),
    'and the reason names what changed',
  );
});

test('delete blockers are translated instead of leaking the host Chinese copy', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/delete/preview`] = () => ({
    ok: true,
    result: {
      items: [{ sessionId: 'ses_1', blockers: [{ code: 'locked', severity: 'hard', message: '会话文件刚刚被写入,请稍后重试' }] }],
      rootAvailable: true,
      hardBlocked: true,
      running: 0,
      subagents: 0,
      bytes: 0,
    },
  });
  await mount();
  document.documentElement.lang = 'en-US';
  await tick(60);
  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === 'Delete forever')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const dialog = document.querySelector('.dts-dialog');
  assert.ok(dialog.textContent.includes('The session file was written moments ago'), dialog.textContent);
  assert.ok(!dialog.textContent.includes('刚刚被写入'), 'the host text is not shown for a known code');
});

test('enabling the panel adopts the native workspace expansion once', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_stray'],
    byId: {
      ...base.byId,
      ses_stray: { id: 'ses_stray', displayTitle: '游离会话', cwd: 'D:/elsewhere', updatedAt: 1_700_000_004_000, blank: false },
    },
  });
  // The plugin's stored state is the opposite of the native list: the real workspace was
  // expanded while 未分组 was collapsed.
  const collapsedTopic = `${WORKSPACE}:${TOPIC}`;
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({
    collapsedWorkspaces: ['__ungrouped__'],
    collapsedTopics: [collapsedTopic],
  }));
  const nativeList = document.querySelector('[role="tree"]');
  const nativeWorkspace = document.createElement('div');
  nativeWorkspace.setAttribute('data-row-key', `workspace:${WORKSPACE}`);
  nativeWorkspace.setAttribute('aria-expanded', 'false');
  const nativeUngrouped = document.createElement('div');
  nativeUngrouped.setAttribute('data-row-key', 'workspace:');
  nativeUngrouped.setAttribute('aria-expanded', 'true');
  nativeList.append(nativeWorkspace, nativeUngrouped);

  await mount();
  await tick();

  assert.equal(find('.dts-row--group', 'One').getAttribute('aria-expanded'), 'false', 'the workspace follows the collapsed native row');
  assert.equal(find('.dts-row--group', '未分组').getAttribute('aria-expanded'), 'true', 'the empty native key maps to the virtual bucket');
  const saved = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1'));
  assert.deepEqual(saved.collapsedWorkspaces, [WORKSPACE], 'the adopted state is persisted, replacing the opposite stored one');
  assert.deepEqual(saved.collapsedTopics, [collapsedTopic], 'topic collapse is plugin-only and survives the adoption');

  // Adoption is an activation step, not a two-way mirror: the plugin's own chevron owns the
  // state from here, and the native row is left exactly as the host had it.
  await act(async () => {
    find('.dts-row--group', 'One').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(find('.dts-row--group', 'One').getAttribute('aria-expanded'), 'true', 'the plugin can still expand it');
  assert.equal(nativeWorkspace.getAttribute('aria-expanded'), 'false', 'the covered native row is not rewritten');
  assert.deepEqual(JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1')).collapsedWorkspaces, [], 'and the plugin state follows its own chevron');
});

test('creating a group from the workspace menu expands, scrolls and highlights it', async () => {
  let created = false;
  responseOverrides[`${API}/state`] = () => {
    const state = stateResult();
    if (created) {
      state.result.revision = 9;
      state.result.workspaces[WORKSPACE].topics = [
        { id: 'tp_new', name: '新建组', emoji: '', order: -2, createdAt: 9 },
        ...state.result.workspaces[WORKSPACE].topics,
      ];
    }
    return state;
  };
  responseOverrides[`${API}/topics/create`] = () => {
    created = true;
    return { ok: true, result: { revision: 9, result: { topic: { id: 'tp_new', name: '新建组', emoji: '' } } } };
  };
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ collapsedWorkspaces: [WORKSPACE] }));
  const scrolled = [];
  window.Element.prototype.scrollIntoView = function scrollIntoView(options) {
    scrolled.push({ topic: this.getAttribute('data-dts-topic'), options });
  };
  await mount();
  assert.equal(find('.dts-row--group').getAttribute('aria-expanded'), 'false', 'the workspace starts collapsed');

  await openTopicCreateDialog();
  const input = document.querySelector('.dts-dialog .dts-input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '新建组');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    [...document.querySelectorAll('.dts-dialog .dts-btn')]
      .find((node) => node.textContent.trim() === '创建')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick(80);

  assert.equal(find('.dts-row--group').getAttribute('aria-expanded'), 'true', 'the workspace holding the new group is expanded');
  const row = find('.dts-row--topic', '新建组');
  assert.ok(row, 'the new group is in the tree');
  assert.equal(row.classList.contains('is-revealed'), true, 'and carries the landing highlight');
  assert.deepEqual(scrolled.at(-1), { topic: 'tp_new', options: { block: 'nearest' } }, 'the row was scrolled into view');
  await tick(1700);
  assert.equal(find('.dts-row--topic', '新建组').classList.contains('is-revealed'), false, 'the highlight retires on its own');
});

/** Opens the header ⋯ menu and picks one of its items by label. */
async function pickHeaderMenuItem(label) {
  const trigger = container.querySelector('.dts-header .dts-iconbtn[aria-label="更多操作"]');
  await act(async () => {
    trigger.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const menu = document.querySelector('.dts-pop--menu');
  const labels = [...menu.querySelectorAll('.dts-menu__item')].map((node) => node.querySelector('.dts-menu__label').textContent.trim());
  await act(async () => {
    [...menu.querySelectorAll('.dts-menu__item')]
      .find((node) => node.textContent.trim() === label)
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  return labels;
}

test('the header menu locates the open session inside a folded workspace', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  // The report this command answers: the chat is open on the right while its workspace is
  // folded on the left, so the row cannot be found without opening groups one by one.
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ collapsedWorkspaces: [WORKSPACE] }));
  const scrolled = [];
  window.Element.prototype.scrollIntoView = function scrollIntoView(options) {
    scrolled.push({ id: this.getAttribute('data-dts-key'), options });
  };
  await mount();
  assert.equal(find('.dts-row--group').getAttribute('aria-expanded'), 'false', 'the workspace starts folded');
  assert.equal(container.querySelector('.dts-row--session'), null, 'so no session row is on screen at all');

  const labels = await pickHeaderMenuItem('定位当前会话');
  assert.deepEqual(labels, ['定位当前会话', '显示已归档', '折叠全部', '展开全部', '刷新'], 'the command leads the overflow menu');
  await tick(60);

  assert.equal(find('.dts-row--group').getAttribute('aria-expanded'), 'true', 'the folded workspace is expanded');
  const row = container.querySelector('.dts-row--session[data-dts-key="ses_0"]');
  assert.ok(row, 'the open session row is on screen');
  assert.equal(row.classList.contains('is-located'), true, 'and carries the locate highlight');
  assert.ok(scrolled.some((entry) => entry.id === 'ses_0'), 'and was scrolled into view');
  assert.deepEqual(
    JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1')).collapsedWorkspaces,
    [],
    'the expansion is persisted like one made with the chevron',
  );

  await tick(2500);
  assert.equal(
    container.querySelector('.dts-row--session[data-dts-key="ses_0"]').classList.contains('is-located'),
    false,
    'the highlight retires on its own',
  );
});

test('locating a session that a search hides clears the query and says so', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ searchOpen: true, search: '会话 1' }));
  await mount();
  assert.equal(container.querySelector('.dts-row--session[data-dts-key="ses_0"]'), null, 'the query hides the open session');
  assert.ok(container.querySelector('.dts-row--session[data-dts-key="ses_1"]'), 'while a matching row is shown');

  await pickHeaderMenuItem('定位当前会话');
  await tick(60);

  const saved = JSON.parse(window.localStorage.getItem('dsh-better-workspace:prefs:v1'));
  assert.equal(saved.search, '', 'the query is dropped instead of the command silently failing');
  assert.equal(saved.searchOpen, true, 'the field itself stays open');
  assert.equal(
    container.querySelector('.dts-toast')?.textContent,
    '清除了搜索,已定位到当前会话。',
    'a rewritten view choice is announced',
  );
  const row = container.querySelector('.dts-row--session[data-dts-key="ses_0"]');
  assert.ok(row, 'the open session is on screen');
  assert.equal(row.classList.contains('is-located'), true);
});

test('locating with nothing open says so instead of pointing nowhere', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  // The fixture's rows carry no `retainedBy`, so this leaves `mainSessionId` with nothing.
  sessionSource.set({ ...base, current: null });
  await mount();
  await pickHeaderMenuItem('定位当前会话');
  await tick(60);
  assert.equal(container.querySelector('.dts-toast')?.textContent, '当前没有打开的会话');
  assert.equal(container.querySelector('.dts-row--session.is-located'), null, 'nothing is marked');
});

test('the row menu offers the commands the panel can carry out itself', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const menu = document.querySelector('.dts-pop--menu');
  assert.ok(menu, 'the popover opened');
  const labels = [...menu.querySelectorAll('.dts-menu__item')].map((node) => node.querySelector('.dts-menu__label').textContent.trim());
  assert.deepEqual(labels, ['置顶会话', '重命名', '分叉会话', '归档会话', '复制 Session ID', '在应用中打开', '移动到分组…', '永久删除'], labels.join('|'));
  const hints = [...menu.querySelectorAll('.dts-menu__hint')].map((node) => node.textContent.trim());
  assert.equal(hints.length, 3, 'rename / fork / archive carry the stock shortcut hints');
});

test('the workspace and topic menus open the workspace folder itself', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const revealFrom = async (trigger) => {
    await act(async () => {
      trigger.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();
    await act(async () => {
      [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
        .find((node) => node.querySelector('.dts-menu__label').textContent.trim() === '在文件夹显示')
        .dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();
  };
  await revealFrom(find('.dts-row--group').querySelector('.dts-row__actions .dts-iconbtn[aria-label="更多操作"]'));
  assert.deepEqual(
    calls.find((call) => call.url === 'open-in-app/open')?.body,
    { app: 'explorer', path: 'D:/work/one' },
    'the stock launch route opens the folder itself — not its parent, which /select used to show',
  );
  assert.equal(document.querySelector('.dts-pop--menu'), null, 'the menu closes before the launch');

  await revealFrom(find('.dts-row--topic', '设计').querySelector('.dts-iconbtn[aria-label="更多操作"]'));
  assert.equal(
    calls.filter((call) => call.url === 'open-in-app/open').length,
    2,
    'the topic menu carries the same command for the workspace it lives in',
  );
});

test('show-in-folder is disabled when the host catalog has no file manager', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides['open-in-app/apps'] = () => ({ apps: ['gitbash'] });
  await mount();
  await act(async () => {
    find('.dts-row--group').querySelector('.dts-row__actions .dts-iconbtn[aria-label="更多操作"]')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const item = [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
    .find((node) => node.querySelector('.dts-menu__label').textContent.trim() === '在文件夹显示');
  assert.equal(item.disabled, true, 'the stock workspace menu disables reveal instead of hiding it');
  assert.equal(calls.some((call) => call.method === 'POST' && call.url === 'open-in-app/open'), false);
});

test('the session menu opens the session folder in the chosen app', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides['open-in-app/apps'] = () => ({ apps: ['explorer', 'gitbash'] });
  await mount();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const menu = document.querySelector('.dts-pop--menu');
  const trigger = [...menu.querySelectorAll('.dts-menu__item')]
    .find((node) => node.querySelector('.dts-menu__label').textContent.trim() === '在应用中打开');
  assert.ok(trigger, 'the session menu carries the stock open-in-app entry');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(document.querySelector('.dts-menu__flyout'), null, 'the flyout stays closed until asked for');

  await act(async () => {
    trigger.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const flyout = document.querySelector('.dts-menu__flyout');
  assert.ok(flyout, 'the submenu opens beside its parent item');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(
    [...flyout.querySelectorAll('.dts-menu__item')].map((node) => node.querySelector('.dts-menu__label').textContent.trim()),
    ['文件资源管理器', 'Git Bash'],
    'the host catalog is offered in its own order, with the stock labels',
  );
  assert.deepEqual(
    [...flyout.querySelectorAll('.dts-menu__img')].map((node) => node.getAttribute('src')),
    ['open-in-app/icon/explorer', 'open-in-app/icon/gitbash'],
    'each row carries the real application icon from the stock icon route',
  );

  await act(async () => {
    [...flyout.querySelectorAll('.dts-menu__item')]
      .find((node) => node.querySelector('.dts-menu__label').textContent.trim() === 'Git Bash')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.deepEqual(
    calls.find((call) => call.url === 'open-in-app/open')?.body,
    { app: 'gitbash', path: 'D:/work/one' },
    'the chosen app launches through the stock route with the session cwd',
  );
  assert.equal(document.querySelector('.dts-pop--menu'), null, 'picking an app closes the whole menu');
});

test('a pointerdown inside the portaled submenu does not dismiss the parent menu', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides['open-in-app/apps'] = () => ({ apps: ['explorer', 'gitbash'] });
  await mount();
  await act(async () => {
    find('.dts-row--session', '会话 0').querySelector('.dts-row__act')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '在应用中打开')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const item = [...document.querySelectorAll('.dts-menu__flyout .dts-menu__item')]
    .find((node) => node.textContent.trim() === '文件资源管理器');
  assert.ok(item, 'the flyout renders outside the parent popover (portaled to <body>)');
  await act(async () => {
    item.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  });
  await tick();
  assert.ok(document.querySelector('.dts-pop--menu'), 'the parent menu survives a pointerdown in the submenu');
  assert.ok(document.querySelector('.dts-menu__flyout'), 'and the flyout stays open');
});

test('hovering the open-in-app entry opens its flyout after a moment', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const sub = document.querySelector('.dts-menu__sub');
  assert.ok(sub, 'the entry is a submenu');
  await act(async () => {
    sub.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, view: window }));
  });
  assert.equal(document.querySelector('.dts-menu__flyout'), null, 'not instant: sweeping the menu must not flash submenus');
  await tick(160);
  assert.ok(document.querySelector('.dts-menu__flyout'), 'the delayed hover opens it');
});

test('a session menu keeps its opening anchor when the hover-only trigger loses its box', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 0');
  const trigger = row.querySelector('.dts-row__act');
  await act(async () => {
    row.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, view: window }));
  });
  await tick(520);
  assert.ok(document.querySelector('.dts-tip'), 'the row hover card is open first');
  const box = { left: 200, top: 500, right: 228, bottom: 528, width: 28, height: 28, x: 200, y: 500, toJSON: () => ({}) };
  trigger.getBoundingClientRect = () => box;
  await act(async () => {
    trigger.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const menu = document.querySelector('.dts-pop--menu');
  assert.ok(menu, 'the popover opened');
  assert.equal(document.querySelector('.dts-tip'), null, 'opening the menu dismisses the hover card like the stock browser');
  await act(async () => {
    find('.dts-row--session', '会话 1').dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, view: window }));
  });
  await tick(520);
  assert.equal(document.querySelector('.dts-tip'), null, 'and a later hover cannot put a card back over the menu');
  assert.equal(menu.style.top, '532px', 'it starts under the trigger');
  assert.equal(menu.style.left, '200px', 'its left edge follows the trigger, like the native menu');
  assert.equal(menu.classList.contains('dts-pop--auto'), true, 'it uses native max-content width');
  assert.equal(getComputedStyle(menu).padding, '4px', 'the native menu surface padding');
  const firstItem = menu.querySelector('.dts-menu__item');
  assert.equal(getComputedStyle(firstItem).fontSize, '13px', 'native menu item type size');
  assert.equal(getComputedStyle(firstItem).minHeight, '34px', 'native menu item height');

  // The action strip is display:none unless its row is hovered or focus-within. Opening the
  // menu moves focus into the popover, so moving the pointer away hides the trigger and its
  // rect collapses to 0×0. A later publish must not drag the open menu to the viewport origin.
  trigger.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) });
  sessionStatusSource.set(new Map([['ses_1', { running: true }]]));
  await tick();

  assert.equal(document.querySelector('.dts-pop--menu'), menu, 'the same popover stayed open');
  assert.equal(menu.style.top, '532px', 'it keeps the anchor captured when it opened');
});

test('a tall menu near the bottom of the window flips up instead of losing its tail', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 0');
  const trigger = row.querySelector('.dts-row__act');
  const box = { left: 200, top: 500, right: 228, bottom: 528, width: 28, height: 28, x: 200, y: 500, toJSON: () => ({}) };
  trigger.getBoundingClientRect = () => box;

  // jsdom performs no layout, so report the surface metrics a real session menu has. Its
  // natural height (~294px) fits neither the 224px below the trigger nor the 220px heuristic,
  // and the old placement still opened it downward and clipped 移动到分组/永久删除.
  const proto = window.HTMLElement.prototype;
  const patch = (name, value) => {
    const original = Object.getOwnPropertyDescriptor(proto, name);
    Object.defineProperty(proto, name, {
      configurable: true,
      get() { return this.classList?.contains('dts-pop--menu') ? value : 0; },
    });
    return () => {
      if (original) Object.defineProperty(proto, name, original);
      else delete proto[name];
    };
  };
  const restore = [patch('scrollHeight', 294), patch('offsetWidth', 220)];
  try {
    await act(async () => {
      trigger.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    await tick();
    const menu = document.querySelector('.dts-pop--menu');
    assert.ok(menu, 'the popover opened');
    assert.equal(menu.style.top, '', 'it opens above the trigger rather than past the window bottom');
    assert.equal(menu.style.bottom, '272px', 'its bottom edge stays on the trigger');
    assert.equal(menu.style.maxHeight, '294px', 'the full natural height is allowed above the trigger');
    assert.equal(getComputedStyle(menu).overflowY, 'auto', 'and it scrolls when neither side fits');
  } finally {
    while (restore.length) restore.pop()();
  }
});

test('a permanent delete re-reads the host session list and leaves a deleted open session', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const baseSessions = sessionSource.getSnapshot();
  sessionSource.set({ ...baseSessions, current: 'ses_1' });
  responseOverrides[`${API}/delete/preview`] = () => ({
    ok: true,
    result: {
      items: [{ sessionId: 'ses_1', blockers: [] }],
      rootAvailable: true,
      hardBlocked: false,
      running: 0,
      subagents: 0,
      bytes: 1024,
    },
  });
  responseOverrides[`${API}/delete/execute`] = () => ({
    ok: true,
    result: {
      summary: { deleted: 1, skipped: 0, failed: 0, subagents: 0 },
      items: [{ sessionId: 'ses_1', status: 'deleted', code: null, error: null, notes: [], subagentsRemoved: [] }],
    },
  });
  await mount();
  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '永久删除')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const ack = document.querySelector('.dts-ack input');
  assert.ok(ack, 'the delete dialog reached its ready phase');
  await act(async () => {
    ack.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  });
  await tick();
  const confirm = [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.trim() === '永久删除');
  assert.ok(confirm && !confirm.disabled, 'the acknowledged dialog can delete');
  await act(async () => {
    confirm.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(sessionRefreshCalls, 1, 'the deleted row cannot linger until a manual F5');
  assert.equal(startSessionCalls, 1, 'deleting the open session starts a fresh one');
});

test('rows render the native hover actions and follow the native drag rule', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    current: 'ses_blank',
    ids: [...base.ids, 'ses_blank', 'ses_archived'],
    byId: {
      ...base.byId,
      ses_blank: { id: 'ses_blank', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } },
      ses_archived: { id: 'ses_archived', displayTitle: '归档项', cwd: 'D:/work/one', updatedAt: Date.now() },
    },
  });
  workspaceSource.set({ ...workspaceSource.getSnapshot(), archivedSessionIds: ['ses_archived'], items: [{ ...workspaceSource.getSnapshot().items[0], sessionIds: [...base.ids, 'ses_blank', 'ses_archived'] }] });
  await mount();
  const normal = find('.dts-row--session', '会话 1');
  assert.equal(normal.getAttribute('draggable'), 'true');
  assert.equal(normal.querySelectorAll('.dts-row__act').length, 3, 'ordinary rows keep the stock hover strip');
  const blank = find('.dts-row--session', '新会话');
  assert.ok(blank, 'the current blank session renders');
  assert.notEqual(blank.getAttribute('draggable'), 'true', 'a blank session is not draggable, like the native list');
  assert.equal(blank.querySelector('.dts-row__actions'), null, 'a blank row carries no menu/archive/pin strip');
  assert.equal(blank.querySelector('.dts-row__time'), null, 'a blank row carries no timestamp');
  await act(async () => {
    blank.dispatchEvent(new window.Event('dblclick', { bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog'), null, 'double-click does not offer to rename a blank row');
  await act(async () => {
    blank.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-pop--menu'), null, 'right-click opens no session menu on a blank row');
  const archived = find('.dts-row--session', '归档项');
  assert.equal(archived, undefined, 'archived rows stay hidden until 显示已归档 is on');
});

test('pin from the row strip moves the session to the top of its bucket', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  // The host answers with the complete pin set, most recently pinned first; the panel must
  // re-derive the tree from that snapshot instead of waiting for a manual refresh.
  pinImpl = (id) => {
    const snapshot = workspaceSource.getSnapshot();
    workspaceSource.set({ ...snapshot, pinnedSessionIds: [id, ...snapshot.pinnedSessionIds.filter((entry) => entry !== id)] });
  };
  await mount();
  const defaultSection = () => [...document.querySelectorAll('.dts-section--topic')]
    .find((node) => node.querySelector('.dts-row--topic')?.textContent.includes('默认分组'));
  const bucketIds = () => [...defaultSection().querySelectorAll('.dts-row--session')]
    .map((row) => row.querySelector('.dts-row__text')?.textContent);
  assert.deepEqual(bucketIds(), ['会话 1', '会话 2']);

  const target = find('.dts-row--session', '会话 2');
  const pinButton = target.querySelectorAll('.dts-row__act')[2];
  assert.equal(pinButton.getAttribute('title'), '置顶会话');
  await act(async () => {
    pinButton.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  assert.deepEqual(bucketIds(), ['会话 2', '会话 1'], 'the pinned row leads its bucket');
  const pinnedRow = find('.dts-row--session', '会话 2');
  assert.ok(pinnedRow.querySelector('.dts-row__pin'), 'the pinned marker is rendered');
  assert.equal(pinnedRow.querySelectorAll('.dts-row__act')[2].getAttribute('title'), '取消置顶');
});

test('the menu works without any host-provided slot renderer', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const mod = loadBundle();
  const { Component, props } = applyPlugin(mod);
  const ReactDOMClient = await import('react-dom/client');
  await act(async () => {
    root = ReactDOMClient.createRoot(container);
    root.render(React.createElement(Component, props));
  });
  await tick();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const labels = [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')].map((node) => node.querySelector('.dts-menu__label').textContent.trim());
  assert.deepEqual(labels, ['置顶会话', '重命名', '分叉会话', '归档会话', '复制 Session ID', '在应用中打开', '移动到分组…', '永久删除']);
});

test('the registration only injects slots and declares no foreign seats', async () => {
  // Declaring a seat another package already owns makes the 0.2.1 slot registry throw
  // ("slot ... is already declared"), which takes the whole web boot down with it. The
  // entry must therefore stay a plain list registration.
  responseOverrides[`${API}/state`] = stateResult;
  const mod = loadBundle();
  assert.deepEqual(mod.inject, ['slots'], 'only the slots service is injected');
  let options = null;
  const ctx = {
    effect: (run) => {
      run();
      return { dispose: () => {} };
    },
    get: () => {
      throw new Error('not needed');
    },
    slots: {
      inject: (name, factory) => {
        const entry = factory();
        options = entry.options;
      },
      register: (opts, component) => ({ options: opts, component }),
    },
  };
  mod.apply(ctx, {});
  assert.equal(options.name, 'shell.overlay', 'it registers in the overlay layer');
  assert.equal(options.children, undefined, 'it declares no child seats');
  assert.equal(typeof options.inject, 'function', 'and injects the host actions');
});

test('clicking the menu trigger again closes the popover', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const trigger = find('.dts-header .dts-iconbtn[aria-label="创建"]');
  assert.ok(trigger, 'the create trigger exists');

  await act(async () => {
    trigger.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.ok(document.querySelector('.dts-pop--create'), 'the first click opens the menu');

  // A real pointer fires pointerdown before click. Treating the trigger as "outside" closed
  // the menu on pointerdown and the click reopened it, so it could never be dismissed.
  await act(async () => {
    trigger.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
    trigger.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-pop--create'), null, 'the second click closes it');
});

test('the rename dialog gives focus back to the element that opened it', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 1');
  // The row is a focusable treeitem; make it the active element the way a click would.
  row.focus();
  assert.equal(document.activeElement, row, 'the row holds focus before the dialog opens');

  await act(async () => {
    row.dispatchEvent(new window.Event('dblclick', { bubbles: true }));
  });
  await tick();
  assert.ok(document.querySelector('.dts-dialog'), 'the dialog opened');

  await act(async () => {
    document.querySelector('.dts-dialog').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog'), null, 'Escape closes it');
  // Before the fix the restore target was the dialog's own input, so focus fell to <body>.
  assert.notEqual(document.activeElement, document.body, 'focus does not fall back to the body');
  assert.equal(document.activeElement, row, 'and it returns to the row');
});

test('double-clicking a session row opens the rename dialog', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.dispatchEvent(new window.Event('dblclick', { bubbles: true }));
  });
  await tick();
  const dialog = document.querySelector('.dts-dialog');
  assert.ok(dialog, 'the rename dialog opened');
  assert.equal(dialog.querySelector('.dts-dialog__title').textContent, '重命名会话');
  assert.equal(dialog.querySelector('.dts-input').value, '会话 1');
});

test('saving a session rename goes through the host sessions service', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 1');
  await act(async () => {
    row.dispatchEvent(new window.Event('dblclick', { bubbles: true }));
  });
  await tick();
  const dialog = document.querySelector('.dts-dialog');
  const input = dialog.querySelector('.dts-input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '改名后的会话');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    [...dialog.querySelectorAll('.dts-dialog__foot .dts-btn')]
      .find((node) => node.textContent.trim() === '保存')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  // 0.2.1's `UiWorkspace` has no `renameSession`: the host dialog uses the sessions service.
  // Requiring the missing method made every save fail with "this host build cannot rename".
  assert.deepEqual(sessionRenameCalls, [['ses_1', 'workspaceOperation']], 'the official service carries the rename');
  assert.deepEqual(sessionRenameTitles, ['改名后的会话']);
  assert.equal(document.querySelector('.dts-dialog'), null, 'and the dialog closes after a successful save');
});

test('the composer chip opens a dialog rather than a menu', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const chip = findAnywhere('.dts-composer-topic');
  assert.ok(chip);
  assert.equal(chip.getAttribute('aria-haspopup'), 'dialog');
  await act(async () => {
    chip.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(findAnywhere('.dts-pop--composer')?.getAttribute('role'), 'dialog');
});

test('the composer topic chip shows the open session topic and re-files it', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();
  const chip = findAnywhere('.dts-composer-topic');
  assert.ok(chip, 'the chip sits inside the composer row');
  assert.match(chip.textContent, /设计/, 'and starts on the topic the open session already belongs to');
  await act(async () => {
    chip.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const item = [...document.querySelectorAll('.dts-pop--composer .dts-menu__item')].find((node) => node.textContent.includes('默认分组'));
  assert.ok(item, 'the default group is offered');
  await act(async () => {
    item.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.deepEqual(assign.body.sessionIds, ['ses_0'], 'the open session is the one re-filed');
  assert.equal(assign.body.topicId, 'tp_default', 'picking the default group files into it');
});

test('creating a group from the composer files the open session into it', async () => {
  let state = stateResult();
  responseOverrides[`${API}/state`] = () => state;
  responseOverrides[`${API}/topics/create`] = () => {
    state.result.revision = 9;
    state.result.workspaces[WORKSPACE].topics = [
      { id: 'tp_new', name: '新建组', emoji: '', order: -2, createdAt: 9 },
      ...state.result.workspaces[WORKSPACE].topics,
    ];
    return { ok: true, result: { revision: 9, result: { topic: { id: 'tp_new', name: '新建组', emoji: '' } } } };
  };
  responseOverrides[`${API}/assign`] = (body) => {
    state.result.revision = 10;
    state.result.workspaces[WORKSPACE].assignments = {
      ...state.result.workspaces[WORKSPACE].assignments,
      ...Object.fromEntries((body.sessionIds ?? []).map((id) => [id, body.topicId])),
    };
    return { ok: true, result: { revision: 10, result: { changed: 1 } } };
  };
  await mount();
  const chip = findAnywhere('.dts-composer-topic');
  assert.match(chip.textContent, /设计/, 'the bar starts on the open session topic');
  await act(async () => {
    chip.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const add = [...document.querySelectorAll('.dts-pop--composer .dts-pop__foot .dts-menu__item')]
    .find((node) => node.textContent.includes('新建分组'));
  assert.ok(add, 'the bar offers creating a group');
  await act(async () => {
    add.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const input = document.querySelector('.dts-dialog .dts-input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '新建组');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    [...document.querySelectorAll('.dts-dialog .dts-btn')]
      .find((node) => node.textContent.trim() === '创建')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick(80);
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.ok(assign, 'the open session is filed after the create');
  assert.equal(assign.body.workspaceId, WORKSPACE, 'into the workspace the session belongs to');
  assert.deepEqual(assign.body.sessionIds, ['ses_0'], 'the open session is the one re-filed');
  assert.equal(assign.body.topicId, 'tp_new', 'and the new group is its destination');
  assert.match(findAnywhere('.dts-composer-topic').textContent, /新建组/, 'the bar switches to the new group');
});

test('the composer topic chip survives the sidebar collapsing to the rail', async () => {
  let state = stateResult();
  responseOverrides[`${API}/state`] = () => state;
  responseOverrides[`${API}/assign`] = () => {
    state = stateResult();
    state.result.workspaces[WORKSPACE].assignments = {};
    return { ok: true, result: { revision: 6, result: { changed: 1 } } };
  };
  await mount();
  assert.ok(findAnywhere('.dts-composer-topic'), 'the chip starts in the composer');

  const frame = document.querySelector('.BynINW_frame');
  await act(async () => {
    frame.setAttribute('data-sidebar-collapsed', '');
  });
  await tick(1200);
  assert.equal(find('.dts-overlay'), undefined, 'the panel itself steps aside for the rail');

  const chip = findAnywhere('.dts-composer-topic');
  assert.ok(chip, 'the composer chip belongs to the composer, not the hidden panel');
  assert.match(chip.textContent, /设计/, 'and keeps the open session topic');
  await act(async () => {
    chip.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const item = [...document.querySelectorAll('.dts-pop--composer .dts-menu__item')].find((node) => node.textContent.includes('默认分组'));
  assert.ok(item, 'the topic menu still opens while the panel is hidden');
  await act(async () => {
    item.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.equal(assign.body.topicId, 'tp_default', 'the open session can still be re-filed from the rail');
  assert.match(findAnywhere('.dts-composer-topic').textContent, /默认分组/, 'and the chip reflects the new topic without reopening the sidebar');
});

test('a page that starts in rail still mounts the composer chip', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  document.querySelector('.BynINW_frame').setAttribute('data-sidebar-collapsed', '');
  await mount();
  await tick(300);
  assert.equal(find('.dts-overlay'), undefined, 'the panel never paints while the rail owns the sidebar');
  const chip = findAnywhere('.dts-composer-topic');
  assert.ok(chip, 'the chip is still seated in the composer');
  assert.match(chip.textContent, /设计/, 'and the sidecar was read for it despite the initial rail');
  assert.ok(calls.some((call) => call.url.endsWith(`${API}/state`)), 'the chip triggers the first sidecar read');
});

test('the hidden chip follows a different open session instead of keeping the old one', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await act(async () => {
    document.querySelector('.BynINW_frame').setAttribute('data-sidebar-collapsed', '');
  });
  await tick(1200);
  assert.match(findAnywhere('.dts-composer-topic').textContent, /设计/, 'ses_0 is filed into 设计');

  const snapshot = sessionSource.getSnapshot();
  await act(async () => {
    sessionSource.set({ ...snapshot, current: 'ses_1' });
  });
  await tick(100);
  assert.match(findAnywhere('.dts-composer-topic').textContent, /默认分组/, 'the chip now describes ses_1, not the stale one');
});

test('the composer chip identifies the workspace by the open session, not a duplicated title', async () => {
  const state = stateResult();
  state.result.workspaces[WORKSPACE].assignments = {};
  state.result.workspaces.ws_two = {
    topics: [
      { id: 'tp_default', name: '默认分组', emoji: '', order: -1, createdAt: 0, system: true },
      { id: 'tp_two', name: '二组', emoji: '', order: 0, createdAt: 2 },
    ],
    assignments: { ses_0: 'tp_two' },
  };
  const baseSessions = sessionSource.getSnapshot();
  sessionSource.set({
    ...baseSessions,
    byId: { ...baseSessions.byId, ses_0: { ...baseSessions.byId.ses_0, cwd: 'D:/work/two' } },
  });
  const baseWorkspaces = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...baseWorkspaces,
    items: [
      { workspaceId: WORKSPACE, path: 'D:/work/one', title: 'One', sessionIds: ['ses_1', 'ses_2'], createdAt: 1, updatedAt: 1 },
      { workspaceId: 'ws_two', path: 'D:/work/two', title: 'One', sessionIds: ['ses_0'], createdAt: 2, updatedAt: 2 },
    ],
  });
  responseOverrides[`${API}/state`] = () => state;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  await mount();

  const chip = findAnywhere('.dts-composer-topic');
  assert.match(chip.textContent, /二组/, 'the session record wins over the ambiguous picker title');
  await act(async () => {
    chip.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const item = [...document.querySelectorAll('.dts-pop--composer .dts-menu__item')].find((node) => node.textContent.includes('默认分组'));
  await act(async () => {
    item.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const assign = calls.find((call) => call.url.endsWith('/assign'));
  assert.equal(assign.body.workspaceId, 'ws_two', 'the write goes to the workspace that actually owns the session');
});

test('keyboard activation inside a row does not also open or collapse the row', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const sessionRow = find('.dts-row--session', '会话 1');
  const menuButton = sessionRow.querySelector('.dts-row__act');
  menuButton.focus();
  await act(async () => {
    menuButton.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await tick();
  assert.equal(openSessionCalls, 0, 'Enter on the ⋯ button must not open the session');

  const topic = find('.dts-row--topic', '设计');
  const plus = topic.querySelector('.dts-row__actions .dts-iconbtn[title="在此分组下新建会话"]');
  plus.focus();
  await act(async () => {
    plus.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await tick();
  assert.equal(topic.className.includes('is-collapsed'), false, 'Enter on the topic + must not collapse the topic');
});

test('double-clicking a row action does not fall through to the row rename', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 1');
  const menuButton = row.querySelector('.dts-row__act');
  await act(async () => {
    menuButton.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog'), null, 'the rename dialog stays closed');
});

test('a rejected async session start does not claim a later blank into the topic', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/assign`] = () => ({ ok: true, result: { revision: 6, result: { changed: 1 } } });
  startSessionImpl = async () => { throw new Error('host refused'); };
  await mount();
  const plus = find('.dts-row--topic', '设计').querySelector('.dts-row__actions .dts-iconbtn[title="在此分组下新建会话"]');
  await act(async () => {
    plus.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();

  const base = sessionSource.getSnapshot();
  await act(async () => {
    sessionSource.set({
      ...base,
      ids: [...base.ids, 'ses_later'],
      byId: {
        ...base.byId,
        ses_later: { id: 'ses_later', displayTitle: '', cwd: 'D:/work/one', updatedAt: Date.now(), blank: true, retainedBy: { mainView: 1 } },
      },
    });
  });
  await tick(120);
  assert.equal(calls.some((call) => call.url.endsWith('/assign')), false, 'the failed arm was cleared, so the new blank stays unfiled');
});

test('an archived row keeps the stock menu and only adds permanent delete', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const base = sessionSource.getSnapshot();
  sessionSource.set({
    ...base,
    ids: [...base.ids, 'ses_arch'],
    byId: { ...base.byId, ses_arch: { id: 'ses_arch', displayTitle: '归档项', cwd: 'D:/work/one', updatedAt: Date.now() } },
  });
  workspaceSource.set({
    ...workspaceSource.getSnapshot(),
    archivedSessionIds: ['ses_arch'],
    // Stale host data: a session pinned before it was archived must not keep pin chrome.
    pinnedSessionIds: ['ses_arch'],
    items: [{ ...workspaceSource.getSnapshot().items[0], sessionIds: [...base.ids, 'ses_arch'] }],
  });
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ showArchived: true }));
  await mount();
  const row = find('.dts-section--archived .dts-row--session', '归档项');
  assert.ok(row, 'the archived bucket is visible');
  assert.equal(row.querySelector('.dts-row__pin'), null, 'archived rows carry no pin marker');
  assert.deepEqual(
    [...row.querySelectorAll('.dts-row__act')].map((node) => node.getAttribute('title')),
    ['会话操作', '取消归档'],
    'archived rows carry no pin button',
  );
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const labels = [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')].map((node) => node.querySelector('.dts-menu__label').textContent.trim());
  assert.deepEqual(labels, ['重命名', '分叉会话', '取消归档', '复制 Session ID', '在应用中打开', '永久删除'], labels.join('|'));
});

test('the batch result dialog names the sessions that are still running', async () => {
  // Archiving a live session is rejected by the host with a *code* that carries no title.
  // The dialog must still show which session needs stopping, not a blank row.
  responseOverrides[`${API}/state`] = stateResult;
  let unusedReads = 0;
  sessionSource.getSnapshot().byId.hidden = {
    id: 'hidden', origin: 'side', parentId: 'ses_0',
    get displayTitle() { unusedReads += 1; return 'Side conversation'; },
  };
  archiveImpl = async () => {
    throw Object.assign(new Error('WorkspaceActiveSessionError: session is active'), { code: 'WorkspaceActiveSessionError' });
  };
  await mount();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.includes('归档会话'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const dialog = findAnywhere('.dts-dialog');
  assert.ok(dialog, 'the result dialog opens when the only outcome is "needs a stop"');
  const entries = [...dialog.querySelectorAll('.dts-result__item')].map((node) => node.textContent.trim());
  assert.equal(entries.length, 1);
  assert.ok(entries[0].includes('会话 0'), `the row keeps the session title, got: ${JSON.stringify(entries[0])}`);
  assert.ok(dialog.textContent.includes('停止并归档'), 'the stop proposal is offered');
  assert.equal(unusedReads, 0, 'building the tree and the result never requests unrelated hidden titles');
});

test('a row action cannot start a second batch while the first is still running', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  let archiveCalls = 0;
  // A manually released promise, not a timer: "the first run is still in flight" has to be a
  // fact about the batch guard, not about how long an `act` flush happens to take.
  let releaseArchive;
  const archiveGate = new Promise((resolve) => { releaseArchive = resolve; });
  archiveImpl = async () => {
    archiveCalls += 1;
    await archiveGate;
  };
  await mount();
  const row = find('.dts-row--session', '会话 1');
  const archiveButton = row.querySelectorAll('.dts-row__act')[1];
  assert.equal(archiveButton.getAttribute('title'), '归档会话');
  await act(async () => {
    archiveButton.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(archiveCalls, 1, 'the first click started the batch');
  await act(async () => {
    archiveButton.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick(80);
  assert.equal(archiveCalls, 1, 'the second click is ignored while the first run is in flight');
  releaseArchive();
  await tick();
});

/**
 * A hidden panel used to keep working: the two `return null`s sit after the hooks, so a
 * rail-collapsed overlay still held the session/status/schedule subscriptions, re-rendered on
 * every host list publish and kept its minute timer armed — all to paint nothing.
 *
 * These count *live subscribers* rather than trusting a render count, because a subscription
 * that is merely unused still costs one wakeup per host publish. The one exception is the
 * session list: the composer chip outlives the rail and must follow the open session.
 */
test('a hidden panel releases the status subscription and keeps only the session list the chip needs', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  assert.ok(find('.dts-overlay'), 'the panel starts on screen');
  assert.ok(sessionSource.listenerCount() > 0, 'the session list is observed while visible');
  assert.ok(sessionStatusSource.listenerCount() > 0, 'the status map is observed while visible');

  await act(async () => {
    document.querySelector('[class*="_regionArea"]').classList.add('_9lTDKa_root');
    document.querySelector('.BynINW_frame').setAttribute('data-sidebar-collapsed', '');
  });
  await tick(1200);
  assert.equal(find('.dts-overlay'), undefined, 'the cover steps aside in rail mode');
  assert.equal(sessionSource.listenerCount(), 1, 'the chip keeps following the open session while hidden');
  assert.equal(sessionStatusSource.listenerCount(), 0, 'the status subscription is released while hidden');
  // The rail bridge reads the workspace list to notice "添加工作区", so that one must stay.
  assert.ok(workspaceSource.listenerCount() > 0, 'the workspace list stays observed: the rail bridge needs it');
  assert.ok(findAnywhere('.dts-composer-topic'), 'the chip is what keeps that one subscription alive');

  const snapshot = sessionSource.getSnapshot();
  await act(async () => {
    sessionSource.set({ ...snapshot, byId: { ...snapshot.byId } });
  });
  await tick(60);

  await act(async () => {
    document.querySelector('[class*="_regionArea"]').classList.remove('_9lTDKa_root');
    document.querySelector('.BynINW_frame').removeAttribute('data-sidebar-collapsed');
  });
  await tick(300);
  assert.ok(find('.dts-overlay'), 'the cover comes back');
  assert.ok(sessionSource.listenerCount() > 0, 'the session list is observed again');
  assert.ok(find('.dts-row--session', '会话 0'), 'and paints the rows it had before hiding');
  assert.ok(find('.dts-tree'), 'the tree is intact, not blanked');
});

test('without a composer seat the hidden panel releases the session list too', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await act(async () => {
    document.querySelector('.BynINW_frame').setAttribute('data-sidebar-collapsed', '');
  });
  await tick(1200);
  assert.equal(find('.dts-overlay'), undefined);
  assert.equal(sessionSource.listenerCount(), 1, 'the chip is still seated');

  await act(async () => {
    document.querySelector('.Hqq-bq_workspaceRow').remove();
  });
  await tick(400);
  assert.equal(findAnywhere('.dts-composer-topic'), undefined, 'the chip lost its seat');
  assert.equal(sessionSource.listenerCount(), 0, 'so the last session-list subscription goes away');
});

test('hiding the panel issues no sidecar read and no catalog re-read', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  scheduleCatalog = [];
  await mount();
  const stateReads = () => calls.filter((call) => call.url.endsWith(`${API}/state`)).length;
  // Baselines are taken BEFORE hiding: the hide edge itself is allowed one teardown, so a
  // baseline captured afterwards would silently absorb the traffic being asserted.
  assert.ok(stateReads() >= 1, 'the document is read on the first paint');
  assert.equal(scheduleReaders, 1, 'the catalog is read once while on screen');
  assert.equal(scheduleSubscribers.size, 1, 'the catalog follows host invalidations while visible');

  await act(async () => {
    document.querySelector('[class*="_regionArea"]').classList.add('_9lTDKa_root');
    document.querySelector('.BynINW_frame').setAttribute('data-sidebar-collapsed', '');
  });
  await tick(1200);
  assert.equal(find('.dts-overlay'), undefined, 'the cover steps aside in rail mode');

  const hiddenReads = stateReads();
  const hiddenCatalogReads = scheduleReaders;
  const hiddenSubscribers = scheduleSubscribers.size;

  // Idle long enough that a live minute timer or a retry would have to show up.
  await tick(1500);
  assert.equal(stateReads(), hiddenReads, 'a hidden panel issues no document reads');
  assert.equal(scheduleReaders, hiddenCatalogReads, 'and does not keep polling the catalog');
  assert.equal(scheduleSubscribers.size, hiddenSubscribers, 'and released its host invalidation');

  await act(async () => {
    document.querySelector('[class*="_regionArea"]').classList.remove('_9lTDKa_root');
    document.querySelector('.BynINW_frame').removeAttribute('data-sidebar-collapsed');
  });
  await tick(400);
  assert.ok(stateReads() > hiddenReads, 'returning re-reads the document instead of trusting a stale copy');
  assert.ok(scheduleReaders > hiddenCatalogReads, 'and re-reads the catalog instead of showing stale marks');
  assert.equal(scheduleSubscribers.size, 1, 'and re-attaches exactly one invalidation');
});

test('a topic filter resolves in the workspace it was paired with', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const extra = { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 };
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [...workspaceSource.getSnapshot().items, extra] });
  // `tp_default` exists in every workspace, so the id alone is ambiguous: an id-only lookup
  // lands on whichever workspace comes first, which is not the one the user filtered.
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ topicFilter: 'tp_default', topicFilterWorkspace: 'ws_two' }));
  await mount();
  await tick(60);
  const groups = [...container.querySelectorAll('.dts-row--group')];
  assert.equal(groups.length, 1, 'the filter scopes to a single workspace');
  assert.ok(groups[0].textContent.includes('Two'), 'and it is the paired one, not the first owner of that id');
});

test('the delete-group confirmation counts the document, not the visible rows', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  window.localStorage.setItem('dsh-better-workspace:prefs:v1', JSON.stringify({ showArchived: true }));
  // `ses_0` is the only member of 设计. Archiving it moves the row into the archived bucket
  // while its assignment stays, so the group renders empty but still holds one session.
  workspaceSource.set({ ...workspaceSource.getSnapshot(), archivedSessionIds: ['ses_0'] });
  await mount();
  await tick(60);
  const topic = find('.dts-row--topic', '设计');
  assert.equal(topic.querySelector('.dts-row__count').textContent, '0', 'the group renders no live rows');
  const menu = topic.querySelector('.dts-row__actions .dts-iconbtn[aria-label="更多操作"]');
  await act(async () => {
    menu.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.includes('删除分组'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const body = document.querySelector('.dts-dialog__text').textContent;
  assert.ok(body.includes('1 个会话'), `the confirmation names the real member count: ${body}`);
});

test('a collapsed bucket drops its rows from the DOM once the transition ends', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const section = find('.dts-row--topic', '设计').parentElement;
  const header = section.querySelector('.dts-row--topic');
  const rows = () => section.querySelectorAll('.dts-row--session').length;
  assert.equal(rows(), 1, 'the group starts expanded with its row mounted');

  await act(async () => {
    header.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick(60);
  assert.equal(rows(), 1, 'the row stays mounted while the height animates');
  await tick(220);
  assert.equal(rows(), 0, 'and leaves the DOM afterwards, so a collapsed workspace costs no layout');

  await act(async () => {
    header.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick(40);
  assert.equal(rows(), 1, 'expanding mounts it again without waiting for a timer');
});

test('the rail can create a group from the composer and sees its feedback', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const frame = document.querySelector('.BynINW_frame');
  await act(async () => {
    frame.setAttribute('data-sidebar-collapsed', '');
  });
  await tick(1200);
  assert.equal(find('.dts-overlay'), undefined, 'the panel itself stepped aside for the rail');

  let chip = findAnywhere('.dts-composer-topic');
  assert.ok(chip, 'the composer chip survives the collapse');
  await act(async () => {
    chip.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const add = [...document.querySelectorAll('.dts-pop--composer .dts-pop__foot .dts-menu__item')]
    .find((node) => node.textContent.includes('新建分组'));
  assert.ok(add, 'the rail popover offers creating a group');
  await act(async () => {
    add.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.ok(document.querySelector('.dts-dialog'), 'the create dialog is mounted outside the covered region');

  await act(async () => {
    document.querySelector('.dts-dialog').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await tick();
  responseOverrides[`${API}/assign`] = () => ({ ok: false, status: 500, error: 'assign failed' });
  chip = findAnywhere('.dts-composer-topic');
  await act(async () => {
    chip.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const topic = [...document.querySelectorAll('.dts-pop--composer .dts-menu__item')]
    .find((node) => node.textContent.includes('默认分组'));
  await act(async () => {
    topic.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const toast = findAnywhere('.dts-toast');
  assert.ok(toast, 'a failed chip write is visible while the panel is hidden');
  assert.match(toast.textContent, /assign failed/);
});

test('a /state 404 hands the native region back instead of covering it', async () => {
  responseOverrides[`${API}/state`] = () => ({ ok: false, status: 404, error: 'not found', code: 'not-found' });
  await mount();
  assert.equal(find('.dts-overlay'), undefined, 'a missing host half must not cover the stock list');
  assert.equal(document.querySelector('[class*="regionArea"]').hasAttribute('inert'), false, 'and the native region stays reachable');
  assert.equal(findAnywhere('.dts-toast'), undefined, 'the failed read does not turn into a toast over the stock UI');
});

test('a /state 404 retries instead of leaving the panel gone for the whole page', async () => {
  // The panel renders nothing while `ready` is false, so the only thing that could bring it
  // back was a browser reload: the menu entry that reloads the document lives inside the panel.
  let attempts = 0;
  responseOverrides[`${API}/state`] = () => {
    attempts += 1;
    return attempts === 1
      ? { ok: false, status: 404, error: 'not found', code: 'not-found' }
      : stateResult();
  };
  await mount();
  assert.equal(find('.dts-overlay'), undefined, 'the failed read still hands the region back first');
  assert.equal(document.querySelector('[class*="regionArea"]').hasAttribute('inert'), false, 'and does not inert the stock list');
  assert.equal(attempts, 1, 'one attempt so far');

  await tick(700);
  assert.equal(attempts, 2, 'a bounded retry followed the transient 404');
  assert.ok(find('.dts-overlay'), 'the panel comes up on its own, without a browser reload');
  assert.equal(document.querySelector('[class*="regionArea"]').hasAttribute('inert'), true, 'and covers the region again');
});

test('a /state 5xx hands the native region back and retries', async () => {
  let attempts = 0;
  responseOverrides[`${API}/state`] = () => {
    attempts += 1;
    return attempts === 1
      ? { ok: false, status: 500, error: 'storage boom', code: 'store-unreadable' }
      : stateResult();
  };
  await mount();
  assert.equal(find('.dts-overlay'), undefined, 'a 5xx must not cover the stock list with an empty panel');
  assert.equal(document.querySelector('[class*="regionArea"]').hasAttribute('inert'), false, 'and the native region stays reachable');
  assert.equal(attempts, 1, 'one attempt so far');

  await tick(700);
  assert.equal(attempts, 2, 'the bounded retry follows the transient 5xx');
  assert.ok(find('.dts-overlay'), 'the panel recovers when the host answers');
  assert.equal(document.querySelector('[class*="regionArea"]').hasAttribute('inert'), true);
});

test('activity promotion coalesces a burst into one commit instead of one per message', async () => {
  // Two sessions replying in parallel flip the "most recent leads" order on every message.
  // Committing each flip re-renders the whole tree and rewrites the prefs blob; the gate keeps
  // the leading edge (a single event is still instant) and coalesces the rest.
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const key = 'dsh-better-workspace:prefs:v1';
  const base = sessionSource.getSnapshot();
  const writes = [];
  const storageProto = window.Storage.prototype;
  const originalSetItem = storageProto.setItem;
  storageProto.setItem = function setItem(name, value) {
    if (name === key) writes.push(value);
    return originalSetItem.call(this, name, value);
  };
  try {
    let byId = base.byId;
    let stamp = 1_800_000_000_000;
    for (let index = 0; index < 12; index++) {
      const id = index % 2 === 0 ? 'ses_0' : 'ses_1';
      stamp += 1;
      byId = { ...byId, [id]: { ...byId[id], updatedAt: stamp } };
      // An external store publish is a React-19 update too: wrap it so the harness flushes the
      // render (and the promotion effect) before the next publish, instead of leaving both to a
      // later default-priority task.
      await act(async () => { sessionSource.set({ ...base, byId }); });
      await tick(20);
    }
    // The gate's window is real time (250 ms). Two ticks cover the trailing commit plus the
    // render its own `setPrefs` causes, which is what lets a window-boundary flush that carried
    // the previous leader be corrected before the assertion.
    await tick(400);
    await tick(400);
    assert.ok(writes.length >= 1, 'the promoted order is persisted');
    // One commit per gate window, not one per message: 12 alternating messages must stay in the
    // low single digits. (A window boundary can add one extra commit when the trailing flush
    // races the render that would have superseded it; the order is still corrected.)
    assert.ok(writes.length <= 4, `12 alternating messages commit in a few windows, got ${writes.length}`);
    const stored = JSON.parse(writes[writes.length - 1]);
    assert.equal(stored.sessionOrder[WORKSPACE][0], 'ses_1', 'and the last message still ends up first');
  } finally {
    storageProto.setItem = originalSetItem;
  }
});

test('a dragged session that disappears releases the fold and the promotion gate', async () => {
  // Another window deleting/archiving the dragged row unmounts it, so no `dragend` reaches the
  // panel. The fold must not stay latched: the other groups have to reopen and the promotion
  // gate has to release without a reload.
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const source = find('.dts-row--session', '会话 1');
  const other = find('.dts-row--topic', '设计');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_1']);
    source.dispatchEvent(start);
  });
  await tick();
  assert.equal(other.getAttribute('aria-expanded'), 'false', 'the session drag folds the other group');

  const before = sessionSource.getSnapshot();
  const byId = { ...before.byId };
  delete byId.ses_1;
  await act(async () => {
    sessionSource.set({ ...before, ids: before.ids.filter((id) => id !== 'ses_1'), byId, current: 'ses_0' });
  });
  await tick(80);

  const design = find('.dts-row--topic', '设计');
  assert.equal(design.getAttribute('aria-expanded'), 'true', 'the fold is released when its source disappears');
  assert.equal(
    design.closest('.dts-section').querySelector('.dts-collapse').classList.contains('is-focusing'),
    false,
    'and the drag curve is gone',
  );
});

test('a dragged workspace that disappears releases the fold too', async () => {
  // The release above only covered the session level. A workspace drag folds every group, so
  // the same latch (no `dragend` on an unmounted header) left the whole list collapsed with
  // every header click ignored — the guard has to cover all three levels.
  responseOverrides[`${API}/state`] = stateResult;
  const one = workspaceSource.getSnapshot().items[0];
  const two = { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 };
  workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [one, two] });
  await mount();
  const view = () => [...container.querySelectorAll('.dts-row--group')]
    .map((node) => `${node.querySelector('.dts-row__text').textContent}:${node.getAttribute('aria-expanded')}`);

  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    container.querySelectorAll('.dts-row--group')[0].dispatchEvent(start);
  });
  await tick(30);
  assert.deepEqual(view(), ['One:false', 'Two:false'], 'the workspace drag folds every group');

  // Another window deletes the dragged workspace: its group unmounts, so no `dragend` arrives.
  await act(async () => {
    workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [two] });
  });
  await tick(80);
  assert.deepEqual(
    view(),
    ['Two:true', '未分组:true'],
    'the fold is released as soon as the source disappears (its sessions fall back to 未分组)',
  );

  // It is re-registered (or the other window undid it): nothing may keep the list folded.
  await act(async () => {
    workspaceSource.set({ ...workspaceSource.getSnapshot(), items: [one, two] });
  });
  await tick(80);
  assert.deepEqual(view(), ['One:true', 'Two:true'], 'and the tree is still expanded when it comes back');

  const header = [...container.querySelectorAll('.dts-row--group')].find((node) => node.textContent.includes('One'));
  await act(async () => { header.dispatchEvent(new window.Event('click', { bubbles: true })); });
  await tick();
  const after = [...container.querySelectorAll('.dts-row--group')].find((node) => node.textContent.includes('One'));
  assert.equal(after.getAttribute('aria-expanded'), 'false', 'and header clicks own the state again');
});

test('a dragged topic that another window deletes releases the fold too', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer([]);
    find('.dts-row--topic', '设计').dispatchEvent(start);
  });
  await tick(30);
  assert.equal(find('.dts-row--topic', '默认分组').getAttribute('aria-expanded'), 'false', 'the topic drag folds its siblings');

  // The group is deleted elsewhere; the panel learns about it on a document refresh.
  responseOverrides[`${API}/state`] = () => {
    const base = stateResult();
    base.result.workspaces[WORKSPACE].topics = base.result.workspaces[WORKSPACE].topics.filter((topic) => topic.id !== TOPIC);
    delete base.result.workspaces[WORKSPACE].assignments.ses_0;
    return base;
  };
  await act(async () => {
    document.querySelector('.dts-header__row .dts-iconbtn[aria-label="更多操作"]').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.includes('刷新'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick(140);
  assert.equal(find('.dts-row--topic', '设计'), undefined, 'the deleted group is gone');
  assert.equal(find('.dts-row--topic', '默认分组').getAttribute('aria-expanded'), 'true', 'and the fold is released');
});

test('the composer popover closes when its seat disappears', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const chip = document.querySelector('.dts-composer-topic');
  assert.ok(chip, 'the chip is seated');
  await act(async () => {
    chip.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.ok(document.querySelector('.dts-pop--composer'), 'the popover is open');

  await act(async () => {
    document.querySelector('.Hqq-bq_workspaceRow').remove();
  });
  await tick(1300);
  assert.equal(document.querySelector('.dts-pop--composer'), null, 'the popover does not outlive its seat');
});

const searchDone = { type: 'done', available: true, complete: true, hasMore: false };
function searchBatch(sessionId, snippet, highlights = []) {
  return { type: 'matches', items: [{ sessionId, field: 'prompt', snippet, highlights }] };
}

async function mountSearch(query, stream, prefs = {}) {
  responseOverrides[`${API}/state`] = stateResult;
  searchStreamImpl = stream;
  window.localStorage.setItem(PREFS_KEY, JSON.stringify({ searchOpen: true, search: query, ...prefs }));
  await mount();
}

test('full-text search streams marked excerpts into existing rows, respects archives and clears on close', async () => {
  const runs = [];
  const gate = Promise.withResolvers();
  workspaceSource.set({ ...workspaceSource.getSnapshot(), archivedSessionIds: ['ses_2'] });
  await mountSearch(' 会话 0 ', async function* (request, signal) {
    runs.push({ request, signal });
    yield searchBatch('ses_0', '标题和正文都匹配');
    await gate.promise;
    yield searchBatch('ses_1', '🚀 会话 0 <img> 对话', [{ start: 3, end: 7 }, { start: 1, end: 4 }, { start: 9, end: 999 }]);
    if (request.archived === 'include') yield searchBatch('ses_2', '归档内容');
    yield searchDone;
  });
  assert.deepEqual(runs[0].request, { query: '会话 0', archived: 'exclude', expanded: true });
  assert.equal(find('.dts-row__snippet').textContent, '标题和正文都匹配', 'the first batch renders before done');
  assert.ok(find('.dts-search-feedback', '正在搜索'));
  await act(async () => gate.resolve());
  assert.equal(container.querySelectorAll('.dts-row--session').length, 2, 'title and content hits for one id count once');
  const snippet = find('.dts-row__snippet', '🚀');
  assert.equal(snippet.textContent, '🚀 会话 0 <img> 对话');
  assert.equal(snippet.querySelector('mark').textContent, '会话 0');
  assert.equal(snippet.querySelector('img'), null);
  assert.equal(find('.dts-search-feedback'), undefined);
  await pickHeaderMenuItem('显示已归档');
  assert.equal(runs[0].signal.aborted, true);
  assert.equal(runs[1].request.archived, 'include');
  assert.ok(find('.dts-row--session.is-archived', '归档内容'));
  assert.ok(!window.localStorage.getItem(PREFS_KEY).includes('归档内容'));
  await act(async () => find('.dts-header__search button').click());
  assert.equal(runs[1].signal.aborted, true);
  assert.equal(find('.dts-row__snippet'), undefined);
  assert.equal(runs.length, 2);
});

test('a late full-text batch cannot replace the new query and an interrupted stream keeps its hits', async () => {
  const gate = Promise.withResolvers();
  const runs = [];
  await mountSearch('Old', async function* ({ query }, signal) {
    runs.push({ query, signal });
    if (query === 'Old') {
      yield searchBatch('ses_0', 'Old result');
      await gate.promise;
      yield searchBatch('ses_1', 'Old late result');
      yield searchDone;
    } else {
      yield searchBatch('ses_2', 'Current result');
    }
  });
  const input = find('.dts-header__search input');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'Current');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await tick(220);
  assert.deepEqual(runs.map((run) => run.query), ['Old', 'Current']);
  assert.equal(runs[0].signal.aborted, true);
  await act(async () => gate.resolve());
  assert.equal(find('.dts-row__snippet').textContent, 'Current result');
  assert.equal(container.querySelectorAll('.dts-row--session').length, 1);
  assert.ok(find('.dts-search-feedback', '部分会话'));
});

test('a later search page can match a filtered topic when the first page is out of scope', async () => {
  const requests = [];
  await mountSearch('Needle', async function* (request) {
    requests.push(request);
    if (!request.seen) {
      yield searchBatch('ses_1', 'Needle outside');
      yield { ...searchDone, hasMore: true };
    } else {
      yield searchBatch('ses_0', 'Needle inside');
      yield searchDone;
    }
  }, { topicFilter: TOPIC, topicFilterWorkspace: WORKSPACE });
  assert.equal(find('.dts-row--session'), undefined);
  await act(async () => find('.dts-search-feedback button').click());
  assert.deepEqual(requests[1], { ...requests[0], seen: ['ses_1'], continuation: true });
  assert.equal(find('.dts-row__snippet').textContent, 'Needle inside');
  assert.equal(find('.dts-search-feedback'), undefined);
});

test('an indexing search refreshes with continuation and stops when complete', async () => {
  const requests = [];
  await mountSearch('new content', async function* (request) {
    requests.push(request);
    if (!request.continuation) yield { ...searchDone, complete: false, progress: { state: 'indexing' } };
    else {
      yield searchBatch('ses_1', 'new content');
      yield searchDone;
    }
  });
  assert.ok(find('.dts-search-feedback', '建立索引'));
  assert.equal(find('.dts-empty'), undefined);
  await tick(2100);
  assert.deepEqual(requests[1], { ...requests[0], continuation: true });
  assert.equal(find('.dts-row__snippet').textContent, 'new content');
  assert.equal(find('.dts-search-feedback'), undefined);
});

for (const [label, stream, expected] of [
  ['legacy host', undefined, '全文搜索不可用'],
  ['disabled index', async function* () { yield { ...searchDone, available: false }; }, '全文搜索不可用'],
  ['remote failure', async function* () { throw new Error('failed'); }, '全文搜索失败'],
]) {
  test(`local matches survive full-text search fallback on ${label}`, async () => {
    await mountSearch('会话 0', stream);
    assert.equal(container.querySelectorAll('.dts-row--session').length, 1);
    assert.ok(find('.dts-row--session', '会话 0'));
    assert.ok(find('.dts-search-feedback', expected));
  });
}

test('search commits once after a pause instead of on every keystroke', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const searchButton = [...container.querySelectorAll('.dts-header .dts-iconbtn')]
    .find((node) => node.getAttribute('aria-label') === '搜索会话');
  await act(async () => {
    searchButton.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const input = document.querySelector('.dts-header__search input');
  assert.ok(input, 'the search field opened');

  const storageProto = window.Storage.prototype;
  const original = storageProto.setItem;
  const writes = [];
  storageProto.setItem = function setItem(key, value) {
    writes.push(String(value));
    return original.call(this, key, value);
  };
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  try {
    for (const value of ['会', '会话', '会话 0']) {
      await act(async () => {
        setter.call(input, value);
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
      await tick(10);
    }
    assert.equal(writes.length, 0, 'typing does not write the preference document');
    await tick(220);
    assert.ok(writes.length >= 1, 'the pause commits');
    assert.match(writes[writes.length - 1], /"search":"会话 0"/);
    assert.equal(container.querySelectorAll('.dts-row--session').length, 1, 'the tree filters on the committed query');
  } finally {
    storageProto.setItem = original;
  }
});

test('closing search before the debounce commits does not resurrect the query', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const searchButton = [...container.querySelectorAll('.dts-header .dts-iconbtn')]
    .find((node) => node.getAttribute('aria-label') === '搜索会话');
  await act(async () => {
    searchButton.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  let input = document.querySelector('.dts-header__search input');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setter.call(input, '会话 0');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    document.querySelector('.dts-header__search .dts-iconbtn').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  // The old timer would fire here and write the dismissed draft into prefs.
  await tick(250);
  await act(async () => {
    searchButton.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  input = document.querySelector('.dts-header__search input');
  assert.equal(input.value, '', 'the dismissed query is not restored');
  assert.equal(container.querySelectorAll('.dts-row--session').length, 3, 'and the tree is not filtered by it');
});

test('the fork item is hidden when the peer may not call session/fork', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  remoteAccessImpl = {
    source: () => ({ getSnapshot: () => false, subscribe: () => () => {} }),
  };
  await mount();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const labels = [...document.querySelectorAll('.dts-pop--menu .dts-menu__label')].map((node) => node.textContent.trim());
  assert.equal(labels.includes('分叉会话'), false, 'a denied action is not offered');
  assert.ok(labels.includes('重命名'), 'the rest of the menu is intact');
});

test('the duplicate check compares the stored name, not the localized label', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  document.documentElement.lang = 'en';
  await tick(60);
  const menu = find('.dts-row--group').querySelector('.dts-row__actions .dts-iconbtn[aria-label="More actions"]');
  assert.ok(menu, 'the panel follows the host language');
  await act(async () => {
    menu.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === 'New topic')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const input = document.querySelector('.dts-dialog .dts-input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Default');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog .dts-field__hint.is-error'), null, '"Default" is not the stored name of the system group');
  const create = [...document.querySelectorAll('.dts-dialog .dts-btn')].find((node) => node.textContent.trim() === 'Create');
  assert.equal(create.disabled, false, 'the create button stays available');
  document.documentElement.lang = 'zh-CN';
  await tick(60);
});

const PREFS_KEY = 'dsh-better-workspace:prefs:v1';

/** The preference document as this moment persisted it (empty when nothing was written). */
function savedPrefs() {
  return JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? '{}');
}

/** One default bucket holding every fixture session, so paging/links are not split by topics. */
function flatState() {
  const state = stateResult();
  state.result.workspaces[WORKSPACE] = {
    topics: [{ id: 'tp_default', name: '默认分组', emoji: '', order: -1, createdAt: 0, system: true }],
    assignments: {},
  };
  return state;
}

test('locating the open session inside a folded group opens that group only', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  window.localStorage.setItem(PREFS_KEY, JSON.stringify({ collapsedTopics: [`${WORKSPACE}:${TOPIC}`] }));
  await mount();
  assert.equal(find('.dts-row--topic', '设计').getAttribute('aria-expanded'), 'false', 'the group starts folded');
  assert.equal(container.querySelector('.dts-row--session[data-dts-key="ses_0"]'), null, 'so the row is not mounted');

  await pickHeaderMenuItem('定位当前会话');
  await tick(80);

  assert.equal(find('.dts-row--topic', '设计').getAttribute('aria-expanded'), 'true', 'the fold that hid the row is opened');
  assert.ok(container.querySelector('.dts-row--session[data-dts-key="ses_0"]'), 'the open session is on screen');
  const saved = savedPrefs();
  assert.deepEqual(saved.collapsedTopics, [], 'and the fold is persisted open, like a chevron click');
  assert.equal(saved.search ?? '', '', 'the query is untouched');
  assert.equal(saved.showArchived ?? false, false, 'the archived switch is untouched');
  assert.equal(saved.workspaceFilter ?? null, null, 'the workspace filter is untouched');
  assert.equal(document.activeElement?.getAttribute('data-dts-key'), 'ses_0', 'keyboard focus lands on the located row');
  assert.equal(
    document.querySelector('.dts-visually-hidden[role="status"]')?.textContent.trim(),
    '已定位到「会话 0」',
    'and the landing is announced for a non-visual user',
  );
});

test('locating a session past the reveal limit opens its bucket', async () => {
  responseOverrides[`${API}/state`] = flatState;
  const many = makeSessions(61);
  sessionSource.set({ ...many, current: 'ses_60' });
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, items: [{ ...workspace.items[0], sessionIds: many.ids }] });
  await mount();
  assert.equal(container.querySelectorAll('.dts-row--session').length, 60, 'the bucket mounts one page');
  assert.equal(container.querySelector('.dts-row--session[data-dts-key="ses_60"]'), null, 'the open session is on page two');

  await pickHeaderMenuItem('定位当前会话');
  await tick(80);

  assert.ok(container.querySelector('.dts-row--session[data-dts-key="ses_60"]'), 'the bucket is expanded to reach it');
  assert.deepEqual(savedPrefs().revealedBuckets, [`${WORKSPACE}:tp_default`], 'and the reveal is persisted');
});

test('locating a session that a workspace filter hides releases the filter', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  window.localStorage.setItem(PREFS_KEY, JSON.stringify({ workspaceFilter: 'ws_two' }));
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({
    ...workspace,
    items: [...workspace.items, { workspaceId: 'ws_two', path: 'D:/work/two', title: 'Two', sessionIds: [], createdAt: 2, updatedAt: 2 }],
  });
  await mount();
  assert.equal(container.querySelector('.dts-row--session[data-dts-key="ses_0"]'), null, 'the filter hides the open session');

  await pickHeaderMenuItem('定位当前会话');
  await tick(80);

  const saved = savedPrefs();
  assert.equal(saved.workspaceFilter ?? null, null, 'the view choice that hid it is released');
  assert.ok(container.querySelector('.dts-row--session[data-dts-key="ses_0"]'), 'and the session is shown');
  assert.equal(container.querySelector('.dts-toast')?.textContent, '清除了筛选,已定位到当前会话。', 'the rewrite is announced');
});

test('locating an archived session turns the archived bucket on', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, archivedSessionIds: ['ses_0'] });
  await mount();
  assert.equal(container.querySelector('.dts-row--session[data-dts-key="ses_0"]'), null, 'archived rows are hidden by default');

  await pickHeaderMenuItem('定位当前会话');
  await tick(80);

  assert.equal(savedPrefs().showArchived, true, 'the switch that hid it is turned on');
  assert.equal(
    container.querySelector('.dts-toast')?.textContent,
    '打开了已归档,已定位到当前会话。',
    'the announcement names the switch that was flipped',
  );
  const row = container.querySelector('.dts-row--session[data-dts-key="ses_0"]');
  assert.ok(row, 'the archived row is on screen');
  assert.equal(row.classList.contains('is-located'), true, 'and marked');
});

test('locating a session that is already on screen writes no preference', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const before = window.localStorage.getItem(PREFS_KEY);

  await pickHeaderMenuItem('定位当前会话');
  await tick(80);

  assert.equal(window.localStorage.getItem(PREFS_KEY), before, 'a visible row means no preference write at all');
  assert.equal(
    container.querySelector('.dts-row--session[data-dts-key="ses_0"]').classList.contains('is-located'),
    true,
    'the command still ran',
  );
});

test('locating a session past the search result cap drops the query', async () => {
  // `buildTree` stops at SEARCH_RESULT_LIMIT (100) matches; with 120 sessions matching the query
  // the open one used to be dropped from the tree with no reason attributed, so the command
  // closed the menu and did nothing.
  responseOverrides[`${API}/state`] = flatState;
  const many = makeSessions(120);
  sessionSource.set({ ...many, current: 'ses_119' });
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, items: [{ ...workspace.items[0], sessionIds: many.ids }] });
  window.localStorage.setItem(PREFS_KEY, JSON.stringify({ searchOpen: true, search: '会话' }));
  await mount();
  assert.equal(container.querySelectorAll('.dts-row--session').length, 60, 'the first page of matches');
  assert.equal(container.querySelector('.dts-row--session[data-dts-key="ses_119"]'), null, 'the cap hides the open session');

  await pickHeaderMenuItem('定位当前会话');
  await tick(80);

  assert.equal(savedPrefs().search, '', 'the query that hid it is dropped');
  assert.ok(container.querySelector('.dts-row--session[data-dts-key="ses_119"]'), 'and the bucket is opened to reach the row');
  assert.equal(container.querySelector('.dts-toast')?.textContent, '清除了搜索,已定位到当前会话。');
});

test('the marker picker is one tab stop and the arrows move through the grid', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  await openTopicCreateDialog();
  const swatches = [...document.querySelectorAll('.dts-emojis__item')];
  assert.equal(swatches.length, 5);
  const tabStops = swatches.filter((node) => node.tabIndex === 0);
  assert.equal(tabStops.length, 1, 'a radiogroup is a single tab stop, not one per glyph');
  const checked = swatches.findIndex((node) => node.getAttribute('aria-checked') === 'true');
  assert.equal(swatches[checked].tabIndex, 0, 'the checked option holds the tab stop');

  await act(async () => {
    swatches[checked].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  });
  assert.equal(document.activeElement, swatches[checked + 1], 'the arrow moves focus');
  assert.equal(swatches[checked + 1].tabIndex, 0, 'and the roving stop follows it');
  assert.equal(swatches[checked].getAttribute('aria-checked'), 'true', 'arrows move, they do not select');
});

test('a marker outside the picker still owns the checked option', async () => {
  // The sidecar only checks a glyph's shape (any icon is allowed) and the table changes between
  // releases, so a topic can carry one the picker does not list. The radiogroup must still have
  // a checked option: without it every radio reads unchecked and the single tab stop sits on
  // 「no marker」, where one Space erases the icon the dialog exists to show.
  responseOverrides[`${API}/state`] = () => {
    const base = stateResult();
    base.result.workspaces[WORKSPACE].topics[1].emoji = '\u{1F984}';
    return base;
  };
  await mount();
  const menu = find('.dts-row--topic', '设计').querySelector('.dts-row__actions .dts-iconbtn[aria-label="更多操作"]');
  await act(async () => { menu.dispatchEvent(new window.Event('click', { bubbles: true })); });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.includes('重命名分组'))
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick(40);

  const radios = [...document.querySelectorAll('.dts-emojis [role="radio"]')];
  const checked = radios.filter((node) => node.getAttribute('aria-checked') === 'true');
  assert.equal(checked.length, 1, 'exactly one option is checked');
  assert.equal(checked[0].textContent, '\u{1F984}', 'and it is the icon the topic already carries');
  assert.equal(checked[0].tabIndex, 0, 'the checked option holds the single tab stop');
  assert.equal(radios.filter((node) => node.tabIndex === 0).length, 1);
  assert.ok(checked[0].title.includes('当前图标'), 'the swatch explains why it is not in the grid');
});

test('closing a dialog opened from the row menu returns focus to the row', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const menu = document.querySelector('.dts-pop--menu');
  assert.ok(menu, 'the row menu opened');
  const rename = [...menu.querySelectorAll('.dts-menu__item')].find((node) => node.textContent.trim().startsWith('重命名'));
  assert.ok(rename, `the rename item is offered (${[...menu.querySelectorAll('.dts-menu__label')].map((node) => node.textContent.trim()).join('|')})`);
  await act(async () => {
    rename.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.ok(document.querySelector('.dts-dialog'), 'the rename dialog opened from the menu');

  await act(async () => {
    document.querySelector('.dts-dialog').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-dialog'), null, 'Escape closes it');
  assert.notEqual(document.activeElement, document.body, 'focus does not fall to the body');
  assert.equal(document.activeElement?.getAttribute('data-dts-key'), 'ses_0', 'it returns to the row the menu belonged to');
});

test('Escape on a row menu returns focus to the row', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.ok(document.querySelector('.dts-pop--menu'), 'the menu opened');

  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await tick();
  assert.equal(document.querySelector('.dts-pop--menu'), null, 'Escape closes it');
  assert.equal(document.activeElement, row, 'focus goes to the row (its action strip reveals on focus-within)');
});

test('a group save in flight disables the delete action', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  let release = null;
  responseOverrides[`${API}/topics/update`] = () => new Promise((resolve) => {
    release = () => resolve({ ok: true, result: { revision: 5, result: { topic: { id: TOPIC, name: '新名字' } } } });
  });
  await mount();
  await act(async () => {
    find('.dts-row--topic', '设计').dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
  });
  await tick();
  await act(async () => {
    [...document.querySelectorAll('.dts-pop--menu .dts-menu__item')]
      .find((node) => node.textContent.trim() === '重命名分组')
      .dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const input = document.querySelector('.dts-dialog .dts-input');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '新名字');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  const buttons = () => [...document.querySelectorAll('.dts-dialog .dts-btn')];
  const save = buttons().find((node) => node.textContent.trim() === '保存');
  await act(async () => save.dispatchEvent(new window.Event('click', { bubbles: true })));
  const remove = buttons().find((node) => node.textContent.trim() === '删除分组');
  assert.ok(remove, 'the edit dialog offers delete');
  assert.equal(remove.disabled, true, 'delete cannot open its confirmation under a pending save');

  await act(async () => release());
  await tick(20);
  assert.equal(document.querySelector('.dts-dialog'), null, 'the save still closes the dialog it belongs to');
});

test('the delete dialog warns that scheduled tasks survive the deletion', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  responseOverrides[`${API}/delete/preview`] = () => ({
    ok: true,
    result: { items: [{ sessionId: 'ses_0', blockers: [] }], rootAvailable: true, hardBlocked: false, running: 0, subagents: 0, bytes: 1 },
  });
  scheduleCatalog = [{
    id: 'sch_one',
    target: { kind: 'session', sessionId: 'ses_0' },
    status: 'active',
    kind: 'daily',
    title: '每天早上发送问候',
    prompt: '问候',
    time: '09:00:00.000',
    timeZone: 'Asia/Shanghai',
    scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
  }];
  await mount();
  await tick();
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const menu = document.querySelector('.dts-pop--menu');
  const remove = [...menu.querySelectorAll('.dts-menu__item')].find((node) => node.textContent.trim().startsWith('永久删除'));
  assert.ok(remove, 'the row menu offers permanent delete');
  await act(async () => {
    remove.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const warnings = [...document.querySelectorAll('.dts-dialog .dts-warning')].map((node) => node.textContent.trim());
  assert.ok(
    warnings.some((text) => text.includes('自动化任务')),
    `the surviving scheduled tasks are called out (${warnings.join(' | ')})`,
  );
});

test('a remote-access service that throws does not take the panel down', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  // The fork item asks `canAccessSession` during render and the panel has no error boundary: a
  // peer whose permission snapshot is not ready used to fail the whole render (blank sidebar).
  remoteAccessImpl = { source: () => { throw new Error('permissions not ready'); } };
  await mount();
  assert.ok(container.querySelector('.dts-row--session'), 'the panel still rendered');
  const row = find('.dts-row--session', '会话 0');
  await act(async () => {
    row.querySelector('.dts-row__act').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  const labels = [...document.querySelectorAll('.dts-pop--menu .dts-menu__label')].map((node) => node.textContent.trim());
  assert.ok(labels.includes('分叉会话'), 'an unanswerable permission means "allowed", like a missing service');
});

test('a dragged session that an archive hides releases the fold too', async () => {
  // The archived row leaves the rendered tree while the session list still knows the id, so a
  // watchdog that only looked at `list.byId` kept the fold and the promotion gate latched.
  responseOverrides[`${API}/state`] = stateResult;
  await mount();
  const source = find('.dts-row--session', '会话 1');
  const other = find('.dts-row--topic', '设计');
  await act(async () => {
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = makeDataTransfer(['ses_1']);
    source.dispatchEvent(start);
  });
  await tick();
  assert.equal(other.getAttribute('aria-expanded'), 'false', 'the drag folds the other group');

  const workspace = workspaceSource.getSnapshot();
  await act(async () => {
    workspaceSource.set({ ...workspace, archivedSessionIds: ['ses_1'] });
  });
  await tick(80);

  const design = find('.dts-row--topic', '设计');
  assert.equal(design.getAttribute('aria-expanded'), 'true', 'the fold is released when an archive hides the row');
});

test('an uncommitted search draft is discarded when the locate command takes the view', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  window.localStorage.setItem(PREFS_KEY, JSON.stringify({ collapsedWorkspaces: [WORKSPACE], searchOpen: true }));
  await mount();
  const input = container.querySelector('.dts-header__search input');
  assert.ok(input, 'the search field is open');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '会话 9');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });

  // Shorter than the 180 ms debounce: the command runs while the draft is still pending.
  await pickHeaderMenuItem('定位当前会话');
  await tick(260);

  assert.equal(savedPrefs().search ?? '', '', 'the pending draft is dropped instead of committed after the landing');
  assert.ok(container.querySelector('.dts-row--session[data-dts-key="ses_0"]'), 'the located row stays on screen');
});

test('a hand-edited preference document cannot fake a switch or a query', async () => {
  responseOverrides[`${API}/state`] = stateResult;
  const workspace = workspaceSource.getSnapshot();
  workspaceSource.set({ ...workspace, archivedSessionIds: ['ses_1'] });
  // A document that went through an editor (or an older shape): 'false' is truthy, 7 is not a
  // workspace id and 42 is not a query. Reading them verbatim used to hide the whole tree.
  window.localStorage.setItem(PREFS_KEY, JSON.stringify({ showArchived: 'false', search: 42, workspaceFilter: 7 }));
  await mount();

  assert.ok(container.querySelector('.dts-row--session[data-dts-key="ses_0"]'), 'the tree still renders');
  assert.equal(
    container.querySelector('.dts-row--session[data-dts-key="ses_1"]'),
    null,
    "the string 'false' is not a truthy archived switch",
  );
  await act(async () => {
    container.querySelector('.dts-header .dts-iconbtn[title="搜索会话"]').dispatchEvent(new window.Event('click', { bubbles: true }));
  });
  await tick();
  assert.equal(container.querySelector('.dts-header__search input').value, '', 'the numeric search is coerced to an empty query');
});

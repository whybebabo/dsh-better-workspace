/**
 * The overlay panel.
 *
 * Owns geometry (cover the native workspace region, inert what it covers), the topic
 * document mirrored from the host, the session/workspace snapshots from DSH, and every
 * action the panel exposes. If the region cannot be measured or the host half is missing,
 * the panel renders nothing and releases the native region — the stock sidebar always wins.
 */
import * as React from 'react';
import { createPortal } from 'react-dom';
import { observeComposerSlot, resolveComposerWorkspace } from './composer.js';
import { observeWorkspaceRegion, readNativeWorkspaceExpansion, setRegionCovered, setRegionInert, watchRegionModals } from './geometry.js';
import { bindQuietBars, bindWheelChain } from './scroll-chain.js';
import { buildWorkspaceList, createSessionIndex, createTreeProjection, withWorkspaceCounts, DEFAULT_TOPIC_ID, isHiddenChild, isSideThread, locateSessionPlan, moveWithin, orderByManual, pendingStatusLabel, promoteSessionOrder, pruneSelectionForSection, sideThreadOwner, topicLabel, topicOfSession, ungroupedSessionIds, UNGROUPED_WORKSPACE_ID } from './model.js';
import { createPanelStore } from './store.js';
import { beginReorder, currentDrag, endDrag, readDragPayload, reorderVerdict, sessionReorderVerdict, writeReorderPayload } from './dnd.js';
import { runSessionAction, mergeOutcomes, BATCH_LIMIT } from './batch.js';
import { cx, Popover, MenuItem, SubMenuItem, AppIcon, Icon, StateMark, useLanguage, TopicMark, FocusReturnScope } from './widgets.jsx';
import { api } from './api.js';
import { appLabel, FILE_MANAGER_APPS, nameableApps, OPEN_IN_APP_ROUTES } from './open-in-app.js';
import { Header } from './header.jsx';
import { TopicTree } from './topic-tree.jsx';
import { useSessionSearch } from './session-search.js';
import { projectSelection, sectionKey, sectionScope, workspaceScope } from './tree-view.js';
import { BatchBar } from './batch-bar.jsx';
import { CreateTopicDialog, EditTopicDialog, DeleteTopicDialog, MoveToTopicDialog, RenameSessionDialog, RenameWorkspaceDialog, DeleteWorkspaceDialog } from './dialogs.jsx';
import { BatchResultDialog, DeleteSessionsDialog } from './results.jsx';
import { t } from './i18n.js';
import { formatRelative } from './time.js';
import { scheduleHover, schedulesOf } from './schedule.js';
import { shortcutHint } from './shortcut-hints.js';

/**
 * How long a freshly created topic keeps its landing highlight. The overlay publishes it to the
 * stylesheet as `--dts-reveal-ms`, so the fade and the class removal share one clock.
 */
const REVEAL_HIGHLIGHT_MS = 1600;

/**
 * How long a located session row keeps its tint.
 *
 * Longer than the topic landing aid on purpose: that one confirms a row the user just created,
 * while this one has to be found — possibly after the list scrolled a long way — so the eye needs
 * a moment after the scroll settles to catch it.
 */
const LOCATE_HIGHLIGHT_MS = 2400;

/**
 * Upper bound for fork pairs waiting for a snapshot that can place their source.
 *
 * A fork returns before the workspace snapshot necessarily accounts for the source id, so the
 * pair is queued and retried on the next publish. Counting sessions that can never be placed (a
 * source the panel does not list) would otherwise retain every fork of the page.
 */
const FORK_QUEUE_MAX = 64;
const EMPTY_LIST = Object.freeze({ ids: [], byId: {} });
const EMPTY_ARRAY = Object.freeze([]);

/**
 * The tree projection is only rendered when the panel is on screen. A rail-collapsed panel
 * still keeps the composer chip mounted, and that chip only needs the open session — building
 * the full 1500-row tree for one id on every session-list publish was pure main-thread cost.
 */
const EMPTY_TREE = Object.freeze({
  groups: [],
  search: '',
  truncated: false,
  matched: 0,
  currentSessionId: null,
  currentWorkspaceId: null,
});

/**
 * Mirrors a host snapshot store into React state.
 *
 * `enabled: false` releases the subscription without unmounting the hook. A hidden overlay
 * must not re-render on every host list publish — the session controller republishes the
 * whole list for each wire-visible projection change, so a rail-collapsed panel would have
 * been re-rendering (to `null`) several times per turn for nothing. Re-enabling re-reads the
 * current snapshot in the same effect, so nothing is missed while suspended.
 */
function useSnapshot(source, enabled = true) {
  const [value, setValue] = React.useState(() => (typeof source?.getSnapshot === 'function' ? source.getSnapshot() : undefined));
  React.useEffect(() => {
    if (!source || typeof source.subscribe !== 'function') return undefined;
    if (!enabled) return undefined;
    setValue(typeof source.getSnapshot === 'function' ? source.getSnapshot() : undefined);
    const unsubscribe = source.subscribe((next) => setValue(typeof next === 'function' ? next() : next ?? source.getSnapshot?.()));
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [source, enabled]);
  return value;
}

/**
 * The host's own "add workspace" control, still mounted under the cover.
 *
 * The panel's menu delegates to it instead of running a picker command itself: the host
 * composes the directory interaction per deployment (the OS chooser on Desktop, the in-app
 * browser when the server is reached over a tunnel or a non-loopback bind), and only its own
 * flow knows which one is mounted. `uiWorkspace.pickDirectory` exists only for the native
 * composition; the host refuses it with "the composed picker serves browse" everywhere else.
 */
function findNativeAddWorkspace(regionEl) {
  if (!regionEl) return null;
  return [...regionEl.querySelectorAll('button')].find((button) => {
    const label = (button.getAttribute('aria-label') || button.getAttribute('title') || '').trim();
    if (/^(添加工作区|add workspace|open folder)(…|\.\.\.)?$/i.test(label)) return true;
    // The shortcut is locale-independent, and only the workspace header binds ⌘/Ctrl+O.
    return /(^|\+)O$/i.test(button.getAttribute('aria-keyshortcuts') || '');
  }) ?? null;
}

/**
 * Stable-identity dispatch for the tree's callback props.
 *
 * `Section` and `SessionRow` are memoized, so every callback they receive has to keep its
 * identity across renders or the memo never matches — a fresh arrow per render re-authored
 * every mounted row for a hover, a status flip or the minute tick (measured on a 1500-session
 * tree: 55–63ms per trigger, DOM unchanged afterwards). Each handler is still written as a
 * plain closure over the current render and registered through `publish` at the end of that
 * render, so the frozen dispatcher always forwards to the newest closure and nothing can
 * capture stale state.
 */
const TREE_HANDLER_KEYS = [
  'onOpenSession', 'onMenu', 'onArchive', 'onPin', 'onRenameSession', 'onHint', 'onHintEnd',
  'onToggleWorkspaceCollapse', 'onToggleTopicCollapse', 'onToggleSelection', 'onSelectMany',
  'onFilterTopic', 'onNewSession', 'onNewSessionInTopic', 'onDropSessions', 'onRenameTopic', 'onDropOnRow', 'onToggleReveal',
];

/**
 * A plain snapshot of a trigger's viewport box.
 *
 * Menus used to keep only the trigger element and re-measure it on every render. The row action
 * strip is `display:none` unless its row is hovered or focus-within — and opening a menu moves
 * focus into the popover — so moving the pointer away collapsed the trigger to 0×0 and any later
 * render pinned the open menu to the viewport origin. The box is captured while the trigger is
 * still in its clicked state; `Popover` falls back to it only when the live box is gone.
 */
function anchorSnapshot(anchor) {
  if (!anchor || typeof anchor.nodeType !== 'number' || typeof anchor.getBoundingClientRect !== 'function') return null;
  const rect = anchor.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
}

function useStableDispatch(keys) {
  const latest = React.useRef(null);
  const frozen = React.useRef(null);
  if (frozen.current === null) {
    const dispatchers = {};
    for (const key of keys) {
      // `latest.current` is always the handlers object registered by the most recent render.
      dispatchers[key] = (...args) => latest.current?.[key]?.(...args);
    }
    frozen.current = dispatchers;
  }
  const publish = React.useCallback((handlers) => { latest.current = handlers; }, []);
  return [frozen.current, publish];
}

export function OverlayPanel({ actions, schedules }) {
  const language = useLanguage();
  const store = React.useMemo(() => createPanelStore(), []);
  // Identity-stable callbacks for the memoized tree; the closures themselves are re-registered
  // on every render (see `useStableDispatch`).
  const [treeHandlers, publishTreeHandlers] = useStableDispatch(TREE_HANDLER_KEYS);
  const [state, setState] = React.useState(() => store.getState());
  const [geom, setGeom] = React.useState({ visible: false, rect: null, reason: 'init', regionEl: null });
  const [menu, setMenu] = React.useState(null);
  /**
   * A context menu suppresses the row hover card, exactly as the stock browser does. The card
   * would otherwise sit above the menu (`z-index` 1500 vs 1200) after the pointer left the row.
   */
  const menuOpenRef = React.useRef(false);
  /** Synchronous gate: row actions can fire twice before React disables the busy toolbar. */
  const batchRunningRef = React.useRef(false);
  menuOpenRef.current = Boolean(menu);
  const [dialog, setDialog] = React.useState(null);
  const [outcome, setOutcome] = React.useState(null);
  const [progress, setProgress] = React.useState(null);
  const [toast, setToast] = React.useState(null);
  const [composer, setComposer] = React.useState({ container: null, workspaceTitle: null });
  const [composerMenu, setComposerMenu] = React.useState(null);
  const [hint, setHint] = React.useState(null);
  const [tipTop, setTipTop] = React.useState(null);
  /** Opening a card clears the last measurement so the first paint cannot inherit it. */
  const openHint = React.useCallback((next) => {
    if (menuOpenRef.current) return;
    setTipTop(null);
    setHint(next);
  }, []);
  const [now, setNow] = React.useState(() => Date.now());
  // A hover card that was up when a dialog opens would either float over the scrim or point at a
  // row the dialog is about to change: drop it as soon as the dialog owns the screen.
  React.useEffect(() => {
    if (dialog) {
      setHint(null);
      setTipTop(null);
    }
  }, [dialog]);
  /**
   * Bumped whenever a topic is armed so the blank-session watcher evaluates immediately.
   * A host that reuses an already-current blank may publish no new session list, and the
   * claim must not wait for an unrelated publish (or the 90s window) to run.
   */
  const [pendingEpoch, setPendingEpoch] = React.useState(0);
  const [dropHint, setDropHint] = React.useState(null);
  /**
   * The topic a create just added, kept only long enough to expand its workspace, scroll its
   * row into view and fade a highlight. Never persisted: it is a one-shot landing aid, not a
   * selection.
   */
  const [revealedTopic, setRevealedTopic] = React.useState(null);
  /**
   * The session the ⋯ menu just located, as `{ id }` — a fresh object per request, so asking
   * again for the same row re-runs the scroll instead of being dropped as an unchanged state.
   */
  const [located, setLocated] = React.useState(null);
  /** Frame/highlight timers for the locate landing aid. They must die with the overlay. */
  const locateRef = React.useRef({ frame: null, timer: null });
  /** The panel root. Scrolling resolves rows inside this instance, not the first one in the page. */
  const overlayRef = React.useRef(null);
  /** The panel's only scroll seat; the wheel chain and the native scrollbar both refer to it. */
  const scrollRef = React.useRef(null);
  /** Transient drag source while a workspace/topic is dragged; never persisted. */
  const [dragging, setDragging] = React.useState(null);
  const tipRef = React.useRef(null);
  const pendingRef = React.useRef(null);
  /** Blank-session watcher: the first ready snapshot primes the set, so reloads never re-file. */
  const autoFileRef = React.useRef({ primed: false, seen: new Set(), busy: new Set() });
  /**
   * Forks whose source is not placeable yet, as `{ sourceId, childId }`.
   *
   * A fork returns as soon as the host resolved the child id, which can be a publish before the
   * workspace snapshot accounts for the source. Keeping the pair (instead of dropping it) is what
   * makes the filing eventual: the next snapshot drains the queue.
   */
  const forkQueueRef = React.useRef([]);
  /** Bumped whenever a fork pair is queued, so the drain effect runs without a list publish. */
  const [forkEpoch, setForkEpoch] = React.useState(0);
  /** Panel-owned timers. All must die with the overlay, or they outlive it and keep firing. */
  const timersRef = React.useRef({ toast: null, arm: null });

  /**
   * "On screen" is the one condition every resident subscription and timer below hangs off.
   * This is deliberately computed from `geom.visible` alone — not from `state.ready` —
   * because the geometry observer is what brings the panel back; gating it on readiness
   * would deadlock the first paint.
   *
   * The composing chip is the one exception: it is portaled into the host composer rather
   * than painted inside the covered region, so it stays on screen when the sidebar collapses
   * to the rail. Its store subscription therefore follows the seat, not the panel.
   */
  const onScreen = Boolean(geom.visible);
  const composerSeated = Boolean(composer.container);

  // The composer chip stays mounted while the sidebar is collapsed, so the open-session id it
  // renders must keep following the host list. Statuses are only needed by the tree, which is
  // unmounted while hidden, so that subscription still follows the panel alone.
  const sessionSnapshot = useSnapshot(actions.sessionStore, onScreen || composerSeated);
  const sessionStatuses = useSnapshot(actions.sessionStatusStore, onScreen);
  /**
   * The workspace list stays subscribed while hidden: the rail bridge uses it as its input.
   * "添加工作区" from the collapsed rail keeps the host's picker in the rail and expands the
   * sidebar once the new workspace lands — that transition is detected right here, so
   * suspending this one would silently break the rail (caught by
   * `the collapsed rail routes its new session and search through the panel`).
   */
  const workspaceSnapshot = useSnapshot(actions.workspaceStore);
  const environments = useSnapshot(actions.environmentStore, onScreen);
  const scheduleSnapshot = useSnapshot(schedules, onScreen);
  const schedulesById = scheduleSnapshot?.bySession ?? null;

  React.useEffect(() => {
    if (!onScreen && !composerSeated) return undefined;
    return store.subscribe(() => setState(store.getState()));
  }, [store, onScreen, composerSeated]);
  React.useEffect(() => () => store.dispose?.(), [store]);
  React.useEffect(() => {
    // The catalog is read only once the panel is on screen; the store coalesces refreshes.
    // Suspending it releases the two host invalidations, so a hidden rail costs nothing.
    if (!onScreen) {
      schedules?.pause?.();
      return undefined;
    }
    schedules?.resume?.();
    schedules?.start?.();
    return undefined;
  }, [schedules, onScreen]);
  React.useEffect(() => {
    // A hidden panel does not need the sidecar document; `store.load()` on resume refreshes it,
    // so a rail-collapsed window stops issuing this GET entirely. The composer chip is the
    // exception: it is portaled outside the covered region, so a page that *starts* collapsed
    // still has to read the document once to know which topic the open session belongs to.
    if (!onScreen && !composerSeated) return undefined;
    store.load();
    return undefined;
  }, [store, onScreen, composerSeated]);
  /**
   * Workspace membership repair, once per page load.
   *
   * The host decides a session's workspace from its artifact `cwd`. A session whose cwd matches
   * a workspace but which was never accounted (a workspace re-created after deletion, a crash
   * between the header write and `attachSession`, a session resumed through a non-create path)
   * is shown by the native list — and by this panel — in the trailing 未分组 bucket. It reads
   * as "the session moved/disappeared" even though the log is intact, and removing the plugin
   * leaves it there. The host route re-attaches exactly those sessions through the official
   * `attachSession`, which re-validates the path and prepends (so the row leads its workspace,
   * like a freshly started one). Runs once per on-screen pass, with a bounded retry when the
   * host services are not mounted yet (`available:false` on a successful response is a
   * boot-order answer, not "nothing to repair").
   */
  const adoptState = React.useRef({ done: false, attempts: 0, timer: null });
  /**
   * One shared reporter for both call sites (first paint and the manual reload): a moved row is
   * announced, and a refused one is surfaced too — the host refuses when the session directory
   * is gone or was moved, which is exactly the case the user can still act on.
   */
  const reportAdopt = React.useCallback((result) => {
    if (!result) return;
    const moved = result.moved ?? result.adopted ?? [];
    if (moved.length > 0) {
      // The host's own list is what the tree is built from; re-read it so the rows move now.
      // `refresh()` returns a Promise; `then` also turns a synchronous throw into a rejection
      // this chain can swallow.
      void Promise.resolve().then(() => actions.refreshSessions()).catch(() => { /* optional */ });
    }
    const failed = Array.isArray(result.failed) ? result.failed : [];
    // The host caps one repair pass at 200 registry writes; say so instead of leaving the rest
    // silently in 未分组 until the next refresh.
    const deferred = Number(result.deferred) || 0;
    // One toast, not three: `flash` replaces the previous message, so reporting "moved",
    // "refused" and "deferred" as separate calls left only the last line on screen.
    const parts = [];
    if (moved.length > 0) parts.push(t('session.adopted', { n: moved.length }));
    if (failed.length > 0) parts.push(t('session.adoptRefused', { n: failed.length }));
    if (deferred > 0) parts.push(t('session.adoptDeferred', { n: deferred }));
    if (parts.length > 0) flash(parts.join(' · '), failed.length > 0 ? 'bad' : 'info');
  }, [actions]);
  React.useEffect(() => {
    if (!onScreen) return undefined;
    const state = adoptState.current;
    if (state.done) return undefined;
    let active = true;
    const run = () => {
      store.adoptSessions().then((result) => {
        if (!active || state.done) return;
        // A 500/network failure already carries `error`; retrying it would hammer a broken host.
        // The boot race is a successful `available:false`, which is worth another look.
        if (result?.available === false && !result.error && state.attempts < 3) {
          const delay = 500 * 2 ** state.attempts;
          state.attempts += 1;
          state.timer = setTimeout(() => {
            state.timer = null;
            run();
          }, delay);
          return;
        }
        state.done = true;
        reportAdopt(result);
      });
    };
    if (state.timer === null) run();
    return () => {
      active = false;
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    };
  }, [onScreen, reportAdopt, store]);
  React.useEffect(() => {
    if (!onScreen) return undefined;
    // Aligned to the next minute boundary instead of a free-running 30s tick: `now` only feeds
    // minute-precision labels, so polling twice a minute re-rendered the whole tree for a
    // string that could not change. Setting state to the same minute is dropped by React.
    let timer = null;
    const arm = () => {
      const delay = 60_000 - (Date.now() % 60_000) + 20;
      timer = setTimeout(() => {
        setNow(Date.now());
        arm();
      }, delay);
    };
    // Re-arm on every resume so a panel that was hidden across a minute boundary is repainted
    // immediately rather than after up to a minute of stale labels.
    setNow(Date.now());
    arm();
    return () => clearTimeout(timer);
  }, [onScreen]);
  /**
   * The tree only reads `now` through minute-precision labels, so a 30s tick inside the same
   * minute must not re-render anything. Quantizing here (instead of inside the row) is what
   * makes the row fingerprints stable across those ticks.
   */
  const minuteNow = Math.floor(now / 60_000) * 60_000;
  // A scheduled-task card is taller than the old three-line tooltip; measure it once laid out
  // and keep the bottom edge on screen (the inline style only carries the unmeasured guess).
  React.useLayoutEffect(() => {
    if (!hint) {
      if (tipTop !== null) setTipTop(null);
      return;
    }
    const node = tipRef.current;
    if (!node) return;
    const maxTop = window.innerHeight - node.offsetHeight - 8;
    const next = Math.round(Math.max(8, Math.min(hint.rect.top - 2, maxTop)));
    if (next !== tipTop) setTipTop(next);
  }, [hint, now, scheduleSnapshot, tipTop]);
  React.useEffect(() => () => {
    clearTimeout(timersRef.current.toast);
    clearTimeout(timersRef.current.arm);
    clearTimeout(locateRef.current.timer);
    if (locateRef.current.frame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(locateRef.current.frame);
    }
    locateRef.current.frame = null;
  }, []);

  React.useEffect(() => {
    let alive = true;
    const unsubscribe = observeComposerSlot((next) => {
      if (alive) setComposer(next);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  React.useEffect(() => {
    let alive = true;
    const unsubscribe = observeWorkspaceRegion((next) => {
      if (alive) setGeom(next);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  /**
   * Adopts the native sidebar's expansion state once per activation.
   *
   * The panel keeps its own collapse preferences, so enabling it used to restore whatever it
   * looked like the last time it ran — even when the user had just collapsed every group in the
   * stock list. That made the visible result depend on which UI was used before the toggle. On
   * activation, read the still-mounted native rows and adopt their workspace-level expansion;
   * topic-collapse preferences stay untouched because the stock list has no folders. After that
   * the plugin's own chevrons own the state. Disabling the host row clears `hostEnabled`, which
   * re-arms this for the next enable; a rail collapse does not (same mount, unchanged native
   * state).
   *
   * Host rows can appear a frame or two after `/state` (the workspace list is a separate
   * snapshot), so wait for the first workspace row with a bounded observer instead of treating
   * "not painted yet" as "all collapsed".
   */
  const nativeExpansionSync = React.useRef({ synced: false });
  React.useEffect(() => {
    if (state.hostEnabled === false) {
      nativeExpansionSync.current.synced = false;
      return undefined;
    }
    if (nativeExpansionSync.current.synced) return undefined;
    if (!geom.visible || !state.ready || !state.reachable || !geom.regionEl) return undefined;
    // Wait for the workspace snapshot itself, not only `/state`: an incomplete first publish
    // would otherwise adopt the rows that happen to be painted and stop observing too early.
    if (workspaceSnapshot?.phase !== 'ready') return undefined;

    let observer = null;
    let timer = null;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      observer?.disconnect();
      observer = null;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const adopt = () => {
      const expansion = readNativeWorkspaceExpansion(geom.regionEl);
      if (!expansion) return false;
      const prefs = store.getState().prefs;
      const before = prefs.collapsedWorkspaces ?? [];
      const collapsed = new Set(before);
      for (const [key, expanded] of expansion) {
        // The native trailing bucket has an empty key; the panel's virtual workspace id is a
        // reserved value that cannot collide with a real Workspace id.
        const workspaceId = key === '' ? UNGROUPED_WORKSPACE_ID : key;
        if (expanded) collapsed.delete(workspaceId);
        else collapsed.add(workspaceId);
      }
      const next = [...collapsed];
      const same = next.length === before.length && next.every((entry) => before.includes(entry));
      if (!same) store.setPrefs({ collapsedWorkspaces: next });
      nativeExpansionSync.current.synced = true;
      stop();
      return true;
    };
    if (adopt()) return undefined;
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(adopt);
      observer.observe(geom.regionEl, { childList: true, subtree: true });
    }
    // A flat-list host never renders workspace headers; stop waiting instead of observing forever.
    timer = setTimeout(stop, 3000);
    return stop;
  }, [state.hostEnabled, state.ready, state.reachable, geom.visible, geom.regionEl, workspaceSnapshot?.phase, store]);

  // Keep the covered native region out of the tab order while the panel is up, and hand the
  // region back whenever a native dialog opens inside it. The same toggle marks the region as
  // covered for the stylesheet, which hides it on macOS desktop (the cover there is clear).
  React.useEffect(() => {
    const region = geom.regionEl;
    if (!region) return undefined;
    const covered = geom.visible && state.ready && state.reachable;
    let modalOpen = false;
    const apply = () => {
      const own = covered && !modalOpen;
      setRegionInert(region, own);
      setRegionCovered(region, own);
    };
    apply();
    const stopWatching = covered ? watchRegionModals(region, (open) => { modalOpen = open; apply(); }) : () => {};
    return () => {
      stopWatching();
      setRegionInert(region, false);
      setRegionCovered(region, false);
    };
  }, [geom.visible, geom.regionEl, state.ready, state.reachable]);

  /**
   * Joins the panel and the sidebar viewport into one wheel chain, and applies the shell's
   * pointer-away scrollbar rule to the panel's bar.
   *
   * The shell's own hand-off (`scroll-handoff.ts`) only sees wheel events over its viewport, and
   * its section scroller is the native list hidden behind the panel — left alone, a wheel over
   * the panel's header or the navigation does nothing visible once the viewport ends. The cover
   * already extends over the native list's scrollbar (see `visibleRect`), so the panel's bar is
   * the single one on the seat; this effect makes the two visible regions scroll as one chain.
   */
  React.useEffect(() => {
    if (!geom.visible || !state.ready || !state.reachable) return undefined;
    const overlay = overlayRef.current;
    const scroller = scrollRef.current;
    const panel = typeof overlay?.querySelector === 'function' ? overlay.querySelector('.dts-panel') : null;
    const viewport = geom.viewportEl ?? null;
    const column = geom.sidebarCol ?? null;
    if (!overlay || !column) return undefined;
    // The bar's pointer rule only needs the column; the wheel chain needs both scroll seats.
    const stopWheel = panel && scroller && viewport
      ? bindWheelChain({ overlay, panel, scroller, viewport, column, regionEl: geom.regionEl ?? null })
      : () => {};
    const stopQuiet = bindQuietBars({ overlay, column });
    return () => {
      stopWheel();
      stopQuiet();
    };
  }, [geom.visible, geom.viewportEl, geom.sidebarCol, geom.regionEl, state.ready, state.reachable]);

  const prefs = state.prefs;
  const list = sessionSnapshot ?? EMPTY_LIST;
  const items = workspaceSnapshot?.items ?? EMPTY_ARRAY;
  const archivedIds = workspaceSnapshot?.archivedSessionIds ?? EMPTY_ARRAY;
  const pinnedIds = workspaceSnapshot?.pinnedSessionIds ?? EMPTY_ARRAY;

  /**
   * `buildTree` is only useful when the visible branch will actually render it. In rail mode
   * the panel returns `null` below, but the composer chip keeps the session subscription alive;
   * without this gate every session-list publish rebuilt the whole tree (measured ~2.5–3.3 ms
   * for 1500 sessions, more once empty workspaces are present) to throw the result away.
   */
  const treeEnabled = onScreen && state.ready && state.reachable;

  /**
   * The workspace list is the rail's, the composer chip's and the filter reconciler's input, so
   * it stays current while collapsed. Its per-workspace counts belong to the header alone: they
   * cost a path index plus a walk over every workspace's sessions, and a hidden panel rendered
   * no header to read them.
   */
  const workspaceList = React.useMemo(() => buildWorkspaceList({ items, environments }), [items, environments]);
  // Use the whole session snapshot as the invalidation boundary: a host can publish a new
  // wrapper with a reused byId. Status, preferences and the minute clock do not change membership.
  const sessionIds = React.useMemo(() => Object.keys(list.byId ?? {}), [list]);
  const sessionIndex = React.useMemo(
    () => createSessionIndex({ workspaces: workspaceList, list, ids: sessionIds }),
    [workspaceList, list, sessionIds],
  );
  const options = React.useMemo(
    () => (treeEnabled ? withWorkspaceCounts({ workspaces: workspaceList, list, archivedIds, sessionIndex }) : workspaceList),
    [treeEnabled, workspaceList, list, archivedIds, sessionIndex],
  );
  // Selection and reveal are applied to the finished tree. Only the effective search and
  // preferences that affect the projection should invalidate it.
  const query = prefs.searchOpen ? prefs.search.trim() : '';
  const {
    workspaceFilter, topicFilter, topicFilterWorkspace, showArchived,
    collapsedWorkspaces, collapsedTopics, workspaceOrder, sessionOrder,
  } = prefs;
  const search = useSessionSearch(actions, treeEnabled ? query : '', showArchived, archivedIds);
  // Only the status table and clock can change without affecting membership or order.
  // Replacing this projection also releases its member index when the panel hides.
  const projectTree = React.useMemo(
    () =>
      treeEnabled
        ? createTreeProjection({
          items,
          environments,
          list,
          sessionIndex,
          archivedIds,
          pinnedIds,
          topicsOf: store.topicsOf,
          assignmentsOf: store.assignmentsOf,
          prefs: {
            workspaceFilter, topicFilter, topicFilterWorkspace, showArchived,
            collapsedWorkspaces, collapsedTopics, workspaceOrder, sessionOrder,
          },
          query,
          searchHits: search.hits,
        })
        : null,
    [
      treeEnabled, items, environments, list, sessionIndex, archivedIds, pinnedIds, state.workspaces, store, language,
      query, search.hits, workspaceFilter, topicFilter, topicFilterWorkspace, showArchived, collapsedWorkspaces, collapsedTopics, workspaceOrder, sessionOrder,
    ],
  );
  const tree = React.useMemo(
    () => projectTree?.({ statuses: sessionStatuses, now: minuteNow }) ?? EMPTY_TREE,
    [projectTree, sessionStatuses, minuteNow],
  );
  /** The open session for the composer chip / delete hand-off; independent of the tree. */
  const currentSessionId = sessionIndex.currentSessionId ?? null;

  // Reveal state is shared by the menus and checkboxes. The toolbar, actions and
  // sections all use the same projection of the selection onto the current tree.
  const revealedBuckets = React.useMemo(() => new Set(prefs.revealedBuckets), [prefs.revealedBuckets]);
  const selectedIds = React.useMemo(() => new Set(state.selection), [state.selection]);
  const { rows: selectedRows, bySection: selectionBySection } = React.useMemo(
    () => projectSelection(tree.groups, selectedIds),
    [tree, selectedIds],
  );
  /** Ids of the selected rows that still exist in the tree — what a batch may be sent. */
  const liveSelection = React.useMemo(() => selectedRows.map((row) => row.id), [selectedRows]);
  /**
   * Move-to-topic is workspace-scoped. A selection spanning two real workspaces used to move
   * only the majority workspace and leave the rest selected under a dialog that claimed to
   * process the whole count; disable the action instead of silently dropping rows.
   */
  const hasMixedWorkspaces = React.useMemo(
    () => new Set(selectedRows
      .map((row) => row.workspaceId)
      .filter((id) => id && id !== UNGROUPED_WORKSPACE_ID)).size > 1,
    [selectedRows],
  );
  /**
   * A hover card belongs to a row that may disappear while the pointer never leaves it:
   * archiving, a search/filter that hides it, or the sidebar collapsing to the rail (the tree
   * unmounts, so the row never fires `mouseleave`). Clear it when its row is no longer in the
   * projection, otherwise an old card can reappear at a stale rect after the panel returns.
   */
  React.useEffect(() => {
    if (!hint) return;
    const present = onScreen && tree.groups.some((group) => group.sections.some((section) => section.rows.some((row) => row.id === hint.row.id)));
    if (!present) setHint(null);
  }, [hint, onScreen, tree]);

  // A filter pointing at a closed workspace or a deleted topic must not strand the panel —
  // but only once *both* inputs have arrived. The workspace list is a host snapshot that is
  // ready on the first paint, while the sidecar document is a separate HTTP read; reconciling
  // on the list alone let `topicsOf()` answer with just the virtual default group, so every
  // filter on a custom group looked deleted and was cleared — and persisted that way.
  React.useEffect(() => {
    if (!state.ready) return;
    const workspacePhase = workspaceSnapshot?.phase ?? null;
    if (options.length === 0 && workspacePhase !== 'ready') return;
    // Only groups that still belong to a live workspace keep a filter alive; a deleted
    // workspace (or a topic of it) must not strand the view. `topicsOf` also carries the
    // virtual default group of workspaces that have no sidecar document yet.
    const live = new Map();
    for (const option of options) {
      live.set(option.workspaceId, new Set((store.topicsOf(option.workspaceId) ?? []).map((topic) => topic.id)));
    }
    store.reconcile({
      workspaceExists: (workspaceId) => live.has(workspaceId),
      // With a paired owner the question is answered inside that one workspace; without it (a
      // preference document from an older build) any workspace that still has the id will do.
      topicExists: (topicId, workspaceId) => (workspaceId
        ? live.get(workspaceId)?.has(topicId) === true
        : [...live.values()].some((ids) => ids.has(topicId))),
    });
  }, [options, state.ready, state.workspaces, store, workspaceSnapshot?.phase]);

  /**
   * Files a freshly forked child into the group its source was showing in.
   *
   * The host attaches a fork to the source's workspace but knows nothing about the topic
   * sidecar, so an unfiled child renders in the default group. The reserved default group needs
   * no write — an unfiled session already lives there — and the virtual 未分组 bucket has no
   * sidecar document. A child that already carries an assignment (the row menu or another
   * window filed it first) keeps that group.
   *
   * `busy` is the one-write guard: the row menu files the child it asked for and the queued
   * fork pairs below file the same child, and whichever runs first wins.
   */
  function fileForkedSession(childId, workspaceId, topicId) {
    if (!childId || !workspaceId || workspaceId === UNGROUPED_WORKSPACE_ID) return;
    if (!topicId || topicId === DEFAULT_TOPIC_ID) return;
    const auto = autoFileRef.current;
    if (auto.busy.has(childId)) return;
    if ((store.assignmentsOf(workspaceId) ?? {})[childId]) return;
    const topic = (store.topicsOf(workspaceId) ?? []).find((entry) => entry.id === topicId);
    if (!topic) return;
    // The watcher below sees the same child in the list; `busy` keeps it from writing a second
    // time while this request is in flight.
    auto.busy.add(childId);
    store
      .assign({ workspaceId, sessionIds: [childId], topicId })
      .catch(() => { /* stays in the default bucket; the row menu can still move it */ })
      .finally(() => auto.busy.delete(childId));
  }

  /**
   * Registers the fork observer, which is the only way to tell which source a child came from.
   *
   * DSH 0.2.1-rc.3 stopped stamping a fork with its source (the upstream "independent forks"
   * change removed `parentSession` from the child header and `parentSessionId` from the list
   * summary), so the list alone can no longer place a fork. Every fork surface funnels through
   * `sessions.fork`, which resolves to the child id — the pair is observed there and queued.
   *
   * Re-subscribed on every list phase change: the service can mount after this panel does, and
   * a missed registration would silently drop the feature for the rest of the page.
   */
  React.useEffect(() => {
    const unsubscribe = actions.watchForks?.((fork) => {
      const queue = forkQueueRef.current;
      if (queue.some((entry) => entry.childId === fork.childId)) return;
      // Bounded: a host stuck without workspace snapshots must not grow this forever.
      if (queue.length >= FORK_QUEUE_MAX) queue.shift();
      queue.push(fork);
      setForkEpoch((value) => value + 1);
    });
    return () => unsubscribe?.();
  }, [actions, sessionSnapshot?.phase]);

  /**
   * Drains the queued fork pairs into their source's group, once the snapshots can place them.
   *
   * A pair whose source cannot be resolved yet is kept rather than dropped: the fork resolves
   * before the workspace snapshot necessarily accounts for the source, and the next publish
   * retries. A source in the default group needs no write, exactly like the row menu's own path.
   * A source that is a SIDE CONVERSATION is the one hidden case with a rule of its own: the
   * thread has no workspace of its own, so the conversation that owns it supplies the group —
   * that is what makes "保存为主对话" land in the same folder as the conversation it came from
   * instead of the default bucket.
   */
  React.useEffect(() => {
    const queue = forkQueueRef.current;
    if (queue.length === 0) return;
    const byId = list.byId ?? {};
    const keep = [];
    for (const entry of queue) {
      // A side conversation saved as a main conversation ("保存为主对话") forks a HIDDEN child: the
      // thread sits in no workspace, so the conversation that owns it decides the group.
      // `sideThreadOwner` walks over every subagent ancestor (a nested child must not dead-end)
      // and answers null when the chain leaves the known list. Any other subagent source keeps
      // the old rule — never filed — because nothing promises such a child is a conversation.
      const source = byId[entry.sourceId];
      const sideThread = isSideThread(source);
      if (isHiddenChild(source) && !sideThread) continue;
      const ownerId = sideThread ? sideThreadOwner({ id: entry.sourceId, byId }) : entry.sourceId;
      if (!ownerId) continue;
      const workspace = sessionIndex.workspaceForSession(ownerId);
      if (!workspace) {
        keep.push(entry);
        continue;
      }
      const assignments = store.assignmentsOf(workspace.workspaceId) ?? {};
      const known = new Set((store.topicsOf(workspace.workspaceId) ?? []).map((topic) => topic.id));
      // The same derivation the tree and the composer chip use, so a legacy fork that follows
      // its own source's chain hands its child the group it is actually rendered in.
      const topicId = topicOfSession({ id: ownerId, byId, assignments, topicIds: known });
      fileForkedSession(entry.childId, workspace.workspaceId, topicId);
    }
    forkQueueRef.current = keep;
  }, [forkEpoch, list, sessionIndex, state.workspaces, store]);

  /**
   * New-session filing. Two paths share one watcher so a blank is claimed exactly once:
   *
   * - an explicit "new session in this topic" arms `pendingRef`, and that topic wins;
   * - otherwise the blank stays in the workspace's **default group** unless the panel is
   *   filtered to a topic, in which case it joins the topic being looked at.
   *
   * A forked child is the one non-blank arrival with a rule of its own: it joins the group its
   * source is showing in. The row menu files its own fork immediately, and the observed fork
   * command above covers the stock shortcut, a branch made from the chat view and a fork another
   * window made — whatever the child's own summary carries.
   *
   * The `parentId` loop below is the **legacy** path: DSH 0.2.1-rc.3 stopped recording a fork's
   * source, so it can only fire for artifacts written by an older host (or an older build of this
   * panel that still read the lineage). It stays because those children render under an inherited
   * group in the tree, and deleting the loop would make the retained lineage read-only.
   *
   * This used to file every implicit blank into the workspace's most recently *created* topic:
   * clicking 新会话 dropped the row into a group the user was not looking at (and, before new
   * topics led the list, often at the bottom of the workspace), while the stock list puts a new
   * session first in its workspace. The blank sorts first inside the default bucket; a
   * workspace without custom topics has that as its only bucket, and after topics are created
   * the user's own order decides where the default bucket sits. Leaving the row unfiled keeps
   * the stock "new session leads its bucket" feel without filing it into a folder the user did
   * not choose. Nothing is written to the sidecar for it.
   *
   * The first ready snapshot primes the seen set, so a blank that already existed when the
   * panel mounted (a reload with an unsaved New Session) is never re-filed.
   */
  React.useEffect(() => {
    const byId = list.byId ?? {};
    const ids = sessionIndex.ids;
    const auto = autoFileRef.current;
    if (!auto.primed) {
      if (list.phase !== 'ready' && ids.length === 0) return;
      auto.primed = true;
      for (const id of ids) auto.seen.add(id);
      return;
    }

    const fresh = ids.filter((id) => !auto.seen.has(id));
    // Legacy lineage only (see the block comment): a host that still stamps the source onto the
    // child, so the child arrives with no topic assignment of its own. Checked before the
    // armed-topic branch so an arm waiting for a blank cannot delay a fork's filing.
    for (const id of fresh) {
      const child = byId[id];
      if (!child?.parentId || isHiddenChild(child) || auto.busy.has(id)) continue;
      // A child forked FROM a side conversation records the thread as its parent. That is the
      // only hidden parent a promotion can have, so walking past it is the whole rule; every
      // other parent keeps answering for its child, exactly as before.
      const parentId = isSideThread(byId[child.parentId]) ? sideThreadOwner({ id, byId }) : child.parentId;
      if (!parentId) continue;
      const workspace = sessionIndex.workspaceForSession(parentId);
      if (!workspace) continue;
      const assignments = store.assignmentsOf(workspace.workspaceId) ?? {};
      // Already filed by the row menu or another window: respect that group.
      if (assignments[id]) continue;
      const topicId = assignments[parentId] ?? DEFAULT_TOPIC_ID;
      // An unfiled child already renders in the default group, where its parent is.
      if (topicId === DEFAULT_TOPIC_ID) continue;
      fileForkedSession(id, workspace.workspaceId, topicId);
    }

    const pending = pendingRef.current;
    if (pending && Date.now() > pending.until) {
      pendingRef.current = null;
      clearTimeout(timersRef.current.arm);
      timersRef.current.arm = null;
    }

    const active = pendingRef.current;
    if (active) {
      // Only a blank session is the one we just asked the host to start. Without this
      // restriction, opening an existing session right afterwards would file it by mistake.
      // It must also belong to the workspace the user clicked in: a blank created by another
      // window in a different workspace is not ours to file, and assigning it here would
      // persist a cross-workspace assignment.
      const inScope = (id) => Boolean(byId[id]?.blank
        && !byId[id]?.parentId
        && sessionIndex.workspaceForSession(id)?.workspaceId === active.workspaceId);
      const freshBlank = ids.filter((id) => !active.seen.has(id) && inScope(id));
      // The host *reuses* an existing blank in the workspace instead of minting a new id
      // (`UiWorkspaceService.createInWorkspace`), so a claim keyed only on new ids would
      // leave the reused blank unfiled. The reused blank becomes the main view; claim it too.
      const currentId = sessionIndex.currentSessionId;
      const reusedBlank = currentId && inScope(currentId) ? currentId : null;
      const target = freshBlank.includes(currentId) ? currentId : (freshBlank[0] ?? reusedBlank);
      if (!target) return;
      pendingRef.current = null;
      clearTimeout(timersRef.current.arm);
      timersRef.current.arm = null;
      auto.seen.add(target);
      // `topicId` is always a concrete group id (`tp_default` for the default group, not
      // `null`); a stale id simply fails the lookup below and leaves the blank unfiled.
      const topic = (store.topicsOf(active.workspaceId) ?? []).find((entry) => entry.id === active.topicId);
      if (!topic) return;
      auto.busy.add(target);
      store
        .assign({ workspaceId: active.workspaceId, sessionIds: [target], topicId: active.topicId })
        .then(() => flash(t('session.movedTo', { name: topicLabel(topic) })))
        .catch(() => { /* the session stays unfiled; the row menu can still move it */ })
        .finally(() => auto.busy.delete(target));
      return;
    }

    const blanks = fresh.filter((id) => byId[id]?.blank && !byId[id]?.parentId && !auto.busy.has(id));
    for (const id of fresh) if (!byId[id]?.blank || byId[id]?.parentId) auto.seen.add(id);
    // Only an active topic filter gives the implicit path a target. Without one the blank stays
    // unfiled, which is the default group — the stock list's placement inside that bucket.
    const filteredWorkspace = prefs.topicFilter
      ? options.find((option) => (store.topicsOf(option.workspaceId) ?? []).some((entry) => entry.id === prefs.topicFilter)) ?? null
      : null;
    const filteredTopic = filteredWorkspace
      ? (store.topicsOf(filteredWorkspace.workspaceId) ?? []).find((entry) => entry.id === prefs.topicFilter) ?? null
      : null;
    for (const id of blanks) {
      if (!filteredTopic) {
        // No target. While the sidecar document is still loading, "that group is gone" is not
        // an answer: `topicsOf` knows only the virtual default group until `/state` lands, and
        // marking the blank seen here dropped it for the rest of the page. It stays fresh —
        // exactly like an id that no workspace accounts for yet (see below).
        if (prefs.topicFilter && !state.ready) continue;
        auto.seen.add(id);
        continue;
      }
      // The virtual default group is where unfiled sessions already live; filing into it
      // would only materialize the sidecar document for no visible change.
      if (filteredTopic.system) {
        auto.seen.add(id);
        continue;
      }
      // A blank can arrive before the Workspace record accounts for it; `cwd` is the same
      // fallback the tree uses. An id that cannot be placed yet must stay fresh: marking it
      // seen here dropped the auto-file permanently when the next snapshot supplied the
      // workspace/cwd.
      const workspace = sessionIndex.workspaceForSession(id);
      if (!workspace) continue;
      auto.seen.add(id);
      // The filter names one workspace: a blank started somewhere else must not be written
      // into the filtered topic. That would be a cross-workspace assignment — exactly what
      // the drag guard refuses — and it would make the row vanish from the view it was started
      // in. Such a blank simply stays unfiled.
      if (workspace.workspaceId !== filteredWorkspace.workspaceId) continue;
      auto.busy.add(id);
      store
        .assign({ workspaceId: workspace.workspaceId, sessionIds: [id], topicId: filteredTopic.id })
        .catch(() => { /* stays in the default bucket; the row menu can still move it */ })
        .finally(() => auto.busy.delete(id));
    }
    // Only a new session list (or workspace list) can introduce a blank to file, and arming a
    // pending topic is the one moment where a *reused* blank already sits in the current list.
    // Without this dependency array the whole scan ran on every render — each hover, toast and
    // keystroke. `pendingRef` is a ref, so the arm itself is replayed through the ref check
    // below when the list next publishes.
  }, [list, sessionIndex, options, store, state.ready, state.workspaces, pendingEpoch]);

  /**
   * Lands a just-created topic in view.
   *
   * Creating a group from the workspace ⋯ menu used to leave it wherever the tree happened to
   * be: a collapsed workspace hid it outright, and in a long list the new row could sit above
   * the scroll position. Expanding is done through the same preference the chevron writes, so
   * it survives a reload like any other expand; the scroll/highlight is transient.
   *
   * The row can reach the tree one render after this effect first runs (the create response is
   * followed by a store reload), so a bounded run of frames retries. Filters are deliberately
   * untouched: a search or "only this topic" hides other rows by the user's own choice, and
   * revealing a new group must not silently rewrite that choice.
   */
  React.useEffect(() => {
    if (!revealedTopic) return undefined;
    const rowOf = () => {
      const scope = overlayRef.current;
      if (!scope) return null;
      return [...scope.querySelectorAll('[data-dts-topic]')].find(
        (node) => node.dataset.dtsTopic === revealedTopic.topicId && node.dataset.dtsWorkspace === revealedTopic.workspaceId,
      ) ?? null;
    };
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (callback) => setTimeout(callback, 16);
    const stop = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
    let frame = null;
    let tries = 0;
    const settle = () => {
      const row = rowOf();
      if (row) {
        if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (tries++ < 30) frame = raf(settle);
    };
    settle();
    const timer = setTimeout(() => setRevealedTopic(null), REVEAL_HIGHLIGHT_MS);
    return () => {
      if (frame !== null) stop(frame);
      clearTimeout(timer);
    };
  }, [revealedTopic]);

  /**
   * Scrolls the row the ⋯ menu just located into view, and hands it keyboard focus.
   *
   * The row is already in the projection when this runs — the command rewrote the collapse
   * preferences in the same click — but the *geometry* is not final: an opened group/topic grows
   * over ~200ms (the CSS grid row), so a scroll computed on the first frame lands where the row
   * used to be. Hence a few re-scrolls while the layout settles; `block: 'nearest'` is a no-op
   * once the row is fully in view, so the retries never fight the user scrolling by hand.
   * The first pass centres the row, because "where is my session?" is answered better by context
   * around it than by a row clipped at the edge.
   *
   * The menu item that ran the command unmounts with the menu, so without this the focus falls
   * to `<body>`: a keyboard user's next Tab would restart from the top of the page. The row is
   * focused only when nothing else holds focus — an outside click or a field the user is typing
   * in keeps it.
   */
  React.useEffect(() => {
    if (!located) return undefined;
    const scope = overlayRef.current;
    if (!scope) return undefined;
    const rowOf = () => {
      for (const row of scope.querySelectorAll('[data-dts-motion="session"]')) {
        if (row.dataset.dtsKey === located.id) return row;
      }
      return null;
    };
    const settle = (block) => {
      const row = rowOf();
      if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block });
    };
    // An invisible live region announces the landing; focus is what makes the next keystroke
    // act on the row instead of the page.
    const active = typeof document === 'undefined' ? null : document.activeElement;
    const row = rowOf();
    if (row && typeof row.focus === 'function' && (active === null || active === document.body)) {
      row.focus({ preventScroll: true });
    }
    settle('center');
    const timers = [140, 280, 460].map((delay) => setTimeout(() => settle('nearest'), delay));
    return () => timers.forEach(clearTimeout);
  }, [located]);

  /**
   * Expands a workspace/topic and arms the one-shot landing aid. Only collapsed entries are
   * removed, and only when something was actually collapsed: `setPrefs` persists, so an
   * unconditional write would touch localStorage and repaint the tree for nothing. The archived
   * bucket is deliberately left alone — it has nothing to do with a freshly created group.
   */
  const revealTopic = (workspaceId, topicId) => {
    const { prefs } = store.getState();
    const collapsedWorkspaces = (prefs.collapsedWorkspaces ?? []).filter((key) => key !== workspaceId);
    const collapsedTopics = (prefs.collapsedTopics ?? []).filter((key) => key !== `${workspaceId}:${topicId}`);
    if (collapsedWorkspaces.length !== (prefs.collapsedWorkspaces ?? []).length || collapsedTopics.length !== (prefs.collapsedTopics ?? []).length) {
      store.setPrefs({ collapsedWorkspaces, collapsedTopics });
    }
    setRevealedTopic({ workspaceId, topicId });
  };

  const activeTopic = React.useMemo(() => {
    if (!prefs.topicFilter) return null;
    // Ask the paired workspace first: `tp_default` exists in every workspace, so scanning the
    // whole list returned whichever one happened to come first (and its emoji).
    const scope = prefs.topicFilterWorkspace
      ? [prefs.topicFilterWorkspace, ...options.map((option) => option.workspaceId)]
      : options.map((option) => option.workspaceId);
    for (const workspaceId of scope) {
      const found = (store.topicsOf(workspaceId) ?? []).find((topic) => topic.id === prefs.topicFilter);
      if (found) return { ...found, name: topicLabel(found) };
    }
    return null;
    // `topicLabel` reads the module-level language; the memo has to recompute on a switch.
  }, [prefs.topicFilter, prefs.topicFilterWorkspace, options, state.workspaces, store, language]);

  const flash = (message, tone = 'info') => {
    // A second toast must not be cut short by the first one's timer.
    clearTimeout(timersRef.current.toast);
    setToast({ message, tone });
    timersRef.current.toast = setTimeout(() => setToast(null), 3200);
  };

  /**
   * Arms the locate landing aid: the tint, the scroll, and the timer that retires both.
   *
   * The mark is dropped for one frame first. That restarts the fade on a repeat request (a class
   * that never leaves the DOM keeps its finished animation), and the fresh object is also what
   * makes the scroll effect re-run for a row it already scrolled to.
   */
  const landOnSession = (sessionId, title) => {
    clearTimeout(locateRef.current.timer);
    if (locateRef.current.frame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(locateRef.current.frame);
    }
    locateRef.current.frame = null;
    const arm = () => {
      locateRef.current.frame = null;
      setLocated({ id: sessionId, title: title ?? '' });
      locateRef.current.timer = setTimeout(() => setLocated(null), LOCATE_HIGHLIGHT_MS);
    };
    setLocated(null);
    if (typeof requestAnimationFrame === 'function') locateRef.current.frame = requestAnimationFrame(arm);
    else arm();
  };

  const setPrefs = (changes) => {
    // Leaving selection mode always drops the selection — a stale highlight must not survive.
    if (changes?.selectMode === false) store.clearSelection();
    return store.setPrefs(changes);
  };

  /**
   * The native list's activity promotion, applied to the order this panel persists.
   *
   * The tree renders a workspace's rows in `sessionIds` order, permuted by `sessionOrder`, and
   * that account order only moves when a Session is *attached*. A Session that becomes active
   * afterwards therefore kept its old slot: the blank the host reuses for 新会话 (it reuses, it
   * does not re-attach), a Session whose first turn starts, one whose `attachSession` never
   * landed. Each looked right only while `blank` floated it; the first turn cleared that flag and
   * the row dropped to its account slot instead of the top of its group, which is exactly where
   * the stock list keeps it (`nextSessionOrderAccount` promotes every Session whose `updatedAt`
   * advanced).
   *
   * Writing the promoted order into `sessionOrder` — instead of recomputing it per render — is what
   * makes it stick; `promoteSessionOrder` explains the rest. The first ready snapshot only primes
   * the stamps, so a reload never reshuffles every workspace.
   */
  const promotedRef = React.useRef(null);
  /**
   * Commit gate for the promotion.
   *
   * Every commit is a new `prefs` object: the tree is rebuilt and the whole list reconciled.
   * That is fine once per burst, but two sessions replying in parallel advance `updatedAt` on
   * alternating messages, so the "most recent leads" order flips on every message — one extra
   * full render (and one whole-prefs `localStorage` write) per message, forever.
   *
   * The gate keeps the leading edge (a single event, e.g. a blank's first turn, is committed
   * immediately) and coalesces everything inside the window into one trailing commit carrying
   * the latest order. A drag holds the gate closed — the rows are being aimed at, and the drag
   * baseline must stay the order on screen — then releases it so the pending order lands.
   */
  const PROMOTION_COMMIT_MS = 250;
  const promotionGate = React.useRef({ last: 0, timer: null, pending: null, paused: false });

  const flushPromotion = React.useCallback(() => {
    const gate = promotionGate.current;
    if (gate.timer !== null) {
      clearTimeout(gate.timer);
      gate.timer = null;
    }
    const order = gate.pending;
    gate.pending = null;
    if (!order) return;
    gate.last = Date.now();
    store.setPrefs({ sessionOrder: order });
  }, [store]);

  const queuePromotion = React.useCallback((order) => {
    const gate = promotionGate.current;
    gate.pending = order;
    if (gate.paused) return;
    const wait = Math.max(0, gate.last + PROMOTION_COMMIT_MS - Date.now());
    if (wait === 0) {
      flushPromotion();
      return;
    }
    if (gate.timer !== null) return;
    gate.timer = setTimeout(() => {
      gate.timer = null;
      if (!promotionGate.current.paused) flushPromotion();
    }, wait);
  }, [flushPromotion]);

  /** Drop a queued promotion without applying it; the next activity re-queues one. */
  const discardPendingPromotion = React.useCallback(() => {
    const gate = promotionGate.current;
    if (gate.timer !== null) {
      clearTimeout(gate.timer);
      gate.timer = null;
    }
    gate.pending = null;
  }, []);

  /** A drag owns the displayed order: hold the gate, then land whatever was queued. */
  const holdPromotion = React.useCallback(() => { promotionGate.current.paused = true; }, []);
  const releasePromotion = React.useCallback(() => {
    promotionGate.current.paused = false;
    flushPromotion();
  }, [flushPromotion]);

  /**
   * One exit for every drop path. The source row's `dragend` is the usual cleanup, but it is
   * not delivered when that row was unmounted mid-drag (another window archived it, a filter
   * removed it). A row-level drop stops propagation before the document backstop, so commit the
   * cleanup here instead of leaving the tree folded and the promotion gate paused forever.
   */
  const finishDrag = React.useCallback(() => {
    endDrag();
    setDropHint(null);
    setDragging(null);
    releasePromotion();
  }, [releasePromotion]);

  React.useEffect(() => () => {
    const gate = promotionGate.current;
    if (gate.timer !== null) clearTimeout(gate.timer);
    gate.timer = null;
  }, []);

  /**
   * A drag normally ends through the source row's `dragend`. If that row disappears while the
   * pointer is still down — another window deleted or archived the session, a filter excluded
   * it, a workspace or topic was closed — the browser never dispatches `dragend` on a removed
   * element (the event stays on the detached node, so the document-level backstop below does
   * not see it either). Without this, `dragging` stays set: the tree keeps the focus fold (and
   * ignores header clicks), and the promotion gate stays paused so the session order stops
   * updating.
   *
   * All three levels are checked, not just the session one: a workspace/topic drag folds its
   * whole level too, so the same latch leaves the entire list collapsed.
   */
  React.useEffect(() => {
    if (!dragging) return undefined;
    const workspaces = tree.groups ?? [];
    const present = dragging.level === 'session'
      // The source row disappears in two ways: another window deletes the session (`byId` loses
      // it), or an archive/filter drops it from the rendered tree while `byId` keeps it.
      ? Boolean(list.byId?.[dragging.id])
        && workspaces.some((group) => group.sections.some((section) => section.rows.some((row) => row.id === dragging.id)))
      : dragging.level === 'workspace'
        // A folded group still renders its header, so "present" is the group itself.
        ? workspaces.some((group) => group.workspaceId === dragging.id)
        // A dragged topic keeps its own header (that is the reorder area); only a deleted
        // topic — or a workspace that took its tree down with it — removes the section.
        : workspaces.some((group) => group.workspaceId === dragging.workspaceId
          && group.sections.some((section) => section.kind === 'topic' && section.id === dragging.id));
    if (present) return undefined;
    endDrag();
    setDropHint(null);
    setDragging(null);
    releasePromotion();
    return undefined;
  }, [dragging, list, tree, releasePromotion]);

  /**
   * Bubble-phase backstop for a drag whose source never reports `dragend` (dropped outside the
   * window, source removed by a publish that did not reach the effect above). It runs after the
   * panel's own drop handlers — a capture listener here would clear `currentDrag()` before they
   * could read the payload.
   */
  React.useEffect(() => {
    if (!dragging) return undefined;
    const stop = () => finishDrag();
    document.addEventListener('dragend', stop);
    document.addEventListener('drop', stop);
    return () => {
      document.removeEventListener('dragend', stop);
      document.removeEventListener('drop', stop);
    };
  }, [dragging, finishDrag]);

  /** The composer seat owns the chip; a popover must not outlive the seat it is anchored to. */
  React.useEffect(() => {
    if (!composer.container && composerMenu) setComposerMenu(null);
  }, [composer.container, composerMenu]);

  React.useEffect(() => {
    const byId = list.byId ?? {};
    if (promotedRef.current === null) {
      if (list.phase !== 'ready' && sessionIndex.ids.length === 0) return;
      promotedRef.current = promoteSessionOrder({ workspaces: items, byId, sessionIndex }).updatedAt;
      return;
    }
    const promoted = promoteSessionOrder({
      workspaces: items,
      byId,
      sessionIndex,
      previousUpdatedAt: promotedRef.current,
      sessionOrder: prefs.sessionOrder,
    });
    promotedRef.current = promoted.updatedAt;
    // `store` is the stable leaf, so this effect does not re-run on every render the way a
    // dependency on the render-local `setPrefs` closure would.
    if (promoted.changed) queuePromotion(promoted.sessionOrder);
    // `changed === false` means the computed order IS the persisted one. A queued order must then
    // be dropped: it can only be older than what is already written (two sessions replying in
    // parallel alternate the leader, so an order queued two publishes ago is stale by the time the
    // gate's timer fires). React 19's scheduling made that overwrite reachable: the trailing
    // commit landed with the previous leader and the fresher order — already equal to the stored
    // one — never replaced it. Dropping the queue is free: nothing is left to write.
    else discardPendingPromotion();
  }, [list, items, sessionIndex, prefs.sessionOrder, store, queuePromotion, discardPendingPromotion]);

  /** Stable handlers need stable leaves too: these read the store, never the render closure. */
  const toggleWorkspaceCollapse = (key) => store.toggleInList('collapsedWorkspaces', key);
  const toggleTopicCollapse = (key) => store.toggleInList('collapsedTopics', key);
  const toggleReveal = (key) => {
    const current = store.getState();
    const wasRevealed = (current.prefs.revealedBuckets ?? []).includes(key);
    store.toggleInList('revealedBuckets', key);
    // Folding a revealed bucket back to REVEAL_LIMIT must also fold the selection: the header
    // checkbox can only deselect rows it renders, so retaining the overflow ids would leave
    // invisible rows in a batch archive/delete with no visible way to clear them.
    if (wasRevealed) {
      for (const group of tree.groups) {
        const section = group.sections.find((candidate) => sectionKey(group, candidate) === key);
        if (!section) continue;
        const next = pruneSelectionForSection(section, current.selection, { revealed: false });
        if (next.length !== current.selection.length) store.setSelection(next);
        break;
      }
    }
  };
  const closeHint = () => setHint(null);
  /**
   * Adds/removes a whole bucket. Reading the selection from the store instead of the render
   * closure means a stale `selectedIds` can never resurrect an id the user just removed.
   */
  const selectMany = (ids, on) => {
    const current = new Set(store.getState().selection);
    for (const id of ids) {
      if (on) current.add(id);
      else current.delete(id);
    }
    store.setSelection([...current]);
  };

  /**
   * The ids a bucket-level "select all" may take.
   *
   * One derivation (`model.selectableIds`) feeds the section header, the topic menu and the
   * workspace menu. They used to each read `section.rows`, so a bucket over the reveal limit
   * gave 60 / 69 / 70 for the same group and a batch permanent delete could target rows the
   * user had never seen. Anything held back is reported instead of silently selected.
   */
  const selectBucket = (group, section) => {
    const scope = sectionScope(section, revealedBuckets.has(sectionKey(group, section)));
    setPrefs({ selectMode: true });
    store.setSelection(scope.visible);
    if (scope.hidden.length > 0) {
      flash(t('topic.selectHidden', { shown: scope.visible.length, hidden: scope.hidden.length }), 'bad');
    }
  };

  const positionOf = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return rect.height > 0 && event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
  };

  /**
   * `reorder` is a prop of both memoized components, so it may only change when a drag does.
   * `options` is rebuilt on every list publish, and depending on it here made the whole tree
   * re-render for a workspace-drop that could not have moved anything — read it through a ref
   * that the render keeps current instead.
   */
  const optionsRef = React.useRef(options);
  optionsRef.current = options;
  /**
   * `reorder` is memoized so the tree's memoized rows keep their props, but a drop must read the
   * *current* manual orders. A ref (not a dependency) keeps the callbacks stable and the values
   * fresh; capturing `prefs` in the memo made the second drag compute from the first drag's
   * snapshot.
   */
  const prefsRef = React.useRef(prefs);
  prefsRef.current = prefs;
  const reorder = React.useMemo(() => ({
    hint: dropHint,
    dragging,
    onStart: (level, payload, event) => {
      beginReorder({ level, ...payload });
      // The rows are being aimed at: a promotion landing mid-drag would shuffle them under
      // the pointer. Held here, released (and flushed) by `onEnd`.
      holdPromotion();
      setDragging({ level, id: payload.id, workspaceId: payload.workspaceId });
      writeReorderPayload(event.dataTransfer, { level, ...payload });
      event.dataTransfer.effectAllowed = 'move';
    },
    /**
     * A session drag is a file drag (it may end on another topic), so `beginDrag` already owns
     * the payload; this only publishes the fold focus. The source topic keeps its rows — that
     * is the reorder area — while the tree folds the other topics of the workspace so a far
     * header can be reached without dragging through every row in between.
     */
    onSessionStart: (payload) => {
      holdPromotion();
      setDragging({ level: 'session', id: payload.id, workspaceId: payload.workspaceId, topicId: payload.topicId });
    },
    onHover: (event, level, target, forcedPosition) => {
      const drag = currentDrag();
      // Session drags are file drags; only a sibling row of the same topic is a reorder.
      const verdict = drag?.kind === 'file'
        ? sessionReorderVerdict(drag, target)
        : reorderVerdict(drag, { level, ...target });
      if (!verdict.ok) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const position = forcedPosition ?? positionOf(event);
      // Topic ids are only unique inside a workspace (`tp_default` exists in every one), so
      // the hint has to carry the owner: rendering it back by id alone drew the insertion
      // line beside every workspace's default group.
      setDropHint((current) =>
        current && current.level === level && current.id === target.id
          && current.workspaceId === (target.workspaceId ?? null) && current.position === position
          ? current
          : { level, id: target.id, workspaceId: target.workspaceId ?? null, position },
      );
    },
    onLeave: (level, id, workspaceId) => {
      setDropHint((current) => (current?.level === level && current.id === id
        && (workspaceId === undefined || current.workspaceId === workspaceId)
        ? null
        : current));
    },
    onDrop: (event, level, target, forcedPosition) => {
      const drag = currentDrag();
      const verdict = reorderVerdict(drag, { level, ...target });
      finishDrag();
      if (!verdict.ok) return;
      event.preventDefault();
      event.stopPropagation();
      const position = forcedPosition ?? positionOf(event);
      if (level === 'workspace') {
        // Translate the drop against what is on screen. `workspaceOrder` is a permutation of the
        // displayed list (`orderByManual`), so anchoring on the host's raw order made the second
        // drag of a workspace land somewhere other than the insertion line promised.
        const base = orderByManual(
          optionsRef.current.map((option) => option.workspaceId),
          prefsRef.current.workspaceOrder ?? [],
        );
        setPrefs({ workspaceOrder: moveWithin(base, drag.id, target.id, position) });
        return;
      }
      const ids = (store.topicsOf(drag.workspaceId) ?? []).map((topic) => topic.id);
      store
        .reorderTopics({ workspaceId: drag.workspaceId, topicIds: moveWithin(ids, drag.id, target.id, position) })
        .catch((error) => flash(error?.message ?? String(error), 'bad'));
    },
    onEnd: finishDrag,
  }), [dropHint, dragging, store, holdPromotion, finishDrag]);

  /**
   * Collapsed sidebar (the rail). The host keeps its own 新建会话 / 添加工作区 / 搜索会话
   * buttons there and they still run the stock flows, so the rail is bridged to the panel:
   * a new session first reopens the sidebar and then runs the very same host command the
   * expanded button runs (no workspace hint, so both land on the same page); adding a
   * workspace keeps the host's own picker in the rail, then reopens the sidebar as soon as
   * the new workspace lands (expanding earlier would cover the picker); search reopens the
   * sidebar on the panel's own search field.
   */
  /** Search is the only rail action that needs a follow-up inside the panel once it re-mounts. */
  const [railSearchPending, setRailSearchPending] = React.useState(false);
  const railAddRef = React.useRef(null);
  React.useEffect(() => {
    if (geom.visible || geom.reason !== 'rail') return undefined;
    const onCapture = (event) => {
      const button = event.target?.closest?.('button,[role="button"]');
      if (!button) return;
      // Only the collapsed sidebar's own rail. Judging by label alone hijacked any "Search"
      // button elsewhere in the app (settings, other plugin panels) into expanding the sidebar
      // and opening this panel's search.
      if (!geom.frameEl?.contains(button)) return;
      const label = (button.getAttribute('aria-label') || button.getAttribute('title') || '').trim();
      const className = String(button.className ?? '');
      const isNewSession = /newSession/i.test(className) || /^(新建会话|new session|new chat)$/i.test(label);
      const isSearch = /searchButton/i.test(className) || /^(搜索会话|搜索|search sessions|search)$/i.test(label);
      const isAddWorkspace = /^(添加工作区|add workspace|open folder)(…|\.\.\.)?$/i.test(label);
      if (isAddWorkspace) {
        // Do not cancel the event: the host's picker must stay in the rail, where the panel
        // does not cover it. Expansion waits until the workspace actually lands.
        railAddRef.current = {
          known: new Set(options.map((option) => option.workspaceId)),
          until: Date.now() + 600_000,
        };
        return;
      }
      if (!isNewSession && !isSearch) return;
      // An explicit rail action supersedes any add-workspace flow the user abandoned.
      railAddRef.current = null;
      event.preventDefault();
      event.stopPropagation();
      if (isSearch) {
        try {
          actions.toggleSidebar();
        } catch (error) {
          flash(error?.message ?? String(error), 'bad');
        }
        setRailSearchPending(true);
        return;
      }
      try {
        // Expand first, then start exactly like the host's expanded 新会话 button (which calls
        // `startSession()` without a workspace). The blank is still auto-filed by the panel.
        actions.toggleSidebar();
        Promise.resolve(actions.startSession()).catch((error) => flash(error?.message ?? String(error), 'bad'));
      } catch (error) {
        flash(error?.message ?? String(error), 'bad');
      }
    };
    document.addEventListener('click', onCapture, true);
    return () => document.removeEventListener('click', onCapture, true);
  }, [geom.visible, geom.reason, geom.frameEl, options]);

  // The rail's add-workspace flow finishes by creating the workspace; expand when that
  // workspace actually lands. A new session alone is not proof: the user may have cancelled
  // the picker and started a session another way.
  React.useEffect(() => {
    const pending = railAddRef.current;
    if (!pending) return;
    if (Date.now() > pending.until) {
      railAddRef.current = null;
      return;
    }
    if (geom.visible) {
      railAddRef.current = null;
      return;
    }
    const added = options.some((option) => !pending.known.has(option.workspaceId));
    if (!added) return;
    railAddRef.current = null;
    try {
      actions.toggleSidebar();
    } catch (error) {
      flash(error?.message ?? String(error), 'bad');
    }
  }, [options, geom.visible]);

  React.useEffect(() => {
    if (!geom.visible || !railSearchPending) return undefined;
    // The panel has just re-mounted; give it a frame before focusing its own search field.
    const timer = setTimeout(() => {
      setRailSearchPending(false);
      setPrefs({ searchOpen: true });
    }, 90);
    return () => clearTimeout(timer);
  }, [geom.visible, railSearchPending]);

  // The landing highlight's clock lives in one place: the CSS animation reads this variable,
  // so the class-removal timer and the fade can never drift apart.
  const style = geom.rect
    ? { left: geom.rect.left, top: geom.rect.top, width: geom.rect.width, height: geom.rect.height, '--dts-reveal-ms': `${REVEAL_HIGHLIGHT_MS}ms`, '--dts-locate-ms': `${LOCATE_HIGHLIGHT_MS}ms` }
    : undefined;
  const pickWorkspace = (workspaceId) => setPrefs({ workspaceFilter: workspaceId, topicFilter: null, topicFilterWorkspace: null });
  /**
   * A topic id is only unique inside its workspace (`tp_default` is shared by every one), so
   * "only this topic" records the owner next to the filter. The workspace lock is written too,
   * because the tree's other consumers still read it.
   */
  const pickTopic = (topicId, workspaceId) => {
    if (!topicId) {
      // Applying a topic filter also locks its workspace; release both together.
      setPrefs({ topicFilter: null, topicFilterWorkspace: null, workspaceFilter: null });
      return;
    }
    const owner = workspaceId ?? prefs.workspaceFilter ?? null;
    setPrefs({ topicFilter: topicId, topicFilterWorkspace: owner, workspaceFilter: owner });
  };

  const openSession = (row) => {
    try {
      actions.openSession(row.id);
    } catch (error) {
      flash(error?.message ?? String(error), 'bad');
    }
  };

  /**
   * Every session id the workspace owns, independent of the current search/topic/archived
   * filters. Manual order is persisted against this set so reordering while filtered cannot
   * demote the rows the user cannot see.
   *
   * The derivation is `model.workspaceSessionIds` / `model.ungroupedSessionIds` — the same
   * functions the tree renders from. A second, slightly different copy here (insertion order,
   * subagents included, a strict path compare) is what made a drop land somewhere other than
   * the row it was dropped on.
   */
  const allSessionIdsInWorkspace = (workspaceId) => {
    const byId = list.byId ?? {};
    const selectable = (id) => !byId[id]?.blank;
    if (workspaceId === UNGROUPED_WORKSPACE_ID) {
      return ungroupedSessionIds({ sessionIndex, archived: new Set(archivedIds) }).filter(selectable);
    }
    const option = options.find((entry) => entry.workspaceId === workspaceId);
    if (!option) return [];
    return sessionIndex.idsFor(option).filter(selectable);
  };

  /**
   * Rows the create dialog may attach: every visible session the workspace owns, independent of
   * the panel's search, topic and archived filters. It used to read the *tree*, which is a view
   * of those filters — so with "only workspace A" applied, choosing workspace B in the dialog
   * reported B as having no history at all.
   */
  const attachableRowsInWorkspace = (workspaceId) => {
    const option = options.find((entry) => entry.workspaceId === workspaceId);
    if (!option) return [];
    const byId = list.byId ?? {};
    const topics = (store.topicsOf(workspaceId) ?? []).map((topic) => ({ id: topic.id, name: topicLabel(topic) }));
    const names = new Map(topics.map((topic) => [topic.id, topic.name]));
    const assignments = store.assignmentsOf(workspaceId) ?? {};
    const known = new Set(topics.map((topic) => topic.id));
    const buckets = new Map(topics.map((topic) => [topic.id, []]));
    for (const id of allSessionIdsInWorkspace(workspaceId)) {
      const session = byId[id];
      if (!session || isHiddenChild(session)) continue;
      // The same group the tree renders: a stale assignment and an unfiled fork resolve exactly
      // like they do in `buildTree`, so this picker cannot disagree with the rows behind it.
      const topicId = topicOfSession({ id, byId, assignments, topicIds: known });
      buckets.get(topicId)?.push({
        id,
        title: session.displayTitle || session.title || id,
        // The picker labels each row with the group it currently sits in — the one fact that
        // differs inside the list and that attaching will change.
        topicName: names.get(topicId) ?? topicLabel({ system: true }),
        workspaceTitle: option.title,
      });
    }
    // Bucket order, the way the tree reads: a flat list with groups interleaved is noise.
    return topics.flatMap((topic) => buckets.get(topic.id) ?? []);
  };

  const finishBatch = (next) => {
    const merged = mergeOutcomes(outcome, next);
    if (merged.failed.length === 0 && merged.needsStop.length === 0) {
      setOutcome(null);
      store.clearSelection();
      setPrefs({ selectMode: false });
      flash(next.summary ?? t('result.ok', { n: next.ok.length }));
      return;
    }
    setOutcome(merged);
  };

  const runBatch = async (action, ids, options2) => {
    if (batchRunningRef.current) return;
    const targets = [...new Set(ids)];
    if (targets.length === 0) return;
    if (targets.length > BATCH_LIMIT) {
      flash(t('batch.limit'), 'bad');
      return;
    }
    // Row actions are not covered by the toolbar's `busy` prop. Without this ref, a double
    // click starts two runs; the second one captures the old `outcome` and can clear the
    // first run's failure report when it finishes.
    batchRunningRef.current = true;
    try {
      const next = await runSessionAction({
        action,
        ids: targets,
        actions,
        options: options2,
        onProgress: (p) => setProgress(t('batch.progress', { done: p.done, total: p.total })),
      });
      finishBatch(next);
    } catch (error) {
      flash(error?.message ?? String(error), 'bad');
    } finally {
      setProgress(null);
      batchRunningRef.current = false;
    }
  };

  /** A session dropped on another session reorders it, or files it when the topics differ. */
  const dropOnRow = (event, row) => {
    const drag = currentDrag();
    const dropped = readDragPayload(event.dataTransfer);
    const position = positionOf(event);
    // A drop that ranks rows is the user's explicit order, and it is computed against the list
    // they aimed at. A promotion queued during the drag must therefore be dropped *before*
    // `finishDrag` releases the gate: releasing flushes it into `prefs.sessionOrder`, and the
    // write below — built from this render's `prefs` — would then put the pre-flush value back
    // for every other workspace.
    const ranksRows = Boolean(drag
      && drag.kind !== 'reorder'
      && dropped.length === 1
      && drag.workspaceId === row.workspaceId
      && drag.fromTopicId === row.topicId);
    if (ranksRows) discardPendingPromotion();
    finishDrag();
    if (!drag || drag.kind === 'reorder' || dropped.length === 0) {
      return;
    }
    if (drag.workspaceId !== row.workspaceId) {
      flash(t('session.crossWorkspace'), 'bad');
      return;
    }
    // The trailing 未分组 group has no sidecar document, so a drop there can never assign a
    // topic; only the same-topic reorder path below applies.
    if (row.workspaceId === UNGROUPED_WORKSPACE_ID && (drag.fromTopicId !== row.topicId || dropped.length > 1)) {
      return;
    }
    if (drag.fromTopicId !== row.topicId || dropped.length > 1) {
      const topic = (store.topicsOf(row.workspaceId) ?? []).find((entry) => entry.id === row.topicId);
      store
        .assign({ workspaceId: row.workspaceId, sessionIds: dropped, topicId: row.topicId })
        .then(() => flash(t('session.movedTo', { name: topicLabel(topic) })))
        .catch((error) => flash(error?.message ?? String(error), 'bad'));
      return;
    }
    // The reorder baseline must be the workspace's *whole* session set (not just the rows the
    // current search/filter shows) **and** in the order those rows are displayed: the manual
    // list is a permutation of the displayed order, so moving within the host order put the row
    // somewhere else as soon as a manual order already existed. The queued promotion was
    // discarded before `finishDrag` released the gate, so `prefs` here is still what was on
    // screen.
    const ids = orderByManual(
      allSessionIdsInWorkspace(row.workspaceId),
      prefs.sessionOrder?.[row.workspaceId] ?? [],
    );
    setPrefs({ sessionOrder: { ...(prefs.sessionOrder ?? {}), [row.workspaceId]: moveWithin(ids, dropped[0], row.id, position) } });
  };

  /** A drop files the dragged session(s) into the target topic (the default group included). */
  const dropSessions = ({ ids, workspaceId, topicId }) => {
    finishDrag();
    if (!ids?.length || !workspaceId || workspaceId === UNGROUPED_WORKSPACE_ID) return;
    const topic = (store.topicsOf(workspaceId) ?? []).find((entry) => entry.id === topicId);
    store
      .assign({ workspaceId, sessionIds: ids, topicId })
      .then(() => flash(t('session.movedTo', { name: topicLabel(topic) })))
      .catch((error) => flash(error?.message ?? String(error), 'bad'));
  };

  const renameTopic = ({ workspaceId, topicId, name }) => {
    store
      .updateTopic({ workspaceId, topicId, name })
      .catch((error) => flash(error?.code === 'topic-name-taken' ? t('topic.nameTaken') : error?.message ?? String(error), 'bad'));
  };

  /** Rejected drops surface as a toast instead of a popover (they carry no anchor). */
  const handleMenu = (incoming) => {
    if (incoming?.type === 'drop-rejected') {
      flash(incoming.reason === 'cross-workspace' ? t('session.crossWorkspace') : t('session.dragHint'), 'bad');
      return;
    }
    // Capture the clicked box before any menu focus or hover change can hide the trigger. The
    // element itself is still kept for the outside-pointer test and for the toggle-close path.
    const next = incoming?.anchor && !incoming.anchorRect
      ? { ...incoming, anchorRect: anchorSnapshot(incoming.anchor) }
      : incoming;
    if (next) {
      // Set the gate before the state update so a hover timer that fires in the same tick cannot
      // put the card back over the menu.
      menuOpenRef.current = true;
      setHint(null);
    }
    setMenu((current) => {
      if (!current || !next) return next;
      // Every menu keeps its trigger element (not only a snapshot rect), so clicking the same
      // trigger can toggle the menu closed. The Popover excludes that element from the
      // outside-pointer test, which is what lets this click arrive instead of being closed
      // and immediately reopened on pointerdown.
      const same = current.type === next.type
        && current.anchor === next.anchor
        && (next.type !== 'session' || current.row?.id === next.row?.id)
        && (next.type !== 'topic' || current.section?.id === next.section?.id)
        && (next.type !== 'workspace' || current.group?.workspaceId === next.group?.workspaceId);
      return same ? null : next;
    });
  };
  /**
   * The workspace a batch "move to topic" applies to: the one holding most of the selection,
   * falling back to the active filter. Rows from another workspace are excluded by the caller,
   * which is what keeps a cross-workspace write from being assembled here.
   */
  const workspaceOfIds = () => {
    const counts = new Map();
    for (const row of selectedRows) counts.set(row.workspaceId, (counts.get(row.workspaceId) ?? 0) + 1);
    return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? prefs.workspaceFilter ?? null;
  };

  /**
   * Groups with their session counts, in one pass over the workspace's rendered members.
   * This runs inside the header menus and two dialogs; the count uses the same `topicOfSession`
   * derivation as the tree, so an inherited fork is counted in the group it visually sits in.
   * `storedName` keeps the persisted name for duplicate checks: `name` is the localized label.
   */
  function topicsWithCounts(workspaceId) {
    const topics = store.topicsOf(workspaceId) ?? [];
    const known = new Set(topics.map((topic) => topic.id));
    const byId = list.byId ?? {};
    const assignments = store.assignmentsOf(workspaceId) ?? {};
    const counts = new Map();
    for (const id of allSessionIdsInWorkspace(workspaceId)) {
      const topicId = topicOfSession({ id, byId, assignments, topicIds: known });
      counts.set(topicId, (counts.get(topicId) ?? 0) + 1);
    }
    return topics.map((topic) => ({
      ...topic,
      name: topicLabel(topic),
      storedName: topic.name,
      count: counts.get(topic.id) ?? 0,
    }));
  }

  /**
   * How many sessions a group actually holds, read through the same derivation the rows use:
   * a search or an active filter hides rows, but deleting the group still releases every
   * session it visibly owns, and the confirmation must not understate that.
   */
  const topicSessionCount = (workspaceId, topicId) => {
    const topics = store.topicsOf(workspaceId) ?? [];
    const known = new Set(topics.map((topic) => topic.id));
    const byId = list.byId ?? {};
    const assignments = store.assignmentsOf(workspaceId) ?? {};
    let total = 0;
    for (const id of allSessionIdsInWorkspace(workspaceId)) {
      if (topicOfSession({ id, byId, assignments, topicIds: known }) === topicId) total += 1;
    }
    return total;
  };

  /**
   * 「在文件夹显示」/「在应用中打开」 ride the stock `open-in-app` host routes (see
   * open-in-app.js): the app list, its order, the real application icons and the launch itself
   * stay the host's own, so the entries read exactly like the stock menus. The browser cannot
   * open a local folder, so the launch travels back to the host.
   */
  const openApps = nameableApps(state.apps);
  const fileManager = openApps.find((id) => FILE_MANAGER_APPS.includes(id));
  // Stock label rule: macOS says “Show in Finder”, every other desktop “Show in folder”.
  const revealLabel = openApps.includes('finder') ? t('openIn.revealFinder') : t('action.revealInFolder');
  const openIn = (app, path) => {
    setMenu(null);
    api.openInApp({ app, path }).catch((error) => flash(error?.message ?? t('openIn.failed'), 'bad'));
  };
  /** The directory a session's "open in app" targets: its own cwd, else its workspace's path. */
  const sessionFolder = (row) => list.byId?.[row.id]?.cwd
    || options.find((option) => option.workspaceId === row.workspaceId)?.path
    || '';

  /**
   * Same order, wording, icons and shortcut hints as the stock session menu, with the two
   * topic commands appended after a separator. Archived rows follow the stock menu even more
   * closely: no pin (an archived session cannot be pinned), no "move to topic" — only the
   * host's own entries plus the plugin's permanent delete.
   */
  const sessionMenu = (row) => {
    const items = [];
    if (!row.archived) {
      items.push(
        <MenuItem
          key="pin"
          icon={<Icon name={row.pinned ? 'pinFilled' : 'pin'} />}
          onSelect={() => {
            setMenu(null);
            runBatch(row.pinned ? 'unpin' : 'pin', [row.id]);
          }}
        >
          {row.pinned ? t('session.unpin') : t('session.pin')}
        </MenuItem>,
      );
    }
    items.push(
      <MenuItem
        key="rename"
        icon={<Icon name="edit" />}
        hint={shortcutHint('rename')}
        onSelect={() => {
          setMenu(null);
          setDialog({ type: 'renameSession', row });
        }}
      >
        {t('action.rename')}
      </MenuItem>,
    );
    // The stock item hides itself when the peer may not call `session/fork`; mirror that so a
    // restricted session does not offer a command the host will refuse. A host without the
    // access service answers "allowed", which keeps local/older compositions unchanged.
    const forkAllowed = actions.canAccessSession?.(row.id, 'session/fork') !== false;
    if (forkAllowed) {
      items.push(
        <MenuItem
          key="fork"
          icon={<Icon name="fork" />}
          hint={shortcutHint('fork')}
          onSelect={async () => {
            setMenu(null);
            try {
              const childId = await actions.forkSession(row.id);
              if (!childId) return;
              // The observed fork command usually filed the child already (`fileForkedSession`
              // then sees it busy or assigned and returns). This call is the fallback for a host
              // whose `sessions.fork` could not be observed, and it files the group the source
              // row is showing in either way.
              fileForkedSession(childId, row.workspaceId, row.topicId);
              actions.openSession(childId);
            } catch (error) {
              // The stock action maps this one refusal to "open the session first"; the raw
              // host text ("Open the source Session to complete migration…") is not actionable.
              const migration = error?.rpcError?.code === 'session/migration-required'
                || error?.code === 'session/migration-required'
                || /migration-required/i.test(String(error?.message ?? ''));
              flash(migration ? t('session.forkNeedsOpen') : error?.message ?? String(error), 'bad');
            }
          }}
        >
          {t('session.fork')}
        </MenuItem>,
      );
    }
    items.push(
      <MenuItem
        key="archive"
        icon={<Icon name={row.archived ? 'unarchive' : 'archive'} />}
        hint={shortcutHint('archive')}
        onSelect={() => {
          setMenu(null);
          runBatch(row.archived ? 'unarchive' : 'archive', [row.id]);
        }}
      >
        {row.archived ? t('session.unarchive') : t('session.archive')}
      </MenuItem>,
      <MenuItem
        key="copy"
        icon={<Icon name="copy" />}
        onSelect={async () => {
          setMenu(null);
          try {
            await navigator.clipboard.writeText(row.id);
            flash(t('session.copied'));
          } catch {
            flash(t('session.copyFailed'), 'bad');
          }
        }}
      >
        {t('session.copyId')}
      </MenuItem>,
    );
    const folder = sessionFolder(row);
    if (folder && openApps.length > 0) {
      items.push(
        <SubMenuItem
          key="open"
          label={t('action.openInApp')}
          icon={<Icon name="move" />}
          items={openApps.map((app) => (
            <MenuItem
              key={app}
              icon={<AppIcon src={OPEN_IN_APP_ROUTES.icon(app)} />}
              onSelect={() => openIn(app, folder)}
            >
              {appLabel(app)}
            </MenuItem>
          ))}
        >
          {t('action.openInApp')}
        </SubMenuItem>,
      );
    }
    if (!row.archived && row.workspaceId !== UNGROUPED_WORKSPACE_ID) {
      items.push(
        <div key="sep" className="dts-menu__sep" role="separator" />,
        <MenuItem
          key="move"
          icon={<Icon name="topic" />}
          onSelect={() => {
            setMenu(null);
            setDialog({ type: 'move', ids: [row.id], workspaceId: row.workspaceId });
          }}
        >
          {t('session.moveToTopic')}
        </MenuItem>,
      );
    }
    if (state.deleteAvailable) {
      items.push(
        <MenuItem
          key="delete"
          danger
          icon={<Icon name="trash" />}
          onSelect={() => {
            setMenu(null);
            setDialog({ type: 'delete', ids: [row.id] });
          }}
        >
          {t('session.delete')}
        </MenuItem>,
      );
    }
    return items;
  };

  const topicMenu = ({ section, group }) => {
    const items = [
      <MenuItem key="filter" icon={<Icon name="filter" />} onSelect={() => { setMenu(null); pickTopic(prefs.topicFilter === section.id ? null : section.id, group.workspaceId); }}>
        {t('topic.filter')}
      </MenuItem>,
      <MenuItem key="select" icon={<Icon name="check" />} onSelect={() => { setMenu(null); selectBucket(group, section); }}>
        {t('topic.batchSelect')}
      </MenuItem>,
    ];
    // The default group is system-owned: it can be filtered, filled, selected and revealed,
    // but not renamed or deleted.
    if (!section.system) {
      items.push(
        <MenuItem
          key="edit"
          icon={<Icon name="edit" />}
          onSelect={() => {
            const topic = (store.topicsOf(group.workspaceId) ?? []).find((entry) => entry.id === section.id);
            setMenu(null);
            if (topic) setDialog({ type: 'edit', topic, workspaceId: group.workspaceId });
          }}
        >
          {t('topic.rename')}
        </MenuItem>,
      );
    }
    // A topic is a folder inside its workspace, so "show in folder" opens the workspace —
    // the same command the workspace menu carries.
    if (group.path) {
      items.push(
        <MenuItem key="reveal" icon={<Icon name="folder" />} disabled={!fileManager} onSelect={() => openIn(fileManager, group.path)}>
          {revealLabel}
        </MenuItem>,
      );
    }
    if (!section.system) {
      items.push(
        <MenuItem
          key="delete"
          danger
          icon={<Icon name="trash" />}
          onSelect={() => {
            const topic = (store.topicsOf(group.workspaceId) ?? []).find((entry) => entry.id === section.id);
            setMenu(null);
            if (topic) setDialog({ type: 'deleteTopic', topic, workspaceId: group.workspaceId, count: topicSessionCount(group.workspaceId, section.id) });
          }}
        >
          {t('topic.delete')}
        </MenuItem>,
      );
    }
    return items;
  };

  const workspaceMenu = (group) => {
    const nativeEditor = actions.hasWorkspaceEditor;
    const items = [
      <MenuItem key="only" icon={<Icon name="folder" />} onSelect={() => { setMenu(null); pickWorkspace(group.workspaceId); }}>
        {t('chip.workspace', { name: group.title })}
      </MenuItem>,
      <MenuItem
        key="select"
        icon={<Icon name="check" />}
        onSelect={() => {
          setMenu(null);
          // Every bucket contributes only what it currently renders; `selectBucket` reports the
          // buckets that still hide rows instead of widening the selection behind the user's back.
          const scope = workspaceScope(group, revealedBuckets);
          setPrefs({ selectMode: true });
          store.setSelection(scope.visible);
          if (scope.hidden > 0) flash(t('topic.selectHidden', { shown: scope.visible.length, hidden: scope.hidden }), 'bad');
        }}
      >
        {t('topic.batchSelect')}
      </MenuItem>,
      <MenuItem key="add" icon={<Icon name="plus" />} onSelect={() => { setMenu(null); setDialog({ type: 'create', workspaceId: group.workspaceId, reveal: true }); }}>
        {t('action.addTopic')}
      </MenuItem>,
      <div key="sep" className="dts-menu__sep" role="separator" />,
      actions.canEditWorkspace(group.workspaceId) && <MenuItem
        key="edit"
        icon={<Icon name="edit" />}
        onSelect={async () => {
          setMenu(null);
          if (!nativeEditor) return setDialog({ type: 'renameWorkspace', group });
          try {
            await actions.editWorkspace(group.workspaceId);
          } catch (error) {
            flash(error?.message ?? String(error), 'bad');
          }
        }}
      >
        {t(nativeEditor ? 'workspace.edit' : 'action.rename')}
      </MenuItem>,
    ];
    // Stock order: rename, show in folder, then the destructive command behind a separator.
    if (group.path) {
      items.push(
        <MenuItem key="reveal" icon={<Icon name="folder" />} disabled={!fileManager} onSelect={() => openIn(fileManager, group.path)}>
          {revealLabel}
        </MenuItem>,
      );
    }
    items.push(
      <div key="delete-sep" className="dts-menu__sep" role="separator" />,
      <MenuItem
        key="delete"
        danger
        icon={<Icon name="trash" />}
        onSelect={() => { setMenu(null); setDialog({ type: 'deleteWorkspace', group }); }}
      >
        {t('workspace.deleteTitle')}
      </MenuItem>,
    );
    return items;
  };

  /**
   * "定位当前会话": expands whatever hides the open session, then scrolls its row into view.
   *
   * The row is located from the *unfiltered* projection (`model.locateSessionPlan`), so this also
   * covers the other ways a row disappears: a query that does not match it, an active
   * workspace/topic filter, an archived row while 已归档 is off, a search that hit the result cap,
   * and a bucket past the reveal limit. Those rewrites are announced in a toast because they
   * change a view choice the user made; expanding a fold is not announced, because that is exactly
   * what the command promises.
   */
  const locateCurrentSession = () => {
    setMenu(null);
    const plan = locateSessionPlan({
      tree,
      items,
      environments,
      list,
      sessionIndex,
      statuses: sessionStatuses,
      archivedIds,
      pinnedIds,
      topicsOf: store.topicsOf,
      assignmentsOf: store.assignmentsOf,
      prefs,
      now: minuteNow,
      currentId: currentSessionId,
    });
    if (!plan.found) {
      // Nothing to point at: no conversation is open, or the open one is a subagent child (the
      // tree shows parents only). Say so instead of closing the menu with no visible effect.
      const empty = plan.reason === 'no-current';
      flash(empty ? t('locate.noSession') : t('locate.missing'), empty ? 'info' : 'bad');
      return;
    }
    const changes = {};
    // Only the lists that actually hold the fold are rewritten: `setPrefs` persists and repaints,
    // so an unchanged list would cost a write and a full tree rebuild for nothing. The archived
    // bucket is collapsed through the workspace list too, which is why both are filtered here.
    const collapsedWorkspaces = (prefs.collapsedWorkspaces ?? []).filter((key) => key !== plan.workspaceId && key !== plan.sectionKey);
    const collapsedTopics = (prefs.collapsedTopics ?? []).filter((key) => key !== plan.sectionKey);
    if (collapsedWorkspaces.length !== (prefs.collapsedWorkspaces ?? []).length) changes.collapsedWorkspaces = collapsedWorkspaces;
    if (collapsedTopics.length !== (prefs.collapsedTopics ?? []).length) changes.collapsedTopics = collapsedTopics;
    if (plan.needsReveal) changes.revealedBuckets = [...new Set([...(prefs.revealedBuckets ?? []), plan.sectionKey])];
    // Name each released view choice instead of one generic sentence: flipping 已归档 and
    // clearing a query are different edits, and the user should hear which one happened.
    const cleared = [];
    // A query that matched the row but fell past `SEARCH_RESULT_LIMIT` is still what hides it:
    // the tree stops collecting matches at the cap, so dropping the query is the remedy.
    if (plan.hiddenSearch || plan.hiddenLimit) {
      changes.search = '';
      cleared.push(t('locate.clearedSearch'));
    }
    if (plan.hiddenFilter) {
      changes.workspaceFilter = null;
      changes.topicFilter = null;
      changes.topicFilterWorkspace = null;
      cleared.push(t('locate.clearedFilter'));
    }
    if (plan.hiddenArchived) {
      changes.showArchived = true;
      cleared.push(t('locate.clearedArchived'));
    }
    if (Object.keys(changes).length > 0) {
      // A search draft typed less than one debounce ago is not in `prefs.search` yet; without
      // this the pending timer would commit it right after the landing and hide the row again.
      changes.searchResetAt = Date.now();
      setPrefs(changes);
    }
    if (cleared.length > 0) flash(t('locate.cleared', { what: cleared.join(t('locate.clearedJoin')) }));
    landOnSession(plan.sessionId, plan.title);
  };

  const headerMenu = [
    <MenuItem key="locate" icon={<Icon name="locate" />} onSelect={locateCurrentSession}>
      {t('menu.locate')}
    </MenuItem>,
    <div key="locate-sep" className="dts-menu__sep" role="separator" />,
    <MenuItem key="archived" icon={<Icon name="archive" />} onSelect={() => { setMenu(null); setPrefs({ showArchived: !prefs.showArchived }); }} hint={prefs.showArchived ? '✓' : ''}>
      {t('menu.showArchived')}
    </MenuItem>,
    <MenuItem
      key="collapse"
      icon={<Icon name="chevronRight" />}
      onSelect={() => {
        setMenu(null);
        setPrefs({
          collapsedWorkspaces: tree.groups.flatMap((group) => [group.workspaceId, `${group.workspaceId}:archived`]),
          collapsedTopics: tree.groups.flatMap((group) => group.sections.filter((section) => section.kind === 'topic').map((section) => `${group.workspaceId}:${section.id}`)),
        });
      }}
    >
      {t('menu.collapseAll')}
    </MenuItem>,
    <MenuItem
      key="expand"
      icon={<Icon name="chevronDown" />}
      onSelect={() => {
        setMenu(null);
        setPrefs({ collapsedWorkspaces: [], collapsedTopics: [] });
      }}
    >
      {t('menu.expandAll')}
    </MenuItem>,
    <MenuItem
      key="reload"
      icon={<Icon name="refresh" />}
      onSelect={() => {
        setMenu(null);
        store.load();
        // The manual refresh is also where a user retries the membership repair after moving a
        // directory back into place, so it is not limited to the once-per-page-load call.
        store.adoptSessions().then(reportAdopt);
        void Promise.resolve().then(() => actions.refreshSessions()).catch(() => { /* optional */ });
      }}
    >
      {t('menu.reload')}
    </MenuItem>,
  ];

  function newSession(workspaceId) {
    try {
      const started = actions.startSession(workspaceId ?? undefined);
      // Host commands may be async; a rejected create must not become an unhandled rejection.
      Promise.resolve(started).catch((error) => flash(error?.message ?? String(error), 'bad'));
    } catch (error) {
      flash(error?.message ?? String(error), 'bad');
    }
  }

  /**
   * "New session in this topic": DSH creates the session, so the plugin cannot know its id
   * up front. It remembers what existed before the request and files the first new blank
   * session (or the one that became the main view) into the topic, then forgets the promise.
   */
  function armTopic(workspaceId, topicId) {
    clearTimeout(timersRef.current.arm);
    pendingRef.current = { workspaceId, topicId, seen: new Set(sessionIndex.ids), until: Date.now() + 90_000 };
    setPendingEpoch((epoch) => epoch + 1);
    timersRef.current.arm = setTimeout(() => {
      timersRef.current.arm = null;
      const pending = pendingRef.current;
      if (pending && pending.topicId === topicId && pending.workspaceId === workspaceId && pending.until <= Date.now()) {
        pendingRef.current = null;
      }
    }, 90_000);
  }

  function startSessionUnderTopic(workspaceId, topicId) {
    armTopic(workspaceId, topicId);
    const abandon = (error) => {
      // Only this arm may be cleared: a newer + click owns `pendingRef` now.
      const pending = pendingRef.current;
      if (pending && pending.topicId === topicId && pending.workspaceId === workspaceId) {
        pendingRef.current = null;
        clearTimeout(timersRef.current.arm);
        timersRef.current.arm = null;
      }
      flash(error?.message ?? String(error), 'bad');
    };
    try {
      const started = actions.startSession(workspaceId);
      // Without this, a rejected async create left the arm alive for 90s and the next blank in
      // the workspace was filed into a topic the user never successfully started.
      Promise.resolve(started).catch(abandon);
    } catch (error) {
      abandon(error);
    }
  }

  const addWorkspace = async () => {
    // Delegate to the host's own add-workspace flow: it renders whichever directory
    // interaction this deployment composed and starts the session the stock flow starts.
    // A programmatic click still reaches the covered (inert) control, whose own handler
    // runs the host flow above the panel.
    const nativeAdd = findNativeAddWorkspace(geom.regionEl);
    if (nativeAdd) {
      // Disabled means the host's flow is already busy with a pick; opening our own
      // fallback picker on top would be a second chooser, so leave the host alone.
      if (!nativeAdd.disabled) nativeAdd.click();
      return;
    }
    try {
      const path = await actions.createWorkspace();
      if (path) flash(path);
    } catch (error) {
      flash(error?.message ?? String(error), 'bad');
    }
  };

  const menuItems = menu ? { session: () => sessionMenu(menu.row), topic: () => topicMenu(menu), workspace: () => workspaceMenu(menu.group), header: () => headerMenu }[menu.type]?.() : null;

  /**
   * Which row/group the open menu belongs to.
   *
   * The menu is a floating surface, so once the pointer travels to it the owner row loses
   * `:hover` and its action strip — the very strip that opens the menu — collapsed out of
   * view. The stock sidebar keeps that row presented while its menu is open (the row stays
   * filled and the ⋯ stays lit), and the tree mirrors it through `is-menu-open`. Only the
   * owner is marked; the header menu has no row.
   */
  const menuOwner = React.useMemo(() => {
    if (menu?.type === 'session' && menu.row) return { type: 'session', id: menu.row.id };
    if (menu?.type === 'topic' && menu.section) return { type: 'topic', id: menu.section.id, workspaceId: menu.group?.workspaceId };
    if (menu?.type === 'workspace' && menu.group) return { type: 'workspace', id: menu.group.workspaceId };
    return null;
  }, [menu]);

  /**
   * Topic chip in the composer row: shows which topic the open session belongs to and lets
   * the user file it (or move it out) without leaving the input. Rendered into the seat the
   * composer module keeps right after the native workspace picker.
   */
  const composerSessionId = currentSessionId;
  const composerSession = composerSessionId ? (list.byId ?? {})[composerSessionId] ?? null : null;
  /**
   * The composer's picker exposes a *title*, never an id, and titles are not unique (two
   * folders named "app"). The session itself is the authority: its workspace record or `cwd`
   * identifies the sidecar bucket the chip may write to. Only a blank session that the host
   * has not accounted yet on a legacy host falls back to the visible title.
   */
  const composerSessionWorkspace = composerSession ? sessionIndex.workspaceForSession(composerSessionId) : null;
  const composerWorkspaceId = composerSessionWorkspace?.workspaceId
    ?? (options.some((w) => w.defaultEnvironmentId != null)
      ? null : resolveComposerWorkspace(composer.workspaceTitle, options));
  const composerTopics = composerWorkspaceId ? store.topicsOf(composerWorkspaceId) ?? [] : [];
  const composerAssignedId = composerWorkspaceId && composerSessionId
    ? topicOfSession({
      id: composerSessionId,
      byId: list.byId ?? {},
      assignments: store.assignmentsOf(composerWorkspaceId) ?? {},
      topicIds: new Set(composerTopics.map((topic) => topic.id)),
    })
    : null;
  // The chip names the group the session is *shown* in: an unfiled fork follows its source, so
  // it must not say "default" while the row sits under the source's group. A stale assignment
  // resolves to the default group, matching what the tree does with the same document.
  const composerTopic = composerAssignedId === null
    ? null
    : composerTopics.find((entry) => entry.id === composerAssignedId)
      ?? composerTopics.find((entry) => entry.id === DEFAULT_TOPIC_ID)
      ?? null;

  const assignCurrent = async (topicId) => {
    setComposerMenu(null);
    if (!composerWorkspaceId || !composerSessionId) return;
    try {
      await store.assign({ workspaceId: composerWorkspaceId, sessionIds: [composerSessionId], topicId });
      const topic = (store.topicsOf(composerWorkspaceId) ?? []).find((entry) => entry.id === topicId);
      flash(t('session.movedTo', { name: topicLabel(topic) }));
    } catch (error) {
      flash(error?.message ?? String(error), 'bad');
    }
  };

  const composerChip = composer.container && composerSessionId ? createPortal(
    // The chip controls a dialog, not a menu.
    <button
      type="button"
      className={cx('dts-composer-topic', composerTopic && 'is-set')}
      aria-haspopup="dialog"
      aria-expanded={Boolean(composerMenu)}
      title={t('composer.pickTopic')}
      onClick={(event) => setComposerMenu(
        composerMenu ? null : { el: event.currentTarget, rect: event.currentTarget.getBoundingClientRect() },
      )}
    >
      {composerTopic ? <TopicMark emoji={composerTopic.emoji} /> : <Icon name="topic" />}
      <span className="dts-composer-topic__label">{composerTopic ? topicLabel(composerTopic) : t('composer.pickTopic')}</span>
      <Icon name="chevronDown" className="dts-composer-topic__caret" />
    </button>,
    composer.container,
  ) : null;

  const composerPopover = composerMenu && composer.container ? createPortal(
    <Popover anchor={composerMenu.rect} anchorEl={composerMenu.el} onClose={() => setComposerMenu(null)} width={240} align="left" className="dts-pop--composer">
      <div className="dts-pop__head">{t('composer.pickTopic')}</div>
      <div className="dts-pop__list">
        {(composerWorkspaceId ? topicsWithCounts(composerWorkspaceId) : []).map((topic) => (
          <MenuItem
            key={topic.id}
            icon={<TopicMark emoji={topic.emoji} />}
            hint={String(topic.count ?? '')}
            onSelect={() => assignCurrent(topic.id)}
          >
            {topic.name}
          </MenuItem>
        ))}
      </div>
      <div className="dts-pop__foot">
        <MenuItem
          icon={<Icon name="plus" />}
          onSelect={() => {
            setComposerMenu(null);
            // The chip is bound to the open session, so "create a group here" has to end with
            // that session filed into it — otherwise the bar would keep naming the old group.
            setDialog({
              type: 'create',
              workspaceId: composerWorkspaceId,
              composerSession: { sessionId: composerSessionId, workspaceId: composerWorkspaceId },
            });
          }}
        >
          {t('action.addTopic')}
        </MenuItem>
      </div>
    </Popover>,
    document.body,
  ) : null;

  /**
   * Floating surfaces do not belong to the covered region.
   *
   * A dialog or toast must survive the sidebar collapsing to the rail — and the composer chip
   * can open the create dialog while the panel is hidden, where the visible branch (the only
   * one that used to render it) is not mounted at all. Both are position:fixed, so rendering
   * them outside `.dts-overlay` keeps them on screen in either state; the toast is also the
   * only feedback a rail-side chip write has.
   */
  /**
   * The element a closing dialog hands focus back to.
   *
   * The menu item that opened the dialog is gone by then, so the dialog needs a durable anchor:
   * the row, topic or workspace the menu belonged to. Found from the payload (the same keys the
   * tree writes on its rows) while that row is still mounted.
   */
  const dialogAnchor = React.useMemo(() => {
    if (!dialog || typeof document === 'undefined') return null;
    const find = (selector, attribute, value) => {
      for (const node of document.querySelectorAll(selector)) {
        if (node.dataset[attribute] === value) return node;
      }
      return null;
    };
    const sessionId = dialog.row?.id ?? dialog.ids?.[0] ?? null;
    if (sessionId) {
      const node = find('[data-dts-motion="session"]', 'dtsKey', sessionId);
      if (node) return node;
    }
    const topicId = dialog.topic?.id ?? null;
    if (topicId) {
      const node = find('[data-dts-topic]', 'dtsTopic', topicId);
      if (node) return node;
    }
    const workspaceId = dialog.group?.workspaceId ?? dialog.workspaceId ?? null;
    if (workspaceId) return find('[data-dts-motion="workspace"]', 'dtsKey', workspaceId);
    return null;
    // `tree` keeps the lookup fresh when a rebuild replaces the row elements.
  }, [dialog, tree]);

  const floatingSurfaces = (
    <FocusReturnScope value={dialogAnchor}>
      {dialog?.type === 'create' ? (
        <CreateTopicDialog
          emojis={state.emojis}
          workspaces={options}
          workspaceId={dialog.workspaceId}
          rowsFor={(workspaceId) => attachableRowsInWorkspace(workspaceId)}
          topicsFor={topicsWithCounts}
          onClose={() => setDialog(null)}
          onSubmit={async (input) => {
            const created = await store.createTopic(input);
            flash(`✓ ${created.result.topic.name}`);
            if (dialog.thenStartSession) startSessionUnderTopic(input.workspaceId, created.result.topic.id);
            if (dialog.reveal) revealTopic(input.workspaceId, created.result.topic.id);
            // The composer bar follows the open session, so a group created from the chip has to
            // end with that session filed into it — otherwise the bar keeps naming the old one.
            const target = dialog.composerSession;
            if (target?.sessionId) {
              if (target.workspaceId === input.workspaceId) {
                try {
                  await store.assign({ workspaceId: input.workspaceId, sessionIds: [target.sessionId], topicId: created.result.topic.id });
                } catch (error) {
                  // The group exists either way: a failed re-file is reported on its own instead
                  // of leaving the dialog open as if the create had failed.
                  flash(error?.message ?? String(error), 'bad');
                }
              } else {
                // The chip is bound to one session in a known workspace; a group created in
                // another one cannot own it (the panel refuses cross-workspace filing
                // everywhere). Saying so beats a chip that silently keeps its old label.
                flash(t('session.composerNotFiled'), 'bad');
              }
            }
          }}
        />
      ) : null}

      {dialog?.type === 'edit' ? (
        <EditTopicDialog
          topic={dialog.topic}
          workspaceId={dialog.workspaceId}
          topicsFor={topicsWithCounts}
          emojis={state.emojis}
          onClose={() => setDialog(null)}
          onSubmit={async (input) => {
            await store.updateTopic({ workspaceId: dialog.workspaceId, topicId: dialog.topic.id, ...input });
          }}
          onDelete={(topic) => setDialog({ type: 'deleteTopic', topic, workspaceId: dialog.workspaceId, count: topicSessionCount(dialog.workspaceId, topic.id) })}
        />
      ) : null}

      {dialog?.type === 'deleteTopic' ? (
        <DeleteTopicDialog
          topic={dialog.topic}
          count={dialog.count}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await store.deleteTopic({ workspaceId: dialog.workspaceId, topicId: dialog.topic.id });
            if (prefs.topicFilter === dialog.topic.id) pickTopic(null);
          }}
        />
      ) : null}

      {dialog?.type === 'move' ? (
        <MoveToTopicDialog
          count={dialog.ids.length}
          ids={dialog.ids}
          workspaceId={dialog.workspaceId}
          topicsFor={topicsWithCounts}
          emojis={state.emojis}
          topics={topicsWithCounts(dialog.workspaceId)}
          onClose={() => setDialog(null)}
          onMove={async (topicId) => {
            const result = await store.assign({ workspaceId: dialog.workspaceId, sessionIds: dialog.ids, topicId });
            const changed = Number(result.result.changed) || 0;
            flash(changed > 0 ? t('session.movedCount', { n: changed }) : t('session.movedNone'));
          }}
          onCreate={async (input) => {
            const created = await store.createTopic({ workspaceId: dialog.workspaceId, ...input });
            return created.result.topic;
          }}
        />
      ) : null}

      {dialog?.type === 'renameSession' ? (
        <RenameSessionDialog
          row={dialog.row}
          onClose={() => setDialog(null)}
          onSubmit={async (title) => {
            await actions.renameSession(dialog.row.id, title);
            flash(t('session.renamed', { name: title }));
          }}
        />
      ) : null}

      {dialog?.type === 'renameWorkspace' ? (
        <RenameWorkspaceDialog
          workspace={dialog.group}
          workspaces={options}
          onClose={() => setDialog(null)}
          onSubmit={async (title) => {
            await actions.renameWorkspace(dialog.group.workspaceId, title);
            flash(t('workspace.renamed', { name: title }));
          }}
        />
      ) : null}

      {dialog?.type === 'deleteWorkspace' ? (
        <DeleteWorkspaceDialog
          workspace={dialog.group}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await actions.deleteWorkspace(dialog.group.workspaceId);
            flash(t('workspace.deleted', { name: dialog.group.title }));
          }}
        />
      ) : null}

      {dialog?.type === 'delete' ? (
        <DeleteSessionsDialog
          ids={dialog.ids}
          byId={list.byId}
          schedules={schedulesById}
          onClose={() => {
            setDialog(null);
            store.clearSelection();
            setPrefs({ selectMode: false });
            store.load();
          }}
          onDone={async (result) => {
            store.load();
            // Deleting rewrites session artifacts behind the host's back, so its session list
            // does not emit on its own — re-read it or the row lingers until a manual F5.
            try {
              await actions.refreshSessions();
            } catch { /* optional */ }
            // Keep the shell off a conversation whose log no longer exists.
            // `partial` means the session's own artifact is already gone (only some children
            // survived), so the shell must be moved off it exactly like a clean delete.
            if ((result?.items ?? []).some((item) => (item.status === 'deleted' || item.status === 'partial') && item.sessionId === currentSessionId)) {
              // The host command may return a rejected promise; a synchronous try/catch would
              // leak an unhandled rejection and show no feedback (the other call sites await it).
              Promise.resolve(actions.startSession()).catch(() => { /* the host may already have moved */ });
            }
          }}
        />
      ) : null}

      {outcome ? (
        <BatchResultDialog
          outcome={outcome}
          byId={list.byId}
          busy={progress !== null}
          progress={progress}
          onClose={() => {
            setOutcome(null);
            store.clearSelection();
            setPrefs({ selectMode: false });
          }}
          onRetryFailed={() => runBatch(outcome.action, outcome.failed.map((entry) => entry.id))}
          onStopRunning={() => runBatch(outcome.action, outcome.needsStop, { stopActivity: true })}
        />
      ) : null}

      {/* Persistent live region: it exists before the text changes, which is what makes screen
          readers announce the landing. When only a fold opened, the toast (a cleared view) is
          absent, and this is the only feedback a non-visual user gets. */}
      <span className="dts-visually-hidden" role="status" aria-live="polite">
        {located?.title ? t('locate.located', { name: located.title }) : ''}
      </span>
      {toast ? <div className={cx('dts-toast', `is-${toast.tone}`)} role="status" aria-live={toast.tone === 'bad' ? 'assertive' : 'polite'}>{toast.message}</div> : null}
    </FocusReturnScope>
  );

  /**
   * A hidden panel owns only the composer chip (and whatever floating surface it opened).
   * That seat lives in the host composer, so it must outlive a collision with the rail; the
   * tree, menus and hover cards all belong to the covered region and stay unmounted.
   */
  // An unusable sidecar hides the tree and the composer chip (it has no topics to offer and
  // its writes cannot land), but never the floating surfaces: a delete already carried out is
  // irreversible, and its per-item report must survive a `/state` timeout or a host restart.
  if (!state.ready || !state.reachable) {
    return <>{floatingSurfaces}</>;
  }

  if (!geom.visible) {
    return (
      <>
        {composerChip}
        {composerPopover}
        {floatingSurfaces}
      </>
    );
  }

  const hintStatus = hint && !hint.row.archived
    ? hint.row.pendingKind
      ? { tone: 'warning', label: pendingStatusLabel(hint.row.pendingKind) }
      : hint.row.running
        ? { tone: 'ongoing', label: t('session.state.running') }
        : hint.row.completed
          ? { tone: 'done', label: t('session.state.completed') }
          : { tone: 'idle', label: t('session.state.idle') }
    : null;

  // Stock hover order: title, relative time, this Session's scheduled tasks, then status.
  const hintSchedule = hint ? schedulesOf(scheduleSnapshot, hint.row.id) : null;
  const hintTasks = hintSchedule?.length ? scheduleHover(hintSchedule, now) : null;

  // Registered during render (not in an effect) so the frozen dispatcher is already current
  // when the tree below renders with it on this very pass.
  publishTreeHandlers({
    onOpenSession: openSession,
    onMenu: handleMenu,
    onArchive: (row) => runBatch(row.archived ? 'unarchive' : 'archive', [row.id]),
    onPin: (row) => runBatch(row.pinned ? 'unpin' : 'pin', [row.id]),
    onRenameSession: (row) => setDialog({ type: 'renameSession', row }),
    onHint: openHint,
    onHintEnd: closeHint,
    onToggleWorkspaceCollapse: toggleWorkspaceCollapse,
    onToggleTopicCollapse: toggleTopicCollapse,
    onToggleSelection: store.toggleSelection,
    onSelectMany: selectMany,
    onFilterTopic: (topicId, workspaceId) => pickTopic(prefs.topicFilter === topicId ? null : topicId, workspaceId),
    onNewSession: newSession,
    onNewSessionInTopic: startSessionUnderTopic,
    onDropSessions: dropSessions,
    onRenameTopic: renameTopic,
    onDropOnRow: dropOnRow,
    onToggleReveal: toggleReveal,
  });

  return (
    <div ref={overlayRef} className={cx('dts-overlay', menu || dialog ? 'has-floating' : null)} style={style} data-reason={geom.reason}>
      <div className="dts-panel">
        {prefs.selectMode ? (
          <BatchBar
            count={liveSelection.length}
            busy={state.busy !== null || progress !== null}
            progress={progress}
            hasArchived={selectedRows.some((row) => row.archived)}
            hasUnarchived={selectedRows.some((row) => !row.archived)}
            hasUngrouped={selectedRows.some((row) => row.workspaceId === UNGROUPED_WORKSPACE_ID)}
            hasMixedWorkspaces={hasMixedWorkspaces}
            deleteAvailable={state.deleteAvailable}
            onArchive={() => runBatch('archive', liveSelection)}
            onUnarchive={() => runBatch('unarchive', liveSelection)}
            onMove={() => {
              if (hasMixedWorkspaces) {
                flash(t('batch.mixedWorkspaces'), 'bad');
                return;
              }
              const workspaceId = workspaceOfIds();
              const movable = selectedRows.filter((row) => row.workspaceId === workspaceId);
              if (!workspaceId || workspaceId === UNGROUPED_WORKSPACE_ID || movable.length === 0) {
                flash(t('session.crossWorkspace'), 'bad');
                return;
              }
              setDialog({ type: 'move', ids: movable.map((row) => row.id), workspaceId });
            }}
            onDelete={() => setDialog({ type: 'delete', ids: liveSelection })}
            onExit={() => setPrefs({ selectMode: false })}
          />
        ) : (
          <Header
            prefs={prefs}
            options={options}
            topicsFor={topicsWithCounts}
            activeTopic={activeTopic}
            onSetPrefs={setPrefs}
            onPickWorkspace={pickWorkspace}
            onPickTopic={pickTopic}
            onAddTopic={(workspaceId, extra) => setDialog({ type: 'create', workspaceId: workspaceId ?? null, ...extra })}
            onAddWorkspace={addWorkspace}
            onCreateSession={(workspaceId, topicId) => {
              // `topicId` is the chosen group id (`tp_default` for the default group); arm the
              // claim so the newest-topic auto-file does not move the blank out of it.
              startSessionUnderTopic(workspaceId, topicId);
            }}
            onOpenHeaderMenu={(anchor) => handleMenu({ type: 'header', anchor })}
          />
        )}

        {/* One banner for "the document is not healthy": read-only only when nothing readable
            could be recovered, otherwise the reason a recovered read is still writable. The raw
            server text stays in `title` for support; the visible line is localized by code. */}
        {state.readOnly || state.warning ? (
          <div className="dts-banner" title={state.warning ?? undefined}>
            {state.warningCode
              ? t(`warning.${state.warningCode}`)
              : state.readOnly ? t('state.readonly') : state.warning}
          </div>
        ) : null}
        {state.error ? (
          <div className="dts-banner">
            {/* Every failure gets a visible line: a write rejected as read-only, a 5xx, an
                unparsable response. Before this, only `conflict` rendered and the rest were
                invisible — the user just saw "nothing happened". */}
            {state.error === 'conflict' ? t('state.conflict') : state.error}
            <button type="button" className="dts-banner__close" onClick={store.dismissError} aria-label={t('action.close')}>
              <Icon name="close" />
            </button>
          </div>
        ) : null}

        <div className="dts-scroll" ref={scrollRef}>
          <TopicTree
            tree={tree}
            search={search}
            language={language}
            selectMode={prefs.selectMode}
            revealedBuckets={revealedBuckets}
            reveal={revealedTopic}
            located={located?.id ?? null}
            menuOwner={menuOwner}
            selectedIds={selectedIds}
            selectionBySection={selectionBySection}
            schedules={schedulesById}
            onOpenSession={treeHandlers.onOpenSession}
            onMenu={treeHandlers.onMenu}
            onArchive={treeHandlers.onArchive}
            onPin={treeHandlers.onPin}
            onRenameSession={treeHandlers.onRenameSession}
            onHint={treeHandlers.onHint}
            onHintEnd={treeHandlers.onHintEnd}
            onToggleWorkspaceCollapse={treeHandlers.onToggleWorkspaceCollapse}
            onToggleTopicCollapse={treeHandlers.onToggleTopicCollapse}
            onToggleSelection={treeHandlers.onToggleSelection}
            onSelectMany={treeHandlers.onSelectMany}
            onFilterTopic={treeHandlers.onFilterTopic}
            onNewSession={treeHandlers.onNewSession}
            onNewSessionInTopic={treeHandlers.onNewSessionInTopic}
            onDropSessions={treeHandlers.onDropSessions}
            onRenameTopic={treeHandlers.onRenameTopic}
            onDropOnRow={treeHandlers.onDropOnRow}
            onToggleReveal={treeHandlers.onToggleReveal}
            reorder={reorder}
            currentWorkspaceId={tree.currentWorkspaceId}
          />
        </div>

      </div>

      {menu && menuItems ? (
        <Popover anchor={menu.anchor} fallbackRect={menu.anchorRect} onClose={() => setMenu(null)} width={null} className="dts-pop--menu">
          {menuItems}
        </Popover>
      ) : null}

      {floatingSurfaces}

      {composerChip}
      {composerPopover}
      {hint ? (
        <div
          ref={tipRef}
          className="dts-tip"
          style={{
            // Stock placement: flush to the right of the row, top-aligned with it.
            top: tipTop ?? Math.round(Math.max(8, Math.min(hint.rect.top - 2, window.innerHeight - 170))),
            left: Math.round(Math.min(hint.rect.right + 8, window.innerWidth - 252)),
          }}
          role="tooltip"
        >
          <div className="dts-tip__title">{hint.row.title}</div>
          {hint.row.blank ? null : <div className="dts-tip__time">{formatRelative(hint.row.updatedAt, now)}</div>}
          {hintTasks ? (
            <div className="dts-tip__tasks">
              {hintTasks.tasks.map((task) => (
                <div className="dts-tip__task" key={task.id}>
                  <span className="dts-tip__taskIcon" aria-hidden="true">
                    <Icon name="clock" size={12} />
                  </span>
                  <span className="dts-tip__taskBody">
                    <span className="dts-tip__taskName">{task.name}</span>
                    <span className="dts-tip__taskTiming">
                      {`${task.frequency} · `}
                      <time dateTime={task.scheduledAt}>{task.absolute}</time>
                      {' '}
                      <span className="dts-tip__taskRelative">{task.relative}</span>
                    </span>
                  </span>
                </div>
              ))}
              {hintTasks.omitted > 0 ? (
                <div className="dts-tip__omitted">{t('schedule.more', { count: hintTasks.omitted })}</div>
              ) : null}
            </div>
          ) : null}
          {hint.row.archived ? (
            <div className="dts-tip__status">
              <Icon name="archive" size={14} />
              {t('topic.archived')}
            </div>
          ) : (
            <div className="dts-tip__status">
              {hintStatus ? <StateMark state={hintStatus.tone} className="dts-tip__state" /> : null}
              {hintStatus?.label}
            </div>
          )}
        </div>
      ) : null}
      {state.busy ? <div className="dts-busy" aria-live="polite">{t('state.loading')}</div> : null}
    </div>
  );
}

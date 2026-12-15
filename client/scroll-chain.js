/**
 * Joins the sidebar viewport and the panel's list into one wheel chain, and mirrors the
 * sidebar shell's pointer-away scrollbar rule onto the panel's bar.
 *
 * The shell hides the scrollbar of its own viewport (`SidebarRoot.module.css`:
 * `.root:not(.collapsed) .scrollArea { scrollbar-width: none }`) and its hand-off
 * (`scroll-handoff.ts`) moves the navigation away on the first wheel step, then continues into
 * the section scroller. This plugin paints the panel in `shell.overlay`, outside that viewport,
 * so the hand-off never sees wheel events over the panel and its section scroller is the native
 * list hidden behind the panel. Left alone, the wheel over the panel's header or the navigation
 * area does nothing visible once the shell's own scroller ends, and the panel's bottom acts like
 * a hard stop.
 *
 * This module restores the same one-chain behaviour across the two visible regions:
 *
 *   - a wheel over the panel scrolls the panel; at its top the sidebar viewport takes the rest,
 *     so the navigation comes back;
 *   - a wheel over the sidebar viewport scrolls it; at its end the panel takes the rest, so the
 *     gesture never disappears into the native list under the panel.
 *
 * A step stays native whenever the element under the pointer can take it (no preventDefault), so
 * trackpad momentum and the engine's own smooth scrolling are untouched; only the step that
 * crosses a boundary is written by hand.
 *
 * The scrollbar half is the shell's own rule: the bar is a pointer affordance, hidden while the
 * pointer is in the conversation and drawn for a couple of seconds after it leaves. `transparent`
 * is rebound on the thumb token rather than `display: none`, so the gutter stays reserved and
 * revealing the bar never reflows a row.
 */

/** The shell's pointer-away window (`SidebarRoot.tsx`: SCROLLBAR_LINGER_MS). */
const QUIET_LINGER_MS = 2000;
/** `WheelEvent.DOM_DELTA_LINE` / `DOM_DELTA_PAGE`; stable constants, not exposed under jsdom. */
const DELTA_LINE = 1;
const DELTA_PAGE = 2;
/** Sub-pixel scroll remainders count as the end, like the shell's hand-off. */
const EDGE_EPSILON = 0.5;

/**
 * Vertical wheel distance in pixels. Pinch-zoom and mostly horizontal events return undefined
 * and are left alone.
 * @param {WheelEvent} event
 * @param {number} page - viewport height in pixels, for page-mode deltas
 * @returns {number|undefined}
 */
export function wheelPixels(event, page) {
  if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return undefined;
  if (event.deltaMode === DELTA_LINE) return event.deltaY * 16;
  if (event.deltaMode === DELTA_PAGE) return event.deltaY * page;
  return event.deltaY;
}

/**
 * How many pixels an element can still scroll in the direction of `delta` (0 when it cannot).
 * @param {{scrollTop: number, scrollHeight: number, clientHeight: number}|null} element
 * @param {number} delta
 * @returns {number}
 */
function scrollRoom(element, delta) {
  if (!element) return 0;
  const max = element.scrollHeight - element.clientHeight;
  if (!(max > 0)) return 0;
  const remaining = delta > 0 ? max - element.scrollTop : element.scrollTop;
  return remaining > EDGE_EPSILON ? remaining : 0;
}

/**
 * Whether an element can still scroll `delta` pixels in that direction.
 * @param {{scrollTop: number, scrollHeight: number, clientHeight: number}|null} element
 * @param {number} delta
 * @returns {boolean}
 */
export function canScroll(element, delta) {
  return scrollRoom(element, delta) > 0;
}

/**
 * Scroll by `delta`, clamped by the engine, and return the distance actually moved.
 * @param {{scrollTop: number}} element
 * @param {number} delta
 * @returns {number}
 */
export function scrollBy(element, delta) {
  if (!element) return 0;
  const before = element.scrollTop;
  element.scrollTop = before + delta;
  return element.scrollTop - before;
}

/**
 * Apply one wheel step across a primary/secondary pair.
 *
 * `native` names the element the browser will scroll on its own for this event; the step is left
 * untouched only when that element can absorb all of it. Otherwise the primary is written by hand
 * and whatever it cannot take goes to the secondary — this is the same split the sidebar shell
 * performs, and it means a step that lands exactly on a boundary never loses its tail.
 *
 * @param {WheelEvent & {preventDefault: () => void, defaultPrevented: boolean}} event
 * @param {{primary: any, secondary: any, native?: any}} surfaces
 * @returns {boolean} true when the event was consumed
 */
export function applyWheelStep(event, { primary, secondary, native = null }) {
  if (!primary) return false;
  const delta = wheelPixels(event, primary.clientHeight ?? 0);
  if (delta === undefined || delta === 0) return false;
  if (native && scrollRoom(native, delta) >= Math.abs(delta) - EDGE_EPSILON) return false;
  event.preventDefault();
  const rest = delta - scrollBy(primary, delta);
  if (rest !== 0) scrollBy(secondary, rest);
  return true;
}

/** `target instanceof Node`, guarded for environments without the DOM. */
function isNode(target) {
  return typeof Node !== 'undefined' && target instanceof Node;
}

/**
 * Which layer owns a wheel step that landed on a floating surface.
 *
 * The header's menus (`dts-pop--create`, `dts-pop--workspaces`) are painted *inside* the panel;
 * the row and composer menus are siblings of it. Without this check the chain read the header
 * popover as the panel's own seating: the step went to the tree painted underneath, so the
 * menu's list never moved and the workspace list behind it scrolled instead.
 *
 * A surface keeps the gesture while its own scroll container can take it (the engine scrolls
 * it natively, momentum included). At its end the step is swallowed: the pointer cannot see
 * what is painted below a floating layer, so handing it there is the same bug as before.
 *
 * @param {WheelEvent} event
 * @param {Node} target
 * @returns {'native'|'swallow'|null} null when the target is not in a floating surface
 */
export function floatingWheel(event, target) {
  const surface = typeof target.closest === 'function' ? target.closest('.dts-pop') : null;
  if (!surface) return null;
  const delta = wheelPixels(event, surface.clientHeight ?? 0);
  if (delta === undefined || delta === 0) return 'native';
  for (let node = target; node; node = node.parentElement) {
    if (canScroll(node, delta)) return 'native';
    if (node === surface) break;
  }
  return 'swallow';
}

/**
 * Bind the sidebar viewport and the panel into one wheel chain.
 *
 * The column listener runs in the capture phase: the shell registers its own hand-off on the
 * viewport in the bubble phase, and the chain must decide before that one writes the hidden
 * native list.
 *
 * @param {{
 *   overlay: Element,
 *   panel: Element,
 *   scroller: Element,
 *   viewport: Element,
 *   column: Element,
 *   regionEl: Element|null,
 * }} elements
 * @returns {() => void} cleanup
 */
export function bindWheelChain({ overlay, panel, scroller, viewport, column, regionEl }) {
  if (!overlay || !panel || !scroller || !viewport || !column) return () => {};
  // The native list is inert under the panel; its scrollbar is hidden by the stylesheet, so letting
  // a wheel step land on it would scroll something with no visible owner. Resolve it lazily so a
  // host rebuild of the browser is picked up.
  let nativeList = regionEl?.querySelector?.('[data-sidebar-list-area]') ?? null;
  const nativeListArea = () => {
    if (nativeList && !nativeList.isConnected) nativeList = null;
    if (!nativeList && regionEl?.isConnected) nativeList = regionEl.querySelector('[data-sidebar-list-area]');
    return nativeList;
  };
  const modalOpen = () => Boolean(regionEl?.querySelector?.('[aria-modal="true"], [role="dialog"]'));

  const onColumnWheel = (event) => {
    if (event.defaultPrevented || modalOpen()) return;
    const target = event.target;
    if (!isNode(target) || !viewport.contains(target)) return;
    // A step over the native list belongs to the panel, not to the list hidden behind it.
    const list = nativeListArea();
    const native = list && list.contains(target) ? null : viewport;
    applyWheelStep(event, { primary: viewport, secondary: scroller, native });
  };

  const onOverlayWheel = (event) => {
    if (event.defaultPrevented || modalOpen()) return;
    const target = event.target;
    if (!isNode(target) || !panel.contains(target)) return;
    const floating = floatingWheel(event, target);
    // A floating surface owns its gesture; its list scrolls itself, and its end stops there.
    if (floating === 'native') return;
    if (floating === 'swallow') {
      event.preventDefault();
      return;
    }
    // The header / banners are the panel's own seating; the list only scrolls natively when the
    // pointer is actually inside it.
    const native = scroller.contains(target) ? scroller : null;
    applyWheelStep(event, { primary: scroller, secondary: viewport, native });
  };

  column.addEventListener('wheel', onColumnWheel, { capture: true, passive: false });
  overlay.addEventListener('wheel', onOverlayWheel, { passive: false });
  return () => {
    column.removeEventListener('wheel', onColumnWheel, { capture: true });
    overlay.removeEventListener('wheel', onOverlayWheel);
  };
}

/**
 * Mirror the shell's pointer-away scrollbar rule onto the overlay.
 *
 * The panel is a sibling of the sidebar column, so the shell's `.quietBars` rebind on the column
 * never reaches it. The bar starts hidden (the shell assumes the pointer is elsewhere) and the
 * first pointer position — or an enter/leave on either surface — corrects it.
 *
 * The visible state is kept on the overlay element itself, so a geometry re-bind (the panel
 * re-measures on every sidebar scroll) does not reset the bar to hidden under a pointer that is
 * already parked on the panel. The initialized marker is per element: a fresh overlay starts
 * hidden, a re-bound one keeps what it shows, and one pointer move corrects a parked pointer in
 * either direction.
 *
 * @param {{overlay: Element, column: Element, lingerMs?: number}} options
 * @returns {() => void} cleanup
 */
export function bindQuietBars({ overlay, column, lingerMs = QUIET_LINGER_MS }) {
  if (!overlay || !column) return () => {};
  let timer = null;
  let disposed = false;
  const mark = (quiet) => {
    if (disposed) return;
    if (quiet) overlay.setAttribute('data-dts-bars', 'quiet');
    else overlay.removeAttribute('data-dts-bars');
  };
  const show = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    mark(false);
  };
  const arm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      mark(true);
    }, lingerMs);
  };
  if (!overlay.hasAttribute('data-dts-bars-initialized')) {
    overlay.setAttribute('data-dts-bars-initialized', '');
    mark(true);
  }
  // Enter/leave on either surface covers mouse movement; the first pointermove covers the case
  // where the pointer is already parked over one of them when the panel appears, and corrects a
  // state inherited across a re-bind.
  const onFirstMove = (event) => {
    document.removeEventListener('pointermove', onFirstMove, true);
    const rect = column.getBoundingClientRect();
    const inside = event.clientX >= rect.left && event.clientX < rect.right
      && event.clientY >= rect.top && event.clientY < rect.bottom;
    mark(!inside);
  };
  if (typeof document !== 'undefined') document.addEventListener('pointermove', onFirstMove, true);
  overlay.addEventListener('pointerenter', show);
  overlay.addEventListener('pointerleave', arm);
  column.addEventListener('pointerenter', show);
  column.addEventListener('pointerleave', arm);
  return () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (typeof document !== 'undefined') document.removeEventListener('pointermove', onFirstMove, true);
    overlay.removeEventListener('pointerenter', show);
    overlay.removeEventListener('pointerleave', arm);
    column.removeEventListener('pointerenter', show);
    column.removeEventListener('pointerleave', arm);
    // The state and the initialized marker stay on the element: a re-bind must not flash the bar
    // back to hidden while the pointer is on the panel. The overlay unmounts with the panel, so
    // the next mount starts hidden again.
  };
}

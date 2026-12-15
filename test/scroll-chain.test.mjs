/**
 * The panel and the sidebar viewport are one wheel chain, and the panel's scrollbar follows the
 * shell's pointer-away rule. These tests pin the chain's direction and boundaries: a step the
 * surface under the pointer can take stays native, a step it cannot take is written by hand and
 * the remainder goes to the other surface. The exact engine scrolling is not simulated — what is
 * asserted is whether the event was consumed and which scrollTop moved.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { applyWheelStep, bindQuietBars, bindWheelChain, canScroll, scrollBy, wheelPixels } from '../client/scroll-chain.js';

function createDom() {
  const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
  const { window } = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.Node = window.Node;
  return dom;
}

function scroller({ top = 0, height = 100, content = 500 } = {}) {
  const max = Math.max(0, content - height);
  let value = Math.min(Math.max(0, top), max);
  const box = { clientHeight: height, scrollHeight: content };
  // Emulate the engine's clamp: `scrollBy` is only meaningful when the setter refuses to move
  // past the end, which is how the remainder crosses to the other surface.
  Object.defineProperty(box, 'scrollTop', {
    get: () => value,
    set: (next) => { value = Math.max(0, Math.min(Number(next) || 0, max)); },
  });
  return box;
}

/** Give a real element the fake metrics (and the clamp) a jsdom element cannot compute. */
function measure(el, { top = 0, height = 100, content = 500 } = {}) {
  const max = Math.max(0, content - height);
  let value = Math.min(Math.max(0, top), max);
  Object.defineProperties(el, {
    clientHeight: { configurable: true, value: height },
    scrollHeight: { configurable: true, value: content },
    scrollTop: {
      configurable: true,
      get: () => value,
      set: (next) => { value = Math.max(0, Math.min(Number(next) || 0, max)); },
    },
  });
  return el;
}

function wheelEvent(window, { deltaY = 100, deltaX = 0, ctrlKey = false, deltaMode = 0 } = {}) {
  return new window.WheelEvent('wheel', { deltaY, deltaX, ctrlKey, deltaMode, bubbles: true, cancelable: true });
}

function fakeEvent(overrides = {}) {
  return {
    deltaX: 0,
    deltaY: 100,
    deltaMode: 0,
    ctrlKey: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...overrides,
  };
}

test('wheel pixels: line and page deltas convert, pinch and horizontal gestures are left alone', () => {
  assert.equal(wheelPixels(fakeEvent({ deltaY: 3 }), 800), 3);
  assert.equal(wheelPixels(fakeEvent({ deltaY: 3, deltaMode: 1 }), 800), 48, 'line mode is 16px per line');
  assert.equal(wheelPixels(fakeEvent({ deltaY: 2, deltaMode: 2 }), 800), 1600, 'page mode uses the viewport height');
  assert.equal(wheelPixels(fakeEvent({ deltaY: 100, ctrlKey: true }), 800), undefined, 'pinch-zoom is not scrolling');
  assert.equal(wheelPixels(fakeEvent({ deltaY: 10, deltaX: 40 }), 800), undefined, 'a horizontal gesture is not ours');
});

test('canScroll honours the direction and the sub-pixel end', () => {
  const mid = scroller({ top: 100, height: 100, content: 500 });
  assert.equal(canScroll(mid, 1), true);
  assert.equal(canScroll(mid, -1), true);
  assert.equal(canScroll(scroller({ top: 0 }), -1), false);
  assert.equal(canScroll(scroller({ top: 400 }), 1), false, 'the end is inclusive');
  assert.equal(canScroll(scroller({ top: 399.6 }), 1), false, 'a sub-pixel remainder counts as the end');
  assert.equal(canScroll(scroller({ top: 0, content: 100 }), 1), false, 'content that fits cannot scroll');
});

test('scrollBy reports only the distance the engine accepted', () => {
  const el = scroller({ top: 380, height: 100, content: 500 });
  assert.equal(scrollBy(el, 100), 20, 'the write is clamped by the engine');
});

test('a step the surface under the pointer can take is left to the engine', () => {
  const primary = scroller({ top: 100 });
  const secondary = scroller();
  const event = fakeEvent();
  assert.equal(applyWheelStep(event, { primary, secondary, native: primary }), false);
  assert.equal(event.defaultPrevented, false, 'native scrolling is not fought');
  assert.equal(primary.scrollTop, 100);
  assert.equal(secondary.scrollTop, 0);
});

test('a boundary step is written by hand and the remainder crosses to the other surface', () => {
  const primary = scroller({ top: 400, height: 100, content: 500 });
  const secondary = scroller({ top: 0, height: 100, content: 500 });
  const event = fakeEvent({ deltaY: 100 });
  assert.equal(applyWheelStep(event, { primary, secondary, native: primary }), true);
  assert.equal(event.defaultPrevented, true);
  assert.equal(primary.scrollTop, 400, 'the primary was already at its end');
  assert.equal(secondary.scrollTop, 100, 'the rest goes to the secondary');
});

test('a step that only partly fits is split instead of losing its tail at the boundary', () => {
  const primary = scroller({ top: 350, height: 100, content: 500 });
  const secondary = scroller({ top: 0, height: 100, content: 500 });
  const event = fakeEvent({ deltaY: 100 });
  assert.equal(applyWheelStep(event, { primary, secondary, native: primary }), true);
  assert.equal(primary.scrollTop, 400, 'the primary takes exactly what it has left');
  assert.equal(secondary.scrollTop, 50, 'and the remainder is not dropped');
});

test('a step over the panel header is written to the panel even though no engine scroller is under it', () => {
  const primary = scroller({ top: 0, height: 100, content: 500 });
  const secondary = scroller({ top: 200 });
  const event = fakeEvent();
  assert.equal(applyWheelStep(event, { primary, secondary, native: null }), true);
  assert.equal(event.defaultPrevented, true);
  assert.equal(primary.scrollTop, 100);
  assert.equal(secondary.scrollTop, 200, 'the secondary is untouched while the primary can move');
});

test('both surfaces at their ends still consume the step, so the conversation never scrolls', () => {
  const primary = scroller({ top: 400 });
  const secondary = scroller({ top: 400 });
  const event = fakeEvent({ deltaY: 100 });
  assert.equal(applyWheelStep(event, { primary, secondary }), true);
  assert.equal(event.defaultPrevented, true);
  assert.equal(primary.scrollTop, 400);
  assert.equal(secondary.scrollTop, 400);
});

test('the wheel chain binds both surfaces and routes the boundary steps across them', () => {
  const dom = createDom();
  const { window } = dom;
  const column = document.createElement('div');
  const overlay = document.createElement('div');
  const panel = document.createElement('div');
  panel.className = 'dts-panel';
  const scrollerEl = measure(document.createElement('div'), { top: 0, height: 400, content: 900 });
  const viewport = measure(document.createElement('div'), { top: 0, height: 500, content: 700 });
  const region = document.createElement('div');
  const nativeList = document.createElement('div');
  nativeList.setAttribute('data-sidebar-list-area', '');
  const nav = document.createElement('button');
  panel.append(scrollerEl);
  overlay.append(panel);
  region.append(nativeList);
  viewport.append(region, nav);
  column.append(viewport);
  document.body.append(column, overlay);
  const stop = bindWheelChain({ overlay, panel, scroller: scrollerEl, viewport, column, regionEl: region });

  assert.equal(nav.dispatchEvent(wheelEvent(window)), true, 'a plain wheel over the navigation stays native');
  assert.equal(viewport.scrollTop, 0);
  assert.equal(scrollerEl.scrollTop, 0);

  // The viewport has ended: the remainder must reach the panel instead of the hidden list.
  viewport.scrollTop = 200;
  scrollerEl.scrollTop = 100;
  const consumed = !nav.dispatchEvent(wheelEvent(window));
  assert.equal(consumed, true, 'the step is consumed at the viewport end');
  assert.equal(scrollerEl.scrollTop, 200, 'the panel took the remainder');

  // Up over the panel's header at its top hands the step back to the viewport.
  scrollerEl.scrollTop = 0;
  viewport.scrollTop = 200;
  const header = document.createElement('div');
  panel.prepend(header);
  const up = !header.dispatchEvent(wheelEvent(window, { deltaY: -100 }));
  assert.equal(up, true);
  assert.equal(scrollerEl.scrollTop, 0);
  assert.equal(viewport.scrollTop, 100, 'the viewport takes the step once the panel is at its top');

  // A surface outside the panel (a floating menu) is not part of the chain.
  const floating = document.createElement('div');
  overlay.append(floating);
  const before = scrollerEl.scrollTop;
  assert.equal(floating.dispatchEvent(wheelEvent(window)), true, 'the event stays untouched');
  assert.equal(scrollerEl.scrollTop, before);

  // A native dialog inside the region owns its own wheel input.
  const modal = document.createElement('div');
  modal.setAttribute('aria-modal', 'true');
  region.append(modal);
  const modalBefore = scrollerEl.scrollTop;
  viewport.scrollTop = 200;
  nav.dispatchEvent(wheelEvent(window));
  assert.equal(scrollerEl.scrollTop, modalBefore, 'the native dialog is not chained into the panel');
  scrollerEl.scrollTop = 0;
  const headerBefore = scrollerEl.scrollTop;
  assert.equal(header.dispatchEvent(wheelEvent(window, { deltaY: -100 })), true, 'the panel does not swallow the wheel under a dialog');
  assert.equal(scrollerEl.scrollTop, headerBefore, 'and its own seat does not move behind the dialog');

  stop();
  dom.window.close();
});

test('the wheel chain never lets a step land on the hidden native list', () => {
  const dom = createDom();
  const { window } = dom;
  const column = document.createElement('div');
  const overlay = document.createElement('div');
  const panel = document.createElement('div');
  panel.className = 'dts-panel';
  const scrollerEl = measure(document.createElement('div'), { top: 0, height: 400, content: 900 });
  const viewport = measure(document.createElement('div'), { top: 200, height: 500, content: 700 }); // already ended
  const region = document.createElement('div');
  const nativeList = document.createElement('div');
  nativeList.setAttribute('data-sidebar-list-area', '');
  panel.append(scrollerEl);
  overlay.append(panel);
  region.append(nativeList);
  viewport.append(region);
  column.append(viewport);
  document.body.append(column, overlay);
  const stop = bindWheelChain({ overlay, panel, scroller: scrollerEl, viewport, column, regionEl: region });

  const nativeRow = document.createElement('div');
  nativeList.append(nativeRow);
  const consumed = !nativeRow.dispatchEvent(wheelEvent(window));
  assert.equal(consumed, true, 'the hidden list does not swallow the gesture');
  assert.equal(scrollerEl.scrollTop, 100, 'the panel takes the step instead');

  stop();
  dom.window.close();
});

test('a popover inside the panel keeps the wheel to its own list', () => {
  const dom = createDom();
  const { window } = dom;
  const column = document.createElement('div');
  const overlay = document.createElement('div');
  const panel = document.createElement('div');
  panel.className = 'dts-panel';
  const scrollerEl = measure(document.createElement('div'), { top: 0, height: 400, content: 900 });
  const viewport = measure(document.createElement('div'), { top: 0, height: 500, content: 700 });
  const region = document.createElement('div');
  panel.append(scrollerEl);
  overlay.append(panel);
  column.append(viewport);
  document.body.append(column, overlay);
  const stop = bindWheelChain({ overlay, panel, scroller: scrollerEl, viewport, column, regionEl: region });

  // The header's create menu and workspace filter are painted inside the panel, unlike the row
  // menus (siblings of it). The chain used to read their list as the panel's own seating and
  // scroll the tree underneath instead of the menu.
  const pop = document.createElement('div');
  pop.className = 'dts-pop';
  const list = measure(document.createElement('div'), { top: 100, height: 200, content: 600 });
  list.className = 'dts-pop__list';
  const item = document.createElement('span');
  list.append(item);
  pop.append(list);
  panel.append(pop);

  // Mid-list: the engine owns the step, exactly like a native list, and no layer under the
  // surface is written by hand.
  assert.equal(item.dispatchEvent(wheelEvent(window)), true, 'a list that can scroll keeps the native step');
  assert.equal(scrollerEl.scrollTop, 0, 'the panel list is not written while the menu list can move');
  assert.equal(viewport.scrollTop, 0, 'the sidebar is not chained while the list can move');

  // At the end the step is swallowed: the tree behind the menu is not visible to the pointer,
  // so it must not scroll in its place.
  list.scrollTop = 400;
  assert.equal(!item.dispatchEvent(wheelEvent(window)), true, 'the surface consumes the step at its end');
  assert.equal(scrollerEl.scrollTop, 0, 'the tree painted under the menu does not move');
  assert.equal(viewport.scrollTop, 0, 'and the sidebar is not chained either');

  // Scrolling back up inside the list is native again.
  list.scrollTop = 200;
  assert.equal(item.dispatchEvent(wheelEvent(window, { deltaY: -100 })), true);

  // A popover whose content fits has no list to scroll; the step still stops at the surface.
  const short = document.createElement('div');
  short.className = 'dts-pop';
  const shortList = measure(document.createElement('div'), { top: 0, height: 200, content: 200 });
  shortList.className = 'dts-pop__list';
  const shortItem = document.createElement('span');
  shortList.append(shortItem);
  short.append(shortList);
  panel.append(short);
  scrollerEl.scrollTop = 0;
  assert.equal(!shortItem.dispatchEvent(wheelEvent(window)), true, 'nothing to scroll means nothing leaks downward');
  assert.equal(scrollerEl.scrollTop, 0);

  // Outside a surface the chain still routes the panel's own steps.
  const header = document.createElement('div');
  panel.prepend(header);
  assert.equal(header.dispatchEvent(wheelEvent(window)), false, 'the header still chains into the panel');
  assert.equal(scrollerEl.scrollTop, 100);

  stop();
  dom.window.close();
});

test('the panel bar starts hidden and follows pointer movement with the shell linger', async () => {
  const dom = createDom();
  const overlay = document.createElement('div');
  const column = document.createElement('div');
  document.body.append(column, overlay);
  column.getBoundingClientRect = () => ({ left: 0, top: 0, right: 280, bottom: 900, width: 280, height: 900, x: 0, y: 0, toJSON: () => ({}) });
  const stop = bindQuietBars({ overlay, column, lingerMs: 10 });

  assert.equal(overlay.getAttribute('data-dts-bars'), 'quiet', 'the bar starts as a pointer affordance');

  // A pointer already parked over the sidebar when the panel appears is found by its first move.
  document.dispatchEvent(new dom.window.MouseEvent('pointermove', { clientX: 10, clientY: 10, bubbles: true }));
  assert.equal(overlay.hasAttribute('data-dts-bars'), false, 'the first pointer position inside the column reveals the bar');

  overlay.dispatchEvent(new dom.window.Event('pointerleave'));
  assert.equal(overlay.hasAttribute('data-dts-bars'), false, 'the linger keeps it visible on the way out');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(overlay.getAttribute('data-dts-bars'), 'quiet', 'and hides it once the pointer stays away');

  overlay.dispatchEvent(new dom.window.Event('pointerenter'));
  assert.equal(overlay.hasAttribute('data-dts-bars'), false, 'entering the panel reveals it again');

  // A geometry re-bind must not flash the bar back to hidden under a parked pointer, and the
  // cleanup must remove its listeners.
  stop();
  assert.equal(overlay.hasAttribute('data-dts-bars'), false, 'the shown state survives a re-bind');
  overlay.dispatchEvent(new dom.window.Event('pointerleave'));
  assert.equal(overlay.hasAttribute('data-dts-bars'), false, 'cleanup removed the leave listener');

  const late = bindQuietBars({ overlay, column, lingerMs: 10 });
  assert.equal(overlay.hasAttribute('data-dts-bars'), false, 'the re-bind keeps the current state');
  late();
  dom.window.close();
});

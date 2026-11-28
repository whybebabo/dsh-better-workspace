/**
 * Small self-drawn widgets.
 *
 * The panel deliberately avoids the host's Menu/Modal primitives: their prop contracts are
 * internal to `dsh-client-ui-*` and drift between releases, and a mismatch would take the
 * whole overlay down. These are position:fixed (so the panel's own overflow can never clip
 * them), use official design tokens, and reuse the host's focus/escape conventions.
 */
import * as React from 'react';
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { isComposing } from './keyboard.js';
import { getLanguage, subscribeLanguage, t } from './i18n.js';

/**
 * Native iconography.
 *
 * Every glyph is the host's own icon component (`@deepseek-ai/dsh-client-ui-primitives`),
 * so weights, corner radii and optical sizes match the stock menus pixel for pixel. A local
 * 24-grid fallback keeps the panel usable if a build renames an export.
 */
const HOST_ICONS = {
  search: 'IconSearchOutlineRegular',
  select: 'IconChecklistOutlineRegular',
  plus: 'IconPlusOutlineRegular',
  ellipsis: 'IconEllipsisOutlineRegular',
  // No host glyph reads as "locate": the crosshair below is drawn at the same weight as the
  // rest of the fallbacks instead of borrowing a magnifier the search button already uses.
  locate: null,
  close: 'IconCloseOutlineRegular',
  check: 'IconCheckOutlineRegular',
  chevronDown: 'IconChevronDownOutlineRegular',
  chevronUp: 'IconChevronUpOutlineRegular',
  chevronLeft: 'IconChevronLeftOutlineRegular',
  chevronRight: 'IconChevronRightOutlineRegular',
  folder: 'IconFolderOpenRegular',
  folderClosed: 'IconFolderCloseRegular',
  archive: 'IconArchiveOutlineRegular',
  unarchive: 'IconUnarchiveOutlineRegular',
  trash: 'IconTrashOutlineRegular',
  filter: 'IconSlidersTwoOutlineRegular',
  edit: 'IconEditOutlineRegular',
  move: 'IconRightUpOutlineRegular',
  topic: 'IconWorkspaceTreeOutlineRegular',
  pin: 'IconPinOutlineRegular',
  pinFilled: 'IconPinFillRegular',
  copy: 'IconCopyOutlineRegular',
  refresh: 'IconRefreshOutlineRegular',
  projectAdd: 'IconProjectAddOutlineRegular',
  newChat: 'IconNewChatOutlineRegular',
  warning: 'IconWarningTriangleOutlineRegular',
  fork: 'IconBranchOutlineRegular',
  caret: 'IconTriangleRightFillRegular',
  clock: 'IconClockOutlineRegular',
};

function fallbackIcon(name, size = 16) {
  const paths = FALLBACK_PATHS[name] ?? [];
  return function FallbackIcon({ className }) {
    return (
      <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
        {paths.map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
    );
  };
}

/** 16-grid fallbacks, used only when the host build no longer exports the component. */
const FALLBACK_PATHS = {
  search: ['M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z', 'm10.6 10.6 2.9 2.9'],
  plus: ['M8 3v10', 'M3 8h10'],
  close: ['m4 4 8 8', 'm12 4-8 8'],
  check: ['m3 8.5 3.2 3L13 4.8'],
  select: ['m2.4 4 1.4 1.4L6.6 2.6', 'm2.4 11 1.4 1.4L6.6 9.6', 'M9 4.2h4.6', 'M9 10.8h4.6'],
  chevronDown: ['m3.5 6 4.5 4.5L12.5 6'],
  chevronLeft: ['M10 3 5.5 8l4.5 5'],
  chevronRight: ['M6 3l4.5 5L6 13'],
  folder: ['M2 5.2A1.2 1.2 0 0 1 3.2 4h2.6l1.2 1.6h5.8A1.2 1.2 0 0 1 14 6.8v4.4A1.2 1.2 0 0 1 12.8 12.4H3.2A1.2 1.2 0 0 1 2 11.2Z'],
  folderClosed: ['M2 5.2A1.2 1.2 0 0 1 3.2 4h2.6l1.2 1.6h5.8A1.2 1.2 0 0 1 14 6.8v4.4A1.2 1.2 0 0 1 12.8 12.4H3.2A1.2 1.2 0 0 1 2 11.2Z', 'M3.4 6.8h9.2'],
  archive: ['M2 3.5h12', 'M3.2 3.5v9h9.6v-9', 'M6.4 7h3.2'],
  unarchive: ['M2 3.5h12', 'M3.2 3.5v9h9.6v-9', 'M6.4 4.8h3.2', 'M6.4 9h3.2'],
  trash: ['M2.6 4.4h10.8', 'M6 4.4V2.8h4v1.6', 'M4.2 4.4l.7 8.8h6.2l.7-8.8'],
  filter: ['M2 4h12', 'M4.5 8h7', 'M6.5 12h3'],
  edit: ['M3 13h2.6L13 5.6 10.4 3 3 10.4Z', 'm9.6 3.8 2.6 2.6'],
  move: ['M3 11h7.5', 'M8.5 8.5 11 11l-2.5 2.5', 'M13 5H5.5', 'M7.5 2.5 5 5l2.5 2.5'],
  topic: ['M2.5 4.5h4', 'M2.5 8h4', 'M2.5 11.5h4', 'M8.5 4.5H13', 'M8.5 8H13', 'M8.5 11.5H13'],
  pin: ['M6.6 2.4 2.9 6.1l1.6 1.6-1 2.9 2.9-1 1.6 1.6 3.7-3.7L6.6 2.4Z', 'm5.2 10.8-2.4 2.4'],
  pinFilled: ['M6.6 2.4 2.9 6.1l1.6 1.6-1 2.9 2.9-1 1.6 1.6 3.7-3.7L6.6 2.4Z', 'm5.2 10.8-2.4 2.4'],
  copy: ['M5.5 5.5h8v8h-8z', 'M2.5 10.5v-8h8'],
  refresh: ['M13 8a5 5 0 1 1-1.6-3.7', 'M13 2.6v3.2H9.8'],
  projectAdd: ['M2 5.2A1.2 1.2 0 0 1 3.2 4h2.6l1.2 1.6h5.8A1.2 1.2 0 0 1 14 6.8v4.4A1.2 1.2 0 0 1 12.8 12.4H3.2A1.2 1.2 0 0 1 2 11.2Z', 'M8 7.6v3.2', 'M6.4 9.2h3.2'],
  newChat: ['M2.5 3.5h11v7H7l-3.5 3v-3h-1v-7Z', 'M8 5.4v3.4', 'M6.3 7.1h3.4'],
  warning: ['M8 2.4 14 12.8H2Z', 'M8 6.2v3', 'M8 11h.01'],
  fork: ['M2.5 8h4.2c1 0 1.6-.3 2.2-.9L11.6 4.4', 'M2.5 8h4.2c1 0 1.6.3 2.2.9l2.7 2.7'],
  ellipsis: ['M3.2 8h.01', 'M8 8h.01', 'M12.8 8h.01'],
  caret: ['M5.5 3 11 8l-5.5 5Z'],
  locate: ['M8 2.4a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 8 2.4Z', 'M8 1v2.4', 'M8 12.6V15', 'M1 8h2.4', 'M12.6 8H15'],
  clock: ['M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8Z', 'M8 4.6V8l2.4 1.4'],
};

/** Re-renders the caller whenever the UI language changes and returns the active id. */
export function useLanguage() {
  const [, bump] = React.useReducer((count) => count + 1, 0);
  React.useEffect(() => subscribeLanguage(() => bump()), []);
  return getLanguage();
}

export function cx(...parts) {
  return parts.filter(Boolean).join(' ');
}

/**
 * Focus fallback for a dialog opened from a surface that unmounts with it.
 *
 * A dialog opened from a `…` menu captures the menu item as the element to focus on close. That
 * item is gone by the time the dialog closes, so `isConnected` is false and focus fell to
 * `<body>` — a keyboard user's next Tab restarted from the top of the page. The panel supplies
 * the durable anchor (the row/group the menu belonged to) through this scope.
 */
const FocusReturnContext = React.createContext(null);

export function FocusReturnScope({ value, children }) {
  return <FocusReturnContext.Provider value={value}>{children}</FocusReturnContext.Provider>;
}

export function useEscape(active, onEscape) {
  React.useEffect(() => {
    if (!active) return undefined;
    const handler = (event) => {
      // Escape also cancels an IME candidate list; closing the surface on that keystroke loses
      // the text the user is still composing.
      if (event.key === 'Escape' && !isComposing(event)) {
        event.stopPropagation();
        onEscape();
      }
    };
    document.addEventListener('keydown', handler, true);
    return () => document.removeEventListener('keydown', handler, true);
  }, [active, onEscape]);
}

export function useOutsidePointer(active, refs, onDismiss) {
  React.useEffect(() => {
    if (!active) return undefined;
    const handler = (event) => {
      const nodes = refs.map((ref) => ref.current).filter(Boolean);
      if (nodes.some((node) => node.contains(event.target))) return;
      onDismiss();
    };
    document.addEventListener('pointerdown', handler, true);
    return () => document.removeEventListener('pointerdown', handler, true);
  }, [active, onDismiss, ...refs]);
}

export function IconButton({ label, onClick, children, active = false, disabled = false, className, title, tabIndex = 0 }) {
  return (
    <button
      type="button"
      className={cx('dts-iconbtn', active && 'is-active', className)}
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      tabIndex={tabIndex}
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onClick?.(event);
      }}
      // Rows carry their own Enter/Space and double-click handlers. Without these stops a
      // keyboard activation would open/toggle the row instead of the button, and double-click
      // on a row action would open the rename dialog behind the action it just performed.
      // Only activation keys are stopped: host shortcuts (Ctrl/⌘ combinations) still bubble.
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {children}
    </button>
  );
}

export function Button({ children, onClick, variant = 'default', disabled = false, autoFocus = false, type = 'button', className, title }) {
  return (
    <button
      type={type}
      className={cx('dts-btn', `dts-btn--${variant}`, disabled && 'is-disabled', className)}
      disabled={disabled}
      autoFocus={autoFocus}
      title={title}
      onClick={(event) => {
        if (disabled) return;
        onClick?.(event);
      }}
    >
      {children}
    </button>
  );
}

export function Checkbox({ checked, indeterminate = false, onChange, label, disabled = false, id, tabIndex = 0 }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate && !checked;
  }, [indeterminate, checked]);
  return (
    <label
      className={cx('dts-check', disabled && 'is-disabled')}
      title={label}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <input
        ref={ref}
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={id ? undefined : label}
        tabIndex={tabIndex}
        onChange={(event) => onChange?.(event.target.checked)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        }}
      />
      <span className="dts-check__box" aria-hidden="true" />
    </label>
  );
}

export function TextInput({ value, onChange, placeholder, autoFocus = false, onEnter, maxLength = 80, 'aria-label': ariaLabel, onBlur, invalid = false }) {
  return (
    <input
      className="dts-input"
      type="text"
      value={value}
      maxLength={maxLength}
      placeholder={placeholder}
      autoFocus={autoFocus}
      aria-label={ariaLabel ?? placeholder}
      aria-invalid={invalid || undefined}
      onBlur={onBlur}
      onChange={(event) => onChange?.(event.target.value)}
      onKeyDown={(event) => {
        // Enter is also the IME's "commit candidate" key. Let the composition finish before a
        // dialog treats it as a form submit.
        if (event.key === 'Enter' && onEnter && !isComposing(event)) {
          event.preventDefault();
          onEnter();
        }
      }}
    />
  );
}

/** Topic marker: the chosen glyph, or the '-' symbol when the folder has none (including 默认). */
export function TopicMark({ emoji, className }) {
  return emoji
    ? React.createElement('span', { className: cx('dts-emoji', className), 'aria-hidden': true }, emoji)
    : React.createElement('span', { className: cx('dts-dash', className), 'aria-hidden': true }, '-');
}

function FallbackStateMark({ state }) {
  if (state === 'ongoing') {
    return (
      <svg className="dts-spinner" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
        <g className="dts-spinner__motion">
          <circle className="dts-spinner__track" cx="12" cy="12" r="9.5" />
          <circle className="dts-spinner__arc" cx="12" cy="12" r="9.5" />
        </g>
      </svg>
    );
  }
  return <span className={cx('dts-state-dot', `dts-state-dot--${state}`)} aria-hidden="true" />;
}

/**
 * Session-state marker. The host's StateDot is the original asset (spinner and state dots),
 * so the row reads exactly like the stock list; the local fallback mirrors its geometry.
 */
export function StateMark({ state, className }) {
  const Component = primitives?.StateDot;
  const mark = typeof Component === 'function'
    ? <Component state={state} />
    : <FallbackStateMark state={state} />;
  return (
    <span className={cx('dts-state-mark', className)} aria-hidden="true">
      {mark}
    </span>
  );
}

/**
 * Anchored dropdown surface. `anchor` may be a DOMRect or the trigger element itself.
 *
 * Passing the element is preferred: its rect is measured at render time (so a scrolled or
 * resized trigger stays aligned) and the trigger can be excluded from the outside-pointer
 * test. Without that exclusion a toggling trigger closes the popover on pointerdown and
 * reopens it on the following click, making the menu appear impossible to dismiss.
 *
 * Some triggers disappear from layout while their menu is open: the session row's action strip
 * is `display:none` without hover/focus-within, and focusing the first menu item moves focus out
 * of the row. A later render then measures a 0×0 box and the menu jumped to the viewport origin.
 * `fallbackRect` is the box captured when the menu opened; it is used only when the live trigger
 * has no box, so a visible trigger still tracks scroll/resize as before.
 */
export function Popover({ anchor, anchorEl, fallbackRect = null, onClose, children, align = 'left', width = 220, className, label = t('action.menu') }) {
  const ref = React.useRef(null);
  const trigger = anchorEl ?? (typeof anchor?.nodeType === 'number' ? anchor : null);
  const triggerRef = React.useRef(trigger);
  triggerRef.current = trigger;
  useOutsidePointer(true, [ref, triggerRef], onClose);
  // Escape closes and hands focus back to the trigger, exactly like a native menu. The outside
  // -pointer path deliberately keeps focus where the user clicked instead.
  const closeByEscape = () => {
    onClose?.();
    // Focus the row the menu belonged to (its action strip is `display:none` until the row has
    // focus-within, so focusing the hidden button itself is a no-op); otherwise the trigger.
    const node = triggerRef.current;
    const target = (node?.closest?.('[role="treeitem"]') ?? node);
    if (target?.isConnected && typeof target.focus === 'function') target.focus({ preventScroll: true });
  };
  useEscape(true, closeByEscape);
  // A popover is rendered after the tree in DOM order. Without moving focus, Tab has to walk
  // through every row (and every row action) before reaching the first item. Focus the first
  // control once; do not restore on unmount — an outside click should keep focus where the user
  // clicked, not pull it back to the trigger.
  React.useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const first = node.querySelector('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
    first?.focus?.({ preventScroll: true });
  }, []);
  const liveRect = anchor && typeof anchor.nodeType === 'number'
    ? anchor.getBoundingClientRect()
    : anchor;
  const anchorRect = liveRect && liveRect.width > 0 && liveRect.height > 0
    ? liveRect
    : (fallbackRect ?? liveRect);
  if (!anchorRect) return null;
  const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth;
  const viewportHeight = typeof window === 'undefined' ? 800 : window.innerHeight;
  const fixedWidth = Number.isFinite(width) ? width : null;
  const left = fixedWidth === null
    // Native menus are max-content and anchor their left edge on the trigger. Keep at least
    // the native 144px minimum on screen; the stylesheet caps the surface at 360px.
    ? Math.max(8, Math.min(anchorRect.left, viewportWidth - 24 - 144))
    : align === 'right'
      ? Math.max(8, Math.min(anchorRect.right - fixedWidth, viewportWidth - fixedWidth - 8))
      : Math.max(8, Math.min(anchorRect.left, viewportWidth - fixedWidth - 8));
  const spaceBelow = viewportHeight - anchorRect.bottom;
  const openUp = spaceBelow < 220 && anchorRect.top > spaceBelow;
  const top = openUp ? undefined : anchorRect.bottom + 4;
  const bottom = openUp ? viewportHeight - anchorRect.top + 4 : undefined;
  return (
    <div
      ref={ref}
      className={cx('dts-pop', fixedWidth === null && 'dts-pop--auto', className)}
      style={{ position: 'fixed', left, width: fixedWidth ?? undefined, top, bottom, maxHeight: Math.max(160, (openUp ? anchorRect.top : spaceBelow) - 12) }}
      role="dialog"
      aria-modal="false"
      aria-label={label}
    >
      {children}
    </div>
  );
}

export function MenuItem({ children, onSelect, danger = false, disabled = false, hint, icon, className, hasPopup = false, expanded = false }) {
  return (
    <button
      type="button"
      className={cx('dts-menu__item', danger && 'is-danger', disabled && 'is-disabled', className)}
      // The surface is a dialog-style popover (it also carries headers, separators and footers,
      // and there is no roving focus), so these are plain buttons. `role="menuitem"` inside a
      // `role="dialog"` is invalid ARIA and made screen readers announce a menu that does not
      // respond to menu keys.
      disabled={disabled}
      aria-haspopup={hasPopup ? 'menu' : undefined}
      aria-expanded={hasPopup ? expanded : undefined}
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onSelect?.(event);
      }}
    >
      {icon ? <span className="dts-menu__icon">{icon}</span> : null}
      <span className="dts-menu__label">{children}</span>
      {hint ? <span className="dts-menu__hint">{hint}</span> : null}
      {hasPopup ? <span className="dts-menu__caret"><Icon name="chevronRight" size={12} /></span> : null}
    </button>
  );
}

/**
 * A menu item that opens a nested menu beside itself — the stock 「在应用中打开 ›」 entry.
 *
 * The flyout renders inside the same popover instead of a second `Popover`: the menu surface
 * establishes a containing block (its backdrop-filter) and clips overflow, so a fixed child
 * would be positioned against the wrong box. Anchoring the flyout to this item in normal flow
 * (absolute inside a relatively-positioned wrapper) keeps the two surfaces aligned no matter
 * where the popover opened.
 *
 * Hover opens after a short delay so sweeping the pointer down the menu does not flash every
 * submenu; closing is delayed so the pointer can cross the seam into the flyout. Focus opens
 * it too, which keeps the entries reachable with Tab.
 */
export function SubMenuItem({ children, icon, items, label, disabled = false }) {
  const [open, setOpen] = React.useState(false);
  const openTimer = React.useRef(null);
  const closeTimer = React.useRef(null);
  React.useEffect(() => () => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
  }, []);
  const clearTimers = () => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
  };
  const openNow = () => {
    clearTimers();
    setOpen(true);
  };
  const closeSoon = () => {
    clearTimers();
    closeTimer.current = setTimeout(() => setOpen(false), 200);
  };
  const hoverOpen = () => {
    if (disabled || open) return;
    clearTimers();
    openTimer.current = setTimeout(() => setOpen(true), 100);
  };
  return (
    <div
      className={cx('dts-menu__sub', open && 'is-open')}
      onMouseEnter={hoverOpen}
      onMouseLeave={closeSoon}
      onFocus={() => {
        if (!disabled) openNow();
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        clearTimers();
        setOpen(false);
      }}
    >
      <MenuItem
        icon={icon}
        disabled={disabled}
        hasPopup
        expanded={open}
        // Always open, never toggle: a click focuses the button first, and focus already opens
        // the flyout — a toggle would see `open` and close it again on the same click.
        onSelect={openNow}
      >
        {children}
      </MenuItem>
      {open ? (
        <div className="dts-menu__flyout dts-pop dts-pop--auto" role="group" aria-label={label}>
          {items}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One application icon from the stock `/open-in-app/icon/<id>` route. Falls back to the
 * native open glyph when the host serves no icon for that app, exactly like the stock menu.
 */
export function AppIcon({ src }) {
  const [failed, setFailed] = React.useState(false);
  if (!src || failed) return <Icon name="move" />;
  return (
    <img
      className="dts-menu__img"
      src={src}
      width={14}
      height={14}
      alt=""
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

export function Dialog({ title, description, children, footer, onClose, width = 420, className }) {
  const ref = React.useRef(null);
  // The durable anchor the panel supplies for a dialog that was opened from a menu (see
  // `FocusReturnScope`). Read once: the dialog owns one open/close cycle.
  const fallbackFocus = React.useContext(FocusReturnContext);
  useEscape(true, onClose);
  // Captured during the first render, i.e. before React's autoFocus moves focus into the
  // dialog. Reading it in a passive effect would capture the dialog's own input, so closing
  // the dialog would drop focus onto <body> and keyboard users would lose their place.
  const restoreRef = React.useRef(typeof document === 'undefined' ? null : document.activeElement);
  React.useEffect(() => {
    const node = ref.current;
    const first = node?.querySelector('input') ?? node?.querySelector('button');
    const timer = first ? setTimeout(() => first.focus({ preventScroll: true }), 30) : null;
    const previous = restoreRef.current;
    return () => {
      if (timer) clearTimeout(timer);
      // A row/group anchor survives the dialog; the captured element often does not (a menu item
      // unmounts with its menu), and focusing a detached node is a no-op that leaves focus on
      // `<body>`.
      const target = previous && previous.isConnected
        ? previous
        : (fallbackFocus && fallbackFocus.isConnected ? fallbackFocus : null);
      if (target && typeof target.focus === 'function') {
        target.focus({ preventScroll: true });
      }
    };
  }, []);
  /**
   * `aria-modal` promises the rest of the page is inert, so Tab must not leave the dialog.
   * The native region is inert while the panel covers it, but the conversation behind the
   * scrim is not — a destructive confirmation could be tabbed away from mid-decision.
   */
  React.useEffect(() => {
    const node = ref.current;
    if (!node || typeof document === 'undefined') return undefined;
    const onKeyDown = (event) => {
      if (event.key !== 'Tab' || !node.isConnected) return;
      const focusables = [...node.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((element) => !element.disabled && element.getClientRects().length > 0);
      if (focusables.length === 0) {
        event.preventDefault();
        node.focus();
        return;
      }
      const active = document.activeElement;
      const outside = !node.contains(active);
      if (event.shiftKey && (active === focusables[0] || outside)) {
        event.preventDefault();
        focusables[focusables.length - 1].focus();
      } else if (!event.shiftKey && (active === focusables[focusables.length - 1] || outside)) {
        event.preventDefault();
        focusables[0].focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);
  return (
    <div
      className="dts-scrim"
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <div ref={ref} tabIndex={-1} className={cx('dts-dialog', className)} style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <header className="dts-dialog__head">
          <h2 className="dts-dialog__title">{title}</h2>
          <IconButton label={t('action.close')} onClick={onClose}>
            <Icon name="close" />
          </IconButton>
        </header>
        {description ? <p className="dts-dialog__description">{description}</p> : null}
        <div className="dts-dialog__body">{children}</div>
        {footer ? <footer className="dts-dialog__foot">{footer}</footer> : null}
      </div>
    </div>
  );
}

/** Folder pair and caret keep their named exports: the tree styles them directly. */
export const IconFolderOpen = (props) => <Icon name="folder" {...props} />;
export const IconFolderClose = (props) => <Icon name="folderClosed" {...props} />;
export const IconCaret = (props) => <Icon name="caret" size={14} {...props} />;

export function Icon({ name, size = 16, className }) {
  const Component = primitives?.[HOST_ICONS[name]];
  if (typeof Component === 'function') {
    return (
      <span className={cx('dts-icon', className)} style={{ width: size, height: size }} aria-hidden="true">
        {React.createElement(Component)}
      </span>
    );
  }
  const Fallback = fallbackIcon(name, size);
  return <Fallback className={cx('dts-icon', className)} />;
}

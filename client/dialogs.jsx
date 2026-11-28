/**
 * Topic dialogs: create (with optional back-filing of existing sessions), edit, move-to-topic
 * and delete confirmation. Creating a topic can attach sessions in the same write so the
 * "新建分组时选择会话" and "老会话加入分组" flows share one round trip.
 */
import * as React from 'react';
import { cx, Dialog, Button, TextInput, Checkbox, Icon, TopicMark } from './widgets.jsx';
import { t } from './i18n.js';
import { BATCH_LIMIT } from './batch.js';

/** Offline fallback; every glyph is also present in the host's Zen-sourced list. */
const FALLBACK_EMOJIS = ['\u{1F4C1}', '\u{1F4A1}', '\u{1F3A8}', '\u{1F6E0}\u{FE0F}', '\u{1F9EA}', '\u{1F41E}', '\u{1F680}', '\u{1F4DD}'];

/**
 * The host's glyph list, or the local one before it arrives (it is fetched once, separately
 * from the revisioned document). An empty array is "not loaded yet", not "the host has none".
 */
const glyphList = (emojis) => (Array.isArray(emojis) && emojis.length > 0 ? emojis : FALLBACK_EMOJIS);

/** Control characters are the only glyphs the sidecar strips, so they are the illegal set. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Same policy as the host's `pickTopicEmoji`: do not make every fresh topic look identical. */
function nextUnusedEmoji(emojis, topics) {
  const list = glyphList(emojis);
  const used = new Set((Array.isArray(topics) ? topics : []).map((topic) => topic?.emoji).filter(Boolean));
  return list.find((glyph) => !used.has(glyph)) ?? '';
}

/**
 * Why a topic name cannot be used right now, or `null` when it can. The host stays the
 * authority — this answers before the round trip so the field, not a silent dead button,
 * explains the problem.
 */
function nameProblem({ name, workspaceId, topicsFor, ignoreId }) {
  const trimmed = name.trim();
  if (trimmed === '') return 'empty';
  if (CONTROL_CHARS.test(name)) return 'illegal';
  const taken = (topicsFor?.(workspaceId) ?? []).some(
    // Compare the *persisted* name: `name` is the localized label (`默认分组` renders as
    // "Default"), while the host compares the stored string. Using the label rejected a valid
    // "Default" in English and let the same request fail server-side in Chinese.
    (topic) => topic.id !== ignoreId
      && String(topic.storedName ?? topic.name ?? '').trim().toLowerCase() === trimmed.toLowerCase(),
  );
  return taken ? 'taken' : null;
}

function problemText(problem) {
  if (problem === 'empty') return t('topic.nameRequired');
  if (problem === 'illegal') return t('topic.nameIllegal');
  if (problem === 'taken') return t('topic.nameTaken');
  return null;
}

/** Marker picker: the host's glyphs (Zen's emoji set) plus a "no marker" option rendered as '-'. */
export function EmojiPicker({ emojis, value, onChange, name }) {
  // 1915 glyphs were 1915 tab stops: the picker is a radiogroup, so it gets the stock radio
  // pattern instead — one tab stop (the checked option), arrows to move, Space/Enter to pick.
  // Arrows move focus only; activation stays on the focused button so a keyboard user can look
  // before choosing.
  const nodes = React.useRef([]);
  const known = React.useMemo(() => new Set(Array.isArray(emojis) ? emojis : []), [emojis]);
  /**
   * A topic may carry a glyph that is not in the picker: the sidecar only checks the shape (any
   * glyph is allowed), and the table itself changes between releases. Keeping that glyph as the
   * first option is what gives the radiogroup a checked item — without it every radio reads
   * unchecked and the single tab stop lands on 「no marker」, where one Space erases the icon the
   * dialog exists to show.
   */
  const options = React.useMemo(
    () => (value !== '' && !known.has(value) ? [value, '', ...known] : ['', ...known]),
    [value, known],
  );
  const checkedIndex = Math.max(0, options.indexOf(value));
  // Roving index follows the value until the user arrows away from it.
  const [activeIndex, setActiveIndex] = React.useState(checkedIndex);
  React.useEffect(() => { setActiveIndex(checkedIndex); }, [checkedIndex]);
  const columns = () => {
    const list = nodes.current.filter(Boolean);
    const first = list[0];
    if (!first || typeof first.offsetTop !== 'number') return 10;
    // Measure the first rendered row; without layout (tests/jsdom) every row is 0, so keep the
    // usual 10-column grid as the arrow step instead of treating the whole grid as one row.
    const perRow = list.filter((node) => node.offsetTop === first.offsetTop).length;
    return perRow > 1 && perRow < 40 ? perRow : 10;
  };
  const onKeyDown = (event) => {
    if (event.target?.getAttribute?.('role') !== 'radio') return;
    const total = options.length;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns(), ArrowDown: columns() }[event.key];
    let next = null;
    if (step !== undefined) next = Math.max(0, Math.min(total - 1, activeIndex + step));
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = total - 1;
    if (next === null || total === 0) return;
    event.preventDefault();
    setActiveIndex(next);
    nodes.current[next]?.focus();
  };
  return (
    <div className="dts-emojis" role="radiogroup" aria-label={name} onKeyDown={onKeyDown}>
      {options.map((glyph, index) => (
        <button
          key={glyph === '' ? ':none:' : glyph}
          ref={(node) => { nodes.current[index] = node; }}
          type="button"
          role="radio"
          aria-checked={value === glyph}
          tabIndex={activeIndex === index ? 0 : -1}
          className={cx('dts-emojis__item', value === glyph && 'is-active')}
          title={glyph === '' ? t('topic.noIcon') : known.has(glyph) ? undefined : t('topic.currentIcon')}
          onClick={() => { setActiveIndex(index); onChange(glyph); }}
        >
          {glyph === '' ? <span className="dts-dash" aria-hidden="true">-</span> : glyph}
        </button>
      ))}
    </div>
  );
}

function SessionPicker({ rows, selected, onToggle, onSelectAll, query, onQuery }) {
  const [needle, setNeedle] = React.useState('');
  const text = (query ?? needle).trim().toLowerCase();
  // The picker is already scoped to one workspace, so the trailing label names each row's
  // current group — the one fact that differs inside the list and that attaching will change.
  const matches = text
    ? rows.filter((row) => `${row.title} ${row.workspaceTitle ?? ''} ${row.topicName ?? ''}`.toLowerCase().includes(text))
    : rows;
  return (
    <div className="dts-picker">
      <TextInput value={needle} placeholder={t('search.placeholder')} onChange={(value) => { setNeedle(value); onQuery?.(value); }} />
      <div className="dts-picker__bar">
        <span className="dts-picker__count">{t('topic.selectedCount', { n: selected.size })}</span>
        <button type="button" className="dts-linkbtn" onClick={() => onSelectAll(matches.map((row) => row.id))}>
          {selected.size === 0 ? t('action.selectAll') : t('action.clearSelection')}
        </button>
      </div>
      <div className="dts-picker__list">
        {matches.length === 0 ? <div className="dts-picker__empty">{t('topic.noSessions')}</div> : null}
        {matches.map((row) => (
          <div
            key={row.id}
            className={cx('dts-picker__row', selected.has(row.id) && 'is-on')}
            onClick={() => onToggle(row.id)}
          >
            {/* The checkbox is its own label (see the ack row in results.jsx): nesting it in
                another <label> is invalid and can toggle twice in some browsers. */}
            <span onClick={(event) => event.stopPropagation()}>
              <Checkbox checked={selected.has(row.id)} onChange={() => onToggle(row.id)} label={row.title} />
            </span>
            <span className="dts-picker__title" title={row.title}>
              {row.title}
            </span>
            <span className="dts-picker__group">{row.topicName}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Create a topic; optionally attach existing sessions in the same request. The workspace is
 * chosen here when the caller could not resolve one, so the flow never dead-ends on a
 * greyed-out control.
 */
export function CreateTopicDialog({ workspaces = [], workspaceId, rowsFor, topicsFor, emojis, onSubmit, onClose }) {
  const [name, setName] = React.useState('');
  const [nameTouched, setNameTouched] = React.useState(false);
  const [chosen, setChosen] = React.useState(workspaceId ?? (workspaces.length === 1 ? workspaces[0].workspaceId : null));
  const [emojiTouched, setEmojiTouched] = React.useState(false);
  const [emoji, setEmoji] = React.useState(() => nextUnusedEmoji(emojis, chosen ? topicsFor?.(chosen) : []));
  const [selected, setSelected] = React.useState(() => new Set());
  const [error, setError] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  // State updates flush after the event; a second Enter/click in the same tick would still
  // observe `busy === false`. The ref is the synchronous submit gate.
  const busyRef = React.useRef(false);
  const close = () => {
    if (!busyRef.current) onClose();
  };
  const rows = chosen ? (rowsFor?.(chosen) ?? []) : [];
  // The sidecar caps one write at BATCH_LIMIT session ids; enforce the same cap here so the
  // dialog cannot assemble a request the host will reject with `batch-too-large`.
  const overLimit = selected.size > BATCH_LIMIT;
  // The create button greys out on a bad name; the hint explains why instead of leaving the
  // user guessing.
  const problem = nameProblem({ name, workspaceId: chosen, topicsFor, ignoreId: null });
  const problemLabel = problemText(problem);
  const nameInvalid = Boolean(problem) && (problem !== 'empty' || nameTouched);

  const toggle = (id) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = async () => {
    if (busyRef.current) return;
    const trimmed = name.trim();
    if (!chosen) {
      setError(t('topic.pickWorkspace'));
      return;
    }
    if (problem) {
      setError(problemLabel);
      return;
    }
    if (overLimit) {
      setError(t('batch.limit'));
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      await onSubmit({ workspaceId: chosen, name: trimmed, emoji, sessionIds: [...selected] });
      onClose();
    } catch (caught) {
      busyRef.current = false;
      setBusy(false);
      setError(caught?.code === 'topic-name-taken' ? t('topic.nameTaken') : caught?.message ?? String(caught));
    }
  };

  return (
    <Dialog
      title={t('topic.new')}
      description={t('topic.createDescription')}
      className="dts-dialog--settings"
      onClose={close}
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>{t('action.cancel')}</Button>
          <Button variant="primary" disabled={busy || Boolean(problem) || !chosen || overLimit} onClick={submit}>
            {busy ? t('state.loading') : t('action.create')}
          </Button>
        </>
      }
    >
      <div className="dts-field">
        <span className="dts-field__label">{t('section.workspaces')}</span>
        {workspaces.length > 1 ? (
          <div className="dts-select">
            <select
              value={chosen ?? ''}
              aria-label={t('section.workspaces')}
              onChange={(event) => {
                const next = event.target.value || null;
                setChosen(next);
                setSelected(new Set());
                setError(null);
                if (!emojiTouched) setEmoji(nextUnusedEmoji(emojis, next ? topicsFor?.(next) : []));
              }}
            >
              {chosen ? null : <option value="" disabled>{t('topic.pickWorkspace')}</option>}
              {workspaces.map((workspace) => (
                <option key={workspace.workspaceId} value={workspace.workspaceId} title={workspace.path}>
                  {workspace.title}
                </option>
              ))}
            </select>
            <Icon name="chevronDown" className="dts-select__caret" size={14} />
          </div>
        ) : (
          <span className="dts-settings-value" title={workspaces.find((workspace) => workspace.workspaceId === chosen)?.path ?? ''}>
            {chosen ? workspaces.find((workspace) => workspace.workspaceId === chosen)?.title ?? '' : ''}
          </span>
        )}
      </div>
      <label className="dts-field">
        <span className="dts-field__label">{t('topic.name')}</span>
        <TextInput
          autoFocus
          value={name}
          onChange={(value) => { setName(value); setError(null); }}
          placeholder={t('topic.namePlaceholder')}
          maxLength={40}
          onEnter={submit}
          onBlur={() => setNameTouched(true)}
          invalid={nameInvalid}
        />
        {nameInvalid ? <span className="dts-field__hint is-error">{problemLabel}</span> : null}
      </label>
      <div className="dts-field">
        <span className="dts-field__label">{t('topic.icon')}</span>
        <EmojiPicker emojis={glyphList(emojis)} value={emoji} onChange={(glyph) => { setEmoji(glyph); setEmojiTouched(true); }} name={t('topic.icon')} />
      </div>
      {chosen && rows.length > 0 ? (
        <div className="dts-field">
          <span className="dts-field__label">{t('topic.attach')}</span>
          <span className="dts-field__hint">{t('topic.attachHint', { name: name.trim() || t('topic.new') })}</span>
          <SessionPicker
            rows={rows}
            selected={selected}
            onToggle={toggle}
            onSelectAll={(ids) => setSelected(selected.size === 0 ? new Set(ids) : new Set())}
          />
          {overLimit ? <span className="dts-field__hint is-error">{t('batch.limit')}</span> : null}
        </div>
      ) : null}
      {chosen && rows.length === 0 ? <p className="dts-dialog__hint">{t('topic.noSessions')}</p> : null}
      {error ? <p className="dts-error">{error}</p> : null}
    </Dialog>
  );
}

export function EditTopicDialog({ topic, workspaceId, topicsFor, emojis, onSubmit, onDelete, onClose }) {
  const [name, setName] = React.useState(topic.name);
  const [emoji, setEmoji] = React.useState(topic.emoji ?? '');
  const [error, setError] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  // A save can resolve after this dialog is gone; the late `onClose()` used to close whatever
  // dialog replaced it (notably the delete confirmation opened from this one).
  const aliveRef = React.useRef(true);
  React.useEffect(() => () => { aliveRef.current = false; }, []);
  const close = () => {
    if (!busyRef.current) onClose();
  };
  const dirty = name.trim() !== topic.name || emoji !== topic.emoji;
  const problem = nameProblem({ name, workspaceId, topicsFor, ignoreId: topic.id });
  const problemLabel = problemText(problem);

  const submit = async () => {
    if (busyRef.current) return;
    if (problem) {
      setError(problemLabel);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      await onSubmit({ name: name.trim(), emoji });
      if (aliveRef.current) onClose();
    } catch (caught) {
      busyRef.current = false;
      setBusy(false);
      setError(caught?.code === 'topic-name-taken' ? t('topic.nameTaken') : caught?.message ?? String(caught));
    }
  };

  return (
    <Dialog
      title={t('topic.rename')}
      onClose={close}
      width={380}
      footer={
        <>
          {onDelete ? (
            <Button variant="danger-ghost" disabled={busy} onClick={() => onDelete(topic)}>
              {t('topic.delete')}
            </Button>
          ) : null}
          <span className="dts-spacer" />
          <Button onClick={close}>{t('action.cancel')}</Button>
          <Button variant="primary" disabled={busy || !dirty || Boolean(problem)} onClick={submit}>
            {t('action.save')}
          </Button>
        </>
      }
    >
      <label className="dts-field">
        <span className="dts-field__label">{t('topic.name')}</span>
        <TextInput autoFocus value={name} onChange={setName} maxLength={40} onEnter={submit} invalid={Boolean(problem)} />
        {problem ? <span className="dts-field__hint is-error">{problemLabel}</span> : null}
      </label>
      <div className="dts-field">
        <span className="dts-field__label">{t('topic.icon')}</span>
        <EmojiPicker emojis={glyphList(emojis)} value={emoji} onChange={setEmoji} name={t('topic.icon')} />
      </div>
      {error ? <p className="dts-error">{error}</p> : null}
    </Dialog>
  );
}

export function DeleteTopicDialog({ topic, count, onConfirm, onClose }) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const busyRef = React.useRef(false);
  const close = () => {
    if (!busyRef.current) onClose();
  };
  const confirm = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (caught) {
      setError(caught?.message ?? String(caught));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={t('topic.deleteConfirm', { name: topic.name })}
      onClose={close}
      width={380}
      footer={
        <>
          <Button onClick={close} disabled={busy}>{t('action.cancel')}</Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={confirm}
          >
            {t('action.delete')}
          </Button>
        </>
      }
    >
      <p className="dts-dialog__text">{t('topic.deleteBody', { n: count })}</p>
      {error ? <p className="dts-error">{error}</p> : null}
    </Dialog>
  );
}

/** Rename a workspace (native menu parity: one field, duplicate names blocked in place). */
export function RenameWorkspaceDialog({ workspace, workspaces = [], onSubmit, onClose }) {
  const [title, setTitle] = React.useState(workspace.title ?? '');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const busyRef = React.useRef(false);
  const trimmed = title.trim();
  const duplicate = trimmed !== '' && workspaces.some((entry) => entry.workspaceId !== workspace.workspaceId && entry.title === trimmed);
  const blocked = !trimmed || trimmed === workspace.title || duplicate;
  const close = () => {
    if (!busyRef.current) onClose();
  };
  const commit = async () => {
    if (busyRef.current || blocked) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await onSubmit(trimmed);
      onClose();
    } catch (caught) {
      busyRef.current = false;
      setBusy(false);
      setError(caught?.message ?? String(caught));
    }
  };
  return (
    <Dialog
      title={t('workspace.renameTitle')}
      onClose={close}
      width={400}
      footer={
        <>
          <Button onClick={close}>{t('action.cancel')}</Button>
          <Button variant="primary" disabled={busy || blocked} onClick={commit}>
            {t('action.rename')}
          </Button>
        </>
      }
    >
      <label className="dts-field">
        <span className="dts-field__label">{t('workspace.name')}</span>
        <TextInput
          autoFocus
          value={title}
          onChange={(value) => { setTitle(value); setError(null); }}
          onEnter={commit}
          invalid={duplicate}
          maxLength={200}
          aria-label={t('workspace.name')}
        />
        {duplicate ? <span className="dts-field__hint is-error">{t('workspace.renameConflict', { name: trimmed })}</span> : null}
      </label>
      {error ? <p className="dts-error">{error}</p> : null}
    </Dialog>
  );
}

/** Remove a workspace from the host list; the folder and session logs stay on disk. */
export function DeleteWorkspaceDialog({ workspace, onConfirm, onClose }) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const busyRef = React.useRef(false);
  const close = () => {
    if (!busyRef.current) onClose();
  };
  const confirm = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (caught) {
      busyRef.current = false;
      setBusy(false);
      setError(caught?.message ?? String(caught));
    }
  };
  return (
    <Dialog
      title={t('workspace.deleteTitle')}
      description={t('workspace.deleteBody', { name: workspace.title })}
      onClose={close}
      width={420}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={close}>{t('action.cancel')}</Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={confirm}
          >
            {busy ? t('workspace.deleting') : t('workspace.deleteTitle')}
          </Button>
        </>
      }
    >
      {error ? <p className="dts-error">{error}</p> : null}
    </Dialog>
  );
}

/** Rename a session the way the native row menu does: one text field, Enter commits. */
export function RenameSessionDialog({ row, onSubmit, onClose }) {
  const [title, setTitle] = React.useState(row.title ?? '');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const busyRef = React.useRef(false);
  const trimmed = title.trim();
  const close = () => {
    if (!busyRef.current) onClose();
  };
  const commit = async () => {
    if (busyRef.current) return;
    if (!trimmed || trimmed === row.title) {
      close();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      await onSubmit(trimmed);
      onClose();
    } catch (caught) {
      busyRef.current = false;
      setBusy(false);
      setError(caught?.message ?? String(caught));
    }
  };
  return (
    <Dialog
      title={t('session.rename')}
      onClose={close}
      width={400}
      footer={
        <>
          <Button onClick={close} disabled={busy}>{t('action.cancel')}</Button>
          <Button variant="primary" disabled={busy || !trimmed} onClick={commit}>
            {t('action.save')}
          </Button>
        </>
      }
    >
      <label className="dts-field">
        <span className="dts-field__label">{t('session.title')}</span>
        <TextInput autoFocus value={title} onChange={setTitle} maxLength={120} onEnter={commit} />
      </label>
      {error ? <p className="dts-error">{error}</p> : null}
    </Dialog>
  );
}

/** Move one or many sessions into a topic (the default group included) or into a brand-new one. */
export function MoveToTopicDialog({ count, ids = [], workspaceId = null, topics, topicsFor, emojis, onMove, onCreate, onClose }) {
  const [creating, setCreating] = React.useState(false);
  const [name, setName] = React.useState('');
  const [emoji, setEmoji] = React.useState(() => nextUnusedEmoji(emojis, topics));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const busyRef = React.useRef(false);
  // Same rules (and the same source) as the create dialog: the new name has to be unique in
  // this workspace. `topics` is the precomputed list for callers that already have it.
  const problem = nameProblem({ name, workspaceId, topicsFor: topicsFor ?? (() => topics), ignoreId: null });
  const problemLabel = problemText(problem);
  const close = () => {
    if (!busyRef.current) onClose();
  };
  const backToTopics = () => {
    if (!busyRef.current) setCreating(false);
  };

  const run = async (topicId) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await onMove(topicId);
      onClose();
    } catch (caught) {
      busyRef.current = false;
      setBusy(false);
      setError(caught?.message ?? String(caught));
    }
  };

  const create = async () => {
    if (busyRef.current) return;
    if (problem) {
      setError(problemLabel);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      // Create the group with the sessions in the same write. The old create-then-assign
      // pair could leave an empty group behind when the second request failed, and the retry
      // then hit a duplicate name.
      await onCreate({ name: name.trim(), emoji, sessionIds: ids });
      onClose();
    } catch (caught) {
      busyRef.current = false;
      setBusy(false);
      setError(caught?.code === 'topic-name-taken' ? t('topic.nameTaken') : caught?.message ?? String(caught));
    }
  };

  if (creating) {
    return (
      <Dialog
        title={t('topic.moveHere', { n: count })}
        onClose={backToTopics}
        width={380}
        footer={
          <>
            <Button onClick={backToTopics} disabled={busy}>{t('action.cancel')}</Button>
            <Button
              variant="primary"
              disabled={busy || Boolean(problem)}
              onClick={create}
            >
              {t('action.create')}
            </Button>
          </>
        }
      >
        <label className="dts-field">
          <span className="dts-field__label">{t('topic.name')}</span>
          <TextInput autoFocus value={name} onChange={setName} maxLength={40} invalid={Boolean(problem)} />
          {problem ? <span className="dts-field__hint is-error">{problemLabel}</span> : null}
        </label>
        <EmojiPicker emojis={glyphList(emojis)} value={emoji} onChange={setEmoji} name={t('topic.icon')} />
        {error ? <p className="dts-error">{error}</p> : null}
      </Dialog>
    );
  }

  return (
    <Dialog
      title={t('picker.topic', { n: count })}
      onClose={close}
      width={380}
      footer={
        <>
          <Button onClick={close}>{t('action.cancel')}</Button>
          <Button onClick={() => setCreating(true)} disabled={busy}>{t('topic.moveHere')}</Button>
        </>
      }
    >
      <div className="dts-list">
        {topics.length === 0 ? <div className="dts-list__empty">{t('topic.emptyHere')}</div> : null}
        {topics.map((topic) => (
          <button key={topic.id} type="button" className="dts-list__item" onClick={() => run(topic.id)} disabled={busy}>
            <TopicMark emoji={topic.emoji} />
            <span className="dts-list__label">{topic.name}</span>
            <span className="dts-list__count">{topic.count ?? ''}</span>
          </button>
        ))}
      </div>
      {error ? <p className="dts-error">{error}</p> : null}
    </Dialog>
  );
}

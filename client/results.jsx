/**
 * Result and confirmation surfaces for bulk work.
 *
 * Both are honest about partial failure: archiving and deleting run one session at a time,
 * so the dialogs list what happened per id and re-offer only the ids that did not succeed.
 * The delete dialog additionally refuses to arm until the host preview comes back and the
 * user acknowledges that the artifacts are gone for good.
 */
import * as React from 'react';
import { cx, Dialog, Button, Checkbox, Icon } from './widgets.jsx';
import { api, ApiError } from './api.js';
import { mergeDeleteOutcomes } from './delete-results.js';
import { formatBytes } from './time.js';
import { t } from './i18n.js';

/**
 * Host delete diagnostics are stable codes; the message text is host-localized (currently
 * Chinese). Translate the codes the panel knows, and keep the host text only as a fallback for
 * a code a newer host introduced.
 */
const DELETE_CODE_TEXT = {
  'bad-id': 'delete.code.badId',
  'root-unavailable': 'delete.code.rootUnavailable',
  running: 'delete.code.running',
  'not-verified': 'delete.code.notVerified',
  'not-found': 'delete.code.notFound',
  subagent: 'delete.code.subagent',
  'orphan-subagent': 'delete.code.orphanSubagent',
  locked: 'delete.code.locked',
  'stop-failed': 'delete.code.stopFailed',
  'detach-failed': 'delete.code.detachFailed',
  'delete-incomplete': 'delete.code.deleteIncomplete',
  'subagents-failed': 'delete.code.subagentsFailed',
  'writer-held': 'delete.code.writerHeld',
  'release-timeout': 'delete.code.releaseTimeout',
  'delete-unsupported': 'delete.code.deleteUnsupported',
  'host-delete-failed': 'delete.code.hostDeleteFailed',
  'delete-unavailable': 'delete.code.deleteUnavailable',
};

function deleteDetail(code, fallback) {
  const key = DELETE_CODE_TEXT[code];
  return key ? t(key) : fallback;
}

function ItemList({ entries, emptyText }) {
  if (entries.length === 0) return <div className="dts-result__empty">{emptyText}</div>;
  return (
    <ul className="dts-result__list">
      {entries.map((entry) => (
        <li key={entry.id} className={cx('dts-result__item', `is-${entry.tone ?? 'plain'}`)}>
          <span className="dts-result__label" title={entry.id}>
            {entry.label ?? entry.id}
          </span>
          <span className="dts-result__detail">{entry.detail}</span>
        </li>
      ))}
    </ul>
  );
}

// Only the items actually shown by a result or preview need a title lookup.
function sessionLabel(byId, id) {
  const session = byId?.[id];
  return session?.displayTitle || session?.title || id;
}

function describeEntry(entry, byId) {
  // `needsStop` is a bare id list; `failed` carries an error. Both must resolve to a label.
  const id = typeof entry === 'string' ? entry : entry?.id;
  const label = (typeof entry === 'string' ? null : entry?.label) ?? sessionLabel(byId, id);
  return { id, label };
}

/** Bulk archive/unarchive outcome, including the "stop the running ones" proposal. */
export function BatchResultDialog({ outcome, byId, busy, progress, onClose, onRetryFailed, onStopRunning }) {
  const failed = (outcome?.failed ?? []).map((entry) => ({ ...describeEntry(entry, byId), detail: entry.error, tone: 'bad' }));
  const stopped = (outcome?.needsStop ?? []).map((entry) => ({ ...describeEntry(entry, byId), detail: t('delete.runningNote'), tone: 'warn' }));
  const ok = (outcome?.ok ?? []).map((id) => ({ id, label: sessionLabel(byId, id), detail: t('result.ok', { n: 1 }), tone: 'good' }));
  // Closing while a retry is running would hide the only per-item report; the request keeps
  // going and can even reopen the dialog through `finishBatch` when it fails again.
  const close = () => {
    if (!busy) onClose();
  };
  return (
    <Dialog
      title={t('result.title')}
      onClose={close}
      width={440}
      footer={
        <>
          {stopped.length > 0 ? (
            <Button variant="primary" disabled={busy} onClick={onStopRunning}>
              {t('batch.stopAndArchive')} ({stopped.length})
            </Button>
          ) : null}
          {failed.length > 0 ? (
            <Button disabled={busy} onClick={onRetryFailed}>
              {t('action.retry')} ({failed.length})
            </Button>
          ) : null}
          <span className="dts-spacer" />
          <Button variant="ghost" disabled={busy} onClick={close}>
            {t('action.done')}
          </Button>
        </>
      }
    >
      <p className="dts-result__summary">
        {t('result.ok', { n: ok.length })} · {t('result.failed', { n: failed.length })}
        {stopped.length > 0 ? ` · ${t('batch.runningTitle', { n: stopped.length })}` : ''}
      </p>
      {progress ? <p className="dts-result__progress">{progress}</p> : null}
      {outcome?.limited ? <p className="dts-error">{t('batch.limit')}</p> : null}
      {stopped.length > 0 ? <p className="dts-dialog__hint">{t('batch.runningBody')}</p> : null}
      <ItemList entries={[...stopped, ...failed, ...ok]} emptyText={t('result.none')} />
    </Dialog>
  );
}

/**
 * Permanent delete: preview from the host, explicit acknowledgement, then per-item results.
 * The confirm button stays armed only while the preview reported something deletable.
 */
export function DeleteSessionsDialog({ ids, byId, schedules = null, onClose, onDone }) {
  const [phase, setPhase] = React.useState('preview');
  const [preview, setPreview] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [ack, setAck] = React.useState(false);
  const [outcome, setOutcome] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const ackId = React.useId();
  // Closing mid-delete would hide the only per-item report while the writes keep going.
  const close = () => {
    if (!busy) onClose();
  };

  const load = React.useCallback(async () => {
    setPhase('preview');
    setError(null);
    // A fresh preview is a fresh decision: the acknowledgement was given for the list that was
    // on screen, and a recheck exists precisely because that list may have changed.
    setAck(false);
    try {
      setPreview(await api.deletePreview(ids, { timeoutMs: 30_000 }));
      setPhase('ready');
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
      setPhase('failed');
    }
  }, [ids]);

  React.useEffect(() => {
    load();
  }, [load]);

  const deletable = (preview?.items ?? []).filter((item) => !item.blockers.some((blocker) => blocker.severity === 'hard'));
  const blocked = (preview?.items ?? []).filter((item) => item.blockers.some((blocker) => blocker.severity === 'hard'));
  // Permanently deleting a session removes its artifacts, but the host's scheduled tasks are a
  // separate record: they are only stopped by archiving, so they keep firing at a session that
  // no longer exists. Nothing on this side can cancel them, so the dialog says so before the
  // acknowledgement instead of leaving the user to discover it on the next occurrence.
  // The panel hands over `schedule.indexSchedules`' `Map`; tolerate an object too.
  const taskCount = (id) => {
    const entry = typeof schedules?.get === 'function' ? schedules.get(id) : schedules?.[id];
    return Array.isArray(entry) ? entry.length : 0;
  };
  const scheduled = ids.reduce((sum, id) => sum + taskCount(id), 0);

  const execute = async (subset) => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.deleteExecute({ sessionIds: subset, confirm: true }, { timeoutMs: 120_000 });
      const merged = mergeDeleteOutcomes(outcome, result);
      setOutcome(merged);
      setPhase('result');
      onDone(merged);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Re-read the preview, then execute.
   *
   * The acknowledgement belongs to the list on screen. Between that read and the execute an
   * idle session can start a turn — and a running session is only a *soft* blocker, so the host
   * would stop it and delete it (a turn the user never agreed to interrupt, which the summary
   * they read said had 0 running). One extra round trip turns that into a re-confirmation
   * instead of a silent kill; a preview that merely shrank (a session already gone, a new hard
   * blocker) needs no new decision — the host re-checks every item at execute anyway.
   */
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const latest = await api.deletePreview(ids, { timeoutMs: 30_000 });
      const wasRunning = new Set((preview?.items ?? []).filter((item) => item.running).map((item) => item.sessionId));
      const started = (latest?.items ?? []).filter((item) => item.running && !wasRunning.has(item.sessionId));
      setPreview(latest);
      if (started.length > 0) {
        setAck(false);
        setError(t('delete.runningDrift', { n: started.length }));
        return;
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
      return;
    } finally {
      setBusy(false);
    }
    await execute(deletable.map((item) => item.sessionId));
  };

  const label = (id) => sessionLabel(byId, id);

  if (phase === 'result' && outcome) {
    const entries = outcome.items.map((item) => ({
      id: item.sessionId,
      label: label(item.sessionId),
      tone: item.status === 'deleted' ? 'good' : item.status === 'skipped' ? 'warn' : 'bad',
      detail: item.status === 'deleted'
        ? `${t('result.ok', { n: 1 })}${item.subagentsRemoved?.length ? ` · ${t('delete.subagentCount', { n: item.subagentsRemoved.length })}` : ''}`
        : deleteDetail(item.code, item.error),
    }));
    // A `failed` item is retried by id; a `partial` parent is already gone, so the only thing
    // left to act on is the children that survived it (`subagentsFailed`). Without those ids the
    // surviving artifacts had no path back into the delete flow at all.
    const retryIds = [...new Set(outcome.items.flatMap((item) => {
      if (item.status === 'failed') return [item.sessionId];
      if (item.status === 'partial') return item.subagentsFailed ?? [];
      return [];
    }))];
    return (
      <Dialog
        title={t('delete.title', { n: ids.length })}
        onClose={close}
        width={460}
        footer={
          <>
            {retryIds.length > 0 ? (
              <Button disabled={busy} onClick={() => execute(retryIds)}>
                {t('action.retry')} ({retryIds.length})
              </Button>
            ) : null}
            <span className="dts-spacer" />
            <Button variant="primary" disabled={busy} onClick={close}>
              {t('action.done')}
            </Button>
          </>
        }
      >
        <p className="dts-result__summary">
          {t('delete.results', { ok: outcome.summary.deleted, skipped: outcome.summary.skipped, failed: outcome.summary.failed })}
        </p>
        {outcome.summary.partial > 0 ? (
          <p className="dts-result__summary">{t('delete.resultsPartial', { n: outcome.summary.partial })}</p>
        ) : null}
        {outcome.assignmentCleanup?.failed ? (
          <p className="dts-error">{t('delete.cleanupFailed', { error: outcome.assignmentCleanup.error })}</p>
        ) : null}
        {/* A retry runs from this phase. Without this line its failure only re-enabled the
            button, so the user saw no reason why the same items were still there. */}
        {error ? <p className="dts-error">{error}</p> : null}
        <ItemList entries={entries} emptyText={t('result.none')} />
      </Dialog>
    );
  }

  return (
    <Dialog
      title={t('delete.title', { n: ids.length })}
      onClose={close}
      width={460}
      footer={
        <>
          {phase === 'failed' ? <Button onClick={load} disabled={busy}>{t('menu.reload')}</Button> : null}
          {phase === 'ready' && blocked.length > 0 ? (
            <Button onClick={load} disabled={busy}>{t('delete.recheck')}</Button>
          ) : null}
          <span className="dts-spacer" />
          <Button onClick={close} disabled={busy}>
            {t('action.cancel')}
          </Button>
          <Button variant="danger" disabled={busy || phase !== 'ready' || !ack || deletable.length === 0} onClick={confirm}>
            {busy ? t('state.loading') : t('delete.confirmButton')}
          </Button>
        </>
      }
    >
      {phase === 'preview' ? <p className="dts-dialog__hint">{t('state.loading')}</p> : null}
      {error ? <p className="dts-error">{error}</p> : null}
      {phase === 'ready' ? (
        <>
          <p className="dts-result__summary">
            {t('delete.summary', { n: deletable.length, size: formatBytes(preview.bytes), running: preview.running, subagents: preview.subagents })}
          </p>
          <p className="dts-warning">
            <Icon name="warning" />
            <span>{t('delete.warning')}</span>
          </p>
          {scheduled > 0 ? (
            <p className="dts-warning">
              <Icon name="clock" />
              <span>{t('delete.scheduleWarning', { n: scheduled })}</span>
            </p>
          ) : null}
          {blocked.length > 0 ? (
            <>
              <p className="dts-dialog__hint">{t('delete.blocked', { n: blocked.length })}</p>
              <ItemList
                entries={blocked.map((item) => ({
                  id: item.sessionId,
                  label: label(item.sessionId),
                  tone: 'warn',
                  detail: item.blockers.map((blocker) => deleteDetail(blocker.code, blocker.message)).join('; '),
                }))}
              />
            </>
          ) : null}
          <div className={cx('dts-ack', ack && 'is-on')}>
            {/* The checkbox is its own label; wrapping it in a second <label> is invalid
                markup and can toggle it twice in some browsers. */}
            <Checkbox checked={ack} onChange={setAck} label={t('delete.ack')} id={ackId} />
            <label htmlFor={ackId}>{t('delete.ack')}</label>
          </div>
        </>
      ) : null}
    </Dialog>
  );
}

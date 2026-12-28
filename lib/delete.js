/**
 * Permanent session deletion.
 *
 * DSH 0.4 owns deletion; the plugin releases a live session's write handle in this process
 * and retries once, because the host's own stop pass does not dispose the Web session
 * controller's Agent. Only the legacy fallback directly removes session artifacts on disk.
 * It is deliberately conservative:
 *   - ids are validated, then resolved by header identity (not by name alone);
 *   - every path is re-verified against the realpath of `<DSH_HOME>/sessions` before `rm`;
 *   - a live session is only removed after its agent has actually stopped;
 *   - `preview` runs before `execute`, and a partial failure never rolls back a success.
 */
import { lstat } from 'node:fs/promises';
import {
  isSafeSessionId,
  resolveSessionsRoot,
  scanSessionIndex,
  descendantsOf,
  verifySessionDir,
  hasWriteLease,
  directorySize,
  removeVerifiedDir,
  isSubagentHeader,
  sweepTrash,
} from './session-files.js';

const STOP_WAIT_MS = 3000;
/**
 * How quiet a session directory must be before its artifacts may be removed.
 *
 * `hasWriteLease` is an mtime heuristic, not a lock, so the window is narrowed when the host
 * can positively say the session is idle: three seconds still catches "a line was written a
 * moment ago", while a composition without the agent registry keeps the conservative fifteen.
 */
const LEASE_QUIET_IDLE_MS = 3_000;
const LEASE_QUIET_UNKNOWN_MS = 15_000;
const leaseQuietMs = (status) => (status === 'idle' ? LEASE_QUIET_IDLE_MS : LEASE_QUIET_UNKNOWN_MS);

/**
 * How long a released writer gets to drain before the host deletion is retried.
 * `session/disposed` closes the JSONL writer fire-and-forget, so the reservation the host
 * failed to take a moment ago can be free a few milliseconds later. A large log takes longer;
 * the last delay brings the total wait to about 1.9 seconds.
 */
const RELEASE_RETRY_DELAYS_MS = [60, 120, 240, 480, 960];

/** Host deletion failures are class names; the panel localizes the codes they map to. */
const HOST_DELETE_FAILURES = {
  SessionAlreadyOwnedError: {
    code: 'writer-held',
    message: '会话仍被写入句柄占用:它可能仍在另一个 DSH 窗口中打开,请关闭那个窗口后重试',
  },
  WorkspaceSessionReleaseTimeoutError: {
    code: 'release-timeout',
    message: '会话的工作未能在限定时间内停止,请稍后重试',
  },
  WorkspaceSessionDeleteOriginError: {
    code: 'subagent',
    message: '这是子智能体会话,请删除其主会话(会级联清理)',
  },
  WorkspaceSessionDeleteUnsupportedError: {
    code: 'delete-unsupported',
    message: '当前 DSH 的会话存储不支持永久删除',
  },
  WorkspaceSessionDeleteFailedError: {
    code: 'host-delete-failed',
    message: '宿主删除会话失败,数据可能未完全移除,请重试',
  },
};

const isWriteOwnedError = (error) => error?.name === 'SessionAlreadyOwnedError';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function optionalService(ctx, name) {
  try {
    return ctx?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

function lookupAgent(ctx, sessionId) {
  const registry = optionalService(ctx, 'agents');
  if (!registry || typeof registry.get !== 'function') return { registry, agent: null, probed: false };
  try {
    return { registry, agent: registry.get(sessionId) ?? null, probed: true };
  } catch {
    // A registry that is mounted but not initialized must read as "unknown", not as
    // "no running agent": the caller then keeps the conservative 15 s lease window.
    return { registry, agent: null, probed: false };
  }
}

/** Live status when the host exposes the agent registry; `null` when it cannot be known. */
export function liveStatus(ctx, sessionId) {
  const { agent, probed } = lookupAgent(ctx, sessionId);
  if (!probed) return null;
  if (!agent) return 'idle';
  return agent.status === 'running' ? 'running' : 'idle';
}

/**
 * Cancels a running turn the way the stop button does, then waits for the agent to leave
 * `running`. Returns a note describing what happened; never throws for a missing service.
 */
export async function stopLiveSession(ctx, sessionId) {
  const notes = [];
  const { agent } = lookupAgent(ctx, sessionId);
  if (agent && agent.status === 'running') {
    if (typeof agent.cancel === 'function') {
      try {
        await agent.cancel({ kind: 'user' });
        notes.push('agent.cancel');
      } catch (error) {
        notes.push(`agent.cancel 失败: ${error?.message || error}`);
      }
    } else {
      notes.push('运行中的 agent 不支持取消');
    }
    const deadline = Date.now() + STOP_WAIT_MS;
    while (Date.now() < deadline && agent.status === 'running') await sleep(80);
    if (agent.status === 'running') return { stopped: false, notes };
    notes.push('已停止');
  } else if (agent) {
    notes.push('未在运行');
  } else {
    notes.push('host 无活跃 agent');
  }
  return { stopped: true, notes };
}

/**
 * Flushes and detaches a live store entry before its log is removed. This also covers
 * sessions that are open in a tab but idle; a later flush would otherwise recreate the
 * directory. Cold sessions simply have no store entry.
 */
async function detachSessionStore(ctx, sessionId) {
  const notes = [];
  const sessions = optionalService(ctx, 'sessions');
  let entered;
  try {
    entered = sessions?.store?.get?.(sessionId);
  } catch (error) {
    return { ok: false, notes: [`session store 查询失败: ${error?.message || error}`] };
  }
  if (!entered) return { ok: true, notes };
  // The host's `session/disposed` handler closes the JSONL writer fire-and-forget, and `close`
  // drains pending writes. When the entry exposes the writer (or itself) as `close`, await that
  // before the directory is touched, so a buffered write cannot recreate it afterwards.
  const closeWriter = async () => {
    const target = typeof entered.writer?.close === 'function' ? entered.writer : entered;
    if (typeof target?.close !== 'function') return;
    try {
      await target.close();
      notes.push('已关闭 session writer');
    } catch (error) {
      notes.push(`关闭 session writer 失败: ${error?.message || error}`);
    }
  };
  if (entered.session && typeof sessions?.flush === 'function') {
    try {
      await sessions.flush(entered.session);
      notes.push('已 flush session');
    } catch (error) {
      notes.push(`session flush 失败: ${error?.message || error}`);
    }
  }
  try {
    if (typeof entered.detach === 'function') {
      await entered.detach();
      await closeWriter();
      notes.push('已从 session store detach');
      return { ok: true, notes };
    }
    if (typeof sessions?.store?.delete === 'function') {
      // The fallback drops the map entry without a disposed event, so this is the only chance to
      // let a pending write drain before the directory is removed.
      await closeWriter();
      const removed = await sessions.store.delete(sessionId);
      if (removed === false) {
        notes.push('session store 未移除会话');
        return { ok: false, notes };
      }
      notes.push('已从 session store 移除');
      return { ok: true, notes };
    }
    // A host build that exposes no detach/delete API cannot be probed further. Proceeding is
    // the old best-effort behavior: blocking here would make every delete impossible on that
    // composition, while an explicit detach failure below still aborts the removal.
    notes.push('session store 条目没有 detach 接口');
    return { ok: true, notes };
  } catch (error) {
    notes.push(`session detach 失败: ${error?.message || error}`);
    return { ok: false, notes };
  }
}

/** The live store entry for one session, without letting a half-initialized service throw. */
function liveStoreEntry(ctx, sessionId) {
  try {
    const store = optionalService(ctx, 'sessions')?.store;
    return typeof store?.get === 'function' ? store.get(sessionId) ?? null : null;
  } catch {
    return null;
  }
}

/**
 * The ids one host deletion can cascade through: the root, its stored descendants, and every
 * session that is live in this process whose `parentSession` chain reaches the root. A child
 * that was announced but has not materialized yet has no stored header to scan, so the live
 * list is the only place it appears — and it still owns a writer the host cannot reserve.
 */
function cascadeIds(ctx, index, rootId) {
  const ids = new Set([rootId, ...descendantsOf(index, rootId).map((child) => child.id)]);
  let live = [];
  try {
    const sessions = optionalService(ctx, 'sessions');
    live = typeof sessions?.list === 'function' ? sessions.list() : [];
  } catch {
    live = [];
  }
  const parents = new Map();
  for (const session of live) {
    const header = session?.header;
    if (typeof header?.id !== 'string') continue;
    parents.set(header.id, typeof header.parentSession === 'string' ? header.parentSession : null);
  }
  const storedParent = (id) => {
    const header = index?.byId?.get?.(id)?.header;
    return typeof header?.parentSession === 'string' ? header.parentSession : null;
  };
  for (const id of parents.keys()) {
    if (ids.has(id)) continue;
    const path = [];
    let cursor = id;
    for (let depth = 0; depth < 64; depth += 1) {
      path.push(cursor);
      const parent = parents.has(cursor) ? parents.get(cursor) : storedParent(cursor);
      if (parent === null) break;
      if (ids.has(parent)) {
        for (const child of path) ids.add(child);
        break;
      }
      cursor = parent;
    }
  }
  return [...ids];
}

/**
 * Runs the host's own deletion, releasing this process's live writers first when the host
 * refuses because the session is still owned.
 *
 * DSH 0.4 dispatches `workspace/session-stop` for the deletion set and then reserves every
 * member's write lock. The Web session controller keeps an idle session's JSONL writer open for
 * as long as its Agent exists, and no shipped `workspace/session-stop` listener releases that
 * writer — so a session the user has opened, including the one they are looking at, fails with
 * `SessionAlreadyOwnedError`. Detaching the live store entry emits `session/disposed`, whose
 * persistence listener closes the writer; the retry then finds the reservation free. A writer
 * held by another DSH process cannot be released here and is reported as such.
 */
async function deleteThroughHost({ ctx, registry, sessionId, index, outcome }) {
  const attempt = () => registry.deleteSession(sessionId);
  let refusal;
  try {
    return await attempt();
  } catch (error) {
    if (!isWriteOwnedError(error)) throw error;
    refusal = error;
    outcome.notes.push(`宿主拒绝删除: ${error?.message || error}`);
  }

  // A descendant can own a writer too; release every live member of the cascade, so the
  // host's reservation pass does not stop halfway.
  const ids = cascadeIds(ctx, index, sessionId);
  let released = 0;
  for (const id of ids) {
    if (!liveStoreEntry(ctx, id)) continue;
    const detached = await detachSessionStore(ctx, id);
    outcome.notes.push(...detached.notes);
    if (!detached.ok) {
      throw Object.assign(new Error('无法释放会话的写入句柄,请稍后重试'), { code: 'writer-held' });
    }
    released += 1;
  }
  if (released === 0) {
    // Nothing local owns this id: the kernel write lock belongs to another DSH process.
    throw Object.assign(new Error('会话仍被另一个 DSH 进程写入,请关闭那个 DSH 窗口后重试'), { code: 'writer-held' });
  }
  outcome.notes.push(`已释放 ${released} 个活动会话的写入句柄,重试宿主删除`);

  for (const delay of RELEASE_RETRY_DELAYS_MS) {
    await sleep(delay);
    try {
      return await attempt();
    } catch (error) {
      if (!isWriteOwnedError(error)) throw error;
    }
  }
  throw Object.assign(new Error('会话仍被写入句柄占用,请稍后重试'), { code: 'writer-held' });
}

/**
 * Removes the durable bookkeeping the native UI keeps for a session that no longer has a
 * log: its workspace account, the registry-global archive/pin sets, and its projection
 * cache. These are host services, not sidecar edits; a missing service or a stale id is a
 * no-op, and a cleanup failure must not turn a completed artifact deletion into a failure.
 */
async function cleanupHostRecords(ctx, sessionIds) {
  const ids = new Set(sessionIds);
  const notes = [];
  const failures = [];
  if (ids.size === 0) return { notes, failures };

  let registry = null;
  let storage = null;
  try {
    registry = optionalService(ctx, 'workspaceRegistry');
    storage = optionalService(ctx, 'storageDomain');
  } catch (error) {
    failures.push(`宿主服务访问失败: ${error?.message || error}`);
    return { notes, failures };
  }

  // Every host access is best-effort: a mounted-but-not-initialized service must leave a
  // warning, never throw out of this function. The caller has already removed the artifact;
  // turning cleanup into an exception would report failure for a session that is gone.
  try {
    let table = null;
    try {
      table = registry?.table ?? storage?.get?.('workspace')?.table?.('workspaces') ?? null;
    } catch (error) {
      failures.push(`工作区记录访问失败: ${error?.message || error}`);
    }
    if (table && typeof table.keys === 'function' && typeof table.get === 'function') {
      try {
        for (const key of [...table.keys()]) {
          const record = table.get(key);
          const recordIds = Array.isArray(record?.sessionIds) ? record.sessionIds : [];
          const hits = recordIds.filter((id) => ids.has(id));
          if (hits.length === 0) continue;
          const entity = registry?.get?.(key);
          if (entity && typeof entity.detachSession === 'function') {
            for (const id of hits) await entity.detachSession(id);
          } else if (typeof table.update === 'function') {
            await table.update(key, (current) => ({
              ...current,
              sessionIds: (current?.sessionIds ?? []).filter((id) => !ids.has(id)),
            }));
          } else {
            failures.push('工作区记录不支持更新');
            continue;
          }
          notes.push(`已从工作区 ${record?.title ?? key} 移除 ${hits.length} 个会话`);
        }
      } catch (error) {
        failures.push(`工作区记录清理失败: ${error?.message || error}`);
      }
    }

    // unarchiveSession/unpinSession never require the session to still exist, so they are the
    // official way to drop ids after the log is gone.
    for (const id of ids) {
      if (typeof registry?.unarchiveSession === 'function') {
        try {
          await registry.unarchiveSession(id);
        } catch (error) {
          failures.push(`归档记录清理失败: ${error?.message || error}`);
        }
      }
      if (typeof registry?.unpinSession === 'function') {
        try {
          await registry.unpinSession(id);
        } catch (error) {
          failures.push(`置顶记录清理失败: ${error?.message || error}`);
        }
      }
    }
    // Do not read-modify-write `registry.global` here. The official calls above already run on
    // the registry's serialized write chain; a separate `global.get()` → `global.set()` would
    // race a concurrent archive/pin from another window and silently restore its old set.

    let projection = null;
    try {
      projection = storage?.get?.('session_projcache')?.table?.('sessions') ?? null;
    } catch (error) {
      failures.push(`投影缓存访问失败: ${error?.message || error}`);
    }
    if (projection && typeof projection.delete === 'function') {
      let removed = 0;
      for (const id of ids) {
        try {
          if (await projection.delete(id)) removed += 1;
        } catch (error) {
          failures.push(`投影缓存清理失败: ${error?.message || error}`);
        }
      }
      if (removed > 0) notes.push(`已清理 ${removed} 个投影缓存`);
    }
  } catch (error) {
    failures.push(`宿主记录清理失败: ${error?.message || error}`);
  }

  return { notes, failures };
}

/** `hard` blockers stop the delete; `soft` ones only require the caller to have confirmed. */
export async function previewDelete({ home, ctx, sessionIds }) {
  const { items, rootInfo } = await analyze({ home, ctx, sessionIds });
  return summarize(items, rootInfo);
}

/**
 * Builds the per-id verdicts from a single tree scan. `dir` stays on the item so a following
 * `execute` can re-verify the same location instead of scanning the tree again.
 *
 * `includeSize` is off for `execute`: the recursive `directorySize` walk is the expensive part
 * of a preview, and the delete flow never reads `bytes` — only the confirmation dialog shows it.
 */
async function analyze({ home, ctx, sessionIds, includeSize = true }) {
  const items = [];
  const rootInfo = await resolveSessionsRoot(home);
  const index = rootInfo ? await scanSessionIndex({ rootResolved: rootInfo.resolved }) : null;

  for (const sessionId of sessionIds) {
    const item = {
      sessionId,
      exists: false,
      running: false,
      subagent: false,
      subagentCount: 0,
      bytes: 0,
      cwd: null,
      title: null,
      updatedAt: null,
      blockers: [],
      dir: null,
    };
    items.push(item);

    if (!isSafeSessionId(sessionId)) {
      item.blockers.push({ code: 'bad-id', severity: 'hard', message: '会话标识不合法,已拒绝' });
      continue;
    }
    if (!rootInfo || !index) {
      item.blockers.push({ code: 'root-unavailable', severity: 'hard', message: `未找到 sessions 目录: ${home}` });
      continue;
    }
    const status = liveStatus(ctx, sessionId);
    item.running = status === 'running';
    if (item.running) item.blockers.push({ code: 'running', severity: 'soft', message: '会话正在运行,删除前会先停止它' });

    const match = index.byId.get(sessionId) ?? null;
    if (!match) {
      // Distinct from `not-verified` (the execute-time re-check on a directory that *is* there):
      // the scan proves this id has no artifact at all. A retried child of a cascade lands
      // here once its file is gone, and the client treats that as "resolved" instead of
      // offering a retry that can never succeed.
      item.blockers.push({ code: 'not-found', severity: 'hard', message: '未找到该会话的文件(可能已被删除)' });
      continue;
    }
    item.exists = true;
    item.dir = match.dir;
    item.copies = (index.copies.get(sessionId) ?? []).map((copy) => copy.dir);
    item.cwd = match.header?.cwd ?? null;
    if (includeSize) item.bytes = await directorySize(match.dir).catch(() => 0);
    item.subagent = isSubagentHeader(match.header);
    if (item.subagent) {
      const parentId = typeof match.header?.parentSession === 'string' ? match.header.parentSession : '';
      // A child whose parent artifact is gone has no cascade left to reach it. Blocking it with
      // "delete its parent instead" (the rule for a live child) would then leave the file
      // permanently undeletable: the parent is already missing, and selecting the child is the
      // only way back. Such an orphan is removable on its own, under the same identity checks.
      if (parentId === '' || !index.byId.has(parentId)) {
        item.orphan = true;
        item.blockers.push({ code: 'orphan-subagent', severity: 'soft', message: '父会话已不存在,将作为孤儿单独删除' });
      } else {
        item.blockers.push({ code: 'subagent', severity: 'hard', message: '这是子智能体会话,请删除其主会话(会级联清理)' });
      }
    }
    if (!item.subagent) item.subagentCount = descendantsOf(index, sessionId).length;
    // Only an idle session needs this: a running one already carries the (soft) `running`
    // blocker, and adding "recently written" on top of it was pure noise. The message names what
    // was actually observed — there is no lock file on either platform, so calling it one sent
    // users looking for something that does not exist.
    if (!item.running && await hasWriteLease(match.dir, { quietMs: leaseQuietMs(status) })) {
      item.blockers.push({ code: 'locked', severity: 'hard', message: '会话文件刚刚被写入,请稍后重试' });
    }
  }
  return { items, rootInfo, index };
}

function summarize(items, rootInfo) {
  const count = (predicate) => items.filter(predicate).length;
  return {
    items: items.map(({ dir, copies, ...item }) => item),
    rootAvailable: Boolean(rootInfo),
    hardBlocked: items.some((item) => item.blockers.some((blocker) => blocker.severity === 'hard')),
    running: count((item) => item.running),
    subagents: items.reduce((total, item) => total + item.subagentCount, 0),
    bytes: items.reduce((total, item) => total + item.bytes, 0),
  };
}

export async function executeDelete({ home, ctx, sessionIds, confirm, stopActivity = true }) {
  if (confirm !== true) {
    throw Object.assign(new Error('删除会话需要明确确认'), { code: 'confirm-required' });
  }
  // A delete that crashed after the quarantine rename leaves a whole session directory behind in
  // the trash, with nothing to collect it. Sweep week-old leftovers; a live delete's own
  // quarantine is seconds old, so it is never touched. Best-effort: never blocks the delete.
  const registry = optionalService(ctx, 'workspaceRegistry');
  const native = typeof registry?.deleteSession === 'function';
  const modern = native || registry?.environments != null
    || typeof optionalService(ctx, 'sessionPersistence')?.reserveDeletion === 'function';
  if (!modern) await sweepTrash({ home }).catch(() => {});
  const { items, rootInfo, index } = await analyze({ home, ctx, sessionIds, includeSize: false });
  const results = [];

  for (const item of items) {
    const outcome = { sessionId: item.sessionId, status: 'failed', code: null, error: null, notes: [], subagentsRemoved: [] };
    results.push(outcome);
    const hard = item.blockers.filter((blocker) => blocker.severity === 'hard');
    if (hard.length > 0) {
      outcome.status = 'skipped';
      outcome.code = hard[0].code;
      outcome.error = hard.map((blocker) => blocker.message).join('; ');
      continue;
    }
    if (!rootInfo || !item.dir) {
      outcome.code = 'root-unavailable';
      outcome.error = '未找到 sessions 目录';
      continue;
    }
    try {
      if (item.running) {
        if (!stopActivity) {
          outcome.status = 'skipped';
          outcome.code = 'running';
          outcome.error = '会话正在运行,已跳过';
          continue;
        }
        const stop = await stopLiveSession(ctx, item.sessionId);
        outcome.notes.push(...stop.notes);
        if (!stop.stopped) {
          outcome.code = 'stop-failed';
          outcome.error = '无法停止运行中的会话,数据已保留';
          continue;
        }
        // A second window can start another turn while we waited for the stop. Re-probe before
        // touching the files; the running flag captured by `analyze` is already stale by now.
        if (liveStatus(ctx, item.sessionId) === 'running') {
          outcome.status = 'skipped';
          outcome.code = 'running';
          outcome.error = '会话重新开始运行,已跳过';
          continue;
        }
      } else {
        // The session was idle when analyzed; another tab may have started a turn since.
        const status = liveStatus(ctx, item.sessionId);
        if (status === 'running') {
          outcome.status = 'skipped';
          outcome.code = 'running';
          outcome.error = '会话在删除前开始运行,已跳过';
          continue;
        }
        // A quiet log that was written since the scan is a live writer the agent registry does
        // not know about (or could not be probed). The check must run before `detachSessionStore`,
        // whose flush itself touches the log and would look like a fresh write.
        if (await hasWriteLease(item.dir, { quietMs: leaseQuietMs(status) })) {
          outcome.status = 'skipped';
          outcome.code = 'locked';
          outcome.error = '会话文件刚被写入,已跳过';
          continue;
        }
      }
      // The location came from the scan; re-verify this one directory right before removing it.
      if (!(await verifySessionDir({ rootResolved: rootInfo.resolved, dir: item.dir, sessionId: item.sessionId }))) {
        outcome.code = 'not-verified';
        outcome.error = '执行前重新校验未通过,数据已保留';
        continue;
      }
      if (modern) {
        // The host stops the whole deletion set, reserves each writer and removes the stored
        // history. A refusal, partial failure or unsupported backend must never fall through to
        // the old unlink path, and only confirmed deletions are forgotten.
        if (!native) {
          outcome.code = 'delete-unavailable';
          outcome.error = '当前 DSH 未提供工作区删除接口,无法永久删除';
          continue;
        }
        let removed;
        try {
          removed = await deleteThroughHost({ ctx, registry, sessionId: item.sessionId, index, outcome });
        } catch (error) {
          const mapped = HOST_DELETE_FAILURES[error?.name] ?? null;
          outcome.code = mapped?.code ?? error?.code ?? 'host-delete-failed';
          outcome.error = mapped?.message ?? error?.message ?? String(error);
          continue;
        }
        if (!Array.isArray(removed) || !removed.includes(item.sessionId)) {
          outcome.code = 'host-delete-failed';
          outcome.error = '宿主未确认该会话已删除,请重试';
          continue;
        }
        outcome.subagentsRemoved = removed.filter(id => id !== item.sessionId);
        outcome.status = 'deleted';
        continue;
      }
      const detached = await detachSessionStore(ctx, item.sessionId);
      outcome.notes.push(...detached.notes);
      if (!detached.ok) {
        // The store still holds this session. Removing its log now lets a later flush recreate
        // the directory, so keep the artifacts and report a failure instead of a false success.
        outcome.code = 'detach-failed';
        outcome.error = '无法从 session store 分离会话,数据已保留';
        continue;
      }
      // Remove and *prove* the primary artifact before touching its subagents: the old order
      // deleted children first, so a failed primary left them gone while the result said
      // "failed" — and a retry then had nothing left to act on.
      try {
        await removeVerifiedDir({ rootResolved: rootInfo.resolved, dir: item.dir, expectedSessionId: item.sessionId });
      } catch (error) {
        outcome.code = error?.code ?? 'delete-failed';
        outcome.error = error?.message ?? String(error);
        continue;
      }
      if (await lstat(item.dir).then(() => true, () => false)) {
        outcome.code = 'delete-incomplete';
        outcome.error = '删除后会话目录仍然存在,数据已保留';
        continue;
      }
      outcome.notes.push(`已删除 ${item.dir.slice(rootInfo.resolved.length + 1)}`);

      // A hand-copied artifact can live under a second project key. Report `deleted` only when
      // every copy is gone; a survivor is left for the retry (which then finds it as the primary).
      const leftoverCopies = [];
      for (const copy of item.copies ?? []) {
        const verified = await verifySessionDir({ rootResolved: rootInfo.resolved, dir: copy, sessionId: item.sessionId }).catch(() => null);
        if (!verified) {
          leftoverCopies.push(copy);
          continue;
        }
        try {
          await removeVerifiedDir({ rootResolved: rootInfo.resolved, dir: copy, expectedSessionId: item.sessionId });
          if (await lstat(copy).then(() => true, () => false)) leftoverCopies.push(copy);
          else outcome.notes.push(`已删除重复副本 ${copy.slice(rootInfo.resolved.length + 1)}`);
        } catch (error) {
          outcome.notes.push(`重复副本删除失败: ${error?.message || error}`);
          leftoverCopies.push(copy);
        }
      }

      const descendants = descendantsOf(index, item.sessionId);
      const failedChildren = [];
      for (const child of descendants) {
        // Children are sessions too: a running one must not be pulled out from under its
        // writer, and the quarantine must prove it holds the child the scan named.
        if (liveStatus(ctx, child.id) === 'running') {
          outcome.notes.push(`子会话 ${child.id} 正在运行,已跳过`);
          failedChildren.push(child.id);
          continue;
        }
        if (await hasWriteLease(child.dir, { quietMs: leaseQuietMs(liveStatus(ctx, child.id)) })) {
          outcome.notes.push(`子会话 ${child.id} 刚被写入,已跳过`);
          failedChildren.push(child.id);
          continue;
        }
        const childDetach = await detachSessionStore(ctx, child.id);
        outcome.notes.push(...childDetach.notes);
        if (!childDetach.ok) {
          outcome.notes.push(`子会话 ${child.id} 未从 session store 分离,已保留`);
          failedChildren.push(child.id);
          continue;
        }
        const removed = await removeVerifiedDir({
          rootResolved: rootInfo.resolved,
          dir: child.dir,
          expectedSessionId: child.id,
        }).then(async () => {
          // Same proof the primary gets: a resolved removal must mean the directory is gone.
          // Without this a child that survived (busy handle, quarantine failure) was still
          // counted in `subagentsRemoved`, and its topic/archive/pin records were then dropped
          // by `cleanupHostRecords` — a surviving session silently lost its grouping.
          if (await lstat(child.dir).then(() => true, () => false)) {
            outcome.notes.push(`子会话 ${child.id} 删除后目录仍然存在`);
            return false;
          }
          return true;
        }).catch((error) => {
          outcome.notes.push(`子会话 ${child.id} 删除失败: ${error?.message || error}`);
          return false;
        });
        if (removed) outcome.subagentsRemoved.push(child.id);
        else failedChildren.push(child.id);
      }
      if (leftoverCopies.length > 0) {
        // Keep the host records: a surviving copy still belongs to the workspace and must keep
        // its group/archive/pin. The retry removes the copy and then cleans up.
        outcome.status = 'failed';
        outcome.code = 'delete-incomplete';
        outcome.error = `${leftoverCopies.length} 个重复副本未能删除`;
        continue;
      }
      let cleanup;
      try {
        cleanup = await cleanupHostRecords(ctx, [item.sessionId, ...outcome.subagentsRemoved]);
      } catch (error) {
        // Belt-and-suspenders: cleanup is best-effort after the artifact is already gone. Even
        // an unexpected throw must not turn this item into a failed delete.
        cleanup = { notes: [], failures: [String(error?.message ?? error)] };
      }
      outcome.notes.push(...cleanup.notes);
      if (cleanup.failures.length > 0) outcome.cleanup = { failed: true, error: cleanup.failures.join('; ') };
      if (failedChildren.length > 0) {
        // The session itself is gone but some children survived: report it as such instead of
        // claiming a clean delete (a retry would find nothing to do for the parent).
        outcome.subagentsFailed = failedChildren;
        outcome.status = 'partial';
        outcome.code = 'subagents-failed';
        outcome.error = `${failedChildren.length} 个子会话未能删除`;
        continue;
      }
      outcome.status = 'deleted';
      outcome.code = null;
    } catch (error) {
      outcome.code = error?.code ?? 'error';
      outcome.error = error?.message ?? String(error);
    }
  }

  const summary = {
    deleted: results.filter((entry) => entry.status === 'deleted').length,
    skipped: results.filter((entry) => entry.status === 'skipped').length,
    failed: results.filter((entry) => entry.status === 'failed').length,
    partial: results.filter((entry) => entry.status === 'partial').length,
    subagents: results.reduce((total, entry) => total + entry.subagentsRemoved.length, 0),
  };
  return { summary, items: results };
}

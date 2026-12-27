/**
 * Tree derivation.
 *
 * Pure function over the host snapshots so it can be unit-tested without React: it mirrors
 * the native list's visibility rules (subagents hidden, only the current blank kept) and
 * then splits each workspace's members into topic folders, the unfiled tail, and — when
 * asked — the archived bucket.
 *
 * Pinning is a host-global set, and the native list floats pinned rows above the rest of
 * their group (the provisional New Session stays first). The same projection is applied to
 * every bucket here so clicking 置顶 actually moves the row, instead of only drawing a marker
 * the hover strip immediately covers.
 *
 * Row order inside a bucket is the workspace's account order permuted by the manual order, so
 * `buildTree` itself stays a pure function of its inputs; a session that becomes active after it
 * was attached is floated by `promoteSessionOrder`, which the panel runs on the session stream and
 * writes back into the persisted order.
 */
import { getLanguage, t } from './i18n.js';
import { formatRelative, relativeTimeChanged } from './time.js';

export const SEARCH_RESULT_LIMIT = 100;
/**
 * How many rows a long bucket mounts before the user asks for the rest. Lives here (not in the
 * component) because selection must agree with rendering: every "select all" entry point has to
 * compute the same id set the tree actually put on screen.
 */
export const REVEAL_LIMIT = 60;
/**
 * The session ids a section is allowed to put into a batch selection, and the ids it is
 * holding back.
 *
 * There is exactly one definition of "selectable" in the panel: rows that were mounted.
 * A header checkbox, the topic menu and the workspace menu each derived their own set, so a
 * bucket over `REVEAL_LIMIT` gave 60 / 69 / 70 for the same group and a batch permanent delete
 * could target rows the user had never seen. Collapsing is different from truncation: it is a
 * deliberate act with the count still on the header, so a collapsed bucket stays selectable
 * whole; truncation is a rendering limit the user did not ask for and is reported as hidden.
 *
 * @param {object} section - a built section (`rows`, `collapsed`)
 * @param {{revealed?: boolean}} [options] - whether the user expanded the bucket
 * @returns {{visible: string[], hidden: string[]}}
 */
export function selectableIds(section, { revealed = false } = {}) {
  // The provisional New Session is a placeholder with no record behind it: never selectable.
  const rows = (section?.rows ?? []).filter((row) => !row.blank);
  const all = rows.map((row) => row.id);
  if (section?.collapsed) return { visible: all, hidden: [] };
  const limit = revealed ? all.length : Math.min(all.length, REVEAL_LIMIT);
  return { visible: all.slice(0, limit), hidden: all.slice(limit) };
}

/**
 * Drops selection entries a section no longer renders after a reveal is folded away.
 *
 * Selecting a 60+ row bucket while it is expanded is legitimate, but collapsing the reveal
 * must not leave ids selected that the section header can no longer deselect. Ids from other
 * sections are untouched.
 *
 * @param {object} section - a built section
 * @param {Iterable<string>} selection - current selected ids
 * @param {{revealed?: boolean}} [options] - reveal state after the toggle
 * @returns {string[]} the pruned selection
 */
export function pruneSelectionForSection(section, selection, { revealed = false } = {}) {
  const allowed = new Set(selectableIds(section, { revealed }).visible);
  const owned = new Set((section?.rows ?? []).filter((row) => !row.blank).map((row) => row.id));
  return [...selection].filter((id) => !owned.has(id) || allowed.has(id));
}
/** Reserved id of the per-workspace system group; mirrors `lib/store.js`. */
export const DEFAULT_TOPIC_ID = 'tp_default';
/**
 * Reserved id of the trailing virtual workspace. Mirroring the native list, sessions that
 * no workspace accounts for collect here instead of disappearing from the panel. The value
 * cannot collide with a workspace UUID and is never sent to the topic sidecar.
 */
export const UNGROUPED_WORKSPACE_ID = '__ungrouped__';

/** System groups render their localized label instead of the stored name. */
export function topicLabel(topic) {
  return topic?.system ? t('topic.default') : String(topic?.name ?? '');
}

/**
 * Every workspace owns the reserved default group, but the sidecar only materializes it on
 * the first write. The UI injects the virtual copy so a freshly added workspace still shows
 * (and accepts drops into) its default group everywhere, not just in the tree.
 */
export function withDefaultTopic(topics) {
  const list = Array.isArray(topics) ? topics : [];
  if (list.some((topic) => topic.id === DEFAULT_TOPIC_ID)) return list;
  return [{ id: DEFAULT_TOPIC_ID, name: '', emoji: '', order: -1, createdAt: 0, system: true }, ...list];
}

function toSet(value) {
  if (value instanceof Set) return value;
  return new Set(Array.isArray(value) ? value : []);
}

function normalizeWorkspaces(items, environments) {
  // Join by id only. A directory can occur in several environments and never
  // establishes membership. The environment feed can precede WorkspaceView.path.
  const resources = new Map((environments ?? []).map((env) => [env.environmentId, env.resources]));
  return (items ?? []).map((item) => {
    const directories = resources.get(item.defaultEnvironmentId)?.filter((r) => r.kind === 'dir').map((r) => r.path);
    const path = directories?.[0] ?? item.path ?? '';
    return {
      workspaceId: item.workspaceId,
      ...(item.defaultEnvironmentId != null ? { defaultEnvironmentId: item.defaultEnvironmentId } : {}),
      path,
      ...(directories?.length > 1 ? { directoryList: directories.join('\n'), directoryCount: directories.length } : {}),
      title: item.title || basename(path) || item.workspaceId,
      sessionIds: item.sessionIds ?? [],
      updatedAt: item.updatedAt ?? 0,
      createdAt: item.createdAt ?? 0,
    };
  });
}

export function basename(path) {
  const parts = String(path).replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || String(path);
}

/**
 * Whether two paths name the same directory.
 *
 * The workspace record carries the canonical path the host registered (`realpath`, a different
 * spelling than a session header written earlier), while the session header carries whatever
 * `cwd` the session was created with. On Windows they differ in casing and separators for the
 * same directory, and a session whose header does not string-equal its workspace path used to
 * fall out of that workspace's membership and land in 未分组.
 *
 * Case folding is therefore **Windows-only**. The browser cannot ask for the platform, so the
 * spelling decides: a drive-letter root (`C:\`, `c:/`) is a Windows path, where `D:\Work` and
 * `d:/work` really are one directory; anything else is treated as case-sensitive, because on
 * POSIX `/tmp/Alpha` and `/tmp/alpha` are two different workspaces and folding them would render
 * one session under both.
 */
function isWindowsPath(value) {
  const text = String(value ?? '');
  // Only a drive-letter absolute path or a UNC path is Windows. A backslash alone is legal in a
  // POSIX filename, and folding such a path lower-case made two distinct directories collide.
  return /^[A-Za-z]:[\\/]/.test(text) || /^\\\\/.test(text);
}

/** One normalized spelling used both by `samePath` and by the per-build path index. */
function pathKey(value) {
  const text = String(value ?? '');
  if (isWindowsPath(text)) return text.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const trimmed = text.replace(/\/+$/, '');
  // The root is a real path; collapsing it to '' made `samePath('/', '/')` false and sent a
  // session created at the filesystem root to 未分组.
  return trimmed === '' && text !== '' ? '/' : trimmed;
}

export function samePath(left, right) {
  const a = pathKey(left);
  return a !== '' && a === pathKey(right);
}

/** The session the main conversation view is showing, mirroring the native `mainSessionId`. */
export function mainSessionId(list, ids = Object.keys(list?.byId ?? {})) {
  const byId = list?.byId ?? {};
  for (const id of ids) {
    const session = byId[id];
    if ((session?.retainedBy?.mainView ?? 0) > 0) return session.id;
  }
  return list?.current;
}

function relativeKey(updatedAt) {
  return Number.isFinite(updatedAt) ? -updatedAt : 0;
}

/**
 * The durable label prefix of a side conversation ("侧边对话").
 *
 * dsh-better-sidebar and dsh-sidechain both pin this prefix on the child session's title and
 * filter their own thread lists by it. Reading the same convention is what lets this panel
 * recognize a side thread without depending on either plugin: the thread itself is an ordinary
 * hidden child (`origin: 'subagent'`) whose title carries the prefix.
 */
export const SIDE_THREAD_PREFIX = 'Side: ';

/**
 * Origins the host renders as a *hidden child* instead of a list row.
 *
 * 0.2.2 and earlier only knew `'subagent'` (a Task child). 0.2.3 added `'side'` for a
 * conversation's side thread, and the native tree walks/hides both (`ui-workspace/src/client/tree.ts`
 * treats them identically). This panel has to use the same rule or a native side thread shows up
 * as a top-level row of its own.
 */
export const HIDDEN_CHILD_ORIGINS = new Set(['subagent', 'side']);

/** Whether the summary is a hidden child (subagent or side thread) rather than a list row. */
export function isHiddenChild(session) {
  return Boolean(session) && HIDDEN_CHILD_ORIGINS.has(session.origin);
}

/**
 * Whether a session summary is a side conversation: a hidden child carrying the shared label.
 *
 * A 0.2.3 host marks native side threads with `origin: 'side'`; before that the convention lived
 * entirely in the title (`Side: `), on a child whose origin was `'subagent'`. Both spellings are
 * accepted: a side child is a side thread by origin, and a legacy subagent child only when its
 * title carries the prefix (a Task child's title is its own).
 *
 * The fork filing reads this predicate to tell a side thread from a plain subagent, so a thread's
 * saved conversation inherits its owner's group while an unrelated hidden child keeps the old
 * "never filed" rule.
 *
 * @param {object|null|undefined} session - a `list.byId` entry
 * @returns {boolean}
 */
export function isSideThread(session) {
  if (!isHiddenChild(session)) return false;
  if (session.origin === 'side') return true;
  return String(session.displayTitle ?? '').startsWith(SIDE_THREAD_PREFIX);
}

const PENDING_KINDS = new Set(['approval', 'plan-review', 'question']);
const PENDING_LABEL_KEYS = {
  approval: ['session.state.waitingApproval', 'session.state.compactApproval'],
  'plan-review': ['session.state.planReview', 'session.state.compactPlanReview'],
  question: ['session.state.waitingAnswer', 'session.state.compactAnswer'],
};

/** The full label for a pending interaction, or the compact trailing label used on the row. */
export function pendingStatusLabel(kind, compact = false) {
  const keys = PENDING_LABEL_KEYS[kind];
  return keys ? t(keys[compact ? 1 : 0]) : '';
}

/** Statuses arrive as a Map from `uiSession.sessionStatus`; tests may pass a plain object. */
function statusEntry(statuses, id) {
  if (!statuses) return undefined;
  return typeof statuses.get === 'function' ? statuses.get(id) : statuses[id];
}

/**
 * The session's own primary status follows the native precedence: a pending interaction
 * outranks live work, which outranks the unread-completion reminder.
 */
function statusFields(status, fallback) {
  const kind = status?.pendingInteraction?.kind;
  return {
    pendingKind: PENDING_KINDS.has(kind) ? kind : null,
    running: status?.running ?? fallback,
    completed: status?.completionUnread === true,
  };
}

function readStatus(session, statuses) {
  return statusFields(statusEntry(statuses, session?.id), Boolean(session?.running));
}

/** Group and workspace rows use the precedence: pending > completed > running. */
function aggregateStatus(rows) {
  let done = false;
  let ongoing = false;
  for (const row of rows) {
    if (row.blank) continue;
    if (row.status === 'warning') return { state: 'warning', kind: row.pendingKind };
    if (row.completed) done = true;
    if (row.running) ongoing = true;
  }
  return { state: done ? 'done' : ongoing ? 'ongoing' : null, kind: null };
}

/**
 * The conversation a hidden child ultimately belongs to.
 *
 * A subagent has no workspace and no group of its own, so anything asked on its behalf — filing
 * a fork made from it, or deriving the group it would render in — has to be answered by the
 * first real conversation above it. Walks the `parentId` chain over subagent ancestors, with a
 * cycle guard; returns null when the chain leaves the known list or never reaches a real row.
 *
 * @param {object} input
 * @param {string} input.id - the child session id
 * @param {object} input.byId - session summary map (`list.byId`)
 * @returns {string|null} the owning conversation id
 */
export function sideThreadOwner({ id, byId }) {
  const seen = new Set([id]);
  let parentId = byId?.[id]?.parentId;
  while (parentId !== undefined && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId?.[parentId];
    if (!parent) return null;
    if (!isHiddenChild(parent)) return parentId;
    parentId = parent.parentId;
  }
  return null;
}

// Keep just the rows from the last projection. Compare inputs before allocating a row:
// constructing and joining a fingerprint on a hit costs almost as much as a miss.
const rowCache = new Map();

function sessionTitle(session, searchHit) {
  // Before the list has a stored title, displayTitle can be just the project directory.
  const title = searchHit?.title && !session.title ? searchHit.title : session.displayTitle || session.title;
  return String(session.blank ? t('session.blank') : title || session.id || '');
}

function makeRow(session, { title, searchHit, current, archived, pinned, workspaceId, workspaceTitle, topicId, topicName, topicEmoji, statuses, now }) {
  const { id } = session;
  const blank = Boolean(session.blank);
  const updatedAt = session.updatedAt ?? 0;
  const { running, completed, pendingKind } = readStatus(session, statuses);
  const isCurrent = id === current;
  const isArchived = archived.has(id);
  const isPinned = pinned.has(id);

  // A provisional blank always gets a fresh row. A status change can reuse the time
  // string even when the rest of the row must change.
  const cached = blank ? null : rowCache.get(id);
  const previous = cached?.row;
  const language = getLanguage();
  const timeLabel = cached && cached.now === now && cached.language === language && previous.updatedAt === updatedAt
    ? previous.timeLabel
    : formatRelative(updatedAt, now);

  // The status marker is fully determined by the three status fields below.
  if (previous && previous.title === title && previous.searchHit === searchHit && previous.updatedAt === updatedAt && previous.timeLabel === timeLabel
    && previous.running === running && previous.completed === completed && previous.pendingKind === pendingKind
    && previous.isCurrent === isCurrent && previous.archived === isArchived && previous.pinned === isPinned
    && previous.workspaceId === workspaceId && previous.workspaceTitle === workspaceTitle
    && previous.topicId === topicId && previous.topicName === topicName && previous.topicEmoji === topicEmoji) {
    // The minute may have advanced without changing the displayed label. Only update
    // the private metadata, never the row that an earlier render still holds.
    cached.now = now;
    cached.language = language;
    return previous;
  }

  const row = {
    id, title, updatedAt, timeLabel, running, completed, pendingKind,
    ...(searchHit ? { searchHit } : {}),
    status: pendingKind ? 'warning' : running ? 'ongoing' : completed ? 'done' : null,
    blank, isCurrent, archived: isArchived, pinned: isPinned,
    workspaceId, workspaceTitle, topicId, topicName, topicEmoji,
  };
  if (!blank) rowCache.set(id, { row, now, language });
  return row;
}

/**
 * Workspace-level status is an overview, so it must not shrink when a topic filter or
 * search hides rows: derive it from every live member regardless of the display filters.
 *
 * This used to build throwaway row objects just to aggregate three booleans. That both
 * allocated O(n) garbage per build and fought the row cache (a scratch row and a display row
 * for the same session carry different fields, so the cache would thrash on every flush).
 */
function aggregateMembers(ids, { byId, archived, current, statuses }) {
  let done = false;
  let ongoing = false;
  for (const id of ids) {
    const session = byId[id];
    if (!session) continue;
    if (isHiddenChild(session)) continue;
    if (session.blank && id !== current) continue;
    if (archived.has(id)) continue;
    const status = readStatus(session, statuses);
    // Same precedence as `aggregateStatus`: a pending interaction outranks everything.
    if (status.pendingKind) return { state: 'warning', kind: status.pendingKind };
    if (status.completed) done = true;
    if (status.running) ongoing = true;
  }
  return { state: done ? 'done' : ongoing ? 'ongoing' : null, kind: null };
}

/**
 * The group a session renders in, for one workspace's assignment map.
 *
 * An explicit assignment always wins; a stale one (the group was deleted in another window)
 * resolves to the default group, exactly like the tree has always drawn it. A fork the sidecar
 * has not caught up with yet follows its source's group, so the child never flashes in the
 * default bucket between the host publishing it and the panel's own assignment landing. Only
 * user forks reach a row (subagents are filtered out), and the chain is walked with a guard.
 *
 * The chain reads `parentId`, which DSH 0.2.1-rc.3 no longer sets on an ordinary fork (upstream
 * made forks independent of their source). It therefore only speaks for legacy artifacts and
 * older hosts; a current fork is placed by the panel's own observed fork command
 * (`client/fork-hook.js`), which writes the assignment before the row renders.
 *
 * Exported because the panel must derive "which group is this session in" the same way in every
 * surface: the tree, the composer chip, the group counts and the attach picker. They used to
 * read the raw assignment map, which made a child render under its source while the chip named
 * the default group.
 *
 * @param {object} input
 * @param {string} input.id - session id
 * @param {object} input.byId - session summary map (`list.byId`)
 * @param {object} input.assignments - this workspace's session -> topic map
 * @param {Set|Map|null} [input.topicIds] - known group ids; an assignment outside it is stale
 * @returns {string} a group id (never null)
 */
export function topicOfSession({ id, byId, assignments, topicIds = null }) {
  // Subagents are filtered out of the tree; if this is ever asked about one, do not let it
  // inherit a group it would never render in.
  if (isHiddenChild(byId?.[id])) return DEFAULT_TOPIC_ID;
  const known = (topicId) => {
    if (topicIds === null || topicIds === undefined) return true;
    if (typeof topicIds.has !== 'function') return true;
    return topicIds.has(topicId);
  };
  const resolve = (topicId) => (known(topicId) ? topicId : DEFAULT_TOPIC_ID);
  if (assignments?.[id] !== undefined) return resolve(assignments[id]);
  const seen = new Set([id]);
  let parentId = byId?.[id]?.parentId;
  while (parentId !== undefined && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId?.[parentId];
    if (isHiddenChild(parent)) return DEFAULT_TOPIC_ID;
    if (assignments?.[parentId] !== undefined) return resolve(assignments[parentId]);
    parentId = parent?.parentId;
  }
  return DEFAULT_TOPIC_ID;
}

/**
 * Manual drag order, as a permutation of the ids it names — never as an absolute order.
 *
 * The stored list is a snapshot of the ids that existed when the user last dragged, so it can
 * only speak for those. Sorting the whole list by "rank, unknown last" (the old behaviour)
 * demoted everything the snapshot did not mention: a session created afterwards landed at the
 * bottom of its bucket instead of the top, which is the opposite of the host — `attachSession`
 * prepends, so a new session leads its workspace. Here the named ids keep their own slots and
 * only permute among them; rows the snapshot never met keep the host's position untouched.
 *
 * Exported because the drag handlers must translate a drop against the *displayed* order, which
 * is exactly `orderByManual(base, manual)`. Using the raw base there made the second drag of a
 * row land somewhere else than the pointer said.
 */
export function orderByManual(rows, manual, keyOf) {
  if (!Array.isArray(manual) || manual.length === 0) return rows;
  // Rows may be ids (workspace/session order) or objects (rows); the default key covers both.
  const pick = keyOf ?? ((entry) => (entry !== null && typeof entry === 'object' ? entry.id : entry));
  const order = new Map();
  for (const id of manual) if (!order.has(id)) order.set(id, order.size);
  const slots = [];
  for (let index = 0; index < rows.length; index += 1) if (order.has(pick(rows[index]))) slots.push(index);
  if (slots.length === 0) return rows;
  const named = rows.filter((row) => order.has(pick(row)));
  named.sort((left, right) => order.get(pick(left)) - order.get(pick(right)));
  const next = [...rows];
  slots.forEach((slot, index) => { next[slot] = named[index]; });
  return next;
}

/** Element-wise identity for id lists; `undefined` never equals an empty list. */
function sameIds(left, right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;
  return true;
}

/**
 * Activity promotion for the panel's persisted session order — the native rule this panel was
 * missing.
 *
 * Rows are rendered from `workspace.sessionIds` (the host's attach order) permuted by the manual
 * `sessionOrder`. That order only moves when a session is *attached*, so a session that becomes
 * active afterwards kept its old slot: the blank the host reuses for 新会话 (it never re-attaches
 * a blank, it reuses the one it already has), a session whose first turn starts, one whose
 * `attachSession` never landed. Each of them was only first while `blank` floated it — the moment
 * the first turn cleared that flag the row dropped to wherever the account put it, i.e. usually
 * *not* the top of its group, while the stock list (which promotes every Session whose `updatedAt`
 * advanced, `nextSessionOrderAccount`) kept it on top.
 *
 * So: ids the previous call had not seen, or whose `updatedAt` moved forward, lead their workspace
 * by recency; every other id keeps the relative order the user last saw. The caller writes the
 * result back into `prefs.sessionOrder`, which is what makes the promotion *stick* — recomputing it
 * from the account order on every build would drop the row again one build later.
 *
 * @param {object} input
 * @param {Array} input.workspaces - normalized workspace items
 * @param {object} input.byId - session summary map (`list.byId`)
 * @param {object} [input.sessionIndex] - shared by the consumers of this host snapshot
 * @param {Map|null} input.previousUpdatedAt - last call's `updatedAt`, `null` to prime only
 * @param {object} input.sessionOrder - `prefs.sessionOrder`
 * @returns {{sessionOrder: object, updatedAt: Map<string, number>, changed: boolean}}
 */
export function promoteSessionOrder({ workspaces, byId, sessionIndex, previousUpdatedAt = null, sessionOrder = null }) {
  const sessions = byId ?? {};
  const stored = sessionOrder ?? {};
  const stamps = previousUpdatedAt instanceof Map ? previousUpdatedAt : new Map(Object.entries(previousUpdatedAt ?? {}));
  // A page load must not reshuffle every workspace: the first snapshot only primes the stamps.
  const primed = previousUpdatedAt !== null;
  const updatedAt = new Map();
  const advanced = new Set();
  for (const id of sessionIndex?.ids ?? Object.keys(sessions)) {
    const stamp = sessions[id]?.updatedAt;
    const valid = Number.isFinite(stamp);
    updatedAt.set(id, valid ? stamp : 0);
    if (!primed || !valid) continue;
    const previous = stamps.get(id);
    if (previous === undefined || stamp > previous) advanced.add(id);
  }
  // Even an idle snapshot must replace the stamps: a removed id can be new next time.
  if (!advanced.size) return { sessionOrder: stored, updatedAt, changed: false };

  const index = sessionIndex ?? createSessionIndex({ workspaces, list: { byId: sessions } });
  const advancedPaths = new Set();
  const legacyPaths = workspaces?.some((w) => w.defaultEnvironmentId == null);
  if (legacyPaths) {
    for (const id of advanced) {
      const key = pathKey(sessions[id]?.cwd);
      if (key) advancedPaths.add(key);
    }
  }
  let changed = false;
  let nextOrder = stored;
  for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
    // A straggler can be active before attachSession. Check both membership routes.
    const legacyMatch = workspace.defaultEnvironmentId == null && advancedPaths.has(pathKey(workspace.path));
    if (!legacyMatch && !workspace.sessionIds?.some((id) => advanced.has(id))) continue;
    const ids = index.idsFor(workspace);
    const promoted = ids.filter((id) => advanced.has(id))
      .sort((left, right) => updatedAt.get(right) - updatedAt.get(left));
    // Nothing advanced in this workspace: leave the stored list (or the absence of one) alone, so
    // a workspace the user never dragged is not frozen against the host's own order.
    if (promoted.length === 0) continue;
    const base = orderByManual(ids, stored[workspace.workspaceId] ?? []);
    const order = [...promoted, ...base.filter((id) => !advanced.has(id))];
    if (sameIds(order, stored[workspace.workspaceId])) continue;
    if (nextOrder === stored) nextOrder = { ...stored };
    nextOrder[workspace.workspaceId] = order;
    changed = true;
  }
  return { sessionOrder: nextOrder, updatedAt, changed };
}

/** Internal spelling; `buildTree` reads the manual lists itself. */
const orderBy = orderByManual;

/**
 * Every session id a workspace owns, in the order the tree builds rows from: the workspace's
 * own account first (host order), then, only on pre-environment hosts, sessions whose `cwd` matches the workspace path but
 * which the record has not accounted yet — most recent first, subagents excluded.
 *
 * Exported so drag reordering uses the *same* derivation as rendering. `allSessionIdsInWorkspace`
 * in the panel had its own version (`Object.values` insertion order, subagents included), which
 * is why a manual order written from a drag could disagree with the rows on screen.
 */
export function workspaceSessionIds({ workspace, byId, pathIndex = null }) {
  const ordered = [];
  const seen = new Set();
  for (const id of workspace?.sessionIds ?? []) {
    const session = byId?.[id];
    if (!session || seen.has(id) || isHiddenChild(session)) continue;
    seen.add(id);
    ordered.push(id);
  }
  // In 0.4 any number of environments can share a primary directory. Only
  // the registry's explicit account establishes ownership, even for blanks.
  if (workspace?.defaultEnvironmentId != null) return ordered;
  const key = pathKey(workspace?.path);
  if (key === '') return ordered;
  // A provided index is authoritative: `get` returning undefined means "no session in this
  // build has that cwd", not "fall back to a full scan". The `??` fallback here used to run
  // `Object.values(byId).filter(...)` for every workspace with no cwd match, making each build
  // O(workspaces × sessions) again — exactly what `buildPathIndex` exists to avoid.
  const matching = pathIndex
    ? (pathIndex.get(key) ?? [])
    : Object.values(byId ?? {}).filter((session) => pathKey(session?.cwd) === key);
  const stragglers = matching
    .filter((session) => session && !seen.has(session.id) && !isHiddenChild(session))
    .sort((left, right) => relativeKey(left.updatedAt) - relativeKey(right.updatedAt));
  for (const session of stragglers) ordered.push(session.id);
  return ordered;
}

/**
 * The ids of the virtual 未分组 bucket: no workspace accounts for them and no `cwd` matches a
 * registered workspace path. The tree and the drag baseline share the same archive filter.
 *
 * By default archived sessions are excluded because they are not live rows. `includeArchived`
 * is for the virtual archived bucket: the host's archive set is global, so an archived session
 * with no workspace must still have a place to be shown and unarchived.
 *
 * @param {object} input
 * @param {Array} input.workspaces - workspace records
 * @param {Record<string, object>} input.byId - session rows
 * @param {object} [input.sessionIndex] - index of the same list and workspace items
 * @param {Set<string>|null} [input.archived] - global archived ids
 * @param {boolean} [input.includeArchived] - include archived strays as well
 * @returns {string[]} ids in recency order
 */
export function ungroupedSessionIds({ workspaces, byId, sessionIndex, archived = null, includeArchived = false }) {
  const index = sessionIndex ?? createSessionIndex({ workspaces: workspaces ?? [], list: { byId } });
  return includeArchived ? index.ungroupedIds : index.ungroupedIds.filter((id) => !archived?.has?.(id));
}

/**
 * Moves `dragId` next to `targetId` inside `ids`, which is the order the drag operates on.
 * Returns the input unchanged when the target is missing (nothing to anchor the move to).
 */
export function moveWithin(ids, dragId, targetId, position) {
  const next = ids.filter((id) => id !== dragId);
  const at = next.indexOf(targetId);
  if (at < 0) return ids;
  next.splice(position === 'after' ? at + 1 : at, 0, dragId);
  return next;
}

/**
 * Section/group reference reuse.
 *
 * `Section` is memoized on its `section` and `group` props, so a fresh object per build made
 * the memo decorative even after the rows themselves became stable. A candidate is compared
 * against the cached one by a scalar fingerprint plus element-wise identity of its child
 * array: rows/sections are themselves reused, so "same elements in the same order" really
 * does mean "nothing the component reads has changed".
 */
const SECTION_SCALARS = ['kind', 'id', 'name', 'emoji', 'system', 'bare', 'status', 'statusKind', 'collapsed', 'total'];
const GROUP_SCALARS = ['workspaceId', 'title', 'path', 'directoryList', 'status', 'statusKind', 'liveCount', 'archivedCount', 'topicCount', 'collapsed', 'isSelectedWorkspaceFilter', 'virtual'];

function fingerprintOf(value, keys) {
  let out = '';
  for (const key of keys) out += `${value[key] ?? ''}\u0000`;
  return out;
}

function sameElements(left, right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;
  return true;
}

/** Returns the cached object when nothing visible changed, otherwise stores and returns the new one. */
function stabilize(cache, key, value, scalars, childKey) {
  const fingerprint = fingerprintOf(value, scalars);
  const cached = cache.get(key);
  if (cached !== undefined && cached.fingerprint === fingerprint && sameElements(cached.children, value[childKey])) {
    return cached.value;
  }
  cache.set(key, { fingerprint, children: value[childKey], value });
  return value;
}

/** Drops cache entries the current build did not touch (closed workspaces, deleted topics). */
function pruneCache(cache, liveKeys) {
  for (const key of cache.keys()) if (!liveKeys.has(key)) cache.delete(key);
}

const sectionCache = new Map();
const groupCache = new Map();

/**
 * One index per pair of host snapshots. The rail needs the current id and the activity
 * watcher needs the ids, but neither needs a full membership pass while idle. Build that
 * pass on the first request for members and share it across counts, tree and promotion.
 * Returned arrays are read-only baselines: filtering, pinning and manual order come later.
 */
export function createSessionIndex({ workspaces = [], list, ids = Object.keys(list?.byId ?? {}) }) {
  const byId = list?.byId ?? {};
  const members = new Map();
  const recorded = new Map();
  const paths = new Map();
  const pathIndex = new Map();
  const strays = [];
  let indexed = false;
  let ungrouped;

  function indexPaths() {
    if (indexed) return;
    for (const workspace of workspaces) {
      for (const id of workspace.sessionIds ?? []) {
        if (!recorded.has(id)) recorded.set(id, workspace);
      }
      if (workspace.defaultEnvironmentId != null) continue;
      const key = pathKey(workspace.path);
      if (key && !paths.has(key)) paths.set(key, workspace);
    }
    // Many sessions share the exact same cwd. Normalize each spelling only once.
    const keys = new Map();
    for (const id of ids) {
      const session = byId[id];
      if (!session || isHiddenChild(session)) continue;
      if (recorded.has(session.id)) continue;
      const cwd = paths.size ? session.cwd : undefined;
      if (!keys.has(cwd)) keys.set(cwd, pathKey(cwd));
      const key = keys.get(cwd);
      if (paths.has(key)) {
        if (!pathIndex.has(key)) pathIndex.set(key, []);
        pathIndex.get(key).push(session);
      } else {
        strays.push(session);
      }
    }
    indexed = true;
  }

  return {
    ids,
    currentSessionId: mainSessionId(list, ids),
    idsFor(workspace) {
      indexPaths();
      const key = workspace.workspaceId;
      if (!members.has(key)) members.set(key, workspaceSessionIds({ workspace, byId, pathIndex }));
      return members.get(key);
    },
    get ungroupedIds() {
      indexPaths();
      return ungrouped ??= strays
        .sort((left, right) => relativeKey(left.updatedAt) - relativeKey(right.updatedAt))
        .map((session) => session.id);
    },
    workspaceForSession(id, orderedWorkspaces) {
      // The rail's composer alone must not force indexPaths to run. A custom display
      // order can also change the first match when two workspaces share a path.
      if (indexed && !orderedWorkspaces) return recorded.get(id) ?? paths.get(pathKey(byId[id]?.cwd));
      const candidates = orderedWorkspaces ?? workspaces;
      return candidates.find((workspace) => workspace.sessionIds?.includes(id))
        ?? candidates.find((workspace) => workspace.defaultEnvironmentId == null && samePath(workspace.path, byId[id]?.cwd));
    },
  };
}

/**
 * The text a query is matched against: exactly the labels the row and its group show.
 *
 * The session id is deliberately not part of it (a query would otherwise match every hex run of
 * an id), and the group name is the *localized* one, so the English UI finds the default group by
 * "Default" and not only by its stored Chinese name. Shared with `locateSessionPlan`, which has to
 * answer "would the query in force hide this row?" without a second, drifting copy of the rule.
 *
 * @param {string} title - the displayed session title
 * @param {{title?: string, path?: string, directoryList?: string}} workspace - the owning group
 * @param {string|null} topicName - localized group label
 * @returns {string} lower-cased haystack
 */
function searchHaystack(title, workspace, topicName) {
  return `${title} ${workspace.title} ${workspace.directoryList ?? workspace.path ?? ''} ${topicName ?? ''}`.toLowerCase();
}

/**
 * @param {object} input
 * @param {Array} input.items - `useWorkspaces(s => s.items)`
 * @param {object} input.list - `useSessions(s => s)` snapshot
 * @param {object} [input.sessionIndex] - index of the same list and workspace items
 * @param {Set|Array} input.archivedIds - registry-global archive set
 * @param {Set|Array} input.pinnedIds
 * @param {object} input.store - panel store (topics/assignments lookups)
 * @param {object} input.prefs - {workspaceFilter, topicFilter, showArchived, collapsedWorkspaces, collapsedTopics}
 * @param {string} input.query - search text
 * @param {Map} [input.searchHits] - current host search results by session id
 * @param {string[][]} [members] - optional output of ordered member ids per emitted group
 */
export function buildTree({ items, environments, list, sessionIndex, statuses, archivedIds, pinnedIds, topicsOf, assignmentsOf, prefs, query, searchHits, now }, members = null) {
  const workspaces = orderBy(normalizeWorkspaces(items, environments), prefs?.workspaceOrder ?? [], (entry) => entry.workspaceId);
  const archived = toSet(archivedIds);
  const pinned = toSet(pinnedIds);
  // `pinnedSessionIds` is ordered most-recently-pinned first; that order is the tie-break
  // between pinned rows, exactly like the host's own `reconcileManualOrder`.
  const pinnedRank = new Map();
  [...pinned].forEach((id, index) => pinnedRank.set(id, index));
  const byId = list?.byId ?? {};
  const index = sessionIndex ?? createSessionIndex({ workspaces, list });
  const current = index.currentSessionId;
  // The panel's clock has minute precision. Reuse labels across updates in the same minute.
  const minuteNow = Number.isFinite(now) ? Math.floor(now / 60_000) * 60_000 : Date.now();
  const search = String(query ?? '').trim().toLowerCase();
  const workspaceFilter = prefs?.workspaceFilter ?? null;
  const topicFilter = prefs?.topicFilter ?? null;
  const showArchived = Boolean(prefs?.showArchived);
  const collapsedWorkspaces = toSet(prefs?.collapsedWorkspaces);
  const collapsedTopics = toSet(prefs?.collapsedTopics);

  // A topic lives in exactly one workspace, so "only this topic" implies its workspace —
  // otherwise the other workspaces would still render as empty (or, with a clashing title,
  // look like they matched too). `tp_default` exists in *every* workspace, so the pairing the
  // panel writes alongside the filter wins; a preference document written before that pairing
  // existed falls back to the locked workspace `pickTopic` used to write, then to the lookup.
  const topicOwner = topicFilter
    ? prefs?.topicFilterWorkspace
      ?? workspaceFilter
      ?? workspaces.find((workspace) => (topicsOf(workspace.workspaceId) ?? []).some((topic) => topic.id === topicFilter))?.workspaceId
      ?? null
    : null;
  const scopeId = topicOwner ?? workspaceFilter;
  const scoped = scopeId ? workspaces.filter((workspace) => workspace.workspaceId === scopeId) : workspaces;
  const groups = [];
  let matched = 0;
  let truncated = false;
  // Check the localized labels before formatting times, reading statuses and caching rows.
  // Only an actual extra match proves the result was truncated.
  const matches = (title, workspace, topicName, searchHit) => {
    if (!searchHit && !searchHaystack(title, workspace, topicName).includes(search)) return false;
    if (matched >= SEARCH_RESULT_LIMIT) {
      truncated = true;
      return false;
    }
    matched += 1;
    return true;
  };
  // Native order: the provisional New Session leads, then pinned rows in host pin order,
  // then everything else in its existing (manual or recency) order.
  const unpinnedRank = Number.MAX_SAFE_INTEGER;
  const sortRows = (rows) => {
    const rankOf = (row) => (row.archived ? unpinnedRank : pinnedRank.get(row.id) ?? unpinnedRank);
    rows.sort((left, right) => {
      if (left.blank !== right.blank) return left.blank ? -1 : 1;
      return rankOf(left) - rankOf(right);
    });
    return rows;
  };

  for (const workspace of scoped) {
    if (truncated) break;
    // The default group is a reserved, server-managed topic; a snapshot that predates it is
    // patched here so every workspace always renders (and accepts drops into) one.
    let topics = withDefaultTopic(topicsOf(workspace.workspaceId));
    topics = [...topics].sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
    const assignments = assignmentsOf(workspace.workspaceId) ?? {};
    const topicById = new Map(topics.map((topic) => [topic.id, topic]));

    // The same derivation every other surface uses (chip, counts, pickers): an explicit
    // assignment wins, a stale one resolves to the default group, and an unfiled fork follows
    // its source's group until the sidecar catches up.
    const renderedTopicId = (id) => topicOfSession({ id, byId, assignments, topicIds: topicById });

    // The same derivation the panel's drag handler uses (`workspaceSessionIds`): the workspace
    // account first, then cwd-matched stragglers by recency. A drag baseline that disagreed with
    // this order is what made the second drag of a row land somewhere else than the pointer.
    const orderedIds = index.idsFor(workspace);
    // A drag inside a workspace reorders its sessions; the manual list is a permutation of the
    // ids it names, so a session created later keeps the host's position (it does not sink).
    const manualSessions = prefs?.sessionOrder?.[workspace.workspaceId];
    const finalIds = orderBy(orderedIds, manualSessions, (id) => id);

    const rows = [];
    for (const id of finalIds) {
      const session = byId[id];
      const isArchived = archived.has(id);
      if (isHiddenChild(session)) continue;
      if (session?.blank && id !== current) continue;
      if (isArchived && !showArchived) continue;
      if (!session) continue;
      const topicId = renderedTopicId(id);
      const topic = topicById.get(topicId) ?? topicById.get(DEFAULT_TOPIC_ID) ?? null;
      // A topic filter means "only this folder" — archived rows stay only when they belong
      // to that topic, so the bucket never shows unrelated history.
      if (topicFilter && topic?.id !== topicFilter) continue;
      const searchHit = search ? searchHits?.get(id) : undefined;
      const title = sessionTitle(session, searchHit);
      const topicName = topic ? topicLabel(topic) : null;
      if (search && !matches(title, workspace, topicName, searchHit)) {
        if (truncated) break;
        continue;
      }
      rows.push(makeRow(session, {
        title,
        searchHit,
        current,
        archived,
        pinned,
        statuses,
        now: minuteNow,
        workspaceId: workspace.workspaceId,
        workspaceTitle: workspace.title,
        topicId: topic?.id ?? DEFAULT_TOPIC_ID,
        topicName,
        topicEmoji: topic?.emoji ?? '',
      }));
    }

    // Native order: the provisional New Session leads, then pinned rows in host pin order,
    // then everything else in its existing (manual or recency) order. Sections filter this
    // list, so each bucket gets the same treatment without pinned rows leaving their topic.
    sortRows(rows);

    // One pass instead of one `live.filter()` per topic: a workspace with 10 groups and 5000
    // rows used to walk the whole row list ten times on every build.
    const liveByTopic = new Map();
    const archivedRows = [];
    for (const row of rows) {
      if (row.archived) {
        archivedRows.push(row);
        continue;
      }
      const bucket = liveByTopic.get(row.topicId);
      if (bucket) bucket.push(row);
      else liveByTopic.set(row.topicId, [row]);
    }

    const sections = [];
    // Search opens every bucket, so the effective `collapsed` is folded into the objects below
    // (and therefore into their fingerprints) instead of being patched afterwards: these objects
    // are cached and shared with the previous build, so mutating one in place would poison the
    // next tick.
    for (const topic of topics) {
      const topicRows = liveByTopic.get(topic.id) ?? [];
      if (topicRows.length === 0 && search) continue;
      const status = aggregateStatus(topicRows);
      const key = `${workspace.workspaceId}:${topic.id}`;
      sections.push(stabilize(sectionCache, key, {
        kind: 'topic',
        id: topic.id,
        name: topicLabel(topic),
        emoji: topic.emoji ?? '',
        system: topic.system === true,
        rows: topicRows,
        status: status.state,
        statusKind: status.kind,
        collapsed: search ? false : collapsedTopics.has(key),
        total: topicRows.length,
      }, SECTION_SCALARS, 'rows'));
    }
    if (archivedRows.length > 0) {
      const key = `${workspace.workspaceId}:archived`;
      sections.push(stabilize(sectionCache, key, { kind: 'archived', id: '__archived__', name: null, emoji: '', rows: archivedRows, status: null, statusKind: null, collapsed: search ? false : collapsedWorkspaces.has(key), total: archivedRows.length }, SECTION_SCALARS, 'rows'));
    }

    // A search that matched nothing in this workspace must not leave an empty header behind;
    // with one header per workspace the "no matches" state would otherwise be unreachable.
    if (search && sections.length === 0) continue;
    // The workspace overview uses manual order before pinning, including filtered rows.
    members?.push(finalIds);
    const workspaceStatus = aggregateMembers(finalIds, {
      byId,
      archived,
      current,
      statuses,
    });
    groups.push(stabilize(groupCache, workspace.workspaceId, {
      workspaceId: workspace.workspaceId,
      title: workspace.title,
      path: workspace.path,
      directoryList: workspace.directoryList,
      sections,
      status: workspaceStatus.state,
      statusKind: workspaceStatus.kind,
      liveCount: rows.length - archivedRows.length,
      archivedCount: archivedRows.length,
      topicCount: topics.length,
      collapsed: search ? false : collapsedWorkspaces.has(workspace.workspaceId),
      isSelectedWorkspaceFilter: workspaceFilter === workspace.workspaceId,
    }, GROUP_SCALARS, 'sections'));
  }

  // The native browser trails a virtual 未分组 workspace for sessions no workspace
  // accounts for. It stays out of filters (those are workspace-scoped) and out of the
  // workspace order. Live strays hang directly off the group header; archived strays need
  // their own bucket here too — the host archive set is global, and without this bucket an
  // archived session with no workspace disappears from the panel with no way to unarchive it.
  if (!truncated && !workspaceFilter && !topicFilter) {
    const idOrder = prefs?.sessionOrder?.[UNGROUPED_WORKSPACE_ID];
    const orderedStrays = orderBy(ungroupedSessionIds({ sessionIndex: index, archived }), idOrder);
    const archivedStrays = showArchived
      ? orderBy(index.ungroupedIds.filter((id) => archived.has(id)), idOrder)
      : [];
    const defaultName = t('topic.default');
    const ungrouped = { title: t('group.ungrouped'), path: '' };
    const rows = [];
    const archivedRows = [];
    const collect = (ids, archivedSection) => {
      for (const id of ids) {
        if (truncated) break;
        const session = byId[id];
        if (!session) continue;
        if (isHiddenChild(session)) continue;
        if (session.blank && id !== current) continue;
        const searchHit = search ? searchHits?.get(id) : undefined;
        const title = sessionTitle(session, searchHit);
        if (search && !matches(title, ungrouped, defaultName, searchHit)) continue;
        const row = makeRow(session, {
          title,
          searchHit,
          current,
          archived,
          pinned,
          statuses,
          now: minuteNow,
          workspaceId: UNGROUPED_WORKSPACE_ID,
          workspaceTitle: ungrouped.title,
          topicId: DEFAULT_TOPIC_ID,
          topicName: defaultName,
          topicEmoji: '',
        });
        (archivedSection ? archivedRows : rows).push(row);
      }
    };
    collect(orderedStrays, false);
    collect(archivedStrays, true);
    if (rows.length > 0) sortRows(rows);
    if (archivedRows.length > 0) sortRows(archivedRows);
    if (rows.length > 0 || archivedRows.length > 0) {
      const sections = [];
      if (rows.length > 0) {
        const status = aggregateStatus(rows);
        sections.push(stabilize(sectionCache, `${UNGROUPED_WORKSPACE_ID}:${DEFAULT_TOPIC_ID}`, {
          kind: 'topic',
          id: DEFAULT_TOPIC_ID,
          name: defaultName,
          emoji: '',
          system: true,
          // 未分组 is a bucket, not a workspace that groups anything: its rows hang directly
          // off the workspace header instead of a "default group" row.
          bare: true,
          rows,
          status: status.state,
          statusKind: status.kind,
          collapsed: false,
          total: rows.length,
        }, SECTION_SCALARS, 'rows'));
      }
      if (archivedRows.length > 0) {
        sections.push(stabilize(sectionCache, `${UNGROUPED_WORKSPACE_ID}:archived`, {
          kind: 'archived',
          id: '__archived__',
          name: null,
          emoji: '',
          rows: archivedRows,
          status: null,
          statusKind: null,
          collapsed: search ? false : collapsedWorkspaces.has(`${UNGROUPED_WORKSPACE_ID}:archived`),
          total: archivedRows.length,
        }, SECTION_SCALARS, 'rows'));
      }
      // Archived strays also have updatable rows. aggregateMembers skips archived ids.
      members?.push(archivedStrays.length ? orderedStrays.concat(archivedStrays) : orderedStrays);
      const workspaceStatus = aggregateMembers(orderedStrays, {
        byId,
        archived,
        current,
        statuses,
      });
      groups.push(stabilize(groupCache, UNGROUPED_WORKSPACE_ID, {
        workspaceId: UNGROUPED_WORKSPACE_ID,
        title: ungrouped.title,
        path: '',
        sections,
        status: workspaceStatus.state,
        statusKind: workspaceStatus.kind,
        liveCount: rows.length,
        archivedCount: archivedRows.length,
        topicCount: rows.length > 0 ? 1 : 0,
        collapsed: search ? false : collapsedWorkspaces.has(UNGROUPED_WORKSPACE_ID),
        isSelectedWorkspaceFilter: false,
        virtual: true,
      }, GROUP_SCALARS, 'sections'));
    }
  }

  // The tinted folder is the one the user is looking at: the explicit workspace filter when
  // one is set, otherwise the workspace that owns the session on screen (native behaviour).
  const ordered = prefs?.workspaceOrder?.length ? workspaces : undefined;
  const highlightedWorkspaceId = workspaceFilter ?? (current ? index.workspaceForSession(current, ordered)?.workspaceId : null) ?? null;

  // A closed workspace or a deleted topic must not leave a cached row/section/group behind:
  // the module lives as long as the page, so anything unmatched here would never be freed.
  const liveGroupKeys = new Set(groups.map((group) => group.workspaceId));
  pruneCache(groupCache, liveGroupKeys);
  const liveSectionKeys = new Set();
  const liveRowIds = new Set();
  for (const group of groups) {
    for (const section of group.sections) {
      liveSectionKeys.add(section.kind === 'archived' ? `${group.workspaceId}:archived` : `${group.workspaceId}:${section.id}`);
      for (const row of section.rows) liveRowIds.add(row.id);
    }
  }
  pruneCache(sectionCache, liveSectionKeys);
  pruneCache(rowCache, liveRowIds);

  return { groups, search, searchHits, truncated, matched, currentSessionId: current, currentWorkspaceId: highlightedWorkspaceId };
}

// Usually one owner. A recorded workspace and a cwd match (or two matching paths)
// can display the same session in different groups.
function indexOwners(members) {
  const owners = new Map();
  members.forEach((ids, index) => {
    for (const id of ids) {
      const owner = owners.get(id);
      if (owner === undefined) owners.set(id, index);
      else if (typeof owner === 'number') owners.set(id, new Set([owner, index]));
      else owner.add(index);
    }
  });
  return owners;
}

// Copy only the fields the model reads. A host can reuse a status object or its
// nested pendingInteraction in a new Map. A removed entry restores session.running.
function statusSnapshot(statuses, byId) {
  const snapshot = new Map();
  if (statuses) {
    for (const [id, status] of statuses) {
      const session = byId[id];
      if (!session) continue;
      const fallback = Boolean(session.running);
      const fields = statusFields(status, fallback);
      // A dense catalog can include thousands of idle sessions. Absence has exactly
      // the same meaning as an explicit entry that agrees with the fallback.
      if (fields.running !== fallback || fields.completed || fields.pendingKind) snapshot.set(id, fields);
    }
  }
  return snapshot;
}

function changedStatusIds(before, after) {
  const ids = new Set();
  for (const [id, next] of after) {
    const old = before.get(id);
    if (!old || old.running !== next.running || old.completed !== next.completed || old.pendingKind !== next.pendingKind) {
      ids.add(id);
    }
  }
  for (const id of before.keys()) if (!after.has(id)) ids.add(id);
  return ids;
}

function affectedGroups(ids, owners) {
  const groups = new Set();
  for (const id of ids) {
    const owner = owners.get(id);
    if (typeof owner === 'number') groups.add(owner);
    else if (owner) {
      for (const index of owner) groups.add(index);
    }
  }
  return groups;
}

function refreshGroup(group, members, changed, previousTime, context) {
  const tick = previousTime !== context.now;
  let sections = group.sections;
  for (let i = 0; i < group.sections.length; i++) {
    const section = group.sections[i];
    let rows = section.rows;
    for (let j = 0; j < rows.length; j++) {
      const row = rows[j];
      const timeChanged = tick && relativeTimeChanged(row.updatedAt, previousTime, context.now);
      if (!timeChanged && !changed?.has(row.id)) continue;
      // Reuse the resolved title and placement. The context supplies the current
      // status table, clock and membership sets expected by makeRow.
      const next = makeRow(context.byId[row.id], { ...row, ...context });
      if (next === row) continue;
      if (rows === section.rows) rows = rows.slice();
      rows[j] = next;
    }
    if (rows === section.rows) continue;
    const next = { ...section, rows };
    if (changed && section.kind !== 'archived') {
      const status = aggregateStatus(rows);
      next.status = status.state;
      next.statusKind = status.kind;
    }
    if (sections === group.sections) sections = sections.slice();
    const key = `${group.workspaceId}:${section.kind === 'archived' ? 'archived' : section.id}`;
    sections[i] = stabilize(sectionCache, key, next, SECTION_SCALARS, 'rows');
  }
  if (!changed && sections === group.sections) return group;
  // A hidden warning can change the overview even if no visible section changed.
  const { state: status, kind: statusKind } = changed
    ? aggregateMembers(members, context)
    : { state: group.status, kind: group.statusKind };
  if (sections === group.sections && status === group.status && statusKind === group.statusKind) return group;
  const next = { ...group, sections, status, statusKind };
  return stabilize(groupCache, group.workspaceId, next, GROUP_SCALARS, 'sections');
}

/**
 * One projection per immutable set of structural inputs. The panel replaces it on any
 * change to membership, grouping, filters or order. Status and clock updates cannot
 * move rows, so they only copy changed paths, retaining the last tree and no history.
 */
export function createTreeProjection(input) {
  const byId = input.list?.byId ?? {};
  const archived = toSet(input.archivedIds);
  const pinned = toSet(input.pinnedIds);
  let tree, members, owners, previousStatuses, previousTime, language;
  return ({ statuses, now }) => {
    const time = Math.floor((Number.isFinite(now) ? now : Date.now()) / 60_000) * 60_000;
    // The host supplies a Map. Legacy get-only adapters cannot enumerate removals.
    const snapshot = statuses == null || statuses instanceof Map ? statusSnapshot(statuses, byId) : null;
    if (!snapshot || !previousStatuses || language !== getLanguage()) {
      members = snapshot ? [] : null;
      owners = null;
      tree = buildTree({ ...input, archivedIds: archived, pinnedIds: pinned, statuses, now: time }, members);
      language = getLanguage();
    } else {
      const ids = changedStatusIds(previousStatuses, snapshot);
      // Many structural snapshots are replaced before a status update arrives.
      // Only the first real change needs to index their ordered member lists.
      if (ids.size) owners ??= indexOwners(members);
      const affected = ids.size ? affectedGroups(ids, owners) : null;
      const context = { byId, archived, pinned, statuses, now: time, current: tree.currentSessionId };
      let groups = tree.groups;
      for (let i = 0; i < groups.length; i++) {
        const changed = affected?.has(i) ? ids : null;
        if (!changed && time === previousTime) continue;
        const next = refreshGroup(groups[i], members[i], changed, previousTime, context);
        if (next === groups[i]) continue;
        if (groups === tree.groups) groups = groups.slice();
        groups[i] = next;
      }
      if (groups !== tree.groups) tree = { ...tree, groups };
    }
    previousStatuses = snapshot;
    previousTime = time;
    return tree;
  };
}

/**
 * The first row matching `id`, with everything a caller needs to point at it on screen.
 *
 * @param {Array} groups - tree groups
 * @param {string} id - session id
 * @returns {{group: object, section: object, row: object, rowIndex: number, workspaceId: string,
 *   sectionKey: string}|null}
 */
function findSessionRow(groups, id) {
  for (const group of groups ?? []) {
    for (const section of group.sections ?? []) {
      const rowIndex = section.rows.findIndex((row) => row.id === id);
      if (rowIndex < 0) continue;
      // Archived rows get their own section but are collapsed through the workspace-level list,
      // which is exactly the composite key `sectionKey` (and the chevron) writes.
      const sectionKey = section.kind === 'archived' ? `${group.workspaceId}:archived` : `${group.workspaceId}:${section.id}`;
      return { group, section, row: section.rows[rowIndex], rowIndex, workspaceId: group.workspaceId, sectionKey };
    }
  }
  return null;
}

/**
 * Where the session the main view is showing lives in the tree, and what currently hides it.
 *
 * The panel could already land a freshly created *topic* in view, but nothing answered "where is
 * the conversation open on the right?". The report behind this: the chat is open while its
 * workspace — or its group — is folded on the left, so the row cannot be found without opening
 * groups one by one. That fold is only one of the ways a row goes missing, so the plan names
 * every one of them separately and lets the caller act on each.
 *
 * Membership is asked of the *unfiltered* projection: the rendered tree deliberately omits rows
 * hidden by a query, by a workspace/topic filter or by the archived switch, which is what a
 * "where is it?" question must see through. The plan is one extra `buildTree` with every display
 * filter opened, compared against the preferences actually in force. That costs about one
 * ordinary rebuild and runs only when the user asks for it; re-deriving membership, group and
 * rank by hand here would be a second copy of `buildTree`'s rules to keep in sync forever.
 *
 * Two fields describe preferences rather than the screen: `collapsedWorkspace`/`collapsedSection`
 * say what the preference document folds, and a search opens every bucket without touching them.
 * `needsReveal` is about paging only. A session accounted by two workspaces renders twice; the
 * plan reports the first row (the panel highlights every row with that id, the scroll picks the
 * first).
 *
 * @param {object} input
 * @param {object} input.tree - the projection the panel is rendering right now
 * @param {Array} input.items - workspace records
 * @param {object} input.list - session snapshot (`byId`, `current`)
 * @param {object} input.prefs - preferences in force (`collapsedWorkspaces`, `collapsedTopics`, …)
 * @param {string|null} [input.currentId] - session to locate; defaults to the tree's current one
 * @returns {{found: boolean, reason?: 'no-current'|'unknown'|'subagent'|'absent',
 *   sessionId: string|null, workspaceId?: string, sectionKey?: string, rowIndex?: number,
 *   title?: string, archived?: boolean, collapsedWorkspace?: boolean, collapsedSection?: boolean,
 *   needsReveal?: boolean, hiddenSearch?: boolean, hiddenFilter?: boolean,
 *   hiddenArchived?: boolean, hiddenLimit?: boolean}}
 */
export function locateSessionPlan({ tree, items, environments, list, sessionIndex, statuses, archivedIds, pinnedIds, topicsOf, assignmentsOf, prefs, now, currentId = null }) {
  const sessionId = currentId ?? tree?.currentSessionId ?? sessionIndex?.currentSessionId ?? mainSessionId(list) ?? null;
  if (!sessionId) return { found: false, reason: 'no-current', sessionId: null };
  const session = list?.byId?.[sessionId];
  if (!session) return { found: false, reason: 'unknown', sessionId };
  // Subagent children are filtered out of every list on purpose (their parent leads to them);
  // saying so is better than scrolling to nowhere.
  if (isHiddenChild(session)) return { found: false, reason: 'subagent', sessionId };

  const wide = buildTree({
    items,
    environments,
    list,
    sessionIndex,
    statuses,
    archivedIds,
    pinnedIds,
    topicsOf,
    assignmentsOf,
    now,
    prefs: {
      ...prefs,
      workspaceFilter: null,
      topicFilter: null,
      topicFilterWorkspace: null,
      showArchived: true,
      collapsedWorkspaces: [],
      collapsedTopics: [],
    },
    query: '',
  });
  const where = findSessionRow(wide.groups, sessionId);
  if (!where) return { found: false, reason: 'absent', sessionId };

  const live = findSessionRow(tree?.groups, sessionId);
  const hidden = live === null;
  const collapsedWorkspaces = toSet(prefs?.collapsedWorkspaces);
  const collapsedTopics = toSet(prefs?.collapsedTopics);
  const revealed = toSet(prefs?.revealedBuckets);
  const query = String(tree?.search ?? '');
  const workspaceFilter = prefs?.workspaceFilter ?? null;
  const topicFilter = prefs?.topicFilter ?? null;
  // Each reason is attributed on its own: clearing a filter that was not hiding the row (or
  // switching 已归档 on for an unarchived one) would rewrite a choice the user did make.
  const matchesQuery = Boolean(query) && (tree.searchHits?.has(sessionId)
    || searchHaystack(where.row.title, where.group, where.row.topicName).includes(query));
  const hiddenSearch = hidden && Boolean(query) && !matchesQuery;
  // The tree scopes a topic filter to exactly one workspace (`topicOwner ?? workspaceFilter`), so
  // the attribution has to compare against that scope, not just the filter id: a document that
  // carries `topicFilter` alone (written before the pairing existed) falls back to the first
  // workspace that owns the id, and rows elsewhere are hidden by that scope.
  const topicOwner = topicFilter
    ? (prefs?.topicFilterWorkspace
      ?? workspaceFilter
      ?? (items ?? []).find((workspace) => (topicsOf?.(workspace?.workspaceId) ?? []).some((topic) => topic?.id === topicFilter))?.workspaceId
      ?? null)
    : null;
  const scopeId = topicOwner ?? workspaceFilter;
  const hiddenFilter = hidden && ((Boolean(scopeId) && where.workspaceId !== scopeId)
    || (Boolean(topicFilter) && where.row.topicId !== topicFilter));
  const hiddenArchived = hidden && where.row.archived === true && !prefs?.showArchived;
  return {
    found: true,
    sessionId,
    title: where.row.title ?? '',
    workspaceId: where.workspaceId,
    sectionKey: where.sectionKey,
    rowIndex: where.rowIndex,
    archived: where.row.archived === true,
    collapsedWorkspace: collapsedWorkspaces.has(where.workspaceId),
    collapsedSection: where.section.kind === 'archived'
      ? collapsedWorkspaces.has(where.sectionKey)
      : collapsedTopics.has(where.sectionKey),
    // The rendered bucket pages from `REVEAL_LIMIT`, so the index that decides "is the row past
    // the first page?" has to be the index in the tree that is actually shown. The unfiltered
    // index is only the fallback for a hidden row: after the command clears what hides it, that
    // projection is the one that renders. Using the unfiltered index for a row already on screen
    // persisted a reveal the user never asked for.
    needsReveal: (live ? live.rowIndex : where.rowIndex) >= REVEAL_LIMIT && !revealed.has(where.sectionKey),
    hiddenSearch,
    hiddenFilter,
    hiddenArchived,
    // A search that hit the result cap drops every match after the 100th, and the row's own
    // haystack still matches the query — dropping the query is the only way to bring it back.
    // Without this reason the command reported success and then did nothing at all.
    hiddenLimit: hidden && tree?.truncated === true && matchesQuery
      && !hiddenSearch && !hiddenFilter && !hiddenArchived,
  };
}

/** The workspace records the rail, composer chip and filter reconciler read, without counts. */
export function buildWorkspaceList({ items, environments }) {
  return normalizeWorkspaces(items, environments);
}

/**
 * Adds the per-workspace session counts the header renders.
 *
 * The count is the same set the tree renders (`workspaceSessionIds`): the workspace's account
 * plus cwd-matched stragglers on legacy hosts. Counting only `workspace.sessionIds` made the dropdown say
 * "0 sessions" for a workspace whose reopened history the host had not accounted yet, while the
 * tree showed those rows right below it.
 *
 * Split from `buildWorkspaceList` because the list is needed while the panel is collapsed, but
 * the counts are only painted by the tree's header. Recomputing `workspaceSessionIds` for every
 * list publish rebuilt a `byId` path index and walked every workspace's sessions to feed a
 * component that was not mounted.
 */
export function withWorkspaceCounts({ workspaces, list, archivedIds, sessionIndex }) {
  const archived = toSet(archivedIds);
  const byId = list?.byId ?? {};
  const index = sessionIndex ?? createSessionIndex({ workspaces, list });
  const current = index.currentSessionId;
  return workspaces.map((workspace) => {
    const ids = index.idsFor(workspace);
    let visibleCount = 0;
    let archivedCount = 0;
    for (const id of ids) {
      const session = byId[id];
      if (archived.has(id)) archivedCount += 1;
      else if (session && !isHiddenChild(session) && !(session.blank && id !== current)) visibleCount += 1;
    }
    return { ...workspace, visibleCount, archivedCount };
  });
}

export function buildWorkspaceOptions({ items, environments, list, archivedIds }) {
  return withWorkspaceCounts({ workspaces: buildWorkspaceList({ items, environments }), list, archivedIds });
}

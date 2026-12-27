import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTree, buildWorkspaceList, buildWorkspaceOptions, createSessionIndex, createTreeProjection, withWorkspaceCounts, locateSessionPlan, mainSessionId, basename, samePath, moveWithin, orderByManual, promoteSessionOrder, REVEAL_LIMIT, SEARCH_RESULT_LIMIT, isSideThread, sideThreadOwner, topicOfSession, ungroupedSessionIds, workspaceSessionIds, DEFAULT_TOPIC_ID, UNGROUPED_WORKSPACE_ID } from '../client/model.js';
import { getLanguage, locale, setLanguage } from '../client/i18n.js';
import { formatRelative, relativeTimeChanged } from '../client/time.js';

const WS_A = 'ws_a';
const WS_B = 'ws_b';

function fixture({ topics = {}, assignments = {} } = {}) {
  const items = [
    { workspaceId: WS_A, path: 'D:/work/alpha', title: 'Alpha', sessionIds: ['ses_1', 'ses_2', 'ses_3', 'ses_arch', 'ses_sub', 'ses_blank'], createdAt: 1, updatedAt: 10 },
    { workspaceId: WS_B, path: 'D:/work/beta', title: 'Beta', sessionIds: ['ses_9'], createdAt: 2, updatedAt: 20 },
  ];
  const byId = {
    ses_1: { id: 'ses_1', displayTitle: '设计讨论', cwd: 'D:/work/alpha', updatedAt: 500, running: true, blank: false, retainedBy: { mainView: 1 } },
    ses_2: { id: 'ses_2', displayTitle: 'API 排查', cwd: 'D:/work/alpha', updatedAt: 400 },
    ses_3: { id: 'ses_3', displayTitle: '登录问题', cwd: 'D:/work/alpha', updatedAt: 300 },
    ses_arch: { id: 'ses_arch', displayTitle: '归档会话', cwd: 'D:/work/alpha', updatedAt: 200 },
    ses_sub: { id: 'ses_sub', displayTitle: '子智能体', cwd: 'D:/work/alpha', updatedAt: 150, origin: 'subagent', parentId: 'ses_1' },
    // 0.2.3 hidden children: a native side thread carries `origin: 'side'` (no title prefix).
    ses_side: { id: 'ses_side', displayTitle: '侧边对话', cwd: 'D:/work/alpha', updatedAt: 160, origin: 'side', parentId: 'ses_1' },
    ses_blank: { id: 'ses_blank', displayTitle: '', cwd: 'D:/work/alpha', updatedAt: 140, blank: true },
    ses_9: { id: 'ses_9', displayTitle: 'Beta 会话', cwd: 'D:/work/beta', updatedAt: 900 },
  };
  const list = { ids: Object.keys(byId), byId, current: 'ses_1', phase: 'ready' };
  const archivedIds = ['ses_arch'];
  const pinnedIds = ['ses_3'];
  const topicsOf = (workspaceId) => topics[workspaceId] ?? [];
  const assignmentsOf = (workspaceId) => assignments[workspaceId] ?? {};
  return { items, list, archivedIds, pinnedIds, topicsOf, assignmentsOf };
}

const flatten = (group) => group.sections.flatMap((section) => section.rows.map((row) => row.id));
const sectionIds = (group) => group.sections.map((section) => `${section.kind}:${section.name ?? ''}`);

test('mirrors native visibility: hidden children (subagents and side threads) and non-current blanks are hidden', () => {
  const built = buildTree({ ...fixture(), prefs: {}, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  assert.equal(flatten(alpha).includes('ses_sub'), false);
  assert.equal(flatten(alpha).includes('ses_side'), false, 'a 0.2.3 side thread is a hidden child too');
  assert.equal(flatten(alpha).includes('ses_blank'), false);
  assert.equal(flatten(alpha).includes('ses_arch'), false, 'archived hidden by default');
  assert.equal(built.currentSessionId, 'ses_1');
  assert.equal(mainSessionId({ ids: [], byId: { a: { id: 'a' }, b: { id: 'b', retainedBy: { mainView: 2 } } }, current: 'a' }), 'b');
});

test('archived sessions appear in their own bucket when enabled', () => {
  const built = buildTree({ ...fixture(), prefs: { showArchived: true }, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  assert.deepEqual(sectionIds(alpha).filter((entry) => entry.startsWith('archived')), ['archived:']);
  const archived = alpha.sections.find((section) => section.kind === 'archived');
  assert.deepEqual(archived.rows.map((row) => row.id), ['ses_arch']);
  assert.equal(archived.rows[0].archived, true);
});

test('topics folder the sessions and unassigned ones land in the default group', () => {
  const topics = { [WS_A]: [{ id: 'tp_1', name: '设计', emoji: '{1F4A1}', order: 0 }, { id: 'tp_2', name: '排查', emoji: '{1F3A8}', order: 1 }] };
  const assignments = { [WS_A]: { ses_1: 'tp_1', ses_2: 'tp_2', ses_arch: 'tp_1' } };
  const built = buildTree({ ...fixture({ topics, assignments }), prefs: {}, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  assert.deepEqual(sectionIds(alpha), ['topic:默认分组', 'topic:设计', 'topic:排查'], 'the system default group leads');
  const fallback = alpha.sections[0];
  assert.equal(fallback.id, DEFAULT_TOPIC_ID);
  assert.equal(fallback.system, true);
  assert.deepEqual(fallback.rows.map((row) => row.id), ['ses_3'], 'unassigned sessions live in the default group');
  const design = alpha.sections[1];
  assert.deepEqual(design.rows.map((row) => row.id), ['ses_1']);
  assert.equal(design.rows[0].topicEmoji, '{1F4A1}');
  assert.equal(alpha.topicCount, 3);
  assert.equal(alpha.liveCount, 3);
});

test('a fork with no assignment yet renders in its source group, not the default one', () => {
  // The host publishes the child before the panel's own assignment write lands. Rendering the
  // raw assignment map made the row appear in the default bucket for that round trip, so the
  // projection derives the group from `parentId` until the sidecar catches up.
  const topics = {
    [WS_A]: [
      { id: 'tp_1', name: '设计', order: 0 },
      { id: 'tp_2', name: '排查', order: 1 },
    ],
  };
  const base = fixture({ topics, assignments: { [WS_A]: { ses_1: 'tp_1' } } });
  base.items[0].sessionIds = [...base.items[0].sessionIds, 'ses_fork', 'ses_grandchild', 'ses_default_fork', 'ses_explicit_fork'];
  base.list.byId = {
    ...base.list.byId,
    ses_fork: { id: 'ses_fork', displayTitle: '分叉', cwd: 'D:/work/alpha', updatedAt: 600, parentId: 'ses_1' },
    ses_grandchild: { id: 'ses_grandchild', displayTitle: '再分叉', cwd: 'D:/work/alpha', updatedAt: 700, parentId: 'ses_fork' },
    ses_default_fork: { id: 'ses_default_fork', displayTitle: '默认分叉', cwd: 'D:/work/alpha', updatedAt: 800, parentId: 'ses_3' },
    ses_explicit_fork: { id: 'ses_explicit_fork', displayTitle: '已移动分叉', cwd: 'D:/work/alpha', updatedAt: 900, parentId: 'ses_1' },
  };
  base.list.ids.push('ses_fork', 'ses_grandchild', 'ses_default_fork', 'ses_explicit_fork');
  // An explicit assignment outranks inheritance: a child the user already moved stays put.
  base.assignmentsOf = (workspaceId) => (workspaceId === WS_A
    ? { ses_1: 'tp_1', ses_explicit_fork: 'tp_2' }
    : {});

  const built = buildTree({ ...base, prefs: {}, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  const byTopic = (id) => alpha.sections.find((section) => section.id === id);
  assert.deepEqual(byTopic('tp_1').rows.map((row) => row.id), ['ses_1', 'ses_fork', 'ses_grandchild'], 'the fork and its own fork lead inside the source group');
  assert.deepEqual(byTopic(DEFAULT_TOPIC_ID).rows.map((row) => row.id), ['ses_3', 'ses_2', 'ses_default_fork'], 'a fork of an unfiled session stays in the default group');
  assert.deepEqual(byTopic('tp_2').rows.map((row) => row.id), ['ses_explicit_fork'], 'an explicit assignment wins over the inherited group');
});

test('a workspace with topics keeps its empty folders so they stay clickable', () => {
  const topics = { [WS_A]: [{ id: 'tp_empty', name: '空主题', emoji: '{1F6E0}', order: 0 }] };
  const built = buildTree({ ...fixture({ topics }), prefs: {}, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  assert.equal(alpha.sections.some((section) => section.name === '空主题' && section.rows.length === 0), true);
});

test('pinned sessions lead their own bucket in host pin order', () => {
  const topics = {
    [WS_A]: [
      { id: 'tp_1', name: '设计', emoji: '{1F4A1}', order: 0 },
      { id: 'tp_2', name: '排查', emoji: '{1F3A8}', order: 1 },
    ],
  };
  // Most recently pinned first — the host returns the complete pin set in that order.
  const assignments = { [WS_A]: { ses_1: 'tp_1', ses_2: 'tp_1', ses_3: 'tp_2' } };
  const built = buildTree({ ...fixture({ topics, assignments }), pinnedIds: ['ses_2', 'ses_3'], prefs: {}, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  const design = alpha.sections.find((section) => section.id === 'tp_1');
  const triage = alpha.sections.find((section) => section.id === 'tp_2');
  assert.deepEqual(design.rows.map((row) => row.id), ['ses_2', 'ses_1'], 'pinned row leads its topic');
  assert.deepEqual(triage.rows.map((row) => row.id), ['ses_3'], 'pinning never pulls a row out of its topic');
  assert.equal(design.rows[0].pinned, true);
});

test('pinned sessions lead the default group too', () => {
  const built = buildTree({ ...fixture(), pinnedIds: ['ses_3'], prefs: {}, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  const fallback = alpha.sections.find((section) => section.id === DEFAULT_TOPIC_ID);
  assert.deepEqual(fallback.rows.map((row) => row.id), ['ses_3', 'ses_1', 'ses_2'], 'unpinned rows keep their relative order');
});

test('host statuses drive rows and roll up with pending > completed > running', () => {
  const topics = {
    [WS_A]: [
      { id: 'tp_1', name: '设计', emoji: '{1F4A1}', order: 0 },
      { id: 'tp_2', name: '排查', emoji: '{1F3A8}', order: 1 },
    ],
  };
  const assignments = { [WS_A]: { ses_1: 'tp_1', ses_2: 'tp_2', ses_3: 'tp_2', ses_arch: 'tp_1' } };
  const statuses = new Map([
    ['ses_1', { running: true, pendingInteraction: { kind: 'question' } }],
    ['ses_2', { running: false, completionUnread: true }],
    ['ses_3', { running: true }],
    ['ses_arch', { pendingInteraction: { kind: 'approval' } }],
  ]);
  const built = buildTree({ ...fixture({ topics, assignments }), statuses, prefs: { showArchived: true }, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  const design = alpha.sections.find((section) => section.id === 'tp_1');
  const triage = alpha.sections.find((section) => section.id === 'tp_2');
  const archived = alpha.sections.find((section) => section.kind === 'archived');
  const pending = design.rows.find((row) => row.id === 'ses_1');
  const completed = triage.rows.find((row) => row.id === 'ses_2');
  const running = triage.rows.find((row) => row.id === 'ses_3');

  assert.equal(pending.pendingKind, 'question');
  assert.equal(pending.status, 'warning', 'a pending question wins over the live run');
  assert.equal(pending.running, true);
  assert.equal(completed.completed, true);
  assert.equal(completed.status, 'done');
  assert.equal(running.status, 'ongoing');
  assert.equal(design.status, 'warning');
  assert.equal(triage.status, 'done', 'an unread completion outranks a running sibling');
  assert.equal(alpha.status, 'warning', 'the workspace takes the strongest topic status');
  assert.equal(archived.status, null, 'archived rows never surface a status');
});

test('workspace status is an overview that ignores topic and search filters', () => {
  const topics = {
    [WS_A]: [
      { id: 'tp_1', name: '设计', order: 0 },
      { id: 'tp_2', name: '排查', order: 1 },
    ],
  };
  const assignments = { [WS_A]: { ses_1: 'tp_1', ses_2: 'tp_2', ses_3: 'tp_2' } };
  const statuses = new Map([
    ['ses_1', { pendingInteraction: { kind: 'question' } }],
    ['ses_2', { running: true }],
  ]);
  const base = { ...fixture({ topics, assignments }), statuses };

  const filtered = buildTree({ ...base, prefs: { topicFilter: 'tp_2' }, query: '' });
  const alpha = filtered.groups.find((group) => group.workspaceId === WS_A);
  assert.equal(alpha.status, 'warning', 'a pending row hidden by the topic filter still warns');
  assert.equal(alpha.sections.find((section) => section.id === 'tp_2').status, 'ongoing', 'the visible topic keeps its own status');

  const searched = buildTree({ ...base, prefs: {}, query: 'API' });
  const searchedAlpha = searched.groups.find((group) => group.workspaceId === WS_A);
  assert.equal(searchedAlpha.status, 'warning', 'a search does not hide the workspace overview');
  assert.deepEqual(flatten(searchedAlpha), ['ses_2']);
});

test('a topic filter locks the workspace it was opened from when ids are shared', () => {
  // Every workspace owns a virtual tp_default, so the id alone cannot identify the scope.
  const scoped = buildTree({
    ...fixture(),
    prefs: { topicFilter: DEFAULT_TOPIC_ID, workspaceFilter: WS_B },
    query: '',
  });
  assert.deepEqual(scoped.groups.map((group) => group.workspaceId), [WS_B]);
  assert.equal(scoped.currentWorkspaceId, WS_B, 'the locked workspace is the highlighted one');
});

test('workspace filter scopes the tree, topic filter keeps only that folder', () => {
  const topics = { [WS_A]: [{ id: 'tp_1', name: '设计', emoji: '{1F4A1}', order: 0 }], [WS_B]: [{ id: 'tp_b', name: 'Beta 主题', emoji: '{1F535}', order: 0 }] };
  const assignments = { [WS_A]: { ses_1: 'tp_1' }, [WS_B]: { ses_9: 'tp_b' } };
  const scoped = buildTree({ ...fixture({ topics, assignments }), prefs: { workspaceFilter: WS_A }, query: '' });
  assert.deepEqual(scoped.groups.map((group) => group.workspaceId), [WS_A]);

  const filtered = buildTree({ ...fixture({ topics, assignments }), prefs: { topicFilter: 'tp_1' }, query: '' });
  assert.deepEqual(filtered.groups.map((group) => group.workspaceId), [WS_A], 'a topic filter also scopes to the topic owner workspace');
  const alpha = filtered.groups.find((group) => group.workspaceId === WS_A);
  assert.deepEqual(flatten(alpha), ['ses_1']);
});

test('search matches title, workspace and topic names and caps results', () => {
  const topics = { [WS_A]: [{ id: 'tp_1', name: '登录', emoji: '{1F4A1}', order: 0 }] };
  const assignments = { [WS_A]: { ses_3: 'tp_1' } };
  const built = buildTree({ ...fixture({ topics, assignments }), prefs: {}, query: '登录' });
  assert.deepEqual(flatten(built.groups.find((group) => group.workspaceId === WS_A)), ['ses_3']);
  assert.equal(built.matched, 1);

  const byWorkspaceName = buildTree({ ...fixture(), prefs: {}, query: 'beta' });
  assert.deepEqual(byWorkspaceName.groups.flatMap(flatten), ['ses_9']);
  assert.deepEqual(byWorkspaceName.groups.map((group) => group.workspaceId), [WS_B], 'a workspace with no match does not render an empty header');
  const noMatch = buildTree({ ...fixture(), prefs: {}, query: 'nothing-matches' });
  assert.deepEqual(noMatch.groups, [], 'no matches leaves the tree empty so the empty state can render');
  assert.equal(noMatch.matched, 0);

  const many = { ids: [], byId: {}, current: undefined };
  for (let index = 0; index < 140; index++) {
    many.ids.push(`ses_${index}`);
    many.byId[`ses_${index}`] = { id: `ses_${index}`, displayTitle: `命中 ${index}`, cwd: 'D:/work/alpha', updatedAt: index };
  }
  const capped = buildTree({
    items: [{ workspaceId: WS_A, path: 'D:/work/alpha', title: 'Alpha', sessionIds: many.ids }],
    list: many,
    archivedIds: [],
    pinnedIds: [],
    topicsOf: () => [],
    assignmentsOf: () => ({}),
    prefs: {},
    query: '命中',
  });
  assert.equal(capped.truncated, true);
  assert.equal(capped.groups.flatMap(flatten).length, 100);
});

test('all environment folders are searchable without changing shared-directory ownership', () => {
  const base = fixture();
  base.items = base.items.map((item, i) => ({ ...item, defaultEnvironmentId: `env_${i}` }));
  const environments = [
    { environmentId: 'env_1', resources: [{ kind: 'dir', path: 'D:/work/beta' }] },
    { environmentId: 'env_0', resources: [{ kind: 'dir', path: 'D:/work/beta' }, { kind: 'dir', path: 'D:/extra-root' }] },
  ];
  base.list.byId.stray = { id: 'stray', cwd: 'D:/extra-root' };
  const input = { ...base, environments, query: 'EXTRA-root', prefs: { workspaceFilter: WS_B } };
  const options = buildWorkspaceOptions(input);
  assert.deepEqual(options.map((w) => [w.path, w.visibleCount]), [['D:/work/beta', 3], ['D:/work/beta', 1]]);
  assert.equal(options[0].directoryCount, 2);
  const tree = buildTree(input);
  assert.equal(tree.groups.length, 0);
  const plan = locateSessionPlan({ ...input, tree });
  assert.equal(plan.hiddenFilter, true);
  assert.equal(plan.hiddenSearch, false);
  const results = buildTree({ ...input, prefs: {} });
  assert.deepEqual(results.groups.map((group) => group.workspaceId), [WS_A]);
  assert.deepEqual(results.groups.flatMap(flatten).sort(), ['ses_1', 'ses_2', 'ses_3']);
});

test('content hits respect the session list, hidden children, topic filters, archives and ungrouped sessions', () => {
  const base = fixture({
    topics: { [WS_A]: [{ id: 'design', name: 'Design' }] },
    assignments: { [WS_A]: { ses_1: 'design', ses_arch: 'design' } },
  });
  base.list.byId.stray = { id: 'stray', cwd: '/elsewhere' };
  const ids = ['ses_1', 'ses_2', 'ses_arch', 'ses_sub', 'ses_side', 'ses_blank', 'ses_9', 'missing', 'stray'];
  const searchHits = new Map(ids.map((sessionId) => [sessionId, { sessionId, snippet: 'body' }]));
  const input = { ...base, query: 'body', searchHits };
  const live = buildTree(input);
  assert.deepEqual(live.groups.flatMap(flatten), ['ses_2', 'ses_1', 'ses_9', 'stray']);
  assert.equal(live.groups.at(-1).virtual, true);
  const filtered = buildTree({ ...input, prefs: { topicFilter: 'design', showArchived: true } });
  assert.deepEqual(filtered.groups.flatMap(flatten), ['ses_1', 'ses_arch']);
  const prefs = { workspaceFilter: WS_B };
  const plan = locateSessionPlan({ ...input, prefs, tree: buildTree({ ...input, prefs }) });
  assert.equal(plan.hiddenSearch, false, 'locate preserves an actual content match');
  assert.equal(plan.hiddenFilter, true);
});

test('index titles fill missing titles and excerpt changes invalidate only the affected cached row', () => {
  const base = fixture();
  const hit = { title: 'Indexed name', snippet: 'body text' };
  const input = { ...base, query: 'body', searchHits: new Map([['ses_2', hit]]) };
  const project = createTreeProjection(input);
  const row = (tree) => tree.groups[0].sections[0].rows[0];
  assert.equal(row(project({ statuses: new Map(), now: 1000 })).title, 'Indexed name');
  const refreshed = project({ statuses: new Map([['ses_2', { running: true }]]), now: 120000 });
  assert.equal(row(refreshed).searchHit, hit);
  const newer = { ...hit, snippet: 'body changed' };
  const replacement = buildTree({ ...input, searchHits: new Map([['ses_2', newer]]) });
  assert.equal(row(replacement).searchHit, newer);
  assert.equal(row(refreshed).searchHit, hit);
  const restored = buildTree({ ...base, query: 'API' });
  assert.equal(row(restored).searchHit, undefined);
  assert.equal(row(restored).title, 'API 排查');
});

test('search rejects nonmatches before building rows in real and virtual buckets', () => {
  const base = fixture();
  base.list.byId.stray = { id: 'stray', title: 'Outside', cwd: '/other' };
  base.list.byId.old = { id: 'old', title: 'Older', cwd: '/other' };
  base.archivedIds.push('old');
  const reads = [];
  const statuses = { get(id) { reads.push(id); } };
  const tree = buildTree({ ...base, statuses, prefs: { showArchived: true }, query: 'no-such-title' });
  assert.deepEqual(tree.groups, []);
  assert.deepEqual(reads, [], 'no matching group needs either row status or an overview');
  assert.deepEqual(buildTree({ ...base, statuses, query: 'outside' }).groups.flatMap(flatten), ['stray']);
  assert.ok(reads.includes('stray'), 'a matching row still reads its status');
});

test('only a further match truncates search across the workspace and ungrouped boundary', () => {
  const input = crowded({ count: SEARCH_RESULT_LIMIT });
  const extra = { id: 'extra', title: 'Unrelated', cwd: '/other' };
  input.list.byId.extra = extra;
  const query = '会话';
  const exact = buildTree({ ...input, query });
  assert.equal(exact.matched, SEARCH_RESULT_LIMIT);
  assert.equal(exact.truncated, false);
  extra.title = '另一个会话';
  const capped = buildTree({ ...input, query });
  assert.equal(capped.matched, SEARCH_RESULT_LIMIT);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.groups.flatMap(flatten), input.items[0].sessionIds);
});

test('sessions missing from the workspace record still surface by cwd', () => {
  const built = buildTree({ ...fixture(), prefs: {}, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  assert.equal(alpha.liveCount, 3);

  const loose = buildTree({
    items: [{ workspaceId: WS_A, path: 'D:/work/alpha', title: 'Alpha', sessionIds: ['ses_1'] }],
    list: fixture().list,
    archivedIds: ['ses_arch'],
    pinnedIds: [],
    topicsOf: () => [],
    assignmentsOf: () => ({}),
    prefs: {},
    query: '',
  });
  assert.deepEqual(
    flatten(loose.groups[0]).sort(),
    ['ses_1', 'ses_2', 'ses_3'],
    'cwd-matched sessions are appended even when the workspace record lags',
  );
});

test('sessions no workspace accounts for trail in a virtual 未分组 group', () => {
  const base = fixture();
  const byId = { ...base.byId, ses_stray: { id: 'ses_stray', displayTitle: '游离会话', cwd: 'D:/elsewhere', updatedAt: 50 } };
  const list = { ...base.list, ids: [...base.list.ids, 'ses_stray'], byId };
  const loose = { ...base, byId, list };

  const built = buildTree({ ...loose, prefs: {}, query: '' });
  const virtual = built.groups.at(-1);
  assert.equal(virtual.workspaceId, UNGROUPED_WORKSPACE_ID);
  assert.equal(virtual.virtual, true);
  assert.equal(virtual.title, '未分组');
  assert.deepEqual(flatten(virtual), ['ses_stray'], 'the row lives in the trailing group');
  assert.deepEqual(sectionIds(virtual), ['topic:默认分组']);
  assert.equal(virtual.sections[0].bare, true, '未分组 is a bucket, so it renders no group row');

  const filtered = buildTree({ ...loose, prefs: { workspaceFilter: WS_A }, query: '' });
  assert.equal(filtered.groups.some((group) => group.virtual), false, 'workspace filters never include 未分组');

  const searched = buildTree({ ...loose, prefs: {}, query: '游离' });
  assert.equal(searched.groups.at(-1).virtual, true);
  assert.deepEqual(flatten(searched.groups.at(-1)), ['ses_stray'], 'search can find stray sessions');

  const archivedOnly = buildTree({ ...loose, archivedIds: ['ses_stray'], prefs: { showArchived: true }, query: '' });
  const archivedVirtual = archivedOnly.groups.at(-1);
  assert.equal(archivedVirtual.workspaceId, UNGROUPED_WORKSPACE_ID);
  assert.deepEqual(sectionIds(archivedVirtual), ['archived:'], 'an archived stray gets its own 未分组 bucket');
  assert.deepEqual(flatten(archivedVirtual), ['ses_stray']);
  assert.equal(archivedVirtual.archivedCount, 1);

  const byIdWithArchive = {
    ...byId,
    ses_arch_stray: { id: 'ses_arch_stray', displayTitle: '归档游离', cwd: 'D:/elsewhere', updatedAt: 60 },
  };
  const mixed = buildTree({
    ...loose,
    list: { ...list, ids: [...list.ids, 'ses_arch_stray'], byId: byIdWithArchive },
    byId: byIdWithArchive,
    archivedIds: ['ses_arch_stray'],
    prefs: { showArchived: true },
    query: '',
  });
  const mixedVirtual = mixed.groups.at(-1);
  assert.deepEqual(flatten(mixedVirtual), ['ses_stray', 'ses_arch_stray'], 'live and archived strays coexist');
  assert.equal(mixedVirtual.archivedCount, 1, '未分组 carries its archived bucket');
});

test('the virtual ungrouped workspace keeps its overview status under search', () => {
  const byId = {
    ses_match: { id: 'ses_match', displayTitle: '匹配会话', cwd: 'D:/elsewhere', updatedAt: 20 },
    ses_pending: { id: 'ses_pending', displayTitle: '待回答会话', cwd: 'D:/elsewhere', updatedAt: 10 },
  };
  const list = { ids: Object.keys(byId), byId, current: 'ses_match', phase: 'ready' };
  const statuses = new Map([['ses_pending', { pendingInteraction: { kind: 'question' } }]]);
  const built = buildTree({
    items: [],
    list,
    statuses,
    archivedIds: [],
    pinnedIds: [],
    topicsOf: () => [],
    assignmentsOf: () => ({}),
    prefs: {},
    query: '匹配',
  });
  const virtual = built.groups.at(-1);
  assert.equal(virtual.workspaceId, UNGROUPED_WORKSPACE_ID);
  assert.equal(virtual.status, 'warning', 'a matching row does not hide the pending sibling');
  assert.deepEqual(flatten(virtual), ['ses_match']);
});

test('collapse state is read from prefs with stable composite keys', () => {
  const topics = { [WS_A]: [{ id: 'tp_1', name: '设计', emoji: '{1F4A1}', order: 0 }] };
  const prefs = { collapsedWorkspaces: [WS_A], collapsedTopics: [`${WS_A}:tp_1`] };
  const built = buildTree({ ...fixture({ topics, assignments: { [WS_A]: { ses_1: 'tp_1' } } }), prefs, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  assert.equal(alpha.collapsed, true);
  assert.equal(alpha.sections.find((section) => section.id === 'tp_1').collapsed, true);
});

test('search forces everything expanded', () => {
  const topics = { [WS_A]: [{ id: 'tp_1', name: '设计', emoji: '{1F4A1}', order: 0 }] };
  const built = buildTree({
    ...fixture({ topics, assignments: { [WS_A]: { ses_1: 'tp_1' } } }),
    prefs: { collapsedWorkspaces: [WS_A], collapsedTopics: [`${WS_A}:tp_1`] },
    query: '设计',
  });
  assert.equal(built.groups[0].collapsed, false);
  assert.equal(built.groups[0].sections[0].collapsed, false);
});

test('a topic filter also scopes the archived bucket', () => {
  const topics = { [WS_A]: [{ id: 'tp_1', name: '设计', emoji: '{1F4A1}', order: 0 }, { id: 'tp_2', name: '排查', emoji: '{1F3A8}', order: 1 }] };
  const assignments = { [WS_A]: { ses_1: 'tp_1', ses_arch: 'tp_2' } };
  const built = buildTree({
    ...fixture({ topics, assignments }),
    prefs: { topicFilter: 'tp_1', showArchived: true },
    query: '',
  });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  assert.deepEqual(flatten(alpha), ['ses_1'], "archived rows from another topic don't leak into this folder's view");
  assert.equal(alpha.sections.some((section) => section.kind === 'archived'), false);

  const other = buildTree({
    ...fixture({ topics, assignments }),
    prefs: { topicFilter: 'tp_2', showArchived: true },
    query: '',
  });
  const archived = other.groups.find((group) => group.workspaceId === WS_A).sections.find((section) => section.kind === 'archived');
  assert.deepEqual(archived.rows.map((row) => row.id), ['ses_arch'], 'an archived row keeps its topic membership');
});

test('moveWithin places the dragged id next to its target', () => {
  assert.deepEqual(moveWithin(['a', 'b', 'c'], 'a', 'c', 'after'), ['b', 'c', 'a']);
  assert.deepEqual(moveWithin(['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'b']);
  assert.deepEqual(moveWithin(['a', 'b'], 'a', 'zz', 'after'), ['a', 'b'], 'an unknown target changes nothing');
});

test('a manual order permutes only the ids it names and leaves the rest in place', () => {
  const reordered = buildTree({ ...fixture(), prefs: { workspaceOrder: [WS_B, WS_A] }, query: '' });
  assert.deepEqual(reordered.groups.map((group) => group.workspaceId), [WS_B, WS_A]);

  const sessions = buildTree({ ...fixture(), prefs: { sessionOrder: { [WS_A]: ['ses_3', 'ses_2', 'ses_1'] } }, query: '' });
  assert.deepEqual(flatten(sessions.groups.find((group) => group.workspaceId === WS_A)), ['ses_3', 'ses_2', 'ses_1']);

  // Ids the manual list never met keep the slot the host gave them instead of sinking to the
  // end: `ses_3` is pinned (so the host leads with it in the default bucket) and the manual
  // order does not name it, so it must stay first while `ses_2`/`ses_1` swap behind it.
  const partial = buildTree({ ...fixture(), prefs: { sessionOrder: { [WS_A]: ['ses_2', 'ses_1'] } }, query: '' });
  assert.deepEqual(flatten(partial.groups.find((group) => group.workspaceId === WS_A)), ['ses_3', 'ses_2', 'ses_1']);
});

test('a second drag anchors on the displayed order, not on the host order', () => {
  // What the panel does on drop: translate the pointer position inside the order the user sees.
  const ids = ['A', 'B', 'C'];
  const display = (manual) => orderByManual(ids, manual);
  const first = moveWithin(display([]), 'C', 'A', 'before');
  assert.deepEqual(display(first), ['C', 'A', 'B'], 'the first drag lands where it was dropped');
  // Anchoring on the raw host order here produced B A C (expected C B A) — the row jumped to a
  // place the insertion line never pointed at.
  const second = moveWithin(display(first), 'A', 'B', 'after');
  assert.deepEqual(display(second), ['C', 'B', 'A']);
});

test('a second workspace drag lands where the insertion line points', () => {
  const ids = [WS_A, WS_B, 'ws_c'];
  const items = [
    ...fixture().items,
    { workspaceId: 'ws_c', path: 'D:/work/gamma', title: 'Gamma', sessionIds: [], createdAt: 3, updatedAt: 30 },
  ];
  const manual = (workspaceOrder) => buildTree({ ...fixture(), items, prefs: { workspaceOrder }, query: '' }).groups.map((group) => group.workspaceId);
  const first = moveWithin(orderByManual(ids, []), 'ws_c', WS_A, 'before');
  assert.deepEqual(manual(first), ['ws_c', WS_A, WS_B]);
  const second = moveWithin(orderByManual(ids, first), WS_A, WS_B, 'after');
  assert.deepEqual(manual(second), ['ws_c', WS_B, WS_A]);
});

test('the drag baseline includes cwd-matched stragglers by recency and never subagents', () => {
  const base = fixture();
  // A session the workspace record never accounted for (host crashed before attachSession).
  const byId = {
    ...base.list.byId,
    ses_stray: { id: 'ses_stray', displayTitle: '漏记账的会话', cwd: 'D:/work/alpha', updatedAt: 800 },
  };
  const ids = workspaceSessionIds({ workspace: base.items[0], byId });
  assert.deepEqual(ids, ['ses_1', 'ses_2', 'ses_3', 'ses_arch', 'ses_blank', 'ses_stray'], 'record order, then stragglers by recency');
  assert.equal(ids.includes('ses_sub'), false, 'a subagent is never part of the manual order');
  const tree = buildTree({ ...fixture(), list: { ...base.list, byId }, prefs: {}, query: '' });
  assert.deepEqual(flatten(tree.groups.find((group) => group.workspaceId === WS_A)), ['ses_3', 'ses_1', 'ses_2', 'ses_stray'], 'and the tree appends the straggler by recency (ses_3 is pinned)');

  const strays = ungroupedSessionIds({ workspaces: base.items, byId: { ses_loose: { id: 'ses_loose', cwd: '/elsewhere', updatedAt: 1 } } });
  assert.deepEqual(strays, ['ses_loose'], 'a session no workspace accounts for belongs to 未分组');
});

test('a provided path index is authoritative; a missing key does not rescan every session', () => {
  const byId = {
    ses_for_empty: { id: 'ses_for_empty', displayTitle: '在空工作区里', cwd: 'D:/work/empty', updatedAt: 10 },
  };
  const workspace = { workspaceId: 'ws_empty', path: 'D:/work/empty', sessionIds: [] };
  assert.deepEqual(
    workspaceSessionIds({ workspace, byId, pathIndex: new Map() }),
    [],
    'an index that has no key means no straggler, not a full scan',
  );
  assert.deepEqual(workspaceSessionIds({ workspace, byId }), ['ses_for_empty'], 'without an index the fallback still finds it');
});

test('counts, tree, locate and promotion share one lazy snapshot membership pass', () => {
  const input = fixture();
  const { items, list, archivedIds } = input;
  const workspaces = buildWorkspaceList({ items });
  const { byId } = list;
  let cwdReads = 0;
  byId.loose = { id: 'loose', updatedAt: 100, get cwd() { cwdReads += 1; return 'd:/WORK/Alpha/'; } };
  byId.old = { id: 'old', updatedAt: 200, cwd: '/outside' };
  byId.other = { id: 'other', updatedAt: 300, cwd: '/outside' };
  archivedIds.push('old');
  list.current = 'ses_9';
  const sessionIndex = createSessionIndex({ workspaces, list });
  assert.equal(sessionIndex.currentSessionId, 'ses_1', 'main view wins over list.current');
  assert.equal(sessionIndex.workspaceForSession('ses_1').workspaceId, WS_A);
  assert.equal(cwdReads, 0, 'a seated composer on the rail needs no membership pass');
  const options = withWorkspaceCounts({ workspaces, list, archivedIds, sessionIndex });
  assert.equal(options[0].visibleCount, 4);
  assert.equal(cwdReads, 1);
  assert.equal(sessionIndex.idsFor(items[0]), sessionIndex.idsFor(options[0]), 'reuse across normalized workspace objects');
  assert.deepEqual(sessionIndex.ungroupedIds, ['other', 'old']);
  const tree = buildTree({ ...input, sessionIndex, query: 'API' });
  assert.deepEqual(tree.groups.flatMap(flatten), ['ses_2']);
  const plan = locateSessionPlan({ ...input, sessionIndex, tree, prefs: {}, currentId: 'old' });
  assert.equal(plan.workspaceId, UNGROUPED_WORKSPACE_ID);
  assert.equal(plan.hiddenArchived, true);
  const full = buildTree({ ...input, sessionIndex, prefs: { showArchived: true } });
  assert.deepEqual(flatten(full.groups.at(-1)), ['other', 'old']);
  assert.ok(flatten(full.groups[0]).includes('loose'));
  const previousUpdatedAt = promoteSessionOrder({ workspaces, byId, sessionIndex }).updatedAt;
  previousUpdatedAt.set('ses_2', 1);
  const result = promoteSessionOrder({ workspaces, byId, sessionIndex, previousUpdatedAt });
  assert.equal(result.sessionOrder[WS_A][0], 'ses_2');
  assert.equal(result.sessionOrder[WS_B], undefined);
  assert.equal(cwdReads, 1, 'later consumers must not rebuild the path index');
});

test('manual order breaks highlight ties without changing the composer owner', () => {
  const input = fixture();
  const [alpha, beta] = input.items;
  beta.path = alpha.path;
  const prefs = { workspaceOrder: [WS_B, WS_A] };
  const index = () => createSessionIndex({ workspaces: buildWorkspaceList(input), list: input.list });
  const recorded = index();
  assert.equal(buildTree({ ...input, prefs, sessionIndex: recorded }).currentWorkspaceId, WS_A, 'explicit account wins');
  alpha.sessionIds = alpha.sessionIds.filter((id) => id !== 'ses_1');
  const sessionIndex = index();
  assert.equal(buildTree({ ...input, sessionIndex }).currentWorkspaceId, WS_A);
  assert.equal(buildTree({ ...input, sessionIndex, prefs }).currentWorkspaceId, WS_B, 'first displayed path wins');
  assert.equal(sessionIndex.workspaceForSession('ses_1').workspaceId, WS_A, 'composer follows host order');
});

test('idle promotion refreshes timestamps without looking up membership', () => {
  const { items: workspaces } = fixture();
  const byId = {
    ses_1: { id: 'ses_1', updatedAt: 20, get cwd() { assert.fail('unneeded path lookup'); } },
    ses_2: { id: 'ses_2', updatedAt: NaN },
  };
  const previousUpdatedAt = new Map([['ses_1', 30], ['removed', 10]]);
  const sessionOrder = { [WS_A]: ['ses_2', 'ses_1'] };
  const idle = promoteSessionOrder({ workspaces, byId, previousUpdatedAt, sessionOrder });
  assert.equal(idle.changed, false);
  assert.equal(idle.sessionOrder, sessionOrder);
  assert.deepEqual(idle.updatedAt, new Map([['ses_1', 20], ['ses_2', 0]]));
});

test('a session created after a drag keeps its host position instead of sinking to the bottom', () => {
  // `attachSession` prepends, so a brand-new session is first in the workspace's own order.
  const created = { id: 'ses_new', displayTitle: '刚建的会话', cwd: 'D:/work/alpha', updatedAt: 999 };
  const base = fixture();
  const items = [
    { ...base.items[0], sessionIds: ['ses_new', ...base.items[0].sessionIds] },
    base.items[1],
  ];
  const list = { ...base.list, ids: ['ses_new', ...base.list.ids], byId: { ...base.list.byId, ses_new: created } };
  // A manual order saved before `ses_new` existed.
  const built = buildTree({
    ...base,
    items,
    list,
    // Pinning would lead the bucket anyway and hide what this test is about.
    pinnedIds: [],
    prefs: { sessionOrder: { [WS_A]: ['ses_2', 'ses_3', 'ses_1'] } },
    query: '',
  });
  const rows = flatten(built.groups.find((group) => group.workspaceId === WS_A));
  assert.equal(rows[0], 'ses_new', 'the unnamed new session keeps the front slot the host gave it');
  assert.deepEqual(rows.slice(1), ['ses_2', 'ses_3', 'ses_1'], 'and the named ids still permute among themselves');
});

/** The tree inputs a promotion test needs: one workspace item plus its session map. */
function promotionFixture(sessionIds, byId) {
  const items = [{ workspaceId: WS_A, path: 'D:/work/alpha', title: 'Alpha', sessionIds, createdAt: 1, updatedAt: 10 }];
  return { items, byId };
}

const treeOf = (items, byId, sessionOrder, current) => buildTree({
  items,
  list: { ids: Object.keys(byId), byId, current, phase: 'ready' },
  archivedIds: [],
  pinnedIds: [],
  topicsOf: () => [],
  assignmentsOf: () => ({}),
  prefs: { sessionOrder },
  query: '',
});

test('a blank the host reuses for 新会话 leads its group once the first turn starts', () => {
  // The host does not mint a new id when the workspace already owns a blank — `connectWorkspace`
  // reuses it — so the row is first only while `blank` floats it, and its account slot is third.
  const base = {
    ses_1: { id: 'ses_1', cwd: 'D:/work/alpha', updatedAt: 100 },
    ses_2: { id: 'ses_2', cwd: 'D:/work/alpha', updatedAt: 200 },
    ses_blank: { id: 'ses_blank', cwd: 'D:/work/alpha', updatedAt: 150, blank: true },
  };
  const { items, byId } = promotionFixture(['ses_1', 'ses_2', 'ses_blank'], base);
  const primed = promoteSessionOrder({ workspaces: items, byId });
  assert.equal(primed.changed, false, 'a page load primes the stamps instead of reshuffling every workspace');

  const typed = { ...base, ses_blank: { ...base.ses_blank, blank: false, updatedAt: 900 } };
  const promoted = promoteSessionOrder({ workspaces: items, byId: typed, previousUpdatedAt: primed.updatedAt, sessionOrder: primed.sessionOrder });
  assert.equal(promoted.changed, true, 'the first turn is an activity change');
  assert.deepEqual(promoted.sessionOrder[WS_A], ['ses_blank', 'ses_1', 'ses_2'], 'the session that just started leads');

  const built = treeOf(items, typed, promoted.sessionOrder, 'ses_blank');
  assert.deepEqual(flatten(built.groups[0]), ['ses_blank', 'ses_1', 'ses_2'], 'the row renders on top, not at its old account slot');

  // Promotion has to survive the next build: recomputing it from the account order every time was
  // exactly the bug (the row came back down one render later).
  const again = promoteSessionOrder({ workspaces: items, byId: typed, previousUpdatedAt: promoted.updatedAt, sessionOrder: promoted.sessionOrder });
  assert.equal(again.changed, false);
  assert.deepEqual(again.sessionOrder[WS_A], ['ses_blank', 'ses_1', 'ses_2']);
  assert.deepEqual(flatten(treeOf(items, typed, again.sessionOrder, 'ses_blank').groups[0]), ['ses_blank', 'ses_1', 'ses_2']);
});

test('a session the workspace has not accounted for yet is promoted when it appears', () => {
  const base = {
    ses_1: { id: 'ses_1', cwd: 'D:/work/alpha', updatedAt: 100 },
    ses_2: { id: 'ses_2', cwd: 'D:/work/alpha', updatedAt: 200 },
  };
  const { items } = promotionFixture(['ses_1', 'ses_2'], base);
  const primed = promoteSessionOrder({ workspaces: items, byId: base });
  const fresh = { ...base, ses_new: { id: 'ses_new', cwd: 'D:/work/alpha', updatedAt: 900 } };
  const promoted = promoteSessionOrder({ workspaces: items, byId: fresh, previousUpdatedAt: primed.updatedAt, sessionOrder: primed.sessionOrder });
  assert.deepEqual(promoted.sessionOrder[WS_A], ['ses_new', 'ses_1', 'ses_2'], 'a newcomer leads even before `attachSession` lands');

  // While the account still lacks it, the tree appends stragglers last; the promoted order is what
  // keeps the row on top through that window.
  const built = treeOf(items, fresh, promoted.sessionOrder, 'ses_new');
  assert.deepEqual(flatten(built.groups[0]), ['ses_new', 'ses_1', 'ses_2']);
});

test('promotion moves the touched row and keeps the rest of a dragged order', () => {
  const base = {
    ses_1: { id: 'ses_1', cwd: 'D:/work/alpha', updatedAt: 300 },
    ses_2: { id: 'ses_2', cwd: 'D:/work/alpha', updatedAt: 100 },
    ses_3: { id: 'ses_3', cwd: 'D:/work/alpha', updatedAt: 200 },
  };
  const { items } = promotionFixture(['ses_2', 'ses_1', 'ses_3'], base);
  const primed = promoteSessionOrder({ workspaces: items, byId: base });
  const dragged = { [WS_A]: ['ses_3', 'ses_2', 'ses_1'] };
  const touched = { ...base, ses_1: { ...base.ses_1, updatedAt: 400 } };
  const promoted = promoteSessionOrder({ workspaces: items, byId: touched, previousUpdatedAt: primed.updatedAt, sessionOrder: dragged });
  assert.deepEqual(promoted.sessionOrder[WS_A], ['ses_1', 'ses_3', 'ses_2'], 'only the touched row jumps; the drag survives');
});

test('a workspace with no activity keeps the order it had, including no order at all', () => {
  const base = {
    ses_1: { id: 'ses_1', cwd: 'D:/work/alpha', updatedAt: 100 },
    ses_2: { id: 'ses_2', cwd: 'D:/work/alpha', updatedAt: 200 },
  };
  const { items } = promotionFixture(['ses_1', 'ses_2'], base);
  const primed = promoteSessionOrder({ workspaces: items, byId: base });
  assert.deepEqual(primed.sessionOrder, {}, 'priming writes nothing');
  const idle = promoteSessionOrder({ workspaces: items, byId: base, previousUpdatedAt: primed.updatedAt });
  assert.equal(idle.changed, false);
  assert.equal(idle.sessionOrder[WS_A], undefined, 'an untouched workspace keeps following the host order');
  assert.equal(primed.updatedAt.get('ses_2'), 200, 'the stamps cover every session, not only the moved ones');
});

test('workspace options carry live and archived counts', () => {
  const options = buildWorkspaceOptions(fixture());
  const alpha = options.find((option) => option.workspaceId === WS_A);
  assert.equal(alpha.title, 'Alpha');
  assert.equal(alpha.visibleCount, 3);
  assert.equal(alpha.archivedCount, 1);
  assert.equal(basename('D:/work/alpha/'), 'alpha');
  assert.equal(basename(''), '');
});

test('the base workspace list names every workspace without walking its sessions', () => {
  const { items, list, archivedIds } = fixture();
  const base = buildWorkspaceList({ items });
  const alpha = base.find((option) => option.workspaceId === WS_A);
  assert.equal(alpha.title, 'Alpha');
  assert.deepEqual(alpha.sessionIds, items.find((item) => item.workspaceId === WS_A).sessionIds);
  assert.equal('visibleCount' in alpha, false, 'counts belong to the header pass');
  // The same list can be completed later without rebuilding the workspace identities.
  const counted = withWorkspaceCounts({ workspaces: base, list, archivedIds });
  assert.equal(counted[0].title, alpha.title);
  assert.equal(counted.find((option) => option.workspaceId === WS_A).visibleCount, 3);
});

test('an unlabeled workspace falls back to its path basename', () => {
  const options = buildWorkspaceOptions({ items: [{ workspaceId: 'ws_x', path: 'D:/work/nova', sessionIds: [] }], list: { byId: {} }, archivedIds: [] });
  assert.equal(options[0].title, 'nova');
});

test('workspace paths compare by spelling, separator and case', () => {
  assert.equal(samePath('D:\\work\\alpha', 'D:/work/alpha'), true);
  assert.equal(samePath('D:\\work\\alpha\\', 'D:/work/alpha'), true, 'a trailing separator is not a different directory');
  assert.equal(samePath('d:\\WORK\\Alpha', 'D:/work/alpha'), true, 'Windows casing cannot split a workspace');
  assert.equal(samePath('D:/work/alpha', 'D:/work/beta'), false);
  assert.equal(samePath('', ''), false, 'two missing paths are not "the same workspace"');
  assert.equal(samePath(undefined, 'D:/work/alpha'), false);
});

test('POSIX paths stay case-sensitive, because they name different directories', () => {
  // Folding these would put one session under two workspaces (a real regression, reproduced
  // before this rule existed).
  assert.equal(samePath('/tmp/Alpha', '/tmp/alpha'), false);
  assert.equal(samePath('/tmp/alpha/', '/tmp/alpha'), true, 'a trailing slash is still the same directory');
  assert.equal(samePath('/tmp/a\\b', '/tmp/a/b'), false, 'a backslash is a legal filename character on POSIX');
  assert.equal(samePath('/tmp/a\\b', '/tmp/A\\B'), false, 'a backslash alone must not turn a POSIX path into a folded Windows one');
  assert.equal(samePath('/', '/'), true, 'the filesystem root is a real path');
  assert.equal(samePath('///', '/'), true, 'redundant root separators normalize to the same root');
});

test('a session in a case-only-different POSIX workspace renders exactly once', () => {
  const items = [
    { workspaceId: 'ws_upper', path: '/tmp/Alpha', title: 'Upper', sessionIds: [] },
    { workspaceId: 'ws_lower', path: '/tmp/alpha', title: 'Lower', sessionIds: [] },
  ];
  const built = buildTree({
    items,
    list: { ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 'case only', cwd: '/tmp/alpha', updatedAt: 1 } }, current: 's1', phase: 'ready' },
    statuses: new Map(),
    archivedIds: [],
    pinnedIds: [],
    topicsOf: () => [],
    assignmentsOf: () => ({}),
    prefs: {},
    query: '',
  });
  const carriers = built.groups
    .filter((group) => group.sections.some((section) => section.rows.some((row) => row.id === 's1')))
    .map((group) => group.workspaceId);
  assert.deepEqual(carriers, ['ws_lower'], 'only the exact-case workspace shows it');
});

test('a session whose cwd spells its workspace path differently still joins that workspace', () => {
  const base = fixture();
  const items = [
    { ...base.items[0], sessionIds: ['ses_1'], path: 'D:\\work\\ALPHA' },
    base.items[1],
  ];
  const list = {
    ...base.list,
    ids: [...base.list.ids, 'ses_spelled'],
    byId: {
      ...base.list.byId,
      // The host has not accounted this one; its cwd only matches on the normalized spelling.
      ses_spelled: { id: 'ses_spelled', displayTitle: '拼写不同的会话', cwd: 'D:/work/alpha', updatedAt: 9 },
    },
  };
  const built = buildTree({ ...base, items, list, prefs: {}, query: '' });
  const alpha = built.groups.find((group) => group.workspaceId === WS_A);
  assert.ok(flatten(alpha).includes('ses_spelled'), 'the session is shown under its workspace');
  const ungrouped = built.groups.find((group) => group.workspaceId === UNGROUPED_WORKSPACE_ID);
  assert.equal(ungrouped, undefined, 'and not in the trailing 未分组 bucket');
});

test('the highlighted folder follows the workspace filter, then the open session', () => {
  const unfiltered = buildTree({ ...fixture(), prefs: {}, query: '' });
  assert.equal(unfiltered.currentWorkspaceId, WS_A, 'no filter: the folder owning the open session');

  const filtered = buildTree({ ...fixture(), prefs: { workspaceFilter: WS_B }, query: '' });
  assert.equal(filtered.currentWorkspaceId, WS_B, 'a filter wins: the folder the user is looking at');
  assert.deepEqual(filtered.groups.map((group) => group.workspaceId), [WS_B]);
});

/**
 * Reference stability is what makes `React.memo` on Section / SessionRow do anything at all:
 * a fresh row object per build re-rendered every mounted row for a list publish, a status flip
 * or a 30s tick (measured: 1500 rows ≈ 55–63 ms per trigger with zero DOM change). These
 * assertions fail if the caching is removed or its fingerprint stops covering a field.
 */
test('an unchanged build returns the same row, section and group objects', () => {
  const first = buildTree({ ...fixture(), prefs: {}, query: '', now: 1_700_000_000_000 });
  const second = buildTree({ ...fixture(), prefs: {}, query: '', now: 1_700_000_000_000 });
  assert.equal(second.groups.length, first.groups.length);
  for (const [index, group] of first.groups.entries()) {
    assert.equal(second.groups[index], group, 'the group object is reused');
    for (const [sectionIndex, section] of group.sections.entries()) {
      assert.equal(second.groups[index].sections[sectionIndex], section, 'the section object is reused');
      for (const [rowIndex, row] of section.rows.entries()) {
        assert.equal(second.groups[index].sections[sectionIndex].rows[rowIndex], row, 'the row object is reused');
      }
    }
  }
});

test('a tick inside the same minute reuses rows, a new minute does not', () => {
  const base = 1_700_000_040_000; // an exact minute boundary
  // The shared fixture's `updatedAt` values are epoch-adjacent, so their label would read
  // "N 年" and never vary. This case needs sessions updated seconds ago: that is the only
  // time the label has minute precision worth skipping a tick for.
  const byId = {
    ses_recent_a: { id: 'ses_recent_a', displayTitle: '刚说过话', cwd: 'D:/work/alpha', updatedAt: base - 30_000 },
    ses_recent_b: { id: 'ses_recent_b', displayTitle: '两分钟前', cwd: 'D:/work/alpha', updatedAt: base - 120_000 },
  };
  const items = [{ workspaceId: WS_A, path: 'D:/work/alpha', title: 'Alpha', sessionIds: Object.keys(byId), createdAt: 1, updatedAt: 10 }];
  const input = {
    items,
    list: { ids: Object.keys(byId), byId, current: 'ses_recent_a', phase: 'ready' },
    archivedIds: [],
    pinnedIds: [],
    topicsOf: () => [],
    assignmentsOf: () => ({}),
    prefs: {},
    query: '',
  };
  const early = buildTree({ ...input, now: base + 1_000 });
  const late = buildTree({ ...input, now: base + 45_000 });
  const nextMinute = buildTree({ ...input, now: base + 65_000 });
  const rowsOf = (built) => built.groups.flatMap((group) => group.sections.flatMap((section) => section.rows));
  assert.deepEqual(rowsOf(late), rowsOf(early), 'same minute: identical row objects');
  const previous = rowsOf(early);
  const changed = rowsOf(nextMinute).filter((row, index) => row !== previous[index]);
  assert.ok(changed.length > 0, 'a new minute produces new labels, so those rows must be rebuilt');
  assert.notEqual(changed[0].timeLabel, previous.find((row) => row.id === changed[0].id).timeLabel);
});

test('status and title changes reuse a time label until its minute, timestamp or language changes', () => {
  const now = 1_800_000_000_000;
  const input = crowded({ count: 1 });
  const session = input.list.byId.ses_0;
  session.updatedAt = now - 3_600_000;
  const read = (options = {}) => buildTree({ ...input, now, ...options }).groups[0].sections[0].rows[0];
  const language = getLanguage();
  const key = 'time.hours';
  const descriptor = Object.getOwnPropertyDescriptor(locale.zh, key);
  let formats = 0;
  try {
    setLanguage('zh');
    Object.defineProperty(locale.zh, key, { configurable: true, get() { formats += 1; return descriptor.value; } });
    const first = read();
    assert.equal(first.timeLabel, '1小时');
    assert.equal(formats, 1);
    const statuses = new Map([[session.id, { running: true }]]);
    session.displayTitle = '改名';
    const changed = read({ statuses, now: now + 20_000 });
    assert.equal(changed.title, '改名');
    assert.equal(changed.running, true);
    assert.equal(formats, 1, 'refreshing other fields skips the formatter');
    assert.equal(read({ statuses, now: now + 60_000 }), changed, 'an unchanged label preserves the row');
    assert.equal(read({ statuses, now: now + 62_000 }), changed);
    assert.equal(formats, 2, 'refresh once in the new minute');
    session.updatedAt -= 3_600_000;
    assert.equal(read({ statuses, now: now + 62_000 }).timeLabel, '2小时');
    assert.equal(formats, 3);
    setLanguage('en');
    assert.equal(read({ statuses, now: now + 62_000 }).timeLabel, '2h');
    assert.equal(first.timeLabel, '1小时', 'old render data is immutable');
  } finally {
    Object.defineProperty(locale.zh, key, descriptor);
    setLanguage(language);
  }
});

test('cached rows follow pending kind, completion, pin, archive, main view and topic metadata', () => {
  const input = crowded({ count: 2 });
  const now = 1_800_000_000_000;
  const topic = { id: 'custom', name: 'Plan', emoji: '📋' };
  const statuses = new Map();
  const read = () => buildTree({
    ...input, now, statuses, prefs: { showArchived: true },
    topicsOf: () => [topic], assignmentsOf: () => ({ ses_0: topic.id }),
  }).groups[0].sections.flatMap((s) => s.rows).find((row) => row.id === 'ses_0');
  const first = read();
  assert.equal(first.isCurrent, false);
  assert.equal(read(), first);
  statuses.set('ses_0', { pendingInteraction: { kind: 'question' } });
  assert.equal(read().pendingKind, 'question');
  statuses.set('ses_0', { completionUnread: true });
  assert.equal(read().status, 'done');
  input.pinnedIds.push('ses_0');
  assert.equal(read().pinned, true);
  input.archivedIds.push('ses_0');
  assert.equal(read().archived, true);
  input.list.current = 'ses_0';
  assert.equal(read().isCurrent, true);
  topic.name = 'Next';
  assert.equal(read().topicName, 'Next');
  topic.emoji = '✅';
  assert.equal(read().topicEmoji, '✅');
  assert.equal(first.topicName, 'Plan');
});

test('a changed field rebuilds only the affected row', () => {
  const input = { ...fixture(), prefs: {}, query: '', now: 1_700_000_000_000 };
  const before = buildTree(input);
  const byId = { ...input.list.byId, ses_2: { ...input.list.byId.ses_2, displayTitle: '改名之后' } };
  const after = buildTree({ ...input, list: { ...input.list, byId } });
  const rowsOf = (built) => built.groups.flatMap((group) => group.sections.flatMap((section) => section.rows));
  const previous = rowsOf(before);
  const next = rowsOf(after);
  const rebuilt = next.filter((row, index) => row !== previous[index]);
  assert.deepEqual(rebuilt.map((row) => row.id), ['ses_2'], 'only the renamed row is new');
  assert.equal(rebuilt[0].title, '改名之后');
});

test('a status flip rebuilds the row it touches and the sections above it', () => {
  const input = { ...fixture(), prefs: {}, query: '', now: 1_700_000_000_000 };
  const before = buildTree(input);
  const statuses = new Map([['ses_3', { running: true }]]);
  const after = buildTree({ ...input, statuses });
  const alphaBefore = before.groups.find((group) => group.workspaceId === WS_A);
  const alphaAfter = after.groups.find((group) => group.workspaceId === WS_A);
  assert.notEqual(alphaAfter, alphaBefore, 'the workspace aggregate changed');
  const rowsOf = (group) => group.sections.flatMap((section) => section.rows);
  const rebuilt = rowsOf(alphaAfter).filter((row, index) => row !== rowsOf(alphaBefore)[index]);
  assert.deepEqual(rebuilt.map((row) => row.id), ['ses_3'], 'exactly one row is rebuilt');
  assert.equal(rebuilt[0].running, true);
});

test('incremental updates skip grouping, untouched workspaces and unchanged status payloads', () => {
  const input = fixture();
  let lookups = 0;
  const project = createTreeProjection({ ...input, topicsOf() { lookups++; return []; } });
  const now = 1_800_000_000_000;
  const first = project({ now, statuses: new Map() });
  assert.ok(lookups > 0);
  lookups = 0;
  Object.defineProperty(input.list.byId.ses_9, 'running', { get() { assert.fail('unrelated workspace read'); } });
  const status = { pendingInteraction: { kind: 'question' }, running: false };
  const update = () => project({ now, statuses: new Map([['ses_1', status]]) });
  const next = update();
  assert.equal(next.groups[1], first.groups[1]);
  assert.equal(next.groups[0].statusKind, 'question');
  assert.equal(first.groups[0].status, 'ongoing', 'previous renders are immutable');
  status.progress = 0.5;
  assert.equal(update(), next, 'irrelevant changes preserve the tree itself');
  status.pendingInteraction.kind = 'approval';
  assert.equal(update().groups[0].statusKind, 'approval', 'an entry shared by successive snapshots can change');
  delete status.pendingInteraction;
  assert.equal(update().groups[0].status, null, 'explicit false overrides the session');
  assert.equal(project({ now, statuses: new Map() }).groups[0].status, 'ongoing', 'removal restores the fallback');
  assert.equal(lookups, 0);
});

test('incremental workspace warnings retain hidden members and the manual order before pinning', () => {
  const input = fixture({ topics: { [WS_A]: [{ id: 'design', name: '设计' }] }, assignments: { [WS_A]: { ses_1: 'design' } } });
  const now = 1_800_000_000_000;
  const statuses = new Map([
    ['ses_3', { pendingInteraction: { kind: 'question' } }],
    ['ses_2', { pendingInteraction: { kind: 'approval' } }],
    ['ses_arch', { pendingInteraction: { kind: 'plan-review' } }],
  ]);
  for (const filter of [{ query: '设计' }, { prefs: { topicFilter: 'design' } }, {}, { prefs: { sessionOrder: { [WS_A]: ['ses_3', 'ses_2'] } } }]) {
    const base = { ...input, ...filter };
    const project = createTreeProjection(base);
    const previous = project({ now, statuses: new Map() });
    const next = project({ now, statuses });
    assert.deepEqual(next, buildTree({ ...base, now, statuses }));
    assert.equal(next.groups[0].statusKind, filter.prefs?.sessionOrder ? 'question' : 'approval');
    if (filter.query || filter.prefs?.topicFilter) {
      assert.equal(next.groups[0].sections, previous.groups[0].sections, 'only the hidden warning changed');
    }
    assert.deepEqual(project({ now, statuses: new Map() }), previous);
  }
});

test('incremental updates cover duplicate owners, virtual and archived rows and legacy status stores', () => {
  const base = { ...fixture(), prefs: { showArchived: true } };
  base.items[1].sessionIds.push('ses_2');
  for (const id of ['stray', 'old']) base.list.byId[id] = { id, cwd: '/other' };
  base.archivedIds.push('old');
  const project = createTreeProjection(base);
  const now = 1_800_000_000_000;
  const entries = ['ses_2', 'ses_arch', 'old', 'stray'].map((id) => [id, { completionUnread: true }]);
  const map = new Map(entries);
  // Change the shared id alone so a second change cannot incidentally refresh its other owner.
  const shared = new Map([entries[0]]);
  const legacy = { get: (id) => id === 'old' ? { running: true } : undefined };
  for (const statuses of [new Map(), shared, map, legacy, map, undefined]) {
    const next = project({ now, statuses });
    assert.deepEqual(next, buildTree({ ...base, now, statuses }));
    if (statuses === shared) assert.deepEqual(next.groups.map((group) => group.status), ['done', 'done', null]);
    if (statuses === map) {
      assert.deepEqual(next.groups.map((group) => group.status), ['done', 'done', 'done']);
      for (const section of next.groups.flatMap((g) => g.sections).filter((s) => s.kind === 'archived')) {
        assert.equal(section.status, null);
        assert.equal(section.rows[0].completed, true);
      }
    }
  }
});

test('incremental search updates the overview beyond the result limit without widening the list', () => {
  const input = { ...crowded({ count: SEARCH_RESULT_LIMIT + 5 }), query: '会话' };
  const project = createTreeProjection(input);
  const now = 1_800_000_000_000;
  const first = project({ now });
  assert.equal(first.truncated, true);
  const statuses = new Map([[input.list.current, { pendingInteraction: { kind: 'plan-review' } }]]);
  const next = project({ now, statuses });
  assert.equal(next.groups[0].sections, first.groups[0].sections);
  assert.equal(next.groups[0].statusKind, 'plan-review');
  assert.deepEqual(next, buildTree({ ...input, now, statuses }));
});

test('relative label changes follow the formatter across unit boundaries, jumps and clock resets', () => {
  const start = 1_800_000_000_000;
  const minute = 60_000;
  for (const age of [0, 1, 2, 60, 120, 1440, 2880, 43200, 86400, 518400, 1036800]) {
    const now = start + age * minute;
    for (const then of [now - 1, now + 1, now + minute, now - 3600 * minute, now + 800000 * minute]) {
      assert.equal(relativeTimeChanged(start, then, now), formatRelative(start, then) !== formatRelative(start, now));
    }
  }
  for (const stamp of [0, NaN, undefined, start + 10_000]) assert.equal(relativeTimeChanged(stamp, start, start + minute), false);
});

test('incremental clock and status updates compose, skip stable labels and recover after a locale switch', () => {
  const now = 1_800_000_000_000;
  const input = crowded({ count: 3 });
  input.list.byId.ses_0.updatedAt = now - 30_000;
  input.list.byId.ses_1.updatedAt = now - 3_600_000;
  input.list.byId.ses_2.updatedAt = now - 3_600_000;
  const project = createTreeProjection(input);
  const original = getLanguage();
  const rows = (tree) => tree.groups[0].sections[0].rows;
  try {
    setLanguage('zh');
    const previous = project({ now });
    // Other rows in this section change, but this hour label stays current.
    const stable = input.list.byId.ses_1;
    let timestampReads = 0;
    Object.defineProperty(stable, 'updatedAt', { get() { timestampReads++; return now - 3_600_000; } });
    const statuses = new Map([['ses_2', { completionUnread: true }]]);
    const next = project({ now: now + 60_000, statuses });
    assert.equal(rows(next)[0].timeLabel, '1分钟');
    assert.equal(rows(next)[1], rows(previous)[1]);
    assert.equal(timestampReads, 0);
    assert.equal(rows(next)[2].completed, true);
    assert.equal(rows(previous)[0].timeLabel, '刚刚');
    assert.deepEqual(project({ now }), previous);
    setLanguage('en');
    assert.equal(rows(project({ now }))[1].timeLabel, '1h');
  } finally {
    setLanguage(original);
  }
});

test('the row cache does not grow with sessions the host dropped', () => {
  const input = { ...fixture(), prefs: {}, query: '', now: 1_700_000_000_000 };
  const rowOf = (built, id) => built.groups
    .flatMap((group) => group.sections.flatMap((section) => section.rows))
    .find((entry) => entry.id === id);
  const first = rowOf(buildTree(input), 'ses_3');
  assert.ok(first);
  const items = input.items.map((item) => ({ ...item, sessionIds: item.sessionIds.filter((id) => id !== 'ses_3') }));
  const byId = { ...input.list.byId };
  delete byId.ses_3;
  const shrunk = buildTree({ ...input, items, list: { ...input.list, byId, ids: Object.keys(byId) } });
  assert.equal(shrunk.groups.some((group) => group.sections.some((section) => section.rows.some((row) => row.id === 'ses_3'))), false);
  // Build it back: the re-added row must be rebuilt rather than resurrect an evicted cache entry.
  const restored = buildTree(input);
  const row = rowOf(restored, 'ses_3');
  assert.ok(row, 'the row comes back');
  assert.notEqual(row, first, 'the dropped row was evicted from the cache, not resurrected');
});

test('topicOfSession is the one derivation: explicit wins, stale falls to default, forks inherit', () => {
  const byId = {
    ses_parent: { id: 'ses_parent', parentId: undefined },
    ses_fork: { id: 'ses_fork', parentId: 'ses_parent' },
    ses_grand: { id: 'ses_grand', parentId: 'ses_fork' },
    ses_sub: { id: 'ses_sub', parentId: 'ses_parent', origin: 'subagent' },
  };
  const assignments = { ses_parent: 'tp_1', ses_fork: undefined };
  const known = new Set(['tp_default', 'tp_1']);
  assert.equal(topicOfSession({ id: 'ses_parent', byId, assignments, topicIds: known }), 'tp_1');
  assert.equal(topicOfSession({ id: 'ses_fork', byId, assignments, topicIds: known }), 'tp_1', 'a fork follows its source');
  assert.equal(topicOfSession({ id: 'ses_grand', byId, assignments, topicIds: known }), 'tp_1', 'and a fork of a fork walks the chain');
  assert.equal(topicOfSession({ id: 'ses_sub', byId, assignments, topicIds: known }), DEFAULT_TOPIC_ID, 'a subagent never inherits');
  assert.equal(
    topicOfSession({ id: 'ses_parent', byId, assignments: { ses_parent: 'tp_gone' }, topicIds: known }),
    DEFAULT_TOPIC_ID,
    'a stale assignment falls to the default group instead of a missing topic',
  );
  assert.equal(topicOfSession({ id: 'ses_unknown', byId, assignments, topicIds: known }), DEFAULT_TOPIC_ID);
});

test('sideThreadOwner walks past hidden ancestors and stops at the first real conversation', () => {
  const byId = {
    ses_owner: { id: 'ses_owner' },
    ses_thread: { id: 'ses_thread', origin: 'subagent', parentId: 'ses_owner' },
    ses_native: { id: 'ses_native', origin: 'side', parentId: 'ses_owner' },
    ses_nested: { id: 'ses_nested', origin: 'subagent', parentId: 'ses_thread' },
    ses_nested_side: { id: 'ses_nested_side', origin: 'side', parentId: 'ses_native' },
    ses_saved: { id: 'ses_saved', parentId: 'ses_thread' },
    ses_orphan: { id: 'ses_orphan', origin: 'subagent', parentId: 'ses_gone' },
    ses_loop_a: { id: 'ses_loop_a', origin: 'subagent', parentId: 'ses_loop_b' },
    ses_loop_b: { id: 'ses_loop_b', origin: 'subagent', parentId: 'ses_loop_a' },
  };
  assert.equal(sideThreadOwner({ id: 'ses_thread', byId }), 'ses_owner');
  assert.equal(sideThreadOwner({ id: 'ses_native', byId }), 'ses_owner', 'a 0.2.3 side child walks past its own origin');
  assert.equal(sideThreadOwner({ id: 'ses_saved', byId }), 'ses_owner', 'a saved thread is placed by its owner');
  assert.equal(sideThreadOwner({ id: 'ses_nested', byId }), 'ses_owner', 'nested threads keep walking');
  assert.equal(sideThreadOwner({ id: 'ses_nested_side', byId }), 'ses_owner', 'side threads nest like any child');
  assert.equal(sideThreadOwner({ id: 'ses_orphan', byId }), null, 'an unknown parent cannot place anything');
  assert.equal(sideThreadOwner({ id: 'ses_loop_a', byId }), null, 'a cycle terminates instead of spinning');
  assert.equal(sideThreadOwner({ id: 'ses_unknown', byId }), null);
  assert.equal(sideThreadOwner({ id: 'ses_owner', byId }), null, 'a top-level conversation owns itself');
});

test('isSideThread recognizes the shared side-thread label and the 0.2.3 side origin', () => {
  assert.equal(isSideThread({ id: 'a', origin: 'subagent', displayTitle: 'Side: 看看这个' }), true);
  assert.equal(isSideThread({ id: 'b', origin: 'subagent', displayTitle: 'Side: New thread' }), true);
  assert.equal(isSideThread({ id: 'c', origin: 'subagent', displayTitle: '子智能体' }), false);
  assert.equal(isSideThread({ id: 'd', displayTitle: 'Side: 看起来像但不是线程' }), false);
  assert.equal(isSideThread({ id: 'e', origin: 'subagent' }), false);
  // 0.2.3: the host records a native side thread by origin, and its title need not carry the prefix.
  assert.equal(isSideThread({ id: 'f', origin: 'side', displayTitle: '侧边对话' }), true);
  assert.equal(isSideThread({ id: 'g', origin: 'side' }), true);
  assert.equal(isSideThread(null), false);
});

test('the workspace option count includes cwd-matched stragglers', () => {
  const items = [{ workspaceId: WS_A, path: 'D:/work/alpha', title: 'Alpha', sessionIds: [], createdAt: 1, updatedAt: 1 }];
  const list = {
    ids: ['ses_loose'],
    byId: { ses_loose: { id: 'ses_loose', cwd: 'D:/work/alpha', updatedAt: 1 } },
    current: 'ses_loose',
    phase: 'ready',
  };
  const [option] = buildWorkspaceOptions({ items, list, archivedIds: [] });
  assert.equal(option.visibleCount, 1, 'the dropdown counts the row the tree shows');
});

test('search matches the localized default group name', () => {
  setLanguage('en');
  try {
    const built = buildTree({ ...fixture(), prefs: {}, query: 'default' });
    assert.ok(built.groups.length > 0, 'the default group is searchable by its displayed label');
    assert.ok(built.groups.flatMap(flatten).includes('ses_1'));
  } finally {
    setLanguage('zh');
  }
});

/** One workspace whose default bucket holds `count` sessions; the last one is the open session. */
function crowded({ count, workspaceId = WS_A, path = 'D:/work/alpha' } = {}) {
  const ids = [];
  const byId = {};
  for (let index = 0; index < count; index += 1) {
    const id = `ses_${index}`;
    ids.push(id);
    byId[id] = { id, displayTitle: `会话 ${index}`, cwd: path, updatedAt: 1000 + index };
  }
  return {
    items: [{ workspaceId, path, title: 'Alpha', sessionIds: ids, createdAt: 1, updatedAt: 10 }],
    list: { ids, byId, current: ids[count - 1], phase: 'ready' },
    archivedIds: [],
    pinnedIds: [],
    topicsOf: () => [],
    assignmentsOf: () => ({}),
  };
}

test('locateSessionPlan points at the open session and names the fold that hides it', () => {
  const base = fixture();
  const prefs = { collapsedWorkspaces: [WS_A] };
  const tree = buildTree({ ...base, prefs, query: '' });
  const plan = locateSessionPlan({ ...base, tree, prefs, currentId: 'ses_1' });

  assert.equal(plan.found, true);
  assert.equal(plan.sessionId, 'ses_1');
  assert.equal(plan.workspaceId, WS_A);
  assert.equal(plan.sectionKey, `${WS_A}:${DEFAULT_TOPIC_ID}`, 'the composite key the chevron and preference share');
  assert.equal(plan.rowIndex, 1, 'the pinned row leads its bucket, so the open session is second');
  assert.equal(plan.collapsedWorkspace, true);
  assert.equal(plan.collapsedSection, false);
  assert.equal(plan.needsReveal, false);
  assert.equal(plan.hiddenSearch, false);
  assert.equal(plan.hiddenFilter, false);
  assert.equal(plan.hiddenArchived, false);
});

test('a plain view asks for no preference rewrite at all', () => {
  // The menu item must not persist anything when the row is already on screen: every changed
  // preference is a localStorage write plus a full tree rebuild.
  const base = fixture();
  const tree = buildTree({ ...base, prefs: {}, query: '' });
  const plan = locateSessionPlan({ ...base, tree, prefs: {}, currentId: 'ses_1' });
  assert.equal(plan.found, true);
  assert.deepEqual(
    [plan.collapsedWorkspace, plan.collapsedSection, plan.needsReveal, plan.hiddenSearch, plan.hiddenFilter, plan.hiddenArchived],
    [false, false, false, false, false, false],
  );
});

test('a query that does not match the open session is named as the reason it is missing', () => {
  const base = fixture();
  const hiding = { searchOpen: true, search: 'beta' };
  const hiddenTree = buildTree({ ...base, prefs: hiding, query: 'beta' });
  const hiddenPlan = locateSessionPlan({ ...base, tree: hiddenTree, prefs: hiding, currentId: 'ses_1' });
  assert.equal(hiddenPlan.found, true, 'the session exists; only the view hides it');
  assert.equal(hiddenPlan.hiddenSearch, true);
  assert.equal(hiddenPlan.hiddenFilter, false, 'no filter is set, so none may be reported');

  const matching = { searchOpen: true, search: '设计' };
  const shownTree = buildTree({ ...base, prefs: matching, query: '设计' });
  const shownPlan = locateSessionPlan({ ...base, tree: shownTree, prefs: matching, currentId: 'ses_1' });
  assert.equal(shownPlan.hiddenSearch, false, 'a query that matched the row is left alone');
});

test('a workspace or topic filter is reported only when it really excludes the row', () => {
  const base = fixture();
  const elsewhere = { workspaceFilter: WS_B };
  const otherWorkspace = locateSessionPlan({ ...base, tree: buildTree({ ...base, prefs: elsewhere, query: '' }), prefs: elsewhere, currentId: 'ses_1' });
  assert.equal(otherWorkspace.hiddenFilter, true, 'the filter names another workspace');

  const topics = { [WS_A]: [{ id: 'tp_1', name: '设计', order: 0 }, { id: 'tp_2', name: '排查', order: 1 }] };
  const themed = fixture({ topics, assignments: { [WS_A]: { ses_1: 'tp_1', ses_2: 'tp_2' } } });
  const ownGroup = { topicFilter: 'tp_1', topicFilterWorkspace: WS_A, workspaceFilter: WS_A };
  const ownPlan = locateSessionPlan({ ...themed, tree: buildTree({ ...themed, prefs: ownGroup, query: '' }), prefs: ownGroup, currentId: 'ses_1' });
  assert.equal(ownPlan.hiddenFilter, false, 'the filter names the group the session sits in');

  const otherGroup = { topicFilter: 'tp_2', topicFilterWorkspace: WS_A, workspaceFilter: WS_A };
  const otherPlan = locateSessionPlan({ ...themed, tree: buildTree({ ...themed, prefs: otherGroup, query: '' }), prefs: otherGroup, currentId: 'ses_1' });
  assert.equal(otherPlan.hiddenFilter, true, 'another group of the same workspace excludes it');
});

test('an archived session reports the archived switch and its own bucket', () => {
  const base = fixture();
  const hidden = locateSessionPlan({ ...base, tree: buildTree({ ...base, prefs: {}, query: '' }), prefs: {}, currentId: 'ses_arch' });
  assert.equal(hidden.found, true);
  assert.equal(hidden.archived, true);
  assert.equal(hidden.sectionKey, `${WS_A}:archived`);
  assert.equal(hidden.hiddenArchived, true);
  assert.equal(hidden.collapsedSection, false);

  const shown = { showArchived: true, collapsedWorkspaces: [`${WS_A}:archived`] };
  const shownPlan = locateSessionPlan({ ...base, tree: buildTree({ ...base, prefs: shown, query: '' }), prefs: shown, currentId: 'ses_arch' });
  assert.equal(shownPlan.hiddenArchived, false);
  // The archived bucket has no topic row of its own: its chevron writes the workspace-level list.
  assert.equal(shownPlan.collapsedSection, true);
});

test('a row past the reveal limit asks for its bucket to be expanded', () => {
  const base = crowded({ count: REVEAL_LIMIT + 1 });
  const collapsed = {};
  const plan = locateSessionPlan({ ...base, tree: buildTree({ ...base, prefs: collapsed, query: '' }), prefs: collapsed });
  assert.equal(plan.sessionId, `ses_${REVEAL_LIMIT}`);
  assert.equal(plan.rowIndex, REVEAL_LIMIT);
  assert.equal(plan.needsReveal, true, 'the first page of the bucket stops before this row');

  const expanded = { revealedBuckets: [`${WS_A}:${DEFAULT_TOPIC_ID}`] };
  const expandedPlan = locateSessionPlan({ ...base, tree: buildTree({ ...base, prefs: expanded, query: '' }), prefs: expanded });
  assert.equal(expandedPlan.needsReveal, false, 'a bucket the user already expanded needs no second expansion');
});

test('a session no workspace accounts for locates inside the virtual bucket', () => {
  const base = fixture();
  base.list.byId = { ...base.list.byId, ses_loose: { id: 'ses_loose', displayTitle: '游离会话', cwd: 'D:/elsewhere', updatedAt: 1 } };
  base.list.ids = [...base.list.ids, 'ses_loose'];
  const tree = buildTree({ ...base, prefs: {}, query: '' });
  const plan = locateSessionPlan({ ...base, tree, prefs: {}, currentId: 'ses_loose' });
  assert.equal(plan.workspaceId, UNGROUPED_WORKSPACE_ID);
  assert.equal(plan.sectionKey, `${UNGROUPED_WORKSPACE_ID}:${DEFAULT_TOPIC_ID}`);
  assert.equal(plan.collapsedWorkspace, false);
});

test('a session the list cannot show is reported instead of guessed at', () => {
  const base = fixture();
  const tree = buildTree({ ...base, prefs: {}, query: '' });
  assert.deepEqual(
    locateSessionPlan({ ...base, tree, prefs: {}, currentId: 'ses_sub' }),
    { found: false, reason: 'subagent', sessionId: 'ses_sub' },
    'subagent children never reach the tree',
  );
  assert.deepEqual(
    locateSessionPlan({ ...base, tree, prefs: {}, currentId: 'ses_nope' }),
    { found: false, reason: 'unknown', sessionId: 'ses_nope' },
  );
  assert.deepEqual(
    locateSessionPlan({
      ...base,
      tree: { ...tree, currentSessionId: null },
      // mainSessionId reads the retained main view before the list's current; both must go.
      list: { ...base.list, current: null, byId: { ...base.list.byId, ses_1: { ...base.list.byId.ses_1, retainedBy: null } } },
      prefs: {},
      currentId: null,
    }),
    { found: false, reason: 'no-current', sessionId: null },
    'nothing open means nothing to locate',
  );
});

/** A workspace whose default bucket holds `count` sessions that all match the query "会话". */
function searchable({ count }) {
  const ids = [];
  const byId = {};
  for (let index = 0; index < count; index += 1) {
    const id = `ses_${index}`;
    ids.push(id);
    byId[id] = { id, displayTitle: `会话 ${index}`, cwd: 'D:/alpha', updatedAt: 1000 + index };
  }
  return {
    items: [{ workspaceId: WS_A, path: 'D:/alpha', title: 'Alpha', sessionIds: ids, createdAt: 1, updatedAt: 10 }],
    list: { ids, byId, current: ids[count - 1], phase: 'ready' },
    archivedIds: [],
    pinnedIds: [],
    topicsOf: () => [],
    assignmentsOf: () => ({}),
  };
}

test('a search hit past the result cap is named, not silently dropped', () => {
  // `buildTree` stops collecting matches at `SEARCH_RESULT_LIMIT`; the row still matches the
  // query, so the old attribution set could not name the cap and the command did nothing.
  const base = searchable({ count: SEARCH_RESULT_LIMIT + 20 });
  const prefs = { searchOpen: true, search: '会话' };
  const tree = buildTree({ ...base, prefs, query: '会话' });
  assert.equal(tree.truncated, true);
  const plan = locateSessionPlan({ ...base, tree, prefs });
  assert.equal(plan.found, true);
  assert.equal(plan.hiddenSearch, false, 'the haystack matches, the query itself is not the miss');
  assert.equal(plan.hiddenLimit, true, 'the result cap is what dropped the row');
});

test('a bucket narrowed by the query needs no reveal for a row on its first page', () => {
  // The unfiltered rank is 119, but the rendered bucket holds the 11 matches and pages nothing:
  // the reveal decision has to follow the tree that is on screen, not the hidden projection.
  const base = searchable({ count: 120 });
  const prefs = { searchOpen: true, search: '会话 11' };
  const tree = buildTree({ ...base, prefs, query: '会话 11' });
  const plan = locateSessionPlan({ ...base, tree, prefs });
  assert.equal(plan.sessionId, 'ses_119');
  assert.equal(plan.rowIndex, 119, 'the unfiltered rank is still reported for context');
  assert.equal(plan.needsReveal, false, '11 mounted rows are not paged at 60');
});

test('a legacy topic filter without an owner still attributes the scope that hides the row', () => {
  // A preference document written before the filter carried its workspace: `buildTree` resolves
  // the owner by scanning workspaces, so a row in another workspace is hidden by that scope even
  // though neither `workspaceFilter` nor its topic id differs.
  const items = [
    { workspaceId: WS_A, path: 'D:/a', title: 'A', sessionIds: ['ses_a'], createdAt: 1, updatedAt: 1 },
    { workspaceId: WS_B, path: 'D:/b', title: 'B', sessionIds: ['ses_b'], createdAt: 2, updatedAt: 2 },
  ];
  const byId = {
    ses_a: { id: 'ses_a', displayTitle: 'A', cwd: 'D:/a', updatedAt: 1 },
    ses_b: { id: 'ses_b', displayTitle: 'B', cwd: 'D:/b', updatedAt: 2 },
  };
  const topicsOf = (workspaceId) => (workspaceId === WS_A
    ? [{ id: DEFAULT_TOPIC_ID, name: '默认分组', emoji: '', order: -1, system: true }]
    : []);
  const base = { items, list: { ids: ['ses_a', 'ses_b'], byId, current: 'ses_b', phase: 'ready' }, archivedIds: [], pinnedIds: [], topicsOf, assignmentsOf: () => ({}) };
  const prefs = { topicFilter: DEFAULT_TOPIC_ID };
  const tree = buildTree({ ...base, prefs, query: '' });
  assert.deepEqual(tree.groups.map((group) => group.workspaceId), [WS_A], 'the filter scopes the tree to the owning workspace');

  const plan = locateSessionPlan({ ...base, tree, prefs });
  assert.equal(plan.found, true);
  assert.equal(plan.hiddenFilter, true, 'the scope, not the topic id, is what hides the row');
});

test('0.4 ownership follows sessionIds even with shared roots, foreign cwd and an unassigned session', () => {
  const base = fixture();
  const items = base.items.map((w, i) => ({ ...w, defaultEnvironmentId: 'env_' + i, title: 'Same', path: 'D:/work/alpha' }));
  const stray = { id: 'stray', cwd: items[0].path, updatedAt: 999 };
  const list = { ...base.list, byId: { ...base.list.byId, stray } };
  const workspaces = buildWorkspaceList({ items });
  const index = createSessionIndex({ workspaces, list });
  assert.equal(index.workspaceForSession('stray'), undefined);
  assert.deepEqual(index.idsFor(workspaces[1]), ['ses_9']);
  assert.deepEqual(index.ungroupedIds, ['stray']);
  assert.equal(index.workspaceForSession('stray'), undefined);
  assert.equal(index.workspaceForSession('ses_9').workspaceId, WS_B);
  const tree = buildTree({ ...base, items, list, prefs: {}, query: '' });
  assert.deepEqual(flatten(tree.groups.find(g => g.workspaceId === WS_B)), ['ses_9']);
  assert.deepEqual(flatten(tree.groups.find(g => g.workspaceId === UNGROUPED_WORKSPACE_ID)), ['stray']);
  assert.deepEqual(withWorkspaceCounts({ workspaces, list, archivedIds: base.archivedIds }).map(w => w.visibleCount), [3, 1]);
  const promoted = promoteSessionOrder({ workspaces, byId: list.byId, previousUpdatedAt: new Map() });
  assert.deepEqual(promoted.sessionOrder[WS_B], ['ses_9']);
  assert.ok(!promoted.sessionOrder[WS_A].includes('stray'));
});

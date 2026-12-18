import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectSelection, sectionScheduleCounts, sectionScope, workspaceScope } from '../client/tree-view.js';
import { REVEAL_LIMIT } from '../client/model.js';

const topic = { kind: 'topic', id: 'tp_default', rows: [{ id: 'blank', blank: true }, { id: 'a' }, { id: 'b' }] };
const archive = {
  kind: 'archived', id: '__archived__',
  rows: Array.from({ length: REVEAL_LIMIT + 1 }, (_, i) => ({ id: 'old-' + i })),
};
const group = { workspaceId: 'w', sections: [topic, archive] };

test('workspace scopes reuse section scopes and cannot retain overflow after folding a reveal', () => {
  const folded = new Set();
  const limited = workspaceScope(group, folded);
  assert.equal(limited.sections[0], sectionScope(topic, false));
  assert.equal(limited.sections[1], sectionScope(archive, false));
  assert.equal(limited.visible.length, REVEAL_LIMIT + 2);
  assert.equal(limited.visible.includes('blank'), false);
  assert.equal(limited.hidden, 1);
  assert.equal(workspaceScope(group, new Set(['other:archived'])), limited);
  const all = workspaceScope(group, new Set(['w:archived']));
  assert.equal(all.visible.at(-1), 'old-' + REVEAL_LIMIT);
  assert.equal(all.hidden, 0);
  const restored = workspaceScope(group, folded);
  assert.deepEqual(restored.visible, limited.visible);
  assert.equal(restored.visible.includes('old-' + REVEAL_LIMIT), false);
  const collapsed = { ...archive, collapsed: true };
  assert.equal(workspaceScope({ ...group, sections: [collapsed] }, folded).visible.length, REVEAL_LIMIT + 1);
  const changed = { ...topic, rows: [{ id: 'replacement' }] };
  assert.deepEqual(workspaceScope({ ...group, sections: [changed] }, folded).visible, ['replacement']);
});

test('selection skips empty scans, drops stale ids, preserves tree order and reuses unchanged sets', () => {
  const unreadable = { get sections() { assert.fail('empty selection scanned the tree'); } };
  assert.deepEqual(projectSelection([unreadable], new Set()).rows, []);
  const a = projectSelection([group], new Set(['old-1', 'b', 'missing', 'a']));
  const b = projectSelection([group], new Set(['a', 'b', 'old-2']));
  assert.deepEqual(a.rows.map((row) => row.id), ['a', 'b', 'old-1']);
  assert.equal(a.bySection.get(topic), b.bySection.get(topic));
  assert.notEqual(a.bySection.get(archive), b.bySection.get(archive));
  assert.deepEqual([...a.bySection.get(archive)], ['old-1']);
  assert.deepEqual([...b.bySection.get(archive)], ['old-2']);
});

test('schedule marks change only when a row gains or loses a task', () => {
  const first = new Map([['a', [{ title: 'task' }]]]);
  const counts = sectionScheduleCounts(topic, first);
  assert.equal(counts.get('a'), 1);
  assert.equal(sectionScheduleCounts(archive, first), null);
  assert.equal(sectionScheduleCounts(topic, new Map([['a', [{ title: 'renamed' }]]])), counts);
  const two = sectionScheduleCounts(topic, new Map([['a', [{}, {}]]]));
  assert.equal(two.get('a'), 2);
  const moved = sectionScheduleCounts(topic, new Map([['b', [{}, {}]]]));
  assert.equal(moved.get('b'), 2);
  assert.equal(moved.has('a'), false);
  assert.equal(sectionScheduleCounts(topic, new Map()), null);
});

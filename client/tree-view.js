/** Projections shared by the tree, batch toolbar and menus. Model sections are immutable. */
import { selectableIds } from './model.js';

export function sectionKey(group, section) {
  return `${group.workspaceId}:${section.kind === 'archived' ? 'archived' : section.id}`;
}

// Each section has at most two scopes. A change in membership or collapse state
// produces a new section, so an old scope cannot widen a later batch.
const sectionScopes = new WeakMap();
const groupScopes = new WeakMap();

export function sectionScope(section, revealed) {
  let scopes = sectionScopes.get(section);
  if (!scopes) {
    scopes = {};
    sectionScopes.set(section, scopes);
  }
  const key = revealed ? 'full' : 'limited';
  return scopes[key] ??= selectableIds(section, { revealed });
}

export function workspaceScope(group, revealedBuckets) {
  const cached = groupScopes.get(group);
  if (cached && cached.revealedBuckets === revealedBuckets) return cached.scope;
  const sections = group.sections.map((section) => sectionScope(section, revealedBuckets.has(sectionKey(group, section))));
  if (cached && sections.every((scope, i) => scope === cached.scope.sections[i])) {
    cached.revealedBuckets = revealedBuckets;
    return cached.scope;
  }
  const scope = {
    sections,
    visible: sections.flatMap((part) => part.visible),
    hidden: sections.reduce((count, part) => count + part.hidden.length, 0),
  };
  groupScopes.set(group, { revealedBuckets, scope });
  return scope;
}

// Walk once in display order for the toolbar and the sections. Reuse each unchanged
// section's Set so toggling a checkbox only redraws the affected bucket.
const selectedBySection = new WeakMap();
const emptySelection = { rows: [], bySection: new Map() };

export function projectSelection(groups, selected) {
  if (!selected.size) return emptySelection;
  const rows = [];
  const bySection = new Map();
  for (const group of groups) {
    for (const section of group.sections) {
      let ids;
      for (const row of section.rows) {
        if (!selected.has(row.id)) continue;
        rows.push(row);
        (ids ??= []).push(row.id);
      }
      if (!ids) continue;
      let set = selectedBySection.get(section);
      if (!set || set.size !== ids.length || !ids.every((id) => set.has(id))) {
        set = new Set(ids);
        selectedBySection.set(section, set);
      }
      bySection.set(section, set);
    }
  }
  return { rows, bySection };
}

// The mark and its accessible name depend only on the task count. The hover card
// and delete preview read full records directly from the current catalog.
const scheduleCache = new WeakMap();

export function sectionScheduleCounts(section, schedules) {
  if (!schedules?.size) {
    scheduleCache.delete(section);
    return null;
  }
  const cached = scheduleCache.get(section);
  if (cached?.schedules === schedules) return cached.counts;
  let counts = null;
  for (const row of section.rows) {
    const count = schedules.get(row.id)?.length;
    if (count) (counts ??= new Map()).set(row.id, count);
  }
  if (counts && counts.size === cached?.counts?.size) {
    let same = true;
    for (const [id, count] of counts) {
      if (cached.counts.get(id) !== count) {
        same = false;
        break;
      }
    }
    if (same) counts = cached.counts;
  }
  scheduleCache.set(section, { schedules, counts });
  return counts;
}

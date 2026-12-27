import * as React from 'react';

const IDLE = { hits: null, status: null };
const PENDING = { hits: null, status: 'pending' };

/**
 * The header already debounces the query. Only a committed, visible search
 * opens a stream. Workspace and topic filters are local and can reuse hits.
 */
export function useSessionSearch(actions, query, showArchived, archivedIds) {
  // With archives excluded, restoring a session can change the host's result window.
  const excluded = showArchived ? null : archivedIds;
  const scope = React.useMemo(() => query
    ? { query, archived: showArchived ? 'include' : 'exclude' }
    : null, [query, showArchived, excluded]);
  const [result, setResult] = React.useState(null);

  React.useEffect(() => {
    if (!scope) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    let delay = 2000;
    let busy = false;
    let visible = null;
    const publish = (status, more = null) => {
      if (!signal.aborted) setResult({ scope, hits: visible, status, more });
    };

    // The host has a global result window. Even a page with no hits in this
    // particular topic can lead to a match on a later page.
    const read = async (before = new Map(), refresh = false) => {
      if (busy || signal.aborted) return;
      busy = true;
      clearTimeout(timer);
      if (!refresh) publish('pending');
      const hits = new Map(before);
      try {
        const stream = actions.searchSessions({
          ...scope,
          expanded: true,
          ...(before.size ? { seen: [...before.keys()] } : {}),
          ...(before.size || refresh ? { continuation: true } : {}),
        }, signal);
        if (!stream) return publish('unavailable');
        for await (const frame of stream) {
          if (signal.aborted) return;
          if (frame.type === 'matches') {
            for (const hit of frame.items) hits.set(hit.sessionId, hit);
            // Refreshing the index must not flash away the previous page.
            if (!refresh) {
              visible = new Map(hits);
              publish('pending');
            }
          } else if (frame.type === 'done') {
            if (!frame.available) {
              visible = null;
              return publish('unavailable');
            }
            visible = hits;
            const more = frame.hasMore && hits.size > before.size ? () => read(hits) : null;
            if (!frame.complete && (frame.progress?.state ?? 'indexing') === 'indexing') {
              publish('indexing', more);
              timer = setTimeout(() => read(before, true), delay);
              delay = Math.min(delay * 2, 30000);
            } else {
              publish(frame.complete ? null : 'partial', more);
            }
            return;
          }
        }
        publish('partial');
      } catch {
        publish('failed');
      } finally {
        busy = false;
      }
    };
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [actions, scope]);

  // Effects run after render. Never project the previous query's rows during that gap.
  return !scope ? IDLE : result?.scope === scope ? result : PENDING;
}

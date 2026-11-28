/**
 * Client store lifecycle: teardown and request timeouts.
 *
 * The panel tests load the built bundle in a full JSDOM; these cases only need the store and a
 * fake transport, so they stay focused on the two failure paths that used to outlive the
 * component: a load that fails after `dispose()` and a host that never answers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html lang="en"><body></body></html>', { url: 'http://127.0.0.1:3080/' });
global.window = dom.window;
global.document = dom.window.document;
global.localStorage = dom.window.localStorage;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A fetch that only settles when aborted, so the test controls the timing. */
function hangingFetch(urls) {
  return (url, options) => new Promise((resolve, reject) => {
    urls.push(String(url));
    const signal = options?.signal;
    const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) fail();
    else signal?.addEventListener('abort', fail, { once: true });
  });
}

test('dispose aborts an in-flight state read and never schedules another', async () => {
  const urls = [];
  global.fetch = hangingFetch(urls);
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore();
  store.subscribe(() => {});

  const pending = store.load();
  await sleep(10);
  store.dispose();
  await pending;
  await sleep(700);

  const stateCalls = urls.filter((url) => url.endsWith('/state'));
  assert.equal(stateCalls.length, 1, 'the in-flight request is aborted and no retry follows teardown');
  assert.equal(await store.load(), false, 'a load started after teardown is a no-op');
  assert.equal(urls.filter((url) => url.endsWith('/state')).length, 1);
});

test('a host that never answers times out and enters the bounded retry', async () => {
  const urls = [];
  global.fetch = hangingFetch(urls);
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore({ stateTimeoutMs: 20 });
  store.subscribe(() => {});

  const pending = store.load();
  await sleep(650);
  assert.ok(
    urls.filter((url) => url.endsWith('/state')).length >= 2,
    'the timeout is treated as a transport failure and retried',
  );
  store.dispose();
  await pending;
  const afterDispose = urls.filter((url) => url.endsWith('/state')).length;
  await sleep(700);
  assert.equal(urls.filter((url) => url.endsWith('/state')).length, afterDispose, 'dispose stops the retry chain');
});

test('a hung write times out, clears busy and releases the serialized queue', async () => {
  const urls = [];
  global.fetch = (url, options = {}) => {
    const method = options.method ?? 'GET';
    urls.push({ method, url: String(url) });
    if (method === 'POST') {
      // A host that accepted the connection and never answers, but still honours the abort the
      // request timeout sends (a bare pending promise would make the abort a no-op).
      return new Promise((resolve, reject) => {
        const signal = options.signal;
        const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) fail();
        else signal?.addEventListener('abort', fail, { once: true });
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { enabled: true, deleteAvailable: true, revision: 1, workspaces: {} } }),
    });
  };
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore({ requestTimeoutMs: 30 });
  store.subscribe(() => {});
  await store.load();

  await assert.rejects(
    store.assign({ workspaceId: 'ws_a', sessionIds: ['ses_a'], topicId: 'tp_default' }),
    (error) => error?.code === 'timeout',
  );
  assert.equal(store.getState().busy, null, 'busy is released after the timeout');
  assert.match(String(store.getState().error), /not confirmed/i, 'the banner says the outcome is unknown');

  await assert.rejects(
    store.updateTopic({ workspaceId: 'ws_a', topicId: 'tp_x', name: 'B' }),
    (error) => error?.code === 'timeout',
  );
  assert.equal(
    urls.filter((entry) => entry.method === 'POST').length,
    2,
    'the queue released the second write instead of blocking it forever',
  );
  store.dispose();
});

test('a write timeout re-reads the revision before the next queued write', async () => {
  let hostRevision = 1;
  const expectedRevisions = [];
  global.fetch = (url, options = {}) => {
    if (String(url).includes('/emojis')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, result: { emojis: [] } }) });
    }
    if ((options.method ?? 'GET') === 'GET') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { enabled: true, deleteAvailable: true, revision: hostRevision, workspaces: {} } }),
      });
    }
    const body = JSON.parse(options.body);
    expectedRevisions.push(body.expectedRevision);
    if (expectedRevisions.length === 1) {
      // The host applies the write but the response is lost; the first request times out.
      hostRevision = 2;
      return new Promise((resolve, reject) => {
        const signal = options.signal;
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
    }
    if (body.expectedRevision !== hostRevision) {
      return Promise.resolve({ ok: false, status: 409, json: async () => ({ ok: false, code: 'revision-conflict', currentRevision: hostRevision, error: 'conflict' }) });
    }
    hostRevision += 1;
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, result: { revision: hostRevision } }) });
  };
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore({ requestTimeoutMs: 25 });
  store.subscribe(() => {});
  await store.load();
  await assert.rejects(
    store.assign({ workspaceId: 'ws_a', sessionIds: ['ses_a'], topicId: 'tp_default' }),
    (error) => error?.code === 'timeout',
  );
  await store.assign({ workspaceId: 'ws_a', sessionIds: ['ses_b'], topicId: 'tp_default' });
  assert.deepEqual(expectedRevisions, [1, 2], 'the second write uses the revision the timeout re-read produced');
  assert.equal(store.getState().revision, 3);
  store.dispose();
});

test('a successful write applies its snapshot without a read and invalidates an older in-flight read', async () => {
  const initial = {
    enabled: true,
    deleteAvailable: true,
    revision: 1,
    updatedAt: 1,
    readOnly: false,
    warning: null,
    warningCode: null,
    workspaces: {},
  };
  const committed = {
    ...initial,
    revision: 2,
    updatedAt: 2,
    workspaces: {
      ws_a: {
        topics: [{ id: 'tp_default', name: 'Default', emoji: '', order: 0, createdAt: 0, system: true }],
        assignments: { ses_a: 'tp_default' },
      },
    },
  };
  let stateReads = 0;
  let resolveStale;
  global.fetch = async (url, options = {}) => {
    if (String(url).includes('/emojis')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { emojis: [] } }) };
    }
    if (String(url).includes('open-in-app/apps')) {
      return { ok: true, status: 200, json: async () => ({ apps: [] }) };
    }
    if ((options.method ?? 'GET') === 'GET') {
      stateReads += 1;
      if (stateReads === 2) {
        return new Promise((resolve) => {
          resolveStale = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true, result: initial }) });
        });
      }
      const result = stateReads === 1 ? initial : committed;
      return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { revision: 2, result: { changed: 1 }, snapshot: committed } }),
    };
  };
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore();
  store.subscribe(() => {});
  await store.load();
  const staleLoad = store.load();
  await store.assign({ workspaceId: 'ws_a', sessionIds: ['ses_a'], topicId: 'tp_default' });
  assert.equal(stateReads, 2, 'the write does not add a third state request');
  assert.equal(store.getState().revision, 2);
  assert.deepEqual(store.getState().workspaces, committed.workspaces);

  resolveStale();
  assert.equal(await staleLoad, false, 'the pre-write read is ignored');
  assert.equal(store.getState().revision, 2);
  assert.deepEqual(store.getState().workspaces, committed.workspaces);
  store.dispose();
});

test('a successful write without a snapshot keeps the legacy state re-read', async () => {
  const initial = { enabled: true, deleteAvailable: true, revision: 1, workspaces: {} };
  const committed = {
    ...initial,
    revision: 2,
    workspaces: { ws_a: { topics: [], assignments: { ses_a: 'tp_default' } } },
  };
  let hostState = initial;
  let stateReads = 0;
  global.fetch = async (url, options = {}) => {
    if (String(url).includes('/emojis')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { emojis: [] } }) };
    }
    if (String(url).includes('open-in-app/apps')) {
      return { ok: true, status: 200, json: async () => ({ apps: [] }) };
    }
    if ((options.method ?? 'GET') === 'GET') {
      stateReads += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true, result: hostState }) };
    }
    hostState = committed;
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { revision: 2, result: { changed: 1 } } }) };
  };
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore();
  store.subscribe(() => {});
  await store.load();
  await store.assign({ workspaceId: 'ws_a', sessionIds: ['ses_a'], topicId: 'tp_default' });
  assert.equal(stateReads, 2, 'an older host still answers the post-write GET');
  assert.equal(store.getState().revision, 2);
  assert.deepEqual(store.getState().workspaces, committed.workspaces);
  store.dispose();
});

test('a revision conflict still re-reads the other window\'s snapshot', async () => {
  const initial = { enabled: true, deleteAvailable: true, revision: 1, workspaces: {} };
  const committed = {
    ...initial,
    revision: 2,
    workspaces: { ws_a: { topics: [], assignments: { ses_other: 'tp_default' } } },
  };
  let hostState = initial;
  let stateReads = 0;
  global.fetch = async (url, options = {}) => {
    if (String(url).includes('/emojis')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { emojis: [] } }) };
    }
    if (String(url).includes('open-in-app/apps')) {
      return { ok: true, status: 200, json: async () => ({ apps: [] }) };
    }
    if ((options.method ?? 'GET') === 'GET') {
      stateReads += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true, result: hostState }) };
    }
    hostState = committed;
    return {
      ok: false,
      status: 409,
      json: async () => ({ ok: false, code: 'revision-conflict', currentRevision: 2, error: 'conflict' }),
    };
  };
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore();
  store.subscribe(() => {});
  await store.load();
  await assert.rejects(
    store.assign({ workspaceId: 'ws_a', sessionIds: ['ses_a'], topicId: 'tp_default' }),
    (error) => error?.code === 'revision-conflict' && error?.reloadHint === true,
  );
  assert.equal(stateReads, 2);
  assert.equal(store.getState().revision, 2);
  assert.deepEqual(store.getState().workspaces, committed.workspaces);
  assert.equal(store.getState().error, 'conflict');
  assert.equal(store.getState().busy, null);
  store.dispose();
});

test('a store error code is localized before it reaches the UI', async () => {
  global.fetch = async () => ({
    ok: false,
    status: 400,
    json: async () => ({ ok: false, code: 'topic-name-taken', error: '该工作区已存在同名主题「X」' }),
  });
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore();
  store.subscribe(() => {});
  await assert.rejects(
    store.updateTopic({ workspaceId: 'ws_a', topicId: 'tp_x', name: 'X' }),
    (error) => error?.code === 'topic-name-taken' && /already has a topic/i.test(error.message),
  );
  assert.match(String(store.getState().error), /already has a topic/i);
  store.dispose();
});

test('a transient emoji failure is retried instead of permanently downgrading the picker', async () => {
  let emojiCalls = 0;
  global.fetch = async (url) => {
    if (String(url).includes('/emojis')) {
      emojiCalls += 1;
      if (emojiCalls === 1) {
        return { ok: false, status: 500, json: async () => ({ ok: false, code: 'internal', error: 'boom' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { emojis: ['A', 'B'] } }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { enabled: true, deleteAvailable: true, revision: 1, workspaces: {} } }),
    };
  };
  const { createPanelStore } = await import('../client/store.js');
  const store = createPanelStore({ stateTimeoutMs: 200 });
  store.subscribe(() => {});
  await store.load();
  await sleep(20);
  assert.deepEqual(store.getState().emojis, [], 'the first answer was a 500');

  await store.load();
  await sleep(20);
  assert.deepEqual(store.getState().emojis, ['A', 'B'], 'the next load retries the static table');
  assert.equal(emojiCalls, 2);
  store.dispose();
});

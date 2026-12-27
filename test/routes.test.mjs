/**
 * Route wiring for `lib/index.js`.
 *
 * The panel talks to these handlers; they were previously untested, so the loopback guard, the
 * method gate and the error mapping had no coverage at all. Everything here is exercised against
 * the real plugin entry with a fake `webServer`, not against a re-implementation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../lib/index.js';
import { createTopicStore } from '../lib/store.js';
import { encodeSegment } from '../lib/session-files.js';

const API = '/dsh-better-workspace/api';

/** Boots the plugin against captured webServer and connection carriers, plus adopted services. */
async function boot({ home, services = {}, config } = {}) {
  const routes = [];
  const connectionRoutes = [];
  const ctx = {
    inject(names, enter) {
      if (names.includes('webServer')) {
        enter({
          get: () => ({ register: (route) => { routes.push(route); return () => {}; } }),
          effect: () => {},
        });
      }
      if (names.includes('connection')) {
        enter({
          get: () => ({
            fetch: {
              register: (route) => { connectionRoutes.push(route); return () => {}; },
            },
          }),
          effect: () => {},
        });
      }
    },
    get(name) {
      if (name in services) return services[name];
      return undefined;
    },
    logger: { warn() {} },
  };
  plugin(ctx, config ?? { enabled: true, storageHome: home });
  const find = (path) => routes.find((route) => route.path === path);
  return { routes, connectionRoutes, find };
}

/** Minimal req/res pair; the WebRoute contract is `handle(req, res)`. */
function fakeRequest({ method = 'POST', host = '127.0.0.1:3080', origin, contentType = 'application/json', body } = {}) {
  const headers = { host };
  if (origin !== undefined) headers.origin = origin;
  if (contentType !== null) headers['content-type'] = contentType;
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      yield* payload;
    },
  };
}

function fakeResponse() {
  const out = { status: 0, headers: {}, body: null };
  return {
    out,
    writeHead(status, extra) {
      out.status = status;
      Object.assign(out.headers, extra ?? {});
      return this;
    },
    end(text) {
      out.body = text === undefined ? null : String(text);
    },
  };
}

async function call(route, request) {
  const res = fakeResponse();
  await route.handler(request, res);
  return { status: res.out.status, headers: res.out.headers, json: res.out.body === null ? null : JSON.parse(res.out.body) };
}

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-routes-'));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test('every route is registered on both carriers', async () => {
  await withHome(async (home) => {
    const { routes, connectionRoutes } = await boot({ home });
    const expected = [
      `${API}/state`,
      `${API}/emojis`,
      `${API}/topics/create`,
      `${API}/topics/update`,
      `${API}/topics/delete`,
      `${API}/topics/reorder`,
      `${API}/assign`,
      `${API}/sessions/adopt`,
      `${API}/delete/preview`,
      `${API}/delete/execute`,
    ].sort();
    assert.deepEqual(routes.map((route) => route.path).sort(), expected, 'webServer exposes the complete route table');
    assert.deepEqual(
      connectionRoutes.map((route) => route.path).sort(),
      expected.map((path) => `/api${path}`).sort(),
      'the Desktop carrier mirrors every route under /api',
    );

    const stateRoute = connectionRoutes.find((route) => route.path === `/api${API}/state`);
    const response = await stateRoute.fetch(new Request(`http://localhost/api${API}/state`));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    // The Desktop carrier is loopback-authenticated, but the absolute path is still not part of
    // the contract the panel consumes; it lives in README's data section instead.
    assert.equal('storage' in body.result, false, 'the payload carries no absolute storage path');
  });
});

test('enableDelete:false answers 403 on both delete routes and hides the command', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home, config: { enabled: true, storageHome: home, enableDelete: false } });
    for (const path of [`${API}/delete/preview`, `${API}/delete/execute`]) {
      const result = await call(find(path), fakeRequest({ body: { sessionIds: ['ses_x'], confirm: true } }));
      assert.equal(result.status, 403, `${path} is disabled`);
      assert.equal(result.json.code, 'delete-disabled');
    }
    const state = await call(find(`${API}/state`), fakeRequest({ method: 'GET' }));
    assert.equal(state.status, 200);
    assert.equal(state.json.result.deleteAvailable, false);
  });
});

test('a delete whose host-record cleanup throws still forgets the sidecar assignment', async () => {
  await withHome(async (home) => {
    const sessionId = 'ses_cleanup_route';
    const dir = join(home, 'sessions', '--C-Work-demo--', encodeSegment(sessionId));
    await mkdir(dir, { recursive: true });
    const log = join(dir, 'session.v3.jsonl');
    await writeFile(log, `${JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd: 'C:/Work/demo' })}\n`, 'utf8');
    const old = new Date(Date.now() - 60_000);
    await utimes(log, old, old);
    const sidecar = createTopicStore({ configuredHome: home });
    await sidecar.assign({ workspaceId: 'ws_a', sessionIds: [sessionId], topicId: null, expectedRevision: 0 });

    const { find } = await boot({
      home,
      services: {
        storageDomain: {
          get() {
            throw new Error('storage boom');
          },
        },
      },
    });
    const executed = await call(find(`${API}/delete/execute`), fakeRequest({ body: { sessionIds: [sessionId], confirm: true } }));
    assert.equal(executed.status, 200);
    assert.equal(executed.json.result.items[0].status, 'deleted');
    assert.equal(executed.json.result.items[0].cleanup?.failed, true);

    const state = await call(find(`${API}/state`), fakeRequest({ method: 'GET', body: undefined }));
    assert.equal(state.json.result.workspaces.ws_a?.assignments?.[sessionId], undefined, 'the stale topic assignment was forgotten');
  });
});

test('the adopt route refuses a cross-site request', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home, services: { workspaceRegistry: {}, sessionPersistence: {} } });
    const result = await call(find(`${API}/sessions/adopt`), fakeRequest({ origin: 'http://evil.example' }));
    assert.equal(result.status, 403);
    assert.equal(result.json.code, 'origin');
  });
});

test('the write routes refuse an opaque Origin', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home, services: { workspaceRegistry: {}, sessionPersistence: {} } });
    const result = await call(find(`${API}/sessions/adopt`), fakeRequest({ origin: 'null' }));
    assert.equal(result.status, 403);
    assert.equal(result.json.code, 'origin');
  });
});

test('the 64 KiB body cap rejects one byte over but accepts the boundary on both carriers', async () => {
  await withHome(async (home) => {
    const { find, connectionRoutes } = await boot({ home });
    const bodyOfSize = (bytes) => {
      const base = { workspaceId: 'ws_cap', name: 'A', expectedRevision: 1, pad: '' };
      const overhead = Buffer.byteLength(JSON.stringify(base), 'utf8');
      return { ...base, pad: 'x'.repeat(bytes - overhead) };
    };

    const exact = bodyOfSize(64 * 1024);
    assert.equal(Buffer.byteLength(JSON.stringify(exact), 'utf8'), 64 * 1024);
    const exactWeb = await call(find(`${API}/topics/create`), fakeRequest({ body: exact }));
    assert.notEqual(exactWeb.status, 413, 'exactly 64 KiB is inside the cap');
    const exactRoute = connectionRoutes.find((route) => route.path === `/api${API}/topics/create`);
    const exactResponse = await exactRoute.fetch(new Request(`http://localhost/api${API}/topics/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exact),
    }));
    assert.notEqual(exactResponse.status, 413);

    const over = bodyOfSize(64 * 1024 + 1);
    const overWeb = await call(find(`${API}/topics/create`), fakeRequest({ body: over }));
    assert.equal(overWeb.status, 413);
    assert.equal(overWeb.json.code, 'body-too-large');
    const overResponse = await exactRoute.fetch(new Request(`http://localhost/api${API}/topics/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(over),
    }));
    assert.equal(overResponse.status, 413);
    assert.equal((await overResponse.json()).code, 'body-too-large');
  });
});

test('a write without a JSON content type is refused before parsing', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const result = await call(find(`${API}/topics/create`), fakeRequest({ contentType: 'text/plain', body: { workspaceId: 'ws_a', name: 'A' } }));
    assert.equal(result.status, 415);
    assert.equal(result.json.code, 'unsupported-media-type');
    const missing = await call(find(`${API}/topics/create`), fakeRequest({ contentType: null, body: {} }));
    assert.equal(missing.status, 415);
  });
});

test('the adopt route refuses a non-loopback Host', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home, services: { workspaceRegistry: {}, sessionPersistence: {} } });
    const result = await call(find(`${API}/sessions/adopt`), fakeRequest({ host: '10.0.0.5:3080' }));
    assert.equal(result.status, 403);
  });
});

test('the adopt route answers 405 for GET', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const result = await call(find(`${API}/sessions/adopt`), fakeRequest({ method: 'GET' }));
    assert.equal(result.status, 405);
    assert.equal(result.json.code, 'method');
  });
});

test('the adopt route reports unavailable instead of failing on a bare host', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const result = await call(find(`${API}/sessions/adopt`), fakeRequest({ body: {} }));
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.result.available, false);
    assert.deepEqual(result.json.result.adopted, []);
  });
});

test('the adopt route re-attaches through the host and is idempotent', async () => {
  await withHome(async (home) => {
    const { mkdir } = await import('node:fs/promises');
    const project = join(home, 'project');
    await mkdir(project);
    const record = { path: project, sessionIds: [] };
    const workspace = {
      id: 'ws_a',
      get path() { return record.path; },
      get sessionIds() { return record.sessionIds; },
      async attachSession(id) {
        record.sessionIds = [id, ...record.sessionIds];
      },
    };
    // 0.2.1 always exposes the raw record table; without it the entity getter hides ids whose
    // cwd no longer matches, and the repair refuses to guess (see `adopt.js`). The fake table
    // stays live so a second call sees what the first one attached.
    const table = {
      keys: () => ['ws_a'],
      get: (key) => (key === 'ws_a' ? { sessionIds: record.sessionIds } : undefined),
    };
    const registry = { list: () => [workspace], archivedSessionIds: [], table };
    const persistence = { list: async () => [{ header: { id: 'ses_orphan', cwd: project, version: 4, type: 'session' } }] };
    const { find } = await boot({ home, services: { workspaceRegistry: registry, sessionPersistence: persistence } });

    const first = await call(find(`${API}/sessions/adopt`), fakeRequest({ body: {} }));
    assert.equal(first.status, 200);
    assert.deepEqual(first.json.result.adopted, ['ses_orphan']);
    assert.deepEqual(record.sessionIds, ['ses_orphan']);

    const second = await call(find(`${API}/sessions/adopt`), fakeRequest({ body: {} }));
    assert.deepEqual(second.json.result.adopted, [], 'a repeat is a no-op');
    assert.deepEqual(record.sessionIds, ['ses_orphan'], 'and does not duplicate the id');
  });
});

test('adopt refuses to repair when the registry exposes no raw table', async () => {
  await withHome(async (home) => {
    const { mkdir } = await import('node:fs/promises');
    const project = join(home, 'project');
    await mkdir(project);
    // The entity getter filters out ids whose cwd no longer matches, so "not listed" cannot be
    // read as "not accounted": attaching one of those to another workspace would double-account
    // a session, which the native registry refuses to boot. Skip instead of guessing.
    const workspace = {
      id: 'ws_a',
      path: project,
      get sessionIds() { return []; },
      attachSession: async () => { throw new Error('must not be called'); },
    };
    const registry = { list: () => [workspace], archivedSessionIds: [] };
    const persistence = { list: async () => [{ header: { id: 'ses_orphan', cwd: project, type: 'session' } }] };
    const { find } = await boot({ home, services: { workspaceRegistry: registry, sessionPersistence: persistence } });
    const result = await call(find(`${API}/sessions/adopt`), fakeRequest({ body: {} }));
    assert.equal(result.status, 200);
    assert.equal(result.json.result.available, false);
    assert.deepEqual(result.json.result.adopted, []);
  });
});

test('/state maps an unreadable document to the same JSON error envelope', async () => {
  await withHome(async (home) => {
    // A directory where the document belongs makes readFile fail with EISDIR (not ENOENT),
    // which is the class of error that used to escape the handler as a bare 500.
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(home, 'dsh-better-workspace', 'topics.v1.json'), { recursive: true });
    const { find } = await boot({ home });
    const result = await call(find(`${API}/state`), fakeRequest({ method: 'GET', body: undefined, contentType: null }));
    assert.equal(result.status, 500);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.code, 'store-unreadable');
  });
});

test('/state stays a read-only GET carrying the topic document', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const result = await call(find(`${API}/state`), fakeRequest({ method: 'GET', body: undefined }));
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.result.readOnly, false);
    assert.equal(typeof result.json.result.workspaces, 'object');
    const wrong = await call(find(`${API}/state`), fakeRequest({ method: 'POST', body: {} }));
    assert.equal(wrong.status, 405);
  });
});

test('changed and unchanged writes return the exact committed /state snapshot', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const created = await call(find(`${API}/topics/create`), fakeRequest({
      body: { workspaceId: 'ws_a', name: 'A', expectedRevision: 0 },
    }));
    assert.equal(created.status, 200);
    const state = await call(find(`${API}/state`), fakeRequest({ method: 'GET', body: undefined }));
    assert.deepEqual(created.json.result.snapshot, state.json.result);
    assert.equal('storage' in created.json.result.snapshot, false);

    const unchanged = await call(find(`${API}/topics/update`), fakeRequest({
      body: {
        workspaceId: 'ws_a',
        topicId: created.json.result.result.topic.id,
        name: 'A',
        expectedRevision: created.json.result.revision,
      },
    }));
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.json.result.unchanged, true);
    assert.deepEqual(unchanged.json.result.snapshot, state.json.result);

    const unchangedReorder = await call(find(`${API}/topics/reorder`), fakeRequest({
      body: {
        workspaceId: 'ws_a',
        topicIds: state.json.result.workspaces.ws_a.topics.map((topic) => topic.id),
        expectedRevision: created.json.result.revision,
      },
    }));
    assert.equal(unchangedReorder.status, 200);
    assert.equal(unchangedReorder.json.result.unchanged, true);
    assert.deepEqual(unchangedReorder.json.result.snapshot, state.json.result);
  });
});

test('the glyph table is a cached GET and no longer rides on /state', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const emojis = await call(find(`${API}/emojis`), fakeRequest({ method: 'GET', body: undefined }));
    assert.equal(emojis.status, 200);
    assert.equal(emojis.json.result.emojis.length, 1915);
    assert.match(String(emojis.headers['cache-control']), /max-age=\d+/, 'a static table is worth a browser cache');

    const state = await call(find(`${API}/state`), fakeRequest({ method: 'GET', body: undefined }));
    assert.equal('emojis' in state.json.result, false, 'the revisioned document no longer carries 11KB of glyphs');
    assert.match(String(state.headers['cache-control']), /no-store/, 'while the document itself must never be cached');
  });
});

test('a disabled plugin still answers /state, so the panel can hand the region back', async () => {
  const { routes, find } = await boot({ home: join(tmpdir(), 'dsh-disabled-unused'), config: { enabled: false } });
  // Only the kill-switch answer: no store, no sidecar, no delete routes.
  assert.deepEqual(routes.map((route) => route.path), [`${API}/state`]);
  const state = await call(find(`${API}/state`), fakeRequest({ method: 'GET', body: undefined }));
  assert.equal(state.status, 200);
  assert.equal(state.json.result.enabled, false, 'the panel sees "switched off" and unmounts itself');
});

test('a session filed into another workspace is refused, a matching one is not', async () => {
  await withHome(async (home) => {
    const services = {
      workspaceRegistry: {
        list: () => [
          { id: 'ws_a', path: 'D:/work/a', sessionIds: [] },
          { id: 'ws_b', path: 'D:/work/b', sessionIds: [] },
        ],
      },
      sessionPersistence: {
        list: async () => [
          { header: { type: 'session', id: 'ses_a', cwd: 'D:/work/a' } },
          { header: { type: 'session', id: 'ses_b', cwd: 'D:/work/b' } },
        ],
      },
    };
    const { find } = await boot({ home, services });
    const assign = find(`${API}/assign`);

    const crossed = await call(assign, fakeRequest({ body: { workspaceId: 'ws_a', sessionIds: ['ses_b'], topicId: null, expectedRevision: 0 } }));
    assert.equal(crossed.status, 400, 'proof of a mismatch is a client error, not a 500');
    assert.equal(crossed.json.code, 'cross-workspace');

    const created = await call(find(`${API}/topics/create`), fakeRequest({ body: { workspaceId: 'ws_b', name: 'X', sessionIds: ['ses_a'], expectedRevision: 0 } }));
    assert.equal(created.status, 400, 'the create route carries the same guard');

    const same = await call(assign, fakeRequest({ body: { workspaceId: 'ws_a', sessionIds: ['ses_a'], topicId: null, expectedRevision: 0 } }));
    assert.equal(same.status, 200, 'a session that lives in that workspace is filed normally');

    const unknown = await call(assign, fakeRequest({ body: { workspaceId: 'ws_b', sessionIds: ['ses_new'], topicId: null, expectedRevision: 1 } }));
    assert.equal(unknown.status, 200, 'a session the host has not accounted yet is exactly the case this must not block');
  });
});

test('a registry that cannot be read skips the membership guard instead of failing the write', async () => {
  await withHome(async (home) => {
    const services = {
      // Exactly what `WorkspaceRegistry.list()` does before `[Service.init]` completes.
      workspaceRegistry: { list() { throw new Error('workspace registry is not started yet'); } },
      sessionPersistence: { list: async () => [] },
    };
    const { find } = await boot({ home, services });
    const result = await call(find(`${API}/assign`), fakeRequest({ body: { workspaceId: 'ws_a', sessionIds: ['ses_a'], topicId: null, expectedRevision: 0 } }));
    assert.equal(result.status, 200, 'the guard is best-effort: an unreadable registry must not 500');
    assert.equal(result.json.ok, true);
  });
});

test('a workspace registered through a symlink still proves ownership', async (t) => {
  await withHome(async (home) => {
    const { mkdir, symlink } = await import('node:fs/promises');
    const project = join(home, 'project');
    const other = join(home, 'other');
    await mkdir(project);
    await mkdir(other);
    const link = join(home, 'link');
    try {
      await symlink(project, link, 'junction');
    } catch {
      t.skip('directory links are not available on this platform');
      return;
    }
    const services = {
      workspaceRegistry: {
        list: () => [
          { id: 'ws_link', path: link, sessionIds: [] },
          { id: 'ws_other', path: other, sessionIds: [] },
        ],
      },
      sessionPersistence: {
        // The header carries the canonical spelling; the workspace was registered through a link.
        list: async () => [{ header: { type: 'session', id: 'ses_real', cwd: project } }],
      },
    };
    const { find } = await boot({ home, services });
    const crossed = await call(find(`${API}/assign`), fakeRequest({
      body: { workspaceId: 'ws_other', sessionIds: ['ses_real'], topicId: null, expectedRevision: 0 },
    }));
    assert.equal(crossed.status, 400, 'the canonical cwd proves the session belongs to the linked workspace');
    assert.equal(crossed.json.code, 'cross-workspace');
  });
});

test('update, delete and reorder refuse a missing or stale revision', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const created = await call(find(`${API}/topics/create`), fakeRequest({ body: { workspaceId: 'ws_a', name: 'A', expectedRevision: 0 } }));
    assert.equal(created.status, 200);
    const revision = created.json.result.revision;
    const topicId = created.json.result.result.topic.id;
    assert.equal(typeof revision, 'number');

    // The revision does not move on a refused write, so the same value is the "live" one
    // throughout this loop.
    const cases = [
      ['update', { workspaceId: 'ws_a', topicId, name: 'B' }],
      ['reorder', { workspaceId: 'ws_a', topicIds: ['tp_default', topicId] }],
      ['delete', { workspaceId: 'ws_a', topicId }],
    ];
    for (const [path, body] of cases) {
      const missing = await call(find(`${API}/topics/${path}`), fakeRequest({ body }));
      assert.equal(missing.status, 400, `${path}: a write without a revision is refused`);
      assert.equal(missing.json.code, 'revision-required', path);
      const stale = await call(find(`${API}/topics/${path}`), fakeRequest({ body: { ...body, expectedRevision: revision - 1 } }));
      assert.equal(stale.status, 409, `${path}: a stale revision is refused`);
      assert.equal(stale.json.code, 'revision-conflict', path);
      assert.equal(stale.json.currentRevision, revision, `${path}: the live revision comes back`);
    }

    const applied = await call(find(`${API}/topics/update`), fakeRequest({ body: { workspaceId: 'ws_a', topicId, name: 'B', expectedRevision: revision } }));
    assert.equal(applied.status, 200, 'the live revision still writes');
  });
});

test('the state response does not hand out an absolute storage path', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const state = await call(find(`${API}/state`), fakeRequest({ method: 'GET' }));
    assert.equal(state.status, 200);
    assert.equal('storage' in state.json.result, false, 'the panel never reads it; a loopback reply should not leak the home layout');
  });
});

test('the delete routes do not hand out the absolute storage path', async () => {
  await withHome(async (home) => {
    const { find } = await boot({ home });
    const preview = await call(find(`${API}/delete/preview`), fakeRequest({ body: { sessionIds: ['ses_missing'] } }));
    assert.equal(preview.status, 200);
    assert.equal('home' in preview.json.result, false, 'the panel only reads items/summary; the home layout stays on the host');

    const executed = await call(find(`${API}/delete/execute`), fakeRequest({ body: { sessionIds: ['ses_missing'], confirm: true } }));
    assert.equal(executed.status, 200);
    assert.equal('home' in executed.json.result, false, 'and the execute reply carries the same shape');
  });
});

test('0.4 rejects foreign and unassigned topic writes without inferring ownership from directories', async () => {
  await withHome(async home => {
    const rows = [{ id: 'ws_a', defaultEnvironmentId: 'env_a', sessionIds: ['ses_a'] },
      { id: 'ws_b', defaultEnvironmentId: 'env_b', sessionIds: [] }];
    const { find } = await boot({ home, services: {
      workspaceRegistry: { environments: {}, list: () => rows },
    } });
    for (const path of ['/assign', '/topics/create']) {
      for (const [workspaceId, id] of [['ws_b', 'ses_a'], ['ws_a', 'ses_none'], ['ws_missing', 'ses_a']]) {
        const r = await call(find(API + path), fakeRequest({ body: { workspaceId, sessionIds: [id], name: 'Group', expectedRevision: 0 } }));
        assert.equal(r.status, 400);
        assert.equal(r.json.code, 'cross-workspace');
      }
    }
    const r = await call(find(API + '/topics/create'), fakeRequest({ body: { workspaceId: 'ws_a', sessionIds: ['ses_a'], name: 'Group', expectedRevision: 0 } }));
    assert.equal(r.status, 200);
    rows[0].sessionIds = [];
    const moved = await call(find(API + '/assign'), fakeRequest({ body: { workspaceId: 'ws_a', sessionIds: ['ses_a'], expectedRevision: 1 } }));
    assert.equal(moved.status, 400);
  });
});

test('0.4 does not scan persisted sessions or adopt an unassigned session by cwd', async () => {
  await withHome(async home => {
    let scanned = false;
    const { find } = await boot({ home, services: {
      workspaceRegistry: { environments: {}, list: () => [{ id: 'ws_a', defaultEnvironmentId: 'env_a', sessionIds: [] }], table: new Map() },
      sessionPersistence: { list: async () => { scanned = true; return []; } },
    } });
    const r = await call(find(API + '/sessions/adopt'), fakeRequest({ body: {} }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.result.adopted, []);
    assert.equal(scanned, false);
  });
});

test('0.4 deletion uses registry reservations, propagates cascades and never removes files after a host refusal', async () => {
  await withHome(async home => {
    const id = 'ses_reserved';
    const dir = join(home, 'sessions', '--project--', id);
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'session.v4.jsonl');
    await writeFile(file, JSON.stringify({ type: 'session', version: 4, id, cwd: '/project' }) + '\n');
    const old = new Date(Date.now() - 60000);
    await utimes(file, old, old);
    const calls = [];
    const registry = { environments: {}, async deleteSession(sid) {
      calls.push(sid);
      if (calls.length === 1) throw Object.assign(new Error('busy'), { code: 'reserved' });
      return [sid, 'child'];
    } };
    const { find } = await boot({ home, services: { workspaceRegistry: registry } });
    const execute = () => call(find(API + '/delete/execute'), fakeRequest({ body: { sessionIds: [id], confirm: true } }));
    const refused = await execute();
    assert.equal(refused.json.result.items[0].code, 'reserved');
    const success = await execute();
    assert.deepEqual(calls, [id, id]);
    assert.equal(success.json.result.summary.deleted, 1);
    assert.deepEqual(success.json.result.items[0].subagentsRemoved, ['child']);
    assert.ok((await import('node:fs')).existsSync(file), 'only the registry may touch the artifact');
  });
});

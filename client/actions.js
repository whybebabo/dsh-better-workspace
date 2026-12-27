/**
 * Thin, defensive wrapper over the host client services.
 *
 * Every command is feature-detected: a missing or renamed service in a future DSH build
 * surfaces as a toast in the panel instead of a crash in the shell. The covered region is
 * released by the store's own state (`enabled:false`, or `/state` missing/unreachable), not
 * by counting command failures.
 */
import { watchSessionForks } from './fork-hook.js';
import { t } from './i18n.js';

export function createHostActions(ctx) {
  // Only `slots` is a hard dependency; the rest are resolved lazily so a composition that
  // lacks one of them still boots (the panel then reports the missing command on use).
  const resolve = (name) => {
    try {
      return ctx.get?.(name) ?? null;
    } catch {
      return null;
    }
  };
  const cached = new Map();
  const service = (name) => {
    // Do not pin a miss: services can mount after the plugin's first render.
    if (!cached.has(name) || cached.get(name) == null) cached.set(name, resolve(name));
    return cached.get(name);
  };
  const uiWorkspace = () => service('uiWorkspace');
  const uiSession = () => service('uiSession');
  /**
   * The session-status table.
   *
   * DSH 0.2.3 turned the table into its own Client service, `uiSession.sessionStatus`, and Cordis
   * now refuses a nested read on the `uiSession` service without a matching `inject` entry
   * ("cannot get property \"uiSession.sessionStatus\" without inject"). `ctx.get(name)` reads the
   * service store without the inject requirement, so the dotted name is the way in. Older shells
   * (0.2.2 and before) had no such service — there the table was a plain member of `uiSession` —
   * so that read stays as a guarded fallback: reading it on 0.2.3+ throws, and a missing table
   * must only cost the status dots, never the whole panel.
   */
  const sessionStatus = () => {
    const table = service('uiSession:sessionStatus') ?? service('uiSession.sessionStatus');
    if (table) return table;
    try {
      return uiSession()?.sessionStatus ?? null;
    } catch {
      return null;
    }
  };
  const workspaces = () => service('workspaces');
  const sessions = () => service('sessions');
  const layout = () => service('layout');

  function call(target, name, ...args) {
    const method = target?.[name];
    if (typeof method !== 'function') {
      throw Object.assign(new Error(t('error.hostCommandMissing', { name })), { code: 'host-command-missing' });
    }
    return method.apply(target, args);
  }

  // Menus follow the host's access snapshot. A legacy host without this service
  // still checks the command itself, as does the native workspace editor.
  function canAccess(kind, id, action) {
    try {
      return service('remoteAccess')?.source?.(kind, id, action)?.getSnapshot?.() !== false;
    } catch {
      return true;
    }
  }

  return {
    get sessionStore() {
      return sessions()?.list ?? null;
    },
    /** Host-global running / pending-interaction / completion-unread facts, keyed by session id. */
    get sessionStatusStore() {
      return sessionStatus();
    },
    get workspaceStore() {
      return workspaces()?.list ?? null;
    },
    get environmentStore() {
      return workspaces()?.environments ?? null;
    },
    searchSessions(request, signal) {
      const target = sessions();
      return typeof target?.searchStream === 'function' ? target.searchStream(request, signal) : null;
    },
    openSession(sessionId) {
      call(uiWorkspace(), 'openSession', sessionId);
    },
    startSession(workspaceId) {
      if (workspaceId) return call(uiWorkspace(), 'startSession', workspaceId);
      return call(uiWorkspace(), 'startSession');
    },
    archiveSession(sessionId, options) {
      return call(uiWorkspace(), 'archiveSession', sessionId, options ?? {});
    },
    unarchiveSession(sessionId) {
      return call(uiWorkspace(), 'unarchiveSession', sessionId);
    },
    pinSession(sessionId) {
      return call(uiWorkspace(), 'pinSession', sessionId);
    },
    unpinSession(sessionId) {
      return call(uiWorkspace(), 'unpinSession', sessionId);
    },
    /**
     * Fork a session the way the stock sidebar action does.
     *
     * The host's own menu passes `allowMigration: false`: a cold session whose artifact still
     * needs migration is refused ("open it first") instead of being forked from a historical
     * log. Passing no options skipped that preflight. `onCreated` is left undefined; the panel
     * gets the child id from the returned promise and files it itself.
     */
    forkSession(sessionId) {
      return call(uiWorkspace(), 'forkSession', sessionId, undefined, { allowMigration: false });
    },
    /**
     * Observe the source/child pair of every fork, including the ones this panel did not start.
     *
     * DSH 0.2.1-rc.3 stopped recording a fork's source on the child (`parentSession` /
     * `parentSessionId` are gone), so the session list alone can no longer say which group a
     * fork belongs to. `sessions.fork` is the funnel every surface uses — the stock shortcut,
     * the chat view's branch command, this panel's row menu — and it hands back the child id.
     *
     * Returns an unsubscribe, or null when the host exposes no fork command (an older or
     * differently-composed build keeps the lineage-based fallback).
     */
    watchForks(listener) {
      return watchSessionForks(sessions(), listener);
    },
    /**
     * Whether the current peer may run `action` on a session (the stock fork item hides itself
     * when `session/fork` is denied). The answer is a `HostObservable<boolean>`; a host that does
     * not expose `remoteAccess` (or a local owner without a snapshot) is treated as allowed, so
     * the menu never disappears because a service is missing.
     */
    canAccessSession(sessionId, action) {
      return canAccess('session', sessionId, action);
    },
    canEditWorkspace(workspaceId) {
      return canAccess('workspace', workspaceId, 'workspace/rename');
    },
    get hasWorkspaceEditor() {
      return typeof uiWorkspace()?.editProject === 'function';
    },
    editWorkspace(workspaceId) {
      return call(uiWorkspace(), 'editProject', workspaceId);
    },
    /**
     * Rename a session the way the host's own rename dialog does.
     *
     * `UiWorkspace` has no `renameSession` in 0.2.1: the host dialog closes over
     * `sessions.using(id, { source: 'workspaceOperation' }, ref => ref.binding.session.rename(title))`
     * and checks `result.ok` (`ui-workspace/src/client/index.ts`). Requiring the missing method
     * made every save fail with "this host build cannot rename sessions". The `uiWorkspace`
     * branch stays first for a future host that adds it; the official service is the fallback.
     */
    async renameSession(sessionId, title) {
      const target = uiWorkspace();
      if (typeof target?.renameSession === 'function') return call(target, 'renameSession', sessionId, title);
      const service = sessions();
      if (typeof service?.using !== 'function') {
        throw Object.assign(new Error(t('host.renameUnsupported')), { code: 'host-command-missing' });
      }
      const result = await service.using(sessionId, { source: 'workspaceOperation' }, (reference) => {
        const rename = reference?.binding?.session?.rename;
        // A silently skipped optional call would report success while nothing was written.
        if (typeof rename !== 'function') {
          throw Object.assign(new Error(t('host.renameUnsupported')), { code: 'host-command-missing' });
        }
        return rename.call(reference.binding.session, title);
      });
      if (result && result.ok === false) {
        throw Object.assign(new Error(result.error?.message ?? t('host.renameUnsupported')), { code: 'host-rename-failed' });
      }
      return result;
    },
    /**
     * Fallback for adding a workspace when the host's own add control cannot be found.
     *
     * The panel normally delegates to that control, so the host runs whichever directory
     * interaction the deployment composed. This path only has the native face: Desktop's
     * window-owned bridge first (`__DSH_DIRECTORY_PICKER__.pick()`, an Electron sheet),
     * then the remote `pickDirectory` command. The latter is native-only — a browse
     * composition (tunnel, SSH, non-loopback bind) refuses it, which is why delegation is
     * the primary path.
     */
    async createWorkspace() {
      const bridge = globalThis.__DSH_DIRECTORY_PICKER__;
      const path = typeof bridge?.pick === 'function'
        ? await bridge.pick()
        : await call(uiWorkspace(), 'pickDirectory');
      if (!path) return null;
      await call(workspaces(), 'create', { path });
      return path;
    },
    renameWorkspace(workspaceId, title) {
      return call(workspaces(), 'rename', workspaceId, title);
    },
    deleteWorkspace(workspaceId) {
      return call(workspaces(), 'delete', workspaceId);
    },
    toggleSidebar() {
      const target = layout();
      if (typeof target?.toggleSidebar === 'function') return call(target, 'toggleSidebar');
      return undefined;
    },
    refreshSessions() {
      const target = sessions();
      if (typeof target?.refresh === 'function') return call(target, 'refresh');
      return undefined;
    },
  };
}

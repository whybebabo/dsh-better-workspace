# AGENTS.md

This file provides guidance to AI coding agents (Claude Code, DeepSeek Harness, etc.) when working with code in this repository.

## What this is

`@whybebabo/dsh-better-workspace` is a DeepSeek Harness (DSH) cordis plugin. It does **not** replace the host's sidebar: it mounts an overlay over the native "工作区" (workspace) region, marks the covered region `inert`, and re-renders the host's session list as per-workspace topic folders, with batch archive/move and permanent delete on top. If the region cannot be measured, the route is unreachable, the sidebar is collapsed, or `config.enabled` is false, the panel hides and the stock UI is released.

`README.md` (Chinese, authoritative) and `README.en.md` (translation) document the behavior in detail — routes, safety boundaries, known limits — and are kept in sync; update both when user-visible behavior changes.

The plugin has two halves, loaded separately:

- **Host half** (`lib/`, Node ESM, entry `lib/index.js`): owns the topic sidecar file, hosts the `/dsh-better-workspace/api` routes, adopts orphaned sessions, and performs permanent deletion.
- **Browser half** (`client/`, JS/JSX sources): esbuild-bundled by `client/build.mjs` into the committed artifact `lib/client.js`, which registers into the shell's `shell.overlay` slot.

## Commands

```bash
npm install
npm run build      # esbuild client/ -> lib/client.js (also runs as pretest)
npm run check      # imports the real lib/*.js graph + validates bundle registration id
npm test           # node --test on test/*.test.mjs (runs build via pretest)
```

Single test file / single test:

```bash
node --test test/model.test.mjs
node --test --test-name-pattern="selectable ids" test/model.test.mjs
```

`npm test` needs the bundle fresh because `test/panel.test.mjs` exercises the built `lib/client.js`, not the sources; run `npm run build` first if invoking `node --test` directly. `prepublishOnly` = `build && check && test`.

## Architecture

### Host side (`lib/`)

- `index.js` — plugin entry (`apply`/default export, plugin name `dsh-better-workspace`). Defines all API routes and publishes them on **two carriers**: `webServer` (browser profile) and `connection.fetch` (portless Desktop shell). Raw web requests are loopback+same-origin+`application/json` guarded; the Desktop carrier is pre-authenticated and marked `__trustedCarrier`. Since DSH 0.2.3 the host authorizes every named web route first (default `required`, satisfied by the shell's own session cookie), so the plugin guard is the second layer rather than the only one.
- `store.js` — `topics.v1.json` sidecar store under `<DSH_HOME>/dsh-better-workspace/`: atomic write (tmp → fsync → rename), `.bak` rotation, cross-process PID-token lock, corruption fallback, read-only mode for a newer-version document, revision-checked writes. All topic/assignment mutations go through this module.
- `delete.js` + `session-files.js` — permanent deletion. On DSH 0.4 the host owns it (`workspaceRegistry.deleteSession`: stop the set, reserve each write lock, remove the stored history and registry references); the plugin still releases a session that is live in this process first, because the host's `workspace/session-stop` pass has no listener that disposes the Web session controller's Agent and its JSONL writer — detach the session store entry (`session/disposed` → writer close) and retry, and report a `writer-held` item when another DSH process owns the lock. Only the legacy fallback touches session artifacts on disk, and its rules are deliberately conservative: validate id, verify the on-disk header `id`, realpath/lstat every path under `<DSH_HOME>/sessions`, refuse symlinks, refuse sessions still being written (mtime-based because DSH leases are not lock files), cancel running agents and wait, rename into trash **outside** the sessions root, re-read the header, then remove. Hidden children — subagents, and native side threads (`origin: 'side'`) since 0.2.3 — cascade with their conversation. Preview runs before execute; partial failures never roll back successes.
- `adopt.js` — repairs sessions whose `cwd` matches a workspace but which the host never accounted for, using the official `workspace.attachSession`. Best-effort and idempotent.
- `emojis.js` — static glyph list served from its own cacheable `/emojis` route.

Every client write route requires `expectedRevision` (missing → 400, stale → 409 with `currentRevision`); successful writes return a `snapshot` the client applies directly. `/delete/*` and `/sessions/adopt` are imperative and skip revision checks. Writes that change nothing do not bump the revision.

### Browser side (`client/`)

- `index.jsx` — boot: injects the bundle into `shell.overlay`, tags its `<style>` with the package name, watches host language, **only declares `inject: ['slots']`**; everything else is resolved lazily via `ctx.get()`. Since 0.2.3 the renderer wraps each contribution in `[data-slot-item]` (`display: contents`) between the slot outlet and the component, so `.dts-overlay` is no longer a direct child of `[data-shell-overlay]` — positioning is unaffected because neither wrapper creates a box.
- `overlay.jsx` (largest file) — orchestrator: geometry, mirrored store, session/workspace snapshots, menus, dialogs, batch mode, drag handling, fork watching, composer chip.
- `store.js` — panel state: host document + local-only prefs persisted in `localStorage["dsh-better-workspace:prefs:v1"]` (filters, collapse sets, search, reveal state, manual workspace/session order, selection mode excluded from persistence). Handles 409 reload, timeouts, retries.
- `model.js` — pure tree derivation (`buildTree`, `buildWorkspaceList`, `selectableIds`, `locateSessionPlan`, `promoteSessionOrder`, `orderByManual`, …). No React; unit-tested directly. `REVEAL_LIMIT` / `SEARCH_RESULT_LIMIT` live here because selection must equal what is rendered. `isSideThread` / `sideThreadOwner` live here too: the single definition of "a side conversation" (a hidden child with `origin: 'side'` on 0.2.3+, or a `subagent` child with the shared `Side: ` title prefix borrowed from dsh-better-sidebar / dsh-sidechain) and the rule that a fork of a thread is placed by the conversation that owns it. `isHiddenChild` is the one predicate for "the host hides this from the list" (subagent or side).
- `actions.js` — feature-detected wrapper around host commands (`uiWorkspace`, `uiSession`, `workspaces`, `sessions`, …); missing services become toasts, and host-side calls are the only way to mutate host state. Dotted names are services too: `uiSession.sessionStatus` became its own service in 0.2.3 and must be resolved by that name (`ctx.get`), never as a member of `uiSession`.
- `api.js` — transport; picks the carrier by `dsh-app:` protocol, adds per-request timeouts, maps store error codes to i18n keys.
- `geometry.js` — locates the native region structurally (`[role="tree"]` → column → region), never by hashed CSS-module class; computes the cover rect (its right edge reaches the sidebar scroll viewport because the native list's scrollbar sits outside the region box), releases/inerts the region, exposes the scroll viewport for the wheel chain, and reports when the panel must hide.
- `scroll-chain.js` — joins the panel and the sidebar viewport into one wheel chain (the shell's own hand-off only reaches its hidden native section scroller) and mirrors the shell's pointer-away scrollbar rule onto the panel's bar. A step the surface under the pointer can take stays native; only boundary steps are written.
- `dnd.js` — drag context + allow/deny verdicts (DataTransfer payloads are unreadable during `dragover`); reorder vs. filing payloads.
- `batch.js`, `delete-results.js`, `schedule.js`, `fork-hook.js`, `composer.js`, `open-in-app.js`, `i18n.js`, `time.js`, `motion.js`, `row-motion.js`, `marquee.js`, `keyboard.js`, `shortcut-hints.js` — focused modules; components in `topic-tree.jsx`, `header.jsx`, `session-row.jsx`, `widgets.jsx`, `dialogs.jsx`, `results.jsx`, `batch-bar.jsx`, `overlay.jsx`; styles in `styles.css`.
- i18n lives in-panel (zh default, en fallback) and follows the host locale; zh/en key symmetry is test-enforced.

### Ordering model

Two separate stores: topic order is persisted in the sidecar (cross-window), while workspace order and manual session order are local prefs (`workspaceOrder`, `sessionOrder`). Manual order only permutes the named ids; unlisted sessions keep host order. `promoteSessionOrder` floats a session when its `updatedAt` advances, which also covers the host reusing a `blank` New Session once its first message is sent.

## Critical invariants

- **`lib/client.js` is generated — never edit it.** Change `client/`, then `npm run build`.
- **Registration id is the package name** (`@whybebabo/dsh-better-workspace`), *not* the short row id `dsh-better-workspace` in `cordis.patch.yml`. `build.mjs` reads it from `package.json`; registering the short id makes the loader fail with "loaded without registering" and breaks the whole Web boot. `test/client-registration.test.mjs` and `scripts/check.mjs` guard this. The short row id also names the sidecar directory and must stay unchanged.
- **Cordis service access:** only `slots` is declared in `inject`. Any other `ctx.<service>` read throws (`cannot get property ... without inject`), so resolve services through `ctx.get(name)`.
- `lib/client.js` must stay a single CommonJS factory wrapped in `window.__ModuleLoader__.load({ id, factory })`; React and `@deepseek-ai/*` host modules stay external (the host's single React instance is used, never a second copy — 19.3 since DSH 0.2.3).
- The client bundle and host entry are versioned together; the `/emojis` URL is versioned by the package version to bust a one-day cache.

## Testing conventions

`test/` uses `node:test` + `node:assert/strict`. Pure modules (`client/model.js`, `lib/store.js`, `dnd.js`, etc.) are imported directly; `test/panel.test.mjs` loads the **built bundle** into jsdom with faked layout and `fetch`, which is why the build must precede it.

Security-sensitive changes are expected to be validated by **mutation testing**: revert the implementation and the corresponding test must go red. A new test that still passes with the implementation removed is not a valid guard. When re-running such checks, verify the anchor actually matched, the mutated source still builds, and the target test actually ran and failed — otherwise the check is invalid, not green.

## Packaging

Published files are whitelisted in `package.json` (`lib`, `cordis.patch.yml`, READMEs, LICENSE, notices) — `client/` sources and `docs/` do not ship, which is why the README preview image resolves via a jsDelivr absolute URL. `cordis.patch.yml` inserts the plugin row into a profile; `config.enabled` is the kill switch and `config.enableDelete: false` disables the delete routes and toolbar button. Installing from source uses `link:` so the host always reads the current `lib/`; installing from npm needs a rebuild + republish.

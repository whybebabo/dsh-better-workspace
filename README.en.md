> [!IMPORTANT]
> **The npm account recovery appeal is pending, so new versions cannot be published to npm yet.** Download the [`.tgz` package](https://github.com/whybebabo/dsh-better-workspace/releases/download/v0.2.10/whybebabo-dsh-better-workspace-0.2.10.tgz) from [GitHub Release v0.2.10](https://github.com/whybebabo/dsh-better-workspace/releases/tag/v0.2.10).

English | [简体中文](./README.md)

# dsh-better-workspace

`dsh-better-workspace` is a **topic groups** plugin for the DeepSeek Harness sidebar. It layers over the native Workspace area instead of replacing the official list: sessions stay owned by the host, and the plugin only re-organizes how that area is displayed, adding the bulk actions and safe deletion the host does not ship.

With it, sessions scattered across workspaces can be filed the way you actually think about them:

- **Topic groups** — one tree per workspace, with emoji-marked "group" folders holding sessions, plus a system default group and an Archived bucket;
- **Edit workspace** opens the native DSH dialog to rename a workspace, manage multiple folders and set the main folder.
- **Session search** matches titles, content, workspace folders and groups. Filter by workspace, group or archive status.
- **Bulk actions** — archive / unarchive / move to group / permanent delete, carried by a single row of native icon buttons in the header while selection mode is on;
- **Safe deletion** — DSH has no host-side delete command, so the plugin implements one, and the rule is "refuse rather than risk it" (see [Deletion safety boundaries](#deletion-safety-boundaries));
- **Side conversations filed with their group** — with `dsh-better-sidebar` (or `dsh-sidechain`) installed, saving a side conversation as a main conversation files the new session into the same group as the conversation it came from (see [Side conversations](#side-conversations-with-dsh-better-sidebar--dsh-sidechain));
- **Native look** — status dots, pinning that actually floats rows up, hover cards, row hover actions, scheduled-task clock marks, icons and colors all follow the host's own implementation.

The plugin does not take over the rest of DSH: when the sidebar is collapsed to the rail, the viewport is narrow, or the host routes are unreachable, the panel **hides completely and hands the native UI back** (see [Fallback behavior](#fallback-behavior)).

## Preview

![dsh-better-workspace sidebar: workspace filter, emoji group tree, session status dots and row actions](https://cdn.jsdelivr.net/gh/whybebabo/dsh-better-workspace@main/docs/assets/preview.png)

## How it works

- **Overlay, not replacement** — the panel renders in `shell.overlay`, locates the native Workspace region through structural selectors, and covers its **visible seat**: the region box's top and left edges are intersected with its ancestors, its right edge reaches the sidebar scroll viewport so the native list's scrollbar (drawn outside the region box) is covered, and its bottom extends to the viewport and never past the footer, so the panel gets the same full height whether the native section is short or tall. The panel has exactly one scrollbar, and the wheel hands off between the panel and the sidebar viewport at their boundaries. The covered region gets `inert` + `aria-hidden`, released automatically while an official dialog is open.
- **Topic data lives on its own** — groups and assignments are stored in a single sidecar file, `<DSH_HOME>/dsh-better-workspace/topics.v1.json`, so you can back it up and upgrade the host independently. Data survives uninstalling the plugin.
- **Two kinds of ordering** — group order is written to the sidecar (shared across windows); workspace and session drag order lives in local `localStorage` preferences.
- **Official commands only** — opening sessions, archiving, pinning, forking and creating workspaces go through the host's `uiWorkspace` / `workspaces` services, and renaming a session goes through the host's own `sessions.using(...)` path (0.2.1's `UiWorkspace` has no `renameSession`; the stock rename dialog does the same). The plugin does not declare or borrow another package's slots. One host client method is *observed*: to learn which session a fork came from, the plugin wraps `fork` on the `sessions` service instance (arguments, return value and exceptions pass through untouched; it only adds one callback), because since DSH `0.2.1-rc.3` an ordinary fork no longer records its source.

## Installation

### Requirements

- DeepSeek Harness Web or Desktop. Tested on Web `0.4.0-rc.1`. Older hosts retain the legacy directory logic.
- Node.js `^24.22.3 || >=26.13.1` (the range DSH 0.2.3 itself declares; 0.2.2 and earlier still run on Node 22);
- [Git](https://git-scm.com/) on the machine when installing through `github:`.

Three host changes in 0.2.3 are already handled: the client runtime moved to React 19 (the plugin keeps borrowing the host's single React instance and never bundles a second copy); the session status table became its own service, `uiSession.sessionStatus` (read by name through `ctx.get`, because Cordis no longer allows reading it as a plain member of `uiSession`); and hidden children gained `origin: 'side'` for native side conversations (the panel and permanent delete both follow the host's hiding rule). 0.2.3 also put the host's own authorization fence in front of Web routes — a same-origin browser passes it automatically, the Desktop `connection.fetch` carrier is unaffected, and the plugin's loopback/same-origin check still runs inside its handlers as a second layer.
- Git available locally (for the `github:` install path).

### Install from GitHub Releases

Download [`whybebabo-dsh-better-workspace-0.2.10.tgz`](https://github.com/whybebabo/dsh-better-workspace/releases/download/v0.2.10/whybebabo-dsh-better-workspace-0.2.10.tgz) and run the following command from its directory. Leave the archive intact.

```sh
dsh plugin --profile web add ./whybebabo-dsh-better-workspace-0.2.10.tgz
```

### Older versions on npm

```bash
dsh plugin --profile web add @whybebabo/dsh-better-workspace
```

DSH installs the plugin into the Web profile and registers `@whybebabo/dsh-better-workspace` in `dsh.profile.bundles`. No cloning, no manual dependency install, no client build.

Without a global `dsh` command, use `npx`:

```bash
npx @deepseek-ai/dsh plugin --profile web add @whybebabo/dsh-better-workspace
```

The install command needs [Git](https://git-scm.com/) and pnpm on the machine; `npx` also needs Node.js.

Desktop modifies the `desktop` profile, so back up `cordis.patch.yml` / `package.json` / `pnpm-lock.yaml` first:

```bash
dsh plugin --profile desktop add @whybebabo/dsh-better-workspace
```

### From GitHub

Install a tagged release straight from the repository, without npm:

```bash
dsh plugin --profile web add github:whybebabo/dsh-better-workspace#v0.2.10
```

Replace `#v0.2.10` with the tag you want. This path also needs Git and pnpm, and still needs no clone.

### From source

For changing the code or tracking `main`:

```bash
git clone https://github.com/whybebabo/dsh-better-workspace.git
cd dsh-better-workspace
npm install && npm run build
```

Verify it in an isolated profile first, without touching your existing one:

```bash
dsh --profile topic-e2e --from-default-profile web --dump-config
dsh plugin --profile topic-e2e add "link:$(pwd)"
dsh --profile topic-e2e --no-open --port 8791      # prints a tokenized URL
```

Once that looks right, install into the profile you actually use:

```bash
dsh plugin --profile web add "link:$(pwd)"
```

With a `link:` install the host always reads the current directory's artifacts: after editing code, run `npm run build` and restart — no need to `add` again.

### Start or restart DSH

Close the old DSH Web process and start it again:

```bash
dsh web
```

Or via `npx`:

```bash
npx @deepseek-ai/dsh web
```

Open the sidebar and click the ▾ next to the Workspace heading, or hover "Workspaces" — if you see the workspace dropdown and the group tree, the plugin is loaded.

### Upgrading

To upgrade to v0.2.10, run the install command from the download directory.

```bash
dsh plugin --profile web add ./whybebabo-dsh-better-workspace-0.2.10.tgz
```

Then restart DSH. Source installs instead use:

```bash
git pull && npm install && npm run build
```

### Uninstalling

```bash
dsh plugin --profile web remove @whybebabo/dsh-better-workspace
```

Topic data stays in `<DSH_HOME>/dsh-better-workspace/`; delete that directory yourself if you want it gone.

### Verifying the install

The plugin registers a read-only `GET /state` route. Visit it in a browser (use your actual port):

```powershell
Invoke-WebRequest 'http://127.0.0.1:3080/dsh-better-workspace/api/state' | Select-Object StatusCode
```

Expect `200`, with `ok: true` and your group data under `result.workspaces`.

> The route only accepts loopback + same-origin requests. A `403` from another machine is the guard working, not a fault.

## Usage

### Edit a workspace and its folders

On DSH `0.4.0-rc.1`, choose **Edit workspace…** from the workspace row’s `⋯` menu. The plugin calls `uiWorkspace.editProject(workspaceId)` to open the native dialog. Rename the workspace, add or remove folders, or choose a different main folder. DSH handles the picker, permissions and saving. Older hosts without the editor keep the Rename command.

The workspace dropdown shows the main folder and a folder count for workspaces with multiple folders. Hover over the workspace name or the path in the dropdown to see all folders. New sessions start in the main folder, which is also where Show in folder opens. The host’s workspace membership determines which sessions appear in each workspace, even when folders overlap.

### Search session content

Click the magnifying glass in the header and enter a query. The panel matches titles, workspace names, all folder paths and group names locally while querying the DSH session index through `sessions.searchStream`. Content matches show a highlighted excerpt below the title. Click a result to open the session. Results keep their group and order, with one row per session.

Workspace and group filters also apply to content matches. To include archived sessions, turn on **Show archived** in the header’s `⋯` menu. If there are fewer than 100 results in scope and the host has another page, click **Search more sessions**. Results refresh automatically while indexing. Changing the query, closing search or collapsing the sidebar cancels the previous request.

The plugin saves the query in local preferences and keeps excerpts in memory only. If the host lacks the streaming API or an index, the panel shows the available search scope and retains local matches.

### Groups

- **Create** — from the workspace `⋯` menu, or the "new topic and put it in…" item in the header ＋ menu; you can also drag a session onto a group to file it. A new group takes the top slot in its workspace's group list, so you do not have to scroll to the bottom to find it. Creating from the workspace `⋯` menu also expands that workspace, scrolls the new row into view and highlights it briefly, so a previously collapsed workspace cannot hide what you just made. Creating from the group chip above the composer files the open session into the new group, and the chip names it right away.
- **New session** — the ＋ on a group row starts a session directly in that group (a workspace row's ＋ starts one in that workspace).
- **Rename** — double-click a group name to edit inline (duplicates and illegal characters are reported immediately, and the save is disabled).
- **Hover a group name** — shows the full name, so a label clipped with an ellipsis is still readable.
- **Reorder** — drag a group row; dropping on the upper or lower half of a target row decides the insert position. When a drag starts, every row at that level — the dragged one included — folds away in a wave that starts at the pointer (300 ms ease, 20 ms per row, up to four steps), so a long session list cannot cover the headers you are aiming at; on release they expand again and the rows glide to their new slots over 200 ms instead of snapping to a new order. Session drags behave the same way: the other groups of the workspace fold away while the source topic keeps its rows (that is the reorder area), so filing a session into a distant group only needs a drop on its header.
- **Adopt the native expansion on activation** — when the panel first appears or is re-enabled, it reads `aria-expanded` from the native workspace rows and copies the workspace / 未分组 expansion into its own tree. Collapsing everything in the stock list and then enabling the plugin therefore shows everything collapsed. This adoption runs once per activation; from then on the panel's own chevrons and `⋯` menu own the state. Topic-level expansion is plugin-only, because the stock list has no folders.
- **Only this group** — the filter in a group's `⋯` menu also locks to that group's workspace, so identically named groups never bleed across workspaces.
- **Show in folder** — the workspace `⋯` and group `⋯` menus open the workspace folder itself (not its parent) through the host's own `open-in-app` interface, the same launch path the stock menu uses. The row is disabled when the host catalog has no file manager, exactly like stock.
- **Delete** — clears assignments only; sessions return to the system default group. No sessions are deleted.

Every workspace has a system default group. It cannot be renamed or deleted, but it reorders like any other group.

### Sessions

- **Double-click** to rename (same as the desktop app);
- **Hover** for the native hover card: full title, relative time, idle/working/waiting status, and an archived marker when archived;
- **Hover over a clipped title** to scroll it smoothly at about 30 px/s. Text fades at both edges as it moves. At the end, the title **stays put** and the right fade clears to show the last character in full. Moving the pointer away resets the title immediately. Titles that overflow by 8 px or less stay still. With reduced motion enabled, longer titles jump straight to the end.
- **Row hover** reveals `⋯ / archive / pin`, with the inline timestamp yielding to them; once the `⋯` menu is open the row keeps that presented state (fill and action strip) until the menu closes — moving the pointer onto the menu no longer swaps the buttons back for the timestamp, so the record the menu acts on stays identifiable. The fill is the host's own `interactive-bg-hover` token, so a hovered row and the open session read as the same tint, exactly like the stock list;
- **Drag** — onto another workspace is refused (guard); onto another group files the session there. While dragging, the other groups of the workspace fold away (the source topic stays open for in-group reordering), so a distant group only needs its header as the target;
- **Pin** actually floats the row to the top of its group (host pin order, most recent first);
- **Open in app** — the session `⋯` menu launches an app in the session's working directory (`cwd`, falling back to its workspace path). The submenu reads the host's `open-in-app` catalog, so the list, its order and the real application icons are the stock ones (File Explorer, Git Bash, Windows Terminal, VS Code, … — whatever the host detected as installed), and the launch goes through the host's `open-in-app` route;
- **Locate the open session** — the first item of the header `⋯` menu scrolls the session you are reading on the right into view and highlights it briefly, so you no longer expand group after group to find where it landed. Whatever hides it is opened along the way (a folded workspace, a folded group, a bucket past the 60-row page); if a search, an "only this group" filter or the 已归档 switch is what hides it, that view choice is released too and the toast says so — those are switches you set, so they are never rewritten silently. Nothing is persisted when the row was already on screen.

### Side conversations (with dsh-better-sidebar / dsh-sidechain)

With [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)'s side chat (beta) or `dsh-sidechain` installed, **saving a side conversation as a main conversation** files it into its conversation's group:

- **Saving a thread files it with its conversation** — the sidebar's "save as a main conversation" makes the host fork that thread (`sessions.fork`). The panel observes the fork and writes the new session into **the group of the conversation that owns the thread**, instead of letting it drop into the default group. When that conversation sits in the default group nothing is written, since the new session already renders there. Workspace membership is the host's own doing: for a subagent source its fork resolves the nearest ancestor conversation's workspace and calls `attachSession`, so the panel only has to supply the layer the host does not have — the group;
- **No dependency on the other plugin's assembly** — recognition uses public conventions only: the thread is a hidden child session (a native side conversation records `origin: 'side'` from 0.2.3 on; older releases used `origin: 'subagent'` with the shared `Side: ` title prefix). The plugin does not require the other module, does not read its services, and does not need it installed; without it everything works as before;
- **Plain subagents are unaffected** — a Task subagent (whose title is its own) is never mistaken for a side conversation, and forking one keeps the previous behavior;
- **Renaming a thread stops the recognition (older convention only)** — on releases that recognize the `Side: ` prefix, renaming a thread by hand means the automatic filing no longer matches it. That is deliberate: without the prefix there is no way to tell a side conversation from an ordinary subagent. A 0.2.3 native side conversation is identified by `origin: 'side'`, so renaming does not affect it.

> Threads never get **their own row** here, and a conversation row carries no extra marker for them: the host hides them from the session list and so does this panel. To open a side conversation, use the side chat tab on the right.

### Where a new session lands

- A workspace row's ＋ and the rail's "new session" leave the session with **no group assignment written**, so it stays in the system default group and sorts first inside that bucket — the same placement the official list gives it;
- The header ＋ → "new session" picks a workspace and a group (the default group is in the list too), then creates the session and files it into that choice;
- A group row's ＋, or an explicitly chosen group in the ＋ flow: the session is created and then filed into that group;
- Creating one while "only this group" is active files it into that group, since it is the place you are looking at; the write happens only when the new blank really belongs to that workspace, so a blank started by another window in a different workspace is never re-filed;
- Forking: the child joins the group its source sits in — from the row menu, the stock fork shortcut, or the chat view's branch command. Since DSH `0.2.1-rc.3` an ordinary fork no longer records its source (no `parentSession` on the child header, no `parentSessionId` in the list summary), so the panel observes the host's `sessions.fork` instead: every successful fork hands back the source/child pair, and the child is written into its source's group (a single observation wrapper — arguments, return value and rejections pass through untouched). A source already in the default group writes nothing, and the child naturally stays there. A fork carrying the older host's lineage still renders directly under its source, with no default-group flash; on a current host the row may paint in the default group for the moment before the write is read back and then land in the source group. When the source is a **side conversation thread**, the group comes from the conversation that owns it (see [Side conversations](#side-conversations-with-dsh-better-sidebar--dsh-sidechain));
- Earlier versions filed implicit new sessions into the "most recently created group". Groups used to render oldest-first, so that group was usually the last one, which dropped the new row at the bottom of the workspace. That behavior is gone; a newly created group now leads the list instead.

> The default group itself is still draggable (like the native list: it cannot be renamed or deleted, but it can be reordered). Drag it to the bottom and ungrouped sessions sit down there with it — that is your own ordering, not the plugin pushing new sessions to the end again; drag it back up to restore the placement.

### Manual order vs. newer sessions

A drag's order applies only to the ids it names: those ids permute among the slots they already occupied, and any session missing from the saved order (for example one created after the last drag) keeps the position the host gave it instead of being demoted to the end. So "drag once, then create a session" no longer pushes the new session to the bottom.

On top of that the panel applies the native **activity promotion**: a session whose `updatedAt` moved forward (first turn started, replied to, written from another window, or a not-yet-attached newcomer showing up) is floated to the front of its workspace's order and written back into the saved order. The host does not re-attach a blank it already owns — it reuses it — so such a session was only leading while `blank` floated it and fell back to its old slot once the first message cleared that flag; the promotion is what keeps it on top. A page load never rewrites the whole list: the first snapshot only records the timestamps.

### Bulk actions

Click "select" in the header. Selection mode takes over the header: exit, selected count, archive/unarchive/move/permanent delete as one row of native icon buttons that does not wrap in a narrow sidebar.

- Mixing **archived** rows into the selection disables archive and move; mixing **unarchived** rows disables unarchive; mixing **ungrouped** sessions disables move;
- The toolbar states the reason below the row, and hovering shows the same;
- The provisional "new session" row never joins a selection;
- **"Select all" only spans the rows on screen**: the group checkbox, the topic ⋯ menu and the workspace ⋯ menu all consume one derivation (`selectableIds`), so a bucket past "show all 60" reports "selected N; M more are not shown yet" and asks you to expand it — it never quietly pulls rows that were never rendered into a batch permanent delete;
- A session removed by another window drops out of the batch targets instead of failing the whole batch with "no such session";
- Leaving selection mode clears the selection.

Everything except `/delete/*` runs item by item, reports per-item results, and can retry failures.

### Permanent deletion

**Deletion removes the session records on disk and cannot be undone** (workspace files themselves are untouched). The flow is: `/delete/preview` returns per-item verdicts → you confirm in a dialog → `/delete/execute` runs.

- A running session is stopped the official way (`agent.cancel({kind:'user'})`) and given up to 3 seconds to leave `running`; if it does not, nothing is deleted;
- Confirming **re-reads the preview**: a session that only started running after you confirmed makes the dialog list the current state again and asks for a second confirmation (running is a soft blocker — the host stops the session and then deletes it, so the earlier acknowledgement cannot be reused);
- A session with hidden children (subagents, or a 0.2.3 native side thread with `origin: 'side'`) is refused — delete the parent instead (children are cascaded and counted in the preview); an orphaned child whose parent is already gone is the exception and deletes on its own;
- A user fork (with `parentSession` but no `origin`) is a top-level session: it deletes on its own and is never treated as a subagent;
- Deleting the session you are viewing switches to a fresh blank session;
- Scheduled tasks are a separate host record: permanent deletion neither stops nor removes them (the host only stops them when a session is archived). The dialog names the sessions that have tasks before you confirm — stop them under Automations first if you need to.

### Collapsed rail

Once the sidebar is collapsed to the rail, the host's own "new session / add workspace / search" buttons still run the stock implementation, so the plugin intercepts them in the capture phase: new session expands the sidebar first, then calls exactly the same `uiWorkspace.startSession()` the expanded button calls; "add workspace" only expands the sidebar and does not swallow the event, so the host's directory picker continues normally; search expands the sidebar and opens the panel's own search field.

## Data and files

| Location | Purpose |
|---|---|
| `<DSH_HOME>/dsh-better-workspace/topics.v1.json` | Groups and assignments (one file, easy to back up) |
| `<DSH_HOME>/dsh-better-workspace/topics.v1.json.bak` | Copy of the last successful write |
| `<DSH_HOME>/dsh-better-workspace/topics.v1.json.corrupt-<ts>` | Damaged copy kept for manual salvage when the primary cannot be parsed |
| `<DSH_HOME>/dsh-better-workspace/topics.v1.lock` | Cross-process write lock (contents: `<pid>-<random>` token) |
| `localStorage["dsh-better-workspace:prefs:v1"]` | Workspace/group filters, collapse state, search, drag order |

Writes go temporary file → `fsync` → `rename`, keeping `.bak` from the previous write. If the primary is corrupt, the store falls back to the backup and **stays writable** (the banner at the top of the panel says why; the next successful write rebuilds the primary); that recovery write does not overwrite `.bak` with the broken file. If **neither** the primary nor the backup can be parsed, every write is refused rather than starting from an empty document, and read-only mode clears itself as soon as the file is repaired — no host restart needed. A primary written by a **newer** plugin (`version` is an integer greater than the supported one) makes the store read-only without touching any file: newer data is never downgraded, and updating the plugin restores writes. A missing, zero, string or otherwise malformed `version` is damage, not newer data: it falls back to `.bak` like any other parse failure.

The lock is released only by its owner: the lock file carries a token that is compared before unlinking. A lock is reclaimed when its `mtime` exceeds `staleLockMs` **and** one of these holds: the PID in its token is gone; the token is empty or not this plugin's `<pid>-<hex>` shape (a crash between `open` and the token write); or the token belongs to this process but no acquisition still holds it (a release that could not unlink). Reclaiming first hard-links the current lock into a private claim, then verifies that the claim's token and inode/dev still identify the same old lock before `unlink`ing the path; on filesystems without hard links it renames the lock aside, verifies the claim token, and removes that claim (a successor that appeared at the path is left untouched). Concurrent requests sharing one lock are told apart by the in-process token set, so a slow writer is never evicted mid-write, and the shorter default stale window (2 s) versus the wait deadline (6 s) keeps a crash-left lock from timing out every request just before it becomes reclaimable.

**Topic rules:** a session belongs to at most one group; groups are scoped per workspace; deleting a group only clears assignments; every workspace (including ones that have not been written to the sidecar yet) has a virtual system default group; archiving does not change assignment; deleting a session cleans up its assignment. The virtual "ungrouped" bucket only holds **unarchived** sessions with no workspace; archived sessions appear only in their workspace's Archived bucket.

### Workspace membership

DSH 0.4 allows workspaces to share directories and display names. The panel uses each workspace’s ID and its explicit `sessionIds` for the tree, composer, counts, and bulk selection. Unassigned sessions stay in Ungrouped, even when their working directory matches an existing workspace. Directory-based repair runs only on legacy hosts.

## Host routes

Prefix `/dsh-better-workspace/api`, registered on both `webServer` (browser) and `connection.fetch` (the Desktop portless carrier; the client uses `/api/...`). Loopback + same-origin only.

DSH 0.2.3 put its own authorization fence in front of these routes (default `required`; a same-origin browser request passes with the shell's session cookie). The Desktop `connection.fetch` carrier was already authenticated by the shell and is unaffected. The plugin's own "loopback + same origin + `application/json`" check still runs inside its handlers: it now covers whatever reaches the handler past the fence (a composition without an authentication provider, a caller forging a same-origin header), instead of being the only line.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/state` | Read the group document and read-only state |
| `GET` | `/emojis` | The group marker glyphs (static, cacheable for a day; no longer re-sent with every `/state`) |
| `POST` | `/topics/create` | Create a group (optionally filing sessions into it) |
| `POST` | `/topics/update` | Rename / change icon |
| `POST` | `/topics/delete` | Delete a group (sessions return to the default group) |
| `POST` | `/topics/reorder` | Reorder groups |
| `POST` | `/assign` | File sessions into a group |
| `POST` | `/sessions/adopt` | No-op on 0.4. Reconcile missing directory matches on legacy hosts. |
| `POST` | `/delete/preview` | Per-item deletion verdicts |
| `POST` | `/delete/execute` | Perform the deletion |

Every write **must** carry `expectedRevision` (missing → `400 revision-required`); a mismatch returns `409` with `currentRevision`, after which the client reloads and retries. A write that turns out to change nothing (filing a session into the group it already sits in, renaming to the same name) is neither persisted nor given a new revision, so it cannot hand another window a phantom conflict. A successful write (including a no-op) carries a `snapshot` shaped like the `GET /state` result; the client applies it directly instead of issuing a second read. `409`, timeouts and storage failures still re-read, because the local revision is no longer trustworthy. `/delete/*` are imperative operations and `/sessions/adopt` is an idempotent repair of facts the host already owns, so neither participates in revision checks.

"Show in folder / Open in app" does not go through this plugin's own routes: it calls the host's `@deepseek-ai/dsh-host-open-in-app` surface — `GET /open-in-app/apps` (catalog), `GET /open-in-app/icon/<id>` (real app icons) and `POST /open-in-app/open` (launch) — so detection, order, icons and launch behavior all follow the host; the plugin only wires the two commands into its own menus.

On 0.4, `/assign` and `/topics/create` reject a missing workspace or nonmember session with `400 cross-workspace`. The legacy check compares directories.

## Fallback behavior

The panel renders in `shell.overlay`, locating the native Workspace region structurally (`[role="tree"]` up to its column, then the region element containing it; the `_regionArea` class suffix is only a hint), so it does **not** depend on CSS-module hashed class names. The cover's left and top edges come from intersecting the region box with its ancestors. Its right edge extends to the sidebar scroll viewport's right edge: the native browser outsets its list seat to the right by `calc(2px - inline padding)`, so the stock session list's scrollbar is drawn roughly 6px **outside** the region box — covering only the region leaves that stock bar visible next to the panel's own, which is where the "two scrollbars" came from. The column and overlay layer bound it. Its bottom extends to the sidebar's scroll viewport. The region box can overflow that viewport (the panel list and the workspace section share it, and a full-height browser pushes the box past it by roughly the navigation's height), while the panel is painted in `shell.overlay`, outside that scroller. Covering the raw box would paint over the footer's settings / account buttons and past the window edge; but capping the cover at the region box is wrong in the other direction, because the native workspace section is content-sized (`flex: none; max-height: 100cqh`) and is much shorter than the viewport when every group is collapsed — that arbitrary height then clipped the panel's own tree and left the rest of the sidebar blank. Once the host scroll viewport is known (`data-sidebar-scrollport`, with `overflow-y: auto|scroll` as the fallback for older builds), the cover extends down to its bottom and no farther than the clipping ancestors above it and the window edge. Without a scroll viewport the former intersection is the whole answer.

The panel has exactly **one** scrollbar, and both its position and its skin copy the stock list's seat: the host's global scrollbar skin (ui-theme's 5px rounded WebKit thumb) applies to the panel's scroll area directly (the panel no longer declares `scrollbar-width/color`, which made Chromium discard the host skin and fall back to the UA thin bar), `scrollbar-gutter: stable` reserves the gutter, and the right padding is `6px - scrollbar width`, so row content still ends on the sidebar's inline padding. `--dsh-scrollbar-thumb` uses the l2 pair, the sidebar's elevation. When the pointer leaves the sidebar the bar hides with the shell's 2-second linger (mirrored by `scroll-chain.js`, since the panel is a sibling of the sidebar column and does not receive its `.quietBars` rebind). The covered region gets `inert` + `aria-hidden` while the panel is visible, released while an official dialog appears there; the native list's own scrollbar is not drawn while that region is covered (`[data-dts-covered][inert] [data-sidebar-list-area]`).

Scroll chaining lives in `scroll-chain.js`. The shell hides its own viewport scrollbar and hands wheel input to the section scroller inside it (`scroll-handoff.ts`); the panel is painted outside that viewport, so it never receives that hand-off, and the shell's section scroller is the native list hidden behind the panel. The plugin therefore joins the two visible regions into one chain: a wheel over the panel scrolls the panel, and once it reaches its top the remainder goes to the sidebar viewport (bringing the navigation back); a wheel over the sidebar viewport scrolls the viewport, and once it reaches its end the remainder goes to the panel — the gesture never disappears into the native list behind the panel. A step the surface under the pointer can still scroll natively is left alone (momentum and smooth scrolling survive); only the boundary step is written by script. The header popovers (the ＋ menu, the workspace filter) are painted inside the panel but keep their own wheel input: their list scrolls natively, and at its end the step stops at the surface instead of moving the tree painted underneath — a layer the pointer cannot see must not follow along.

The client entry declares only `inject: ['slots']`: cordis throws on property access to an undeclared service (`cannot get property ... without inject`), which was the direct cause of an earlier `topic-e2e` profile boot failure (reading `ctx.shortcuts` threw, and the whole web boot reported "1 entry did not activate").

The panel **hides completely and hands the native UI back** whenever: the sidebar is collapsed to the rail, the viewport is narrower than 1024, the region is narrower than 180, region measurement fails, host routes are unreachable, or `config.enabled: false`.

## Deletion safety boundaries

On 0.4 the panel retains its preview and checks, then asks `workspaceRegistry.deleteSession` to stop writers, reserve logs and delete the session tree. A host refusal ends the operation. When the refusal is a held write handle, the plugin first releases the **in-process** live session (detaches it from the host session store, whose `session/disposed` listener closes the JSONL writer and drops the kernel write lock) and retries the host deletion once — so a session the user opened, even the one on screen, no longer fails spuriously. A lock held by **another DSH process** cannot be released here; that item returns `writer-held`, keeps its data, and asks the user to close the other window. Direct artifact removal below applies only to legacy hosts.


Legacy hosts have no host-side command to delete a session, so the plugin implements one with a "refuse rather than risk it" rule. After removing the log it clears the host's in-memory session, workspace accounting, archive/pin records and projection cache through the `sessions` / `workspaceRegistry` / `storageDomain` services, so a deleted session does not linger in the sidebar or search. The boundaries:

1. The session id must be a single safe path segment (no `/`, `\`, `..`);
2. The directory must live under `<DSH_HOME>/sessions`, with every path level checked via `lstat` + `realpath`, rejecting symlinks/junctions; a sessions root that is itself a link is refused outright;
3. The first line (header) of `session.jsonl` or `session.vN.jsonl[.zstd]` must be read and confirm `header.id === sessionId` — a directory-name match alone never deletes;
4. A session whose artifact was **appended to recently** is blocked (hidden children — subagents and 0.2.3 native side threads with `origin: 'side'` — are blocked too, and are cascaded by their parent with a count in the preview; **an orphaned hidden child whose parent artifact is gone is the exception** — the cascade entry point no longer exists, so it may be deleted on its own, otherwise the file would stay on disk forever); a user fork carrying only `parentSession` is not a subagent. Note that DSH's write lease is *not* "a lock file exists": Windows uses a named kernel semaphore, and on POSIX `session.lock` is never removed once created — so this checks the artifact's recent modification time (a 3-second quiet window when the host has positively confirmed the session is idle, a conservative 15 seconds when the running state cannot be probed) rather than `*.lock` filenames;
5. A running session is stopped the official way (`agent.cancel({kind:'user'})`) and given up to 3 seconds to leave `running`; if it does not, nothing is deleted. Between analysis and the actual removal the running state and write lease are **re-probed** (the lease is checked before detaching, because a flush itself refreshes the mtime), and either hit skips the item with its data intact;
6. Removal first `rename`s the target into a `<DSH_HOME>/dsh-better-workspace/trash/.trash-<pid>-<rand>` quarantine **outside** the sessions root, then deletes the quarantine — it must never live under `sessions`, because DSH enumerates every directory there; `rename` shrinks the check-then-delete window to one path resolution (it is not a proof against a parent swapped in the last instant); the header is then re-read **from the quarantined object** and its `id` compared; a mismatch restores it and aborts (the subagent cascade runs the same check), and afterwards `lstat` proves the directory is really gone;
7. Batches preflight as a whole, then execute item by item without rolling back successes, returning `deleted/skipped/partial/failed` per item; `partial` means the parent was deleted but some children were not (`subagentsFailed` lists them).

## Switching off and rollback

- **Temporarily disable** — set the plugin's `config.enabled` to `false` in the profile's `cordis.patch.yml`; after a restart the official UI is fully restored;
- **Disable deletion only** — `config.enableDelete: false` (routes return 403, and the batch toolbar hides the delete button);
- **Uninstall** — see Uninstalling above; topic data stays in `<DSH_HOME>/dsh-better-workspace/`.

Both switches are configuration only and need no rebuild. Deleting the sidecar directory returns the plugin to a clean state (you lose groups, but sessions themselves are untouched).

## Development

```bash
npm install
npm run build     # esbuild -> lib/client.js (window.__ModuleLoader__.load shell; externalizes react/react-dom/host primitives)
npm run check     # loads lib/*.js as a real module graph and checks the bundle's registration id (not node --check)
npm test          # 446 tests (1 skipped when the host lacks a capability)
```

`client/` is the source; `lib/client.js` is the artifact (shipped in the package, do not edit by hand). `react`/`react-dom`/`jsdom` in the test setup are **dev dependencies only**: at runtime `require('react')` resolves to the instance the host already loaded (React 18.3.1, same as DSH 0.2.1), so a second React is never bundled.

`test/` covers: sidecar locking/atomic writes/revisions/corruption recovery (including a lock changing hands, reclaiming a dead process's lock, a newer version staying read-only instead of being downgraded, and a recovered backup staying writable), **cross-process** concurrent writes (two forked node processes), the selection scope (`selectableIds`, shared by all three "select all" entry points), tree derivation and status aggregation, batch archive classification, deletion safety boundaries (including a deterministic directory swap between preview and execute, identity re-checking after quarantine, a swapped subagent directory, a failed quarantine, a session that starts running or writing after analysis, a compressed header larger than the old window, and an orphaned subagent removable on its own), drag and rename (the baseline of a second drag, ordering inside Ungrouped, which level a landing glide runs at and that a workspace drop animates the whole group rather than its header (with stubbed layout and `animate`), and the rename going through the host's `sessions.using`), session ordering (activity promotion after a reused blank starts its first turn, a not-yet-attached newcomer, promotion coexisting with a dragged order, coalescing a burst of parallel messages into a few commits, and idle workspaces staying untouched), membership repair (refusing to guess without the raw table), the panel's jsdom integration (loading the **built artifact**, with fabricated layout and `fetch`, including handing the region back for native dialogs, a trigger click closing its own menu, `enabled:false` answering only `/state`, and a bounded retry after a `/state` 404), scheduled-task frequency and the hover block, missing-primary/future-backup/per-field recovery semantics, the client store's dispose/timeout paths, the path-index regression, the 200-attachment cap, the move-dialog single write, the blocked-delete recheck, the 64 KiB body cap boundary on both carriers, IME composition, the archived Ungrouped bucket and reveal-collapse selection pruning, row-cache eviction, delete-retry merging, timeout revision re-reads, the quarantine staying outside the sessions root, a failed primary leaving its children alone, and zh/en key-set symmetry — plus the locate command's six paths (folded group / paged bucket / query / filter / archived / search cap) with its announcement, the emoji picker's single tab stop, focus returning to the row after a menu-opened dialog, the scheduled-task warning in the delete dialog, adopt's host-service failures, `400`/`409` on the write routes, refusing a relative `storageHome`, collecting crashed staging files and quarantine leftovers, removing duplicate copies of one session, the wheel hand-off between the sidebar viewport and the panel (panel top → viewport, viewport end → panel, the hidden native list never swallowing a gesture, native dialogs excluded), and the pointer-away scrollbar rule.

Safety-related changes are **mutation-checked**: revert the implementation to the old behaviour and the corresponding test must go red. Happy-path cases alone easily yield tests that look like they guard but stay green when the code is deleted. Per-round notes live under `review/`.

Every fix ships with a regression test and was mutation-checked before finishing: revert the implementation, the test goes red, and the mutated source still builds. A new test that passes with the implementation deleted guards nothing.

> The mutation script needs verifying too: its first version reported two **false greens**, because the working tree is CRLF (a `\n}\n` anchor silently missed) and one injection landed after a `continue` (dead code). It now requires the anchor to hit, the mutated source to still build, and the target test to have actually run and failed — otherwise it reports "the check was vacuous" instead of `ok`. Check those three things yourself rather than trusting a printed `ok`.

### Layout

```
lib/              Node side: entry, sidecar store, deletion, session file parsing, emoji table
client/           Browser source (.js logic + .jsx components + styles.css)
lib/client.js     Built artifact, generated by client/build.mjs
test/             node --test suites
docs/assets/      README screenshots (not shipped in the npm package; the README links the jsDelivr URL)
cordis.patch.yml  Profile patch (the enabled / enableDelete switches)
```

### Publishing

The package is `@whybebabo/dsh-better-workspace` with `publishConfig.access: public`; the `files` allowlist ships only `lib`, `cordis.patch.yml`, `README.md`, `README.en.md`, `LICENSE` and `THIRD_PARTY_NOTICES.md` (no source; `docs/` is excluded too, so the preview uses the absolute jsDelivr address for the file in the GitHub repo — a relative path would 404 on the npmjs page).

The shipped `lib/client.js` must register with `__ModuleLoader__` under the **package name**, not the short `id` in `cordis.patch.yml`: the host builds the plugin graph from the package name, and a mismatched id makes it report `loaded without registering` and fail the whole Web boot. `client/build.mjs` reads that id from `package.json`, and `test/client-registration.test.mjs` pins the contract.

```bash
npm run build          # build first: lib/client.js in the package is an artifact
npm pack --dry-run     # inspect the file list
npm publish            # publish to npm
git tag v0.2.4 && git push --tags
```

The `github:...#v0.2.4` install path only works once a tag exists; the two are independent, but publish them with the same version.

## Known limits

- The **workspace** order is stored in local preferences only, so it is not shared across windows (group order is);
- Search shows up to 100 sessions within the active filters. Content coverage depends on the host index and your access permissions. A result opens the session without jumping to an individual message.
- The session row menu is drawn by the plugin (it cannot borrow the official entry, see above), but order, wording, icons and shortcut hints match the original item by item; hints come from the host's current default bindings, so rebinding them in settings leaves the hint text stale (the action itself still goes through official commands);
- The group row's ＋ "new session" relies on the host marking new sessions as `blank`; if a future version stops doing that it degrades to "not auto-filed" (still movable), never to modifying existing sessions;
- Permanent deletion depends on host-internal service names (`sessions`/`agents`/`workspaceRegistry`/`storageDomain` with `session_projcache` and `workspace`), which need re-checking on every DSH major version; if a cleanup service is missing the log is still deleted and failures are recorded in the result;
- The cross-process "being written" check is a **conservative approximation** on legacy hosts: the plugin cannot query the kernel lease, so it uses the artifact's recent modification time (3 seconds when the session is known idle, 15 seconds when that cannot be probed). A session that just finished writing may be refused for that window (the preview reports `locked`; retry shortly), and conversely a quiet but still-running session may be missed — this boundary prefers to let something through rather than delete the wrong thing. On 0.4 the host's kernel write lock is authoritative: a live session in this process is released and retried, and a lock held by another DSH process returns `writer-held`;
- Inline rename and drag ordering depend on native DOM/junction behaviour; jsdom covers structure but not visuals ("status yields to the caret" is pure CSS, so deleting those rules leaves tests green and needs eyeballing);
- Side-conversation filing depends on the hidden-child identity the host exposes: from 0.2.3 on, a native side conversation records `origin: 'side'` (renaming it does not matter), while older releases rely on the shared `Side: ` title prefix plus the `parentId` the host list carries (a renamed thread, or a plugin that names its threads differently, no longer matches and is treated like an ordinary fork). It also needs the panel to observe `sessions.fork` (so only after the panel mounts); without that command it falls back to the lineage an older host recorded, and with neither the new session stays in the default group and can be moved by hand;
- Permanent deletion and workspace-membership repair read the JSONL artifacts under `<DSH_HOME>/sessions` directly. If the host is switched to the optional SQLite session store there is no per-session directory artifact, so these degrade to "session file not found" and a silent skip respectively; the default JSONL backend is unaffected;
- The scheduled-task clock and hover block are drawn from `remote.schedule.catalog()`: the host's `sidebar.session.row.leading` / `.hover` slots can only be rendered by the declaring entry, so an overlay cannot borrow them; `cron` rules keep the host's raw `Cron {expression}（zone）` form without a human-readable preview. Note the namespace is an **independent cordis service** (`ctx.get('remote.schedule')`), not a property of `remote` — reading it as a property throws `cannot get property "remote.schedule" without inject`, which turns "service exists" into "service missing"; a resolution failure warns once via `console.warn`. If catalog fields are renamed in a later version these two surfaces stay blank, without affecting the rest of the panel;
- "Show in folder / Open in app" reuses the host's `open-in-app` routes and is executed by the **host process**: in the Web build that is the machine running the server, so over a tunnel or SSH it opens the app on the remote machine. The host probes its app catalog once per host life — install an app and restart the host to see it; when the package/routes are missing, reveal is disabled and the submenu does not appear;
- The npm package ships the built artifact; to track `main` or change the code, use the source install and `npm run build`;
- The membership repair goes through the host's `workspace.attachSession`, which validates `cwd` by `realpath`: if the session's directory is gone or moved the attach is refused (the panel never forces it), and that session stays in Ungrouped — it can still be filed into a group, but its workspace membership cannot be restored. When `workspaceRegistry` / `sessionPersistence` are missing the route answers `available: false` and the panel silently skips;
- "A new session stays in the default group" relies on the host marking it `blank` and putting it in `workspace.sessionIds`; without that it is still shown, just without a guaranteed first-bucket position;
- The sidebar viewport and the panel are chained for the **wheel only**: the panel's seat is still a native scroll container, so touch dragging and keyboard PageUp/PageDown scroll it natively and do not hand the remainder back to the sidebar viewport at a boundary. If the host changes its scrollbar width/skin the panel follows `--dsh-scrollbar-width`; when that variable is absent the right padding falls back to 1px;
- The panel's scroll position is not written back to the native list: when the panel yields (a native dialog, an unreachable route) the native list stays at its own position. This follows from the overlay-not-replacement design; the panel starts from its own seat when it reappears;

## License

MIT. Third-party acknowledgements: [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

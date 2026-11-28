/**
 * Topic sidecar store.
 *
 * Owns `<DSH_HOME>/dsh-better-workspace/topics.v1.json`: a cross-process safe,
 * revision-checked JSON document holding per-workspace topic folders and the
 * session -> topic assignments. Deliberately kept off the official storage
 * domain so the data is a single, backup-able file that survives plugin removal.
 */
import { open, rename, copyFile, mkdir, rm, stat, lstat, link, readFile, readdir, writeFile } from 'node:fs/promises';
import { openSync, writeSync, closeSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { ZEN_EMOJIS } from './emojis.js';

export const STORE_VERSION = 1;
export const STORE_DIR = 'dsh-better-workspace';
/** Reserved per-workspace group the host creates automatically; it cannot be renamed or deleted. */
export const DEFAULT_TOPIC_ID = 'tp_default';
export const DEFAULT_TOPIC_NAME = '默认分组';
/** Picker glyphs mirror Zen Browser's emoji picker; a topic may still carry any other glyph. */
export const TOPIC_EMOJIS = ZEN_EMOJIS;

const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOPIC_NAME_MAX = 40;
const BATCH_MAX = 200;

/**
 * A document written by a newer plugin version.
 *
 * Its shape parses (the version field is the only thing we can check), so it is *not* damage:
 * falling back to `.bak` and writing that back would silently downgrade data the newer plugin
 * owns. The store therefore refuses writes instead of "recovering".
 */
class UnsupportedVersionError extends Error {
  constructor(version) {
    super(`主题存储由更新版本的插件写入(版本 ${String(version)}),当前插件只读,请升级插件`);
    this.name = 'UnsupportedVersionError';
    this.version = version;
  }
}

export class StoreError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Staging files older than this are crash leftovers; a live writer's file is seconds old. */
const STALE_TMP_MS = 60 * 60 * 1000;

/** `open(lockFile, 'wx')` failures that mean "another writer is mid-flight", not "store broken". */
const RETRYABLE_LOCK_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** `link(2)` failures that mean the filesystem cannot publish a complete lock this way. */
const LINK_UNSUPPORTED_ERRORS = new Set(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK']);

/**
 * Tokens a live acquisition in this process currently holds.
 *
 * `process.kill(pid, 0)` cannot distinguish a live holder from a lock this same process left
 * behind when its release could not unlink the file: both carry `process.pid`. Sharing the
 * set across store instances (a reload or a test can create more than one) keeps a genuinely
 * live sibling protected, while a same-PID token nobody holds is a leak the stale branch may
 * reclaim. Only tokens this module wrote match the format; anything else has no provable owner.
 */
const liveLockTokens = new Set();
const LOCK_TOKEN_RE = /^(\d+)-[0-9a-f]+$/i;

function lockTokenPid(token) {
  if (typeof token !== 'string') return null;
  const match = LOCK_TOKEN_RE.exec(token.trim());
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function resolveDshHome(configured) {
  const fromConfig = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : '';
  const fromEnv = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME.trim() : '';
  // A relative value would be resolved against the process's own working directory, which differs
  // between launches — the topics then look deleted. Only an absolute path is honored; anything
  // else falls through to the environment/default.
  const chosen = fromConfig || fromEnv;
  if (chosen !== '' && isAbsolute(chosen)) return chosen;
  return join(homedir(), '.dsh');
}

export function normalizeTopicName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  if (name.length === 0) throw new StoreError('主题名称不能为空', 'topic-name-empty');
  if (name.length > TOPIC_NAME_MAX) throw new StoreError(`主题名称最多 ${TOPIC_NAME_MAX} 个字符`, 'topic-name-too-long');
  return name;
}

/**
 * Topic markers are emoji. The check is a length/shape guard, not a whitelist: users should
 * be able to pick any glyph, including ones outside our picker. ZWJ and tag sequences such as
 * 👩‍❤️‍💋‍👨 or 🏴󠁧󠁢󠁥󠁮󠁧󠁿 span up to 8 code points, so the cap allows 16. `null` means "not
 * supplied", `''` means "deliberately no marker" (the row then shows a plain dash).
 */
export function normalizeTopicEmoji(raw) {
  if (raw === null) return '';
  if (raw === undefined) return null;
  if (typeof raw !== 'string') throw new StoreError('主题图标不合法', 'bad-emoji');
  return Array.from(raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()).slice(0, 16).join('');
}

/** Next unused picker glyph, so freshly created topics do not all look the same. */
export function pickTopicEmoji(taken = []) {
  const used = new Set(taken);
  return TOPIC_EMOJIS.find((glyph) => !used.has(glyph)) ?? '';
}

export function validateWorkspaceId(raw) {
  if (typeof raw !== 'string' || !WORKSPACE_ID_RE.test(raw)) throw new StoreError('工作区标识不合法', 'bad-workspace');
  return raw;
}

export function validateSessionIds(raw, { allowEmpty = false, max = BATCH_MAX } = {}) {
  if (!Array.isArray(raw)) throw new StoreError('sessionIds 必须是数组', 'bad-session-ids');
  if (raw.length === 0 && !allowEmpty) throw new StoreError('sessionIds 不能为空', 'bad-session-ids');
  if (raw.length > max) throw new StoreError(`一次最多处理 ${max} 个会话`, 'batch-too-large');
  const seen = new Set();
  for (const id of raw) {
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) throw new StoreError(`会话标识不合法: ${String(id).slice(0, 32)}`, 'bad-session-id');
    seen.add(id);
  }
  return [...seen];
}

function emptyBucket() {
  return { topics: [], assignments: Object.create(null) };
}

function defaultTopic() {
  return { id: DEFAULT_TOPIC_ID, name: DEFAULT_TOPIC_NAME, emoji: '', order: -1, createdAt: 0, system: true };
}

/** Every workspace owns the reserved default group; missing ones are restored on sight. */
function ensureDefaultTopic(bucket) {
  if (bucket.topics.some((topic) => topic.id === DEFAULT_TOPIC_ID)) {
    const topic = bucket.topics.find((entry) => entry.id === DEFAULT_TOPIC_ID);
    topic.system = true;
    return;
  }
  bucket.topics.unshift(defaultTopic());
}

function nextTopicId(now) {
  return `tp_${now(1).toString(36)}_${randomBytes(4).toString('hex')}`;
}

export function createTopicStore(options = {}) {
  const now = options.now ?? (() => Date.now());
  const home = typeof options.home === 'function' ? options.home() : (options.home ?? resolveDshHome(options.configuredHome));
  const dir = options.dir ?? join(home, STORE_DIR);
  const file = options.file ?? join(dir, 'topics.v1.json');
  const lockFile = options.lockFile ?? join(dir, 'topics.v1.lock');
  const bakFile = options.bakFile ?? `${file}.bak`;

  async function ensureDir() {
    await mkdir(dir, { recursive: true });
  }

  /**
   * Removes staging files a crashed writer left behind.
   *
   * Every write stages `<file>.<pid>.<rand>.tmp`; a process killed between `open` and `rename`
   * leaves that file with nothing to collect it. One sweep per store instance is enough: a file
   * being written right now is milliseconds old, so the cutoff can only hit leftovers.
   */
  let sweptTemps = false;
  async function sweepStaleTemps() {
    if (sweptTemps) return;
    sweptTemps = true;
    try {
      const cutoff = Date.now() - STALE_TMP_MS;
      for (const name of await readdir(dir).catch(() => [])) {
        if (!name.endsWith('.tmp')) continue;
        const path = join(dir, name);
        const info = await lstat(path).catch(() => null);
        if (info?.isFile() && info.mtimeMs < cutoff) await rm(path, { force: true }).catch(() => {});
      }
    } catch { /* best-effort housekeeping; never blocks a write */ }
  }

  /**
   * A lock file we hold carries `<pid>-<rand>`; a stolen one carries someone else's.
   * `releaseLock` compares before unlinking, so a holder that was judged stale can never
   * delete the lock its successor just took (that bug silently dropped writes).
   */
  async function readLockToken() {
    return readFile(lockFile, 'utf8').catch(() => null);
  }

  /**
   * Whether the process named in a lock token is still running. A lock whose owner is dead is
   * safe to reclaim; one whose owner is alive must be waited out, however old its mtime is —
   * a slow `transform` would otherwise be evicted mid-write and lose its update.
   *
   * A token in this process counts as alive only while an acquisition still holds it
   * (`liveLockTokens`). A release that could not unlink the file drops its token, so the next
   * writer can reclaim the leftover instead of waiting on "itself" until the process exits.
   * A token that does not match this module's `<pid>-<hex>` shape has no provable owner and
   * answers `null` (unknown), which the stale branch treats as reclaimable after the window.
   */
  function tokenOwnerIsAlive(token) {
    const pid = lockTokenPid(token);
    if (pid === null) return null;
    if (pid === process.pid) return liveLockTokens.has(token);
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM means the process exists but belongs to another user.
      if (error?.code === 'EPERM') return true;
      return false; // ESRCH: no such process
    }
  }

  /**
   * Reclaims a stale lock by *renaming* it away, not by unlinking it. `rename` is atomic and
   * only one contender can win the move, so two processes that both judged the lock stale
   * cannot both end up believing they evicted the same holder.
   *
   * A hard link is tried first: it pins the inode that was judged stale. If a successor already
   * replaced the lock between the read and our claim, the linked file carries the successor's
   * token/inode and we back off without touching its lock. The previous implementation moved
   * whatever was at the path (occasionally a successor's fresh lock) and could restore it over
   * yet another holder — two writers then believed they owned the store.
   */
  async function evictStaleLock(token) {
    const claim = `${lockFile}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
    let linked = true;
    try {
      await link(lockFile, claim);
    } catch {
      // Filesystems without hard links (some network mounts). Fall back to moving the lock,
      // but re-check its token immediately before and after; the restore path below never
      // overwrites a lock that appeared in the meantime.
      linked = false;
      try {
        await rename(lockFile, claim);
      } catch {
        return false;
      }
    }
    try {
      const moved = await readFile(claim, 'utf8').catch(() => null);
      if (moved === null || (token !== null && moved !== token)) {
        if (!linked) {
          // The fallback moved a successor's fresh lock. Put it back when its path is free;
          // never overwrite a newer holder that appeared in the meantime.
          const occupied = await lstat(lockFile).then(() => true, () => false);
          if (!occupied) await rename(claim, lockFile).catch(() => {});
        }
        return false;
      }
      if (linked) {
        const [current, claimed] = await Promise.all([
          lstat(lockFile).catch(() => null),
          lstat(claim).catch(() => null),
        ]);
        if (!current || !claimed || current.ino !== claimed.ino || current.dev !== claimed.dev) return false;
        // Re-read right before the unlink: another contender may have replaced the path after
        // the inode check (the read→unlink window is two syscalls, not the earlier awaits).
        if (await readLockToken() !== token) return false;
        await rm(lockFile, { force: true });
        return true;
      }
      // The rename fallback already removed the original path, and the claim still carries
      // the stale token: this is the lock we were allowed to reclaim. Drop the claim and
      // report success. A successor that appeared at the original path in the meantime is
      // left untouched (the acquisition loop will simply wait for it); restoring our stale
      // lock there instead made this fallback loop until the deadline and fail forever on
      // filesystems without hard links.
      await rm(claim, { force: true }).catch(() => {});
      return true;
    } finally {
      await rm(claim, { force: true }).catch(() => {});
    }
  }

  /**
   * Publishes a complete lock file, never a visible zero-byte one.
   *
   * The old implementation did `open(lockFile, 'wx')` and only then awaited the token write.
   * Another process that saw the empty file after `staleLockMs` treated it as a crash leftover
   * and evicted a live opener; both could then believe they owned the store. The token is now
   * written to a private temporary file first and hard-linked into place, which is atomic: the
   * lock path either does not exist or already contains the full token.
   *
   * Filesystems without hard links (some SMB/FUSE mounts) keep a fallback that opens the lock
   * synchronously and writes the token with the next syscall. It has no JavaScript suspension
   * between creating the path and filling it, unlike the old async write window.
   *
   * @returns {Promise<boolean>} true when this caller now holds the lock
   */
  async function createLockFile(token) {
    const temp = `${lockFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temp, token, { mode: 0o600 });
      try {
        await link(temp, lockFile);
        liveLockTokens.add(token);
        return true;
      } catch (error) {
        if (error?.code === 'EEXIST') return false;
        if (!LINK_UNSUPPORTED_ERRORS.has(error?.code)) throw error;
      }
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }

    let fd = null;
    let created = false;
    try {
      fd = openSync(lockFile, 'wx', 0o600);
      created = true;
      writeSync(fd, token, null, 'utf8');
      closeSync(fd);
      fd = null;
      liveLockTokens.add(token);
      return true;
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* already closed */ }
      }
      if (created) await rm(lockFile, { force: true }).catch(() => {});
      if (!created && (error?.code === 'EEXIST' || RETRYABLE_LOCK_ERRORS.has(error?.code))) return false;
      throw error;
    }
  }

  async function acquireLock() {
    await ensureDir();
    const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
    const started = Date.now();
    // A crash must not lock the store for longer than one request is willing to wait: the
    // stale window has to be shorter than the wait deadline, otherwise every caller gives up
    // (409) just before the lock becomes reclaimable. A live slow holder is still protected by
    // the PID check in the eviction branch.
    const staleAfter = options.staleLockMs ?? 2_000;
    const deadline = () => Date.now() - started > (options.lockWaitMs ?? 6_000);
    for (;;) {
      // Check the deadline first: the stale-reclaim branch must not be able to spin forever
      // (a lock file that is a directory, or one busy scanners keep open, made rm fail).
      if (deadline()) throw new StoreError('主题存储正被其他进程占用,请稍后重试', 'store-locked', 409);
      let acquired = false;
      try {
        acquired = await createLockFile(token);
      } catch (error) {
        throw new StoreError(`无法写入主题存储锁: ${error?.message || error}`, 'store-unavailable', 500);
      }
      if (acquired) return token;

      const info = await stat(lockFile).catch(() => null);
      if (info && !info.isFile()) {
        throw new StoreError('主题存储锁路径不是普通文件,请手动检查', 'store-locked', 409);
      }
      // Reclaim only when the owner is *provably* gone. mtime alone is not proof: a slow
      // transform can legitimately hold the lock longer than `staleLockMs`.
      const mtimeStale = info && Date.now() - info.mtimeMs > staleAfter;
      if (mtimeStale) {
        const observed = await readLockToken();
        const ownerAlive = tokenOwnerIsAlive(observed);
        // `false` is a dead PID or a released same-PID lock; `null` with a readable token is
        // an unparsable leftover (a crash after creating the file, a truncated write). Neither
        // has a live holder. A read error (`observed === null`) stays "unknown" and waits.
        if (ownerAlive === false || (ownerAlive === null && observed !== null)) {
          await evictStaleLock(observed);
          // Whether or not we won the eviction, loop; the next attempt decides the winner.
          continue;
        }
        // Owner alive (or unknown, e.g. another machine): keep waiting for it to release.
      }
      await sleep(25 + Math.floor(Math.random() * 35));
    }
  }

  async function releaseLock(token) {
    // Only the owner may release: a stolen lock must survive its previous holder's exit.
    // Reading can fail transiently on Windows (AV/indexer); retry before concluding anything.
    // The token stays in `liveLockTokens` until the attempt is over, so a concurrent acquire
    // cannot mistake a lock that is still being released for a leaked same-PID one.
    try {
      let held = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        held = await readLockToken();
        if (held !== null) break;
        await sleep(10 * (attempt + 1));
      }
      // A lock that changed hands (or cannot be read) must be left alone: unlinking it without
      // proof would delete a successor's lock.
      if (held !== token) return;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await rm(lockFile, { force: true });
          return;
        } catch {
          await sleep(20 * (attempt + 1));
        }
      }
    } finally {
      // Even when the unlink failed the critical section is over. Dropping the token lets the
      // next acquire treat the stale same-PID lock as leaked and reclaim it, instead of waiting
      // on "a live holder" that is this very process forever.
      liveLockTokens.delete(token);
    }
  }

  function fresh() {
    return { version: STORE_VERSION, revision: 0, updatedAt: 0, workspaces: Object.create(null) };
  }

  function sanitize(parsed) {
    const state = fresh();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    if (parsed.version !== STORE_VERSION) {
      // Only a *newer, well-formed* document is future data. A missing, zero, string or
      // fractional version is damage: treating it as "future" made a parseable-but-broken
      // file permanently read-only, ignored `.bak`, and told the user to upgrade the plugin.
      if (Number.isInteger(parsed.version) && parsed.version > STORE_VERSION) {
        throw new UnsupportedVersionError(parsed.version);
      }
      throw new Error(`版本字段不合法: ${String(parsed.version)}`);
    }
    state.revision = Number.isInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0;
    state.updatedAt = Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
    const workspaces = parsed.workspaces;
    if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)) throw new Error('workspaces missing');
    for (const [workspaceId, raw] of Object.entries(workspaces)) {
      if (!WORKSPACE_ID_RE.test(workspaceId)) continue;
      const bucket = emptyBucket();
      const topics = Array.isArray(raw?.topics) ? raw.topics : [];
      const seenIds = new Set();
      for (const entry of topics) {
        const id = typeof entry?.id === 'string' && entry.id !== '' ? entry.id : null;
        const name = typeof entry?.name === 'string' ? entry.name : '';
        if (!id || seenIds.has(id) || name.length === 0) continue;
        seenIds.add(id);
        bucket.topics.push({
          id,
          name,
          // A single bad marker field must not make the whole document "corrupt" and hand
          // recovery to an older `.bak`: the rest of the entry is still perfectly usable.
          emoji: typeof entry?.emoji === 'string' || entry?.emoji == null
            ? (normalizeTopicEmoji(entry?.emoji ?? '') ?? '')
            : '',
          order: Number.isFinite(entry?.order) ? entry.order : bucket.topics.length,
          createdAt: Number.isFinite(entry?.createdAt) ? entry.createdAt : now(),
        });
      }
      ensureDefaultTopic(bucket);
      seenIds.add(DEFAULT_TOPIC_ID);
      bucket.topics.sort((left, right) => left.order - right.order);
      // An array parses as an object, and its indices ("0", "1") pass `SESSION_ID_RE`, which
      // would plant assignments no session can ever match. Only a real map is a map.
      const rawAssignments = raw?.assignments;
      const assignments = rawAssignments && typeof rawAssignments === 'object' && !Array.isArray(rawAssignments)
        ? rawAssignments
        : {};
      for (const [sessionId, topicId] of Object.entries(assignments)) {
        if (!SESSION_ID_RE.test(sessionId)) continue;
        if (typeof topicId !== 'string' || !seenIds.has(topicId)) continue;
        bucket.assignments[sessionId] = topicId;
      }
      state.workspaces[workspaceId] = bucket;
    }
    return state;
  }

  /**
   * Reads the last good write from `.bak`.
   *
   * Used for a damaged primary *and* for a missing one: `.bak` proves the document existed, so
   * treating `ENOENT` as a fresh install would hide the user's data and let the next writes
   * replace that last copy with an empty document. Returns `null` only when the backup itself
   * is absent, which is the one case where a fresh document is the honest answer.
   */
  async function readBackup(reason) {
    let text;
    try {
      text = await readFile(bakFile, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      return {
        state: null,
        corrupt: true,
        reason: `${reason}(备份无法读取: ${error?.message || error})`,
      };
    }
    try {
      const state = sanitize(JSON.parse(text));
      return { state, corrupt: true, reason: `${reason}(已回退到备份)` };
    } catch (error) {
      // A newer backup is not damage either: report the version problem instead of asking the
      // user to fix a file that is actually valid for a newer plugin.
      if (error instanceof UnsupportedVersionError) {
        return { state: null, corrupt: true, future: true, reason: error.message };
      }
      return {
        state: null,
        corrupt: true,
        reason: `${reason}(备份也无法解析: ${error?.message || error}),已切换为只读`,
      };
    }
  }

  /**
   * Reads the document, falling back to `.bak` when the primary is unparsable or missing.
   *
   * `state === null` is a sentinel meaning "nothing readable could be recovered". Callers must
   * refuse to write in that case: silently starting from an empty document would replace the
   * user's whole topic tree with `{revision: 1}`.
   */
  async function readState() {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // A missing file with a readable backup is a recoverable state, not a fresh install.
        const backup = await readBackup('主文件缺失');
        if (backup) return backup;
        return { state: fresh(), corrupt: false, fresh: true };
      }
      throw new StoreError(`无法读取主题存储: ${error?.message || error}`, 'store-unreadable', 500);
    }
    try {
      return { state: sanitize(JSON.parse(text)), corrupt: false };
    } catch (error) {
      // A newer document is not damage. Falling back to `.bak` (usually an older v1 copy) and
      // then writing that back would downgrade data a newer plugin owns, so the store reports
      // itself read-only and leaves every file on disk untouched.
      if (error instanceof UnsupportedVersionError) {
        return { state: null, corrupt: true, future: true, reason: error.message };
      }
      // Primary document is unusable; fall back to the last good write.
      const backup = await readBackup(`主文件已损坏(${error?.message || error})`);
      if (backup) return backup;
      return {
        state: null,
        corrupt: true,
        reason: `主题存储文件无法解析(${error?.message || error}),已切换为只读`,
      };
    }
  }

  /**
   * Keeps a copy of an unreadable document next to the store so the user (or support) can
   * salvage it by hand. Best-effort: a failure here must not block the recovery write.
   */
  async function quarantineCorruptFile() {
    const copy = `${file}.corrupt-${now()}`;
    await copyFile(file, copy).catch(() => {});
    return copy;
  }

  /**
   * @param {object} state document to persist
   * @param {object} [opts]
   * @param {boolean} [opts.skipBackup] set when `state` was recovered from `.bak`: the primary
   *   on disk is then known-bad, and copying it over the backup would destroy the only good
   *   copy (`mutate` then has nothing left to fall back on).
   */
  async function writeState(state, { skipBackup = false } = {}) {
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    let handle = null;
    try {
      handle = await open(tmp, 'w', 0o600);
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } catch (error) {
      // `writeFile`/`sync` failing (ENOSPC, EIO, a full disk) used to leave the staging file
      // behind forever and escape as a bare error, i.e. a generic 500 with no store code. Close
      // first so the file is removable on Windows.
      await handle?.close().catch(() => {});
      handle = null;
      await rm(tmp, { force: true }).catch(() => {});
      if (error instanceof StoreError) throw error;
      throw new StoreError(`主题存储写入失败: ${error?.message || error}`, 'store-write-failed', 500);
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
    if (!skipBackup && await stat(file).then(() => true, () => false)) {
      // Move rather than copy: a half-written copy on power loss would be as unusable as the
      // file it is meant to replace. The copy is fsynced before the rename for the same reason.
      const bakTmp = `${bakFile}.${process.pid}.tmp`;
      try {
        await copyFile(file, bakTmp);
        const bakHandle = await open(bakTmp, 'r+');
        try {
          await bakHandle.sync();
        } finally {
          await bakHandle.close().catch(() => {});
        }
        await rename(bakTmp, bakFile);
      } catch {
        await rm(bakTmp, { force: true }).catch(() => {});
      }
    }
    // Windows can hold a rename target briefly after a reader closes it.
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmp, file);
        return;
      } catch (error) {
        lastError = error;
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(error?.code)) break;
        await sleep(40 * (attempt + 1));
      }
    }
    await rm(tmp, { force: true }).catch(() => {});
    throw new StoreError(`主题存储写入失败: ${lastError?.message || lastError}`, 'store-write-failed', 500);
  }

  function topicById(bucket, topicId) {
    return bucket.topics.find((topic) => topic.id === topicId) ?? null;
  }

  function requireTopic(bucket, topicId) {
    const topic = topicById(bucket, topicId);
    if (!topic) throw new StoreError('主题不存在', 'topic-not-found', 404);
    return topic;
  }

  function bucketFor(state, workspaceId, create) {
    let bucket = state.workspaces[workspaceId];
    if (!bucket) {
      if (!create) throw new StoreError('工作区尚无主题数据', 'workspace-not-found', 404);
      bucket = emptyBucket();
      ensureDefaultTopic(bucket);
      state.workspaces[workspaceId] = bucket;
    }
    return bucket;
  }

  /**
   * @param {number|null|undefined} expectedRevision client's last known revision; mismatch is a 409
   * @param {(state: any) => any} transform mutates the loaded document and returns a result payload,
   *   or `{ payload, changed }` when it can prove the request was a no-op
   * @param {object} [opts]
   * @param {boolean} [opts.requireRevision] refuse a call that carries no revision (write routes)
   * @param {boolean} [opts.includeSnapshot] include the committed document without another disk read
   */
  async function mutate(expectedRevision, transform, opts = {}) {
    if (opts.requireRevision === true && typeof expectedRevision !== 'number') {
      throw new StoreError('缺少 expectedRevision:写请求必须携带当前版本号', 'revision-required', 400);
    }
    await ensureDir();
    await sweepStaleTemps();
    const token = await acquireLock();
    try {
      // Corruption is decided per call from what is actually on disk: a process-lifetime flag
      // would keep the store read-only even after a successful repair write.
      const read = await readState();
      const { state, corrupt: wasCorrupt, reason } = read;
      if (state === null) {
        // Nothing readable anywhere. Refuse to write: starting from `fresh()` here would
        // erase whatever the user still has on disk (and in the quarantined copy). A newer
        // document is refused for the same reason — our v1 shape cannot represent its data.
        if (read.future) throw new StoreError(read.reason, 'store-future-version', 503);
        throw new StoreError(
          `主题存储不可读,已拒绝写入以免覆盖数据${reason ? `(${reason})` : ''}`,
          'store-read-only',
          503,
        );
      }
      for (const bucket of Object.values(state.workspaces)) ensureDefaultTopic(bucket);
      if (typeof expectedRevision === 'number' && expectedRevision !== state.revision) {
        throw Object.assign(new StoreError('主题数据已被其他会话修改,请刷新后重试', 'revision-conflict', 409), { currentRevision: state.revision });
      }
      const outcome = await transform(state);
      // A transform may answer `{ payload, changed: false }` when the request proved to be a
      // no-op: filing a session into the group it already sits in, renaming to the same name.
      // Writing anyway rewrote the document, re-copied `.bak` and — the expensive part — bumped
      // the revision, so every other window's next write came back as a phantom conflict.
      // A bare return value still means "changed", which keeps a plain transform working.
      const changed = outcome?.changed !== false;
      const payload = outcome && typeof outcome === 'object' && 'payload' in outcome ? outcome.payload : outcome;
      // A write that repaired a corrupt document has to report that in its snapshot too: the
      // client applies the snapshot instead of re-reading, so an empty warning here would clear
      // the "recovered from backup" banner the same write just earned.
      const committed = () => snapshotState(state, wasCorrupt ? { corrupt: true, reason } : {});
      if (!changed && !wasCorrupt) {
        return {
          revision: state.revision,
          result: payload,
          warning: null,
          unchanged: true,
          ...(opts.includeSnapshot === true ? { snapshot: committed() } : {}),
        };
      }
      // Quarantine only when this call is actually about to write. Doing it before the
      // revision check left a fresh `.corrupt-*` copy on every rejected (409) attempt.
      if (wasCorrupt) {
        await quarantineCorruptFile();
      }
      state.revision += 1;
      state.updatedAt = now();
      // A recovered write must not copy the broken primary over the good backup.
      await writeState(state, { skipBackup: wasCorrupt });
      return {
        revision: state.revision,
        result: payload,
        warning: wasCorrupt ? reason : null,
        ...(opts.includeSnapshot === true ? { snapshot: committed() } : {}),
      };
    } finally {
      await releaseLock(token);
    }
  }

  /**
   * Client-facing write path: the revision is mandatory. A client that omits it would
   * otherwise make every write last-write-wins — exactly the multi-window case the
   * revision check exists for.
   */
  async function mutateWrite(expectedRevision, transform) {
    return mutate(expectedRevision, transform, { requireRevision: true, includeSnapshot: true });
  }

  async function createTopic(input) {
    const workspaceId = validateWorkspaceId(input?.workspaceId);
    const name = normalizeTopicName(input?.name);
    const sessionIds = input?.sessionIds ? validateSessionIds(input.sessionIds, { allowEmpty: true }) : [];
    return mutateWrite(input?.expectedRevision, (state) => {
      const bucket = bucketFor(state, workspaceId, true);
      if (bucket.topics.some((topic) => topic.name.toLowerCase() === name.toLowerCase())) {
        throw new StoreError(`该工作区已存在同名主题「${name}」`, 'topic-name-taken');
      }
      // A freshly created group is what the user is about to work in, so it leads the list
      // instead of landing at the bottom (which, with a long list, was off screen).
      const lowestOrder = bucket.topics.reduce((lowest, entry) => Math.min(lowest, Number.isFinite(entry.order) ? entry.order : 0), 0);
      const topic = {
        id: nextTopicId(now),
        name,
        emoji: normalizeTopicEmoji(input?.emoji) ?? pickTopicEmoji(bucket.topics.map((entry) => entry.emoji)),
        order: lowestOrder - 1,
        createdAt: now(),
      };
      bucket.topics.push(topic);
      bucket.topics.sort((left, right) => left.order - right.order);
      let assigned = 0;
      for (const sessionId of sessionIds) {
        if (bucket.assignments[sessionId] !== topic.id) {
          bucket.assignments[sessionId] = topic.id;
          assigned += 1;
        }
      }
      return { payload: { topic, assigned }, changed: true };
    });
  }

  async function updateTopic(input) {
    const workspaceId = validateWorkspaceId(input?.workspaceId);
    const topicId = typeof input?.topicId === 'string' && input.topicId !== '' ? input.topicId : null;
    if (!topicId) throw new StoreError('缺少主题标识', 'bad-topic-id');
    const name = input?.name === undefined ? null : normalizeTopicName(input.name);
    const emoji = normalizeTopicEmoji(input?.emoji);
    if (name === null && emoji === null) throw new StoreError('没有需要更新的内容', 'nothing-to-update');
    if (topicId === DEFAULT_TOPIC_ID) throw new StoreError('默认分组是系统分组,不能重命名', 'default-topic-protected', 400);
    return mutateWrite(input?.expectedRevision, (state) => {
      const bucket = bucketFor(state, workspaceId, false);
      const topic = requireTopic(bucket, topicId);
      if (name !== null && bucket.topics.some((other) => other.id !== topic.id && other.name.toLowerCase() === name.toLowerCase())) {
        throw new StoreError(`该工作区已存在同名主题「${name}」`, 'topic-name-taken');
      }
      const before = `${topic.name}\u0000${topic.emoji}`;
      if (name !== null) topic.name = name;
      if (emoji !== null) topic.emoji = emoji;
      // The dialog disables Save on an untouched form, but the route is public: a same-name
      // update must not rewrite the document or move the revision other windows hold.
      const changed = `${topic.name}\u0000${topic.emoji}` !== before;
      return { payload: { topic: { ...topic } }, changed };
    });
  }

  async function deleteTopic(input) {
    const workspaceId = validateWorkspaceId(input?.workspaceId);
    const topicId = typeof input?.topicId === 'string' && input.topicId !== '' ? input.topicId : null;
    if (!topicId) throw new StoreError('缺少主题标识', 'bad-topic-id');
    if (topicId === DEFAULT_TOPIC_ID) throw new StoreError('默认分组是系统分组,不能删除', 'default-topic-protected', 400);
    return mutateWrite(input?.expectedRevision, (state) => {
      const bucket = bucketFor(state, workspaceId, false);
      const topic = requireTopic(bucket, topicId);
      bucket.topics = bucket.topics.filter((entry) => entry.id !== topicId);
      let released = 0;
      for (const [sessionId, assigned] of Object.entries(bucket.assignments)) {
        if (assigned === topicId) {
          bucket.assignments[sessionId] = DEFAULT_TOPIC_ID;
          released += 1;
        }
      }
      bucket.topics.forEach((entry, index) => { entry.order = index; });
      return { payload: { deletedTopicId: topicId, deletedTopicName: topic.name, released }, changed: true };
    });
  }

  async function assign(input) {
    const workspaceId = validateWorkspaceId(input?.workspaceId);
    const sessionIds = validateSessionIds(input?.sessionIds);
    // `null` means "the default group": the reserved topic every workspace owns.
    const topicId = input?.topicId === null || input?.topicId === undefined || input?.topicId === '' ? DEFAULT_TOPIC_ID : String(input.topicId);
    return mutateWrite(input?.expectedRevision, (state) => {
      // A missing bucket is a real change even when no session ends up moving: creating it
      // materializes the workspace in the document.
      const existed = Boolean(state.workspaces[workspaceId]);
      const bucket = bucketFor(state, workspaceId, true);
      requireTopic(bucket, topicId);
      let changed = 0;
      for (const sessionId of sessionIds) {
        const before = bucket.assignments[sessionId];
        if (before === topicId) continue;
        bucket.assignments[sessionId] = topicId;
        changed += 1;
      }
      // The operation payload stays small; the committed snapshot replaces the follow-up GET.
      return { payload: { topicId, changed }, changed: changed > 0 || !existed };
    });
  }

  /** Drops assignments for sessions that no longer exist (after a permanent delete). */
  async function forgetSessions(sessionIds) {
    const ids = validateSessionIds(sessionIds, { allowEmpty: true });
    if (ids.length === 0) return { revision: null, removed: 0 };
    const idSet = new Set(ids);
    return mutate(null, (state) => {
      let removed = 0;
      for (const bucket of Object.values(state.workspaces)) {
        for (const sessionId of Object.keys(bucket.assignments)) {
          if (idSet.has(sessionId)) {
            delete bucket.assignments[sessionId];
            removed += 1;
          }
        }
      }
      return { payload: { removed }, changed: removed > 0 };
    });
  }

  /**
   * Reorders the groups of a workspace to match `topicIds`. The reserved default group takes
   * part like any other — being first is only its initial position, not a rule.
   */
  async function reorderTopics(input) {
    const workspaceId = validateWorkspaceId(input?.workspaceId);
    const ids = Array.isArray(input?.topicIds) ? input.topicIds.map((entry) => String(entry)) : null;
    if (!ids) throw new StoreError('topicIds 必须是数组', 'bad-topic-ids');
    if (new Set(ids).size !== ids.length) throw new StoreError('topicIds 不能包含重复项', 'bad-topic-ids');
    if (ids.length > 4096) throw new StoreError('topicIds 数量超出上限', 'bad-topic-ids');
    return mutateWrite(input?.expectedRevision, (state) => {
      const bucket = bucketFor(state, workspaceId, false);
      // Unlisted topics keep their place behind the listed ones, so a request that names more ids
      // than exist can only be a bug (or a hostile body). Refusing it keeps the work bounded.
      if (ids.length > bucket.topics.length) throw new StoreError('topicIds 超出当前分组数', 'bad-topic-ids');
      const before = bucket.topics.map((topic) => topic.id).join('\u0000');
      const byId = new Map(bucket.topics.map((topic) => [topic.id, topic]));
      const listed = ids.map((id) => {
        const topic = byId.get(id);
        if (!topic) throw new StoreError('主题不存在', 'topic-not-found', 404);
        return topic;
      });
      const idSet = new Set(ids);
      const rest = bucket.topics
        .filter((topic) => !idSet.has(topic.id))
        .sort((left, right) => left.order - right.order);
      const ordered = [...listed, ...rest];
      // Compare the *sequence*, not the stored order values: renumbering an unchanged order is
      // invisible, and a drop that lands the row back where it started must not cost a document
      // write and a revision every other window notices. The renumbering itself has to wait for
      // that decision: a returned snapshot claims to be the committed document, so it cannot
      // carry order values this no-op never wrote.
      const changed = ordered.map((topic) => topic.id).join('\u0000') !== before;
      if (changed) {
        ordered.forEach((topic, index) => { topic.order = index; });
        bucket.topics.sort((left, right) => left.order - right.order);
      }
      const payload = { topics: bucket.topics.map((topic) => ({ ...topic })) };
      return { payload, changed };
    });
  }

  function snapshotState(state, read = {}) {
    for (const bucket of Object.values(state.workspaces)) ensureDefaultTopic(bucket);
    const workspaces = Object.create(null);
    for (const [workspaceId, bucket] of Object.entries(state.workspaces)) {
      workspaces[workspaceId] = {
        topics: bucket.topics.map((topic) => ({ ...topic })),
        assignments: { ...bucket.assignments },
      };
    }
    return {
      revision: state.revision,
      updatedAt: state.updatedAt,
      workspaces,
      readOnly: false,
      warningCode: read.corrupt ? 'recovered-backup' : null,
      warning: read.corrupt ? read.reason : null,
    };
  }

  async function snapshot() {
    const read = await readState();
    // `null` means "nothing usable could be recovered" — either the document is unparsable or a
    // newer plugin owns it. Report it as read-only with an empty view; the panel shows the
    // warning banner and blocks writes.
    if (read.state === null) {
      return {
        revision: 0,
        updatedAt: 0,
        workspaces: Object.create(null),
        readOnly: true,
        // The client localizes by code; `warning` stays the human-readable detail (and the
        // banner's tooltip) so a support thread still has the raw reason.
        warningCode: read.future ? 'future-version' : 'unreadable',
        warning: read.reason ?? '主题存储不可读',
      };
    }
    // A recovered document remains writable; the next successful write rebuilds the primary.
    return snapshotState(read.state, read);
  }

  return {
    dir,
    file,
    lockFile,
    bakFile,
    snapshot,
    mutate,
    createTopic,
    updateTopic,
    deleteTopic,
    reorderTopics,
    assign,
    forgetSessions,
  };
}

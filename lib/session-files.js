/**
 * Session artifact file layout + path safety.
 *
 * DSH stores each session as `<DSH_HOME>/sessions/<project-key>/<encoded-id>/session.v<N>.jsonl[.zstd]`.
 * There is no official host-side delete, so this module resolves and *verifies* those
 * directories before anything is removed: every path is anchored against the realpath of
 * the sessions root, and the artifact header must confirm `id === sessionId`.
 */
import { open, readdir, lstat, realpath, stat, rm, rename, mkdir, readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';

const require = createRequire(import.meta.url);
const zlib = require('node:zlib');

/**
 * Committed generation filenames. Generation 0 is the original suffix-only spelling
 * (`session.jsonl`); later generations carry `.vN`. The host's `parseSessionFormatLogFilename`
 * rejects `.v0`, so both spellings must be recognised or every pre-migration session becomes
 * invisible to preview/delete.
 */
const LOG_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
const HEADER_READ_BYTES = 64 * 1024;
/** Upper bound for one decompressed header line; a real header is a few hundred bytes. */
const HEADER_MAX_BYTES = 1024 * 1024;
/**
 * Raw-size cap for the zstd fallback (a runtime without `createZstdDecompress`). The fallback has
 * to buffer the whole artifact, so an oversized file is refused before it is read instead of
 * being allowed to exhaust memory.
 */
const ZSTD_INPUT_MAX_BYTES = 16 * 1024 * 1024;

/** Mirrors dsh-session-persistence-jsonl's segment encoding so ids map to directories. */
export function encodeSegment(raw) {
  let out = '';
  for (const char of String(raw)) {
    if (/[A-Za-z0-9._-]/.test(char)) out += char;
    else out += `~${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  }
  if (out === '.') out = '~002E';
  if (out === '..') out = '~002E~002E';
  return out;
}

/** A session id must be a single, traversal-free path segment. */
export function isSafeSessionId(id) {
  return typeof id === 'string'
    && id.length > 0
    && id.length <= 128
    && !id.includes('/')
    && !id.includes('\\')
    && !id.includes('\0')
    && id !== '.'
    && id !== '..'
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id);
}

export function sessionsRoot(home) {
  return join(home, 'sessions');
}

async function isRealDirectory(path) {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) return false;
    if (info.isSymbolicLink()) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the sessions root, rejecting it when it is a symlink/junction: an attacker
 * (or a mistaken DSH_HOME) could otherwise point the plugin at an unrelated tree.
 */
export async function resolveSessionsRoot(home) {
  const root = sessionsRoot(home);
  if (!(await isRealDirectory(root))) return null;
  const resolved = await realpath(root).catch(() => null);
  if (resolved === null) return null;
  if (resolved !== root) {
    const direct = await lstat(root).catch(() => null);
    if (direct?.isSymbolicLink()) return null;
  }
  return { root, resolved };
}

/** True when `target` is inside `rootResolved` without traversing a link. */
export function isWithin(target, rootResolved) {
  if (target === rootResolved) return false;
  const prefix = rootResolved.endsWith(sep) ? rootResolved : rootResolved + sep;
  return target.startsWith(prefix);
}

/** Every path component below the root must be a real, non-link directory. */
async function chainIsSafe(rootResolved, target) {
  const relative = target.slice(rootResolved.length + 1).split(sep).filter(Boolean);
  let cursor = rootResolved;
  for (const segment of relative) {
    cursor = join(cursor, segment);
    const info = await lstat(cursor).catch(() => null);
    if (!info) return false;
    if (info.isSymbolicLink()) return false;
  }
  const resolved = await realpath(target).catch(() => null);
  return resolved === target;
}

export async function listLogFiles(dir) {
  const names = await readdir(dir).catch(() => []);
  const logs = [];
  for (const name of names) {
    const match = LOG_FILE_RE.exec(name);
    if (!match) continue;
    const info = await lstat(join(dir, name)).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink()) continue;
    logs.push({ name, version: match[1] === undefined ? 0 : Number(match[1]), compressed: Boolean(match[2]), size: info.size });
  }
  logs.sort((left, right) => right.version - left.version);
  return logs;
}

/**
 * True when a write lease is currently *held* on the session directory.
 *
 * The DSH persistence backend does not use a lock file as a liveness signal:
 *   - Windows takes a named kernel semaphore (`Local\dsh-session-lock-<sha256>`) with no
 *     filesystem footprint at all;
 *   - POSIX keeps `session.lock` forever once created ("Release never removes the POSIX lock
 *     file"), so its *presence* proves nothing about a live writer.
 *
 * Reading `*.lock` filenames therefore reported "never locked" on Windows and "always locked"
 * on POSIX — both wrong, in opposite directions. Since neither platform lets this process ask
 * the kernel "who holds this lease?" through a plain fs call, the honest portable signal is
 * the artifact's freshness: a session being appended to right now has a very recent mtime.
 * That is conservative in the safe direction — a quiet-but-live session may be missed, but a
 * running one is caught — and it never falsely blocks deletion forever.
 */
export async function hasWriteLease(dir, { now = Date.now(), quietMs = 15_000 } = {}) {
  const logs = await listLogFiles(dir).catch(() => []);
  const newest = logs[0];
  if (!newest) return false;
  const info = await stat(join(dir, newest.name)).catch(() => null);
  if (!info) return false;
  return now - info.mtimeMs < quietMs;
}

function decompressZstd(buffer) {
  const fn = zlib?.zstdDecompressSync ?? zlib?.decompressZstdSync;
  if (typeof fn !== 'function') throw Object.assign(new Error('当前 Node 运行时不支持 zstd 解压'), { code: 'zstd-unsupported' });
  return fn(buffer);
}

/**
 * Reads the first decompressed line from a zstd artifact.
 *
 * A fixed-size prefix cannot be decompressed: a zstd frame is only valid once complete, so
 * reading 64KB of a larger artifact throws `Z_BUF_ERROR` and the session becomes invisible
 * to preview/delete. Stream until the first newline instead, with a cap on the decompressed
 * header so a hostile frame cannot expand without bound.
 */
async function readZstdFirstLine(path) {
  if (typeof zlib.createZstdDecompress !== 'function') {
    // Whole-file fallback: both the compressed size and the expanded header are capped, because a
    // small frame can decompress to an arbitrarily large buffer.
    const info = await stat(path).catch(() => null);
    if (!info || info.size > ZSTD_INPUT_MAX_BYTES) {
      throw Object.assign(new Error('会话 artifact 超过可读取上限'), { code: 'header-too-large' });
    }
    const buffer = decompressZstd(await readFile(path));
    if (buffer.length > HEADER_MAX_BYTES) {
      throw Object.assign(new Error(`会话 header 超过 ${HEADER_MAX_BYTES} 字节上限`), { code: 'header-too-large' });
    }
    return buffer.toString('utf8').split('\n', 1)[0];
  }
  const source = createReadStream(path);
  const decompressor = zlib.createZstdDecompress();
  source.on('error', (error) => decompressor.destroy(error));
  source.pipe(decompressor);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of decompressor) {
      const newline = chunk.indexOf(0x0a);
      if (newline !== -1) {
        chunks.push(chunk.subarray(0, newline));
        return Buffer.concat(chunks).toString('utf8');
      }
      chunks.push(chunk);
      size += chunk.length;
      if (size > HEADER_MAX_BYTES) {
        throw Object.assign(new Error(`会话 header 超过 ${HEADER_MAX_BYTES} 字节上限`), { code: 'header-too-large' });
      }
    }
    return Buffer.concat(chunks, size).toString('utf8');
  } finally {
    source.destroy();
    decompressor.destroy();
  }
}

/**
 * A hidden child is classified by `origin`. `parentSession` alone is the seed lineage of
 * a user fork, so it must not be treated as a child (the host can delete forks safely).
 *
 * 0.2.3 added `origin: 'side'` for a conversation's side thread: the host hides it exactly like
 * a subagent child (`ui-workspace/src/client/tree.ts`), so a permanent delete has to cascade it
 * too. Otherwise the side artifact outlives its conversation and, because the panel never
 * renders a hidden child, it could not be selected for deletion any more.
 */
export function isHiddenChildHeader(header) {
  return header?.origin === 'subagent' || header?.origin === 'side';
}

/** A subagent child specifically: the one kind that may not be deleted on its own. */
export function isSubagentHeader(header) {
  return header?.origin === 'subagent';
}

/** Reads the first JSONL record — the session header — from a directory's newest artifact. */
export async function readSessionHeader(dir) {
  const logs = await listLogFiles(dir);
  if (logs.length === 0) return null;
  const entry = logs[0];
  const path = join(dir, entry.name);
  if (entry.compressed) {
    const line = await readZstdFirstLine(path);
    return { header: JSON.parse(line), log: entry, path };
  }
  const handle = await open(path, 'r');
  try {
    const length = Math.min(entry.size, HEADER_READ_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    const line = buffer.toString('utf8').split('\n', 1)[0];
    const header = JSON.parse(line);
    return { header, log: entry, path };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Case- and separator-insensitive form of a path, for the Windows spelling differences that
 * survive `realpath` (drive-letter case, `/` vs `\`). It is never used as the authority: the
 * caller re-validates through the host (`attachSession`) or through `realpath`.
 */
export function foldPath(value, platform = process.platform) {
  const text = String(value ?? '');
  if (platform !== 'win32') {
    // POSIX paths are case-sensitive and use `/`: folding them conflated `/work/Alpha` with
    // `/work/alpha`. Only a trailing separator is insignificant.
    return text.replace(/\/+$/, '') || '/';
  }
  return text.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/**
 * Removes quarantine directories a crashed delete left behind.
 *
 * A `.trash-*` directory can hold a whole session's artifacts; normally `removeVerifiedDir`
 * removes it immediately, but a process killed between the rename and the removal leaves it in
 * `<DSH_HOME>/dsh-better-workspace/trash` forever. Only directories older than a week are
 * touched (a concurrently running delete's own quarantine is seconds old), and symlinks are
 * never followed.
 *
 * @param {object} input
 * @param {string} input.home - DSH_HOME (the quarantine lives beside `sessions`)
 * @param {number} [input.olderThanMs] - age threshold, default 7 days
 * @returns {Promise<number>} how many directories were removed
 */
export async function sweepTrash({ home, olderThanMs = 7 * 24 * 60 * 60 * 1000 }) {
  const trash = join(home, 'dsh-better-workspace', 'trash');
  const cutoff = Date.now() - olderThanMs;
  let removed = 0;
  for (const name of await readdir(trash).catch(() => [])) {
    if (!name.startsWith('.trash-')) continue;
    const path = join(trash, name);
    const info = await lstat(path).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory() || info.mtimeMs >= cutoff) continue;
    await rm(path, { recursive: true, force: true }).catch(() => {});
    removed += 1;
  }
  return removed;
}

/**
 * One pass over the sessions tree: `id -> entry` plus `parent -> children`.
 *
 * Resolving many ids one at a time used to re-read every artifact header per id, which made a
 * bulk preview O(ids x sessions) file reads. One scan answers both "where is this id" and "who
 * are its subagents" for the whole batch, so the delete path stays linear in tree size.
 *
 * Every project directory is scanned: the project key is not recomputed because
 * `dsh-home-paths` may change its encoding between versions, and the header identity check is
 * what makes a match trustworthy.
 */
export async function scanSessionIndex({ rootResolved }) {
  const byId = new Map();
  const childrenOf = new Map();
  // A second directory whose header names an id already seen (a hand-copied artifact). Deletion
  // must know about it, or it reports the session gone while a copy survives under another
  // project key.
  const copies = new Map();
  const names = (await readdir(rootResolved).catch(() => [])).filter((name) => !name.startsWith('.'));
  for (const project of names) {
    const projectDir = join(rootResolved, project);
    if (!(await isRealDirectory(projectDir))) continue;
    const entries = await readdir(projectDir).catch(() => []);
    for (const name of entries) {
      const dir = join(projectDir, name);
      if (!isWithin(dir, rootResolved)) continue;
      const info = await lstat(dir).catch(() => null);
      if (!info || !info.isDirectory() || info.isSymbolicLink()) continue;
      if (!(await chainIsSafe(rootResolved, dir))) continue;
      let header;
      try {
        header = (await readSessionHeader(dir))?.header;
      } catch {
        continue;
      }
      if (!header || header.type !== 'session' || typeof header.id !== 'string' || header.id === '') continue;
      if (byId.has(header.id)) {
        const list = copies.get(header.id) ?? [];
        list.push({ dir, project, relative: dir.slice(rootResolved.length + 1), header });
        copies.set(header.id, list);
        continue;
      }
      byId.set(header.id, { dir, project, relative: dir.slice(rootResolved.length + 1), header });
      // Hidden children cascade (subagents and 0.2.3 side threads). A user fork also carries
      // parentSession, but it is a top-level session and must survive when its source is deleted.
      if (isHiddenChildHeader(header) && typeof header.parentSession === 'string' && header.parentSession !== '') {
        const siblings = childrenOf.get(header.parentSession) ?? [];
        siblings.push(header.id);
        childrenOf.set(header.parentSession, siblings);
      }
    }
  }
  return { byId, childrenOf, copies };
}

/** Every session whose header chains up to `sessionId`, at any depth. */
export function descendantsOf(index, sessionId) {
  const found = [];
  const seen = new Set([sessionId]);
  const stack = [...(index.childrenOf.get(sessionId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = index.byId.get(id);
    if (!entry) continue;
    found.push({ dir: entry.dir, project: entry.project, id, header: entry.header });
    stack.push(...(index.childrenOf.get(id) ?? []));
  }
  return found;
}

/**
 * Re-checks one known directory immediately before it is removed: still inside the root,
 * still a real directory reached without links, and its header still identifies `sessionId`.
 * This is the cheap re-verification that used to be a full tree scan.
 */
export async function verifySessionDir({ rootResolved, dir, sessionId }) {
  if (!isWithin(dir, rootResolved)) return null;
  const info = await lstat(dir).catch(() => null);
  if (!info || !info.isDirectory() || info.isSymbolicLink()) return null;
  if (!(await chainIsSafe(rootResolved, dir))) return null;
  const resolved = await realpath(dir).catch(() => null);
  if (resolved !== dir) return null;
  const header = await readSessionHeader(dir).catch(() => null);
  if (!header || header.header?.type !== 'session' || header.header?.id !== sessionId) return null;
  return header.header;
}

export async function directorySize(dir) {
  let total = 0;
  const names = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of names) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(path);
    else if (entry.isFile()) total += (await stat(path).catch(() => null))?.size ?? 0;
  }
  return total;
}

/**
 * Puts a quarantined object back when its header did not match the requested session.
 * Returns false (and leaves it in quarantine) when the original path is occupied again.
 */
async function restoreQuarantined(doomed, original, quarantine) {
  const occupied = await lstat(original).then(() => true, () => false);
  if (occupied) return false;
  try {
    await rename(doomed, original);
    await rm(quarantine, { recursive: true, force: true }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * `rm -rf` that refuses to touch anything outside the verified root, then proves it worked.
 *
 * The verification and the removal must not be separable: checking a path and then `rm`-ing it
 * leaves a window in which an intermediate component (`<root>/<project>`) can be swapped for a
 * junction, after which the recursive delete follows the link out of the tree. So the target is
 * first *renamed* into a quarantine directory outside the sessions root — `rename` is atomic and resolves
 * the path once — and only the quarantined copy is removed. The quarantine lives beside the
 * sessions root (inside `<DSH_HOME>/dsh-better-workspace`), never below it: the host scans every
 * directory under `sessions`, so a leftover trash directory there would break its session list.
 *
 * The caller may pass `expectedSessionId`. It is checked **after** the rename, against the
 * object that is actually in quarantine: a swap between verification and rename then leaves a
 * directory whose header names another session, and the object is restored instead of deleted.
 * (Checking before the rename alone is a TOCTOU window.) The input path may be a non-canonical
 * spelling under a symlinked ancestor; it is resolved once and every later operation uses the
 * canonical path, so replacing the original spelling cannot redirect the removal.
 */
export async function removeVerifiedDir({ rootResolved, dir, expectedSessionId = null }) {
  const direct = await lstat(dir).catch(() => null);
  if (!direct || !direct.isDirectory() || direct.isSymbolicLink()) throw Object.assign(new Error('拒绝删除: 目标不是普通目录'), { code: 'unsafe-path' });
  const resolved = await realpath(dir).catch(() => null);
  if (!resolved || !isWithin(resolved, rootResolved)) throw Object.assign(new Error('拒绝删除: 目标不在 sessions 根目录内'), { code: 'unsafe-path' });
  if (!(await chainIsSafe(rootResolved, resolved))) throw Object.assign(new Error('拒绝删除: 路径包含链接或已偏离预期'), { code: 'unsafe-path' });
  const info = await lstat(resolved).catch(() => null);
  if (!info || !info.isDirectory() || info.isSymbolicLink()) throw Object.assign(new Error('拒绝删除: 目标不是普通目录'), { code: 'unsafe-path' });

  // `ENOENT` below has two opposite meanings: "the target is already gone" (success) and
  // "our own quarantine directory was never created" (the target was never moved). Creating
  // the quarantine is therefore the one step allowed to fail loudly — a swallowed mkdir error
  // used to turn every later rename into ENOENT and report a delete that never happened.
  //
  // The quarantine MUST stay outside `<sessions>`: DSH's JSONL backend lists every directory
  // under the sessions root (hidden ones included) and rejects an artifact whose path does not
  // match its header cwd/id. A leftover `.trash-*` there makes the host's whole session list
  // throw. `dirname(rootResolved)` is `<DSH_HOME>`, so the rename stays on the same volume.
  const quarantine = join(
    dirname(rootResolved),
    'dsh-better-workspace',
    'trash',
    `.trash-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  try {
    await mkdir(quarantine, { recursive: true });
  } catch (error) {
    throw Object.assign(new Error(`无法创建隔离区: ${error?.message || error}`), { code: 'delete-incomplete' });
  }
  const doomed = join(quarantine, 'target');
  try {
    await rename(resolved, doomed);
  } catch (error) {
    // Busy/handle-held: leave the data alone rather than failing halfway.
    await rm(quarantine, { recursive: true, force: true }).catch(() => {});
    if (error?.code === 'ENOENT') {
      // Only "already gone" when the source really is absent; otherwise the rename failed for
      // an unrelated reason and claiming success would hide a surviving directory.
      if (await lstat(resolved).then(() => false, (probe) => probe?.code === 'ENOENT')) return;
      throw Object.assign(new Error('无法移入隔离区: 目标仍然存在'), { code: 'delete-incomplete' });
    }
    throw Object.assign(new Error(`无法移入隔离区: ${error?.message || error}`), { code: 'delete-incomplete' });
  }

  // The moved entry must still be a real directory (a junction would have moved as a link and
  // must not be recursively followed).
  const moved = await lstat(doomed).catch(() => null);
  if (!moved || moved.isSymbolicLink() || !moved.isDirectory()) {
    await rm(quarantine, { recursive: true, force: true }).catch(() => {});
    throw Object.assign(new Error('拒绝删除: 隔离目标不是普通目录'), { code: 'unsafe-path' });
  }

  // Identity is checked on the quarantined object, not on the path that was verified before
  // the rename. This is what binds the delete to the session the caller asked for.
  if (typeof expectedSessionId === 'string') {
    let identity = null;
    try {
      identity = await readSessionHeader(doomed);
    } catch {
      identity = null;
    }
    if (!identity || identity.header?.type !== 'session' || identity.header?.id !== expectedSessionId) {
      const restored = await restoreQuarantined(doomed, resolved, quarantine);
      throw Object.assign(
        new Error(restored
          ? '拒绝删除: 隔离后的对象不是该会话'
          : `拒绝删除: 隔离后的对象不是该会话,数据暂存于 ${quarantine}`),
        { code: restored ? 'unsafe-path' : 'delete-incomplete' },
      );
    }
  }

  try {
    await rm(quarantine, { recursive: true, force: true });
  } catch (error) {
    // The session is already out of its project directory; saying only "failed" leaves the
    // user with a vanished session and no idea where it went. Name the quarantine.
    throw Object.assign(
      new Error(`无法清理隔离区,会话数据暂存于 ${quarantine}: ${error?.message || error}`),
      { code: 'delete-incomplete' },
    );
  }
  if (await lstat(doomed).then(() => true, () => false)) {
    throw Object.assign(new Error('删除后目录仍存在(可能被占用),已保留数据'), { code: 'delete-incomplete' });
  }
  if (await lstat(resolved).then(() => true, () => false)) {
    throw Object.assign(new Error('删除后原目录仍存在,已保留数据'), { code: 'delete-incomplete' });
  }
}

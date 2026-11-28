/**
 * Opens a workspace folder in the OS file manager or Git Bash — the stock sidebar's
 * 「在文件夹显示」/「在应用中打开」commands.
 *
 * The browser half cannot reveal a local folder (`file://` navigation is blocked), so the
 * command comes back to the host process, which owns the filesystem. Launching always uses
 * `spawn` with an argument vector — never a shell string — so a folder name cannot inject a
 * command.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';

/**
 * Where Git for Windows puts its launcher. Checked in this order because a per-user install
 * shadows a machine-wide one only in `LOCALAPPDATA`, and `ProgramW6432` is the honest
 * 64-bit view from a 32-bit host.
 */
const GIT_BASH_CANDIDATES = [
  ['ProgramW6432', 'Git', 'git-bash.exe'],
  ['ProgramFiles', 'Git', 'git-bash.exe'],
  ['ProgramFiles(x86)', 'Git', 'git-bash.exe'],
  ['LOCALAPPDATA', 'Programs', 'Git', 'git-bash.exe'],
];

function failure(message, code) {
  return Object.assign(new Error(message), { code });
}

/**
 * The detected Git Bash launcher, or null. `git-bash.exe` (not `bin/git.exe`) is what the
 * stock "open in app" entry runs: it starts an interactive shell in the given directory.
 */
export function detectGitBash(env = process.env, exists = existsSync) {
  for (const parts of GIT_BASH_CANDIDATES) {
    const root = env[parts[0]];
    if (typeof root !== 'string' || root === '') continue;
    const candidate = join(root, ...parts.slice(1));
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * The apps this host can actually offer, in menu order. The file manager exists everywhere;
 * Git Bash is a Windows-only extra, and only when its launcher is installed.
 */
export function availableApps({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== 'win32') return ['filemanager'];
  return detectGitBash(env, exists) ? ['filemanager', 'gitbash'] : ['filemanager'];
}

/**
 * The command that carries out one menu choice. `reveal` means "select the folder inside its
 * parent" (the stock 「在文件夹显示」); plain open means "navigate into the folder" (an
 * "open in app" choice targets the session's own directory).
 */
export function resolveLaunch({ app, target, reveal = false, platform = process.platform, env = process.env, exists = existsSync }) {
  if (app === 'gitbash') {
    // A launcher detected by absolute Windows paths is meaningless elsewhere, even when the
    // probe is told otherwise (tests, a shared environment object).
    const exe = platform === 'win32' ? detectGitBash(env, exists) : null;
    if (!exe) throw failure('未检测到 Git Bash', 'app-unavailable');
    return { exe, args: [`--cd=${target}`] };
  }
  if (app !== 'filemanager') throw failure('不支持的应用', 'app-unavailable');
  if (platform === 'win32') {
    return { exe: 'explorer.exe', args: [reveal ? `/select,${target}` : target] };
  }
  if (platform === 'darwin') {
    return { exe: 'open', args: reveal ? ['-R', target] : [target] };
  }
  // Linux file managers disagree on a "select" switch; reveal opens the parent instead.
  return { exe: 'xdg-open', args: [reveal ? dirname(target) : target] };
}

/**
 * The folder a request may open. Deliberately strict — an absolute, existing directory:
 * the client only ever sends a workspace path or a session `cwd`, and refusing anything else
 * keeps this route from becoming a generic "open whatever path you like" surface.
 */
export async function validateFolder(value) {
  if (typeof value !== 'string' || value === '') throw failure('缺少文件夹路径', 'bad-path');
  if (value.length > 32_767) throw failure('路径过长', 'bad-path');
  if (value.includes('\0')) throw failure('路径不合法', 'bad-path');
  if (!isAbsolute(value)) throw failure('只能打开绝对路径', 'bad-path');
  const target = normalize(value);
  let info;
  try {
    info = await stat(target);
  } catch {
    throw failure('文件夹不存在或已被移动', 'path-missing');
  }
  if (!info.isDirectory()) throw failure('只能打开文件夹', 'not-directory');
  return target;
}

/**
 * Starts the command and resolves once the OS accepted it. The process is detached and its
 * stdio ignored: a file manager or terminal is its own window and must outlive this request.
 */
export async function spawnApp({ exe, args }) {
  await new Promise((resolve, reject) => {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    let settled = false;
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(failure(`无法启动 ${exe}: ${error?.message ?? error}`, 'open-failed'));
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

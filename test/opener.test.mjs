/**
 * The host-side half of 「在文件夹显示 / 在应用中打开」.
 *
 * Launching itself is never exercised with a real file manager (that would open Explorer on
 * every test run); the matrix is pinned at `resolveLaunch`, and `validateFolder` is checked
 * against real directories so the absolute/exists/directory gates cannot drift.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { availableApps, detectGitBash, resolveLaunch, spawnApp, validateFolder } from '../lib/opener.js';

test('Git Bash is found through the known install roots, in order', () => {
  const env = {
    ProgramW6432: 'C:\\Program Files',
    ProgramFiles: 'C:\\Program Files (x86)',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
  };
  const perUser = join('C:\\Users\\me\\AppData\\Local', 'Programs', 'Git', 'git-bash.exe');
  const seen = [];
  const found = detectGitBash(env, (candidate) => {
    seen.push(candidate);
    return candidate === perUser;
  });
  assert.equal(found, perUser);
  assert.deepEqual(
    seen,
    [
      join('C:\\Program Files', 'Git', 'git-bash.exe'),
      join('C:\\Program Files (x86)', 'Git', 'git-bash.exe'),
      join('C:\\Program Files (x86)', 'Git', 'git-bash.exe'),
      perUser,
    ],
    'each candidate is probed before the next',
  );
  assert.equal(detectGitBash({}, () => true), null, 'a machine without the install roots reports none');
});

test('only Windows offers Git Bash, and only when it is installed', () => {
  assert.deepEqual(availableApps({ platform: 'linux', exists: () => true }), ['filemanager']);
  assert.deepEqual(availableApps({ platform: 'win32', env: {}, exists: () => true }), ['filemanager']);
  assert.deepEqual(
    availableApps({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, exists: () => true }),
    ['filemanager', 'gitbash'],
  );
});

test('resolveLaunch maps each app and platform to one argument vector', () => {
  assert.deepEqual(
    resolveLaunch({ app: 'filemanager', target: 'D:\\work\\one', platform: 'win32' }),
    { exe: 'explorer.exe', args: ['D:\\work\\one'] },
    'a plain open navigates into the folder',
  );
  assert.deepEqual(
    resolveLaunch({ app: 'filemanager', target: 'D:\\work\\one', reveal: true, platform: 'win32' }),
    { exe: 'explorer.exe', args: ['/select,D:\\work\\one'] },
    'reveal selects the folder inside its parent',
  );
  assert.deepEqual(
    resolveLaunch({ app: 'filemanager', target: '/work/one', platform: 'darwin' }),
    { exe: 'open', args: ['/work/one'] },
  );
  assert.deepEqual(
    resolveLaunch({ app: 'filemanager', target: '/work/one', reveal: true, platform: 'darwin' }),
    { exe: 'open', args: ['-R', '/work/one'] },
  );
  assert.deepEqual(
    resolveLaunch({ app: 'filemanager', target: '/work/one', reveal: true, platform: 'linux' }),
    { exe: 'xdg-open', args: [dirname('/work/one')] },
    'portable reveal opens the parent, since the select switch is not portable',
  );
  assert.throws(
    () => resolveLaunch({ app: 'gitbash', target: '/work', platform: 'linux' }),
    (error) => error.code === 'app-unavailable',
  );
  assert.deepEqual(
    resolveLaunch({
      app: 'gitbash',
      target: 'D:\\work\\one',
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      exists: () => true,
    }),
    { exe: join('C:\\Program Files', 'Git', 'git-bash.exe'), args: ['--cd=D:\\work\\one'] },
    'Git Bash starts in the session folder',
  );
  assert.throws(
    () => resolveLaunch({ app: 'vim', target: '/work', platform: 'linux' }),
    (error) => error.code === 'app-unavailable',
  );
});

test('validateFolder accepts an existing directory and refuses everything else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-opener-'));
  try {
    assert.equal(await validateFolder(dir), normalize(dir));

    const file = join(dir, 'note.txt');
    await writeFile(file, 'x', 'utf8');
    await assert.rejects(validateFolder(file), (error) => error.code === 'not-directory');
    await assert.rejects(validateFolder(join(dir, 'missing')), (error) => error.code === 'path-missing');
    await assert.rejects(validateFolder('relative/dir'), (error) => error.code === 'bad-path');
    await assert.rejects(validateFolder(''), (error) => error.code === 'bad-path');
    await assert.rejects(validateFolder('C:\\a\0b'), (error) => error.code === 'bad-path');
    await assert.rejects(validateFolder(undefined), (error) => error.code === 'bad-path');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('spawnApp resolves once the OS accepted the launch and rejects a missing binary', async () => {
  await spawnApp({ exe: process.execPath, args: ['-e', ''] });
  await assert.rejects(
    spawnApp({ exe: join(tmpdir(), `dsh-no-such-binary-${process.pid}`), args: [] }),
    (error) => error.code === 'open-failed',
  );
});

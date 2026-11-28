/**
 * The stock `@deepseek-ai/dsh-host-open-in-app` interface.
 *
 * The sidebar's own 「在文件夹显示 / 在应用中打开」 is served by that host package: a
 * document-relative catalog route, one icon route per app id, and a launch route. Reusing
 * those routes (instead of spawning from this plugin's node half) keeps the app list, its
 * order, the real application icons and the launch behavior identical to the stock menus.
 *
 * The routes are deliberately relative: the host registers absolute `/open-in-app/*` paths
 * and the Desktop shell resolves the relative form against the document, exactly as the stock
 * client does — so they must not be passed through the plugin's `/api` prefix.
 */
import { t } from './i18n.js';

export const OPEN_IN_APP_ROUTES = {
  apps: 'open-in-app/apps',
  open: 'open-in-app/open',
  icon: (id) => `open-in-app/icon/${encodeURIComponent(id)}`,
};

/** Launching one of these opens the folder itself — the stock 「在文件夹显示」. */
export const FILE_MANAGER_APPS = ['finder', 'explorer', 'filemanager'];

/** App ids whose label is localized; everything else falls back to its product name. */
const LOCALIZED_LABELS = {
  finder: 'openIn.app.finder',
  explorer: 'openIn.app.explorer',
  filemanager: 'openIn.app.filemanager',
  terminal: 'openIn.app.terminal',
};

/** Product names, verbatim from the stock `APP_LABEL_KEY` table. */
const PRODUCT_NAMES = {
  cursor: 'Cursor',
  vscode: 'VS Code',
  vscodeinsiders: 'VS Code Insiders',
  windsurf: 'Windsurf',
  zed: 'Zed',
  sublimetext: 'Sublime Text',
  xcode: 'Xcode',
  androidstudio: 'Android Studio',
  intellij: 'IntelliJ IDEA',
  pycharm: 'PyCharm',
  webstorm: 'WebStorm',
  phpstorm: 'PhpStorm',
  goland: 'GoLand',
  rider: 'Rider',
  rustrover: 'RustRover',
  fork: 'Fork',
  sourcetree: 'Sourcetree',
  github: 'GitHub Desktop',
  tower: 'Tower',
  gitkraken: 'GitKraken',
  smartgit: 'SmartGit',
  sublimemerge: 'Sublime Merge',
  ghostty: 'Ghostty',
  warp: 'Warp',
  iterm: 'iTerm2',
  kitty: 'kitty',
  windowsterminal: 'Windows Terminal',
  gitbash: 'Git Bash',
  gnometerminal: 'GNOME Terminal',
  konsole: 'Konsole',
};

/** The stock menus only offer nameable applications; unknown ids are skipped there too. */
export function nameableApps(ids) {
  return (ids ?? []).filter((id) => LOCALIZED_LABELS[id] !== undefined || PRODUCT_NAMES[id] !== undefined);
}

export function appLabel(id) {
  const key = LOCALIZED_LABELS[id];
  return key ? t(key) : PRODUCT_NAMES[id] ?? id;
}

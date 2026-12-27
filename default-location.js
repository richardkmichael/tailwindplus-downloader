import os from 'os';
import path from 'path';

/**
 * Where a download is saved unless --output names another place, so that other tools, such as the
 * TailwindPlus MCP server, find it there.
 *
 * @returns {{current: string, previous: string, incomplete: string, log: string}} The newest
 *   download, the one it replaced, one with pages missing, which replaces neither, and the log of the
 *   last run
 */
export function defaultDownloads() {
  const home = os.homedir();
  const dataHome = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    : process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const directory = path.join(dataHome, 'tailwindplus-downloader');
  return {
    current: path.join(directory, 'components.json'),
    previous: path.join(directory, 'components-previous.json'),
    incomplete: path.join(directory, 'components-incomplete.json'),
    log: path.join(directory, 'components.log')
  };
}

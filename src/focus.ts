// Raising other windows. VS Code can only focus its own windows, so the rest
// goes through procfs (where a session runs) and KDE Plasma 6's KWin
// scripting over D-Bus (raising a window on X11 and Wayland alike). Every
// function is best effort: on other desktops it resolves false.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/** Run dbus-send on the session bus; stdout, or undefined on failure. Why:
 *  dbus-send ships with dbus itself, unlike qdbus, whose name differs
 *  between Qt versions. Arguments are passed as argv, never via a shell. */
function dbusSend(args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('dbus-send', ['--session', '--print-reply=literal', ...args], { timeout: 3000 },
      (err, stdout) => resolve(err ? undefined : stdout));
  });
}

/** Parent pid from /proc/<pid>/stat; 0 when unknown. The comm field may
 *  contain spaces and parentheses, so fields are read after the last ')'. */
async function parentOf(pid: number): Promise<number> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || 0;
  } catch {
    return 0;
  }
}

/** `pid` and its ancestors, nearest first, without init. Why: the window
 *  that shows a session belongs to one of its ancestors (the terminal), and
 *  a terminal's shell is an ancestor of the session it runs. */
export async function ancestry(pid: number): Promise<number[]> {
  const list: number[] = [];
  for (let p = pid; p > 1 && list.length < 64 && !list.includes(p); p = await parentOf(p)) list.push(p);
  return list;
}

/** Environment of a process; empty when unreadable (another user, gone).
 *  Why: it tells where a session runs (a VS Code terminal, Konsole). */
export async function environOf(pid: number): Promise<Map<string, string>> {
  const env = new Map<string, string>();
  try {
    for (const kv of (await fs.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0')) {
      const eq = kv.indexOf('=');
      if (eq > 0) env.set(kv.slice(0, eq), kv.slice(eq + 1));
    }
  } catch { /* unreadable: no hints */ }
  return env;
}

/** KWin script template. Activates the normal window owned by the earliest
 *  pid of PIDS. With HINTS, its caption must also contain a hint as one of
 *  its " - " separated parts (VS Code titles: "file - folder - app"), the
 *  earliest hint winning, because all VS Code windows share one pid; no
 *  match then means no raise. */
const RAISE_JS = `
const pids = PIDS, hints = HINTS;
const rank = (w) => hints.length ? hints.findIndex((h) => w.caption.split(' - ').includes(h)) : 0;
const w = workspace.windowList()
  .filter((w) => w.normalWindow && pids.includes(w.pid) && rank(w) >= 0)
  .sort((a, b) => rank(a) - rank(b) || pids.indexOf(a.pid) - pids.indexOf(b.pid))[0];
if (w) {
  w.minimized = false;
  workspace.activeWindow = w;
}
`;

const PLUGIN = 'claude-worktrack-raise';
/** Serializes raise() calls: they share the plugin name and script file. */
let queue: Promise<unknown> = Promise.resolve();

/** Raise a window of `pids`, matching `hints` (see RAISE_JS). Loads a one-shot KWin script:
 *  the parameters are JSON-encoded into a private temp file, which KWin
 *  reads, runs and unloads. Resolves false when KWin is not reachable. */
export function raise(pids: number[], hints: string[] = []): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    if (!pids.length) return false;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'worktrack-'));
    const file = path.join(dir, 'raise.js');
    try {
      // Replacer functions: a '$' in the hint must not act as a pattern.
      const js = RAISE_JS.replace('PIDS', () => JSON.stringify(pids)).replace('HINTS', () => JSON.stringify(hints));
      await fs.writeFile(file, js, { mode: 0o600 });
      await dbusSend(['--dest=org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.unloadScript', `string:${PLUGIN}`]);
      const id = (await dbusSend(['--dest=org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.loadScript', `string:${file}`, `string:${PLUGIN}`]))
        ?.trim().split(/\s+/).pop();
      if (!id || !/^\d+$/.test(id) || id === '-1') return false;
      const ok = (await dbusSend(['--dest=org.kde.KWin', `/Scripting/Script${id}`, 'org.kde.kwin.Script.run'])) !== undefined;
      await dbusSend(['--dest=org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.unloadScript', `string:${PLUGIN}`]);
      return ok;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p.catch(() => false);
}

/** Switch a Konsole window to the tab of a session, from the KONSOLE_DBUS_*
 *  variables Konsole puts into each tab's environment. */
export async function konsoleTab(env: Map<string, string>): Promise<void> {
  const svc = env.get('KONSOLE_DBUS_SERVICE'), win = env.get('KONSOLE_DBUS_WINDOW');
  const n = /^\/Sessions\/(\d+)$/.exec(env.get('KONSOLE_DBUS_SESSION') ?? '')?.[1];
  if (!svc || !win?.startsWith('/') || !n) return;
  await dbusSend([`--dest=${svc}`, win, 'org.kde.konsole.Window.setCurrentSession', `int32:${n}`]);
}

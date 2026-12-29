// Entry point: wires git + Claude data → model → view, and refresh triggers.
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { actions } from './actions';
import { commonDir, git, listWorktrees, show } from './git';
import { ClaudeIndex } from './claude';
import type { AgentFilter } from './claude';
import { buildOutside, buildWorktree } from './model';
import type { Item, WorktreeModel } from './model';
import { StateStore } from './states';
import type { Patch, StateRef } from './states';
import { ROW_SCHEME, SIDE_SCHEME, WorktrackView } from './view';
import type { ViewMode } from './view';

/** Debounce with a deadline. Why: an agent turn writes the transcript,
 *  backups and files in bursts; one rebuild per burst (`quiet` ms without
 *  events), but at least one every `maxWait` ms while events keep coming, so
 *  a busy agent cannot starve the view. Never runs `fn` concurrently; a
 *  trigger during a run schedules exactly one more. */
function coalesce(fn: () => Promise<void>, quiet: number, maxWait: number): () => void {
  let timer: NodeJS.Timeout | undefined;
  let first = 0;
  let running = false;
  let again = false;
  const run = async () => {
    timer = undefined;
    first = 0;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await fn();
    } finally {
      running = false;
      if (again) {
        again = false;
        schedule();
      }
    }
  };
  const schedule = () => {
    const now = Date.now();
    if (!first) first = now;
    clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, Math.min(quiet, first + maxWait - now)));
  };
  return schedule;
}

/** Min ms between two prunes of the state store. Why: pruning lists the
 *  store dir; unreferenced states only cost disk space, so once an hour is
 *  plenty. */
const PRUNE_MS = 3_600_000;

/** workspaceState key of forgotten gone rows: goneKey → when forgotten
 *  (epoch ms). */
const FORGOTTEN = 'worktrack.forgotten';

/** Start of the gone window from worktrack.goneDays (Infinity: off). */
function goneSince(days: number): number {
  return days > 0 ? Date.now() - days * 86_400_000 : Infinity;
}

/** Blob ids of stored states the models reference. Why: prune keeps these. */
function storedBlobs(models: WorktreeModel[], outside: Item[], dir: string): Set<string> {
  const keep = new Set<string>();
  const walk = (items: Item[]): void => {
    for (const it of items) {
      if ('children' in it) walk(it.children);
      else for (const f of it.files) for (const side of [f.left, f.right]) {
        if (side.k === 'backup' && path.dirname(side.file) === dir) keep.add(path.basename(side.file));
      }
    }
  };
  walk(outside);
  for (const m of models) walk([...m.items, m.current]);
  return keep;
}

/** Shape check of a StateRef from a URI query. Why: queries are plain text;
 *  the store confines what it reads, this only keeps malformed refs out. */
function isStateRef(r: any): r is StateRef {
  const line = (x: any) => x && typeof x.file === 'string' && typeof x.offset === 'number' && typeof x.length === 'number' && typeof x.id === 'string';
  return !!r && typeof r.path === 'string' && Array.isArray(r.patches) && r.patches.every(line)
    && r.base && (r.base.k === 'backup' ? r.base.file === null || typeof r.base.file === 'string' : (r.base.k === 'original' || r.base.k === 'written') && line(r.base.at));
}

/** Shape check of a History Patch from a URI query (see isStateRef). */
function isPatch(p: any): p is Patch {
  const line = (x: any) => x && typeof x.file === 'string' && typeof x.offset === 'number' && typeof x.length === 'number' && typeof x.id === 'string';
  return !!p && typeof p.path === 'string' && Array.isArray(p.steps) && p.steps.every(line);
}

/** Diff side contents: git objects, checkpoint backups, stored or rebuilt
 *  states, History patches (applied to an index blob, or as text), or
 *  nothing. File reads are confined to the file-history dir and
 *  the state store: the query is plain text in a URI, and this provider
 *  must not become a general file reader. */
class SideContent implements vscode.TextDocumentContentProvider {
  constructor(private readonly historyDir: string, private readonly store: () => StateStore) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = JSON.parse(uri.query || '{}');
    if (q.k === 'git' && typeof q.cwd === 'string' && typeof q.obj === 'string') {
      return (await show(q.cwd, q.obj)).toString('utf8');
    }
    if (q.k === 'backup' && typeof q.file === 'string') {
      const file = path.resolve(q.file), dir = this.store().dir;
      if (!file.startsWith(this.historyDir + path.sep) && !(dir && file.startsWith(dir + path.sep))) return '';
      return fsp.readFile(file, 'utf8').catch(() => '');
    }
    if (q.k === 'state' && isStateRef(q.ref)) return (await this.store().load(q.ref))?.toString('utf8') ?? '';
    if (q.k === 'patched' && typeof q.cwd === 'string' && typeof q.blob === 'string' && /^[0-9a-f]*$/.test(q.blob)
      && Array.isArray(q.patches) && q.patches.every(isPatch)) {
      let c: Buffer | null | undefined = q.blob ? await show(q.cwd, q.blob) : null;
      for (const p of q.patches as Patch[]) if (c !== undefined) c = await this.store().applyPatch(c, p);
      return c?.toString('utf8') ?? '';
    }
    if (q.k === 'patch' && isPatch(q.patch) && Array.isArray(q.headers)) return this.store().patchText(q.patch, q.headers.map(String));
    return '';
  }
}

/** Status letters and colors on file rows, like the SCM view. */
class RowDecorations implements vscode.FileDecorationProvider {
  private static readonly COLOR: Record<string, string> = {
    A: 'gitDecoration.addedResourceForeground',
    M: 'gitDecoration.modifiedResourceForeground',
    D: 'gitDecoration.deletedResourceForeground',
    R: 'gitDecoration.renamedResourceForeground',
  };

  private static readonly TONE: Record<string, string> = { active: 'charts.blue', warn: 'list.warningForeground', gone: 'disabledForeground', clean: 'charts.green' };

  /** Query "<status>", "<status>!" or "<status>-" (file rows; warn: the
   *  warning color, gone: faded), or "~<tone>" (other rows: the label
   *  color only, see view.ts toneUri). */
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== ROW_SCHEME) return undefined;
    if (uri.query.startsWith('~')) {
      const tone = RowDecorations.TONE[uri.query.slice(1)];
      return tone ? new vscode.FileDecoration(undefined, undefined, new vscode.ThemeColor(tone)) : undefined;
    }
    const warn = uri.query.endsWith('!'), gone = uri.query.endsWith('-');
    const letter = warn || gone ? uri.query.slice(0, -1) : uri.query;
    const color = warn ? 'list.warningForeground' : gone ? 'disabledForeground' : RowDecorations.COLOR[letter];
    return color ? new vscode.FileDecoration(warn ? `${letter}!` : letter, undefined, new vscode.ThemeColor(color)) : undefined;
  }
}

/** A fixed path watched with fs.watch. `accept` filters events by the
 *  changed file's path relative to `path` (when the OS reports it). */
interface WatchSpec { path: string; recursive: boolean; accept?: (rel: string) => boolean }

/** Keeps one fs.watch per WatchSpec and one VS Code watcher per worktree.
 *  sync() runs after each rebuild: it retries specs whose path was missing
 *  or whose watch failed, and follows worktrees as they come and go. */
class Watchers implements vscode.Disposable {
  private fsw = new Map<WatchSpec, fs.FSWatcher>();
  private vsw = new Map<string, vscode.FileSystemWatcher>();

  constructor(private readonly specs: WatchSpec[], private readonly onEvent: () => void) {}

  sync(trees: string[]): void {
    for (const spec of this.specs) {
      if (this.fsw.has(spec)) continue;
      try {
        const w = fs.watch(spec.path, { recursive: spec.recursive, persistent: false }, (_e, file) => {
          if (!spec.accept || !file || spec.accept(file.toString())) this.onEvent();
        });
        w.on('error', () => {
          w.close();
          this.fsw.delete(spec);
        });
        this.fsw.set(spec, w);
      } catch { /* missing path: retried at the next sync */ }
    }

    const treeSet = new Set(trees);
    for (const [p, w] of this.vsw) {
      if (!treeSet.has(p)) {
        w.dispose();
        this.vsw.delete(p);
      }
    }
    for (const p of treeSet) {
      if (this.vsw.has(p)) continue;
      // Honors files.watcherExclude; also covers worktrees outside the workspace.
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(p), '**/*'));
      w.onDidChange(this.onEvent);
      w.onDidCreate(this.onEvent);
      w.onDidDelete(this.onEvent);
      this.vsw.set(p, w);
    }
  }

  dispose(): void {
    for (const w of this.fsw.values()) w.close();
    for (const w of this.vsw.values()) w.dispose();
    this.fsw.clear();
    this.vsw.clear();
  }
}

export function activate(ctx: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel('Claude Worktrack');
  ctx.subscriptions.push(out);
  start(ctx, out).catch((e) => out.appendLine(`activate: ${e}`));
}

async function start(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): Promise<void> {
  // --- Setup ---
  // Repo of the first workspace folder; any of its worktrees will do, since
  // `git worktree list` answers the same from all of them.
  const cfg = () => vscode.workspace.getConfiguration('worktrack');
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let top = '';
  if (folder) top = (await git(folder, ['rev-parse', '--show-toplevel']).catch(() => '')).trim();
  await vscode.commands.executeCommand('setContext', 'worktrack.hasRepo', !!top);
  if (!top) return;

  const common = await commonDir(top);
  const configDir = path.resolve(cfg().get<string>('claudeConfigDir') || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  const index = new ClaudeIndex(configDir);
  // Rebuilt file states; recreated when worktrack.cacheStates changes. The
  // store lives in this workspace's storage, not the global one: every
  // window prunes what its own models do not reference.
  const storeDir = path.join((ctx.storageUri ?? ctx.globalStorageUri).fsPath, 'states');
  const mkStore = () => new StateStore(
    { projects: path.join(configDir, 'projects'), history: path.join(configDir, 'file-history') },
    (cfg().get<boolean>('cacheStates') ?? true) ? storeDir : undefined);
  let store = mkStore();
  let pruned = 0;
  const view = new WorktrackView(cfg().get<ViewMode>('viewMode') ?? 'list');

  // --- Rebuild ---
  // Skipped while the view is hidden; the next show catches up.
  let stale = false;
  let worktreePaths: string[] = [top];   // as of the last rebuild, main first
  const rebuild = async () => {
    if (!view.visible) {
      stale = true;
      return;
    }
    stale = false;
    const wts = await listWorktrees(top);
    const main = wts.find((w) => w.isMain);
    const base = cfg().get<string>('baseBranch') || main?.branch || main?.head || '';
    const paths = wts.map((w) => w.path);
    worktreePaths = paths;
    await index.update(paths);
    const checkpoints = index.checkpoints();
    const filter = cfg().get<AgentFilter>('agents') ?? 'recent';
    const recentMs = (cfg().get<number>('recentMinutes') ?? 60) * 60_000;
    const hideCherryPicked = cfg().get<boolean>('hideCherryPicked') ?? true;
    const hideStaged = cfg().get<boolean>('hideStaged') ?? true;
    const forgotten = new Set(Object.keys(ctx.workspaceState.get<Record<string, number>>(FORGOTTEN) ?? {}));
    const models = await Promise.all(wts.map((info) => buildWorktree({
      info, base, hideCherryPicked, hideStaged, worktreePaths: paths, checkpoints,
      agents: index.agents(info.path, filter, recentMs),
      sessionLabel: (id) => index.sessionLabel(id),
      states: store,
      goneSince: goneSince(cfg().get<number>('goneDays') ?? 30),
      forgotten,
      history: cfg().get<boolean>('history') ?? false,
    })));
    const outside = await buildOutside({
      worktreePaths: paths, checkpoints, since: Date.now() - recentMs,
      agents: models.flatMap((m) => m.agents),
      sessionLabel: (id) => index.sessionLabel(id),
      states: store,
    });
    view.setModel(models, outside);
    if (store.dir && Date.now() - pruned > PRUNE_MS) {
      pruned = Date.now();
      await store.prune(storedBlobs(models, outside, store.dir));
    }

    watchers.sync(paths);
  };
  const trigger = coalesce(() => rebuild().catch((e) => out.appendLine(`rebuild: ${e}`)), 250, 2000);
  const claude = index.watchRoots();
  const watchers = new Watchers([
    { path: common, recursive: false },                       // HEAD, index, packed-refs
    { path: path.join(common, 'refs'), recursive: true },
    { path: path.join(common, 'worktrees'), recursive: true }, // linked worktrees' HEAD, index
    { path: claude.registry, recursive: false },
    { path: claude.projects, recursive: true, accept: (rel) => index.isRelevant(rel) },
  ], trigger);

  const act = actions({ target: top, index, worktreePaths: () => worktreePaths, refresh: trigger, store: () => store });

  // --- Triggers ---
  // Watchers cover git dirs, Claude data and working trees. The poll is a
  // fallback for filesystems where watch events get lost; it only runs
  // while the view is visible.
  const poll = setInterval(() => view.visible && trigger(), 10_000);
  ctx.subscriptions.push(
    view, watchers,
    { dispose: () => clearInterval(poll) },
    view.tree.onDidChangeVisibility((e) => e.visible && stale && trigger()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('worktrack.viewMode')) view.setMode(cfg().get<ViewMode>('viewMode') ?? 'list');
      if (e.affectsConfiguration('worktrack.cacheStates')) store = mkStore();
      if (e.affectsConfiguration('worktrack')) trigger();
    }),
    vscode.workspace.registerTextDocumentContentProvider(SIDE_SCHEME, new SideContent(path.join(configDir, 'file-history'), () => store)),
    vscode.window.registerFileDecorationProvider(new RowDecorations()),

    // --- Commands ---
    vscode.commands.registerCommand('worktrack.refresh', trigger),
    vscode.commands.registerCommand('worktrack.viewAsTree', () => cfg().update('viewMode', 'tree', vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('worktrack.viewAsList', () => cfg().update('viewMode', 'list', vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('worktrack.showHistory', () => cfg().update('history', true, vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('worktrack.hideHistory', () => cfg().update('history', false, vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('worktrack.click', (id: string) => view.click(id)),
    vscode.commands.registerCommand('worktrack.openFile', (node) => view.openFile(node)),
    vscode.commands.registerCommand('worktrack.openChanges', (node) => view.openChanges(node)),
    // Restore is Cherry-Pick on a gone group, named for what it does.
    ...['worktrack.pick', 'worktrack.restore'].map((c) => vscode.commands.registerCommand(c, async (node) => {
      const a = view.pickOf(node);
      if (a) await act.pick(a);
    })),
    vscode.commands.registerCommand('worktrack.openWorktree', async (node) => {
      const wt = view.worktreeOf(node);
      if (wt) await act.focusWorktree(wt);
    }),
    vscode.commands.registerCommand('worktrack.showSession', async (node) => {
      const sid = view.sessionOf(node);
      if (sid) await act.focusSession(sid);
    }),
    // Forget gone rows. Entries older than the gone window are dropped on
    // each write: their rows would not be listed anyway.
    vscode.commands.registerCommand('worktrack.forget', async (node) => {
      const keys = view.goneKeys(node);
      if (!keys.length) return;
      const since = goneSince(cfg().get<number>('goneDays') ?? 30), now = Date.now();
      const old = ctx.workspaceState.get<Record<string, number>>(FORGOTTEN) ?? {};
      const next = Object.fromEntries(Object.entries(old).filter(([, t]) => t >= since));
      for (const k of keys) next[k] = now;
      await ctx.workspaceState.update(FORGOTTEN, next);
      trigger();
    }),
  );
  trigger();
}

export function deactivate(): void {}

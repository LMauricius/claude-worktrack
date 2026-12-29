// Entry point: wires git + Claude data → model → view, and refresh triggers.
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { commonDir, git, listWorktrees, show } from './git';
import { ClaudeIndex } from './claude';
import type { AgentFilter } from './claude';
import { buildOutside, buildWorktree } from './model';
import type { StepName } from './model';
import { StepNamer } from './names';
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

/** Diff side contents: git objects, checkpoint backups, or nothing. Backup
 *  reads are confined to the file-history dir: the query is plain text in a
 *  URI, and this provider must not become a general file reader. */
class SideContent implements vscode.TextDocumentContentProvider {
  constructor(private readonly historyDir: string) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = JSON.parse(uri.query || '{}');
    if (q.k === 'git' && typeof q.cwd === 'string' && typeof q.obj === 'string') {
      return (await show(q.cwd, q.obj)).toString('utf8');
    }
    if (q.k === 'backup' && typeof q.file === 'string') {
      const file = path.resolve(q.file);
      if (!file.startsWith(this.historyDir + path.sep)) return '';
      return fsp.readFile(file, 'utf8').catch(() => '');
    }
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

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const color = uri.scheme === ROW_SCHEME ? RowDecorations.COLOR[uri.query] : undefined;
    return color ? new vscode.FileDecoration(uri.query, undefined, new vscode.ThemeColor(color)) : undefined;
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
  const view = new WorktrackView(cfg().get<ViewMode>('viewMode') ?? 'list');
  // Created on first use, so the default setting never spawns or reads anything.
  let namer: StepNamer | undefined;
  const stepName = (): StepName | undefined => {
    if (cfg().get<string>('stepNames') !== 'claude') return undefined;
    if (!namer) {
      const dir = ctx.globalStorageUri.fsPath;
      void fsp.mkdir(dir, { recursive: true }).catch(() => undefined);
      namer = new StepNamer(path.join(dir, 'step-names.json'), configDir, () => trigger(), (m) => out.appendLine(m));
    }
    const n = namer;
    return (key, input) => n.get(key, input);
  };

  // --- Rebuild ---
  // Skipped while the view is hidden; the next show catches up.
  let stale = false;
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
    await index.update(paths);
    const checkpoints = index.checkpoints();
    const filter = cfg().get<AgentFilter>('agents') ?? 'recent';
    const recentMs = (cfg().get<number>('recentMinutes') ?? 60) * 60_000;
    const hideCherryPicked = cfg().get<boolean>('hideCherryPicked') ?? true;
    const hideStaged = cfg().get<boolean>('hideStaged') ?? true;
    const name = stepName();
    const models = await Promise.all(wts.map((info) => buildWorktree({
      info, base, hideCherryPicked, hideStaged, worktreePaths: paths, checkpoints,
      agents: index.agents(info.path, filter, recentMs),
      sessionLabel: (id) => index.sessionLabel(id),
      stepName: name,
    })));
    const outside = await buildOutside({
      worktreePaths: paths, checkpoints, since: Date.now() - recentMs,
      agents: models.flatMap((m) => m.agents),
      sessionLabel: (id) => index.sessionLabel(id),
      stepName: name,
    });
    view.setModel(models, outside);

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
      if (e.affectsConfiguration('worktrack')) trigger();
    }),
    vscode.workspace.registerTextDocumentContentProvider(SIDE_SCHEME, new SideContent(path.join(configDir, 'file-history'))),
    vscode.window.registerFileDecorationProvider(new RowDecorations()),

    // --- Commands ---
    vscode.commands.registerCommand('worktrack.refresh', trigger),
    vscode.commands.registerCommand('worktrack.viewAsTree', () => cfg().update('viewMode', 'tree', vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('worktrack.viewAsList', () => cfg().update('viewMode', 'list', vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('worktrack.click', (id: string) => view.click(id)),
    vscode.commands.registerCommand('worktrack.openFile', (node) => view.openFile(node)),
  );
  trigger();
}

export function deactivate(): void {}

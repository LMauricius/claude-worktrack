// Tree view: worktrees → [groups, sessions → groups, Current] → files (flat
// list, or folders in tree mode), then the outside section: sessions → groups.
// Owns the click/focus/follow rules; the model knows nothing about them.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { OUTSIDE_ROOT } from './model';
import type { FileChange, Group, SessionModel, Side, WorktreeModel } from './model';

export type ViewMode = 'tree' | 'list';

// `root`: the directory file paths are relative to (a worktree, or
// OUTSIDE_ROOT); it also scopes follow mode.
type Node = WtNode | OutNode | SessionNode | GroupNode | DirNode | FileNode;
interface NodeBase { id: string; parent: Node | undefined; children: Node[] }
interface WtNode extends NodeBase { t: 'wt'; wt: WorktreeModel }
interface OutNode extends NodeBase { t: 'out' }
interface SessionNode extends NodeBase { t: 'session'; s: SessionModel }
interface GroupNode extends NodeBase { t: 'group'; root: string; g: Group }
interface DirNode extends NodeBase { t: 'dir'; root: string; name: string; rel: string }
interface FileNode extends NodeBase { t: 'file'; root: string; g: Group; f: FileChange }

/** URI scheme of diff sides served by SideContent (extension.ts). The path
 *  is the original file's path, so editors pick the right language and
 *  title; the query says where the bytes come from. */
export const SIDE_SCHEME = 'worktrack';
/** URI scheme of file rows. Why: the row's icon comes from the path, while
 *  the badge comes from our FileDecorationProvider, and git's own
 *  decorations (keyed by file: URIs) do not leak in. Query = status letter
 *  (empty for folders). */
export const ROW_SCHEME = 'worktrack-row';

/** Diff side → URI. */
function sideUri(wt: string, f: FileChange, side: Side): vscode.Uri {
  const abs = path.join(wt, f.path);
  switch (side.k) {
    case 'disk': return vscode.Uri.file(abs);
    case 'git': return vscode.Uri.from({ scheme: SIDE_SCHEME, path: path.join(wt, side.path), query: JSON.stringify({ k: 'git', cwd: wt, obj: side.obj }) });
    case 'backup': return vscode.Uri.from({ scheme: SIDE_SCHEME, path: abs, query: JSON.stringify({ k: 'backup', file: side.file }) });
    case 'none': return vscode.Uri.from({ scheme: SIDE_SCHEME, path: abs, query: JSON.stringify({ k: 'none' }) });
  }
}

/** Files → folder nodes, with single-child folder chains compacted into one
 *  node ("src/a/b"), like the SCM view. Why: tree mode stays shallow. */
function folderTree(files: FileChange[], mk: (f: FileChange, parent: Node) => FileNode,
  mkDir: (name: string, rel: string, parent: Node) => DirNode, parent: Node): Node[] {
  // Build a plain trie first, then emit nodes with compaction.
  interface Trie { dirs: Map<string, Trie>; files: FileChange[] }
  const root: Trie = { dirs: new Map(), files: [] };
  for (const f of files) {
    let t = root;
    const parts = f.path.split('/');
    for (const p of parts.slice(0, -1)) {
      let n = t.dirs.get(p);
      if (!n) t.dirs.set(p, (n = { dirs: new Map(), files: [] }));
      t = n;
    }
    t.files.push(f);
  }
  const emit = (t: Trie, prefix: string, par: Node): Node[] => {
    const out: Node[] = [];
    for (const [name0, sub0] of [...t.dirs].sort(([a], [b]) => (a < b ? -1 : 1))) {
      let name = name0, sub = sub0;
      while (sub.files.length === 0 && sub.dirs.size === 1) {
        const [n, s] = sub.dirs.entries().next().value as [string, Trie];
        name += '/' + n;
        sub = s;
      }
      const relDir = prefix ? `${prefix}/${name}` : name;
      const d = mkDir(name, relDir, par);
      d.children = emit(sub, relDir, d);
      out.push(d);
    }
    for (const f of t.files) out.push(mk(f, par));
    return out;
  };
  return emit(root, '', parent);
}

/** Agent summary for a worktree row: ● busy, ○ live and idle, no mark for
 *  recently active ones. */
function agentSummary(wt: WorktreeModel): string {
  return wt.agents.map((a) => `${a.busy ? '● ' : a.live ? '○ ' : ''}${a.name}`).join(', ');
}

function agentTooltip(wt: WorktreeModel): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendText(`${wt.info.path}\n${wt.info.branch || '(detached)'} ${wt.info.head.slice(0, 7)}\n`);
  for (const a of wt.agents) {
    md.appendMarkdown('\n- ');
    md.appendText(`${a.name}${a.description ? `: ${a.description}` : ''} (${a.busy ? 'busy' : a.live ? 'idle' : 'inactive'}, `
      + `${a.kind} ${a.id.slice(0, 8)}, last active ${new Date(a.lastActivity).toLocaleTimeString()})`);
  }
  return md;
}

/** Follow target of a selected node: Current nodes only. */
function followOf(node: Node): { root: string; id: string } | undefined {
  return node.t === 'group' && node.g.kind === 'current' ? { root: node.root, id: node.id } : undefined;
}

/** Group icon by kind, then source (see GroupSource). */
function groupIcon(g: Group): string {
  switch (g.kind) {
    case 'commit': return g.source === 'claude' ? 'robot' : 'git-commit';
    case 'current': return g.source === 'claude' ? 'edit' : 'star-full';
    case 'step': return g.source === 'user' ? 'comment' : g.source === 'command' ? 'symbol-event' : g.source === 'shell' ? 'terminal' : 'history';
  }
}
const C = vscode.TreeItemCollapsibleState;

export class WorktrackView implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly tree: vscode.TreeView<Node>;
  private readonly subs: vscode.Disposable[] = [];

  private models: WorktreeModel[] = [];
  private outside: SessionModel[] = [];
  private roots: Node[] = [];
  private nodes = new Map<string, Node>();

  /** Expansion mirror (VS Code has no getter): ids of expanded nodes. */
  private expanded = new Set<string>();
  /** Ids shown before, so first-seen nodes get their initial state. */
  private seen = new Set<string>();
  /** Node our last click (or keyboard selection) handled. */
  private focusedId: string | undefined;
  /** The Current node the focus follows, and its root. */
  private follow: { root: string; id: string } | undefined;
  private lastClick = { id: '', at: 0 };

  constructor(private mode: ViewMode) {
    this.tree = vscode.window.createTreeView('worktrack.view', { treeDataProvider: this, showCollapseAll: true });
    this.subs.push(
      this.tree,
      this.emitter,
      this.tree.onDidExpandElement((e) => this.expanded.add(e.element.id)),
      this.tree.onDidCollapseElement((e) => this.expanded.delete(e.element.id)),
      this.tree.onDidChangeSelection((e) => this.onSelection(e.selection[0])),
    );
  }

  get visible(): boolean {
    return this.tree.visible;
  }

  /** Click rules (worktree, group and folder rows carry `worktrack.click`; a
   *  TreeItem with a command expands only on its twistie, so clicks are ours):
   *   - click on the focused node → toggle expand/collapse
   *   - click on another node     → focus it and expand it
   *   - click on a Current node   → also turns on follow mode for that
   *                                 node; any other click turns it off.
   *  "Focused" is the node our last click handled, not the raw selection:
   *  the selection event can arrive before the command, which would make
   *  every first click look like a second one. */
  async click(id: string): Promise<void> {
    const node = this.nodes.get(id);
    if (!node) return;
    const wasFocused = this.focusedId === id;
    this.focusedId = id;
    this.lastClick = { id, at: Date.now() };
    this.follow = followOf(node);
    if (wasFocused && this.expanded.has(id)) {
      await this.tree.reveal(node, { select: true, focus: true });
      // Acts on the focused row, which reveal just made this one.
      await vscode.commands.executeCommand('list.collapse');
    } else {
      await this.tree.reveal(node, { select: true, focus: true, expand: true });
    }
  }

  /** Selections that no click explains (keyboard, file rows, our own
   *  reveal) move the focus too. Checked after a short delay, because the
   *  click command may arrive after its selection event. */
  private onSelection(node: Node | undefined): void {
    if (!node) return;
    setTimeout(() => {
      if (this.lastClick.id === node.id && Date.now() - this.lastClick.at < 1000) return;
      if (this.tree.selection[0]?.id !== node.id) return;
      this.focusedId = node.id;
      this.follow = followOf(node);
    }, 150);
  }

  /** New-node state rules, applied on every model update:
   *   - Ids are stable, so VS Code keeps the expansion of known nodes.
   *   - A step or commit seen for the first time starts expanded only if the
   *     focus follows a Current node of the same root and that node is
   *     expanded (the work just moved out of it); otherwise collapsed.
   *     Worktrees, sessions, Current and folders start expanded.
   *   - In follow mode, Current is revealed again after the refresh, so the
   *     focus stays on the newest work while nodes are added above it. A
   *     session's Current that vanished (its worktree no longer splits)
   *     hands the follow to the worktree's Current. */
  setModel(models: WorktreeModel[], outside: SessionModel[]): void {
    this.models = models;
    this.outside = outside;
    this.rebuild();
    if (this.follow) {
      const cur = this.nodes.get(this.follow.id) ?? this.nodes.get(`cur:${this.follow.root}`);
      if (!cur) {
        this.follow = undefined;
        return;
      }
      this.follow.id = cur.id;
      // A reveal racing the next refresh may reject: the next one retries.
      this.tree.reveal(cur, { select: true, focus: false }).then(undefined, () => {});
    }
  }

  /** 'tree' | 'list'; only file rows change shape, groups stay the same. */
  setMode(mode: ViewMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.rebuild();
  }

  /** The real file of a file row. */
  openFile(node: FileNode): Thenable<unknown> {
    return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(node.root, node.f.path)));
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const state = n.t === 'file' ? C.None
      : n.t === 'group' && !n.children.length && n.g.kind !== 'current' ? C.None
      : this.expanded.has(n.id) ? C.Expanded : C.Collapsed;
    const click: vscode.Command = { command: 'worktrack.click', title: 'Select', arguments: [n.id] };
    let item: vscode.TreeItem;
    switch (n.t) {
      case 'wt':
        item = new vscode.TreeItem(n.wt.info.branch || path.basename(n.wt.info.path), state);
        item.description = agentSummary(n.wt);
        item.tooltip = agentTooltip(n.wt);
        item.iconPath = new vscode.ThemeIcon(n.wt.info.isMain ? 'repo' : 'git-branch');
        item.contextValue = 'worktree';
        item.command = click;
        break;
      case 'out':
        item = new vscode.TreeItem('Outside worktrees', state);
        item.tooltip = 'Recent work of active sessions on files under no worktree.';
        item.iconPath = new vscode.ThemeIcon('file-directory');
        item.contextValue = 'outside';
        item.command = click;
        break;
      case 'session':
        item = new vscode.TreeItem(n.s.label, state);
        item.description = n.s.description;
        item.tooltip = n.s.tooltip;
        item.iconPath = new vscode.ThemeIcon('sparkle');
        item.contextValue = 'session';
        item.command = click;
        break;
      case 'group':
        item = new vscode.TreeItem(n.g.label, state);
        item.description = n.g.description;
        item.tooltip = n.g.tooltip;
        item.iconPath = new vscode.ThemeIcon(groupIcon(n.g));
        item.contextValue = n.g.kind;
        item.command = click;
        break;
      case 'dir':
        item = new vscode.TreeItem(n.name, state);
        item.iconPath = vscode.ThemeIcon.Folder;
        item.resourceUri = vscode.Uri.from({ scheme: ROW_SCHEME, path: path.join(n.root, n.rel) });
        item.contextValue = 'folder';
        item.command = click;
        break;
      case 'file': {
        const abs = path.join(n.root, n.f.path);
        item = new vscode.TreeItem(vscode.Uri.from({ scheme: ROW_SCHEME, path: abs, query: n.f.status }), state);
        item.iconPath = vscode.ThemeIcon.File;
        const dir = path.posix.dirname(n.f.path);
        if (this.mode === 'list' && dir !== '.') item.description = dir;
        item.tooltip = `${n.f.path} (${n.f.status})`;
        item.contextValue = 'file';
        const title = `${path.basename(n.f.path)} (${n.g.kind === 'commit' ? n.g.description.slice(0, 7) : n.g.label.slice(0, 40)})`;
        item.command = {
          command: 'vscode.diff', title: 'Open Changes',
          arguments: [sideUri(n.root, n.f, n.f.left), sideUri(n.root, n.f, n.f.right), title, { preview: true }],
        };
        break;
      }
    }
    item.id = n.id;
    return item;
  }

  getChildren(n?: Node): Node[] {
    return n ? n.children : this.roots;
  }

  getParent(n: Node): Node | undefined {
    return n.parent;
  }

  dispose(): void {
    for (const d of this.subs) d.dispose();
  }

  // --- Node building ---

  /** Rebuild all nodes from the models, apply first-seen states, redraw. */
  private rebuild(): void {
    const nodes = new Map<string, Node>();
    const seen = new Set<string>();
    const add = <T extends Node>(n: T, initiallyExpanded: boolean): T => {
      nodes.set(n.id, n);
      seen.add(n.id);
      if (!this.seen.has(n.id) && initiallyExpanded) this.expanded.add(n.id);
      return n;
    };
    // A group with its file rows. `expandNew` is read before any new group
    // id is registered: the state the followed Current had when the work
    // moved out of it.
    const addGroup = (g: Group, parent: Node, root: string, expandNew: boolean): GroupNode => {
      const gn = add<GroupNode>({ t: 'group', id: g.id, parent, children: [], root, g }, g.kind === 'current' || expandNew);
      // Mode is part of file and folder ids: rows of the other mode are
      // different nodes, and must not inherit their state.
      const fid = (f: FileChange) => `f:${this.mode}:${g.id}:${f.path}`;
      const mk = (f: FileChange, par: Node) => add<FileNode>({ t: 'file', id: fid(f), parent: par, children: [], root, g, f }, false);
      const mkDir = (name: string, relDir: string, par: Node) =>
        add<DirNode>({ t: 'dir', id: `d:${this.mode}:${g.id}:${relDir}`, parent: par, children: [], root, name, rel: relDir }, true);
      gn.children = this.mode === 'list' ? g.files.map((f) => mk(f, gn)) : folderTree(g.files, mk, mkDir, gn);
      return gn;
    };
    const addSession = (s: SessionModel, parent: Node, root: string, expandNew: boolean): SessionNode => {
      const sn = add<SessionNode>({ t: 'session', id: s.id, parent, children: [], s }, true);
      sn.children = s.groups.map((g) => addGroup(g, sn, root, expandNew));
      return sn;
    };
    const expandNewIn = (root: string) => !!this.follow && this.follow.root === root && this.expanded.has(this.follow.id);

    const roots: Node[] = [];
    for (const m of this.models) {
      const wt = m.info.path;
      const w = add<WtNode>({ t: 'wt', id: `wt:${wt}`, parent: undefined, children: [], wt: m }, true);
      const expandNew = expandNewIn(wt);
      w.children = [
        ...m.groups.map((g) => addGroup(g, w, wt, expandNew)),
        ...m.sessions.map((s) => addSession(s, w, wt, expandNew)),
        addGroup(m.current, w, wt, expandNew),
      ];
      roots.push(w);
    }
    if (this.outside.length) {
      const o = add<OutNode>({ t: 'out', id: 'out', parent: undefined, children: [] }, true);
      const expandNew = expandNewIn(OUTSIDE_ROOT);
      o.children = this.outside.map((s) => addSession(s, o, OUTSIDE_ROOT, expandNew));
      roots.push(o);
    }
    // Forget state of vanished nodes, so a reappearing id starts fresh.
    for (const id of this.expanded) if (!seen.has(id)) this.expanded.delete(id);
    this.nodes = nodes;
    this.seen = seen;
    this.roots = roots;
    this.emitter.fire();
  }
}

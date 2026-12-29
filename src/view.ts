// Tree view: the main worktree's items at the root, then linked worktrees →
// [items, Current], then the outside section → items. Each worktree's
// History (history.ts) comes last in it, when turned on. Items are groups
// (commits, Local changes, steps, Current) and containers (sessions,
// messages, units) as the model tidied them; groups → files (flat list, or
// folders in tree mode). Top-down order is staging order (model.ts, G2), so
// the first step shown always picks cleanly.
// Owns the click/focus/follow rules and what a row's context menu acts on;
// the model knows nothing about them.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { OUTSIDE_ROOT, goneKey } from './model';
import type { Chains, Container, FileChange, Group, Item, Side, WorktreeModel } from './model';

export type ViewMode = 'tree' | 'list';

/** What a row's Cherry-Pick (or Restore) command picks: a commit, or the
 *  groups under a row, in view order (a worktree's commits included, as
 *  groups with git sides). `chains`: the root's chains (model.ts), for
 *  same-worktree picks; undefined for gone groups. */
export interface Pick { root: string; label: string; sha: string | undefined; groups: Group[]; chains: Chains | undefined }

// `root`: the directory file paths are relative to (a worktree, or
// OUTSIDE_ROOT); it also scopes follow mode.
type Node = WtNode | OutNode | ContainerNode | GroupNode | DirNode | FileNode;
interface NodeBase { id: string; parent: Node | undefined; children: Node[] }
interface WtNode extends NodeBase { t: 'wt'; wt: WorktreeModel }
interface OutNode extends NodeBase { t: 'out' }
interface ContainerNode extends NodeBase { t: 'container'; c: Container }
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
    case 'state': return vscode.Uri.from({ scheme: SIDE_SCHEME, path: abs, query: JSON.stringify({ k: 'state', ref: side.ref }) });
    case 'patched': return vscode.Uri.from({ scheme: SIDE_SCHEME, path: abs, query: JSON.stringify({ k: 'patched', cwd: side.cwd, blob: side.blob, patches: side.patches }) });
    // ".diff" picks the diff language for the patch text.
    case 'patch': return vscode.Uri.from({ scheme: SIDE_SCHEME, path: `${abs}.diff`, query: JSON.stringify({ k: 'patch', patch: side.patch, headers: side.headers }) });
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

/** A row's name: hidden containers' names in front, like compact
 *  folders in the explorer. Why not in the label: labels name picks in
 *  commit messages and diff titles. */
function shownName(it: { label: string; prefix?: string }): string {
  return it.prefix ? `${it.prefix} / ${it.label}` : it.label;
}

/** Agent summary for a worktree row: states only (● busy, ○ live and
 *  idle counts); names stay in the tooltip. */
function agentSummary(wt: WorktreeModel): string {
  const busy = wt.agents.filter((a) => a.busy).length, idle = wt.agents.filter((a) => a.live && !a.busy).length;
  return [busy ? `● ${busy} busy` : '', idle ? `○ ${idle} idle` : ''].filter((x) => x).join(' · ');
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

/** What a node's Cherry-Pick (or Restore) command picks:
 *   - commit → it (sha)
 *   - step, local, Current group → it
 *   - gone group → it (no chains: it is not part of them)
 *   - History turn → it, with the History chains of its root;
 *     History's containers pick nothing (their context menus offer no
 *     Cherry-Pick)
 *   - session, message or unit container → its groups, in view order
 *   - linked worktree → its commits, then its groups (as a container), then
 *     its own Current; into itself without the commits (actions.ts)
 *  Other nodes pick nothing. chains = the chains of the worktree model
 *  whose path is the node's root (undefined for OUTSIDE_ROOT); its History
 *  chains for History turns. */
function pickOf(node: Node, chainsOf: (root: string, history?: boolean) => Chains | undefined): Pick | undefined {
  switch (node.t) {
    case 'wt': {
      const m = node.wt, root = m.info.path;
      const groups = [...m.items.filter((it): it is Group => !('children' in it) && it.kind === 'commit'), ...stepsOf(m.items),
        ...(m.current.files.length ? [m.current] : [])];
      return { root, label: m.info.branch || path.basename(root), sha: undefined, groups, chains: chainsOf(root) };
    }
    case 'container': {
      const root = rootOf(node);
      return { root, label: node.c.label, sha: undefined, groups: stepsOf(node.c.children), chains: chainsOf(root) };
    }
    case 'group':
      return { root: node.root, label: node.g.label, sha: node.g.sha, groups: [node.g], chains: node.g.kind === 'gone' ? undefined : chainsOf(node.root, node.g.kind === 'history') };
    default: return undefined;
  }
}

/** Groups a container picks, in display order: every group but gone ones
 *  (they are not on disk; restored one at a time), History turns (picked one at a time) and commits (containers hold
 *  none). */
function stepsOf(items: Item[]): Group[] {
  return items.flatMap((it) => ('children' in it ? stepsOf(it.children) : it.kind !== 'gone' && it.kind !== 'commit' && it.kind !== 'history' ? [it] : []));
}

/** Is a container part of a History section? Why: its rows get their own
 *  context values, so menus for chain containers (Cherry-Pick) stay off. */
function inHistory(c: Container): boolean {
  return c.id.startsWith('hs:') || c.id.startsWith('hss:');
}

/** Root of the groups under a container node: its first group's. */
function rootOf(node: Node): string {
  for (const c of node.children) {
    if (c.t === 'group') return c.root;
    const r = rootOf(c);
    if (r) return r;
  }
  return '';
}

/** A linked worktree with no work to show. Why: the view lists work, so
 *  workless worktrees only take up rows, even while an agent runs there. */
function isEmpty(m: WorktreeModel): boolean {
  return !m.items.length && !m.current.files.length && !m.history;
}


/** Tone of a row, shown as the color of its label and icon:
 *   - active: a Current group, still being edited, or a container or
 *     linked worktree holding a session's one; above the warning, since
 *     it is still changing
 *   - warn: a group, container or linked worktree whose pick, as one
 *     unit, conflicts with the staged content (model.ts markConflicts,
 *     markUnits)
 *   - gone: an unmarked gone group (faded: the work is not on disk), or
 *     a warned History turn made before HEAD's commit (history.ts old)
 *   - clean: a History turn that applies to the index alone */
type Tone = 'active' | 'warn' | 'gone' | 'clean' | undefined;

const TONE_COLOR: Record<'active' | 'warn' | 'gone' | 'clean', string> = { active: 'charts.blue', warn: 'list.warningForeground', gone: 'disabledForeground', clean: 'charts.green' };

/** Tone of a group, container or worktree node. */
function toneOf(n: Node): Tone {
  if (n.t === 'group') {
    return n.g.kind === 'current' ? 'active' : n.g.old ? 'gone' : n.g.warn ? 'warn' : n.g.kind === 'gone' ? 'gone' : n.g.clean ? 'clean' : undefined;
  }
  if (n.t === 'container') return hasActive(n.c.children) ? 'active' : n.c.warn ? 'warn' : undefined;
  if (n.t === 'wt') return hasActive(n.wt.items) ? 'active' : n.wt.warn ? 'warn' : undefined;
  return undefined;
}

/** Does a session's Current lie under `items`? Why: its parents take its
 *  tone, so a collapsed row shows work in progress. The worktree's own
 *  Current (edits outside Claude) is not in items and does not count. */
function hasActive(items: Item[]): boolean {
  return items.some((it) => ('children' in it ? hasActive(it.children) : it.kind === 'current'));
}

/** The row's icon in its tone's color. */
function toned(icon: string, tone: Tone): vscode.ThemeIcon {
  return new vscode.ThemeIcon(icon, tone ? new vscode.ThemeColor(TONE_COLOR[tone]) : undefined);
}

/** Decoration URI that colors a row's label (RowDecorations, query "~"
 *  + tone). Why: a TreeItem has no label color of its own; the label set
 *  on the item still wins over the URI's name. */
function toneUri(tone: Tone): vscode.Uri | undefined {
  return tone ? vscode.Uri.from({ scheme: ROW_SCHEME, path: `/${tone}`, query: `~${tone}` }) : undefined;
}

/** Follow target of a selected node: Current nodes only. */
function followOf(node: Node): { root: string; id: string } | undefined {
  return node.t === 'group' && node.g.kind === 'current' ? { root: node.root, id: node.id } : undefined;
}

// Rows are colored by tone (toneOf); marked file rows get the warning
// decoration (ROW_SCHEME query "<status>!", see RowDecorations in
// extension.ts), except in Current groups; other file rows of gone groups
// are faded ("<status>-").
// History turns: 'fold' when folded (no group of their own elsewhere).
const GROUP_ICON: Record<Group['kind'], string> = { commit: 'git-commit', step: 'history', current: 'edit', local: 'person', gone: 'discard', history: 'comment-discussion' };
const CONTAINER_ICON: Record<Container['kind'], string> = { session: 'sparkle', message: 'comment', unit: 'tasklist', history: 'archive' };
const C = vscode.TreeItemCollapsibleState;

export class WorktrackView implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly tree: vscode.TreeView<Node>;
  private readonly subs: vscode.Disposable[] = [];

  private models: WorktreeModel[] = [];
  private outside: Item[] = [];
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

  /** Click rules (every row carries `worktrack.click`; a TreeItem with a
   *  command expands only on its twistie, so clicks are ours):
   *   - click on a file           → open its diff as a preview
   *   - click on the focused node → toggle expand/collapse
   *   - click on another node     → focus it and expand it
   *   - click on a Current node   → also turns on follow mode for that
   *                                 node; any other click turns it off.
   *  Actions (pick, open, focus) are context menu commands, see
   *  pickOf and the *Of methods below.
   *  "Focused" is the node our last click handled, not the raw selection:
   *  the selection event can arrive before the command, which would make
   *  every first click look like a second one. */
  async click(id: string): Promise<void> {
    const node = this.nodes.get(id);
    if (!node) return;
    const now = Date.now();
    const wasFocused = this.focusedId === id;
    this.focusedId = id;
    this.lastClick = { id, at: now };
    this.follow = followOf(node);
    if (node.t === 'file') {
      await this.openDiff(node, true);
      return;
    }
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
   *     Worktrees, containers, Current and folders start expanded.
   *   - In follow mode, Current is revealed again after the refresh, so the
   *     focus stays on the newest work while nodes are added above it.
   *     Current ids do not depend on the containers above them, so a
   *     Current that is not shown (no files in the newest unit yet) is
   *     waited for: the follow resumes when its node comes back. */
  setModel(models: WorktreeModel[], outside: Item[]): void {
    this.models = models;
    this.outside = outside;
    this.rebuild();
    if (this.follow) {
      const cur = this.nodes.get(this.follow.id);
      if (!cur) return;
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

  /** What a node's Cherry-Pick or Restore command picks (see pickOf). */
  pickOf(node: Node): Pick | undefined {
    return pickOf(node, (root, history) => {
      const m = this.models.find((x) => x.info.path === root);
      return history ? m?.historyChains : m?.chains;
    });
  }

  /** Path of a worktree node, for Open Worktree Window. */
  worktreeOf(node: Node): string | undefined {
    return node.t === 'wt' ? node.wt.info.path : undefined;
  }

  /** Session of a session container, for Show Session. */
  sessionOf(node: Node): string | undefined {
    return node.t === 'container' && node.c.kind === 'session' ? node.c.sessionId : undefined;
  }

  /** Open Changes: the diff of a file row in a regular (pinned) tab. */
  openChanges(node: Node): Thenable<unknown> | undefined {
    return node.t === 'file' ? this.openDiff(node, false) : undefined;
  }

  /** The diff of a file row; a preview tab unless pinned. A History row
   *  that fits no content opens its recorded patch as a document. */
  private openDiff(n: FileNode, preview: boolean): Thenable<unknown> {
    if (n.f.right.k === 'patch') return vscode.commands.executeCommand('vscode.open', sideUri(n.root, n.f, n.f.right), { preview });
    const title = `${path.basename(n.f.path)} (${n.g.kind === 'commit' ? n.g.sha!.slice(0, 7) : n.g.label.slice(0, 40)})`;
    return vscode.commands.executeCommand('vscode.diff',
      sideUri(n.root, n.f, n.f.left), sideUri(n.root, n.f, n.f.right), title, { preview });
  }

  /** goneKey()s of a gone group's rows, or of a file row in one; empty for
   *  other nodes. Why here: only the view knows a node's root and rows. */
  goneKeys(node: Node): string[] {
    const key = (root: string, f: FileChange) => goneKey(root, f.path, f.leftBlob ?? '', f.rightBlob ?? '');
    if (node.t === 'group' && node.g.kind === 'gone') return node.g.files.map((f) => key(node.root, f));
    if (node.t === 'file' && node.g.kind === 'gone') return [key(node.root, node.f)];
    return [];
  }

  /** The real file of a file row. */
  openFile(node: FileNode): Thenable<unknown> {
    return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(node.root, node.f.path)));
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const state = n.t === 'file' ? C.None
      : n.t === 'group' && !n.children.length ? C.None
      : this.expanded.has(n.id) ? C.Expanded : C.Collapsed;
    const click: vscode.Command = { command: 'worktrack.click', title: 'Select', arguments: [n.id] };
    let item: vscode.TreeItem;
    switch (n.t) {
      case 'wt':
        item = new vscode.TreeItem(n.wt.info.branch || path.basename(n.wt.info.path), state);
        item.description = agentSummary(n.wt);
        item.tooltip = agentTooltip(n.wt);
        item.iconPath = toned(n.wt.info.isMain ? 'repo' : 'git-branch', toneOf(n));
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
      case 'container':
        item = new vscode.TreeItem(shownName(n.c), state);
        item.description = n.c.description;
        item.tooltip = n.c.tooltip;
        item.iconPath = toned(CONTAINER_ICON[n.c.topKind ?? n.c.kind], toneOf(n));
        // Outside work cannot be picked: its menus offer no Cherry-Pick.
        // Neither can History containers (session.history keeps Show Session).
        item.contextValue = n.c.kind + (inHistory(n.c) ? '.history' : rootOf(n) === OUTSIDE_ROOT ? '.outside' : '');
        item.command = click;
        break;
      case 'group':
        item = new vscode.TreeItem(shownName(n.g), state);
        item.description = n.g.description;
        item.tooltip = n.g.tooltip;
        item.iconPath = toned(n.g.folded ? 'fold' : n.g.topKind ? CONTAINER_ICON[n.g.topKind] : GROUP_ICON[n.g.kind], toneOf(n));
        item.contextValue = n.g.kind + (n.root === OUTSIDE_ROOT ? '.outside' : '');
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
        const gone = n.g.kind === 'gone' || (!!n.g.old && !!n.f.warn), warn = !!n.f.warn && n.g.kind !== 'current' && !gone;
        item = new vscode.TreeItem(vscode.Uri.from({ scheme: ROW_SCHEME, path: abs, query: n.f.status + (warn ? '!' : gone ? '-' : '') }), state);
        item.iconPath = vscode.ThemeIcon.File;
        const dir = path.posix.dirname(n.f.path);
        if (this.mode === 'list' && dir !== '.') item.description = dir;
        const why = n.g.kind === 'history' ? 'Its recorded change does not fit the staged content (or was not fully recorded); opens as a patch.'
          : 'Picking this file conflicts with, or undoes, the staged or committed content.';
        item.tooltip = `${n.f.path} (${n.f.status})${warn ? `\n${why}` : ''}`;
        item.contextValue = gone ? 'file.gone' : 'file';
        item.command = click;
        break;
      }
    }
    const tone = toneUri(toneOf(n));
    if (tone) item.resourceUri = tone;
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
    const addGroup = (g: Group, parent: Node | undefined, root: string, expandNew: boolean): GroupNode => {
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
    // A container starts expanded, like Current: it holds the newest work
    // or groups of it.
    // History starts collapsed: it is looked into, not followed.
    const addItem = (it: Item, parent: Node | undefined, root: string, expandNew: boolean): Node => {
      if (!('children' in it)) return addGroup(it, parent, root, expandNew);
      const cn = add<ContainerNode>({ t: 'container', id: it.id, parent, children: [], c: it }, it.kind !== 'history');
      cn.children = it.children.map((x) => addItem(x, cn, root, expandNew));
      return cn;
    };
    const expandNewIn = (root: string) => !!this.follow && this.follow.root === root && this.expanded.has(this.follow.id);

    // Main worktree: no node of its own. Its items sit at the root, beside
    // the linked worktrees; its Current (edits made outside
    // Claude) is not shown. Linked worktrees: hidden without work; their
    // Current only while it has files. An empty tree shows the welcome
    // content (package.json).
    const roots: Node[] = [];
    for (const m of this.models) {
      const wt = m.info.path;
      if (m.info.isMain) {
        const expandNew = expandNewIn(wt);
        roots.push(...m.items.map((it) => addItem(it, undefined, wt, expandNew)));
        if (m.history) roots.push(addItem(m.history, undefined, wt, false));
        continue;
      }
      if (isEmpty(m)) continue;
      const w = add<WtNode>({ t: 'wt', id: `wt:${wt}`, parent: undefined, children: [], wt: m }, true);
      const expandNew = expandNewIn(wt);
      w.children = [
        ...m.items.map((it) => addItem(it, w, wt, expandNew)),
        ...(m.current.files.length ? [addGroup(m.current, w, wt, expandNew)] : []),
        ...(m.history ? [addItem(m.history, w, wt, false)] : []),
      ];
      roots.push(w);
    }
    if (this.outside.length) {
      const o = add<OutNode>({ t: 'out', id: 'out', parent: undefined, children: [] }, true);
      const expandNew = expandNewIn(OUTSIDE_ROOT);
      o.children = this.outside.map((it) => addItem(it, o, OUTSIDE_ROOT, expandNew));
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

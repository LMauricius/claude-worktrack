// Joins git and Claude data into the displayed model:
//   Worktree → [commits…, Local changes, (sessions →) (messages →) (units →) steps / gone / Current…, Current]
//   Outside  → [(sessions →) (messages →) (units →) steps / Current…]
// A step is one action group of one work unit (see claude.ts); its rows
// are links of per-file chains (see Chains), shown top-down in chain order.
// A level in parentheses exists only where it makes 2 or more groups (R2),
// and a container left with one child is replaced by it (R1, tidy).
// Pure data: no vscode imports. Diff sides are descriptors; the view turns
// them into URIs.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { blobId, dirtyFiles, git, headBlobs, ignoredPaths, mergeCheck, mergeText, pathVersions, show, unmergedCommits } from './git';
import type { CommitInfo, DirtyFile, FileStatus, WorktreeInfo } from './git';
import { MAIN, ownerOf } from './claude';
import type { Agent, Backup, Call, Checkpoint, FileEdit, Unit } from './claude';
import { buildHistory } from './history';
import type { LineRef, Patch, StateRef, StateStore } from './states';

/** Blob id cache, keyed by absolute path and validated by (size, mtime).
 *  Why: Current compares every dirty file with its last known state on each
 *  refresh; after the first pass that costs one lstat per file. Backup files
 *  never change, so they hit the cache forever. Entries of vanished files
 *  stay until the next miss; bounded by the number of files ever seen. */
const hashCache = new Map<string, { size: number; mtime: number; blob: string }>();

/** Files above this size are not hashed; they get an id that equals no
 *  blob, so they always count as changed. Why: one huge untracked file must
 *  not stall every refresh. */
const MAX_HASH = 64 << 20;

/** Git blob id of the file at `abs` as it is on disk; '' when absent,
 *  undefined when unreadable. Symlinks hash their target path, like git. */
async function hashFile(abs: string): Promise<string | undefined> {
  let st;
  try {
    st = await fs.lstat(abs);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined;
  }
  if (st.isDirectory()) return '';
  const c = hashCache.get(abs);
  if (c && c.size === st.size && c.mtime === st.mtimeMs) return c.blob;
  let blob: string;
  try {
    if (st.isSymbolicLink()) blob = blobId(Buffer.from(await fs.readlink(abs)));
    else if (st.size > MAX_HASH) blob = `big:${st.size}:${st.mtimeMs}`;
    else blob = blobId(await fs.readFile(abs));
  } catch {
    return undefined;
  }
  hashCache.set(abs, { size: st.size, mtime: st.mtimeMs, blob });
  return blob;
}

/** When the file at `abs` last changed: its mtime, or for a deleted file
 *  its parent directory's (an unlink updates it); undefined if neither
 *  exists. Why: Current files are attributed to the turn running at that
 *  time, since checkpoints miss shell edits and so cannot tell. */
async function changeTime(abs: string): Promise<number | undefined> {
  for (const p of [abs, path.dirname(abs)]) {
    try {
      return (await fs.lstat(p)).mtimeMs;
    } catch { /* try the parent */ }
  }
  return undefined;
}

/** Busy state and last activity per session; a subagent counts for its
 *  session. */
function sessionStates(agents: Agent[]): Map<string, { busy: boolean; last: number }> {
  const m = new Map<string, { busy: boolean; last: number }>();
  for (const a of agents) {
    const st = m.get(a.sessionId) ?? { busy: false, last: 0 };
    m.set(a.sessionId, { busy: st.busy || a.busy, last: Math.max(st.last, a.lastActivity) });
  }
  return m;
}

/** Blob ids of backup files. Why: chains hash every backup of every
 *  session on each refresh; backup files never change, so no stat is
 *  needed. Bounded by the number of backups ever seen. */
const backupBlobs = new Map<string, string>();

/** Content of a checkpoint backup as a blob id ('' = file absent). */
async function hashBackup(b: Backup): Promise<string | undefined> {
  if (!b.file) return '';
  const known = backupBlobs.get(b.file);
  if (known !== undefined) return known;
  const blob = await hashFile(b.file);
  if (blob) backupBlobs.set(b.file, blob);
  return blob;
}

/** Worktree-relative path with forward slashes. */
export function rel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

/** Index of the last element `pred` accepts, -1 if none. Why: the
 *  compile target predates Array.prototype.findLastIndex. */
function lastIndex<T>(xs: T[], pred: (x: T) => boolean): number {
  for (let i = xs.length - 1; i >= 0; i--) if (pred(xs[i]!)) return i;
  return -1;
}

/** Sort by path, like the SCM view. */
export function sortFiles(files: FileChange[]): FileChange[] {
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** "14:05" for today, else "27 Dec 14:05". Why: absolute times keep the
 *  label stable between refreshes (relative ones would redraw every item). */
export function clock(ms: number): string {
  const d = new Date(ms);
  const hm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${hm}`;
}

/** Sessions with a busy agent (the session itself or one of its
 *  subagents). Why: only their newest group is still being edited
 *  (Current). */
function busySessions(agents: Agent[]): Set<string> {
  return new Set(agents.filter((a) => a.busy).map((a) => a.sessionId));
}

/** Longest hidden container name kept in front of a child's (tidy). */
const PREFIX_MAX = 32;

/** A name cut to PREFIX_MAX with an ellipsis. Why: prompts are long and
 *  would push the child's own name out of sight. */
function short(s: string): string {
  return s.length > PREFIX_MAX ? `${s.slice(0, PREFIX_MAX - 1).trimEnd()}…` : s;
}

/** Diff status from the blob ids of its sides ('' = absent). */
export function blobStatus(left: string, right: string): FileStatus {
  return !left ? 'A' : !right ? 'D' : 'M';
}

/** A link as a file row of `root`, blobs and mark included. */
function fileOf(root: string, l: Link): FileChange {
  return {
    path: rel(root, l.abs), status: blobStatus(l.left.blob, l.right.blob), left: l.left.side, right: l.right.side,
    leftBlob: l.left.blob, rightBlob: l.right.blob, warn: l.warn,
  };
}

/** A checkpoint backup as a diff side. */
function backupSide(b: Backup | undefined): Side {
  return b?.file ? { k: 'backup', file: b.file } : NONE;
}

/** Session ids with an active agent; a subagent counts for its session. */
function activeSessions(agents: Agent[]): string[] {
  return [...new Set(agents.map((a) => a.sessionId))];
}

/** A file state: diff side plus blob id ('' = absent). Why: every chain
 *  link needs both the side (to show) and the blob (to compare states). */
interface State { side: Side; blob: string }

/** State of a checkpoint backup (undefined backup = file absent);
 *  undefined when the backup is unreadable. */
async function backupState(b: Backup | undefined): Promise<State | undefined> {
  if (!b) return { side: NONE, blob: '' };
  const blob = await hashBackup(b);
  return blob === undefined ? undefined : { side: backupSide(b), blob };
}

/** A rebuilt state as a diff side: the stored file with caching on, the
 *  StateRef itself with caching off. undefined = cannot rebuild. */
async function rebuiltState(ref: StateRef, states: StateStore): Promise<State | undefined> {
  const blob = await states.blob(ref);
  if (blob === undefined) return undefined;
  const file = states.file(blob);
  return { side: !blob ? NONE : file ? { k: 'backup', file } : { k: 'state', ref }, blob };
}

/** The unit `key` names in a turn (main when unknown). */
function unitOf(cp: Checkpoint, key: string): Unit {
  return cp.units.find((u) => u.key === key) ?? MAIN;
}

/** Where a change is shown: its unit and action group (see "Work units"
 *  in claude.ts). */
interface Slot { unit: Unit; group: string }

/** Slot of a call. */
function slotOf(cp: Checkpoint, c: Call | undefined): Slot {
  return c ? { unit: unitOf(cp, c.unit), group: c.group } : { unit: MAIN, group: '' };
}

/** Comparable key of a slot. */
function slotKey(s: Slot): string {
  return `${s.unit.key}|${s.group}`;
}

/** Slot of a change with no exact edit, made at `t` in turn `cp`: the
 *  newest Bash call before it, else the newest labeled call, else the
 *  turn's newest call. Why: shell edits without diff data still belong to
 *  the work that ran the shell. */
function slotByTime(cp: Checkpoint, t: number): Slot {
  const before = cp.actions.filter((a) => a.time <= t);
  return slotOf(cp, before.filter((a) => a.tool === 'Bash').at(-1) ?? before.at(-1) ?? cp.last);
}

// --- Chains ---
// Per file of one root, every recorded state from every session forms ONE
// chain, in time order, ending at the disk. Points:
//   - turn starts: cp.before at cp.time (a file first touched during the
//     turn: at its first edit there); per session only where the backup
//     changed since its previous point (same backup file = same content)
//   - slot boundaries: the state just before an edit whose maker differs
//     from the previous edit's (see boundaryRefs); rebuilt only after the
//     provisional cut, since they cost payload reads
//   - the disk, at the file's change time
// Neighbours with equal blobs collapse; a link joins two neighbours. Its
// maker is the slot of its newest edit, else the turn running when its
// right state was seen (spansAt), else nobody (local).
// Guarantees, which picking relies on (pick.ts):
//   G1. per file, links are contiguous from the chain's start (the
//       baseline, a committed version, or the fork) to the disk
//   G2. groups are shown in staging order (orderGroups): top-down, each
//       group that can be staged whole at its place comes as early as it
//       can, so the top group always stages cleanly. Marks do not follow
//       this order: a group is marked when its own change conflicts with
//       the index (markConflicts), since a pick applies just that change
//   G3. a same-worktree pick merges each file's picked change into the
//       index as a diff (3-way); with the index at the change's start this
//       sets it to a chain point, so the next cut removes exactly the
//       picked links
// Cut, with a baseline (index with hideStaged, else HEAD):
//   - exact: the chain starts at its last point equal to the baseline
//   - fallback (no point equals it), see fallbackCut: the chain starts at
//     its newest point (before the disk) that a commit of HEAD's history
//     held; without one, at the fork, the point with the fewest differing
//     lines to the baseline (lineDistance), behind a whole-file link
//     baseline → first kept point ("Local changes" unless edits made it).
//     Either way, links whose change the baseline already contains are
//     dropped from the start (3-way merge onto the baseline gives the
//     baseline). Marked (warn): the whole-file link when history precedes
//     the fork (it may undo committed work) or it would undo staged
//     content, and kept links whose 3-way merge onto the baseline
//     conflicts.
// Gone, with an exact cut only: links before the cut that Claude made,
// that ended at or after `goneSince`, whose change neither the baseline
// nor the disk holds, and whose reverse change the baseline holds: the
// work was undone (stashed, discarded, checked out), not rewritten by
// later work (a merge cannot tell rewritten from lost lines). Links
// before the newest point (before the cut) that HEAD's history held are
// history, not lost work. Gone links are not part of the chain (G1-G3 do
// not cover them): they form their own groups, and picking one stages it
// like another worktree's step (pick.ts planChanges).
// Outside (no baseline): no cut and no gone links; points older than
// `since` are left out.

/** One recorded state of a file. `pos`: index of the first edit (in the
 *  file's edit list, all sessions) after it, so that links know their
 *  edits exactly even when an edit and a point share a timestamp. */
interface Point { time: number; pos: number; state: State }

/** Who made a link: a slot of a turn. */
interface Maker { cp: Checkpoint; slot: Slot }

/** One link of a file's chain; becomes a file row of its maker's group.
 *  maker undefined = local (no Claude turn made it). */
interface Link {
  abs: string;
  left: State;
  right: State;
  start: number;          // time of the left point
  end: number;            // time of the right point (Infinity: the disk)
  from: number;           // edits [from, to) of the file's edit list made it
  to: number;
  maker: Maker | undefined;
  warn: boolean;          // would cause problems when picked (see Cut, markConflicts)
  gone: boolean;          // before the cut, held neither by the baseline nor the disk (see Gone)
  t: number;              // time of its first change: first edit, else when its right state was seen
}

/** An edit with its turn. Why: chains mix the edits of every session. */
interface TurnEdit { cp: Checkpoint; e: FileEdit }

/** Answers whether `ours` already holds the change left → right (see
 *  Cut); cached by blob triple by the caller. */
type MergeQ = (ours: State, left: State, right: State) => Promise<'contained' | 'clean' | 'conflict'>;

/** Ways to rebuild the state between edits `last` and `next` of one file
 *  (`ed`: its edits in one turn, time order), cheapest first:
 *   - edit `next` is Edit/Write with a payload: its originalFile
 *   - the state after edit `last`, from a full state at or before it (a
 *     Write's content, an Edit's originalFile, the turn's start backup)
 *     plus the hunks of the edits in between
 *  Several, because an Edit result may omit originalFile (null) while
 *  keeping its hunks; a missing payload on the way ends the list. */
function boundaryRefs(abs: string, ed: FileEdit[], last: number, next: number, start: Backup | undefined): StateRef[] {
  const refs: StateRef[] = [];
  const e = ed[next]!;
  if ((e.how === 'edit' || e.how === 'write') && e.at) refs.push({ path: abs, base: { k: 'original', at: e.at }, patches: [] });
  const patches: LineRef[] = [];   // newest first while walking back
  for (let j = last; j >= 0; j--) {
    const x = ed[j]!;
    if (!x.at || x.how === 'other') return refs;
    if (x.how === 'write') {
      refs.push({ path: abs, base: { k: 'written', at: x.at }, patches: [...patches].reverse() });
      return refs;   // a Write replaces the file: nothing before it matters
    }
    patches.push(x.at);
    if (x.how === 'edit') refs.push({ path: abs, base: { k: 'original', at: x.at }, patches: [...patches].reverse() });
  }
  if (start) refs.push({ path: abs, base: { k: 'backup', file: start.file }, patches: [...patches].reverse() });
  return refs;
}

/** Edits of the files `accept` takes, per absolute path, from every
 *  session, in time order (transcript order on ties). */
function editsByFile(checkpoints: Map<string, Checkpoint[]>, accept: (abs: string) => boolean): Map<string, TurnEdit[]> {
  const map = new Map<string, TurnEdit[]>();
  for (const cps of checkpoints.values()) {
    for (const cp of cps) {
      for (const e of cp.edits) {
        if (!accept(e.abs)) continue;
        let l = map.get(e.abs);
        if (!l) map.set(e.abs, (l = []));
        l.push({ cp, e });
      }
    }
  }
  for (const l of map.values()) l.sort((a, b) => a.e.call.time - b.e.call.time);
  return map;
}

/** Index of the first edit at or after `t` (binary search). */
function editPos(edits: TurnEdit[], t: number): number {
  let lo = 0, hi = edits.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (edits[mid]!.e.call.time < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Turn-start points of `abs` from every session (see Chains). Per
 *  session, a point only where the backup changed since the session's
 *  previous one (same backup file = same content). A file first touched
 *  during a turn (delta backup, taken at the first touch) is placed right
 *  before its first edit there. Unreadable backups are skipped. */
async function startPoints(abs: string, checkpoints: Map<string, Checkpoint[]>, edits: TurnEdit[]): Promise<Point[]> {
  const found: { time: number; pos: number; b: Backup }[] = [];
  for (const cps of checkpoints.values()) {
    let prev: string | null | undefined;   // backup file of the previous point; undefined = none yet
    for (const cp of cps) {
      const b = cp.before.get(abs);
      if (!b || b.file === prev) continue;
      prev = b.file;
      const first = cp.snapshot.has(abs) ? -1 : edits.findIndex((x) => x.cp === cp);
      found.push(first >= 0 ? { time: edits[first]!.e.call.time, pos: first, b } : { time: cp.time, pos: editPos(edits, cp.time), b });
    }
  }
  const states = await Promise.all(found.map((f) => backupState(f.b)));
  return found.flatMap((f, i) => (states[i] ? [{ time: f.time, pos: f.pos, state: states[i]! }] : []));
}

/** Key of an edit's maker (turn and slot). */
function makerKey(x: TurnEdit): string {
  return `${x.cp.messageId}|${slotKey(slotOf(x.cp, x.e.call))}`;
}

/** Boundary points of `abs` from edit `from` on: before each edit whose
 *  maker (turn, slot) differs from the previous edit's. The previous
 *  edit's turn supplies the rebuild base (boundaryRefs over that turn's
 *  edits of the file, its start backup). An unbuildable boundary is left
 *  out: its two links merge into the later maker (coarser, never wrong). */
async function boundaryPoints(abs: string, edits: TurnEdit[], from: number, states: StateStore): Promise<Point[]> {
  const out: Point[] = [];
  for (let i = Math.max(1, from); i < edits.length; i++) {
    const prev = edits[i - 1]!, cur = edits[i]!;
    if (makerKey(prev) === makerKey(cur)) continue;
    // The previous edit's turn, up to it, then the edit the boundary precedes.
    const ed = prev.cp.edits.filter((e) => e.abs === abs);
    const last = ed.indexOf(prev.e);
    const list = [...ed.slice(0, last + 1), cur.e];
    let st: State | undefined;
    for (const ref of boundaryRefs(abs, list, last, last + 1, prev.cp.before.get(abs))) {
      if ((st = await rebuiltState(ref, states))) break;
    }
    if (st) out.push({ time: cur.e.call.time, pos: i, state: st });
  }
  return out;
}

/** Points in chain order (edit position, then time), neighbours with
 *  equal blobs collapsed to the last of them: the latest moment a state
 *  was seen bounds the next change best. */
function collapse(points: Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a.pos - b.pos || a.time - b.time);
  const out: Point[] = [];
  for (const p of sorted) {
    if (out.length && out.at(-1)!.state.blob === p.state.blob) out[out.length - 1] = p;
    else out.push(p);
  }
  return out;
}

/** Neighbouring points → links; makers are set later. */
function linksOf(abs: string, points: Point[]): Link[] {
  const links: Link[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    links.push({ abs, left: a.state, right: b.state, start: a.time, end: b.time, from: a.pos, to: b.pos, maker: undefined, warn: false, gone: false, t: b.time });
  }
  return links;
}

/** Links of `points` without the leading ones whose change `base` already
 *  contains; kept links that conflict with `base` are marked. Returns the
 *  links and the index of the first kept link's left point. Why: both cuts
 *  of fallbackCut trim history the same way. */
async function trimContained(abs: string, points: Point[], base: State, merge: MergeQ): Promise<{ kept: Link[]; i: number }> {
  const links = linksOf(abs, points);
  let i = 0;
  while (i < links.length && await merge(base, links[i]!.left, links[i]!.right) === 'contained') i++;
  const kept = links.slice(i);
  for (const l of kept) l.warn = await merge(base, l.left, l.right) === 'conflict';
  return { kept, i };
}

/** Fallback cut (see Chains), for chains with no point equal to the
 *  baseline:
 *   1. anchor: the newest point before the disk that some commit of HEAD's
 *      history held (`committed`). The chain starts there, so every link
 *      is a recorded change; a pick merges it onto the index as a diff and
 *      keeps what HEAD gained since (e.g. work committed from another
 *      worktree)
 *   2. no anchor: start at the fork (the point closest to the baseline)
 *      and put a link base → first kept point in front. That link is a
 *      whole-file difference, so it is marked when history precedes the
 *      fork (it may undo committed work) or `undoes` says it would undo
 *      staged content (see buildWorktree). It is local unless edits made
 *      it (a file Claude created without a recorded "before", e.g. by a
 *      shell command)
 *  Either way, leading links whose change `base` already contains are
 *  dropped, and kept links that conflict with `base` are marked. */
async function fallbackCut(abs: string, points: Point[], base: State, merge: MergeQ, undoes: (p: State) => Promise<boolean>,
  distance: (a: State, b: State) => Promise<number>, committed: () => Promise<Set<string>>): Promise<Link[]> {
  // --- 1. Anchor on a committed version ---
  // The disk is no anchor: a disk equal to an older commit is a local
  // revert, which only the whole-file link of 2. can show.
  const hist = await committed();
  const anchor = lastIndex(points.slice(0, -1), (p) => hist.has(p.state.blob));
  if (anchor >= 0) return (await trimContained(abs, points.slice(anchor), base, merge)).kept;

  // --- 2. Fork: the point closest to the baseline (latest on ties) ---
  // Points before it are history the baseline grew from; their links are
  // dropped even where later work rewrote their lines (a merge test would
  // call those conflicts).
  const d = await Promise.all(points.map((p) => distance(p.state, base)));
  let fork = 0;
  d.forEach((x, k) => { if (x <= d[fork]!) fork = k; });
  points = points.slice(fork);
  const { kept, i } = await trimContained(abs, points, base, merge);
  const p = points[i]!;   // left point of the first kept link, or the last point
  return [
    // Edits before the fork or in dropped links are history: only a chain
    // cut nowhere can owe its leading change to edits (a file created
    // without a recorded "before"). Marked: a fork with history before it
    // (the change may undo committed work), or staged content undone.
    { abs, left: base, right: p.state, start: -Infinity, end: p.time, from: fork > 0 || i > 0 ? p.pos : 0, to: p.pos, maker: undefined,
      warn: p.time !== Infinity && (fork > 0 || await undoes(p.state)), gone: false, t: p.time },
    ...kept,
  ];
}

/** Gone links (see Chains, Gone) among `links`, the links of points
 *  0..j (links[i] joins points i and i+1; j: the exact cut). Makers must be
 *  set. A state holds a change a → b when it equals b, or (it differs from
 *  a) the 3-way merge says contained; the equality tests spare most merges
 *  (a stash or discard leaves the baseline equal to a link's left side,
 *  which needs none). HEAD's history is asked only when a candidate is
 *  left. */
async function goneLinks(links: Link[], points: Point[], j: number, base: State, disk: State, since: number,
  merge: MergeQ, committed: () => Promise<Set<string>>): Promise<Link[]> {
  // --- Candidates: Claude's, recent, undone in the baseline, held by
  // neither the baseline nor the disk (cheapest tests first) ---
  const holds = async (s: State, a: State, b: State) => b.blob === s.blob || (a.blob !== s.blob && await merge(s, a, b) === 'contained');
  const held = await Promise.all(links.map(async (l) => !l.maker || l.end < since
    || await holds(base, l.left, l.right) || !await holds(base, l.right, l.left) || await holds(disk, l.left, l.right)));
  const cand = held.flatMap((h, i) => (h ? [] : [i]));
  if (!cand.length) return [];

  // --- History: links before the newest committed point were the
  // basis of a commit; a later commit rewrote them, nothing was lost ---
  const hist = await committed();
  const a = lastIndex(points.slice(0, j), (p) => hist.has(p.state.blob));
  return cand.filter((i) => i >= a).map((i) => ({ ...links[i]!, gone: true }));
}

/** Turn running at `t` over all sessions: the newest-started turn holding
 *  t. A turn lasts until its session's next prompt; a session's last turn
 *  until now while busy, until its last activity while active and idle,
 *  and until the turn's newest call for a session that is not active
 *  (no activity data). Why: names and splits changes by who made them,
 *  for the time no edit explains. */
function spansAt(t: number, checkpoints: Map<string, Checkpoint[]>, active: Map<string, { busy: boolean; last: number }>): Checkpoint | undefined {
  let best: Checkpoint | undefined;
  for (const [sid, cps] of checkpoints) {
    for (let k = cps.length - 1; k >= 0; k--) {
      const cp = cps[k]!;
      if (cp.time > t) continue;
      const st = active.get(sid);
      const end = k + 1 < cps.length ? cps[k + 1]!.time : st ? (st.busy ? Infinity : st.last) : (cp.last?.time ?? cp.time);
      if (t <= end && (!best || cp.time > best.time)) best = cp;
      break;   // older turns of this session ended before cp started
    }
  }
  return best;
}

/** Maker of a link: its newest edit (any session), else the turn running
 *  at `seen` placed by slotByTime, else undefined (local). The fallback's
 *  leading link (start -Infinity) is placed by its edits only: its change
 *  began before anything Claude recorded, so a running turn proves
 *  nothing. */
function makerOf(l: Link, edits: TurnEdit[], seen: number, turnAtTime: (t: number) => Checkpoint | undefined): Maker | undefined {
  if (l.to > l.from) {
    const x = edits[l.to - 1]!;
    return { cp: x.cp, slot: slotOf(x.cp, x.e.call) };
  }
  if (l.start === -Infinity) return undefined;
  const cp = turnAtTime(seen);
  return cp ? { cp, slot: slotByTime(cp, seen) } : undefined;
}

/** Time of the maker's first edit in a link's range. Why not the
 *  range's first edit: a range can hold other turns' edits (no point was
 *  recorded between them), and their older times would move the link's
 *  group ahead of work it builds on. */
function firstOwnEdit(l: Link, edits: TurnEdit[]): number | undefined {
  if (!l.maker) return undefined;
  const own = slotKey(l.maker.slot);
  for (let i = l.from; i < l.to; i++) {
    const x = edits[i]!;
    if (x.cp === l.maker.cp && slotKey(slotOf(x.cp, x.e.call)) === own) return x.e.call.time;
  }
  return undefined;
}

/** Group key of a link: its maker's session, turn and slot (gone links:
 *  'g|' in front); local links: 'local' (chain start) or 'cur' (at the
 *  disk). Why: links are merged and ordered per group before the groups
 *  exist. */
function groupKey(l: Link): string {
  return l.maker ? `${l.gone ? 'g|' : ''}${l.maker.cp.sessionId}|${l.maker.cp.messageId}|${slotKey(l.maker.slot)}`
    : l.end === Infinity ? 'cur' : 'local';
}

/** Per file: a local link in the middle (not first, not at the disk)
 *  merges into the previous link, which keeps its maker; a group that
 *  comes back to the file takes the links in between, so each group has
 *  one row per file (two rows of one file in one group would be
 *  ambiguous). Links that came to no change are dropped. */
function mergeRepeats(links: Link[]): Link[] {
  const out: Link[] = [];
  for (const [i, l] of links.entries()) {
    const middleLocal = !l.maker && i > 0 && l.end !== Infinity;
    const k = middleLocal ? out.length - 1 : lastIndex(out, (x) => groupKey(x) === groupKey(l));
    if (k < 0) {
      out.push({ ...l });
      continue;
    }
    const into = out[k]!, between = out.slice(k);
    out.length = k;
    out.push({ ...into, right: l.right, end: l.end, to: l.to, warn: [...between, l].some((x) => x.warn), t: Math.min(into.t, l.t) });
  }
  return out.filter((l) => l.left.blob !== l.right.blob);
}

/** Staging simulator over the chains. Per path, the chain position the
 *  index is at: the next link to stage (links before it are staged),
 *  chain length when all are, -1 when the index holds none of the
 *  chain's states (nothing there can be staged cleanly). Why: the order
 *  and the marks both ask "can this group be staged whole now?". */
class Stager {
  private at = new Map<string, number>();

  constructor(chains: Map<string, Link[]>, indexOf: (p: string) => string) {
    for (const [p, links] of chains) {
      const idx = indexOf(p);
      this.at.set(p, links.at(-1)!.right.blob === idx ? links.length : lastIndex(links, (l) => l.left.blob === idx));
    }
  }

  /** Can link `k` of `p` be staged now (or is it staged already)? */
  ready(p: string, k: number): boolean {
    const a = this.at.get(p) ?? -1;
    return a >= 0 && k <= a;
  }

  /** Stage link `k` of `p`; links before it come along (a pick offers
   *  them as its needs). */
  apply(p: string, k: number): void {
    const a = this.at.get(p) ?? -1;
    if (a >= 0) this.at.set(p, Math.max(a, k + 1));
  }
}

/** Where each group's links sit: path and chain index. */
type Members = Map<string, { p: string; k: number; l: Link }[]>;

/** Group key → its links' places in the chains. */
function membersOf(chains: Map<string, Link[]>): Members {
  const m: Members = new Map();
  for (const [p, links] of chains) {
    links.forEach((l, k) => {
      const key = groupKey(l);
      let list = m.get(key);
      if (!list) m.set(key, (list = []));
      list.push({ p, k, l });
    });
  }
  return m;
}

/** G2: the staging order of the groups, as positions by group key.
 *  Simulates picking top-down; at each step the next group is:
 *   1. one that can be staged whole now, with the earliest first change
 *      (Local changes first: its change predates Claude's)
 *   2. else, per group, its changes in time order are cut before the
 *      first one that cannot be staged now; the group whose kept part
 *      ends earliest comes next (none kept: its first change counts, so
 *      the order stays mostly chronological), ties by first change
 *  The worktree's Current ('cur') is always last. */
function orderGroups(chains: Map<string, Link[]>, indexOf: (p: string) => string): Map<string, number> {
  const members = membersOf(chains);
  const st = new Stager(chains, indexOf);
  const first = (g: string) => (g === 'local' ? -Infinity : Math.min(...members.get(g)!.map((m) => m.l.t)));
  const left = new Set([...members.keys()].filter((g) => g !== 'cur'));
  const order: string[] = [];
  while (left.size) {
    const all = [...left];
    const whole = all.filter((g) => members.get(g)!.every((m) => st.ready(m.p, m.k)));
    let next: string;
    if (whole.length) next = whole.reduce((a, b) => (first(b) < first(a) ? b : a));
    else {
      const keptEnd = (g: string) => {
        let end = first(g);
        for (const m of [...members.get(g)!].sort((a, b) => a.l.t - b.l.t)) {
          if (!st.ready(m.p, m.k)) break;
          end = m.l.t;
        }
        return end;
      };
      const ends = new Map(all.map((g) => [g, keptEnd(g)]));
      next = all.reduce((a, b) => (ends.get(b)! < ends.get(a)! || (ends.get(b) === ends.get(a) && first(b) < first(a)) ? b : a));
    }
    order.push(next);
    left.delete(next);
    for (const m of members.get(next)!) st.apply(m.p, m.k);
  }
  order.push('cur');
  return new Map(order.map((g, i) => [g, i]));
}

/** Marks the rows whose change conflicts with the index, and their
 *  groups: exactly what picking that group alone would stage as a
 *  conflict. A pick merges each group's own change into the index as a
 *  diff (pick.ts), and a group has one row per file (mergeRepeats), so one
 *  merge per row answers it. Current is not marked: it is still being
 *  edited, and its disk side would cost a merge on every edit. Gone groups
 *  are marked when built (same test). */
async function markConflicts(chains: Map<string, Link[]>, rows: Rows, fits: (p: string, l: Link) => Promise<boolean>): Promise<void> {
  const clash = new Map<Group, string[]>();
  await Promise.all([...chains].flatMap(([p, links]) => links.map(async (l) => {
    const r = rows.get(l);
    if (!r || r.g.kind === 'current' || await fits(p, l)) return;
    r.f.warn = true;
    let list = clash.get(r.g);
    if (!list) clash.set(r.g, (list = []));
    list.push(p);
  })));
  for (const [g, paths] of clash) {
    g.warn = true;
    g.tooltip += `\n\nConflicts with the staged content: ${paths.sort().join(', ')}.`;
  }
}

/** Groups a container (or a whole worktree) picks: every group under
 *  `items` but gone ones and commits (view.ts stepsOf, the same rule). */
function pickedGroups(items: Item[]): Group[] {
  return items.flatMap((it) => ('children' in it ? pickedGroups(it.children) : it.kind !== 'gone' && it.kind !== 'commit' ? [it] : []));
}

/** Files where picking `groups` as one unit conflicts with the index,
 *  sorted. Mirrors pick.ts (planStage `alone`, prepareStage): per file the
 *  groups' links in chain order, cut into runs of neighbours; runs whose
 *  end (or a later link) the index holds are left out; the others merge
 *  onto the index in turn, each onto the last result. `clash(p, runs)`
 *  does the merging. */
async function unitClash(groups: Group[], chains: Map<string, Link[]>, rows: Rows, indexOf: (p: string) => string,
  clash: (p: string, runs: [State, State][]) => Promise<boolean>): Promise<string[]> {
  const set = new Set(groups);
  const out: string[] = [];
  await Promise.all([...chains].map(async ([p, links]) => {
    const has = (l: Link) => set.has(rows.get(l)?.g as Group);
    const index = indexOf(p);
    const runs: [State, State][] = [];
    for (let k = 0; k < links.length; k++) {
      if (!has(links[k]!)) continue;
      let e = k;
      while (e + 1 < links.length && has(links[e + 1]!)) e++;
      if (!links.slice(e).some((l) => l.right.blob === index)) runs.push([links[k]!.left, links[e]!.right]);
      k = e;
    }
    if (runs.length && await clash(p, runs)) out.push(p);
  }));
  return out.sort();
}

/** Unit marks (see markConflicts for groups): every container under
 *  `items` is marked when picking it as one unit conflicts (unitClash),
 *  whatever its children say; the tooltip names the files. */
async function markUnits(items: Item[], unit: (groups: Group[]) => Promise<string[]>): Promise<void> {
  await Promise.all(items.map(async (it) => {
    if (!('children' in it)) return;
    await markUnits(it.children, unit);
    const paths = await unit(pickedGroups(it.children));
    it.warn = paths.length > 0;
    if (paths.length) it.tooltip += `\n\nPicking it conflicts with the staged content: ${paths.join(', ')}.`;
  }));
}

/** Inputs of fileChain shared by every file of one build. */
interface ChainCtx {
  checkpoints: Map<string, Checkpoint[]>;
  states: StateStore;
  merge: MergeQ;
  distance: (a: State, b: State) => Promise<number>;
  turnAtTime: (t: number) => Checkpoint | undefined;
}

/** One file's chain, cut and attributed (see Chains); merging and
 *  ordering need every file's links, so the caller does them. `base` undefined: no
 *  baseline (outside), the chain starts at its last point before `since`.
 *  `disk`: the file's state now and its change time, or undefined to end
 *  at the last record. `undoes`, `committed`: see fallbackCut (only asked
 *  with a baseline). `goneSince`: gone links that ended earlier are left
 *  out (Infinity: none, see Gone). */
async function fileChain(abs: string, edits: TurnEdit[], ctx: ChainCtx, opt: {
  base: State | undefined; since: number; disk: { state: State; time: number } | undefined;
  undoes: (p: State) => Promise<boolean>;
  committed: () => Promise<Set<string>>;
  goneSince: number;
}): Promise<{ links: Link[]; gone: Link[] }> {
  // --- Cheap points (turn starts, disk) and the provisional cut ---
  const cheap = await startPoints(abs, ctx.checkpoints, edits);
  if (opt.disk) cheap.push({ time: Infinity, pos: edits.length, state: opt.disk.state });
  const sorted = collapse(cheap);
  let from = 0;
  if (opt.base) {
    // Gone links need the boundaries back to the window's start: from the
    // last point before it (its link may end inside the window).
    const j = sorted.map((p) => p.state.blob).lastIndexOf(opt.base.blob);
    if (j >= 0) {
      const k = opt.goneSince < Infinity ? lastIndex(sorted.slice(0, j), (p) => p.time < opt.goneSince) : j;
      from = sorted[Math.max(0, k)]!.pos;
    }
  } else {
    const j = lastIndex(sorted, (p) => p.time < opt.since);
    if (j >= 0) from = sorted[j]!.pos;
  }

  // --- Boundaries after it, then the cut ---
  let points = collapse([...cheap, ...await boundaryPoints(abs, edits, from, ctx.states)]);
  let links: Link[];
  let before: Link[] = [];   // links up to an exact cut, for gone links
  const j = opt.base ? points.map((p) => p.state.blob).lastIndexOf(opt.base.blob) : -1;
  if (!opt.base) {
    const k = lastIndex(points, (p) => p.time < opt.since);
    links = linksOf(abs, points.slice(Math.max(0, k)));
  } else {
    if (j >= 0) {
      links = linksOf(abs, points.slice(j));
      if (j > 0 && opt.disk && opt.goneSince < Infinity) before = linksOf(abs, points.slice(0, j + 1));
    } else if (points.length) links = await fallbackCut(abs, points, opt.base, ctx.merge, opt.undoes, ctx.distance, opt.committed);
    else links = [];
  }

  // --- Makers: the disk link by the file's change time ---
  for (const l of [...links, ...before]) {
    const seen = l.end === Infinity ? opt.disk!.time : l.end - 1;
    l.maker = makerOf(l, edits, seen, ctx.turnAtTime);
    l.t = firstOwnEdit(l, edits) ?? (l.start === -Infinity ? -Infinity : seen);
  }

  // --- Gone links (see Gone) ---
  const gone = before.length ? await goneLinks(before, points, j, opt.base!, opt.disk!.state, opt.goneSince, ctx.merge, opt.committed) : [];
  return { links, gone };
}

/** The labeled call that changed the most files among `calls` (ties: the
 *  newest). Why: names work that holds several actions by its biggest one. */
function biggest(cp: Checkpoint, calls: Call[]): Call | undefined {
  const files = new Map<string, Set<string>>();
  for (const e of cp.edits) {
    let f = files.get(e.call.id);
    if (!f) files.set(e.call.id, (f = new Set()));
    f.add(e.abs);
  }
  let best: Call | undefined, n = -1;
  for (const c of calls) {
    const k = files.get(c.id)?.size ?? 0;
    if (c.label && k >= n) [best, n] = [c, k];
  }
  return best;
}

/** Name of a run of plain edits: its files, in edit order ("Edit a.ts,
 *  b.ts +2"; "Write" when every edit wrote whole files). Why: each such
 *  call changes one file, so the run's files say more than any one call. */
function runLabel(ed: FileEdit[]): string {
  const names = [...new Set(ed.map((e) => path.basename(e.abs)))];
  const verb = ed.every((e) => e.how === 'write') ? 'Write' : 'Edit';
  return `${verb} ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` +${names.length - 3}` : ''}`;
}

/** Name and tooltip of a slot's group. Label: the running task's
 *  activeForm (for Current); a described shell command; a run's files;
 *  else the unit's own name (agent description, task subject, notice
 *  summary), else its action that changed the most files, else the
 *  prompt, else "Checkpoint" ("Current" for the running slot). A run is
 *  named by the shown `files` it edited only: a file placed by time is
 *  not named after a run that never touched it. The tooltip names the
 *  unit and lists the group's actions. */
function slotText(slot: Slot, cp: Checkpoint, files: Set<string>, current: boolean, who: string): { label: string; tooltip: string } {
  const u = slot.unit;
  const mine = (c: Call) => c.unit === u.key && c.group === slot.group;
  const ed = cp.edits.filter((e) => mine(e.call) && files.has(e.abs));
  const acts = cp.actions.filter(mine);
  const own = slot.group.startsWith('b:') ? acts[0]?.label : slot.group.startsWith('r:') && ed.length ? runLabel(ed) : '';
  const label = (current && u.kind === 'task' && u.active) || own || u.label
    || biggest(cp, cp.actions.filter((c) => c.unit === u.key))?.label || cp.prompt || (current ? 'Current' : 'Checkpoint');
  const lines = [label];
  if (u.kind !== 'main' && u.label !== label) lines.push(`Part of: ${u.label}`);
  if (u.detail && u.detail !== label) lines.push(u.detail);
  if (acts.length) lines.push('', 'Actions:', ...acts.slice(-8).reverse().map((a) => `• ${a.label} (${clock(a.time)})`));
  lines.push('', `Prompt: ${cp.prompt || '(none)'}`, `Session: ${who} (${cp.sessionId})`, `Checkpoint: ${cp.messageId} (${new Date(cp.time).toLocaleString()})`);
  if (current) lines.push('Click to keep the focus on the newest work.');
  return { label, tooltip: lines.join('\n') };
}

/** Links → items of one session, in staging order (`pos`: position of a
 *  link's group, see orderGroups; a container sorts by its first group).
 *  One group per (turn, slot); the
 *  newest slot of the session's last turn (slot of its newest call) is
 *  Current, id cur:<root>:<session>. Gone links form their own groups (id
 *  g:…), after the live ones of their turn (see arrange). Levels, each only
 *  where it makes 2 or more groups (R2):
 *   - unit: in a turn with 2 or more units, a container per named unit
 *     with 2 or more groups (main's groups stay loose: it has no name)
 *   - message: when the groups come from 2 or more turns, a container per
 *     turn, labeled with its prompt */
function sessionItems(root: string, sessionId: string, links: Link[], lastCp: Checkpoint | undefined, who: string, rows: Rows,
  pos: (l: Link) => number): Item[] {
  // --- Links by turn, unit, group (every link here has a maker) ---
  // Group keys of gone links get GONE in front: live and gone work of one
  // slot are different groups.
  const GONE = 'g|';
  const byTurn = new Map<Checkpoint, Map<string, Map<string, Link[]>>>();
  for (const s of links) {
    const { cp, slot } = s.maker!;
    let units = byTurn.get(cp);
    if (!units) byTurn.set(cp, (units = new Map()));
    let groups = units.get(slot.unit.key);
    if (!groups) units.set(slot.unit.key, (groups = new Map()));
    const key = s.gone ? GONE + slot.group : slot.group;
    let l = groups.get(key);
    if (!l) groups.set(key, (l = []));
    l.push(s);
  }

  // --- Groups, then unit containers ---
  const minPos = (ls: Link[]) => Math.min(...ls.map(pos));
  const unitPos = (units: Map<string, Map<string, Link[]>>, uk: string) => minPos([...units.get(uk)!.values()].flat());
  const turnPos = (cp: Checkpoint) => Math.min(...[...byTurn.get(cp)!.keys()].map((uk) => unitPos(byTurn.get(cp)!, uk)));
  const turns = [...byTurn.keys()].sort((a, b) => turnPos(a) - turnPos(b));
  const turnItems = turns.map((cp): Item[] => {
    const units = byTurn.get(cp)!;
    const lastSlot = cp === lastCp ? slotKey(slotOf(cp, cp.last)) : '';
    return [...units.keys()].sort((a, b) => unitPos(units, a) - unitPos(units, b)).flatMap((uk): Item[] => {
      const unit = unitOf(cp, uk), groups = units.get(uk)!;
      const items = [...groups.keys()].sort((a, b) => minPos(groups.get(a)!) - minPos(groups.get(b)!)).map((key): Group => {
        const list = groups.get(key)!, gone = key.startsWith(GONE), g = gone ? key.slice(GONE.length) : key, slot = { unit, group: g };
        const current = !gone && slotKey(slot) === lastSlot;
        const t = slotText(slot, cp, new Set(list.map((s) => s.abs)), current, who);
        return rowsOf(root, list, rows, {
          id: current ? `cur:${root}:${sessionId}` : `${gone ? 'g' : 's'}:${root}:${sessionId}:${cp.messageId}:${uk}:${g}`,
          kind: current ? 'current' : gone ? 'gone' : 'step',
          label: t.label,
          description: (gone ? 'gone · ' : '') + clock(current ? Math.max(...list.map((s) => Math.min(s.end, Date.now()))) : cp.time),
          tooltip: gone ? `${t.tooltip}\n\nGone: no longer on disk, and never committed. Restore it from the context menu (staged, and written to disk).` : t.tooltip,
          time: Math.max(...list.map((s) => Math.min(s.end, Date.now()))),
        });
      });
      if (units.size < 2 || unit.kind === 'main' || items.length < 2) return items;
      return [{
        kind: 'unit', id: `u:${root}:${sessionId}:${cp.messageId}:${uk}`, sessionId,
        label: unit.label || 'Work', description: '',
        tooltip: [unit.label, unit.detail, unit.kind === 'agent' ? 'Subagent' : unit.kind === 'task' ? 'Task' : ''].filter((x) => x).join('\n'),
        children: items,
      }];
    });
  });

  // --- Message level ---
  if (turns.length < 2) return turnItems.flat();
  return turns.map((cp, i): Container => ({
    kind: 'message',
    id: `m:${root}:${sessionId}:${cp.messageId}`,
    sessionId,
    label: cp.prompt || 'Message',
    description: clock(cp.time),
    tooltip: `${cp.prompt || '(no prompt text)'}\n\nSession: ${who} (${sessionId})\nPrompt: ${new Date(cp.time).toLocaleString()}`,
    children: turnItems[i]!,
  }));
}

/** Session level (R2): a container per session only when 2 or more
 *  sessions have items; else their items stay flat. */
function sessionLevel(root: string, perSession: Map<string, Item[]>, agents: Agent[], label: (sessionId: string) => string): Item[] {
  const withItems = [...perSession].filter(([, items]) => items.length);
  if (withItems.length < 2) return withItems.flatMap(([, items]) => items);
  return withItems.map(([sid, items]): Container => {
    const a = agents.find((x) => x.kind === 'session' && x.sessionId === sid);
    const state = a?.busy ? 'busy' : a?.live ? 'idle' : '';
    const name = label(sid);
    return {
      kind: 'session', id: `ss:${root}:${sid}`, sessionId: sid,
      label: name,
      description: a?.busy ? '● busy' : a?.live ? '○ idle' : '',
      tooltip: `Session: ${name} (${sid})${state ? `\nState: ${state}` : ''}`,
      children: items,
    };
  });
}

/** R1: a session, message or unit container with one child is replaced by that
 *  child, recursively. Like compact folders in the explorer, the hidden
 *  container's name goes in front of the child's (shortened, see
 *  PREFIX_MAX) and the outermost one's kind gives the row's icon; its tooltip is appended to the child's, and a hidden
 *  session's state joins the child's description. Empty containers are
 *  dropped. Sections (worktree, outside) are
 *  not items, so they always stay. */
export function tidy(items: Item[]): Item[] {
  return items.flatMap((it): Item[] => {
    if (!('children' in it)) return [it];
    const children = tidy(it.children);
    if (children.length === 0) return [];
    if (children.length > 1) return [{ ...it, children }];
    // In place, not a copy: rows and chains refer to the group objects.
    const only = children[0]!;
    only.prefix = [short(it.label), only.prefix].filter((x) => x).join(' / ');
    // Inner levels are tidied first, so the outermost container is set last.
    only.topKind = it.kind;
    only.tooltip = `${only.tooltip}\n\n${it.tooltip}`;
    if (it.kind === 'session' && it.description) only.description = [it.description, only.description].filter((x) => x).join(' · ');
    return [only];
  });
}

/** Link → its group and file row, for the chains (see Chains). */
type Rows = Map<Link, { g: Group; f: FileChange }>;

/** A group of `links`: rows made, warn set, and each link's row recorded
 *  in `rows`. Why: the one place where links become rows, so every group
 *  kind shows and records them alike. */
function rowsOf(root: string, links: Link[], rows: Rows, g: Omit<Group, 'files' | 'warn'>): Group {
  const pairs = links.map((l) => [l, fileOf(root, l)] as const);
  const group: Group = { ...g, warn: links.some((l) => l.warn), files: sortFiles(pairs.map(([, f]) => f)) };
  for (const [l, f] of pairs) rows.set(l, { g: group, f });
  return group;
}

/** The worktree's Current: local links at the chains' ends (edits made
 *  outside Claude). */
function currentGroup(root: string, links: Link[], rows: Rows): Group {
  return rowsOf(root, links, rows, {
    id: `cur:${root}`,
    kind: 'current',
    label: 'Current',
    description: '',
    tooltip: 'Local work no Claude session made.\nClick to keep the focus on the newest work.',
    time: Date.now(),
  });
}

/** "Local changes": local links at the chains' starts, i.e. differences
 *  between the baseline and the state Claude found (see Cut). Picking it
 *  first keeps every later pick clean. */
function localGroup(root: string, links: Link[], rows: Rows): Group {
  return rowsOf(root, links, rows, {
    id: `l:${root}`,
    kind: 'local',
    label: 'Local changes',
    description: '',
    tooltip: 'Changes between the staged or committed state and the state Claude started from.'
      + (links.some((l) => l.warn) ? '\nMarked files: picking them would undo staged or committed content.' : ''),
    time: Math.max(...links.map((l) => l.end)),
  });
}

/** Where one side of a diff comes from. */
export type Side =
  | { k: 'git'; obj: string; path: string }   // blob `rev:path` or blob id; path names the URI
  | { k: 'backup'; file: string }             // checkpoint backup file, or a stored state (caching on)
  | { k: 'state'; ref: StateRef }             // rebuilt on open (caching off)
  | { k: 'disk' }                             // the real file (editable)
  | { k: 'patched'; cwd: string; blob: string; patches: Patch[] }   // index blob `blob` of repo `cwd` with History patches applied in order
  | { k: 'patch'; patch: Patch; headers: string[] }             // a History patch as text (it fits no content)
  | { k: 'none' };                            // file absent on this side

export interface FileChange {
  path: string;           // relative to the group's root (a worktree, or OUTSIDE_ROOT)
  status: FileStatus;
  left: Side;
  right: Side;
  leftBlob?: string;      // chain links only (steps, Current, local): blob ids, '' = absent
  rightBlob?: string;
  warn?: boolean;         // would cause problems when picked (see Chains); history: the patch fits no index content
  patch?: Patch;          // history rows: the turn's recorded change (history.ts), what Cherry-Pick applies
}

export type GroupKind = 'commit' | 'step' | 'current' | 'local' | 'gone' | 'history';

export interface Group {
  id: string;             // stable: c:<wt>:<sha> | s|g:<root>:<session>:<msg>:<unit>:<group> | cur:<root>[:<session>] | l:<root>
  kind: GroupKind;
  sha?: string;           // commits only
  prefix?: string;        // names of hidden containers, outer first (see tidy)
  topKind?: Container['kind']; // outermost hidden container, for the row's icon (see tidy)
  label: string;          // commit subject | action group name | Current's name
  description: string;    // time (commit, step, Current of a session) | ''
  tooltip: string;
  time: number;
  warn?: boolean;         // some file would cause problems when picked
  folded?: boolean;       // history only: the turn owns no chain group (its work sits in later groups' rows)
  clean?: boolean;        // history only: every row applies to the index alone (green)
  old?: boolean;          // history only: warned, and made before HEAD's commit (faded, see history.ts)
  files: FileChange[];
}

/** Per path of one worktree: the groups changing it, in chain order, each
 *  with its row of that file. Why: a same-worktree pick checks which
 *  earlier links a pick builds on (pick.ts, planStage). */
export type Chains = Map<string, { g: Group; f: FileChange }[]>;

/** A session, message or unit container. */
export interface Container {
  kind: 'session' | 'message' | 'unit' | 'history';
  id: string;             // ss:<root>:<session> | m:<root>:<session>:<msg> | u:<root>:<session>:<msg>:<unit> | History: hs:<root>, hss:<root>:<session>
  sessionId: string;
  label: string;          // state mark and session name | prompt line | unit name
  description: string;    // session state | prompt time | ''
  prefix?: string;        // names of hidden containers, outer first (see tidy)
  topKind?: Container['kind']; // outermost hidden container, for the row's icon (see tidy)
  tooltip: string;
  warn?: boolean;         // picking it as one unit conflicts (see markUnits)
  children: Item[];
}

export type Item = Group | Container;

export interface WorktreeModel {
  info: WorktreeInfo;
  agents: Agent[];
  items: Item[];              // commits, local prefix, then Claude work (tidied)
  current: Group;             // local work at the chains' ends; may have no files
  chains: Chains;             // every chain link shown (not commits)
  warn: boolean;              // picking all its work as one unit conflicts with its index (see markUnits)
  history: Container | undefined;   // History section (history.ts); undefined when off or empty
  historyChains: Chains;            // per path: History rows that fit, in turn order (what a History pick builds on)
}

export interface BuildInput {
  info: WorktreeInfo;
  base: string;                       // ref of the main branch
  hideCherryPicked: boolean;          // drop commits whose patch is already on base
  hideStaged: boolean;                // staged content counts as committed
  worktreePaths: readonly string[];   // all worktrees, for path ownership
  checkpoints: Map<string, Checkpoint[]>;
  agents: Agent[];                    // active agents of this worktree
  sessionLabel: (sessionId: string) => string;
  states: StateStore;
  goneSince: number;                  // epoch ms; gone work that ended earlier is not listed (Infinity: none)
  forgotten: ReadonlySet<string>;     // goneKey()s of gone rows the user forgot
  history: boolean;                   // build the History section (turns since goneSince)
}

export interface OutsideInput {
  worktreePaths: readonly string[];
  checkpoints: Map<string, Checkpoint[]>;
  agents: Agent[];                    // active agents of all worktrees
  since: number;                      // epoch ms; steps that ended earlier are not listed
  sessionLabel: (sessionId: string) => string;
  states: StateStore;
}

/** Key of a gone row, for forgetting it: worktree, path and both blob ids.
 *  Why blobs, not the group id: later gone work of the same group still
 *  shows. */
export function goneKey(root: string, p: string, left: string, right: string): string {
  return [root, p, left, right].join('\0');
}

/** Outside files are listed relative to this root, i.e. by absolute path. */
export const OUTSIDE_ROOT = '/';

const NONE: Side = { k: 'none' };

/** Content of a state, for merge questions. `abs`: the file, for disk
 *  sides. Throws when a side cannot be loaded. */
async function stateContent(abs: string, wt: string, st: State, states: StateStore): Promise<Buffer> {
  const s = st.side;
  switch (s.k) {
    case 'none': return Buffer.alloc(0);
    case 'git': return show(wt, s.obj);
    case 'backup': return fs.readFile(s.file);
    case 'disk': return fs.readFile(abs);
    case 'state': {
      const c = await states.load(s.ref);
      if (c === undefined) throw new Error('unloadable state');
      return c ?? Buffer.alloc(0);
    }
    case 'patched': case 'patch': throw new Error('history side');   // History rows are not chain states
  }
}

/** Lines that differ between two texts, as multisets (order ignored).
 *  Why: a cheap closeness measure to find the fork of a chain; no diff
 *  algorithm is needed to rank candidates. */
function lineDistance(a: Buffer, b: Buffer): number {
  const count = new Map<string, number>();
  for (const l of a.toString('utf8').split('\n')) count.set(l, (count.get(l) ?? 0) + 1);
  for (const l of b.toString('utf8').split('\n')) count.set(l, (count.get(l) ?? 0) - 1);
  let n = 0;
  for (const c of count.values()) n += Math.abs(c);
  return n;
}

/** lineDistance answers by blob pair; bounded like mergeCache. */
const distanceCache = new Map<string, number>();

/** pathVersions answers by HEAD and path. Why: asked on every refresh for
 *  each fallback chain, and a commit's history never changes. Cleared when
 *  full, so memory stays bounded by the cap. */
const versionCache = new Map<string, Promise<Set<string>>>();
const VERSION_CACHE_MAX = 4096;

/** Cached pathVersions (see versionCache). */
function committedVersions(wt: string, head: string, p: string): Promise<Set<string>> {
  if (!head) return Promise.resolve(new Set());
  const key = `${head}\0${p}`;
  let r = versionCache.get(key);
  if (!r) {
    if (versionCache.size >= VERSION_CACHE_MAX) versionCache.clear();
    versionCache.set(key, r = pathVersions(wt, head, p));
  }
  return r;
}

/** Commit time of `head` in epoch ms (0 = unknown), cached by sha. Why:
 *  History fades misfit turns made before it (history.ts). */
const headTimes = new Map<string, number>();
async function headTime(wt: string, head: string): Promise<number> {
  if (!head) return 0;
  let t = headTimes.get(head);
  if (t === undefined) {
    t = Number((await git(wt, ['log', '-1', '--format=%ct', head]).catch(() => '0')).trim()) * 1000 || 0;
    if (headTimes.size > 256) headTimes.clear();
    headTimes.set(head, t);
  }
  return t;
}

/** Merge answers by blob triple. Why: states never change, and the
 *  fallback cut and gone links ask again on every refresh. Gone links ask
 *  with the disk as one side, so every edit of such a file adds triples:
 *  cleared when full, like versionCache. */
const mergeCache = new Map<string, 'contained' | 'clean' | 'conflict'>();
const MERGE_CACHE_MAX = 16384;

/** Merge each chain (mergeRepeats), order the groups (orderGroups), and
 *  sort the links into buckets: per session in order of its first group,
 *  local links at the start of a chain, local links at the disk. `gone`
 *  (merged already, every link has a maker) comes after every chain
 *  group, oldest first: it takes no part in staging order. */
function arrange(chains: Map<string, Link[]>, gone: Link[], indexOf: (p: string) => string): {
  perSession: Map<string, Link[]>; local: Link[]; current: Link[]; pos: (l: Link) => number;
} {
  for (const [p, links] of chains) {
    const kept = mergeRepeats(links);
    if (kept.length) chains.set(p, kept);
    else chains.delete(p);
  }
  const order = orderGroups(chains, indexOf);
  const goneAt = new Map([...gone].sort((a, b) => a.t - b.t).map((l, i) => [l, order.size + i]));
  const pos = (l: Link) => (l.gone ? goneAt.get(l) : order.get(groupKey(l))) ?? Infinity;
  const all = [...chains.values(), gone].flat().sort((a, b) => pos(a) - pos(b));
  const perSession = new Map<string, Link[]>();
  const local: Link[] = [], current: Link[] = [];
  for (const l of all) {
    if (!l.maker) (l.end === Infinity ? current : local).push(l);
    else {
      const sid = l.maker.cp.sessionId;
      let list = perSession.get(sid);
      if (!list) perSession.set(sid, (list = []));
      list.push(l);
    }
  }
  return { perSession, local, current, pos };
}

/** Build one worktree's model. See the rules at each section. */
export async function buildWorktree(inp: BuildInput): Promise<WorktreeModel> {
  const { info, states } = inp;
  const wt = info.path;

  // --- Git state: unmerged commits, dirty files ---
  const [commits, dirty] = await Promise.all([
    unmergedCommits(wt, inp.base, info.head, inp.hideCherryPicked).catch(() => [] as CommitInfo[]),
    dirtyFiles(wt).catch(() => new Map<string, DirtyFile>()),
  ]);

  // --- Files: tracked or edited by any session here, plus dirty ones ---
  const own = (abs: string) => ownerOf(abs, inp.worktreePaths) === wt;
  const edits = editsByFile(inp.checkpoints, own);
  const absSet = new Set(edits.keys());
  for (const cps of inp.checkpoints.values()) for (const cp of cps) for (const abs of cp.before.keys()) if (own(abs)) absSet.add(abs);
  for (const p of dirty.keys()) absSet.add(path.join(wt, p));
  const paths = [...absSet].map((abs) => rel(wt, abs)).sort();

  // --- HEAD blobs and ignore state of paths git status did not report ---
  // Ignored files are dropped altogether.
  const missing = paths.filter((p) => !dirty.has(p));
  const heads = missing.length ? await headBlobs(wt, missing) : new Map<string, string>();
  const notInHead = missing.filter((p) => !heads.has(p));
  const ignored = notInHead.length ? await ignoredPaths(wt, notInHead) : new Set<string>();
  // The baseline: HEAD's blob, or the index's with hideStaged. A path git
  // status did not report has index == HEAD. Git sides name blob ids, not
  // "HEAD:path" or ":path": VS Code caches virtual documents by URI, so a
  // symbolic name would keep showing old content after a commit or `git add`.
  const gitState = (p: string, blob: string): State => ({ side: blob ? { k: 'git', obj: blob, path: p } : NONE, blob });
  const headOf = (p: string) => dirty.get(p)?.headBlob ?? heads.get(p) ?? '';
  const baseOf = (p: string) => {
    const d = dirty.get(p);
    return d ? (inp.hideStaged ? d.indexBlob : d.headBlob) : heads.get(p) ?? '';
  };

  // --- Chains (see Chains) ---
  // Shortcuts first (no git call): ours at the change's end holds it;
  // ours at its start takes it cleanly.
  const merge = async (abs: string, ours: State, left: State, right: State): Promise<'contained' | 'clean' | 'conflict'> => {
    if (ours.blob === right.blob) return 'contained';
    if (ours.blob === left.blob) return 'clean';
    const key = `${ours.blob}|${left.blob}|${right.blob}`;
    let r = mergeCache.get(key);
    if (!r) {
      try {
        const [o, l, t] = await Promise.all([ours, left, right].map((s) => stateContent(abs, wt, s, states)));
        r = await mergeCheck(wt, o!, l!, t!);
        if (mergeCache.size >= MERGE_CACHE_MAX) mergeCache.clear();
        mergeCache.set(key, r);
      } catch {
        return 'clean';   // unknown: neither dropped nor marked
      }
    }
    return r;
  };
  const distance = async (abs: string, a: State, b: State) => {
    const key = `${a.blob}|${b.blob}`;
    let r = distanceCache.get(key);
    if (r === undefined) {
      try {
        const [x, y] = await Promise.all([a, b].map((s) => stateContent(abs, wt, s, states)));
        distanceCache.set(key, r = lineDistance(x!, y!));
      } catch {
        return Infinity;   // unloadable: never the fork
      }
    }
    return r;
  };
  const sStates = sessionStates(inp.agents);
  const chains = new Map<string, Link[]>();
  const none = { links: [] as Link[], gone: [] as Link[] };
  const built = await Promise.all(paths.map(async (p) => {
    if (ignored.has(p)) return none;
    const abs = path.join(wt, p);
    const [now, time] = await Promise.all([hashFile(abs), changeTime(abs)]);
    if (now === undefined) return none;
    const ctx: ChainCtx = {
      checkpoints: inp.checkpoints, states,
      merge: (o, l, r) => merge(abs, o, l, r),
      distance: (a, b) => distance(abs, a, b),
      turnAtTime: (t) => spansAt(t, inp.checkpoints, sStates),
    };
    // The local link undoes staged content when the state Claude found
    // lacks the staged change (HEAD → index). Without staged content the
    // difference is local work done before Claude's edits: not marked.
    const head = headOf(p), base = baseOf(p);
    const undoes = async (found: State) => inp.hideStaged && head !== base
      && await merge(abs, found, gitState(p, head), gitState(p, base)) !== 'contained';
    return fileChain(abs, edits.get(abs) ?? [], ctx, {
      base: gitState(p, base), since: -Infinity,
      disk: { state: { side: now ? { k: 'disk' } : NONE, blob: now }, time: time ?? Date.now() },
      undoes,
      committed: () => committedVersions(wt, info.head, p),
      goneSince: inp.goneSince,
    });
  }));
  paths.forEach((p, i) => { if (built[i]!.links.length) chains.set(p, built[i]!.links); });

  // The index, for the staging simulation and marks: with hideStaged off
  // the chains start at HEAD, while staging goes on from the index.
  const indexOf = (p: string) => dirty.get(p)?.indexBlob ?? heads.get(p) ?? '';
  const fits = async (p: string, l: Link) => await merge(path.join(wt, p), gitState(p, indexOf(p)), l.left, l.right) !== 'conflict';

  // --- Gone links: one row per group and file, forgotten rows dropped,
  // marked when restoring would conflict with the index ---
  const gone = (await Promise.all(paths.map(async (p, i) => {
    const kept = mergeRepeats(built[i]!.gone).filter((l) => !inp.forgotten.has(goneKey(wt, p, l.left.blob, l.right.blob)));
    await Promise.all(kept.map(async (l) => { l.warn = !await fits(p, l); }));
    return kept;
  }))).flat();

  // --- Groups in staging order (G2): Local changes, Claude's work, Current ---
  const { perSession, local, current: curLinks, pos } = arrange(chains, gone, indexOf);
  const rows: Rows = new Map();
  // Current only while the session works (an idle session's last group is
  // finished, so it is an ordinary step).
  const busy = busySessions(inp.agents);
  const items = new Map<string, Item[]>();
  for (const [sid, links] of perSession) {
    const lastCp = busy.has(sid) ? inp.checkpoints.get(sid)?.at(-1) : undefined;
    items.set(sid, sessionItems(wt, sid, links, lastCp, inp.sessionLabel(sid), rows, pos));
  }
  const work = tidy(sessionLevel(wt, items, inp.agents, inp.sessionLabel));
  const localItems = local.length ? [localGroup(wt, local, rows)] : [];
  const current = currentGroup(wt, curLinks, rows);
  await markConflicts(chains, rows, fits);

  // --- Unit marks: each container and the whole worktree as one pick ---
  // One run per file is one cached merge; more runs merge in turn, onto
  // the content so far (rare: groups of the unit with others' links
  // between them).
  const clash = async (p: string, runs: [State, State][]): Promise<boolean> => {
    const abs = path.join(wt, p), index = gitState(p, indexOf(p));
    if (runs.length === 1) return await merge(abs, index, runs[0]![0], runs[0]![1]) === 'conflict';
    try {
      let ours = await stateContent(abs, wt, index, states);
      for (const [l, r] of runs) {
        const [b, t] = await Promise.all([stateContent(abs, wt, l, states), stateContent(abs, wt, r, states)]);
        const m = await mergeText(wt, ours, b, t);
        if (m.conflict) return true;
        ours = m.out;
      }
      return false;
    } catch {
      return false;   // unloadable: unknown, not marked
    }
  };
  const unit = (groups: Group[]) => unitClash(groups, chains, rows, indexOf, clash);
  await markUnits(work, unit);
  const wtClash = await unit(pickedGroups([...localItems, ...work, current]));
  const chainRows: Chains = new Map([...chains].map(([p, links]) => [p, links.map((l) => rows.get(l)!)]));

  // --- Commits (oldest first, so the list reads down to Current) ---
  const commitGroups = commits.reverse().map((c): Group => {
    const agent = c.trailers['Claude-Agent'] ?? '';
    return {
      id: `c:${wt}:${c.sha}`,
      kind: 'commit',
      sha: c.sha,
      label: c.subject,
      description: clock(c.time),
      tooltip: `${c.subject}\n\n${c.sha}\n${new Date(c.time).toLocaleString()}${agent ? `\nAgent: ${agent}` : ''}`
        + Object.entries(c.trailers).map(([k, v]) => `\n${k}: ${v}`).join(''),
      time: c.time,
      files: sortFiles(c.changes.map((ch) => ({
        path: ch.path,
        status: ch.status,
        left: ch.status === 'A' || !c.parent ? NONE : { k: 'git', obj: `${c.parent}:${ch.oldPath ?? ch.path}`, path: ch.oldPath ?? ch.path },
        right: ch.status === 'D' ? NONE : { k: 'git', obj: `${c.sha}:${ch.path}`, path: ch.path },
      }))),
    };
  });

  // --- History (history.ts): turns judged against the index ---
  // Turns owning a chain group (gone ones included) are not folded.
  const shownTurns = new Set([...perSession.values()].flat().map((l) => `${l.maker!.cp.sessionId}|${l.maker!.cp.messageId}`));
  const history = inp.history && inp.goneSince < Infinity ? await buildHistory({
    root: wt, checkpoints: inp.checkpoints, own, ignored, indexOf,
    content: async (blob) => (blob ? show(wt, blob) : null),
    shownTurns, since: inp.goneSince, headTime: await headTime(wt, info.head), sessionLabel: inp.sessionLabel, states,
  }) : undefined;

  return {
    info, agents: inp.agents, items: [...commitGroups, ...localItems, ...work], current, chains: chainRows, warn: wtClash.length > 0,
    history: history?.section, historyChains: history?.chains ?? new Map(),
  };
}

/** Build the outside section: work of active sessions on files under no
 *  worktree. Without git nothing marks such work as done, so there is no
 *  cut: chains start at their last point before `since`. Local links (no
 *  active turn made them) are not shown. */
export async function buildOutside(inp: OutsideInput): Promise<Item[]> {
  const { states } = inp;
  const outside = (abs: string) => ownerOf(abs, inp.worktreePaths) === undefined;
  const cps = new Map(activeSessions(inp.agents).flatMap((s) => {
    const c = inp.checkpoints.get(s);
    return c ? [[s, c] as const] : [];
  }));
  const sStates = sessionStates(inp.agents);

  // --- Chains of outside files the active sessions tracked or edited ---
  const edits = editsByFile(cps, outside);
  const absSet = new Set(edits.keys());
  for (const list of cps.values()) for (const cp of list) for (const abs of cp.before.keys()) if (outside(abs)) absSet.add(abs);
  const ctx: ChainCtx = {
    checkpoints: cps, states,
    merge: async () => 'clean',   // no baseline, never asked
    distance: async () => 0,
    turnAtTime: (t) => spansAt(t, cps, sStates),
  };
  const files = [...absSet].sort();
  const built = await Promise.all(files.map(async (abs) => {
    const [now, time] = await Promise.all([hashFile(abs), changeTime(abs)]);
    return fileChain(abs, edits.get(abs) ?? [], ctx, {
      base: undefined, since: inp.since,
      disk: now === undefined ? undefined : { state: { side: now ? { k: 'disk' } : NONE, blob: now }, time: time ?? Date.now() },
      undoes: async () => false,
      committed: async () => new Set(),
      goneSince: Infinity,
    });
  }));
  const chains = new Map<string, Link[]>();
  files.forEach((abs, i) => { if (built[i]!.links.length) chains.set(abs, built[i]!.links); });

  // --- Groups per session (local links dropped) ---
  // Ordered as if staging from each chain's start; outside work cannot be
  // picked, so nothing is marked.
  const { perSession, pos } = arrange(chains, [], (p) => chains.get(p)![0]!.left.blob);
  const rows: Rows = new Map();
  const items = new Map<string, Item[]>();
  const busy = busySessions(inp.agents);
  for (const [sid, links] of perSession) {
    items.set(sid, sessionItems(OUTSIDE_ROOT, sid, links, busy.has(sid) ? cps.get(sid)?.at(-1) : undefined, inp.sessionLabel(sid), rows, pos));
  }
  return tidy(sessionLevel(OUTSIDE_ROOT, items, inp.agents, inp.sessionLabel));
}

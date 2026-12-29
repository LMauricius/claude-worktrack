// Joins git and Claude data into the displayed model:
//   Worktree → [commits…, steps…, sessions [steps…, Current]…, Current]
//   Outside  → sessions [recent steps…, Current]…
// Pure data: no vscode imports. Diff sides are descriptors; the view turns
// them into URIs.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { blobId, dirtyFiles, headBlobs, headTime, ignoredPaths, unmergedCommits } from './git';
import type { CommitInfo, DirtyFile, FileStatus, WorktreeInfo } from './git';
import { ownerOf } from './claude';
import type { Agent, Backup, Checkpoint, PromptSource } from './claude';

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

/** Content of a checkpoint backup as a blob id ('' = file absent). */
function hashBackup(b: Backup): Promise<string | undefined> {
  return b.file ? hashFile(b.file) : Promise.resolve('');
}

/** Worktree-relative path with forward slashes. */
function rel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

/** Sort by path, like the SCM view. */
function sortFiles(files: FileChange[]): FileChange[] {
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** "14:05" for today, else "27 Dec 14:05". Why: absolute times keep the
 *  label stable between refreshes (relative ones would redraw every item). */
function clock(ms: number): string {
  const d = new Date(ms);
  const hm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${hm}`;
}

/** Was a commit made by Claude? Why: its icon tells Claude's commits from
 *  human ones. Claude-* trailers, or Claude Code's default co-author line. */
function isClaudeCommit(trailers: Record<string, string>): boolean {
  return Object.keys(trailers).some((k) => k.startsWith('Claude-'))
    || /noreply@anthropic\.com/i.test(trailers['Co-Authored-By'] ?? trailers['Co-authored-by'] ?? '');
}

/** Diff status from its sides. */
function statusOf(left: Side, right: Side): FileStatus {
  return left.k === 'none' ? 'A' : right.k === 'none' ? 'D' : 'M';
}

/** A checkpoint backup as a diff side. */
function backupSide(b: Backup | undefined): Side {
  return b?.file ? { k: 'backup', file: b.file } : NONE;
}

/** Session ids with an active agent; a subagent counts for its session.
 *  Why: subagent edits are checkpointed in the parent session, so sessions
 *  are the finest unit work can be attributed to. */
function activeSessions(agents: Agent[]): string[] {
  return [...new Set(agents.map((a) => a.sessionId))];
}

/** Completed turns that ended after `since`, with the files `accept` takes,
 *  oldest first. Turn k is completed when its session has a checkpoint k+1;
 *  its files are those with a different backup in snapshot k+1 than at the
 *  start of turn k. Why: worktree and outside steps differ only in which
 *  files count and from when on. */
function rawSteps(checkpoints: Map<string, Checkpoint[]>, accept: (abs: string) => boolean, since: number): RawStep[] {
  const raw: RawStep[] = [];
  for (const cps of checkpoints.values()) {
    for (let k = 0; k + 1 < cps.length; k++) {
      const a = cps[k]!, b = cps[k + 1]!;
      if (b.time <= since) continue;
      const files: StepFile[] = [];
      for (const [abs, after] of b.snapshot) {
        if (!accept(abs)) continue;
        const before = a.before.get(abs);
        if (before && before.version === after.version && before.file === after.file) continue;
        files.push({ abs, before, after });
      }
      if (files.length) raw.push({ cp: a, end: b.time, files });
    }
  }
  return raw.sort((x, y) => x.end - y.end);
}

/** Group of one step. Why: worktree and outside steps look the same. */
function stepGroup(root: string, r: RawStep, files: FileChange[], who: string): Group {
  const { cp } = r;
  return {
    id: `s:${root}:${cp.sessionId}:${cp.messageId}`,
    kind: 'step',
    source: cp.source,
    label: cp.prompt || 'Checkpoint',
    description: `${who} · ${clock(cp.time)}`,
    tooltip: `${cp.prompt || 'Checkpoint'}\n\nSession: ${who} (${cp.sessionId})\nPrompt: ${new Date(cp.time).toLocaleString()}\nCheckpoint: ${cp.messageId}`,
    time: r.end,
    files: sortFiles(files),
  };
}

/** A Current group. Why: worktrees, their sessions and outside sessions
 *  each have one, differing only in id, files and tooltip. */
function currentGroup(id: string, source: GroupSource, files: FileChange[], tooltip: string): Group {
  return {
    id,
    kind: 'current',
    source,
    label: 'Current',
    description: files.length ? `${files.length} file${files.length > 1 ? 's' : ''}` : 'no changes',
    tooltip: `${tooltip}\nClick to keep the focus on the newest work.`,
    time: Date.now(),
    files: sortFiles(files),
  };
}

/** A session node: its state comes from the session's own agent entry. */
function sessionModel(root: string, sessionId: string, label: string, agents: Agent[], groups: Group[]): SessionModel {
  const a = agents.find((x) => x.kind === 'session' && x.sessionId === sessionId);
  const state = a?.busy ? 'busy' : a?.live ? 'idle' : '';
  return {
    id: `ss:${root}:${sessionId}`,
    label: `${a?.busy ? '● ' : a?.live ? '○ ' : ''}${label}`,
    description: state,
    tooltip: `Session: ${label} (${sessionId})${state ? `\nState: ${state}` : ''}`,
    groups,
  };
}

/** Where one side of a diff comes from. */
export type Side =
  | { k: 'git'; obj: string; path: string }   // blob `rev:path` or blob id; path names the URI
  | { k: 'backup'; file: string }             // checkpoint backup file
  | { k: 'disk' }                             // the real file (editable)
  | { k: 'none' };                            // file absent on this side

export interface FileChange {
  path: string;           // relative to the group's root (a worktree, or OUTSIDE_ROOT)
  status: FileStatus;
  left: Side;
  right: Side;
}

export type GroupKind = 'commit' | 'step' | 'current';

/** Where a group's message comes from. Commits: 'claude' or 'user'. Steps:
 *  their prompt's source. Current: 'claude' for a session's unfinished turn,
 *  'none' for unclaimed local work. */
export type GroupSource = PromptSource | 'claude';

export interface Group {
  id: string;             // stable: c:<wt>:<sha> | s:<root>:<session>:<msg> | cur:<root>[:<session>]
  kind: GroupKind;
  source: GroupSource;
  label: string;          // commit subject | prompt line | "Current"
  description: string;    // short sha / agent name / time
  tooltip: string;
  time: number;
  files: FileChange[];
}

/** One session's uncommitted work in one root (a worktree, or outside). */
export interface SessionModel {
  id: string;             // ss:<root>:<session>
  label: string;          // state mark and session name
  description: string;    // busy | idle | ''
  tooltip: string;
  groups: Group[];        // steps (oldest first), then the session's Current
}

export interface WorktreeModel {
  info: WorktreeInfo;
  agents: Agent[];
  groups: Group[];            // commits, then steps of no listed session
  sessions: SessionModel[];   // with 2+ active sessions here: those with work or running
  current: Group;             // local work no listed session claims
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
}

export interface OutsideInput {
  worktreePaths: readonly string[];
  checkpoints: Map<string, Checkpoint[]>;
  agents: Agent[];                    // active agents of all worktrees
  since: number;                      // epoch ms; steps that ended earlier are not listed
  sessionLabel: (sessionId: string) => string;
}

/** Outside files are listed relative to this root, i.e. by absolute path. */
export const OUTSIDE_ROOT = '/';

/** A step file before the HEAD filter. */
interface StepFile { abs: string; before: Backup | undefined; after: Backup }
interface RawStep { cp: Checkpoint; end: number; files: StepFile[] }

const NONE: Side = { k: 'none' };

/** Build one worktree's model. See the rules at each section. */
export async function buildWorktree(inp: BuildInput): Promise<WorktreeModel> {
  const { info } = inp;
  const wt = info.path;

  // --- Git state: unmerged commits, dirty files, HEAD time ---
  const [commits, dirty, hTime] = await Promise.all([
    unmergedCommits(wt, inp.base, info.head, inp.hideCherryPicked).catch(() => [] as CommitInfo[]),
    dirtyFiles(wt).catch(() => new Map<string, DirtyFile>()),
    headTime(wt),
  ]);

  // --- Session split ---
  // With 2 or more active sessions, each gets its own node holding its
  // steps and its share of Current. Otherwise everything stays flat.
  const active = activeSessions(inp.agents);
  const split = active.length >= 2;
  const listed = new Set(split ? active : []);

  // --- Candidate steps: files of this worktree, turns ended after HEAD ---
  const raw = rawSteps(inp.checkpoints, (abs) => ownerOf(abs, inp.worktreePaths) === wt, hTime);

  // --- HEAD blobs and ignore state of step files git status did not report ---
  // Ignored files are dropped from steps (and so from Current) altogether.
  const missing = new Set<string>();
  for (const r of raw) for (const f of r.files) if (!dirty.has(rel(wt, f.abs))) missing.add(rel(wt, f.abs));
  const heads = missing.size ? await headBlobs(wt, [...missing]) : new Map<string, string>();
  const notInHead = [...missing].filter((p) => !heads.has(p));
  const ignored = notInHead.length ? await ignoredPaths(wt, notInHead) : new Set<string>();
  // The baseline: HEAD's blob, or the index's with hideStaged. A path git
  // status did not report has index == HEAD.
  const baseOf = (p: string): string => {
    const d = dirty.get(p);
    return (d ? (inp.hideStaged ? d.indexBlob : d.headBlob) : heads.get(p)) ?? '';
  };

  // --- Steps ---
  // A file stays in a step only if its post-step content is not the
  // baseline's (filters work that was committed since). A step with no files
  // left is dropped. lastKnown tracks, per file, the newest kept post-step
  // state: Current diffs against it. Steps of listed sessions go to them.
  const lastKnown = new Map<string, { side: Side; blob: string }>();
  const steps: Group[] = [];
  const sessionGroups = new Map<string, Group[]>(active.map((s) => [s, []]));
  for (const r of raw) {
    const hashed = await Promise.all(r.files.map((f) => hashBackup(f.after)));
    const files: FileChange[] = [];
    r.files.forEach((f, i) => {
      const p = rel(wt, f.abs), blob = hashed[i];
      if (blob === undefined || blob === baseOf(p) || ignored.has(p)) return;   // unreadable backup, in baseline, or ignored
      const left = backupSide(f.before), right = backupSide(f.after);
      files.push({ path: p, status: statusOf(left, right), left, right });
      lastKnown.set(p, { side: right, blob });
    });
    if (!files.length) continue;
    const sid = r.cp.sessionId;
    (listed.has(sid) ? sessionGroups.get(sid)! : steps).push(stepGroup(wt, r, files, inp.sessionLabel(sid)));
  }

  // --- Current ---
  // Files that differ from the baseline on disk, plus files a kept step
  // touched (a later revert is a change too). A file is listed when its disk
  // content differs from its last known state (newest step, else baseline).
  const curFiles: { f: FileChange; now: string }[] = [];
  const candidates = [...new Set([...dirty.keys(), ...lastKnown.keys()])];
  const disk = await Promise.all(candidates.map((p) => hashFile(path.join(wt, p))));
  candidates.forEach((p, i) => {
    const now = disk[i];
    if (now === undefined) return;
    const lk = lastKnown.get(p);
    const baseBlob = lk ? lk.blob : baseOf(p);
    if (now === baseBlob) return;
    // The blob id, not "HEAD:path" or ":path": VS Code caches virtual
    // documents by URI, so a symbolic name would keep showing old content
    // after a commit or a new `git add`.
    const left: Side = lk ? lk.side : baseBlob ? { k: 'git', obj: baseBlob, path: p } : NONE;
    const right: Side = now ? { k: 'disk' } : NONE;
    curFiles.push({ f: { path: p, status: !baseBlob ? 'A' : !now ? 'D' : 'M', left, right }, now });
  });

  // --- Current split ---
  // A file goes to the listed session whose latest prompt started last
  // among those whose state at that start differs from the disk (the file
  // changed during that session's unfinished turn). Other files, such as
  // edits made outside Claude, stay in the worktree's Current.
  const latest = active.filter((s) => listed.has(s))
    .map((s) => inp.checkpoints.get(s)?.at(-1))
    .filter((c): c is Checkpoint => !!c)
    .sort((a, b) => b.time - a.time);
  const owners = await Promise.all(curFiles.map(async ({ f, now }) => {
    for (const cp of latest) {
      const b = cp.before.get(path.join(wt, f.path));
      if (!b) continue;
      const then = await hashBackup(b);
      if (then !== undefined && then !== now) return cp.sessionId;
    }
    return undefined;
  }));
  const own = new Map<string, FileChange[]>(active.map((s) => [s, []]));
  const rest: FileChange[] = [];
  curFiles.forEach(({ f }, i) => (owners[i] ? own.get(owners[i])! : rest).push(f));
  const current = currentGroup(`cur:${wt}`, 'none', rest, 'Local work since the last commit or Claude checkpoint.');
  // A listed session without work gets a node only while it runs, so
  // agents=all does not list every old session.
  const live = new Set(inp.agents.filter((a) => a.live).map((a) => a.sessionId));
  const sessions = active.filter((s) => listed.has(s) && (live.has(s) || sessionGroups.get(s)!.length || own.get(s)!.length)).map((s) => sessionModel(wt, s, inp.sessionLabel(s), inp.agents, [
    ...sessionGroups.get(s)!,
    currentGroup(`cur:${wt}:${s}`, 'claude', own.get(s)!, "Work of this session's unfinished turn."),
  ]));

  // --- Commits (oldest first, so the list reads down to Current) ---
  const commitGroups = commits.reverse().map((c): Group => {
    const agent = c.trailers['Claude-Agent'] ?? '';
    return {
      id: `c:${wt}:${c.sha}`,
      kind: 'commit',
      source: isClaudeCommit(c.trailers) ? 'claude' : 'user',
      label: c.subject,
      description: c.sha.slice(0, 7) + (agent ? ` · ${agent}` : ''),
      tooltip: `${c.subject}\n\n${c.sha}\n${new Date(c.time).toLocaleString()}`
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

  return { info, agents: inp.agents, groups: [...commitGroups, ...steps], sessions, current };
}

/** Build the outside section: work of active sessions on files under no
 *  worktree, one node per session that has any. Without git nothing marks
 *  such work as done, so steps are listed while they are recent, and
 *  Current shows what changed during the session's unfinished turn. */
export async function buildOutside(inp: OutsideInput): Promise<SessionModel[]> {
  const active = activeSessions(inp.agents);
  const outside = (abs: string) => ownerOf(abs, inp.worktreePaths) === undefined;
  const cps = new Map(active.flatMap((s) => {
    const c = inp.checkpoints.get(s);
    return c ? [[s, c] as const] : [];
  }));

  // --- Steps: recent turns, every changed outside file ---
  const groups = new Map<string, Group[]>(active.map((s) => [s, []]));
  for (const r of rawSteps(cps, outside, inp.since)) {
    const files = r.files.map((f): FileChange => {
      const left = backupSide(f.before), right = backupSide(f.after);
      return { path: rel(OUTSIDE_ROOT, f.abs), status: statusOf(left, right), left, right };
    });
    groups.get(r.cp.sessionId)!.push(stepGroup(OUTSIDE_ROOT, r, files, inp.sessionLabel(r.cp.sessionId)));
  }

  // --- Current: disk against the state at the session's latest prompt ---
  const sessions: SessionModel[] = [];
  for (const s of active) {
    const files: FileChange[] = [];
    const last = cps.get(s)?.at(-1);
    const tracked = last ? [...last.before].filter(([abs]) => outside(abs)) : [];
    const hashed = await Promise.all(tracked.map(([abs, b]) => Promise.all([hashFile(abs), hashBackup(b)])));
    tracked.forEach(([abs, b], i) => {
      const [now, then] = hashed[i]!;
      if (now === undefined || then === undefined || now === then) return;
      const left = backupSide(b), right: Side = now ? { k: 'disk' } : NONE;
      files.push({ path: rel(OUTSIDE_ROOT, abs), status: statusOf(left, right), left, right });
    });
    const steps = groups.get(s)!;
    if (!steps.length && !files.length) continue;
    sessions.push(sessionModel(OUTSIDE_ROOT, s, inp.sessionLabel(s), inp.agents, [
      ...steps,
      currentGroup(`cur:${OUTSIDE_ROOT}:${s}`, 'claude', files, "Outside work of this session's unfinished turn."),
    ]));
  }
  return sessions;
}

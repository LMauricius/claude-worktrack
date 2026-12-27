// Joins git and Claude data into the displayed model:
//   Worktree → [commits (oldest first)…, steps…, Current]
// Pure data: no vscode imports. Diff sides are descriptors; the view turns
// them into URIs.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { blobId, dirtyFiles, headBlobs, headTime, ignoredPaths, unmergedCommits } from './git';
import type { CommitInfo, DirtyFile, FileStatus, WorktreeInfo } from './git';
import { ownerOf } from './claude';
import type { Agent, Backup, Checkpoint } from './claude';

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

/** Where one side of a diff comes from. */
export type Side =
  | { k: 'git'; obj: string; path: string }   // blob `rev:path` or blob id; path names the URI
  | { k: 'backup'; file: string }             // checkpoint backup file
  | { k: 'disk' }                             // the real file (editable)
  | { k: 'none' };                            // file absent on this side

export interface FileChange {
  path: string;           // worktree-relative
  status: FileStatus;
  left: Side;
  right: Side;
}

export type GroupKind = 'commit' | 'step' | 'current';

export interface Group {
  id: string;             // stable: c:<wt>:<sha> | s:<wt>:<session>:<msg> | cur:<wt>
  kind: GroupKind;
  label: string;          // commit subject | prompt line | "Current"
  description: string;    // short sha / agent name / time
  tooltip: string;
  time: number;
  files: FileChange[];
}

export interface WorktreeModel {
  info: WorktreeInfo;
  agents: Agent[];
  groups: Group[];        // commits, then steps, then exactly one Current
}

export interface BuildInput {
  info: WorktreeInfo;
  base: string;                       // ref of the main branch
  hideCherryPicked: boolean;          // drop commits whose patch is already on base
  hideStaged: boolean;                // staged content counts as committed
  worktreePaths: readonly string[];   // all worktrees, for path ownership
  checkpoints: Map<string, Checkpoint[]>;
  agents: Agent[];
  sessionLabel: (sessionId: string) => string;
}

/** A step file before the HEAD filter. */
interface StepFile { rel: string; before: Backup | undefined; after: Backup }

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

  // --- Candidate steps ---
  // Completed turn k (it has a next checkpoint in its session) that ended
  // after HEAD was committed. Changed files: under this worktree, with a
  // different backup in snapshot k+1 than at the start of turn k.
  const raw: { cp: Checkpoint; end: number; files: StepFile[] }[] = [];
  for (const cps of inp.checkpoints.values()) {
    for (let k = 0; k + 1 < cps.length; k++) {
      const a = cps[k]!, b = cps[k + 1]!;
      if (b.time <= hTime) continue;
      const files: StepFile[] = [];
      for (const [abs, after] of b.snapshot) {
        if (ownerOf(abs, inp.worktreePaths) !== wt) continue;
        const before = a.before.get(abs);
        if (before && before.version === after.version && before.file === after.file) continue;
        files.push({ rel: rel(wt, abs), before, after });
      }
      if (files.length) raw.push({ cp: a, end: b.time, files });
    }
  }
  raw.sort((x, y) => x.end - y.end);

  // --- HEAD blobs and ignore state of step files git status did not report ---
  // Ignored files are dropped from steps (and so from Current) altogether.
  const missing = new Set<string>();
  for (const r of raw) for (const f of r.files) if (!dirty.has(f.rel)) missing.add(f.rel);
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
  // A file stays in a step only if its post-step content is not HEAD's
  // (filters work that was committed since). A step with no files left is
  // dropped. lastKnown tracks, per file, the newest kept post-step state:
  // Current diffs against it.
  const lastKnown = new Map<string, { side: Side; blob: string }>();
  const steps: Group[] = [];
  for (const r of raw) {
    const hashed = await Promise.all(r.files.map((f) => hashBackup(f.after)));
    const files: FileChange[] = [];
    r.files.forEach((f, i) => {
      const blob = hashed[i];
      if (blob === undefined || blob === baseOf(f.rel) || ignored.has(f.rel)) return;   // unreadable backup, in baseline, or ignored
      const right: Side = f.after.file ? { k: 'backup', file: f.after.file } : NONE;
      const left: Side = f.before?.file ? { k: 'backup', file: f.before.file } : NONE;
      files.push({ path: f.rel, status: left.k === 'none' ? 'A' : right.k === 'none' ? 'D' : 'M', left, right });
      lastKnown.set(f.rel, { side: right, blob });
    });
    if (!files.length) continue;
    const who = inp.sessionLabel(r.cp.sessionId);
    steps.push({
      id: `s:${wt}:${r.cp.sessionId}:${r.cp.messageId}`,
      kind: 'step',
      label: r.cp.prompt || 'Checkpoint',
      description: `${who} · ${clock(r.cp.time)}`,
      tooltip: `${r.cp.prompt || 'Checkpoint'}\n\nSession: ${who} (${r.cp.sessionId})\nPrompt: ${new Date(r.cp.time).toLocaleString()}\nCheckpoint: ${r.cp.messageId}`,
      time: r.end,
      files: sortFiles(files),
    });
  }

  // --- Current ---
  // Files that differ from HEAD on disk, plus files a kept step touched
  // (a later revert to HEAD is a change too). A file is listed when its disk
  // content differs from its last known state (newest step, else HEAD).
  const curFiles: FileChange[] = [];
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
    curFiles.push({ path: p, status: !baseBlob ? 'A' : !now ? 'D' : 'M', left, right: now ? { k: 'disk' } : NONE });
  });
  const current: Group = {
    id: `cur:${wt}`,
    kind: 'current',
    label: 'Current',
    description: curFiles.length ? `${curFiles.length} file${curFiles.length > 1 ? 's' : ''}` : 'no changes',
    tooltip: 'Local work since the last commit or Claude checkpoint.\nClick to keep the focus on the newest work.',
    time: Date.now(),
    files: sortFiles(curFiles),
  };

  // --- Commits (oldest first, so the list reads down to Current) ---
  const commitGroups = commits.reverse().map((c): Group => {
    const agent = c.trailers['Claude-Agent'] ?? '';
    return {
      id: `c:${wt}:${c.sha}`,
      kind: 'commit',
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

  return { info, agents: inp.agents, groups: [...commitGroups, ...steps, current] };
}

// Git access. Every call is one `git` process with -z output, parsed here;
// nothing else in the extension spawns git.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

/** Run git and return stdout. Why: single place for maxBuffer, env and error
 *  handling. LC_ALL=C keeps messages stable; GIT_OPTIONAL_LOCKS=0 stops
 *  `git status` from writing the index (we poll it while agents commit). */
export function git(cwd: string, args: string[], input?: string): Promise<string> {
  return gitRaw(cwd, args, input).then((b) => b.toString('utf8'));
}

/** Same as git(), but raw bytes. Why: file contents for the diff editor must
 *  not be split mid-character before the caller decodes them. `input` goes
 *  to stdin (for --stdin commands); without it stdin is closed at once. */
export function gitRaw(cwd: string, args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git', args,
      {
        cwd, encoding: 'buffer', maxBuffer: 256 << 20,
        env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args[0]}: ${stderr.toString().trim() || err.message}`));
        else resolve(stdout);
      },
    );
    // git may exit before reading stdin; the EPIPE that follows is no error
    // of ours (the exit status reports real failures), but an unhandled
    // stream error would take down the extension host.
    child.stdin?.on('error', () => {});
    if (input === undefined) child.stdin?.end();
    else child.stdin?.end(input);
  });
}

/** Blob id of `content`, computed like `git hash-object`. Why: lets us test
 *  "is this checkpoint state already in HEAD?" without spawning git per file.
 *  Assumes a SHA-1 repository (the default); in a SHA-256 repository ids never
 *  match, so every step simply stays listed. */
export function blobId(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

const ZERO = /^0+$/;

/** Split on the first n-1 spaces. Why: porcelain paths may contain spaces. */
function splitN(s: string, n: number): string[] {
  const parts: string[] = [];
  let at = 0;
  for (let i = 0; i < n - 1; i++) {
    const sp = s.indexOf(' ', at);
    if (sp < 0) break;
    parts.push(s.slice(at, sp));
    at = sp + 1;
  }
  parts.push(s.slice(at));
  return parts;
}

export interface WorktreeInfo {
  path: string;
  head: string;           // commit sha; '' for an unborn branch
  branch: string;         // short name; '' when detached
  isMain: boolean;        // first entry of `git worktree list`
}

export type FileStatus = 'A' | 'M' | 'D' | 'R';

export interface PathChange {
  path: string;           // worktree-relative, forward slashes
  oldPath?: string;       // renames only
  status: FileStatus;
}

export interface CommitInfo {
  sha: string;
  parent: string;         // first parent ('' for a root commit); diff left side
  subject: string;
  time: number;           // committer time, epoch ms
  trailers: Record<string, string>;  // Claude-Session, Claude-Agent, ... when present; repeated keys joined by ', '
  changes: PathChange[];
}

export interface DirtyFile {
  status: FileStatus;
  headBlob: string;       // '' when the path is not in HEAD
  indexBlob: string;      // '' when the path is not in the index (stage 0)
  oldPath?: string;
}

/** `git worktree list --porcelain -z` → worktrees, main first. Prunable and
 *  bare entries are dropped. */
export async function listWorktrees(repo: string): Promise<WorktreeInfo[]> {
  const out = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
  const list: WorktreeInfo[] = [];
  // Records: "key value" fields separated by NUL, records by an empty field.
  let cur: (WorktreeInfo & { skip: boolean }) | undefined;
  let records = 0;
  for (const field of out.split('\0')) {
    if (field === '') {
      if (cur && !cur.skip) list.push({ path: cur.path, head: cur.head, branch: cur.branch, isMain: cur.isMain });
      cur = undefined;
      continue;
    }
    const sp = field.indexOf(' ');
    const key = sp < 0 ? field : field.slice(0, sp);
    const val = sp < 0 ? '' : field.slice(sp + 1);
    if (key === 'worktree') cur = { path: val, head: '', branch: '', isMain: records++ === 0, skip: false };
    else if (!cur) continue;
    else if (key === 'HEAD') cur.head = ZERO.test(val) ? '' : val;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
    else if (key === 'bare' || key === 'prunable') cur.skip = true;
  }
  // A bare main repository is skipped, so then no listed entry is main.
  return list;
}

/** Commits reachable from `head` but not from `base`, newest first, each with
 *  its first-parent name-status. One `git log` call. With `hideCherryPicked`,
 *  commits whose patch-id equals one on `base` since the fork point are left
 *  out (`--cherry-pick --right-only` over `base...head`); merges have no
 *  patch-id and always stay. */
export async function unmergedCommits(cwd: string, base: string, head: string, hideCherryPicked: boolean): Promise<CommitInfo[]> {
  if (!head || !base) return [];
  const range = hideCherryPicked ? ['--cherry-pick', '--right-only', `${base}...${head}`] : [`${base}..${head}`];
  const out = await git(cwd, [
    'log', '-z', '--name-status', '-M', '--diff-merges=first-parent', '--no-color',
    '--format=%x1e%H%x00%P%x00%ct%x00%s%x00%(trailers:only,unfold,separator=%x1f)%x00',
    ...range, '--',
  ]);
  const commits: CommitInfo[] = [];
  // Record: \x1e H \0 P \0 ct \0 s \0 trailers \0, then "\0\n" and the
  // name-status tokens "X\0path\0" or "R100\0old\0new\0".
  for (const rec of out.split('\x1e')) {
    if (!rec) continue;
    const f: string[] = [];
    let at = 0;
    for (let i = 0; i < 5; i++) {
      const end = rec.indexOf('\0', at);
      f.push(rec.slice(at, end < 0 ? rec.length : end));
      at = end < 0 ? rec.length : end + 1;
    }
    const trailers: Record<string, string> = {};
    for (const t of f[4]!.split('\x1f')) {
      const c = t.indexOf(':');
      if (c <= 0) continue;
      // Keys may repeat (several Co-Authored-By): keep every value.
      const k = t.slice(0, c).trim(), v = t.slice(c + 1).trim();
      trailers[k] = trailers[k] ? `${trailers[k]}, ${v}` : v;
    }
    const tokens = rec.slice(at).split('\0').map((t) => t.replace(/^\n+/, '')).filter((t) => t !== '');
    const changes: PathChange[] = [];
    for (let i = 0; i < tokens.length; ) {
      const code = tokens[i++]![0];
      if (code === 'R' || code === 'C') {
        const oldPath = tokens[i++]!, path = tokens[i++]!;
        changes.push(code === 'R' ? { path, oldPath, status: 'R' } : { path, status: 'A' });
      } else {
        const path = tokens[i++]!;
        changes.push({ path, status: code === 'A' ? 'A' : code === 'D' ? 'D' : 'M' });
      }
    }
    commits.push({
      sha: f[0]!, parent: f[1]!.split(' ')[0] ?? '', time: Number(f[2]) * 1000,
      subject: f[3]!, trailers, changes,
    });
  }
  return commits;
}

/** Paths that differ between HEAD and the working tree (staged, unstaged and
 *  untracked, ignored excluded), from `git status --porcelain=v2 -z`.
 *  Returns each path with its HEAD blob id ('' when not in HEAD). */
export async function dirtyFiles(cwd: string): Promise<Map<string, DirtyFile>> {
  const out = await git(cwd, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames']);
  const map = new Map<string, DirtyFile>();
  const tok = out.split('\0');
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i]!;
    // "1 XY sub mH mI mW hH hI path" (path may contain spaces: split 8 times).
    if (t.startsWith('1 ')) {
      const p = splitN(t, 9);
      const xy = p[1]!, hH = p[6]!, hI = p[7]!;
      const headBlob = ZERO.test(hH) ? '' : hH;
      const status: FileStatus = !headBlob ? 'A' : xy.includes('D') ? 'D' : 'M';
      map.set(p[8]!, { status, headBlob, indexBlob: ZERO.test(hI) ? '' : hI });
    } else if (t.startsWith('u ')) {
      // Unmerged: "u XY sub m1 m2 m3 mW h1 h2 h3 path". HEAD's blob is not
      // given; '' makes the file count as changed, which it is.
      map.set(splitN(t, 11)[10]!, { status: 'M', headBlob: '', indexBlob: '' });
    } else if (t.startsWith('? ')) {
      // A path removed from the index but kept on disk (`git rm --cached`)
      // is reported twice, "1 D." first: keep that entry's HEAD blob.
      const p = t.slice(2);
      if (!map.has(p)) map.set(p, { status: 'A', headBlob: '', indexBlob: '' });
    }
    // "2 ..." (renames) cannot occur with --no-renames; "!" is ignored files.
  }
  return map;
}

/** HEAD blob ids for the given paths (`git ls-tree -z HEAD -- paths`). Why:
 *  checkpoint states of files that are clean now still need comparing to HEAD.
 *  Chunked to stay below the argument length limit. */
export async function headBlobs(cwd: string, paths: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (let i = 0; i < paths.length; i += 500) {
    let out: string;
    try {
      out = await git(cwd, ['ls-tree', '-z', '--full-tree', 'HEAD', '--', ...paths.slice(i, i + 500)]);
    } catch {
      return map;           // unborn HEAD: nothing is in HEAD
    }
    // "mode type sha\tpath"
    for (const e of out.split('\0')) {
      const tab = e.indexOf('\t');
      if (tab < 0) continue;
      const [, type, sha] = e.slice(0, tab).split(' ');
      if (type === 'blob') map.set(e.slice(tab + 1), sha!);
    }
  }
  return map;
}

/** Blob ids of every version `p` had in the history of `rev` (`git log
 *  --raw`, both sides of each change). Why: when no recorded state of a
 *  file equals the baseline, the chain starts at the newest state that some
 *  commit held, so that its links are real recorded changes (model.ts,
 *  fallbackCut). Empty for an unborn `rev` or a path git never had. */
export async function pathVersions(cwd: string, rev: string, p: string): Promise<Set<string>> {
  const out = await git(cwd, ['log', '-z', '--format=', '--raw', '--no-abbrev', '--no-renames', rev, '--', `:(top,literal)${p}`]).catch(() => '');
  // Records: ":mode mode old new status\0path\0"; paths are skipped.
  const blobs = new Set<string>();
  for (const t of out.split('\0')) {
    if (!t.startsWith(':')) continue;
    const [, , oldId, newId] = t.split(' ');
    for (const b of [oldId, newId]) if (b && !ZERO.test(b)) blobs.add(b);
  }
  return blobs;
}

/** The subset of `paths` that .gitignore rules exclude (`git check-ignore`).
 *  Why: Claude also edits ignored files (local notes, build output); that
 *  work is never meant for the main branch, so it is not tracked here.
 *  Tracked files are never reported, so only clean, non-HEAD paths need it. */
export async function ignoredPaths(cwd: string, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  // Exit status 1 means nothing is ignored.
  const out = await git(cwd, ['check-ignore', '-z', '--stdin'], paths.join('\0') + '\0').catch(() => '');
  return new Set(out.split('\0').filter((p) => p));
}

/** Committer time of HEAD in epoch ms; 0 for an unborn branch. Why: steps
 *  that ended before HEAD was made are history, not pending work. */
export async function headTime(cwd: string): Promise<number> {
  try {
    return Number((await git(cwd, ['show', '-s', '--format=%ct', 'HEAD'])).trim()) * 1000;
  } catch {
    return 0;
  }
}

/** Content of the blob named `obj` (`rev:path` or a blob id), empty when it
 *  does not exist. Backs the diff editor's sides for commits, HEAD and the
 *  index. */
export async function show(cwd: string, obj: string): Promise<Buffer> {
  try {
    return await gitRaw(cwd, ['cat-file', 'blob', obj]);
  } catch {
    return Buffer.alloc(0);
  }
}

/** The common git dir of a worktree (refs, packed-refs, worktrees/). Why:
 *  watching it covers HEAD, index and ref changes of every worktree. */
export async function commonDir(cwd: string): Promise<string> {
  return (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
}

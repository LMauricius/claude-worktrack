// Git access. Every call is one `git` process with -z output, parsed here;
// nothing else in the extension spawns git. Only the cherry-pick primitives
// at the end write (objects, and the index of the target worktree).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

/** Run git and return stdout. Why: single place for maxBuffer, env and error
 *  handling. LC_ALL=C keeps messages stable; GIT_OPTIONAL_LOCKS=0 stops
 *  `git status` from writing the index (we poll it while agents commit). */
export function git(cwd: string, args: string[], input?: string | Buffer): Promise<string> {
  return gitRaw(cwd, args, input).then((b) => b.toString('utf8'));
}

/** Same as git(), but raw bytes. Why: file contents for the diff editor must
 *  not be split mid-character before the caller decodes them. `input` goes
 *  to stdin (for --stdin commands); without it stdin is closed at once.
 *  `env` adds variables (GIT_INDEX_FILE for a temporary index). */
export function gitRaw(cwd: string, args: string[], input?: string | Buffer, env?: Record<string, string>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git', args,
      {
        cwd, encoding: 'buffer', maxBuffer: 256 << 20,
        env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', ...env },
      },
      (err, stdout, stderr) => {
        // `code` is the exit status (a number), or a spawn error name;
        // stdout stays attached for commands that report through it.
        if (err) reject(Object.assign(new Error(`git ${args[0]}: ${stderr.toString().trim() || err.message}`), { code: err.code, stdout }));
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

/** Run git and resolve with its exit code, stdout and error message instead
 *  of rejecting. Why: merge-file reports conflicts through the exit code,
 *  with the result still on stdout. */
function gitCode(cwd: string, args: string[]): Promise<{ code: number; out: Buffer; msg: string }> {
  return gitRaw(cwd, args).then(
    (out) => ({ code: 0, out, msg: '' }),
    (e: Error & { code?: unknown; stdout?: Buffer }) => ({
      code: typeof e.code === 'number' ? e.code : -1, out: e.stdout ?? Buffer.alloc(0), msg: e.message,
    }),
  );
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
  trailers: Record<string, string>;  // Claude-Session, Claude-Agent, ... when present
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
      if (c > 0) trailers[t.slice(0, c).trim()] = t.slice(c + 1).trim();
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


/** Full message of a commit. */
export async function commitMessage(cwd: string, sha: string): Promise<string> {
  return (await git(cwd, ['log', '-1', '--format=%B', sha])).trim();
}

// --- Cherry-pick primitives ---
// Building blocks of pick.ts. They write objects (hash-object, merge-file
// --object-id) and the index (update-index), never refs or the working
// tree. Needs git 2.43+ (merge-file --object-id).

/** One tree or index entry. `oid` '' = the path is absent. */
export interface TreeEntry { path: string; mode: string; oid: string }

/** Object id of `rev` (`git rev-parse --verify`), undefined when it does not
 *  resolve. */
export async function revParse(cwd: string, rev: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', rev])).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Write a file into the object store. `as` (worktree-relative) chooses the
 *  .gitattributes filters, as `git add` of that path would apply them. */
export async function hashFile(cwd: string, file: string, as?: string): Promise<string> {
  return (await git(cwd, ['hash-object', '-w', ...(as ? [`--path=${as}`] : []), '--', file])).trim();
}

/** Write bytes into the object store, unfiltered. */
export async function hashBlob(cwd: string, content: Buffer): Promise<string> {
  return (await git(cwd, ['hash-object', '-w', '--no-filters', '--stdin'], content)).trim();
}

/** Index records for `update-index --index-info`: an entry at `stage`, or
 *  the path's removal (every stage) when `oid` is ''. `zero` is the null id
 *  of the repository's hash (40 or 64 zeros). */
export function indexRecord(e: TreeEntry, stage: number, zero: string): string {
  return e.oid ? `${e.mode} ${e.oid} ${stage}\t${e.path}` : `0 ${zero}\t${e.path}`;
}

/** Write index records (`git update-index -z --index-info`). Records hold
 *  no stat data, so refreshIndex() should follow once the files are written. */
export async function updateIndex(cwd: string, records: string[], env?: Record<string, string>): Promise<void> {
  if (records.length) await gitRaw(cwd, ['update-index', '-z', '--index-info'], records.join('\0') + '\0', env);
}

/** Three-way merge of blobs, base → theirs into ours (`git merge-file -p
 *  --object-id`), with `labels` on the conflict markers. Nothing is
 *  written; resolves with the merged bytes and the number of conflicts. */
export async function mergeBlobs(cwd: string, ours: string, base: string, theirs: string, labels: [string, string, string]): Promise<{ content: Buffer; conflicts: number }> {
  const r = await gitCode(cwd, ['merge-file', '-p', '--object-id', '-L', labels[0], '-L', labels[1], '-L', labels[2], ours, base, theirs]);
  if (r.code < 0 || r.code >= 128) throw new Error(r.msg);
  return { content: r.out, conflicts: r.code };
}

/** Refresh the index's stat data (`git update-index -q --refresh`). Why:
 *  entries from --index-info carry none, so every such file would look
 *  modified. Exit status 1 only says that some paths need a merge. */
export async function refreshIndex(cwd: string): Promise<void> {
  await gitCode(cwd, ['update-index', '-q', '--refresh']);
}

/** Index entries of `paths` (`git ls-files -s -z`): stage-0 entries, and
 *  the paths with conflict stages. Absent paths are left out. */
export async function indexEntries(cwd: string, paths: string[]): Promise<{ entries: Map<string, TreeEntry>; unmerged: Set<string> }> {
  const entries = new Map<string, TreeEntry>(), unmerged = new Set<string>();
  for (let i = 0; i < paths.length; i += 500) {
    const out = await git(cwd, ['ls-files', '-s', '-z', '--full-name', '--', ...paths.slice(i, i + 500).map((p) => `:(top,literal)${p}`)]);
    // "mode oid stage\tpath"
    for (const e of out.split('\0')) {
      const tab = e.indexOf('\t');
      if (tab < 0) continue;
      const [mode, oid, stage] = e.slice(0, tab).split(' ');
      const p = e.slice(tab + 1);
      if (stage === '0') entries.set(p, { path: p, mode: mode!, oid: oid! });
      else unmerged.add(p);
    }
  }
  return { entries, unmerged };
}

/** 3-way merge of file contents (`git merge-file -p`, temporary files,
 *  nothing written to the repository): the result, and whether it holds
 *  conflicts. Why content: a pick that merges several changes into one
 *  file in turn (model.ts unit marks) merges each onto the last result. */
export async function mergeText(cwd: string, ours: Buffer, base: Buffer, theirs: Buffer): Promise<{ conflict: boolean; out: Buffer }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'worktrack-merge-'));
  try {
    const [o, b, t] = ['ours', 'base', 'theirs'].map((n) => path.join(dir, n)) as [string, string, string];
    await Promise.all([fs.writeFile(o, ours), fs.writeFile(b, base), fs.writeFile(t, theirs)]);
    // -p: result to stdout, the files stay as written. Exit status = number
    // of conflicts; negative or >= 128 is a failure.
    const r = await gitCode(cwd, ['merge-file', '-p', '-q', o, b, t]);
    if (r.code < 0 || r.code >= 128) throw new Error(r.msg);
    return { conflict: r.code > 0, out: r.out };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Does `ours` already contain the change base → theirs? mergeText:
 *  'contained' when the result equals ours, 'clean' when it merges
 *  otherwise, 'conflict' else. Why: the fallback cut (model.ts) drops
 *  links whose change the baseline holds; marks ask for conflicts. */
export async function mergeCheck(cwd: string, ours: Buffer, base: Buffer, theirs: Buffer): Promise<'contained' | 'clean' | 'conflict'> {
  const r = await mergeText(cwd, ours, base, theirs);
  return r.conflict ? 'conflict' : r.out.equals(ours) ? 'contained' : 'clean';
}

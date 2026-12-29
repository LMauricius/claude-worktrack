// File states between two tool calls of one turn. Checkpoints store a file
// only at prompts, so the state where one work unit hands a file to the next
// is rebuilt from transcript payloads:
//   - Edit/Write result lines: `toolUseResult.originalFile` (full content
//     before the call), `structuredPatch` (hunks), Write's `content` (full
//     content after the call)
//   - Bash result lines: `toolUseResult.bashEditDiff.files[].{filePath,hunks}`
// A state is a full base content plus patches applied in order. Payload
// lines are large, so the index keeps only their byte ranges (LineRef) and
// they are parsed here, when a state is needed. States never change once
// their lines are written, so blob ids are cached for the store's lifetime
// (bounded by the number of states ever built).
//
// With caching on, built states are written to `<dir>/<blob id>` and served
// like backups; with caching off, a diff side carries the StateRef itself
// and the content is rebuilt each time it is opened.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { blobId } from './git';

/** Byte range of one transcript line, and the tool call it must answer.
 *  Why `id`: a transcript rewritten since it was indexed (same path, other
 *  content) is detected by re-checking the line's tool_use_id. */
export interface LineRef { file: string; offset: number; length: number; id: string }

/** How to rebuild one file's content.
 *  base:
 *   - backup:   a checkpoint backup (null file = absent)
 *   - original: originalFile of an Edit/Write result line (state before it)
 *   - written:  Write's full content (state after it), from its result line
 *  patches: result lines whose hunks for `path` are applied after the base,
 *  oldest first (Edit structuredPatch, Bash bashEditDiff). */
export interface StateRef {
  path: string;   // absolute; selects the file in multi-file Bash results
  base: { k: 'backup'; file: string | null } | { k: 'original' | 'written'; at: LineRef };
  patches: LineRef[];
}

/** One hunk, as Claude Code writes it (jsdiff structuredPatch): `lines`
 *  carry a ' ', '-' or '+' prefix and no line terminator; '\' lines mark a
 *  missing final newline. */
export interface Hunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }

/** Where payloads may be read from. Why: StateRefs travel in diff URIs
 *  (caching off), which are plain text anyone can craft; reads outside
 *  these dirs are refused, so the content provider never becomes a general
 *  file reader. */
export interface StateRoots { projects: string; history: string }

/** Is `file` inside `dir`? */
function inside(file: string, dir: string): boolean {
  return path.resolve(file).startsWith(path.resolve(dir) + path.sep);
}

/** Apply `hunks` to `text`. Why: Bash and Edit results carry patches only.
 *  Each hunk's ' ' and '-' lines must match the text at its position;
 *  undefined on any mismatch, so a wrong guess merges links instead of
 *  showing invented content. Lines are compared without a trailing \r, and
 *  added lines get one in CRLF files: patches may or may not keep it.
 *  `shift` (History only, see Patch): a hunk whose lines do not match at
 *  its stated position is looked for nearby, like `git apply`: the
 *  nearest position where all its ' ' and '-' lines match exactly, after
 *  the previous hunk, searching from the previous hunk's offset. Chains
 *  never shift: their states must equal what was on disk. */
export function applyHunks(text: string, hunks: Hunk[], shift = false): string | undefined {
  // --- Split, remembering the final newline and the line ending ---
  const old = text.split('\n');
  // An empty old text gets a final newline unless a '\' line says otherwise.
  let finalNl = text === '' || (old.length > 1 && old[old.length - 1] === '');
  if (finalNl || text === '') old.pop();
  const crlf = old.length > 0 && old.every((l) => l.endsWith('\r'));
  const bare = (l: string | undefined) => (l === undefined ? undefined : l.endsWith('\r') ? l.slice(0, -1) : l);

  // --- Apply in order; a hunk's start is its first old line (0-based), or
  // for a pure insertion (oldLines 0) the line it follows ---
  const out: string[] = [];
  let pos = 0;
  let delta = 0;   // shift found for the previous hunk; later hunks start there
  for (const h of [...hunks].sort((a, b) => a.oldStart - b.oldStart)) {
    const stated = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
    // Without shift only the stated position is tried. With it, positions
    // at growing distance d, closer one first (above, then below).
    const ctx = h.lines.filter((l) => l[0] === ' ' || l[0] === '-').map((l) => bare(l.slice(1)));
    const fits = (q: number) => q >= pos && q + ctx.length <= old.length && ctx.every((c, j) => bare(old[q + j]) === c);
    const want = stated + (shift ? delta : 0);
    let start = -1;
    for (let d = 0; start < 0 && (d === 0 || (shift && (want - d >= pos || want + d <= old.length))); d++) {
      start = fits(want - d) ? want - d : fits(want + d) ? want + d : -1;
    }
    if (start < 0) return undefined;
    delta = start - stated;
    for (; pos < start; pos++) out.push(old[pos]!);
    let prev = '';
    for (const l of h.lines) {
      const c = l[0] ?? '', body = l.slice(1);
      if (c === ' ' || c === '-') {
        if (bare(old[pos]) !== bare(body)) return undefined;
        if (c === ' ') out.push(old[pos]!);
        pos++;
      } else if (c === '+') {
        out.push(crlf && !body.endsWith('\r') ? body + '\r' : body);
      } else if (c === '\\') {
        // "No newline at end of file": after a '-' line it was missing in
        // the old text (so the new one has it), else the new text lacks it.
        finalNl = prev === '-';
      } else return undefined;
      prev = c;
    }
  }
  for (; pos < old.length; pos++) out.push(old[pos]!);
  return out.join('\n') + (finalNl && out.length ? '\n' : '');
}

/** Read and parse the line at `ref`, if it lies under `roots.projects` and
 *  still answers `ref.id`. Why: payloads are parsed only when needed. */
async function readLine(ref: LineRef, roots: StateRoots): Promise<any | undefined> {
  if (!inside(ref.file, roots.projects) || !(ref.length > 0) || !(ref.offset >= 0)) return undefined;
  let fh;
  try {
    fh = await fs.open(ref.file, 'r');
    const buf = Buffer.allocUnsafe(ref.length);
    const { bytesRead } = await fh.read(buf, 0, ref.length, ref.offset);
    if (bytesRead !== ref.length) return undefined;
    const o = JSON.parse(buf.toString('utf8'));
    const answers = Array.isArray(o?.message?.content) && o.message.content.some((b: any) => b?.tool_use_id === ref.id);
    return answers ? o : undefined;
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

/** Hunks of `abs` in a parsed result line: the bashEditDiff entry whose
 *  filePath is `abs`, else Edit/Write structuredPatch of that file. */
function hunksOf(line: any, abs: string): Hunk[] | undefined {
  const r = line?.toolUseResult;
  if (!r || typeof r !== 'object') return undefined;
  const files = r.bashEditDiff?.files;
  const h = Array.isArray(files) ? files.find((f: any) => f?.filePath === abs)?.hunks
    : r.filePath === abs ? r.structuredPatch : undefined;
  return Array.isArray(h) && h.every((x: any) => x && Number.isInteger(x.oldStart) && Number.isInteger(x.oldLines) && Array.isArray(x.lines)) ? h : undefined;
}

/** One Patch step as loaded (see Patch): hunks with the bashEditDiff
 *  flags (created: the file was absent before; deleted: absent after), or
 *  the content of a Write that created the file. */
type Step = { k: 'hunks'; hunks: Hunk[]; created: boolean; deleted: boolean } | { k: 'write'; content: string };

/** The step a parsed result line holds for `abs`; undefined when it holds
 *  none or a malformed one. */
function stepOf(line: any, abs: string): Step | undefined {
  const r = line?.toolUseResult;
  if (!r || typeof r !== 'object') return undefined;
  if (!Array.isArray(r.bashEditDiff?.files) && r.filePath === abs && r.type === 'create') {
    return typeof r.content === 'string' ? { k: 'write', content: r.content } : undefined;
  }
  const hunks = hunksOf(line, abs);
  if (!hunks) return undefined;
  const f = Array.isArray(r.bashEditDiff?.files) ? r.bashEditDiff.files.find((x: any) => x?.filePath === abs) : undefined;
  return { k: 'hunks', hunks, created: f?.created === true, deleted: f?.deleted === true };
}

/** `step` applied to `text` (null = absent), hunks with shift; undefined
 *  when it does not fit. A creating step needs an absent or empty file, a
 *  deleting one must leave nothing (then the file is absent). */
function applyStep(text: string | null, step: Step): string | null | undefined {
  if (step.k === 'write') return text === null || text === '' ? step.content : undefined;
  if (step.created ? text !== null && text !== '' : text === null) return undefined;
  const out = applyHunks(text ?? '', step.hunks, true);
  if (out === undefined || !step.deleted) return out;
  return out === '' ? null : undefined;
}

/** The step that undoes `step`: hunks with '+' and '-' swapped and their
 *  ranges swapped, created and deleted swapped. A Write's content undoes
 *  into absence: as a deleting hunk over all its lines. Why: holdsPatch
 *  tests a change by undoing it. */
function reverseStep(step: Step): Step {
  if (step.k === 'write') {
    const lines = step.content ? step.content.split('\n') : [];
    const nl = step.content.endsWith('\n');
    if (nl) lines.pop();
    const body = lines.map((l) => `-${l}`).concat(nl || !lines.length ? [] : ['\\ No newline at end of file']);
    return { k: 'hunks', hunks: [{ oldStart: 1, oldLines: lines.length, newStart: 0, newLines: 0, lines: body }], created: false, deleted: true };
  }
  const flip: Record<string, string> = { '+': '-', '-': '+' };
  return {
    k: 'hunks', created: step.deleted, deleted: step.created,
    hunks: step.hunks.map((h) => ({ oldStart: h.newStart, oldLines: h.newLines, newStart: h.oldStart, newLines: h.oldLines,
      lines: h.lines.map((l) => (flip[l[0] ?? ''] ?? l[0] ?? '') + l.slice(1)) })),
  };
}

/** Stable text key of a StateRef, for the blob cache. */
export function stateKey(s: StateRef): string {
  const r = (x: LineRef) => [x.file, x.offset, x.length, x.id];
  return JSON.stringify([s.path, s.base.k, s.base.k === 'backup' ? s.base.file : r(s.base.at), s.patches.map(r)]);
}

/** One recorded change of a file, as Claude Code reported it, without a
 *  known state before it (History, see history.ts): the result lines of
 *  its calls, oldest first. Each line is read as:
 *   - a Write that created the file (type 'create'): its content replaces
 *     an absent or empty file and fits nothing else
 *   - otherwise the hunks of `path` (Edit/Write structuredPatch, Bash
 *     bashEditDiff), applied with shift
 *  Why not a StateRef: its base would be unknown (Bash-only turns have no
 *  backup, and the recorded states do not fit the hunks, see
 *  known-issues/hidden-work.md); a Patch is applied to whatever content
 *  the caller has, usually the index entry. */
export interface Patch { path: string; steps: LineRef[] }

/** Builds, hashes and (with caching) stores rebuilt states. `dir`
 *  undefined = caching off. */
export class StateStore {
  /** stateKey → blob id ('' = absent). Failures are not cached, so a
   *  payload line that appears later is retried. */
  private blobs = new Map<string, string>();
  private dirMade = false;

  constructor(readonly roots: StateRoots, readonly dir: string | undefined) {}

  /** Content of a state: null = file absent, undefined = cannot rebuild
   *  (line gone or rewritten, hunk mismatch, unreadable backup). */
  async load(s: StateRef): Promise<Buffer | null | undefined> {
    // --- Base ---
    let text: string | null;
    if (s.base.k === 'backup') {
      if (s.base.file === null) text = null;
      else {
        if (!inside(s.base.file, this.roots.history)) return undefined;
        try {
          text = await fs.readFile(s.base.file, 'utf8');
        } catch {
          return undefined;
        }
      }
    } else {
      const r = (await readLine(s.base.at, this.roots))?.toolUseResult;
      if (!r || typeof r !== 'object' || (r.filePath !== undefined && r.filePath !== s.path)) return undefined;
      if (s.base.k === 'written') {
        if (typeof r.content !== 'string') return undefined;
        text = r.content;
      } else if (typeof r.originalFile === 'string') text = r.originalFile;
      else if (r.originalFile === null && r.type === 'create') text = null;
      else return undefined;
    }

    // --- Patches ---
    for (const p of s.patches) {
      const hunks = hunksOf(await readLine(p, this.roots), s.path);
      if (!hunks) return undefined;
      const next = applyHunks(text ?? '', hunks);
      if (next === undefined) return undefined;
      text = next;
    }
    return text === null ? null : Buffer.from(text, 'utf8');
  }

  /** `content` (null = absent) with `p` applied, step by step, hunks with
   *  shift. undefined = a step does not fit (a line gone or rewritten, a
   *  hunk's lines found nowhere, a create onto a non-empty file) or a
   *  payload line is unreadable. Payload lines are read under
   *  roots.projects only, like load(). */
  async applyPatch(content: Buffer | null, p: Patch): Promise<Buffer | null | undefined> {
    const steps = await this.steps(p);
    if (!steps) return undefined;
    let text: string | null = content === null ? null : content.toString('utf8');
    for (const st of steps) {
      const next = applyStep(text, st);
      if (next === undefined) return undefined;
      text = next;
    }
    return text === null ? null : Buffer.from(text, 'utf8');
  }

  /** The loaded steps of `p`, oldest first; undefined when a line is
   *  unreadable or holds no step for p.path. */
  private async steps(p: Patch): Promise<Step[] | undefined> {
    const steps = await Promise.all(p.steps.map(async (at) => stepOf(await readLine(at, this.roots), p.path)));
    return steps.every((x) => x) ? steps as Step[] : undefined;
  }

  /** Does `content` already hold `p`'s change? Its steps undone newest
   *  first (reverseStep) must fit, and the change itself must not: a hunk
   *  without context or removed lines fits anywhere, so either direction
   *  fitting proves nothing, and the row stays listed. Why undoing: a
   *  Patch has no base to run a 3-way merge with. */
  async holdsPatch(content: Buffer | null, p: Patch): Promise<boolean> {
    const steps = await this.steps(p);
    if (!steps) return false;
    let text: string | null = content === null ? null : content.toString('utf8');
    for (const st of [...steps].reverse()) {
      const next = applyStep(text, reverseStep(st));
      if (next === undefined) return false;
      text = next;
    }
    return await this.applyPatch(content, p) === undefined;
  }

  /** Unified diff text of `p`, for rows whose patch does not fit the
   *  index: the change as Claude Code recorded it. `headers`: one line per
   *  step (its call's label and time). Unreadable steps are named, not
   *  skipped, so the text never looks complete when it is not. */
  async patchText(p: Patch, headers: string[]): Promise<string> {
    const out = [`--- a${p.path}`, `+++ b${p.path}`];
    for (const [i, at] of p.steps.entries()) {
      out.push(`# ${headers[i] ?? ''}`);
      const st = stepOf(await readLine(at, this.roots), p.path);
      if (!st) out.push('# (this change can no longer be read from the transcript)');
      else if (st.k === 'write') {
        const lines = st.content.split('\n');
        if (st.content.endsWith('\n')) lines.pop();
        out.push('# new file', `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`));
      } else {
        if (st.created) out.push('# new file');
        if (st.deleted) out.push('# deleted file');
        for (const h of st.hunks) out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines);
      }
    }
    return out.join('\n') + '\n';
  }

  /** Blob id of a state ('' = absent), cached by stateKey. With caching on,
   *  the content is also written to `<dir>/<blob id>`: to a temp name
   *  first, then renamed, so a reader never sees half a file. */
  async blob(s: StateRef): Promise<string | undefined> {
    const key = stateKey(s);
    const hit = this.blobs.get(key);
    if (hit !== undefined) return hit;
    const content = await this.load(s);
    if (content === undefined) return undefined;
    const id = content === null ? '' : blobId(content);
    if (this.dir && content) {
      const file = path.join(this.dir, id);
      try {
        await fs.access(file);
      } catch {
        try {
          if (!this.dirMade) await fs.mkdir(this.dir, { recursive: true });
          this.dirMade = true;
          const tmp = `${file}.${process.pid}.tmp`;
          await fs.writeFile(tmp, content);
          await fs.rename(tmp, file);
        } catch {
          return undefined;
        }
      }
    }
    this.blobs.set(key, id);
    return id;
  }

  /** Stored file of a built state; undefined with caching off or when
   *  absent. */
  file(blob: string): string | undefined {
    return this.dir && blob ? path.join(this.dir, blob) : undefined;
  }

  /** Delete stored files no current model references, and forget their
   *  cache entries (a later blob() writes them again). Why: states of
   *  committed or rewound work are never needed again. */
  async prune(keep: Set<string>): Promise<void> {
    const dir = this.dir;
    if (!dir) return;
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const gone = new Set<string>();
    await Promise.all(names.map(async (n) => {
      if (keep.has(n) || n.endsWith('.tmp')) return;
      await fs.rm(path.join(dir, n), { force: true }).catch(() => {});
      gone.add(n);
    }));
    if (gone.size) for (const [k, b] of this.blobs) if (gone.has(b)) this.blobs.delete(k);
  }
}

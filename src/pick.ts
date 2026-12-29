// Cherry-picking: every pick, of every node, stages a diff into the index
// of this window's worktree. The working tree is never read to decide
// anything and never written.
//   1. plan (StagePlan): per file the changes to merge into its index entry
//      - same worktree, from its chains: planStage (what the pick builds
//        on, and its own changes alone)
//      - History turns, from the History chains: planHistory (the same,
//        with recorded patches)
//      - anything else (commits, other worktrees' steps, worktree rows,
//        gone steps): planChanges, per file first left side → last right
//        side
//   2. prepareStage: merge each change into the entry (3-way, objects
//      only); a conflict becomes stages 1-3, a patch that does not fit
//      refuses
//   3. writeStage: the index records
// A pick that cannot apply as a whole throws PickError and changes
// nothing. No refs and no CHERRY_PICK_HEAD are written. Sources (backups
// under the Claude config dir, stored states, the source worktree's
// files) are only read.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { blobId, hashBlob, hashFile, indexEntries, indexRecord, mergeBlobs, refreshIndex, revParse, show, updateIndex } from './git';
import type { Chains, FileChange, Group, Side } from './model';
import type { Patch, StateStore } from './states';

/** Why a pick was refused. Each kind has one action that clears it. */
type Cause = 'unmerged' | 'unloadable' | 'stale' | 'collide' | 'nofit';

const ACTIONS: Record<Cause, string> = {
  unmerged: 'Resolve the existing conflicts (Merge Changes in Source Control) and stage the results.',
  unloadable: 'Leave the listed files out: pick the other steps separately, or apply that change by hand.',
  stale: 'Wait for the view to refresh, then pick again.',
  collide: 'Stage the earlier work too, or pick the groups one at a time.',
  nofit: 'Stage the work the turn builds on first, or apply its recorded change by hand (Open Changes shows it).',
};

/** A refused pick: what stands in the way, and what the user can do about
 *  it. Thrown before anything but objects is written. */
export class PickError extends Error {
  constructor(readonly causes: string[], readonly actions: string[]) {
    super(causes.join(' '));
  }
}

/** PickError from per-file problems; each needed action is listed once. */
function refuse(problems: { cause: Cause; text: string }[]): PickError {
  return new PickError(problems.map((p) => p.text), [...new Set(problems.map((p) => ACTIONS[p.cause]))]);
}

export interface PickResult {
  empty: boolean;                                 // the change is already in the index
  cancelled?: boolean;                            // the user declined to stage conflicts; nothing changed
  conflicts: { path: string; kind: string }[];    // staged as conflict stages (the files on disk unchanged)
}

// --- Plans ---


/** One change of a planned file, merged into the index entry as a diff:
 *  base → side, or a History patch. Blobs: '' = absent; baseBlob
 *  undefined = not known before loading (commit sides). `root`: the
 *  worktree whose files disk sides name (default: the target). */
export type StageChange = { base: Side; baseBlob?: string | undefined; side: Side; blob: string; root?: string } | { patch: Patch };

/** A planned file: `index` = the expected index blob now; `changes` are
 *  merged in order, each onto the result of the one before. */
export interface StageFile { path: string; index: string; changes: StageChange[] }

/** A planned pick.
 *   - files: with everything it builds on (one change per file)
 *   - needs: groups the pick builds on that are not part of it (shown above
 *     it in the view); empty when it can be applied as is
 *   - alone: the picked groups' own changes only; per file one change per
 *     run of picked links, so the links in between (other groups' work)
 *     are never applied. Only differs from `files` when needs is not empty.
 *  Every StageFile's `index` is the entry the plan was made against. */
export interface StagePlan { files: StageFile[]; needs: Group[]; alone: StageFile[] }

/** Plan a pick with no chains to place it in (commits, other worktrees'
 *  steps, worktree rows, gone steps), against the index of `target`: per
 *  file one change, from the first left side to the last right side of
 *  `groups` in order (each row's left side is the previous row's right
 *  side, so that is their sum). A commit row of a rename (its left side
 *  names another path, see model.ts commit rows) is a removal of the old
 *  path plus an addition of the new one. Disk sides are read from `root`. */
export async function planChanges(target: string, root: string, groups: Group[]): Promise<StagePlan> {
  const first = new Map<string, { side: Side; blob: string | undefined }>(), last = new Map<string, { side: Side; blob: string }>();
  const change = (p: string, left: Side, lb: string | undefined, right: Side, rb: string) => {
    if (!first.has(p)) first.set(p, { side: left, blob: lb });
    last.set(p, { side: right, blob: rb });
  };
  for (const g of groups) {
    for (const f of g.files) {
      if (f.left.k === 'git' && f.left.path !== f.path) {
        change(f.left.path, f.left, undefined, { k: 'none' }, '');
        change(f.path, { k: 'none' }, '', f.right, f.rightBlob ?? '');
      } else change(f.path, f.left, f.leftBlob, f.right, f.rightBlob ?? '');
    }
  }
  const { entries, unmerged } = await indexEntries(target, [...last.keys()]);
  if (unmerged.size) throw refuse([...unmerged].map((p) => ({ cause: 'unmerged' as const, text: `${p} has unresolved conflicts.` })));
  const files = [...last].map(([p, r]): StageFile => {
    const l = first.get(p)!;
    return { path: p, index: entries.get(p)?.oid ?? '', changes: [{ base: l.side, baseBlob: l.blob, side: r.side, blob: r.blob, root }] };
  });
  return { files, needs: [], alone: files };
}


/** Plan staging `groups` of the worktree `root` into its own index, from
 *  its chains (model.ts, G1-G3). Per file the change runs from link i to
 *  the last picked link j:
 *   1. paths = files of the groups; their index entries; a conflicted path
 *      refuses ('unmerged')
 *   2. per path: index == the right blob of j or a later link → staged
 *      already, left out; else i = last link ≤ j whose left blob is the
 *      index's (the merge then gives j's right side as is), none → the
 *      first picked link (the index is on no chain state: merged as a
 *      diff); unpicked groups of links i..j → needs
 *   3. needs bring their own files: repeat with groups ∪ needs until no
 *      new group appears (everything the pick builds on)
 *  `alone` comes from the first round (the picked groups only): runs whose
 *  end, or a later link, the index already holds are left out.
 *  Groups are compared by id: the view's group objects may be copies
 *  (tidy). */
export async function planStage(root: string, chains: Chains, groups: Group[]): Promise<StagePlan> {
  const picked = new Map(groups.map((g) => [g.id, g]));
  const needs: Group[] = [];
  let alone: StageFile[] | undefined;
  const change = (a: FileChange, b: FileChange): StageChange => ({ base: a.left, baseBlob: a.leftBlob ?? '', side: b.right, blob: b.rightBlob ?? '' });
  for (;;) {
    // --- Index entries of every file of the pick ---
    const paths = [...new Set([...picked.values()].flatMap((g) => g.files.map((f) => f.path)))];
    const { entries, unmerged } = await indexEntries(root, paths);
    const problems: { cause: Cause; text: string }[] = [];
    const files: StageFile[] = [];
    const own: StageFile[] = [];
    const more: Group[] = [];

    // --- Per file: where the index is in the chain, and what lies between ---
    for (const rel of paths) {
      if (unmerged.has(rel)) {
        problems.push({ cause: 'unmerged', text: `${rel} has unresolved conflicts.` });
        continue;
      }
      const links = chains.get(rel) ?? [];
      const j = lastIndex(links, (l) => picked.has(l.g.id));
      if (j < 0) {
        problems.push({ cause: 'stale', text: `${rel} is no longer part of the shown work.` });
        continue;
      }
      const index = entries.get(rel)?.oid ?? '';
      // Staged already: the index is at this link's end or past it (with
      // hideStaged off, staged links stay shown).
      const staged = (k: number) => links.slice(k).some((l) => l.f.rightBlob === index);
      if (staged(j)) continue;
      let i = j;
      while (i >= 0 && links[i]!.f.leftBlob !== index) i--;
      if (i < 0) i = links.findIndex((l) => picked.has(l.g.id));
      for (let k = i; k < j; k++) {
        const g = links[k]!.g;
        if (!picked.has(g.id) && !more.some((x) => x.id === g.id)) more.push(g);
      }
      files.push({ path: rel, index, changes: [change(links[i]!.f, links[j]!.f)] });

      // --- Own changes: runs of picked links, not yet staged ---
      if (alone) continue;
      const changes: StageChange[] = [];
      for (let k = 0; k <= j; k++) {
        if (!picked.has(links[k]!.g.id)) continue;
        let e = k;
        while (e + 1 <= j && picked.has(links[e + 1]!.g.id)) e++;
        if (!staged(e)) changes.push(change(links[k]!.f, links[e]!.f));
        k = e;
      }
      own.push({ path: rel, index, changes });
    }
    if (problems.length) throw refuse(problems);
    alone ??= own;
    if (!more.length) return { files, needs, alone };
    for (const g of more) picked.set(g.id, g);
    needs.push(...more);
  }
}

/** Index of the last element `pred` accepts, -1 if none. */
function lastIndex<T>(xs: T[], pred: (x: T) => boolean): number {
  for (let i = xs.length - 1; i >= 0; i--) if (pred(xs[i]!)) return i;
  return -1;
}

/** Raw content of the file at `abs` and whether it is a symlink (then the
 *  content is the link's target, as git stores it). */
async function diskContent(abs: string): Promise<{ content: Buffer; link: boolean } | undefined> {
  try {
    const st = await fs.lstat(abs);
    if (st.isSymbolicLink()) return { content: Buffer.from(await fs.readlink(abs)), link: true };
    return { content: await fs.readFile(abs), link: false };
  } catch {
    return undefined;
  }
}

/** Blob id of a plan side, written to the object store of `root` (the
 *  target; worktrees share it); '' = absent. `src`: the worktree whose
 *  file a disk side names. `blob`: the planned blob id, which a disk side
 *  must still have. Throws 'stale' (the file changed) or anything else
 *  (cannot be loaded).
 *   - backup: hashFile with --path (filters as `git add`)
 *   - disk: written like a backup; a symlink unfiltered (`link` set)
 *   - state: load + hashBlob; none: ''
 *   - git: a blob id, or `rev:path` (commit rows), resolved */
async function planBlob(root: string, src: string, rel: string, side: Side, blob: string, store: StateStore): Promise<{ oid: string; link: boolean }> {
  switch (side.k) {
    case 'none': return { oid: '', link: false };
    case 'git': {
      if (!side.obj.includes(':')) return { oid: side.obj, link: false };
      const oid = await revParse(root, side.obj);
      if (!oid) throw new Error('unloadable');
      return { oid, link: false };
    }
    case 'backup': return { oid: await hashFile(root, side.file, rel), link: false };
    case 'state': {
      const c = await store.load(side.ref);
      if (c === undefined) throw new Error('unloadable');
      return { oid: c === null ? '' : await hashBlob(root, c), link: false };
    }
    case 'disk': {
      const abs = path.join(src, rel);
      const d = await diskContent(abs);
      if (!d || blobId(d.content) !== blob) throw new Error('stale');
      return { oid: d.link ? await hashBlob(root, d.content) : await hashFile(root, abs, rel), link: d.link };
    }
    case 'patched': case 'patch': throw new Error('unloadable');   // a patch is applied, never a side (see prepareStage)
  }
}

/** `p` applied to the index entry `ours` (blob id, '' = absent): the new
 *  blob id ('' = removed), or undefined when it does not fit. */
async function patchEntry(root: string, ours: string, p: Patch, store: StateStore): Promise<string | undefined> {
  const out = await store.applyPatch(ours ? await show(root, ours) : null, p);
  return out === undefined ? undefined : out === null ? '' : hashBlob(root, out);
}

/** The change base → theirs merged into the index entry `ours` (blob ids,
 *  '' = absent): the merged blob id ('' = removed), or undefined on a
 *  conflict. Shortcuts first (no git call): an index at the change's start
 *  takes theirs; an index equal to theirs keeps it. A deletion or an
 *  absent side against a differing entry is a conflict: no line merge can
 *  express it. */
async function mergeEntry(root: string, ours: string, base: string, theirs: string): Promise<string | undefined> {
  if (ours === base) return theirs;
  if (ours === theirs) return ours;
  if (!ours || !theirs) return undefined;
  const r = await mergeBlobs(root, ours, base || await hashBlob(root, Buffer.alloc(0)), theirs, ['index', 'base', 'step']);
  return r.conflicts ? undefined : hashBlob(root, r.content);
}

/** A staging prepared from planned files: objects written, the index not
 *  yet. `records`: clean entries; `conflicts`: entries that need stages. */
export interface PreparedStage {
  records: string[];
  conflicts: { path: string; mode: string; stages: [string, string, string] }[];
  zero: string;   // the null object id, for removal records
}

/** Prepare planned files (StagePlan.files or .alone): merge each file's
 *  changes into its index entry, writing only objects. Why separate from
 *  writeStage: the caller can tell, before anything is staged, whether a
 *  plan conflicts.
 *   1. each path's index blob must still be the plan's ('stale' otherwise)
 *   2. blobs of base and side (planBlob); a disk side must still hash to
 *      the planned blob ('stale')
 *   3. mergeEntry per change, in order. A conflicting change gets stages
 *      (its base, the entry so far, its side); the file's later changes
 *      are then merged onto that side, so the conflict holds all of them.
 *      One that conflicts there too refuses: the picked changes collide
 *      with each other without the work between them.
 *  Mode: from the index entry, 100644 for new files, 120000 for new
 *  links. */
export async function prepareStage(root: string, files: StageFile[], store: StateStore): Promise<PreparedStage> {
  const { entries, unmerged } = await indexEntries(root, files.map((f) => f.path));
  const problems: { cause: Cause; text: string }[] = [];
  const out: PreparedStage = { records: [], conflicts: [], zero: '0'.repeat(files.find((f) => f.index)?.index.length ?? 40) };

  for (const f of files) {
    if (!f.changes.length) continue;
    const cur = entries.get(f.path);
    if (unmerged.has(f.path) || (cur?.oid ?? '') !== f.index) {
      problems.push({ cause: 'stale', text: `${f.path} was staged or changed since the view was built.` });
      continue;
    }
    // --- Blobs of every change (objects only) ---
    // A patch change stays as it is: it is applied, not merged.
    let blobs: ({ base: string; side: { oid: string; link: boolean } } | { patch: Patch })[];
    try {
      // The base is never the disk (the disk ends every chain).
      blobs = await Promise.all(f.changes.map(async (c) => ('patch' in c ? c : {
        base: c.baseBlob !== undefined && c.baseBlob === f.index ? f.index : (await planBlob(root, c.root ?? root, f.path, c.base, c.baseBlob ?? '', store)).oid,
        side: await planBlob(root, c.root ?? root, f.path, c.side, c.blob, store),
      })));
    } catch (e) {
      problems.push((e as Error).message === 'stale'
        ? { cause: 'stale', text: `${f.path} changed on disk since the view was built.` }
        : { cause: 'unloadable', text: `${f.path}: the step's content can no longer be loaded.` });
      continue;
    }

    // --- Merge in order; after a conflict, later changes go onto its side ---
    // A patch has no base for conflict stages: it fits the entry so far,
    // or the pick is refused.
    const last = blobs.at(-1)!;
    const mode = cur?.mode ?? ('side' in last && last.side.link ? '120000' : '100644');
    let ours = f.index;
    let clash: [string, string, string] | undefined;
    let collide = false, nofit = false;
    for (const b of blobs) {
      if ('patch' in b) {
        const next = clash ? undefined : await patchEntry(root, ours, b.patch, store).catch(() => undefined);
        if (next === undefined) {
          nofit = true;
          break;
        }
        ours = next;
        continue;
      }
      if (clash) {
        const t = await mergeEntry(root, clash[2], b.base, b.side.oid);
        if (t === undefined) collide = true;
        else clash[2] = t;
        continue;
      }
      const m = await mergeEntry(root, ours, b.base, b.side.oid);
      if (m === undefined) clash = [b.base, ours, b.side.oid];
      else ours = m;
    }
    if (nofit) problems.push({ cause: 'nofit', text: `${f.path}: the recorded change does not fit the staged content.` });
    else if (collide) problems.push({ cause: 'collide', text: `${f.path}: the picked changes collide with each other without the work between them.` });
    else if (clash) out.conflicts.push({ path: f.path, mode, stages: clash });
    else if (ours !== f.index) out.records.push(indexRecord({ path: f.path, mode, oid: ours }, 0, out.zero));
  }
  if (problems.length) throw refuse(problems);
  return out;
}

/** Plan picking History turns (history.ts) from the History chains of
 *  their worktree (WorktreeModel.historyChains), against the index of
 *  `target`: per file the patches in turn order.
 *   - needs: turns not picked whose fitting rows lie before a picked row
 *            of the same file, closed over their own files (a needed turn
 *            brings what it builds on); files: with them; alone: the
 *            picked turns' own rows
 *  A picked turn with a row that fits in no order refuses ('nofit'): even
 *  the earlier turns cannot make it apply. A needed turn's misfit rows are
 *  left out: they would apply to nothing either. Groups are compared by id
 *  (tidy may copy). Paths are relative, so another worktree's turns apply
 *  to the same path here (their result lines name the source's absolute
 *  path, which only selects the file within them). */
export async function planHistory(target: string, chains: Chains, groups: Group[]): Promise<StagePlan> {
  const bad = groups.flatMap((g) => g.files.filter((f) => !f.patch || f.warn).map((f) => f.path));
  if (bad.length) throw refuse(bad.map((p) => ({ cause: 'nofit' as const, text: `${p}: the recorded change fits the staged content in no order, or part of it was not recorded.` })));
  const picked = new Map(groups.map((g) => [g.id, g]));
  const needs: Group[] = [];

  // --- Closure: rows before the last picked row of each file ---
  for (let grew = true; grew;) {
    grew = false;
    for (const rows of chains.values()) {
      const last = rows.map((r) => picked.has(r.g.id)).lastIndexOf(true);
      for (const r of rows.slice(0, Math.max(0, last))) {
        if (picked.has(r.g.id)) continue;
        picked.set(r.g.id, r.g);
        needs.push(r.g);
        grew = true;
      }
    }
  }

  // --- Patches per path, in chain (turn) order ---
  const own = new Set(groups.map((g) => g.id));
  const all = new Map<string, Patch[]>(), alone = new Map<string, Patch[]>();
  const push = (m: Map<string, Patch[]>, p: string, x: Patch) => {
    let l = m.get(p);
    if (!l) m.set(p, (l = []));
    l.push(x);
  };
  for (const [p, rows] of chains) {
    for (const r of rows) {
      if (!picked.has(r.g.id)) continue;
      push(all, p, r.f.patch!);
      if (own.has(r.g.id)) push(alone, p, r.f.patch!);
    }
  }
  const { entries, unmerged } = await indexEntries(target, [...all.keys()]);
  if (unmerged.size) throw refuse([...unmerged].map((p) => ({ cause: 'unmerged' as const, text: `${p} has unresolved conflicts.` })));
  const stage = (m: Map<string, Patch[]>) => [...m].map(([p, patches]): StageFile => ({ path: p, index: entries.get(p)?.oid ?? '', changes: patches.map((patch) => ({ patch })) }));
  return { files: stage(all), needs: needs.sort((x, y) => x.time - y.time), alone: stage(alone) };
}

/** Write a prepared staging into the index of `root`: clean entries, and
 *  conflicts as stages 1-3 (the disk unchanged). The caller asks the user
 *  about conflicts first. */
export async function writeStage(root: string, p: PreparedStage): Promise<PickResult> {
  if (!p.records.length && !p.conflicts.length) return { empty: true, conflicts: [] };
  const records = [...p.records];
  for (const c of p.conflicts) {
    records.push(indexRecord({ path: c.path, mode: '0', oid: '' }, 0, p.zero));
    c.stages.forEach((oid, n) => { if (oid) records.push(indexRecord({ path: c.path, mode: c.mode, oid }, n + 1, p.zero)); });
  }
  await updateIndex(root, records);
  await refreshIndex(root);
  return { empty: false, conflicts: p.conflicts.map((c) => ({ path: c.path, kind: 'content' })) };
}

// History: every turn of the sessions tied to a worktree, within the gone
// window (worktrack.goneDays), with the changes Claude Code recorded for
// it. Why: a chain link spans every edit between two recorded states and
// is credited to its newest edit's maker (model.ts makerOf), so older
// turns can lose their nodes; their boundaries cannot be rebuilt when
// they edit through shell commands (known-issues/hidden-work.md).
//   History → [(sessions →) turns → files]
// A turn's file row is a Patch (states.ts): the result lines of its calls
// on that file, in time order. Rows are judged in turn order, per file,
// on a running content that starts at the index entry (like staging the
// turns top-down):
//   - held:   the index already holds it (holdsPatch): row hidden; a turn
//             without rows is hidden
//   - fits:   it applies to the running content, which then includes it.
//             The diff shows running before → after; the rows it builds
//             on are the file's earlier fitting rows (History chains)
//   - no fit: it applies to nothing; marked, and the row opens the
//             recorded patch as text. So does a row with a call whose
//             change was not recorded
// Turn marks (view tones): warn (orange) = some row fits nothing, even
// with the earlier turns; clean (green) = every row applies to the index
// alone; plain otherwise (it needs earlier turns). A warned turn that
// started before HEAD's commit is `old`: probably committed and later
// rewritten, so it is faded instead.
// Cherry-Pick (pick.ts planHistory, actions.ts): index only, from the
// chains; the disk is never written. A turn whose prompt owns no chain
// group of model.ts is "folded".
// Pure data: no vscode imports.
// model.ts imports this module and this one imports model.ts helpers:
// the cycle is safe because neither uses the other at load time.
import * as path from 'node:path';
import type { Checkpoint, FileEdit } from './claude';
import { blobStatus, clock, rel, sortFiles, tidy } from './model';
import type { Chains, Container, FileChange, Group, Item, Side } from './model';
import { blobId } from './git';
import type { Patch, StateStore } from './states';

/** The Patch of one turn's edits of one file, and whether every edit is
 *  in it. Why `complete`: an edit without payload (how 'other', or no
 *  result line) cannot be replayed, so its row must not be picked. */
function patchOf(abs: string, edits: FileEdit[]): { patch: Patch; complete: boolean } {
  const steps = edits.flatMap((e) => (e.at && e.how !== 'other' ? [e.at] : []));
  return { patch: { path: abs, steps }, complete: steps.length === edits.length };
}

/** Header line of an edit in a patch text: its call's label and time. */
function header(e: FileEdit): string {
  return `${e.call.label || e.call.tool} (${new Date(e.call.time).toLocaleString()})`;
}

/** Stable key of a patch, for the caches. */
function patchKey(p: Patch): string {
  return JSON.stringify([p.path, p.steps.map((s) => [s.file, s.offset, s.length, s.id])]);
}

// --- Caches ---
// Patches never change and a content is named by its blob id, so answers
// are reused across refreshes. Why also contents: the running content of
// a file is the input of the next row; recomputing it means re-reading
// every earlier payload. Both cleared when full (bounded like model.ts
// mergeCache); contents by total size.
/** `${base blob}|${patch key}` → result blob ('' = absent), or false (no fit). */
const applyCache = new Map<string, string | false>();
/** `${base blob}|${patch key}` → does the base hold the patch. */
const heldCache = new Map<string, boolean>();
const CACHE_MAX = 16384;
const contentCache = new Map<string, Buffer | null>();
let contentBytes = 0;
const CONTENT_MAX = 64 << 20;

/** Remember a content by blob id. */
function keepContent(blob: string, c: Buffer | null): void {
  if (contentCache.has(blob)) return;
  if (contentBytes > CONTENT_MAX) {
    contentCache.clear();
    contentBytes = 0;
  }
  contentCache.set(blob, c);
  contentBytes += c?.length ?? 0;
}

/** A content as known: blob id and bytes (null = absent). */
interface Content { blob: string; c: Buffer | null }

export interface HistoryInput {
  root: string;                                    // the worktree
  checkpoints: Map<string, Checkpoint[]>;          // every session
  own: (abs: string) => boolean;                   // file lies in this worktree (ownerOf)
  ignored: ReadonlySet<string>;                    // worktree-relative paths git ignores
  indexOf: (p: string) => string;                  // index blob id of a path ('' = absent)
  content: (blob: string) => Promise<Buffer | null>;   // content of an index blob ('' → null = absent)
  shownTurns: ReadonlySet<string>;                 // `${sessionId}|${messageId}` of turns owning a chain group
  since: number;                                   // goneSince: older turns are left out
  headTime: number;                                // HEAD's commit time (epoch ms; 0 = unknown)
  sessionLabel: (sessionId: string) => string;
  states: StateStore;
}

/** Build the History section of one worktree and its chains (per path,
 *  the fitting rows in turn order), or undefined when no turn is left.
 *  Turns oldest first; per session a container when 2 or more sessions
 *  have turns (R2), then tidy (R1) below the section. */
export async function buildHistory(inp: HistoryInput): Promise<{ section: Container; chains: Chains } | undefined> {
  const { root, states } = inp;

  // --- Content helpers (cached, see Caches) ---
  const indexContent = async (blob: string): Promise<Content> => {
    if (!contentCache.has(blob)) keepContent(blob, await inp.content(blob));
    return { blob, c: contentCache.get(blob)! };
  };
  // `p` applied to `base`; undefined = no fit. Content is recomputed
  // only when the cache dropped it.
  const apply = async (base: Content, p: Patch, key: string): Promise<Content | undefined> => {
    const k = `${base.blob}|${key}`;
    const hit = applyCache.get(k);
    if (hit === false) return undefined;
    if (hit !== undefined && contentCache.has(hit)) return { blob: hit, c: contentCache.get(hit)! };
    const out = await states.applyPatch(base.c, p);
    const blob = out === undefined ? false : out === null ? '' : blobId(out);
    if (applyCache.size >= CACHE_MAX) applyCache.clear();
    applyCache.set(k, blob);
    if (blob === false) return undefined;
    keepContent(blob, out!);
    return { blob, c: out! };
  };
  const held = async (base: Content, p: Patch, key: string): Promise<boolean> => {
    const k = `${base.blob}|${key}`;
    let h = heldCache.get(k);
    if (h === undefined) {
      h = await states.holdsPatch(base.c, p);
      if (heldCache.size >= CACHE_MAX) heldCache.clear();
      heldCache.set(k, h);
    }
    return h;
  };

  // --- Turns: since the window's start, with edits of own, tracked files;
  // in time order over all sessions (the order rows build on each other) ---
  const turns: { sid: string; cp: Checkpoint; byFile: Map<string, FileEdit[]> }[] = [];
  for (const [sid, cps] of inp.checkpoints) {
    for (const cp of cps) {
      if (cp.time < inp.since) continue;
      const byFile = new Map<string, FileEdit[]>();
      for (const e of cp.edits) {
        if (!inp.own(e.abs)) continue;
        const p = rel(root, e.abs);
        if (inp.ignored.has(p)) continue;
        let l = byFile.get(p);
        if (!l) byFile.set(p, (l = []));
        l.push(e);
      }
      if (byFile.size) turns.push({ sid, cp, byFile });
    }
  }
  turns.sort((a, b) => a.cp.time - b.cp.time);

  // --- Rows in turn order, per file on its running content ---
  // running: index + every earlier fitting row; built: their patches
  // (the left side of the next row).
  const running = new Map<string, { index: string; cur: Content; built: Patch[] }>();
  const fitting = new Map<FileChange, string>();   // fitting row → its path (for the chains)
  const perSession = new Map<string, Group[]>();
  const order: FileChange[] = [];                  // fitting rows in turn order
  const groupOf = new Map<FileChange, Group>();
  for (const { sid, cp, byFile } of turns) {
    const files: FileChange[] = [];
    let alone = true;
    for (const [p, edits] of byFile) {
      edits.sort((a, b) => a.call.time - b.call.time);
      const abs = path.join(root, p);
      const { patch, complete } = patchOf(abs, edits);
      const text: FileChange = {
        path: p, status: 'M', left: { k: 'none' }, warn: true, patch,
        right: { k: 'patch', patch, headers: edits.filter((e) => e.at && e.how !== 'other').map(header) },
      };
      if (!complete || !patch.steps.length) {
        files.push(text);
        continue;
      }
      let r = running.get(p);
      try {
        if (!r) {
          const index = inp.indexOf(p);
          running.set(p, (r = { index, cur: await indexContent(index), built: [] }));
        }
        const key = patchKey(patch);
        const base = await indexContent(r.index);
        if (await held(base, patch, key)) continue;
        const out = await apply(r.cur, patch, key);
        if (!out) {
          files.push(text);
          continue;
        }
        if (out.blob === r.cur.blob) continue;   // changes nothing here
        // With nothing built yet the running content is the index: out is
        // the alone answer already.
        if (r.built.length && !await apply(base, patch, key)) alone = false;
        const side = (built: Patch[], c: Content): Side => (!c.blob ? { k: 'none' }
          : built.length ? { k: 'patched', cwd: root, blob: r!.index, patches: built } : { k: 'git', obj: r!.index, path: p });
        const f: FileChange = {
          path: p, status: blobStatus(r.cur.blob, out.blob),
          left: side(r.built, r.cur), right: side([...r.built, patch], out),
          leftBlob: r.cur.blob, rightBlob: out.blob, patch,
        };
        r.cur = out;
        r.built = [...r.built, patch];
        files.push(f);
        fitting.set(f, p);
        order.push(f);
      } catch {
        files.push(text);   // unreadable index blob or payload: shown, not pickable
      }
    }
    if (!files.length) continue;

    // --- The turn's group ---
    const warn = files.some((f) => f.warn);
    const folded = !inp.shownTurns.has(`${sid}|${cp.messageId}`);
    const old = warn && cp.time < inp.headTime;
    const calls = [...new Set(cp.edits.filter((e) => byFile.has(rel(root, e.abs))).map((e) => e.call.label).filter((x) => x))];
    const g: Group = {
      id: `h:${root}:${sid}:${cp.messageId}`,
      kind: 'history',
      label: cp.prompt || 'Turn',
      description: [clock(cp.time), folded ? 'folded' : ''].filter((x) => x).join(' · '),
      tooltip: `${cp.prompt}\n\nSession: ${inp.sessionLabel(sid)}\n${new Date(cp.time).toLocaleString()}`
        + (calls.length ? `\n\nCalls:\n${calls.slice(0, 12).map((c) => `• ${c}`).join('\n')}${calls.length > 12 ? `\n• … ${calls.length - 12} more` : ''}` : '')
        + (folded ? '\n\nFolded: this turn has no group of its own; its changes are part of later groups\' rows.' : '')
        + (old ? '\n\nMade before HEAD\'s commit and fits nothing: probably committed, then rewritten.'
          : warn ? '\n\nSome changes fit the staged content in no order: they cannot be picked.'
          : alone ? '\n\nApplies cleanly to the staged content.' : '\n\nBuilds on earlier turns that are not staged.'),
      time: cp.time,
      warn,
      clean: !warn && alone,
      old,
      folded,
      files: sortFiles(files),
    };
    for (const f of files) groupOf.set(f, g);
    let list = perSession.get(sid);
    if (!list) perSession.set(sid, (list = []));
    list.push(g);
  }
  if (!perSession.size) return undefined;

  // --- Chains: per path, the fitting rows in turn order ---
  const chains: Chains = new Map();
  for (const f of order) {
    const p = fitting.get(f)!;
    let l = chains.get(p);
    if (!l) chains.set(p, (l = []));
    l.push({ g: groupOf.get(f)!, f });
  }

  // --- Levels: sessions by their first turn, turns oldest first ---
  const sessions = [...perSession].sort((a, b) => a[1][0]!.time - b[1][0]!.time);
  const children: Item[] = sessions.length < 2 ? [...sessions[0]![1]] : sessions.map(([sid, gs]): Container => ({
    kind: 'session', id: `hss:${root}:${sid}`, sessionId: sid, label: inp.sessionLabel(sid), description: '',
    tooltip: `Session: ${inp.sessionLabel(sid)} (${sid})`, children: gs,
  }));
  const n = sessions.reduce((k, [, gs]) => k + gs.length, 0);
  return {
    section: {
      kind: 'history', id: `hs:${root}`, sessionId: '', label: 'History', description: `${n} turn${n > 1 ? 's' : ''}`,
      tooltip: 'Changes Claude Code recorded for each turn, in order, as they would stage onto the index. Green: applies cleanly alone; '
        + 'orange: fits in no order; faded: made before HEAD\'s commit and fits nothing. Turns whose changes are staged already are hidden.',
      children: tidy(children),
    },
    chains,
  };
}

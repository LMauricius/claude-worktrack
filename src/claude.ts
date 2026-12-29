// Read-only view of Claude Code's local data: transcripts (agents, prompts,
// checkpoints) and the live session registry. Nothing here writes to ~/.claude.
//
// Sources (all internal Claude Code formats, so every parser tolerates
// missing fields and unknown line types):
//   <config>/projects/<dir>/<session>.jsonl                      main session transcript
//   <config>/projects/<dir>/<session>/subagents/agent-<id>.jsonl (+ .meta.json)
//   <config>/file-history/<session>/<hash>@v<n>                  checkpoint backups
//   <config>/sessions/<pid>.json                                 live sessions (status, name)
//
// Checkpoint model (what Claude's /rewind restores):
//   - Each submitted prompt writes a `file-history-snapshot` line (messageId =
//     the prompt's uuid). trackedFileBackups[path] = backup of that file as it
//     was when the prompt was submitted; backupFileName null = file absent.
//   - A file first edited during a turn adds a `file-history-delta` line
//     (snapshotMessageId = that turn's prompt) with its pre-edit backup.
//   - Repeated snapshot lines with the same messageId are merged, later
//     entries winning.
//   - Paths are absolute, or relative to the session's cwd (seen in older
//     transcripts); they are resolved when checkpoints are built, because
//     the cwd arrives with the first prompt, after the first snapshot.
//   So turn k's "before" state = snapshot k + deltas of k, and its "after"
//   state = snapshot k+1 of the same session (without the deltas of k+1,
//   which belong to files first touched in turn k+1). The newest turn has no
//   "after" yet: its work shows under a Current node.
//
// Every project dir is scanned, because a session is filed under the dir it
// started in, not under the files it edits (/add-dir, absolute paths). A
// session is tied to a worktree when its cwd lies there or one of its
// checkpoints tracks a file there; untied sessions are parsed (so their
// tails stay incremental) but never reported.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** The worktree that owns `p`: longest root that equals p or contains it.
 *  Why: linked worktrees often live inside the main one
 *  (.claude/worktrees/x), so a plain prefix test would claim them for main. */
export function ownerOf(p: string, roots: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const r of roots) {
    if ((p === r || p.startsWith(r.endsWith('/') ? r : r + '/')) && (!best || r.length > best.length)) best = r;
  }
  return best;
}

/** One-line label and source of a prompt. Why: prompts may be slash commands
 *  or shell (`!`) prompts wrapped in XML-ish tags, or command output that is
 *  no prompt at all (undefined). */
function promptOf(content: unknown): Prompt | undefined {
  let text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join(' ')
    : '';
  if (text.startsWith('<local-command-') || text.startsWith('<bash-std')) return undefined;
  let source: PromptSource = 'user';
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
  const sh = cmd ? null : /^<bash-input>([^]*?)(?:<\/bash-input>|$)/.exec(text);
  if (cmd) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text);
    text = `${cmd[1]} ${args?.[1] ?? ''}`;
    source = 'command';
  } else if (sh) {
    text = `! ${sh[1]}`;
    source = 'shell';
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return { text: text.length > 120 ? text.slice(0, 119) + '…' : text, source };
}

/** Is a process alive? Why: the session registry keeps files of crashed
 *  sessions; signal 0 tests existence without touching the process. EPERM
 *  means it exists but belongs to someone else. */
function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Incremental JSONL reader. Why: transcripts grow to many MB and change on
 *  every agent message; re-reading them per refresh is the dominant cost.
 *  Keeps per-file {inode, offset, partial last line} and parses only appended
 *  bytes. A shrunk file or new inode resets it (rewrite/rotation). `keep`
 *  pre-filters raw lines before JSON.parse, which is the expensive part. */
export class JsonlTail {
  private files = new Map<string, { ino: number; size: number; rest: Buffer }>();

  /** New complete lines since the last call. reset = the file was replaced,
   *  so the caller must drop what it derived from earlier lines. undefined =
   *  the file is gone. */
  async read(file: string, keep: (line: string) => boolean):
    Promise<{ reset: boolean; mtime: number; lines: any[] } | undefined> {
    let st;
    try {
      st = await fs.stat(file);
    } catch {
      this.files.delete(file);
      return undefined;
    }
    let s = this.files.get(file);
    let reset = false;
    if (!s || s.ino !== st.ino || st.size < s.size) {
      s = { ino: st.ino, size: 0, rest: Buffer.alloc(0) };
      this.files.set(file, s);
      reset = true;
    }
    const lines: any[] = [];
    if (st.size === s.size) return { reset, mtime: st.mtimeMs, lines };

    const fh = await fs.open(file, 'r');
    try {
      // Read in 1 MiB chunks; only the unfinished last line is carried over.
      const buf = Buffer.allocUnsafe(1 << 20);
      let pos = s.size;
      while (pos < st.size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        const chunk = s.rest.length ? Buffer.concat([s.rest, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
        let start = 0;
        for (let nl = chunk.indexOf(10, start); nl >= 0; nl = chunk.indexOf(10, start)) {
          const line = chunk.toString('utf8', start, nl);
          start = nl + 1;
          if (!keep(line)) continue;
          try {
            lines.push(JSON.parse(line));
          } catch { /* torn or foreign line: skip */ }
        }
        // Copy: `buf` is reused by the next read.
        s.rest = Buffer.from(chunk.subarray(start));
      }
      s.size = pos;
    } finally {
      await fh.close();
    }
    return { reset, mtime: st.mtimeMs, lines };
  }

  forget(file: string): void {
    this.files.delete(file);
  }
}

export interface Backup {
  file: string | null;    // absolute backup path; null = the file did not exist
  version: number;
}

/** Who wrote a prompt: typed text, a slash command, a shell (`!`) prompt;
 *  'none' when the checkpoint has no known prompt. */
export type PromptSource = 'user' | 'command' | 'shell' | 'none';

export interface Prompt { text: string; source: PromptSource }

export interface Checkpoint {
  sessionId: string;
  messageId: string;      // prompt uuid; also the /rewind target
  time: number;           // epoch ms of the snapshot
  prompt: string;         // one-line prompt text (label), '' if unknown
  source: PromptSource;   // 'none' iff prompt is ''
  snapshot: Map<string, Backup>;  // abs path → state when this turn started (tracked files)
  before: Map<string, Backup>;    // snapshot + files first touched during this turn
}

export interface Agent {
  id: string;             // session id, or agent id for subagents
  sessionId: string;
  kind: 'session' | 'subagent';
  name: string;           // registry name / ai-title / agent type
  description: string;    // subagent task description; '' for sessions
  cwd: string;
  live: boolean;          // session: registry pid alive; subagent: unfinished in a live session
  busy: boolean;          // session: registry status busy; subagent: = live
  lastActivity: number;   // transcript mtime, epoch ms
}

export type AgentFilter = 'live' | 'recent' | 'all';

interface SessionState {
  sessionId: string;
  cwd: string;
  title: string;
  mtime: number;
  prompts: Map<string, Prompt>;   // prompt uuid → label and source
  order: string[];                // snapshot messageIds, first-seen order
  snaps: Map<string, { time: number; backups: Map<string, Backup> }>;
  deltas: Map<string, Map<string, Backup>>;
  cache: Checkpoint[] | undefined;
}

interface SubState {
  agentId: string;
  sessionId: string;
  cwd: string;
  mtime: number;
  agentType: string;
  description: string;
  finished: boolean;
}

interface RegEntry { cwd: string; name: string; busy: boolean; live: boolean }

const BACKUP_NAME = /^[A-Za-z0-9@._-]+$/;
const SESSION_ID = /^[A-Za-z0-9_-]+$/;

/** Line pre-filter: only checkpoint lines, titles and real prompts (tool
 *  results are the bulk of a transcript and carry nothing we need). */
function keepLine(line: string): boolean {
  return line.includes('"type":"file-history-') || line.includes('"type":"ai-title"')
    || (line.includes('"type":"user"') && !line.includes('"tool_result"'));
}

/** Index over all transcripts relevant to one repository. Owns the JsonlTail
 *  cache, so update() costs O(new bytes) plus one stat per transcript. */
export class ClaudeIndex {
  private tail = new JsonlTail();
  private sessions = new Map<string, SessionState>();   // by transcript path
  private subs = new Map<string, SubState>();           // by transcript path
  private registry = new Map<string, RegEntry>();       // by session id
  private roots: string[] = [];
  /** Session id → worktrees it is tied to; only tied sessions appear here. */
  private tied = new Map<string, Set<string>>();
  /** Ids of all parsed sessions, tied or not. */
  private known = new Set<string>();

  constructor(private readonly configDir: string) {}

  /** Rescan all transcripts (main + subagents), the session registry, and
   *  which sessions are tied to which of the given worktrees. */
  async update(worktreePaths: string[]): Promise<void> {
    this.roots = worktreePaths;
    const projects = path.join(this.configDir, 'projects');
    const dirs = (await fs.readdir(projects).catch(() => [] as string[])).map((n) => path.join(projects, n));

    // --- Transcripts ---
    const seen = new Set<string>();
    await Promise.all(dirs.map(async (dir) => {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      await Promise.all(entries.map(async (e) => {
        if (e.isFile() && e.name.endsWith('.jsonl')) {
          const sid = e.name.slice(0, -6);
          if (!SESSION_ID.test(sid)) return;
          const file = path.join(dir, e.name);
          seen.add(file);
          await this.readSession(file, sid);
        } else if (e.isDirectory() && SESSION_ID.test(e.name)) {
          const subDir = path.join(dir, e.name, 'subagents');
          const subs = await fs.readdir(subDir).catch(() => [] as string[]);
          await Promise.all(subs.filter((n) => n.startsWith('agent-') && n.endsWith('.jsonl')).map((n) => {
            const file = path.join(subDir, n);
            seen.add(file);
            return this.readSub(file, e.name, n.slice(6, -6));
          }));
        }
      }));
    }));
    for (const map of [this.sessions, this.subs] as Map<string, unknown>[]) {
      for (const file of map.keys()) {
        if (!seen.has(file)) {
          map.delete(file);
          this.tail.forget(file);
        }
      }
    }

    // --- Live session registry (small JSON files, re-read every time) ---
    const regDir = path.join(this.configDir, 'sessions');
    const regFiles = (await fs.readdir(regDir).catch(() => [] as string[])).filter((n) => n.endsWith('.json'));
    const reg = new Map<string, RegEntry>();
    await Promise.all(regFiles.map(async (n) => {
      try {
        const j = JSON.parse(await fs.readFile(path.join(regDir, n), 'utf8'));
        if (typeof j.sessionId !== 'string') return;
        reg.set(j.sessionId, {
          cwd: typeof j.cwd === 'string' ? j.cwd : '',
          name: typeof j.name === 'string' ? j.name : '',
          busy: j.status === 'busy',
          live: pidAlive(j.pid),
        });
      } catch { /* being rewritten: next update */ }
    }));
    this.registry = reg;

    // --- Ties: cwd, then every checkpointed path ---
    const tied = new Map<string, Set<string>>();
    this.known = new Set();
    for (const s of this.sessions.values()) {
      this.known.add(s.sessionId);
      const set = new Set<string>();
      const own = ownerOf(reg.get(s.sessionId)?.cwd || s.cwd, worktreePaths);
      if (own) set.add(own);
      for (const cp of this.sessionCheckpoints(s)) {
        for (const p of cp.before.keys()) {
          const o = ownerOf(p, worktreePaths);
          if (o) set.add(o);
        }
      }
      if (set.size) tied.set(s.sessionId, set);
    }
    this.tied = tied;
  }

  /** Watch filter for `<projects>/<dir>/<session>…` paths: events of a
   *  session that is known and untied are ignored, so busy sessions in other
   *  projects do not cause rebuilds. A session that ties itself later (by
   *  editing a worktree file) is picked up by the next unfiltered event or
   *  the periodic poll. */
  isRelevant(relPath: string): boolean {
    const part = relPath.split(path.sep)[1];
    if (!part) return true;
    const sid = part.endsWith('.jsonl') ? part.slice(0, -6) : part;
    return this.tied.has(sid) || !this.known.has(sid);
  }

  /** Agents tied to `worktreePath`, filtered by `filter`. Busy first.
   *  Sessions: tied by cwd or by edited files. Subagents: by cwd (their
   *  edits are checkpointed in the parent session, if at all). */
  agents(worktreePath: string, filter: AgentFilter, recentMs: number): Agent[] {
    const list: Agent[] = [];
    const now = Date.now();
    for (const s of this.sessions.values()) {
      const r = this.registry.get(s.sessionId);
      const cwd = r?.cwd || s.cwd;
      if (!this.tied.get(s.sessionId)?.has(worktreePath)) continue;
      list.push({
        id: s.sessionId, sessionId: s.sessionId, kind: 'session',
        name: this.sessionLabel(s.sessionId), description: '', cwd,
        live: !!r?.live, busy: !!r?.live && r.busy, lastActivity: s.mtime,
      });
    }
    for (const a of this.subs.values()) {
      if (ownerOf(a.cwd, this.roots) !== worktreePath) continue;
      const live = !a.finished && !!this.registry.get(a.sessionId)?.live;
      list.push({
        id: a.agentId, sessionId: a.sessionId, kind: 'subagent',
        name: a.agentType || 'subagent', description: a.description, cwd: a.cwd,
        live, busy: live, lastActivity: a.mtime,
      });
    }
    return list
      .filter((a) => filter === 'all' || a.live || (filter === 'recent' && now - a.lastActivity < recentMs))
      .sort((a, b) => Number(b.busy) - Number(a.busy) || Number(b.live) - Number(a.live) || b.lastActivity - a.lastActivity);
  }

  /** Display name of a session: registry name, AI title, or short id. */
  sessionLabel(sessionId: string): string {
    const r = this.registry.get(sessionId);
    if (r?.name) return r.name;
    for (const s of this.sessions.values()) if (s.sessionId === sessionId && s.title) return s.title;
    return sessionId.slice(0, 8);
  }

  /** Checkpoints of the tied sessions, per session in time order. Files are
   *  assigned to worktrees later by path. */
  checkpoints(): Map<string, Checkpoint[]> {
    const map = new Map<string, Checkpoint[]>();
    for (const s of this.sessions.values()) {
      if (s.order.length && this.tied.has(s.sessionId)) map.set(s.sessionId, this.sessionCheckpoints(s));
    }
    return map;
  }

  /** Paths to watch: the registry dir, and all transcripts (recursive; feed
   *  events through isRelevant). */
  watchRoots(): { registry: string; projects: string } {
    return { registry: path.join(this.configDir, 'sessions'), projects: path.join(this.configDir, 'projects') };
  }

  // --- Transcript parsers ---

  /** A session's checkpoints with resolved paths, cached until new lines. */
  private sessionCheckpoints(s: SessionState): Checkpoint[] {
    const abs = (p: string) => (path.isAbsolute(p) ? p : s.cwd ? path.join(s.cwd, p) : '');
    return s.cache ??= s.order.map((id) => {
      const snap = s.snaps.get(id)!;
      const snapshot = new Map<string, Backup>();
      for (const [p, b] of snap.backups) if (abs(p)) snapshot.set(abs(p), b);
      const before = new Map(snapshot);
      for (const [p, b] of s.deltas.get(id) ?? []) if (abs(p) && !before.has(abs(p))) before.set(abs(p), b);
      const pr = s.prompts.get(id);
      return { sessionId: s.sessionId, messageId: id, time: snap.time, prompt: pr?.text ?? '', source: pr?.source ?? 'none', snapshot, before };
    });
  }

  private backup(sessionId: string, raw: any): Backup | undefined {
    if (!raw || typeof raw.version !== 'number') return undefined;
    const name = raw.backupFileName;
    if (name === null) return { file: null, version: raw.version };
    // Names come from a file we do not own: never let one escape the dir.
    if (typeof name !== 'string' || !BACKUP_NAME.test(name) || name.startsWith('..')) return undefined;
    return { file: path.join(this.configDir, 'file-history', sessionId, name), version: raw.version };
  }

  private async readSession(file: string, sessionId: string): Promise<void> {
    const r = await this.tail.read(file, keepLine);
    if (!r) return;
    let s = this.sessions.get(file);
    if (!s || r.reset) {
      s = { sessionId, cwd: '', title: '', mtime: 0, prompts: new Map(), order: [], snaps: new Map(), deltas: new Map(), cache: undefined };
      this.sessions.set(file, s);
    }
    s.mtime = r.mtime;
    if (!r.lines.length) return;
    s.cache = undefined;
    for (const o of r.lines) {
      if (o.type === 'file-history-snapshot') {
        const snap = o.snapshot;
        const id = o.messageId ?? snap?.messageId;
        if (typeof id !== 'string' || !snap) continue;
        let e = s.snaps.get(id);
        if (!e) {
          e = { time: Date.parse(snap.timestamp) || 0, backups: new Map() };
          s.snaps.set(id, e);
          s.order.push(id);
        }
        for (const [p, b] of Object.entries(snap.trackedFileBackups ?? {})) {
          const bk = this.backup(sessionId, b);
          if (bk) e.backups.set(p, bk);
        }
      } else if (o.type === 'file-history-delta') {
        const id = o.snapshotMessageId, p = o.trackingPath;
        const bk = this.backup(sessionId, o.backup);
        if (typeof id !== 'string' || typeof p !== 'string' || !bk) continue;
        let d = s.deltas.get(id);
        if (!d) s.deltas.set(id, (d = new Map()));
        d.set(p, bk);
      } else if (o.type === 'user') {
        if (typeof o.cwd === 'string' && o.cwd !== s.cwd) {
          s.cwd = o.cwd;
          s.cache = undefined;
        }
        if (o.isSidechain || o.isMeta || typeof o.uuid !== 'string') continue;
        const pr = promptOf(o.message?.content);
        if (pr) s.prompts.set(o.uuid, pr);
      } else if (o.type === 'ai-title' && typeof o.aiTitle === 'string') {
        s.title = o.aiTitle;
      }
    }
  }

  private async readSub(file: string, sessionId: string, agentId: string): Promise<void> {
    // Only the cwd is needed from the transcript: once known, parse nothing.
    const known = !!this.subs.get(file)?.cwd;
    const r = await this.tail.read(file, (l) => !known && l.includes('"cwd"'));
    if (!r) return;
    let a = this.subs.get(file);
    if (!a || r.reset) {
      a = { agentId, sessionId, cwd: '', mtime: 0, agentType: '', description: '', finished: false };
      this.subs.set(file, a);
    }
    a.mtime = r.mtime;
    for (const o of r.lines) if (!a.cwd && typeof o.cwd === 'string') a.cwd = o.cwd;
    // Meta flips `finished` without touching the transcript: re-read until set.
    if (!a.finished) {
      try {
        const m = JSON.parse(await fs.readFile(file.slice(0, -6) + '.meta.json', 'utf8'));
        a.agentType = typeof m.agentType === 'string' ? m.agentType : '';
        a.description = typeof m.description === 'string' ? m.description : '';
        a.finished = m.finished === true;
      } catch { /* no meta yet */ }
    }
  }
}

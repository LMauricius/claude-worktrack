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
import type { LineRef } from './states';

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

/** One-line label for a prompt. Why: prompts may be slash commands wrapped in
 *  XML-ish tags, or local command output that is no prompt at all. */
function promptLabel(content: unknown): string {
  let text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join(' ')
    : '';
  if (text.startsWith('<local-command-')) return '';
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (cmd) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text);
    text = `${cmd[1]} ${args?.[1] ?? ''}`;
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 120 ? text.slice(0, 119) + '…' : text;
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
 *  Keeps per-file {inode, offset, partial last line} and reads only appended
 *  bytes. A shrunk file or new inode resets it (rewrite/rotation). */
export class JsonlTail {
  private files = new Map<string, { ino: number; size: number; rest: Buffer }>();

  /** Stream new complete lines to `sink` with their byte ranges; the sink
   *  decides what to parse. Why: a tool_result line is classified by the
   *  call it answers, which an earlier line of the same batch may have just
   *  registered, and payload lines (originalFile) must be referenced, not
   *  parsed or kept. sink.reset() comes before any line when the file was
   *  replaced (or is new): the caller drops what it derived from earlier
   *  lines. undefined = the file is gone. */
  async scan(file: string, sink: { reset(): void; line(text: string, offset: number, length: number): void }):
    Promise<{ mtime: number } | undefined> {
    let st;
    try {
      st = await fs.stat(file);
    } catch {
      this.files.delete(file);
      return undefined;
    }
    let s = this.files.get(file);
    if (!s || s.ino !== st.ino || st.size < s.size) {
      s = { ino: st.ino, size: 0, rest: Buffer.alloc(0) };
      this.files.set(file, s);
      sink.reset();
    }
    if (st.size === s.size) return { mtime: st.mtimeMs };

    const fh = await fs.open(file, 'r');
    try {
      // Read in 1 MiB chunks; only the unfinished last line is carried over.
      // `base` = file offset of chunk[0], i.e. of the carried partial line.
      const buf = Buffer.allocUnsafe(1 << 20);
      let pos = s.size;
      let base = pos - s.rest.length;
      while (pos < st.size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        const chunk = s.rest.length ? Buffer.concat([s.rest, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
        let start = 0;
        for (let nl = chunk.indexOf(10, start); nl >= 0; nl = chunk.indexOf(10, start)) {
          sink.line(chunk.toString('utf8', start, nl), base + start, nl - start);
          start = nl + 1;
        }
        // Copy: `buf` is reused by the next read.
        s.rest = Buffer.from(chunk.subarray(start));
        base += start;
      }
      s.size = pos;
    } finally {
      await fh.close();
    }
    return { mtime: st.mtimeMs };
  }

  forget(file: string): void {
    this.files.delete(file);
  }
}

export interface Backup {
  file: string | null;    // absolute backup path; null = the file did not exist
  version: number;
}

export interface Checkpoint {
  sessionId: string;
  messageId: string;      // prompt uuid; also the /rewind target
  time: number;           // epoch ms of the snapshot
  prompt: string;         // one-line prompt text (label), '' if unknown
  snapshot: Map<string, Backup>;  // abs path → state when this turn started (tracked files)
  before: Map<string, Backup>;    // snapshot + files first touched during this turn
  // Work of this turn, from tool calls of the session and its subagents
  // (see "Work units" below).
  units: Unit[];                  // units the turn's edits and actions use, by first use
  edits: FileEdit[];              // file changes, time order
  actions: Call[];                // labeled calls, time order
  last: Call | undefined;         // the turn's newest call, labeled or not
}

// --- Work units ---
// A turn (prompt k → prompt k+1) splits into work units. Every call gets
// the first unit that applies at its time:
//   1. agent:<agentId>  the call runs in a subagent; label = the Agent
//                       call's description, detail = its prompt
//   2. task:<id>        a structured task is in progress: TodoWrite's
//                       in_progress item (id = its content), or a
//                       TaskCreate/TaskUpdate task; label = subject,
//                       active = activeForm while in progress
//   3. notice:<uuid>    after a Claude-started turn inside this turn
//                       (user line with origin.kind task-notification or
//                       peer); label = its <summary>, else the sender
//   4. main             everything else; named by its actions
// Within a unit, calls fall into action groups, the finest split shown:
//   - a shell command with a description is a group of its own
//   - a run of other changing calls (Edit/Write/NotebookEdit, Bash without
//     description) is one group, until a described command or another unit
//   - other calls (Read, Grep…) join the open run, or stand alone
// File → call attribution, exact sources only (the model adds the time
// fallback for Current files):
//   - Edit/MultiEdit/Write/NotebookEdit: input.file_path / notebook_path
//   - Bash: result toolUseResult.bashEditDiff.files[].filePath
//   - file-history-delta.messageId: assistant message of the first touch

/** One tool call of a session or of one of its subagents. */
export interface Call {
  id: string;             // tool_use id
  msgId: string;          // assistant message uuid (= file-history-delta.messageId)
  time: number;           // epoch ms of the assistant message
  tool: string;
  label: string;          // Bash description | "Edit x.ts" | Agent description | ''
  detail: string;         // Agent prompt (one line, truncated) | ''
  unit: string;           // key of its Unit
  group: string;          // action group key within the unit: b:<call> | r:<first call of the run> | x:<call>
}

export interface Unit {
  key: string;            // main | agent:<id> | task:<id> | notice:<uuid>
  kind: 'main' | 'agent' | 'task' | 'notice';
  label: string;          // '' for main (named by its actions)
  active: string;         // activeForm while the task is in progress, else ''
  detail: string;         // agent prompt, task description, notification text (one line, truncated)
}

/** One change of one file by one call. */
export interface FileEdit {
  abs: string;
  call: Call;
  how: 'edit' | 'write' | 'bash' | 'other';   // other = named by a delta, or no payload format known
  at?: LineRef;           // result line with the payload (states.ts); undefined = not rebuildable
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
  prompts: Map<string, string>;   // prompt uuid → label
  order: string[];                // snapshot messageIds, first-seen order
  snaps: Map<string, { time: number; backups: Map<string, Backup> }>;
  deltas: Map<string, Map<string, { backup: Backup; msg: string }>>;   // turn → path → backup, touching message
  cache: Checkpoint[] | undefined;
  // Tool-call state, appended in transcript order.
  work: ToolLog;
  turnOf: Map<string, string>;    // call id → snapshot messageId of the turn it ran in
  agents: Map<string, Call>;      // agentId → the Agent call that started it
  units: Map<string, Unit>;       // task and notice units by key
  tasks: TaskState;
  notice: Unit | undefined;       // Claude-started turn in progress since the last prompt
}

/** Calls and edits read from one transcript (a session's or a subagent's). */
interface ToolLog {
  calls: Map<string, Call>;       // by tool_use id
  edits: FileEdit[];              // transcript order
  /** Calls whose result line is still to come, and what to take from it:
   *  'ref' (Edit/Write: LineRef only), 'bash' (parse if it has files),
   *  'agent' (agentId), 'task' (TaskCreate: task id). */
  expect: Map<string, 'ref' | 'bash' | 'agent' | 'task'>;
  run: { unit: string; key: string } | undefined;   // open run of changing calls
}

/** Structured tasks of a session. TodoWrite sends the whole list each time;
 *  TaskCreate/TaskUpdate change one task. UNVERIFIED shapes (no local
 *  samples): the TaskCreate result id is read leniently. */
interface TaskState {
  pending: Map<string, { subject: string; activeForm: string; description: string }>;   // TaskCreate call id → input
  forms: Map<string, string>;     // task unit key → activeForm
  active: string | undefined;     // unit key of the newest in-progress task
}

interface SubState {
  agentId: string;
  sessionId: string;
  cwd: string;
  mtime: number;
  agentType: string;
  description: string;
  finished: boolean;
  work: ToolLog;                  // its calls; unit = agent:<agentId>
}

interface RegEntry { pid: number; cwd: string; name: string; busy: boolean; live: boolean }

const BACKUP_NAME = /^[A-Za-z0-9@._-]+$/;
const SESSION_ID = /^[A-Za-z0-9_-]+$/;
export const MAIN: Unit = { key: 'main', kind: 'main', label: '', active: '', detail: '' };
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);   // Task: the Agent tool's former name
const TOOL_USE_ID = '"tool_use_id":"';

/** One line of at most `n` chars, '' for non-strings. Why: labels and
 *  tooltips come from free text of any length. */
function oneLine(v: unknown, n = 200): string {
  if (typeof v !== 'string') return '';
  const t = v.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function newLog(): ToolLog {
  return { calls: new Map(), edits: [], expect: new Map(), run: undefined };
}

/** What to do with one raw line, decided without JSON.parse where
 *  possible. Why: tool results are the bulk of a transcript; only those
 *  answering an expected call are touched, and Edit/Write results (whole
 *  files in originalFile) are only referenced.
 *   - lines with "tool_use_id":" (tool results): the id is cut out by
 *     indexOf, then by what its call expects: 'ref' → ref; 'bash' → parse
 *     only with bashEditDiff files (else the expectation is dropped);
 *     'agent' | 'task' → parse; none → skip
 *   - assistant lines: 'parse' if they have a tool_use, else 'skip'
 *   - checkpoint lines, ai-title, other user lines → 'parse'
 *  The substring tests are exact on raw JSON: quotes inside strings are
 *  escaped, so `"tool_use_id":"` and the like cannot come from content. */
function classify(line: string, expect: ToolLog['expect']): { k: 'parse' | 'skip' } | { k: 'ref'; id: string } {
  // Results first: a result's payload may hold nested objects of any type,
  // while tool_use blocks name their id `id`, never `tool_use_id`.
  const i = line.indexOf(TOOL_USE_ID);
  if (i >= 0) {
    const from = i + TOOL_USE_ID.length;
    const id = line.slice(from, line.indexOf('"', from));
    const e = expect.get(id);
    if (e === 'ref') return { k: 'ref', id };
    if (e === 'bash' && !line.includes('"bashEditDiff":{"files":[{')) {
      expect.delete(id);
      return SKIP;
    }
    return e ? PARSE : SKIP;
  }
  if (line.includes('"type":"assistant"')) return line.includes('"type":"tool_use"') ? PARSE : SKIP;
  return line.includes('"type":"file-history-') || line.includes('"type":"ai-title"') || line.includes('"type":"user"') ? PARSE : SKIP;
}
const PARSE = { k: 'parse' } as const;
const SKIP = { k: 'skip' } as const;

/** One-line label of a call. Why: names steps and Current by what Claude
 *  did. Bash: its description; edits: "Edit <base>" / "Write <base>";
 *  Agent: its description; others ''. */
function callLabel(name: string, input: any): string {
  if (name === 'Bash') return oneLine(input?.description, 120);
  if (EDIT_TOOLS.has(name) || name === 'NotebookEdit') {
    const p = input?.file_path ?? input?.notebook_path;
    return typeof p === 'string' ? `${name === 'Write' ? 'Write' : 'Edit'} ${path.basename(p)}` : '';
  }
  if (AGENT_TOOLS.has(name)) return oneLine(input?.description, 120);
  return '';
}

/** Record a tool_use block in `log`: its Call, the edits its input names
 *  (payload ref comes with the result), and what its result must give.
 *  With a session `s` (not for subagent logs) also: its turn, and task
 *  changes (TodoWrite list, TaskUpdate status, TaskCreate pending). */
function toolUse(log: ToolLog, s: SessionState | undefined, msg: { uuid: string; time: number }, block: any, unit: string): void {
  const id = block?.id, name = block?.name, input = block?.input ?? {};
  if (typeof id !== 'string' || typeof name !== 'string') return;
  const label = callLabel(name, input);

  // --- Action group (see "Work units") ---
  let group: string;
  if (log.run?.unit !== unit) log.run = undefined;
  if (name === 'Bash' && label) {
    group = `b:${id}`;
    log.run = undefined;
  } else if (EDIT_TOOLS.has(name) || name === 'NotebookEdit' || name === 'Bash') {
    log.run ??= { unit, key: `r:${id}` };
    group = log.run.key;
  } else group = log.run?.key ?? `x:${id}`;

  const call: Call = {
    id, msgId: msg.uuid, time: msg.time, tool: name, label,
    detail: AGENT_TOOLS.has(name) ? oneLine(input.prompt, 300) : '', unit, group,
  };
  log.calls.set(id, call);
  if (s) s.turnOf.set(id, s.order.at(-1) ?? '');

  // --- Edits and expected results ---
  if (EDIT_TOOLS.has(name) && typeof input.file_path === 'string') {
    log.edits.push({ abs: input.file_path, call, how: name === 'Write' ? 'write' : 'edit' });
    log.expect.set(id, 'ref');
  } else if (name === 'NotebookEdit' && typeof input.notebook_path === 'string') {
    log.edits.push({ abs: input.notebook_path, call, how: 'other' });
  } else if (name === 'Bash') log.expect.set(id, 'bash');
  else if (AGENT_TOOLS.has(name)) log.expect.set(id, 'agent');
  if (!s) return;

  // --- Tasks ---
  const t = s.tasks;
  const task = (key: string, label: string): Unit => {
    let u = s.units.get(key);
    if (!u) s.units.set(key, (u = { key, kind: 'task', label, active: '', detail: '' }));
    return u;
  };
  const setActive = (key: string | undefined) => {
    if (t.active && t.active !== key) {
      const old = s.units.get(t.active);
      if (old) old.active = '';
    }
    t.active = key;
    const u = key ? s.units.get(key) : undefined;
    if (u) u.active = t.forms.get(u.key) || u.label;
  };
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    const cur = input.todos.filter((x: any) => x?.status === 'in_progress' && typeof x.content === 'string').at(-1);
    if (cur) {
      const key = `task:${oneLine(cur.content, 120)}`;
      task(key, oneLine(cur.content, 120));
      t.forms.set(key, oneLine(cur.activeForm, 120));
      setActive(key);
    } else setActive(undefined);
  } else if (name === 'TaskCreate') {
    t.pending.set(id, { subject: oneLine(input.subject, 120), activeForm: oneLine(input.activeForm, 120), description: oneLine(input.description) });
    log.expect.set(id, 'task');
  } else if (name === 'TaskUpdate' && (typeof input.taskId === 'string' || typeof input.taskId === 'number')) {
    const key = `task:${input.taskId}`;
    const u = task(key, oneLine(input.subject, 120) || `Task ${input.taskId}`);
    if (typeof input.subject === 'string') u.label = oneLine(input.subject, 120);
    if (typeof input.activeForm === 'string') t.forms.set(key, oneLine(input.activeForm, 120));
    if (input.status === 'in_progress') setActive(key);
    else if (typeof input.status === 'string' && t.active === key) setActive(undefined);
  }
}

/** A parsed tool_result line: Bash → edits from bashEditDiff (with the
 *  line's ref); Agent → s.agents[agentId]; TaskCreate → task unit from the
 *  pending input and the result's id. */
function toolResult(log: ToolLog, s: SessionState | undefined, o: any, ref: Omit<LineRef, 'id'>): void {
  const block = Array.isArray(o.message?.content) ? o.message.content.find((b: any) => typeof b?.tool_use_id === 'string') : undefined;
  if (!block) return;
  const id: string = block.tool_use_id;
  const kind = log.expect.get(id);
  log.expect.delete(id);
  const call = log.calls.get(id), r = o.toolUseResult;
  if (!call || !kind) return;
  if (kind === 'bash') {
    for (const f of r?.bashEditDiff?.files ?? []) {
      if (typeof f?.filePath === 'string') log.edits.push({ abs: f.filePath, call, how: 'bash', at: { ...ref, id } });
    }
  } else if (kind === 'agent') {
    if (s && typeof r?.agentId === 'string') s.agents.set(r.agentId, call);
  } else if (kind === 'task' && s) {
    const input = s.tasks.pending.get(id);
    s.tasks.pending.delete(id);
    const text = JSON.stringify(block.content ?? '');
    const tid = r?.task?.id ?? r?.taskId ?? /Task #?(\w+)/.exec(text)?.[1];
    if (!input || (typeof tid !== 'string' && typeof tid !== 'number')) return;
    const key = `task:${tid}`;
    s.units.set(key, { key, kind: 'task', label: input.subject || `Task ${tid}`, active: '', detail: input.description });
    s.tasks.forms.set(key, input.activeForm);
  }
}

/** An Edit/Write result line, only referenced: its edit gets the payload
 *  ref, or is dropped when the call failed (nothing changed). */
function refResult(log: ToolLog, ref: LineRef, failed: boolean): void {
  log.expect.delete(ref.id);
  for (let i = log.edits.length - 1; i >= 0; i--) {
    const e = log.edits[i]!;
    if (e.call.id !== ref.id) continue;
    if (failed) log.edits.splice(i, 1);
    else e.at = ref;
    return;
  }
}

/** Unit of a session call at this point of its transcript. */
function unitAt(s: SessionState): string {
  return s.tasks.active ?? s.notice?.key ?? MAIN.key;
}

/** Summary of a Claude-started turn: <summary> of a task notification,
 *  else the sender's name. */
function noticeLabel(o: any): string {
  const c = o.message?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join(' ') : '';
  const m = /<summary>([\s\S]*?)<\/summary>/.exec(text);
  return oneLine(m?.[1], 120) || (typeof o.origin?.name === 'string' ? `Report of ${o.origin.name}` : 'Notification');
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
  /** Sessions whose subagent transcripts changed during this update: their
   *  cached checkpoints hold the subagents' work, so they are rebuilt. */
  private subChanged = new Set<string>();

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
    for (const map of [this.sessions, this.subs] as Map<string, { sessionId: string }>[]) {
      for (const [file, v] of map) {
        if (!seen.has(file)) {
          map.delete(file);
          this.tail.forget(file);
          this.subChanged.add(v.sessionId);
        }
      }
    }
    for (const s of this.sessions.values()) if (this.subChanged.has(s.sessionId)) s.cache = undefined;
    this.subChanged.clear();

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
          pid: typeof j.pid === 'number' ? j.pid : 0,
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

  /** Pid and cwd of a running session, from the registry. */
  liveProcess(sessionId: string): { pid: number; cwd: string } | undefined {
    const r = this.registry.get(sessionId);
    return r?.live && r.pid > 0 ? { pid: r.pid, cwd: r.cwd } : undefined;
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

  /** A session's checkpoints with resolved paths and their work, cached
   *  until new lines (of the session or of one of its subagents). Per turn:
   *   - edits: session edits of the turn (turnOf), plus edits of its
   *     subagents whose call time falls in the turn's span; then, for delta
   *     files without an exact edit, an 'other' edit by the last call of
   *     the delta's message. Paths resolve like snapshots (subagents: their
   *     own cwd first).
   *   - actions: labeled calls of the turn, time order; last: unit of its
   *     newest call (labeled or not).
   *   - units: the units these use, by first use. */
  private sessionCheckpoints(s: SessionState): Checkpoint[] {
    if (s.cache) return s.cache;
    const absIn = (cwd: string, p: string) => (path.isAbsolute(p) ? p : cwd ? path.join(cwd, p) : '');
    const abs = (p: string) => absIn(s.cwd, p);
    const subs = [...this.subs.values()].filter((a) => a.sessionId === s.sessionId);

    // --- Turn index: by snapshot id, and by time for subagent calls ---
    const idx = new Map(s.order.map((id, k) => [id, k]));
    const starts = s.order.map((id) => s.snaps.get(id)!.time);
    const turnAtTime = (t: number): number => {
      let k = -1;
      while (k + 1 < starts.length && starts[k + 1]! <= t) k++;
      return k;
    };
    const n = s.order.length;
    const edits: FileEdit[][] = Array.from({ length: n }, () => []);
    const calls: Call[][] = Array.from({ length: n }, () => []);

    // --- Session and subagent work, per turn ---
    for (const c of s.work.calls.values()) {
      const k = idx.get(s.turnOf.get(c.id) ?? '');
      if (k !== undefined) calls[k]!.push(c);
    }
    for (const e of s.work.edits) {
      const k = idx.get(s.turnOf.get(e.call.id) ?? '');
      if (k !== undefined && abs(e.abs)) edits[k]!.push({ ...e, abs: abs(e.abs) });
    }
    for (const a of subs) {
      for (const c of a.work.calls.values()) {
        const k = turnAtTime(c.time);
        if (k >= 0) calls[k]!.push(c);
      }
      for (const e of a.work.edits) {
        const k = turnAtTime(e.call.time), p = absIn(a.cwd || s.cwd, e.abs);
        if (k >= 0 && p) edits[k]!.push({ ...e, abs: p });
      }
    }

    // --- Units: session units, and one per subagent (named by its Agent call) ---
    const subOf = new Map(subs.map((a) => [`agent:${a.agentId}`, a]));
    const unit = (key: string): Unit => {
      if (key === MAIN.key) return MAIN;
      const u = s.units.get(key);
      if (u) return u;
      const a = subOf.get(key), call = a ? s.agents.get(a.agentId) : undefined;
      const made: Unit = { key, kind: 'agent', label: call?.label || a?.description || a?.agentType || 'Subagent', active: '', detail: call?.detail ?? '' };
      s.units.set(key, made);
      return made;
    };
    const lastOfMsg = new Map<string, Call>();
    for (const c of s.work.calls.values()) lastOfMsg.set(c.msgId, c);

    s.cache = s.order.map((id, k) => {
      const snap = s.snaps.get(id)!;
      const snapshot = new Map<string, Backup>();
      for (const [p, b] of snap.backups) if (abs(p)) snapshot.set(abs(p), b);
      const before = new Map(snapshot);
      const ed = edits[k]!.sort((x, y) => x.call.time - y.call.time);
      const touched = new Set(ed.map((e) => e.abs));
      for (const [p, d] of s.deltas.get(id) ?? []) {
        const q = abs(p);
        if (!q) continue;
        if (!before.has(q)) before.set(q, d.backup);
        const call = lastOfMsg.get(d.msg);
        if (call && !touched.has(q)) {
          ed.push({ abs: q, call, how: 'other' });
          touched.add(q);
        }
      }
      ed.sort((x, y) => x.call.time - y.call.time);
      const cs = calls[k]!.sort((x, y) => x.time - y.time);
      const used = new Map<string, Unit>();
      for (const x of [...ed.map((e) => e.call), ...cs].sort((p, q) => p.time - q.time)) if (!used.has(x.unit)) used.set(x.unit, unit(x.unit));
      return {
        sessionId: s.sessionId, messageId: id, time: snap.time, prompt: s.prompts.get(id) ?? '', snapshot, before,
        units: [...used.values()], edits: ed, actions: cs.filter((c) => c.label), last: cs.at(-1),
      };
    });
    return s.cache;
  }

  private backup(sessionId: string, raw: any): Backup | undefined {
    if (!raw || typeof raw.version !== 'number') return undefined;
    const name = raw.backupFileName;
    if (name === null) return { file: null, version: raw.version };
    // Names come from a file we do not own: never let one escape the dir.
    if (typeof name !== 'string' || !BACKUP_NAME.test(name) || name.startsWith('..')) return undefined;
    return { file: path.join(this.configDir, 'file-history', sessionId, name), version: raw.version };
  }

  /** Read a session transcript's new lines (see classify for what is
   *  parsed). The current turn is the newest snapshot seen. */
  private async readSession(file: string, sessionId: string): Promise<void> {
    const fresh = (): SessionState => ({
      sessionId, cwd: '', title: '', mtime: 0, prompts: new Map(), order: [], snaps: new Map(), deltas: new Map(), cache: undefined,
      work: newLog(), turnOf: new Map(), agents: new Map(), units: new Map(),
      tasks: { pending: new Map(), forms: new Map(), active: undefined }, notice: undefined,
    });
    let s = this.sessions.get(file) ?? fresh();
    this.sessions.set(file, s);
    let changed = false;
    const r = await this.tail.scan(file, {
      reset: () => {
        s = fresh();
        this.sessions.set(file, s);
        changed = true;
      },
      line: (text, offset, length) => {
        const c = classify(text, s.work.expect);
        if (c.k === 'skip') return;
        changed = true;
        if (c.k === 'ref') {
          refResult(s.work, { file, offset, length, id: c.id }, text.includes('"is_error":true'));
          return;
        }
        let o;
        try {
          o = JSON.parse(text);
        } catch {
          return;   // torn or foreign line
        }
        this.sessionLine(s, o, { file, offset, length });
      },
    });
    if (!r) return;
    s.mtime = r.mtime;
    if (changed) s.cache = undefined;
  }

  /** One parsed line of a session transcript. */
  private sessionLine(s: SessionState, o: any, ref: Omit<LineRef, 'id'>): void {
    // --- Checkpoints ---
    if (o.type === 'file-history-snapshot') {
      const snap = o.snapshot;
      const id = o.messageId ?? snap?.messageId;
      if (typeof id !== 'string' || !snap) return;
      let e = s.snaps.get(id);
      if (!e) {
        e = { time: Date.parse(snap.timestamp) || 0, backups: new Map() };
        s.snaps.set(id, e);
        s.order.push(id);
      }
      for (const [p, b] of Object.entries(snap.trackedFileBackups ?? {})) {
        const bk = this.backup(s.sessionId, b);
        if (bk) e.backups.set(p, bk);
      }
    } else if (o.type === 'file-history-delta') {
      const id = o.snapshotMessageId, p = o.trackingPath;
      const bk = this.backup(s.sessionId, o.backup);
      if (typeof id !== 'string' || typeof p !== 'string' || !bk) return;
      let d = s.deltas.get(id);
      if (!d) s.deltas.set(id, (d = new Map()));
      d.set(p, { backup: bk, msg: typeof o.messageId === 'string' ? o.messageId : '' });

    // --- Calls and results ---
    } else if (o.type === 'assistant') {
      if (o.isSidechain || typeof o.uuid !== 'string' || !Array.isArray(o.message?.content)) return;
      const msg = { uuid: o.uuid, time: Date.parse(o.timestamp) || 0 };
      for (const b of o.message.content) if (b?.type === 'tool_use') toolUse(s.work, s, msg, b, unitAt(s));
    } else if (o.type === 'user') {
      if (typeof o.cwd === 'string' && o.cwd !== s.cwd) s.cwd = o.cwd;
      if (o.isSidechain) return;
      if (o.toolUseResult !== undefined || (Array.isArray(o.message?.content) && o.message.content.some((b: any) => b?.type === 'tool_result'))) {
        toolResult(s.work, s, o, ref);
        return;
      }
      // --- Prompts and Claude-started turns ---
      const kind = o.origin?.kind;
      if ((kind === 'task-notification' || kind === 'peer') && typeof o.uuid === 'string') {
        const key = `notice:${o.uuid}`;
        s.notice = { key, kind: 'notice', label: noticeLabel(o), active: '', detail: '' };
        s.units.set(key, s.notice);
        return;
      }
      if (o.isMeta || typeof o.uuid !== 'string') return;
      const label = promptLabel(o.message?.content);
      if (label) s.prompts.set(o.uuid, label);
      if (kind === undefined || kind === 'human') s.notice = undefined;
    } else if (o.type === 'ai-title' && typeof o.aiTitle === 'string') {
      s.title = o.aiTitle;
    }
  }

  /** Read a subagent transcript's new lines: its cwd, its calls and edits
   *  (unit agent:<agentId>), and its meta. Marks the parent session for a
   *  checkpoint rebuild when anything was read. */
  private async readSub(file: string, sessionId: string, agentId: string): Promise<void> {
    const fresh = (): SubState => ({ agentId, sessionId, cwd: '', mtime: 0, agentType: '', description: '', finished: false, work: newLog() });
    let a = this.subs.get(file) ?? fresh();
    this.subs.set(file, a);
    const unit = `agent:${agentId}`;
    let changed = false;
    const r = await this.tail.scan(file, {
      reset: () => {
        a = fresh();
        this.subs.set(file, a);
        changed = true;
      },
      line: (text, offset, length) => {
        const c = classify(text, a.work.expect);
        if (c.k === 'skip') return;
        changed = true;
        if (c.k === 'ref') {
          refResult(a.work, { file, offset, length, id: c.id }, text.includes('"is_error":true'));
          return;
        }
        let o;
        try {
          o = JSON.parse(text);
        } catch {
          return;
        }
        if (!a.cwd && typeof o.cwd === 'string') a.cwd = o.cwd;
        if (o.type === 'assistant' && typeof o.uuid === 'string' && Array.isArray(o.message?.content)) {
          const msg = { uuid: o.uuid, time: Date.parse(o.timestamp) || 0 };
          for (const b of o.message.content) if (b?.type === 'tool_use') toolUse(a.work, undefined, msg, b, unit);
        } else if (o.type === 'user') toolResult(a.work, undefined, o, { file, offset, length });
      },
    });
    if (!r) return;
    a.mtime = r.mtime;
    if (changed) this.subChanged.add(sessionId);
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

// Generated git subjects for completed steps, by Claude Code itself
// (`claude -p`, haiku). Opt-in: worktrack.stepNames = claude.
//
// A completed step never changes its intent, so a name is generated once
// and cached forever in one JSON file. Runs one subprocess at a time, newest
// request first; a result fires onName, which rebuilds the view.
// Sent: the prompt label, the local title and the step's file paths. Never
// file contents.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';

export interface NameInput {
  prompt: string;     // one-line prompt label
  title: string;      // local title (plan, task or prompt subject); may be ''
  files: { path: string; status: string }[];
}

const SYSTEM = 'You write git commit subjects. Reply with exactly one line: an imperative subject of at most 72 characters '
  + 'that describes the whole intended change of the request. No quotes, no prefix, no trailing period.';

/** Files listed in a request at most. Why: a step that touched hundreds of
 *  files must not produce a huge argv; the first ones carry the gist. */
const MAX_FILES = 40;

/** Request text for one step. Starts with a word, so the CLI never reads
 *  it as an option. */
function request(inp: NameInput): string {
  const files = inp.files.slice(0, MAX_FILES).map((f) => `${f.status} ${f.path}`);
  if (inp.files.length > MAX_FILES) files.push(`… ${inp.files.length - MAX_FILES} more`);
  return `Request: ${inp.prompt || '(none)'}\n${inp.title ? `Working title: ${inp.title}\n` : ''}Changed files:\n${files.join('\n')}`;
}

/** The model's reply as a subject: first non-empty line, quotes and
 *  trailing period removed, at most 72 chars. '' when nothing is left. */
function clean(out: string): string {
  const line = out.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const s = line.replace(/^["'`]+|["'`]+$/g, '').replace(/\.$/, '').trim();
  return s.length > 72 ? s.slice(0, 71) + '…' : s;
}

export class StepNamer {
  private names = new Map<string, string>();
  private queue: { key: string; input: NameInput }[] = [];
  private queued = new Set<string>();     // keys in queue or running
  private failed = new Set<string>();     // not retried until reload
  private disabled = false;               // claude not found
  private running = false;
  private readonly loaded: Promise<void>;

  constructor(
    private readonly file: string,
    private readonly configDir: string,
    private readonly onName: () => void,
    private readonly log: (msg: string) => void,
  ) {
    this.loaded = fs.readFile(file, 'utf8')
      .then((t) => {
        for (const [k, v] of Object.entries(JSON.parse(t))) if (typeof v === 'string') this.names.set(k, v);
      })
      .catch(() => { /* no cache yet */ });
  }

  /** The cached name of step `key`; on a miss, queues its generation and
   *  returns undefined. `input` is called only on a miss. */
  get(key: string, input: () => NameInput): string | undefined {
    const n = this.names.get(key);
    if (n !== undefined || this.disabled || this.queued.has(key) || this.failed.has(key)) return n;
    this.queued.add(key);
    this.queue.push({ key, input: input() });
    void this.pump();
    return undefined;
  }

  /** Runs queued requests one by one, newest first (pop: steps are
   *  requested oldest first, but the newest matter most). */
  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.loaded;
      for (let job = this.queue.pop(); job && !this.disabled; job = this.queue.pop()) {
        // Requested before the cache was loaded: may be known by now.
        if (!this.names.has(job.key)) {
          const name = await this.generate(job.input);
          if (name) {
            this.names.set(job.key, name);
            await this.save();
            this.onName();
          } else this.failed.add(job.key);
        }
        this.queued.delete(job.key);
      }
    } finally {
      this.running = false;
    }
  }

  /** One `claude -p` run without tools, MCP servers or a saved session
   *  (so it adds no transcript to scan and no /resume entry). */
  private generate(inp: NameInput): Promise<string> {
    const args = ['-p', '--model', 'haiku', '--no-session-persistence', '--tools', '', '--strict-mcp-config',
      '--system-prompt', SYSTEM, request(inp)];
    return new Promise((resolve) => {
      execFile('claude', args, { timeout: 60_000, maxBuffer: 1 << 16, env: { ...process.env, CLAUDE_CONFIG_DIR: this.configDir } },
        (err, stdout) => {
          if (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              this.disabled = true;
              this.log('stepNames: `claude` is not on PATH; generated names are off until reload.');
            } else this.log(`stepNames: ${err.message.split('\n', 1)[0]}`);
            resolve('');
          } else resolve(clean(stdout));
        });
    });
  }

  /** Writes the cache atomically (temp file, then rename), so a crash
   *  mid-write never leaves a torn file. */
  private async save(): Promise<void> {
    const tmp = `${this.file}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(this.names)));
      await fs.rename(tmp, this.file);
    } catch (e) {
      this.log(`stepNames: cannot save cache: ${e}`);
    }
  }
}

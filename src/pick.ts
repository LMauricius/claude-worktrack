// Cherry-picking a Claude step into a worktree (commits go straight through
// git.cherryPick). The result is staged, never committed. Backups under the
// Claude config dir are only read: merge-file writes its first file (the
// target) alone.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { mergeFile, stage } from './git';
import type { FileChange } from './model';

export interface PickResult {
  conflicts: string[];    // merged with conflict markers, not staged
  skipped: string[];      // left untouched: deleted on one side, changed on the other, or unmergeable
}

/** Contents of a file, or null when it does not exist. */
async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** Apply a step, file by file, as a three-way merge of the step's change
 *  (before → after backup) into the target's file. Cleanly merged files are
 *  staged. Rules per file:
 *   - step deleted it: delete it here if it still matches the step's
 *     "before", else skip
 *   - step created it: copy it here if absent, else merge against empty
 *   - otherwise: merge; a file missing here is skipped */
export async function pickStep(target: string, files: FileChange[]): Promise<PickResult> {
  const clean: string[] = [], conflicts: string[] = [], skipped: string[] = [];
  for (const f of files) {
    const abs = path.join(target, f.path);
    const base = f.left.k === 'backup' ? f.left.file : null;
    const theirs = f.right.k === 'backup' ? f.right.file : null;
    try {
      const now = await readOrNull(abs);

      // --- Deleted by the step ---
      if (!theirs) {
        if (now === null) clean.push(f.path);
        else if (base && now.equals(await fs.readFile(base))) {
          await fs.rm(abs);
          clean.push(f.path);
        } else skipped.push(f.path);
        continue;
      }

      // --- Absent here ---
      if (now === null) {
        if (base) {
          skipped.push(f.path);
          continue;
        }
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.copyFile(theirs, abs);
        clean.push(f.path);
        continue;
      }

      // --- Three-way merge ---
      const n = await mergeFile(target, abs, base ?? '/dev/null', theirs);
      (n ? conflicts : clean).push(f.path);
    } catch {
      skipped.push(f.path);
    }
  }
  await stage(target, clean);
  return { conflicts, skipped };
}

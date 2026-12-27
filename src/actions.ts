// Double-click actions: raise the window of a worktree or session, and
// cherry-pick commits and steps into this window's worktree.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ownerOf } from './claude';
import type { ClaudeIndex } from './claude';
import { ancestry, environOf, konsoleTab, raise } from './focus';
import { cherryPick, commitMessage } from './git';
import { OUTSIDE_ROOT } from './model';
import type { Group } from './model';
import { pickStep } from './pick';
import type { DoubleClick } from './view';

/** The part of the vscode.git extension API (version 1) used here. Why: its
 *  typings are not published as a package. */
interface GitApi { repositories: { rootUri: vscode.Uri; inputBox: { value: string } }[] }

/** Put `msg` into the commit message box of the repository at `root`: set
 *  when the box is empty, appended after a blank line otherwise. Does
 *  nothing when the git extension is disabled. */
async function addCommitMessage(root: string, msg: string): Promise<void> {
  const ext = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
  if (!ext || !msg) return;
  const api = (ext.isActive ? ext.exports : await ext.activate()).getAPI(1);
  const repo = api.repositories.find((r) => r.rootUri.fsPath === root);
  if (!repo) return;
  const cur = repo.inputBox.value.trimEnd();
  repo.inputBox.value = cur ? `${cur}\n\n${msg}` : msg;
}

export interface ActionDeps {
  target: string;                           // this window's worktree
  index: ClaudeIndex;
  worktreePaths: () => readonly string[];   // as of the last rebuild
  refresh: () => void;
}

export function doubleClickHandler(d: ActionDeps): (a: DoubleClick) => Promise<void> {
  // --- Worktree ---
  // VS Code focuses the window that has the folder open, or opens one.
  // KWin raises it too, where Wayland blocks VS Code's own focus request.
  const focusWorktree = async (wt: string): Promise<void> => {
    if (wt === d.target) return;
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(wt), { forceNewWindow: true });
    await raise(await ancestry(process.pid), [path.basename(wt)]);
  };

  // --- Session ---
  // Found through the session's process: run by an extension of this
  // window (nothing to raise), in a terminal of this window (show it), in
  // another VS Code window (raise it by its folder name in the caption), or
  // elsewhere (raise the nearest ancestor's window; Konsole also switches
  // to the session's tab).
  const focusSession = async (sessionId: string): Promise<void> => {
    const p = d.index.liveProcess(sessionId);
    if (!p) {
      void vscode.window.showInformationMessage('This session is not running.');
      return;
    }
    const chain = await ancestry(p.pid);
    if (chain.includes(process.pid)) return;
    for (const t of vscode.window.terminals) {
      const shell = await t.processId;
      if (shell && chain.includes(shell)) {
        t.show(false);
        return;
      }
    }
    const env = await environOf(p.pid);
    // Checked first: VS Code started from Konsole passes KONSOLE_* on too.
    if ([...env.keys()].some((k) => k.startsWith('VSCODE_'))) {
      const paths = d.worktreePaths();
      const own = ownerOf(p.cwd, paths) ?? p.cwd;
      await raise(chain, [...new Set([own, paths[0]].filter((x): x is string => !!x).map((x) => path.basename(x)))]);
    } else {
      await konsoleTab(env);
      await raise(chain);
    }
  };

  // --- Cherry-pick ---
  // Into this window's worktree, staged, with the message added to the
  // commit message box.
  const pick = async (root: string, g: Group): Promise<void> => {
    if (root === OUTSIDE_ROOT) {
      void vscode.window.showInformationMessage('Outside steps cannot be cherry-picked: their files lie under no worktree.');
      return;
    }
    let problems = '';
    if (g.sha) {
      if (await cherryPick(d.target, g.sha)) problems = 'Conflicts: resolve them in the Source Control view.';
      await addCommitMessage(d.target, await commitMessage(d.target, g.sha));
    } else {
      const r = await pickStep(d.target, g.files);
      problems = [
        r.conflicts.length ? `Conflicts (not staged): ${r.conflicts.join(', ')}.` : '',
        r.skipped.length ? `Skipped (deleted on one side or not mergeable): ${r.skipped.join(', ')}.` : '',
      ].filter((s) => s).join(' ');
      await addCommitMessage(d.target, g.label);
    }
    d.refresh();
    if (problems) void vscode.window.showWarningMessage(`Cherry-picked "${g.label}". ${problems}`);
    else void vscode.window.showInformationMessage(`Cherry-picked and staged "${g.label}".`);
  };

  return async (a) => {
    try {
      if (a.k === 'worktree') await focusWorktree(a.path);
      else if (a.k === 'session') await focusSession(a.sessionId);
      else await pick(a.root, a.g);
    } catch (e) {
      void vscode.window.showErrorMessage(`Worktrack: ${(e as Error).message}`);
    }
  };
}

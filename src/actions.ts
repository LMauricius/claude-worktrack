// Context menu actions: raise the window of a worktree or session, and
// cherry-pick commits and steps into this window's worktree.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ownerOf } from './claude';
import type { ClaudeIndex } from './claude';
import { ancestry, environOf, konsoleTab, raise } from './focus';
import { commitMessage } from './git';
import { OUTSIDE_ROOT } from './model';
import { PickError, planChanges, planHistory, planStage, prepareStage, writeStage } from './pick';
import type { PickResult } from './pick';
import type { StateStore } from './states';
import type { Pick } from './view';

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
  store: () => StateStore;                  // current state store (diff sides of steps)
}

export interface Actions {
  focusWorktree(wt: string): Promise<void>;
  focusSession(sessionId: string): Promise<void>;
  pick(a: Pick): Promise<void>;
}

/** The actions; each shows its failures itself (a modal for refused picks,
 *  an error message otherwise), so commands can call them as they are. */
export function actions(d: ActionDeps): Actions {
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
  // Every pick stages a diff into this window's index (pick.ts); the files
  // on disk are never written. The plan depends on what is picked:
  //   - groups of this worktree (chains given): planStage; its commits are
  //     in HEAD already and skipped
  //   - History turns: planHistory, from the History chains
  //   - anything else (commits, other worktrees, gone steps): planChanges
  // Then one flow for all:
  //   1. builds on unstaged earlier work (needs): a modal lists it and
  //      offers Stage All, plus Apply Only This when the pick's own changes
  //      apply without it (prepared first); when they conflict without it,
  //      Apply Only This stages the conflicts
  //   2. a change conflicting with the staged content: a modal lists the
  //      files and offers to stage them as conflicts (Merge Changes)
  // The label goes into the commit message box (a commit: its message;
  // Stage All: every needed group's label too). A refused pick changed
  // nothing; its causes and actions are shown in a modal dialog.
  const pick = async (a: Pick): Promise<void> => {
    if (a.root === OUTSIDE_ROOT) {
      void vscode.window.showInformationMessage('Outside steps cannot be cherry-picked: their files lie under no worktree.');
      return;
    }
    let label = a.label;
    let r: PickResult | undefined;
    let message = a.sha ? await commitMessage(d.target, a.sha) : a.label;
    const list = (xs: string[]) => xs.map((x) => `• ${x}`).join('\n');
    try {
      // --- Plan ---
      const store = d.store();
      const history = a.groups.every((g) => g.kind === 'history');
      const own = a.root === d.target && !!a.chains && !history;
      const groups = own ? a.groups.filter((g) => g.kind !== 'commit') : a.groups;
      if (!groups.length) return;
      const plan = history ? await planHistory(d.target, a.chains ?? new Map(), groups)
        : own ? await planStage(a.root, a.chains!, groups)
        : await planChanges(d.target, a.root, groups);

      // --- 1. Builds on earlier work: say whether its own changes apply alone ---
      const n = plan.needs.length, s = n > 1 ? 's' : '';
      if (n) {
        const what = history ? 'turn' : 'group';
        const alone = await prepareStage(d.target, plan.alone, store).catch((e) => {
          if (e instanceof PickError) return undefined;   // a patch that does not fit alone
          throw e;
        });
        const clash = alone?.conflicts.map((c) => c.path) ?? [];
        const earlier = `Earlier ${what}${s} not staged:\n${list(plan.needs.map((g) => g.label))}`;
        const them = n > 1 ? 'them' : 'it';
        const only = clash.length ? 'Apply Only This as Conflicts' : 'Apply Only This';
        const choice = !alone
          ? await vscode.window.showWarningMessage(
            `"${a.label}" builds on ${n} earlier ${what}${s} that ${n > 1 ? 'are' : 'is'} not staged. Without ${them}, its changes do not apply.`,
            { modal: true, detail: `${earlier}\n\nStage All: the earlier work is staged too.` },
            'Stage All')
          : clash.length
            ? await vscode.window.showWarningMessage(
              `"${a.label}" builds on ${n} earlier ${what}${s} that ${n > 1 ? 'are' : 'is'} not staged. Without ${them}, its changes conflict in ${clash.length} file${clash.length > 1 ? 's' : ''}.`,
              { modal: true, detail: `${earlier}\n\nConflicting without ${them}:\n${list(clash)}\n\n${only}: the conflicts are staged (Merge Changes), the earlier work stays unstaged and untouched. Stage All: the earlier work is staged too.` },
              'Stage All', only)
            : await vscode.window.showWarningMessage(
              `"${a.label}" builds on ${n} earlier ${what}${s} that ${n > 1 ? 'are' : 'is'} not staged, but its own changes apply cleanly without ${them}.`,
              { modal: true, detail: `${earlier}\n\n${only}: only its changes are staged, the earlier work stays unstaged and untouched. Stage All: the earlier work is staged too.` },
              only, 'Stage All');
        if (choice === only && alone) r = await writeStage(d.target, alone);
        else if (choice !== 'Stage All') return;
        else {
          message = [...plan.needs.map((g) => g.label), a.label].join('\n');
          label = `${a.label} (+${n})`;
        }
      }

      // --- 2. Everything it builds on (or nothing else needed) ---
      r ??= await (async () => {
        const full = await prepareStage(d.target, plan.files, store);
        const paths = full.conflicts.map((c) => c.path);
        if (paths.length && await vscode.window.showWarningMessage(
          `"${label}" conflicts with the staged content of ${paths.length} file${paths.length > 1 ? 's' : ''}. Stage ${paths.length > 1 ? 'them' : 'it'} as conflicts?`,
          { modal: true, detail: `${list(paths)}\n\nSource Control then lists them under Merge Changes. The files on disk stay as they are.` },
          'Stage as Conflicts') !== 'Stage as Conflicts') return { empty: false, conflicts: [], cancelled: true };
        return writeStage(d.target, full);
      })();
    } catch (e) {
      const err = e instanceof PickError ? e : new PickError([(e as Error).message], ['Check the repository with `git status`, then try again.']);
      void vscode.window.showErrorMessage(`Cannot cherry-pick "${label}". Nothing was changed.`, {
        modal: true, detail: `Causes:\n${list(err.causes)}\n\nActions:\n${list(err.actions)}`,
      });
      return;
    }
    if (r.cancelled) return;
    if (r.empty) {
      void vscode.window.showInformationMessage(`Nothing to cherry-pick: "${label}" is already staged.`);
      return;
    }
    await addCommitMessage(d.target, message);
    d.refresh();
    if (r.conflicts.length) {
      const files = r.conflicts.map((c) => `${c.path} (${c.kind})`).join(', ');
      void vscode.window.showWarningMessage(`Cherry-picked "${label}" with conflicts in ${files}. Resolve them under Merge Changes in Source Control; the files on disk were not changed.`);
    } else void vscode.window.showInformationMessage(`Cherry-picked and staged "${label}".`);
  };

  const guard = <A extends unknown[]>(f: (...a: A) => Promise<void>) => async (...a: A): Promise<void> => {
    try {
      await f(...a);
    } catch (e) {
      void vscode.window.showErrorMessage(`Worktrack: ${(e as Error).message}`);
    }
  };
  return {
    focusWorktree: guard(focusWorktree),
    focusSession: guard(focusSession),
    pick: guard(async (a: Pick) => { if (a.groups.length || a.sha) await pick(a); }),
  };
}

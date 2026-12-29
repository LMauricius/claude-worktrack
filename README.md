# Claude Worktrack

A VS Code view that shows the Claude Code work in your repository that has not reached the main branch yet. The work of the main checkout is listed directly. Every other git worktree gets a node with the agents working in it. Under it you see its unmerged commits, then Claude's changes, and finally the local changes made outside Claude. Claude's changes are split by session, by the prompt you sent, and by the unit of work Claude did for it, such as a task or a subagent. Work that Claude does on files outside every worktree is listed separately.

The view appears as **Claude Work** in the Source Control sidebar. It reads git and Claude Code's local files, and never writes to Claude Code's files. Git is changed only when you cherry-pick or restore something from a row's context menu.

## Requirements

- VS Code 1.100 or later
- git 2.43 or later
- Optionally, KDE Plasma 6, to bring up the terminal window of a session
- Node.js and npm, to build the extension
- Claude Code, whose data lives in `~/.claude` (or `$CLAUDE_CONFIG_DIR`)

## Installation

Build the package and install it into the editor:

```sh
npm ci
npx @vscode/vsce package --allow-missing-repository --no-dependencies --out claude-worktrack.vsix
code --install-extension claude-worktrack.vsix
```

Reload the editor window afterwards. For VSCodium, use `codium` in the last step.

## What the view shows

```mermaid
flowchart TD
    M[Main checkout] --> MC[Commits not in the main branch]
    M --> ML[Local changes Claude started from]
    M --> MW[Claude's changes]
    W[Linked worktree: branch, agents] --> C[Commits not in the main branch]
    W --> WL[Local changes Claude started from]
    W --> WW[Claude's changes]
    W --> N[Current: edits made outside Claude]
    M & W --> HI[History: every turn, when turned on]
    O[Outside worktrees] --> OW[Claude's recent changes]
    MW & WW & OW --> SE[Sessions, when two or more have changes]
    SE --> PR[Prompts, when the changes span two or more]
    PR --> UN[Units of work, when a prompt has two or more]
    UN --> ST[Steps: one per action]
    UN --> GO[Gone: steps no longer on disk]
    UN --> CU[Current: the action running now]
```

Every step and Current node lists its changed files. When nothing is left to show, the view offers a link to the extension's settings instead. The main checkout has no node of its own: its items sit at the top level of the view, before the linked worktrees.

**Worktrees** come from `git worktree list`. Next to its name, a linked worktree shows how many of its agents are busy (`●`) and idle (`○`). The tooltip lists each agent by name, with its type, task and last activity. A linked worktree with no work to show is hidden, even while a session runs there.

**Commits** are those reachable from the worktree's HEAD but not from the main branch, oldest first. Commits whose changes were already cherry-picked into the main branch are hidden by default. If a commit carries a `Claude-Agent` trailer, its value appears beside the short hash.

**Steps** show what Claude changed, one action at a time. Claude Code saves an undo checkpoint each time you submit a prompt; these are the points that `/rewind` restores. The work between two prompts is first split into units of work:

- the work of a subagent, named after the task Claude gave it;
- a task from Claude's task list, named after its subject;
- work Claude started on its own, such as handling a finished background task, named after the notification;
- everything else.

Each unit is then split into actions, and every action with changes becomes a step. A shell command that Claude described is an action of its own and is named by that description. A series of plain file edits in a row forms one action, named after the files it changed ("Edit model.ts, view.ts"). A step without a name of its own takes its unit's name, or else the name of the unit's action that changed the most files.

A file changed by several actions appears in each of them, with only that action's part of the change. The content between two actions is rebuilt from the edit records in Claude Code's transcripts. When it cannot be rebuilt, the neighboring parts are shown together under the later action. The parts of a file always add up to its whole change. Steps and Current therefore account for everything git reports, unless something else edited the files in the meantime.

Every file has one history of states, made from the checkpoints and edit records of all sessions, in time order, and ending at the file on disk. Each step shows one stretch of that history. A step is listed while its result is not yet staged (with `worktrack.hideStaged`) or committed. Once a file's staged or committed content equals one of its recorded states, everything up to that state disappears from the view, and everything after it stays. Staging a step, or the whole file in the Source Control view, therefore removes exactly that work.

The view lists steps in the order you can stage them, as if you picked them from the top down. Steps that can be staged completely come first, earliest change first, and every pick may make further steps ready. When no remaining step can be staged completely, each step is considered up to its first change that cannot be staged yet, and the step whose stageable part ends earliest comes next. Sessions, prompts and units of work keep their steps together and take the place of their first step. As a result, the first step shown can always be staged completely, and cherry-picking it never conflicts. A step whose own changes conflict with the staged content is shown in the warning color, together with the files that conflict. These are exactly the files that cherry-picking the step on its own would stage as merge conflicts; a step that applies cleanly is never marked, even when it builds on steps that are not staged yet. Sessions, prompts, units of work and linked worktrees are checked the same way, as the one change that cherry-picking them applies: they are marked when that change conflicts, whatever the steps inside them show. Current is always shown in blue instead: it is still being edited, so it never counts as a problem. The session, prompt, unit and linked worktree that hold a session's Current are shown in blue too, which takes precedence over the warning color.

Sometimes a file's staged or committed content equals none of its recorded states, for example after you adjusted it by hand before committing, or when the work was committed from another worktree. The view then starts at the newest recorded state that an earlier commit holds, so every step is a recorded change. Only when no commit holds any of them does it start at the recorded state closest to the staged content, and the difference between the two is listed first, as **Local changes**. Steps whose change the staged content already holds are left out. Rows that would cause problems when picked are marked with a warning color: Local changes that may undo staged or committed work, and steps whose change conflicts with the staged content.

**Gone** steps are Claude's work that left the disk without being committed: you stashed it, discarded it or checked the file out again. They appear faded, next to the steps of the same prompt and with "gone" beside their time. A step counts as gone when the staged or committed content holds its reverse change, while neither that content nor the file on disk holds the change itself. Work that later work rewrote is therefore not gone, and neither is work that a commit once held. Gone steps stay listed for `worktrack.goneDays` days after they were made. The **Forget** button on a gone step, or on one of its files, removes it from the view. A gone step is marked with the warning color when restoring it would conflict with the staged content. Gone work is never counted as a problem of the session, prompt or worktree that holds it, because picking those leaves it out.

**Current** is the action that Claude is doing right now, in the session's latest prompt. Its diff ends at the file on disk. The earlier actions of that prompt are already listed as steps, and when the next action begins, Current's work becomes a step as well. A session has a Current only while it is busy; once it goes idle, its last action is an ordinary step. Current is named after the active task when there is one (for example "Running the tests"), else after Claude's latest action, else after the prompt. A changed file belongs to the turn that was running when the file last changed. A turn lasts until the session's next prompt, or until the session goes idle; when turns of several sessions overlap, the one that started last wins. Edits made outside Claude after Claude's work form the worktree's own Current. In the main checkout, they are not shown. A Current without changes is hidden.

**Grouping** adds a level only where it separates something. Sessions get their own node when two or more of them have changes to show. Within a session, prompts get their own node when the session's changes span two or more prompts. Within a prompt, a named unit of work (a subagent, a task or a notification) gets its own node when the prompt has two or more units. A session, prompt or unit node left with a single child is replaced by that child. As with compact folders in the Explorer, the hidden node's name (shortened when long) appears in front of the child's name, and the child's tooltip describes the hidden node. Next to a node's name you only see its state or time: a session's state, a prompt's time, a step's or commit's time, and a session's Current with the time of its newest change. A session with no changes is hidden.

A session belongs to a worktree when it was started there or when it edited files there, so sessions started elsewhere (for example with `/add-dir`) are included. Only sessions that `worktrack.agents` lists can own a Current; steps are shown for every session. Files changed inside a worktree always belong to that worktree. Files matched by `.gitignore` are left out.

**History** lists every prompt (turn) of the worktree's sessions from the last `worktrack.goneDays` days, with the changes Claude Code recorded for it. Turn it on with the **Show History** button in the view's title bar, or with `worktrack.history`. It comes last in each worktree, starts collapsed and is grouped by session when two or more sessions have turns. History exists because a step can hide older work: when several prompts edit a file through shell commands, Claude Code records no state of the file between them, so their changes form one step named after the latest prompt. History shows each prompt on its own instead. A prompt marked "folded" has no step of its own; its changes are part of later steps.

Each file of a turn holds the edits that the turn's calls recorded for it. The turns are replayed in time order onto the staged content of each file, as if you staged them from the top down. A file's diff shows that turn's change on top of the earlier turns that fit. Files whose change the staged content already holds are hidden, and so are turns left without files. A turn shown in green applies cleanly to the staged content on its own. A plain turn needs earlier turns that are not staged yet. A turn shown in the warning color has a change that fits in no order, for example because its file was changed in a way no transcript recorded. Such files open as the recorded patch instead of a diff. When such a turn was made before HEAD's commit, it is faded instead: its work was most likely committed and later rewritten.

**Outside worktrees** lists the work of active sessions on files that lie under no worktree, such as notes in another directory. Without git, nothing marks this work as finished, so it is shown for a limited time instead. Steps appear while they ended within `worktrack.recentMinutes`. A session's Current shows the outside files that changed since its latest prompt started.

Clicking a file opens its diff in a preview tab. The **Open File** button on a row opens the file itself.

## Navigation

- Clicking a row that is not focused focuses and expands it. Clicking the focused row toggles it.
- Clicking a **Current** node makes the focus follow the newest work in it. When that work turns into a step or a commit, the focus stays on Current. The new node starts expanded if Current was expanded at that moment, and collapsed otherwise.
- Clicking any other row ends the following.
- The title bar button switches the file rows between a flat list and a folder tree. Commits, steps and Current keep their structure in both modes.

## Context menu actions

Right-click a row to act on it:

- **Cherry-Pick** (commit, step, Local changes, Current, session, prompt, unit of work or linked worktree): applies it to the worktree of this window and stages the result without committing. A session, prompt or unit of work picks all of its steps, Local changes and Current as one change; gone steps are left out. A linked worktree picks all of its work as one change: its commits, its steps and its own Current. When the window has that worktree open itself, its commits are skipped, since they are already there. The commit message, or the row's name, goes into the commit message box of the Source Control view: it fills an empty box and is appended to existing text. Work under **Outside worktrees** cannot be cherry-picked.
- **Cherry-Pick** (History turn): stages the turn's recorded changes, from any worktree. See below.
- **Restore** (gone step): stages the change, like a step of another worktree (see below).
- **Forget** (gone step or one of its files): removes it from the view.
- **Open Changes** (file): opens its diff in a regular tab instead of a preview. **Open File** opens the file itself.
- **Open Worktree Window** (linked worktree): brings up the VS Code window that has the worktree open, or opens a new window for it.
- **Show Session** (session): brings up the place where the running session lives. That is its terminal tab when it runs in this window. Otherwise it is the VS Code window or the terminal window around it (in Konsole, the session's tab is selected as well).

### How a cherry-pick applies

Every cherry-pick works the same way, whatever is picked: its change is merged into the staged content of each file as a diff, and the files on disk are never read to decide anything, nor written. Your unstaged work therefore never blocks a pick, and other staged work stays. A commit's change is its diff against its first parent. Steps, Local changes, Current and gone steps bring the change their rows show. A session, prompt, unit of work or linked worktree brings the sum of its rows, per file from the first one's start to the last one's end. History turns bring their recorded changes.

When the pick builds on earlier work that is not staged (steps of this window's own worktree, or earlier History turns), a dialog lists that work. It also tells you whether the pick's own changes apply without it, or which files would conflict. You can stage the earlier work together with it (**Stage All**) or only its own changes (**Apply Only This**). The second choice leaves the earlier work unstaged and untouched, for later; when its changes conflict without it, the conflicts are staged as merge conflicts. A History turn whose changes do not apply without the earlier turns offers **Stage All** only.

When a change conflicts with the staged content, a dialog lists the files. You can stage them as merge conflicts (they appear under **Merge Changes**, while the files on disk stay as they are) or cancel, which changes nothing. A History turn's recorded change has no merge base, so it cannot be staged as a conflict: a pick whose recorded change does not fit is refused.

After you pick work that is not on disk here (a commit, another worktree's work, a gone step), Source Control shows that change as an unstaged undo in your files, since the disk still lacks it. Staging the whole file afterwards would therefore take the pick back out, so stage such files by hunk.

A cherry-pick applies as a whole or not at all. It is refused, and nothing is changed, when the index already holds unresolved conflicts in a picked file, when a file was staged or changed since the view was last updated, when a step's stored content is gone, or when a History change does not fit. A dialog then lists each cause and what to do about it. No commit, branch or `CHERRY_PICK_HEAD` is ever written.

Raising windows other than VS Code's own uses a short KWin script, sent over D-Bus with `dbus-send`. It requires KDE Plasma 6; on other desktops, only windows that VS Code can focus itself come up.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `worktrack.viewMode` | `list` | Show changed files as a flat `list` or as a folder `tree`. |
| `worktrack.baseBranch` | empty | The branch that counts as the main repository. When empty, it is the branch checked out in the main worktree. |
| `worktrack.hideCherryPicked` | `true` | Hide commits whose patch already exists in the main branch (as found by `git log --cherry-pick`). Merge commits are always shown. |
| `worktrack.hideStaged` | `true` | Treat staged changes as committed. Steps and Current are compared with the index instead of HEAD, so only unstaged work is shown. |
| `worktrack.agents` | `recent` | Which agents are listed: `live` (running only), `recent` (running, or active within `recentMinutes`) or `all`. |
| `worktrack.recentMinutes` | `60` | The activity window for `recent`, and how long steps stay under **Outside worktrees**. |
| `worktrack.goneDays` | `30` | How many days gone steps stay listed after they were made. `0` turns them off. |
| `worktrack.history` | `false` | Show the **History** section: every turn within `worktrack.goneDays`, with the changes Claude Code recorded for it. The title bar's **Show History** and **Hide History** buttons switch it. |
| `worktrack.cacheStates` | `true` | Store the file contents rebuilt between two units of work in the extension's storage folder. When off, they are rebuilt from the transcripts each time a diff opens, which uses no disk space but opens such diffs more slowly. |
| `worktrack.claudeConfigDir` | empty | The Claude Code configuration directory. When empty, it is `$CLAUDE_CONFIG_DIR`, or else `~/.claude`. Takes effect after a window reload. |

## Limitations

- Checkpoints, transcripts and the session registry are internal Claude Code files without a stable format. A Claude Code update may change them; the view then shows less detail until the extension is adapted.
- Subagents are recognized through their own transcripts, and their changes are listed as the unit of the call that started them. Their edits share the parent session's checkpoints, so a subagent's work never forms a session of its own.
- Changes are attributed by file modification time, so an edit made by other means while a session works counts as that session's work. Tools that preserve modification times can mislead it.
- Claude Code records which files a shell command changed for most commands, but not for all. A change without such a record goes to the unit that ran the latest shell command before the file changed (in Current), or to the prompt's general unit (in steps). Files that Claude Code never tracked in a checkpoint form no step; they stay in Current.
- Splitting a file's change between units relies on edit records whose format is undocumented. Missing or unexpected records only make the split coarser.
- When one unit of work comes back to a file after another unit changed it, its step shows the whole range, including the other unit's change in between.
- States are compared by content. In a repository whose `.gitattributes` filters or `core.autocrlf` change files when they are staged, staged content never equals a recorded state, so the view falls back to a committed or the closest state.
- The first scan reads every Claude Code transcript on the machine once, which can take a second or two. Later updates read only what was appended.
- Locating a session's window reads its process information from `/proc`, so it works on Linux only.
- VS Code windows all belong to one process. The right one is found by the folder name in its title, which requires the default `window.title` setting and fails when two open folders share a name.
- History replays the change records of Claude Code's transcripts. A recorded hunk is placed where its lines match exactly, nearest to the line it names (like `git apply`), so it may land on another copy of the same lines. Each diff shows exactly what a pick would stage, so check it before picking.
- Gone steps are found only for files whose staged or committed content equals one of their recorded states. When the staged or committed content later changes the same lines again, the work no longer looks undone, and its gone step disappears.
- Gone steps are rebuilt from Claude Code's checkpoints and transcripts. Once Claude Code deletes those (by default after 30 days), the work cannot be listed or restored.
- Steps are compared with HEAD using SHA-1 blob ids. In a SHA-256 repository, steps stay listed after they are committed.

## License

GPL-3.0. See the `LICENSE` file.

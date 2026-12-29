# Claude Worktrack

A VS Code view that shows the Claude Code work in your repository that has not reached the main branch yet. It lists every git worktree with the agents working in it. Under each worktree you see its unmerged commits, then Claude's undo checkpoints, and finally the local changes that belong to neither. Work that Claude does on files outside every worktree is listed separately, per session.

The view appears as **Claude Work** in the Source Control sidebar. It reads git and Claude Code's local files only; it never writes to either. It contacts nothing, unless you opt in to generated step names.

## Requirements

- VS Code 1.100 or later
- git 2.31 or later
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
    W[Worktree: branch, agents] --> C[Commits not in the main branch]
    W --> S[Claude checkpoint steps not in HEAD]
    W --> P[Sessions, when several are active]
    W --> N[Current: remaining local changes]
    P --> PS[The session's steps]
    P --> PN[The session's Current]
    O[Outside worktrees] --> OP[Sessions]
    OP --> OS[Recent steps]
    OP --> ON[Current]
```

Every step and Current node lists its changed files.

**Worktrees** come from `git worktree list`, with the main checkout first. Agents working in a worktree appear next to its name: `●` marks a busy session, `○` an idle one. The tooltip lists each agent with its type, task and last activity.

**Commits** are those reachable from the worktree's HEAD but not from the main branch, oldest first. Commits whose changes were already cherry-picked into the main branch are hidden by default. If a commit carries a `Claude-Agent` trailer, its value appears beside the short hash.

**Steps** are Claude Code's undo checkpoints, the same points that `/rewind` restores. Each submitted prompt starts a checkpoint, so one step covers the file edits of one prompt. A step is listed while its result is not yet in HEAD. Once the work is committed, the step disappears and the commit takes its place.

A step is named after the change it was meant to make, in the style of a git commit subject. The name comes from the first source that has one:

1. The title of a plan that Claude presented during the turn.
2. The task, when Claude tracked exactly one during the turn.
3. The prompt's first sentence, without openers such as "please" or "can you".
4. The previous step's name, when the prompt only continues it ("yes", "do it") or is a slash command.
5. The names of the changed files.

With `worktrack.stepNames` set to `claude`, Claude Code generates the name of each completed step instead (see Settings). The full prompt line is always in the tooltip.

**Current** holds everything else that differs on disk: work since the latest checkpoint, edits made outside Claude, and edits made by shell commands. A session's newest prompt has no closing checkpoint yet, so its work stays in Current until the next prompt is sent. When the work belongs to one session, the description beside Current names the change of that unfinished turn.

A session belongs to a worktree when it was started there or when it edited files there, so sessions started elsewhere (for example with `/add-dir`) are included. Files changed inside a worktree always belong to that worktree. Files matched by `.gitignore` are left out.

**Sessions** appear under a worktree when two or more of its sessions are active, as decided by `worktrack.agents`. Each session node holds that session's steps and its own Current: the files that changed since its latest prompt started. A file that several sessions could claim goes to the session whose latest prompt is newest. Edits made outside Claude stay in the worktree's Current. Steps of sessions that are no longer active stay directly under the worktree. A session with no work gets a node only while it is running.

**Outside worktrees** lists the work of active sessions on files that lie under no worktree, such as notes in another directory. Without git, nothing marks this work as finished, so it is shown for a limited time instead. Steps appear while they ended within `worktrack.recentMinutes`. A session's Current shows the outside files that changed since its latest prompt started.

Clicking a file opens its diff. The **Open File** button on a row opens the file itself.

## Navigation

- Clicking a row that is not focused focuses and expands it. Clicking the focused row toggles it.
- Clicking a **Current** node makes the focus follow the newest work in it. When that work turns into a step or a commit, the focus stays on Current. The new node starts expanded if Current was expanded at that moment, and collapsed otherwise.
- Clicking any other row ends the following.
- The title bar button switches the file rows between a flat list and a folder tree. Commits, steps and Current keep their structure in both modes.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `worktrack.viewMode` | `list` | Show changed files as a flat `list` or as a folder `tree`. |
| `worktrack.baseBranch` | empty | The branch that counts as the main repository. When empty, it is the branch checked out in the main worktree. |
| `worktrack.hideCherryPicked` | `true` | Hide commits whose patch already exists in the main branch (as found by `git log --cherry-pick`). Merge commits are always shown. |
| `worktrack.hideStaged` | `true` | Treat staged changes as committed. Steps and Current are compared with the index instead of HEAD, so only unstaged work is shown. |
| `worktrack.agents` | `recent` | Which agents are listed: `live` (running only), `recent` (running, or active within `recentMinutes`) or `all`. |
| `worktrack.recentMinutes` | `60` | The activity window for `recent`, and how long steps stay under **Outside worktrees**. |
| `worktrack.stepNames` | `local` | How steps are named. `local` uses the sources listed under **Steps**. `claude` runs `claude -p` with the Haiku model once per completed step and uses its answer as the name. It sends the prompt line, the local name and the changed paths; it never sends file contents. The runs use no tools and save no session. Names are cached, so each step costs one run. |
| `worktrack.claudeConfigDir` | empty | The Claude Code configuration directory. When empty, it is `$CLAUDE_CONFIG_DIR`, or else `~/.claude`. Takes effect after a window reload. |

## Limitations

- Checkpoints, transcripts and the session registry are internal Claude Code files without a stable format. A Claude Code update may change them; the view then shows less detail until the extension is adapted.
- Subagents record their edits in their parent session's checkpoints, so work is grouped by session, never by subagent.
- A session's Current claims every file it tracks that changed since its latest prompt started, including edits made by other means in that time.
- Claude Code does not checkpoint edits made through shell commands. Those changes land in the following step, or in Current.
- The first scan reads every Claude Code transcript on the machine once, which can take a second or two. Later updates read only what was appended.
- Steps are compared with HEAD using SHA-1 blob ids. In a SHA-256 repository, steps stay listed after they are committed.

## License

GPL-3.0. See the `LICENSE` file.

# What not to do

This document lists the mistakes to avoid when working on Claude Worktrack. Most of them were made at least once. Each rule says what to avoid and why, so that the reason survives when the code around it changes.

## Protecting the user's work

Claude Worktrack touches repositories full of uncommitted work. Losing any of it is the one failure that cannot be repaired, so these rules come before everything else.

- **Never write the working tree from a pick.** Every Cherry-Pick and Restore stages a diff into the index and nothing else. Files on disk are only read as diff sides.
- **Never let the working tree decide whether a pick may run.** Unstaged changes are the user's business. A pick that is refused because a file has local edits breaks the contract of the whole extension.
- **Never apply part of a pick.** Prepare every object first and write the index once. A pick applies as a whole or not at all.
- **Never suggest a destructive command.** Dialogs, messages and documentation must not recommend discarding changes, checking files out, resetting or cleaning. Any of these can destroy unstaged work, and readers follow such advice without checking.
- **Never create commits, branches, stashes or refs.** The user decides when history is written.
- **Never revert files that hold someone else's uncommitted work.** Edits made in the same file as unrelated local work cannot be undone by restoring an older version; that loses the local work too. Undo such edits change by change, after showing the user what will happen.
- **Never experiment on the real index.** Test picks on a copy of the repository, and make a fresh copy for every run (see "Testing").

## One behavior per action

- **Do not add a second engine for a new kind of node.** Every pick goes through one path: a planner produces per-file changes, `prepareStage` merges them into the index entries, and `writeStage` writes the index. A new node kind gets a planner, never its own merge or write logic.
- **Do not let one command mean different things on different rows.** "Cherry-Pick" on a commit, a step, a worktree or a History turn must follow the same rules and show the same dialogs. A difference the user can notice is a bug, unless it is documented and unavoidable.
- **Do not stack mechanisms to patch gaps.** Chains, gone links and History each grew from a gap in the previous mechanism. Before adding another layer, fix the root cause or extend the existing structure.
- **Do not keep dead code after replacing a path.** Remove the old functions, their helpers and their comments in the same change. Leftovers suggest behavior that no longer exists.
- **Do not special-case an exception silently.** If one action really has to behave differently, decide that explicitly, document it in the README and in the code, and keep the difference as small as possible.

## Design changes

- **Do not change an agreed design in the middle of implementing it.** When real data shows that the design does not work, stop, show the numbers and agree on the change before writing code.
- **Do not reopen settled decisions.** Read the recorded decisions before designing. Asking again for something already decided wastes the user's time and signals that the earlier answer was ignored.
- **Do not answer a question with a rewrite.** When someone asks why something behaves as it does, explain the cause first. Propose a change only after that, and keep it proportional to the problem.
- **Do not let the age of work decide its structure.** The same kind of work should appear as the same kind of node, whether it is a minute or a week old. Where the available data forces a difference, show it openly instead of silently switching representations.

## Reconstructing Claude's work

The extension rebuilds file states from Claude Code's checkpoints and transcripts. Their format is undocumented and their coverage is incomplete.

- **Do not assume the records are complete.** Shell commands leave no checkpoint backups. Files may change without any record in between (manual edits, restores, stashes, picks). Recorded hunks may be shifted against the recorded states, or their context may be missing altogether.
- **Never invent content.** When a hunk does not match, merge the neighboring links or refuse; do not guess a placement. Offset search is allowed only where the result is shown to the user and is exactly what a pick stages (History), never in the chains.
- **Do not hide work by attributing it to someone else.** A change that cannot be split between turns still belongs to every turn involved. Whatever the view folds or leaves out must remain reachable somewhere, and the reason must be visible.
- **Do not mistake "fits" for "not applied yet".** A patch whose context still exists may apply a second time. Check whether the content already holds the change before offering it.
- **Do not assume a committed version was ever recorded.** Commits are often made from states that only shell edits produced. A chain anchored on an old commit replays work that later commits already hold.
- **Do not name git content by symbolic references in URIs.** VS Code caches virtual documents by URI, so `HEAD:path` or `:path` keeps showing old content. Use blob ids, which never change.
- **Do not parse payload lines while scanning.** Transcripts are large. The scan keeps byte ranges, and payloads are read only when a state is needed.
- **Do not let caches grow without bounds.** Every cache needs a size limit and a clear rule for when it is emptied.

## Testing

- **Do not call a change done after testing only the data layer.** Say plainly which parts were not tried inside VS Code (tree, colors, dialogs, menus, content providers).
- **Do not reuse a test copy that an earlier run changed.** A pick test writes the copy's index, and the next run then measures the wrong baseline. Recreate the copy before every run.
- **Do not test only synthetic cases.** The interesting failures come from real transcripts: shell rewrites, interleaved sessions, restores and stashes. Run every change against real data as well.
- **Do not trust a mark without checking the pick.** For every mark the view shows, the corresponding pick must produce the same outcome. Compare both on the same data.

## Documentation

- **Do not let the README and the code disagree.** When behavior changes, the README changes in the same step. Outdated text that describes a removed behavior is a bug.
- **Do not document a difference you could remove instead.** If a paragraph has to explain why two similar nodes behave differently, first ask whether they should.
- **Do not write plans, progress notes or reasoning into the README or code comments.** The README is for people using the extension; comments explain the code as it is.
- **Do not draw diagrams as text art.** Use Mermaid.

## General pitfalls

These apply beyond this project.

- **Fixing symptoms with special cases.** Each special case adds one more path to keep consistent. A few of them turn one feature into several features that only look alike.
- **Diverging code paths for one user-facing action.** Users judge an action by its name, not by the code behind it. Two implementations of one action will drift apart.
- **Silent fallbacks.** A fallback that changes the meaning of a result (another anchor, another attribution, another engine) must be visible to the user, or it becomes a hidden bug.
- **Destructive defaults and advice.** Anything that can lose data must be explicit, opt-in and clearly worded.
- **Trusting undocumented formats.** Parse leniently, verify against real samples, and degrade by showing less, never by showing something wrong.
- **Mutated fixtures.** A test that changes its own input makes every later result meaningless.
- **Growing instead of settling.** When a change needs more and more code to work, the design is probably wrong. Step back before adding the next piece.

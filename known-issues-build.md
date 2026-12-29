# Known issues: build

## Commit 9f72264 ("Double click behaviors") does not type-check

`src/actions.ts` and `src/pick.ts` import members that exist nowhere in the tree:

- `./git`: `cherryPick`, `commitMessage`, `mergeFile`, `stage`
- `./view`: `DoubleClick`
- `ClaudeIndex.liveProcess`
- `Group.sha`

The commit seems to lack its changes to `git.ts`, `view.ts`, `claude.ts` and `model.ts`. The bundle still builds because `extension.ts` does not import these files yet, but `tsc --noEmit` fails.

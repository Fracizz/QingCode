# T81 Set up new worktrees and clean up finished ones

Status: implemented, pending acceptance on Windows and Linux SSH.

A new worktree had no dependencies or local files such as `.env`, so the first turn often failed. Cleanup refused any worktree with ignored files, which means a worktree with `node_modules` could never be removed from the app.

## Setup

- A run configuration can be marked **Use to set up worktrees**. It is stored as `runOnWorktreeCreate` in `.qingcode/run.json`. Older versions ignore and keep the field.
- The worktree dialog reads the source project's configuration, lists the exact commands for the target system, and offers a checkbox that is on by default. Nothing runs for untrusted projects or before the user creates the worktree.
- The commands start in the new worktree next to the new chat. `QN_PROJECT_ROOT` holds the source project path, so a command can copy local files. Output is in the Run panel of the worktree. A notice reports success or failure.
- Tasks in one configuration start together. Join steps that depend on each other with `&&`.
- It uses the existing `run.*` methods, so older target services work.

## Cleanup

- `git.worktree.cleanupCheck` reports uncommitted or untracked files, which still block removal, and lists ignored files.
- The dialog lists the ignored items before removal. The confirmation covers exactly that list. If it changes, the target refuses and the user reviews it again.
- Confirmed items are moved to `worktree-trash` in the daemon state directory and deleted in the background. If a file is in use or Git refuses, they are moved back.
- With an older target service the dialog behaves as before.

## Not included

Automatic or bulk removal. A new worktree without commits already counts as merged, so the merge state alone cannot show that a worktree is finished. Removing branches is also left to the user.

## Acceptance

1. Tests cover the displayed commands, opting out, failure notices, changed confirmations, rollback, and directory links that point outside the worktree.
2. On Windows and Linux SSH, create a worktree that installs dependencies and copies `.env`, then clean it up. On Windows, repeat while an editor holds a file in `node_modules`.

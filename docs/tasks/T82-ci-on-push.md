# T82 Run checks on every push and pull request

Status: backlog, not started.

Workflows run only for `next-v*` tags. The release workflow builds packages and runs the Hub Go tests, but not the Vitest suite or the workspace type checks. Regressions therefore surface at release time or not at all.

## Scope

- Add a workflow for pull requests and for pushes to `master` and `test`, with read-only permissions, no secrets, and cancellation of superseded runs.
- Run type checks, the Vitest suite, `check:local`, `check:lockfile`, the Mobile Web build and the Hub Go tests as separate jobs, so one failure does not hide another.
- Run the Vitest suite on Linux and Windows. Much of the daemon, Git and terminal code branches on the platform.
- Keep release packaging in the tag workflow. Consider requiring these checks before a tag is published.

## Before it can be required

- Remove the timing dependence of tests that failed in full parallel runs on 2027-01-02 and passed alone: `packages/server/src/pi/terminalFork.test.ts`, `packages/server/src/codexHost.test.ts` (large history), `SchedulePanel.test.tsx`, `TerminalView.test.tsx`, `App.test.tsx` and `SelectionLayer.test.tsx`.
- Measure the run time on hosted runners and shard Vitest if a run takes more than about 10 minutes.

## Later

A size budget for the history page and live event payloads, checked in the same workflow.

## Acceptance

1. A pull request with a type error, a failing test or a stale lockfile shows the matching failed job.
2. Ten consecutive runs on an unchanged commit pass on both systems.

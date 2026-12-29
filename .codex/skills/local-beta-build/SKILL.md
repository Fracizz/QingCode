---
name: local-beta-build
description: >-
  Pull the latest code and build a new QingCode beta version (prefer building via agent-cli-x on 10.87 at D:\Code\QingCode; fall back to the local machine if unavailable; do not commit, tag, push, or publish).
  Trigger words: 本地构建 beta, 构建新的 beta 版本, 新的 BT 版本, beta 打包, 拉取代码然后本地构建, local beta build.
---

# Local Beta Build

This skill follows the repository's standard pre-release workflow: first pull the code to the latest `test` branch, then increment the beta number by 1, and finally build the package locally using the unified CLI. **Routine testing does not use `--size-optimized` by default** (standard release, fast incremental builds); include it only when the user says "正式 beta / 体积优化 / 与 CI 一致 / 发布前验收" (official beta / size optimization / CI parity / pre-release acceptance) (see step 3). Perform local actions only: **do not commit, tag, push, or publish a Release** unless the user requests otherwise.

This skill is a **project-level skill**: the single source of truth is in the repository at `.claude/skills/local-beta-build/`, synced into the repository's `.claude` / `.codex` / `.cursor` / `.agents` via `cs-skills-deploy --project D:\Code\QingCode`. Do not sync to global directories such as `~/.claude`, `~/.codex`, `~/.cursor`, or `~/.agents`, and do not publish to a remote skill library.

## 0. Choose the build machine (prefer 10.87)

First check whether the agent-cli-x node **192.168.10.87** (`windows-91295`) is available. If it is available, execute all the steps below against its `D:\Code\QingCode`; otherwise, fall back to the current repository on the local machine.

```powershell
agent-cli-x peer list 10.87          # exit 1 = not registered → fall back to local machine
agent-cli-x info windows-91295       # exit 100/101/106 etc. = unreachable/authorization issue → fall back to local machine and explain the reason in the report
agent-cli-x exec windows-91295 --cwd dl: --timeout 120 "Set-Location -LiteralPath 'D:\Code\QingCode'; git status -sb"
```
- This node has no workspace pointing to the repo (only `dl` / `cdrive`, with read-only path permissions), so **do not use `read`/`edit`/`write` to modify repo files**: use `exec --cwd dl:` for every command, with `Set-Location -LiteralPath 'D:\Code\QingCode'` at the start of the command, and use `pnpm bump:version <版本>` to change the version.
- Each `exec` runs in a new shell, with no directory or environment variables preserved between steps; for multi-line commands or commands with complex quoting, write a local script first and then use `exec --script`.
- Use background mode for packaging: `exec ... "pnpm package:local start --jobs 3"` (add `--size-optimized` for the official beta) to get a run-id, then poll with `exec ... "pnpm package:local status <run-id>"` (or use `exec --detach` + `job logs windows-91295 <id> --follow`). Do not hold the default timeout with long foreground commands.
- Leave build artifacts in `D:\Code\QingCode\release\` on 10.87; do not copy them back to the local machine unless the user asks; state in your report that the build was done on 10.87 and give the remote path.
- Write timing records as usual to the **build machine's** repo `.dev/beta-build-timings.md` (append via `exec` on 10.87).
- Do not call `agent-cli-x` again inside the node's `exec` (relaying is forbidden); if you encounter `not allowed to relay`, stop and inform the user.

## Pre-flight Checks

- The current branch should be `test` (tracking `origin/test`); master usually lags behind test, so do not package from master.
- Toolchain: pnpm 11.0.8, Node >= 22.12; Rust and Android toolchains per `mobile/README.md` (if the Android toolchain is missing, the APK is skipped and desktop artifacts are not blocked).
- Changes to only the 2 version files (`package.json`, `tauri.conf.json`) in the workspace are normal (uncommitted after the last beta packaging); do not treat them as dirty changes and roll them back.

## 1. Pull the Code

```powershell
git fetch --all --prune
git status -sb
git rev-list --left-right --count origin/test...HEAD   # left = remote-only, right = local-only
```
- If behind (left side is non-zero) and the working tree is clean: `git pull --ff-only`.
- If behind but the working tree has version number changes: run `git stash push` first, then `git pull --ff-only`, then **discard the stash** and re-bump according to step 2 (do not merge conflicting version numbers).
- Local version number changes only affect the packaged version and do not block pulling; confirm that `git status -sb` is in sync with `origin/test` before continuing.

## 2. Bump the version number

Read the `version` in `package.json` (in the form `0.1.18-beta.18`), and increment the beta sequence number by 1 (→ `0.1.18-beta.19`). The following must be modified in sync:

| File | Location |
| --- | --- |
| `package.json` | `version` |
| `src-tauri/tauri.conf.json` | `version` |

You can use `pnpm bump:version <版本>` directly. **Do not** change the versions in `src-tauri/Cargo.toml`, `qingcode-server/Cargo.toml`, or `Cargo.lock`:
they are fixed at `0.0.0`, and the Rust-side version is read from `tauri.conf.json` by build.rs; bumping the Cargo version produces new crate hashes, invalidating the incremental cache and causing old cache directories to accumulate. After a successful packaging, the incremental cache in `src-tauri/target` is automatically cleaned up according to policy.

Verify that no old version remnants remain:

```powershell
rg -n "0\.1\.18-beta\.\d+" --glob '!node_modules' --glob '!target' --glob '!release' --glob '!dist'
```
The beta version strings in `src/test-pages/` and `scripts/web-tests/` are test fixtures; do not change them.

## 3. Local packaging

```powershell
pnpm package:local start --jobs 3                    # default (daily testing): background normal release build, returns run-id
pnpm package:local start --jobs 3 --size-optimized   # official beta: background size-optimized build, consistent with CI artifacts
pnpm package:local                                   # foreground: installer + Server offline package + APK
pnpm package:local status <run-id>                   # view status and logs for each stage
pnpm package:local cancel <run-id>                   # cancel (--task apk cancels only the APK)
```
- **When to include `--size-optimized`**: By default (for daily tests like "local build Beta" or "new BT version"), **do not** include it — use `[profile.release]` (opt-level 2, codegen-units 16, no LTO, incremental), which usually produces a build in one or two minutes when only changing the frontend or a small amount of Rust; note in the report: "ordinary release, size is larger than CI artifacts (installer about +19%, Server offline package about +25%)". Include it only when the user explicitly says "official beta", "size optimization", "consistent with CI", "pre-release acceptance", or needs to send the package to someone else.
- `--size-optimized` is converted by the unified CLI into `-SizeOptimized` and forwarded to the two Rust stages `server` / `installer` (`opt-level = "s"` + fat LTO + codegen-units 1, incremental disabled), making the artifact size match the CI release. Use `pnpm package:local --plan --size-optimized` to first confirm the parameter has been forwarded.
- With size optimization, dependency crate caches can still be reused, but the project's own crates are rebuilt in full each time, and fat LTO is redone entirely each time, with a lower bound of about 12 minutes (measured 707–930s, with `installer` slowest at 440–580s): **be sure to use `start` background mode** and poll `status`, or tee the output to a log under `.dev/`; do not use a foreground command with the default 2-minute timeout. Using `start` is also recommended for ordinary releases, since the first time you switch profiles, dependencies must be recompiled once under the new settings.
- Time consumption does not rely on manual timing: the run-id recorded by `start` already contains `startedAt` / `finishedAt` and the start/end times of each `tasks[]` entry; Step 4 uses this to calculate the total time and per-segment time. Only when running `pnpm package:local` in the foreground do you need to record the start and end times yourself.
- Only one unified packaging task is allowed per workspace; do not run it concurrently with other packaging scripts (`pnpm package`, `package:exe`, etc.).
- When `active.lock` is reported, first confirm that the PID in it and the Cargo/Java child processes have exited before deleting the lock.
- After each successful build, `release/` only keeps the latest 3 semantic versions; this is normal cleanup.

## 4. Acceptance and Reporting

```powershell
Get-ChildItem release | Sort-Object LastWriteTime -Descending | Select-Object -First 8 Name,Length,LastWriteTime
```
- Success is determined by the **current timestamp** `release/QingCode_<版本>-setup.exe`, `release/QingCode-servers.zip`, `release/QingCode_<版本>-android.apk` + `release/QingCode-Android.apk`; old files from failed/cancelled runs do not count as artifacts.
- Report contents: pull result (whether there are new commits, whether up to date), new version number, **total Windows exe duration and total APK duration**, and the path, size, and timestamp of each artifact; if the APK is skipped due to a missing toolchain, this must be stated explicitly.
- Do not run `pnpm smoke:start`: it targets the unversioned `release/QingCode.exe`, and the local beta build does not generate that alias.
- After finishing, the version number change is still uncommitted; inform the user and wait for whether to commit (commit message format: `chore: bump version to <版本> for local beta build`).

### Recording and Reporting Build Durations

Every build must have its duration recorded; do not just describe it from memory in the reply:

1. Fetch the data: `pnpm package:local status <run-id>`. Calculate per-stage durations from each `tasks[]` entry's `startedAt` / `finishedAt` (`frontend`, `icons`, `server`, `embed`, `installer`, `apk`); compute all three summary metrics:
   - **Total Windows exe duration** = `installer.finishedAt - run.startedAt`: from run start to completion of the installer exe artifact, including the preceding `frontend` / `icons` / `server` / `embed` (i.e. the time the user actually waits for the desktop installer).
   - **Total APK duration** = `apk.finishedAt - run.startedAt`: from run start to completion of the APK artifact (runs in parallel with exe, usually shorter than exe).
   - **Total full-pipeline duration** = `run.finishedAt - run.startedAt`.
   On failure or cancellation, use the last timestamp and mark it as incomplete; do not record it as a successful duration. The notes column must clearly state `冷构建` / `增量构建` and `体积优化 --size-optimized` / `普通 release`; the two duration types differ greatly, so when comparing with the previous record, only compare like with like.
2. Append a row to `.dev/beta-build-timings.md` (`.dev` is already in `.gitignore`, so keep it local only and do not commit it; if the file does not exist, write the table header first; in the notes column, clearly state `冷构建` / `增量构建`, the stage where failure or cancellation occurred, and whether the APK was skipped due to a missing toolchain; use the local timezone for times, with a consistent format within a single record):

```markdown
| Completion time | Version | run-id | Windows exe total duration | APK total duration | Full-process total duration | Per-stage duration | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-21 21:31 | 0.1.19-beta.5 | mwqg1t10-4eeb7544 | 144s | 13s | 144s | frontend 8s / icons 1s / server 42s / embed 1s / installer 100s / apk 12s | incremental build |
```
3. The report should give: **Windows exe total time** (desktop installer from start to final package), APK total time, end-to-end total time, the slowest stage (usually `installer`'s Cargo/NSIS or `server`), and the difference in **Windows exe total time** from the previous record of the same kind (e.g., `+12s vs. beta.4 incremental build`). If `.dev/beta-build-timings.md` has no history, report only the current run.

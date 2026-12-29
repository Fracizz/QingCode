---
name: qn-package
description: Build beta (BT) or stable versions for the current QingCode Next project. Used for packaging, releasing, building BT, building stable versions, and Windows installer or Android APK requests. By default, builds both platforms and retrieves verified artifacts back to the local machine.
---

# QingCode Next Packaging

Run `python scripts/qn-package.py` at the root of the current repository. By default, builds the Windows x64 NSIS installer and Android APK of the same version in parallel on `windows-91295` (10.87). Uses the existing toolchain and increments the beta sequence number based on the highest historical number. Archives after all selected platforms succeed and pass verification. The transfer directory is `D:/Code/QingCode-next/release/.qn-transfers`, accessed via `qn-transfer:` of agent-cli-x. The build machine retains the two most recent versions by artifact time, while also cleaning up old version archives, desktop build output, expired transfer directories, and unfinished transfer directories older than one day. It also cleans up packaging directories under the old download directory that match the same conditions. After retrieval, verifies SHA-256 again, places the artifacts and `SHA256SUMS-<版本>.txt` into the repository root's `release/`, and keeps only the two most recent versions locally as well.

- 「all」 or 「BT」 uses a single default command. Separate packaging requests share the build directory and version archive, and queue on the build machine. Only add `--stable` when the user explicitly requests 「正式版」 or `stable`.
- When packaging Windows or Android separately, append `desktop` or `android` respectively. When the user specifies a base version, add `--base-version X.Y.Z`. Only add `--remote-only` when the user explicitly requests the artifacts remain on the build machine.
- The packaging source is the current Git commit. When the user requests that uncommitted code also be included, first confirm their commit authorization. Packaging itself uses `--publish never`. Committing, pushing source code, or publishing artifacts are handled separately according to the user's authorization.
- Monitor the task until the selected targets complete. If the transfer is interrupted, retrieve the same version still retained on the build machine from the transfer path in the log, verify against `SHA256SUMS`, and archive to the local `release/`, then run `node apps/desktop/build/release-retention.mjs` to clean up old local versions. On delivery, provide clickable file links to the version, source commit, and artifacts. If dependencies are missing, report the specific names.

When modifying this skill later, use this directory as the source and sync to the Codex, Cursor, and Claude project directories via `cs-skills-deploy` with `--project <仓库根目录>`.

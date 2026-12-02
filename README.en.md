<p align="center">
  <img src="./branding/icon.svg" alt="QingCode Next" width="96" />
</p>

<h1 align="center">QingCode Next</h1>

<p align="center"><b>Drive Codex, Claude, and pi on your own machine, over SSH, or on Windows targets, and pick up the same conversation on your phone when you step away.</b></p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><strong>Download</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="./HELP.md"><strong>User guide</strong></a> ·
  <a href="./docs/client-capabilities.md">Desktop vs. mobile</a> ·
  <a href="./docs/agent-capabilities.md">Agent capabilities</a> ·
  <a href="./docs/roadmap.md">Roadmap</a>
</p>

<p align="center">
  <b>English</b> · <a href="./README.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/v/release/Fracizz/QingCode?include_prereleases&sort=date&label=release&labelColor=333333&color=4ECDB5" alt="latest release" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Android-333333?labelColor=333333&color=4ECDB5" alt="platforms" />
</p>

- **Conversation first**: Codex, Claude, and pi sessions live in one workbench, with streaming replies, approvals, questions, plans, subagents, background tasks, steering, and queued messages.
- **Every machine works the same way**: local, SSH, and TLS direct targets all run the same server. Windows targets get the same features as Linux targets.
- **Sessions survive disconnects**: a resident daemon on the target machine hosts sessions and terminals. If you close the window or lose the network, the agent keeps running, and you reattach when you reconnect.
- **Continue on your phone**: the Android app reaches targets through a paired computer. You can follow progress, answer approvals, keep sending messages, and open terminals.
- **A practical dev loop**: file tree and editor, diffs, a Git panel, tabbed terminals, run configurations, and scheduled tasks all sit in one window.
- **Official programs only**: QingCode Next drives the official Claude, Codex, or pi program that you install and authenticate on the target machine before starting a conversation. QingCode Next ships no model and proxies no requests. You handle approvals.

## Quick start

1. Download the build for your computer from the [release page](https://github.com/Fracizz/QingCode/releases). See [Get the app](#get-the-app) for the files.
2. Install and authenticate the official agent on the target machine. For Codex, run `codex login`. For Claude, run `/login` inside the official `claude` program. For pi, configure a provider in the official program.
3. Open QingCode Next. The local target is available by default. Add remote machines from the sidebar or **Settings → Connections**.
4. Click **Add project (+)** next to Workspaces in the sidebar and pick a host and project directory. Confirm whether to trust the project the first time you open it.
5. Press `Ctrl+N` for a new session, choose the agent, model, and access mode in the composer, and send a message.
6. To continue on your phone, enable the gateway in **Settings → Mobile connection** and scan the pairing code with the Android app.

Upgrading from the old QingCode? See [Migrating from the old version](#migrating-from-the-old-version).

## Screenshots

### Windows desktop

[![Full-screen Windows workbench showing the session list, conversation, and project files](./docs/screenshots/windows-workspace.png)](./docs/screenshots/windows-workspace.png)

### Mobile

<p align="center">
  <a href="./docs/screenshots/mobile-chat.png"><img src="./docs/screenshots/mobile-chat.png" alt="The same conversation open on mobile" width="320" /></a>
</p>

Both screenshots show a demo conversation. The mobile screenshot was captured in the development preview.

## Features

| Feature | Details |
|---|---|
| Multi-agent sessions | Create, resume, page through history, rename, archive, fork, and edit and resend. Set a default agent for new sessions per target |
| Sending while running | Messages sent during a run are queued by default. You can also steer the current turn or interrupt and send. Queued messages can be edited and survive restarts |
| Approvals and access | Three levels: Ask for approval, Approve for me, and Full access. Agent questions and MCP requests appear as cards for you to handle |
| Models and usage | Model and reasoning effort options follow the agent and target. Shows context usage, account quota, and a tool-call summary, with manual compaction |
| Remote targets | SSH supports passwords, key files, and ssh-agent. The first connection confirms the host fingerprint, then the remote server is deployed and started automatically. TLS direct connections pin the certificate fingerprint and authorize each client separately |
| Files and Git | File tree, file name and content search, CodeMirror editing, conflict merging, diff views, plus staging, commits, branches, and remote operations |
| Terminal | Tabbed terminals hosted by the daemon, with output search and reattach after disconnects. Selected output can go into the chat draft. Windows targets can use the system ConPTY |
| Run configurations | Compatible with `.qingcode/run.json`. Start or stop a group of services in one click |
| Scheduled tasks | Per-project daily, weekday, or weekly schedules for Codex, Claude, and pi, executed on the target machine |
| Mobile | QR pairing with multiple saved computers. The phone supports chat, read-only browsing and downloading of project files, terminals, theme, and font size |
| Interface | Dark, Gray, and Light themes, Chinese and English UI, and a command palette |

See the [Agent capability matrix](docs/agent-capabilities.md) for per-agent coverage and [Desktop vs. mobile](docs/client-capabilities.md) for platform differences. Both documents are in Chinese.

## Get the app

Download a release whose tag starts with `next-v` from [GitHub Releases](https://github.com/Fracizz/QingCode/releases).

| Platform | File |
|---|---|
| Windows x64 | `QingCode-Next-<version>-x64.exe` (NSIS installer) |
| Android 8.0+ | `QingCode-Next-<version>-android.apk`, which works with a running desktop app |
| Linux x64 | `QingCode-Next-<version>-linux-x64.tar.gz`, extract and run `qingcode` |
| macOS Apple Silicon | `QingCode-Next-<version>-macos-arm64.dmg` |
| macOS Intel | `QingCode-Next-<version>-macos-x64.dmg` |
| Checksums | `SHA256SUMS-<version>.txt` |

- Betas are published as prereleases. [In-app updates](#in-app-updates) are available on Windows and Android. Download updates for Linux and macOS from the release page.
- The Android app is distributed through Releases only. Updates install over the existing app with the same release signature.
- On Ubuntu systems that restrict unprivileged user namespaces, configure an AppArmor profile for the `qingcode` executable. See the [Ubuntu release notes](https://github.com/ubuntu/ubuntu-release-notes/blob/main/docs/24.04/index.md#unprivileged-user-namespace-restrictions).
- The macOS packages are ad-hoc signed. Gatekeeper may block the first launch.

## Requirements

- Desktop: Windows x64, Linux x64, or macOS on Apple Silicon or Intel.
- Targets: the local machine, or a Linux or Windows host reachable over SSH. If the remote host lacks Node 18 or later and the installer bundles Node for that platform, the bundled Node is pushed and used automatically.
- Install the official `codex`, `claude`, or `pi` program on the target machine. Sign in or configure a provider in the official program.
- Mobile: Android 8.0 or later, with network access to the running computer over LAN, Tailscale, or port forwarding.

On desktop, click the question mark at the bottom of the left sidebar to open the [online user guide](./HELP.md), [report a bug](https://github.com/Fracizz/QingCode/issues/new), or [visit the GitHub repository](https://github.com/Fracizz/QingCode) in your default browser.

## Migrating from the old version

The old QingCode was built with Tauri and Rust around a multi-project terminal workbench. It is archived on the [`archive/rust-tauri`](https://github.com/Fracizz/QingCode/tree/archive/rust-tauri) branch. Its last stable release is v0.1.23 and it receives no further updates. QingCode Next is a conversation-first reimplementation that keeps SSH remotes, terminals, run configurations, and mobile access in the new architecture.

- Windows: when the installer finds the old version, it installs over it and keeps the old data. After the first launch, import the old connections and projects with **Import** in the sidebar or **Import legacy QingCode data** in the command palette.
- Android: the package name stays `com.qingcode.companion`, so the APK installs over the old app.

## Compliance

QingCode Next is a front end for official agents that you install and authenticate on the target machine before starting a conversation. It does not read or store agent credentials, impersonate official clients, call private APIs, or make approval decisions for you. Logs never contain tokens, passwords, or private keys. See the [Agent adapter rules](docs/agent-adapters.md) (Chinese) for the full terms.

## Running from source

QingCode Next is built with Electron and TypeScript. The desktop app lives in `apps/desktop`, the Android app in `apps/mobile`, and the resident target server in `packages/server`.

`pnpm dev` builds the server first and then starts the desktop dev environment. `pnpm check` runs type checks and Vitest for every package. Offline preparation of dependencies and Electron is in [scripts/deps-via-1087.sh](scripts/deps-via-1087.sh). Development conventions are in [AGENTS.md](AGENTS.md).

## Windows x64 packaging

Run `pnpm package` from the repository root of the current QingCode Next worktree. Each run produces a new `X.Y.Z-beta.N` version, with the beta number based on a Unix millisecond timestamp. The NSIS installer and `win-unpacked/` go to `release/<version>/` at the repository root.

To build the Windows installer and the Android APK together on the Windows build machine, run `python scripts/qn-package.py`. By default it continues the beta sequence archived on the build machine. The verified installer, APK, and `SHA256SUMS-<version>.txt` are placed directly in `release/` at the local repository root. Add `--stable` for a stable release. [Packaging skill](.agents/skills/qn-package/SKILL.md)

After a successful build, both entry points keep the two most recent local versions by artifact time and remove older ones.

Upgrade installs continue the Next 0.0.3 release sequence. The Windows installer keeps Rust-era data so users can choose to import it after the first launch. Android keeps the package name `com.qingcode.companion` and bumps its own version code so it installs over the Rust APK.

For a stable release, set `QINGCODE_PACKAGE_CHANNEL=stable` explicitly for that command. The commands below are for PowerShell.

```powershell
cmd /d /c 'set QINGCODE_PACKAGE_CHANNEL=stable&& pnpm package'
```

The base version comes from `apps/desktop/package.json`, with a minimum of 0.0.3. To override it once, set `QINGCODE_PACKAGE_BASE_VERSION`. For example, the following command produces a new local `0.0.4-beta.N` package.

```powershell
cmd /d /c 'set QINGCODE_PACKAGE_BASE_VERSION=0.0.4&& pnpm package --publish never'
```

### GitHub releases

Pushing a `next-vX.Y.Z` or `next-vX.Y.Z-beta.N` tag builds all listed packages from the tagged commit, generates an app SHA-256 manifest, and uploads them to the same GitHub Release. Betas publish automatically as prereleases. Stable releases start as drafts. Bilingual release notes go in `docs/release-notes/<tag>.md`. [Release workflow](.github/workflows/qingcode-next-release.yml)

Stable GitHub release notes link to the plugin download and build instructions at the release tag. Maintainers run `node --experimental-strip-types scripts/upload-release-plugins.mjs next-vX.Y.Z` locally to upload verified `.qnplugin` and `.sha256` files to the draft and download them again for verification, then publish the release. [Build and download plugins](docs/plugin-downloads.md) · [Stable release steps](docs/tasks/T42-offline-tool-plugins.md#制作发布附件)

Android uses the existing release key. Set `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, and `ANDROID_KEY_ALIAS` in GitHub Actions secrets. Set `ANDROID_KEY_PASSWORD` if the key has a separate password.

### In-app updates

Windows and Android check GitHub for Next releases on every cold launch. Users can also check manually from About. To enable a Gitee mirror, sync the packages and checksum manifest under the same `next-v<version>` tag and set the GitHub Actions repository variable `QINGCODE_GITEE_RELEASE_REPOSITORY` to the mirror’s `owner/repo`. Windows also accepts the SHA-256 digest supplied by GitHub. Use `## 中文` and `## English` headings in the release body. The update dialog opens in the app’s language and lets users switch when both translations are available.

Stable builds offer stable updates. Beta builds can receive newer beta or stable releases. After the download is verified, users can select Install and restart on Windows to upgrade with NSIS. Android opens the system installation prompt.

## Tech stack

Electron · React 19 · TypeScript · Vite · Tailwind CSS · Zustand · CodeMirror 6 · xterm.js · ssh2. The target server uses only Node built-in modules. The Android app is a native Java shell around a WebView.

## Acknowledgments

Thank you to the maintainers and contributors who share their work as open source and provide public interfaces. Their designs, tools, and interfaces help make QingCode Next possible.

- The remote connection architecture and Codex quota display draw inspiration from [Orca](https://github.com/stablyai/orca).
- Conversation steering, plans, and background task interactions draw inspiration from [Paseo](https://github.com/getpaseo/paseo).
- The usage history view can read daily reports generated on the target machine by [ccusage](https://github.com/ccusage/ccusage).
- QingCode Next connects to pi, an open-source coding agent, through its official RPC mode. [pi source](https://github.com/earendil-works/pi) · [RPC documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- Thanks to Anthropic for the public Agent SDK and CLI interfaces that QingCode Next uses to integrate Claude Code. [Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) · [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)
- Thanks to OpenAI for open-sourcing the Codex CLI and publishing the App Server protocol that QingCode Next uses to connect to Codex sessions. [Codex CLI source](https://github.com/openai/codex) · [App Server documentation](https://learn.chatgpt.com/docs/app-server)

<p align="center">
  <img src="./branding/icon.svg" alt="QingCode Next" width="96" />
</p>

<h1 align="center">QingCode Next</h1>

<p align="center"><b>Drive Codex, Claude, and pi on your own machine, over SSH, or on Windows targets, and pick up the same conversation on your phone when you step away.</b></p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><strong>Download</strong></a> ·
  <a href="./HELP.md"><strong>User guide</strong></a> ·
  <a href="./docs/client-capabilities.md">Desktop vs. mobile</a> ·
  <a href="./docs/agent-capabilities.md">Agent capabilities</a> ·
  <a href="./docs/roadmap.md">Roadmap</a>
</p>

<p align="center">
  <b>English</b> · <a href="./README.md">简体中文</a>
</p>

- **Conversation first**: Codex, Claude, and pi sessions live in one workbench, with streaming replies, approvals, questions, plans, subagents, background tasks, steering, and queued messages.
- **Every machine works the same way**: local, SSH, and TLS direct targets all run the same server. Windows targets get the same features as Linux targets.
- **Sessions survive disconnects**: a resident daemon on the target machine hosts sessions and terminals. If you close the window or lose the network, the agent keeps running, and you reattach when you reconnect.
- **Continue on your phone**: the Android app reaches targets through a paired computer. You can follow progress, answer approvals, keep sending messages, and open terminals.
- **A practical dev loop**: file tree and editor, diffs, a Git panel, tabbed terminals, run configurations, and scheduled tasks all sit in one window.
- **Official programs only**: QingCode Next uses public interfaces to run the official agents you install. The official programs on your target machine make the model requests, and you decide what to approve.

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
| Sending while running | Messages sent during a run steer the current turn by default. You can queue them or interrupt and send instead. Queued messages can be edited and survive restarts |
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

## Requirements

- Desktop: Windows x64.
- Targets: the local machine, or a Linux or Windows host reachable over SSH. If the remote host lacks Node 18 or later and the installer bundles Node for that platform, the bundled Node is pushed and used automatically.
- Agents: the official `codex`, `claude`, or `pi` installed and signed in on the target. QingCode Next only checks whether you are signed in and tells you to sign in through the official program.
- Mobile: Android 8.0 or later, with network access to the running computer over LAN, Tailscale, or port forwarding.

For step-by-step usage, shortcuts, and FAQs, see the [User guide](./HELP.md).

## Compliance

QingCode Next is an independent third-party client with no affiliation with OpenAI or Anthropic. You install the official agents on a target machine you manage and sign in or configure an API key through the official program. For Claude, QingCode Next uses the official Agent SDK to start your installed, unmodified copy of Claude Code.

QingCode Next does not manage agent accounts, subscriptions, quotas, or billing. It does not read or store agent sign-in credentials or call private APIs. The provider applies usage and charges to your own account under its terms. See the [Agent adapter rules](docs/agent-adapters.md) (Chinese) for details.

## Running from source

QingCode Next is built with Electron and TypeScript. The desktop app lives in `apps/desktop`, the Android app in `apps/mobile`, and the resident target server in `packages/server`.

`pnpm dev` builds the server first and then starts the desktop dev environment. `pnpm check` runs type checks and Vitest for every package. Offline preparation of dependencies and Electron is in [scripts/deps-via-1087.sh](scripts/deps-via-1087.sh). Development conventions are in [AGENTS.md](AGENTS.md).

## Windows x64 packaging

Run `pnpm package` from the repository root of the current QingCode Next worktree. Each run produces a new `X.Y.Z-beta.N` version, with the beta number based on a Unix millisecond timestamp. The NSIS installer and `win-unpacked/` go to `release/<version>/` at the repository root.

To build the Windows installer and the Android APK together on the Windows build machine, run `python scripts/qn-package.py`. By default it continues the beta sequence archived on the build machine. The verified installer, APK, and `SHA256SUMS-<version>.txt` are placed directly in `release/` at the local repository root. Add `--stable` for a stable release. [Packaging skill](.agents/skills/qn-package/SKILL.md)

After a successful build, both entry points keep the two most recent local versions by artifact time and remove older ones.

For a stable release, set `QINGCODE_PACKAGE_CHANNEL=stable` explicitly for that command. The commands below are for PowerShell.

```powershell
cmd /d /c 'set QINGCODE_PACKAGE_CHANNEL=stable&& pnpm package'
```

The base version comes from `apps/desktop/package.json` by default. To override it once, set `QINGCODE_PACKAGE_BASE_VERSION`. For example, the following command produces a new local `0.0.2-beta.N` package.

```powershell
cmd /d /c 'set QINGCODE_PACKAGE_BASE_VERSION=0.0.2&& pnpm package --publish never'
```

The GitHub publish configuration reads the current worktree's `origin`. Betas are published as prereleases with tags starting with `next-v`.

### In-app updates

Windows and Android check GitHub for Next releases on every cold launch. Users can also check manually from About. Set `QINGCODE_GITEE_RELEASE_REPOSITORY` to the official Gitee `owner/repo` before building both apps to enable the mirror. Publish the same `next-v<version>` tag on both providers with `QingCode-Next-<version>-x64.exe`, `QingCode-Next-<version>-android.apk`, and `SHA256SUMS-<version>.txt`. Windows also accepts the SHA-256 digest supplied by GitHub. Use `## 中文` and `## English` headings in the release body. The update dialog opens in the app’s language and lets users switch when both translations are available.

Stable builds offer stable updates. Beta builds can receive newer beta or stable releases. After the download is verified, users can select Install and restart on Windows to upgrade with NSIS. Android opens the system installation prompt.

The offline `rg` plugin package can be published as a separate asset with the same version. See [Offline tool plugins](docs/tasks/T42-offline-tool-plugins.md#制作发布附件) for the build commands and platform list.

## Tech stack

Electron · React 19 · TypeScript · Vite · Tailwind CSS · Zustand · CodeMirror 6 · xterm.js · ssh2. The target server uses only Node built-in modules. The Android app is a native Java shell around a WebView.

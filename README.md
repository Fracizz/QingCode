<p align="center">
  <img src="./branding/icon.svg" alt="QingCode" width="96" />
</p>

<h1 align="center">QingCode</h1>

<p align="center"><b>Drive Codex, Claude, and pi on your own machine, over SSH, or on Windows targets, and pick up the same chat on your phone when you step away.</b></p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><strong>Download</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="./HELP.md"><strong>User guide</strong></a> ·
  <a href="./docs/client-capabilities.md">Desktop vs. mobile</a> ·
  <a href="./docs/agent-capabilities.md">Agent capabilities</a> ·
  <a href="./docs/roadmap.md">Roadmap</a>
</p>

<p align="center">
  <b>English</b> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/v/release/Fracizz/QingCode?include_prereleases&sort=date&label=release&labelColor=333333&color=4ECDB5" alt="latest release" /></a>
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/downloads/Fracizz/QingCode/total?label=downloads&labelColor=333333&color=4ECDB5" alt="total downloads" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-333333?labelColor=333333&color=4ECDB5" alt="platforms" />
</p>

## Why we built QingCode

Our projects live on Windows PCs and Linux servers, some reachable only over a private network. We wanted to **leave each project on its own machine and pick up the work wherever we are**. We can ask Claude Code to run tests on a server, check the output and respond to approval requests on our phones, then return to the same session at our desks.

The official Codex app, T3 Code, Orca, and Paseo all inspired us. We built QingCode to manage Codex, Claude Code, and pi across machines over SSH in one place, with the option to host our own remote access service.

### Three chat modes for Claude

Claude uses SDK chat by default. You can switch to terminal chat, which adapts the CLI's terminal user interface (TUI), or use the plain terminal. Choose a mode for each host in **Settings → Agent → Claude conversation mode**. Your phone follows the desktop setting.

| Mode | What you get |
|---|---|
| **SDK** (default) | Structured chat through the official Agent SDK, with side chats and approval cards. It works like a Codex chat |
| **Terminal chat** | A chat view for the official CLI's terminal interface. Chat, terminal, and split views share one session, and you can switch between them at any time |
| **Terminal** | The official CLI in its original interface |

Switching modes doesn't interrupt terminals that are already open. All three modes run the Claude Code that you installed and signed in to on the target machine. You make the approval decisions, and QingCode never reads or stores your login credentials.

**Usage limits**: in [our test](./docs/claude-usage.md), the SDK's default label used up the five-hour subscription allowance about twice as fast as the official CLI. QingCode identifies its SDK requests by its own name, `qingcode`, and usage then roughly matched the CLI. Anthropic hasn't published how this is metered, so results may change.

## At a glance

- **Chat first**: Codex, Claude, and pi chats live in one workbench, with streaming replies, approvals, questions, plans, subagents, background tasks, steering, and queued messages.
- **Every machine works the same way**: local, SSH, and TLS direct targets all run the same server. Windows targets get the same features as Linux targets.
- **Chats survive disconnects**: a resident daemon on the target machine hosts chats and terminals. If you close the window or lose the network, the agent keeps running, and you reattach when you reconnect.
- **Continue on your phone**: the Android app reaches targets through a paired computer, either directly or through a [QingCode Hub](./apps/hub/README.md) you host yourself. You can follow progress, answer approvals, keep sending messages, and open terminals.
- **Use it in a browser**: open the mobile web app on an iPhone, or authorize another computer to use the desktop interface in its browser. See the [web version guide](./docs/web.en.md).
- **A practical dev loop**: file tree and editor, diffs, a Git panel, tabbed terminals, run configurations, and scheduled tasks all sit in one window.
- **Official programs only**: QingCode drives the official Claude, Codex, or pi program that you install and authenticate on the target machine before starting a chat. QingCode ships no model and proxies no requests. You handle approvals.

## Quick start

1. Download the build for your computer from the [release page](https://github.com/Fracizz/QingCode/releases). See [Get the app](#get-the-app) for the files.
2. Install and authenticate the official agent on the target machine. For Codex, run `codex login`. For Claude, run `/login` inside the official `claude` program. For pi, configure a provider in the official program.
3. Open QingCode. The desktop app starts the local service with its bundled Node.js, so you don't need to install Node.js separately. Add remote machines from the sidebar or **Settings → Connections**.
4. Click **Add project (+)** next to Workspaces in the sidebar and pick a host and project directory. Confirm whether to trust the project the first time you open it.
5. Press `Ctrl+N` for a new chat, choose the agent, model, and access mode in the composer, and send a message.
6. To continue on your phone, enable the gateway in **Settings → Mobile access** and scan the pairing code with the Android app. If the phone cannot reach the computer directly, see [Connect through a self-hosted Hub](./HELP.md#connect-through-a-self-hosted-hub).

Upgrading from the old QingCode? See [Migrating from the old version](#migrating-from-the-old-version).

## Screenshots

### Windows desktop

[![Claude running tests in a project on a remote server, with changed files and checks listed on the right](./docs/screenshots/windows-claude.png)](./docs/screenshots/windows-claude.png)

[![A Codex chat with screenshots attached to the messages](./docs/screenshots/windows-codex.png)](./docs/screenshots/windows-codex.png)

### Mobile

[![Four mobile screens: Connections, Sessions, Projects and Usage](./docs/screenshots/mobile-overview.png)](./docs/screenshots/mobile-overview.png)

All screenshots show demo data in the development preview.

## Features

| Feature | Details |
|---|---|
| Multi-agent chats | Create, resume, page through history, rename, archive, fork, and edit and resend. Set a default agent for new chats per target |
| Claude chat modes | SDK chat by default, with terminal chat or the plain terminal available per host. Terminal chat offers chat, terminal, and split views, in sync on desktop and mobile |
| Sending while running | Messages sent during a run are queued by default. You can also steer the current turn or interrupt and send. Queued messages can be edited, dragged to reorder, and survive restarts |
| Approvals and access | Three levels: Ask for approval, Approve for me, and Full access. Agent questions and MCP requests appear as cards for you to handle |
| Models and usage | Model and reasoning effort options follow the agent and target. Shows context usage, account quota, and a tool-call summary, with manual compaction |
| Remote targets | SSH supports passwords, key files, and ssh-agent. The first connection confirms the host fingerprint, then the remote server is deployed and started automatically. TLS direct connections pin the certificate fingerprint and authorize each client separately |
| Projects | Group repositories under one parent folder, give a project additional folders on the same host, and import local projects from Codex and Cursor |
| Files and Git | File tree with Git status, file name and content search, CodeMirror editing, conflict merging, diff views, plus staging, commits, branches, and remote operations |
| Terminal | Tabbed terminals hosted by the daemon, with output search and reattach after disconnects. Selected output can go into the chat draft. Windows targets can use the system ConPTY |
| Run configurations | Compatible with `.qingcode/run.json`. Start or stop a group of services in one click |
| Scheduled tasks | Per-project daily, weekday, or weekly prompts for Codex, Claude, and pi, executed on the target machine. Also supports quota warm-up for Codex and Claude, and using Codex reset credits before they expire |
| Mobile | QR pairing with multiple saved computers, over a direct connection or a self-hosted Hub. The phone supports chat, read-only browsing and downloading of project files, terminals, theme, and font size |
| Web version | Served by the desktop app, with no client to install. The mobile web app suits iPhones and other phones. The full workbench brings the desktop interface to a computer's browser over HTTPS, with per-device authorization. See the [web version guide](./docs/web.en.md) |
| Interface | Dark, Gray, and Light themes, Chinese and English UI, a command palette, and settings import and export |

See the [Agent capability matrix](docs/agent-capabilities.md) for per-agent coverage and [Desktop vs. mobile](docs/client-capabilities.md) for platform differences. Both documents are in Chinese.

## Get the app

Choose an Electron release on [GitHub Releases](https://github.com/Fracizz/QingCode/releases) and download the package for your platform.

| Platform | File |
|---|---|
| Windows x64 | `*-x64.exe` (installer) |
| Android 8.0+ | `*-android.apk`, which works with a running desktop app |
| Linux x64 | `*-linux-x64.tar.gz`, extract and run `qingcode` |
| macOS Apple Silicon | `*-macos-arm64.dmg` |
| macOS Intel | `*-macos-x64.dmg` |
| QingCode Hub server (optional) | `*-hub-linux-x64.tar.gz` or `*-hub-linux-arm64.tar.gz`. See the [Hub deployment guide](./apps/hub/README.md) (Chinese) |
| Checksums | `SHA256SUMS-<version>.txt` |

- Betas are published as prereleases. [In-app updates](#in-app-updates) are available on Windows and Android. Download updates for Linux and macOS from the release page.
- The APK is also available from the [Gitee mirror](https://gitee.com/FrancizTest_admin/qing-code/releases). The Windows installer there is split into parts for in-app updates, so download the full installer from GitHub.
- The Android app is not listed in app stores. Updates install over the existing app with the same release signature.
- On Ubuntu systems that restrict unprivileged user namespaces, configure an AppArmor profile for the `qingcode` executable. See the [Ubuntu release notes](https://github.com/ubuntu/ubuntu-release-notes/blob/main/docs/24.04/index.md#unprivileged-user-namespace-restrictions).
- The macOS packages are ad-hoc signed. Gatekeeper may block the first launch.

### In-app updates

Windows and Android enable startup and periodic checks by default. In **Settings → Software update**, you can turn off either check and choose a daily (default), three-day, or weekly interval. Combined, automatic checks run at most once every 24 hours. Manual checks remain available in **About** on Windows and **About & updates** on Android. Stable builds receive stable updates. Beta builds can receive newer beta or stable releases.

When a version is available from both GitHub and Gitee, you can choose the source and switch it during the download. After the download is verified, select **Install and restart** on Windows or confirm installation in the Android system prompt.

## Requirements

- Desktop: Windows x64, Linux x64, or macOS on Apple Silicon or Intel.
- Targets: the local machine, or a Linux or Windows host reachable over SSH. The local machine uses the runtime bundled with the desktop app. On SSH hosts, QingCode prefers an existing Node.js 18 or later and can push a compatible runtime bundled with the installer without internet access. If neither is available, the connection screen shows the install command for the remote host.
- Agents: install the official `codex`, `claude`, or `pi` program on the target machine. Sign in or configure a provider in the official program.
- Mobile: Android 8.0 or later, with network access to the running computer over LAN, Tailscale, port forwarding, or a self-hosted QingCode Hub. Hub access is still being validated.

On desktop, click the question mark at the bottom of the left sidebar to open the [online user guide](./HELP.md), [report a bug](https://github.com/Fracizz/QingCode/issues/new), or [visit the GitHub repository](https://github.com/Fracizz/QingCode) in your default browser.

## Migrating from the old version

The old QingCode was built with Tauri and Rust around a multi-project terminal workbench. It is archived on the [`archive/rust-tauri`](https://github.com/Fracizz/QingCode/tree/archive/rust-tauri) branch. Its last stable release is v0.1.23 and it receives no further updates. QingCode is a chat-first reimplementation that keeps SSH remotes, terminals, run configurations, and mobile access in the new architecture.

- Windows: when the installer finds the old version, it installs over it and keeps the old data. On launch, QingCode detects old connections and projects and offers to import them at the bottom of the sidebar. The prompt goes away once you import or dismiss it.
- Android: the package name stays `com.qingcode.companion`, so the APK installs over the old app.

## Compliance

QingCode is a front end for official agents that you install and authenticate on the target machine before starting a chat. It does not read or store agent credentials, impersonate official clients, call private APIs, or make approval decisions for you. Logs never contain tokens, passwords, or private keys. See the [Agent adapter rules](docs/agent-adapters.md) (Chinese) for the full terms.

## Tech stack

Electron · React 19 · TypeScript · Vite · Tailwind CSS · Zustand · CodeMirror 6 · xterm.js · ssh2. The target server uses only Node built-in modules. The Android app is a native Java shell around a WebView. QingCode Hub is written in Go using only the standard library.

## Acknowledgments

Thank you to the maintainers and contributors who share their work as open source and provide public interfaces. Their designs, tools, and interfaces help make QingCode possible.

- QingCode's features and interactions draw inspiration from [Orca](https://github.com/stablyai/orca) and [Paseo](https://github.com/getpaseo/paseo).
- The desktop and mobile interfaces share the same design principles. The mobile interface also draws on Android's [Material Design 3 guidelines](https://developer.android.com/design/ui/mobile/guides/components/material-overview).
- The usage history view can read daily reports generated on the target machine by [ccusage](https://github.com/ccusage/ccusage).
- During development, we use [magpie](https://github.com/yetone/magpie) to connect Codex, Claude, and pi to the same test model and verify chat features across all three agents.
- QingCode connects to pi, an open-source coding agent, through its official RPC mode. [pi source](https://github.com/earendil-works/pi) · [RPC documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- Thanks to Anthropic for the public Agent SDK and CLI interfaces that QingCode uses to integrate Claude Code. [Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) · [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)
- Thanks to OpenAI for open-sourcing the Codex CLI and publishing the App Server protocol that QingCode uses to connect to Codex chats. [Codex CLI source](https://github.com/openai/codex) · [App Server documentation](https://learn.chatgpt.com/docs/app-server)

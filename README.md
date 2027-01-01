<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./branding/icon-dark-512.png" />
    <img src="./branding/icon-512.png" alt="QingCode" width="96" height="96" />
  </picture>
</p>

<h1 align="center">QingCode</h1>

<p align="center"><b>Run Codex, Claude Code, and pi on any of your machines. Pick up the same chat on your phone.</b></p>

<p align="center">
  <a href="#download-sources"><strong>Download</strong></a> ·
  <a href="https://qingcode.pages.dev/">Website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="./HELP.md">User guide</a> ·
  <a href="https://github.com/Fracizz/QingCode/issues">Issues</a>
</p>

<p align="center">
  <a href="https://github.com/Fracizz/QingCode/stargazers"><img src="https://img.shields.io/github/stars/Fracizz/QingCode?style=flat&label=stars&labelColor=333333&color=4ECDB5" alt="GitHub stars" /></a>
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/v/release/Fracizz/QingCode?include_prereleases&sort=date&label=release&labelColor=333333&color=4ECDB5" alt="latest release" /></a>
  <a href="https://github.com/Fracizz/QingCode/releases"><img src="https://img.shields.io/github/downloads/Fracizz/QingCode/total?label=downloads&labelColor=333333&color=4ECDB5" alt="total downloads" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-333333?labelColor=333333&color=4ECDB5" alt="platforms" />
</p>

<p align="center">
  <b>English</b> · <a href="./README.zh-CN.md">简体中文</a>
</p>

QingCode brings local and remote projects into one window. Your code and agents stay on the machine where you started, and you can continue the same chat on your phone.

**Track down duplicate orders at your desk.** On a slow connection, double-clicking “Place order” creates two orders. Ask Claude Code to reproduce it on `dev-linux`, expand the failed test in the chat, and review the fix in the diff on the right.

<p align="center">
  <a href="./docs/screenshots/windows-claude.png"><img src="./docs/screenshots/windows-claude.png" width="100%" alt="Claude Code chat with a failed test, turn times, and tok/s alongside the checkout diff" /></a>
  <br /><sub>Each turn shows elapsed time and output speed in tok/s. View in 4K · <a href="./docs/screenshots/windows-claude.png">Claude Code in light mode</a> · <a href="./docs/screenshots/windows-codex.png">Codex in dark mode</a></sub>
</p>

**Switch machines from the top of your phone screen.** [Connect your computers and servers to one Hub account](./HELP.md#reach-every-device-with-one-account). Open **My devices** on Android to see which machines are online. Tap `dev-linux` to find the “Duplicate orders” chat, then tap `Win-PC` at the top to browse projects on that computer.

<p align="center">
  <a href="./docs/screenshots/hub-devices.png"><img src="./docs/screenshots/hub-devices.png" width="32%" alt="My devices showing online status and direct or Hub routes for five machines" /></a>
  <a href="./docs/screenshots/hub-sessions.png"><img src="./docs/screenshots/hub-sessions.png" width="32%" alt="The top device bar shows dev-linux connected via Hub above the shop-web chats" /></a>
  <a href="./docs/screenshots/hub-projects.png"><img src="./docs/screenshots/hub-projects.png" width="32%" alt="Win-PC selected in the top device bar with six projects on that machine" /></a>
  <br /><sub>Select a phone screenshot to see the full 2512 × 5520 image. Device names, projects, chats, and speed readings are sample data.</sub>
</p>

## Why QingCode

- **Every machine in one window.** Work on your own computer, over SSH, or over a direct TLS connection. QingCode sets up the remote side for you, and Windows hosts get the same features as Linux hosts.
- **Agents keep running without you.** Chats and terminals live on the target machine. Close the window or lose the network, then reconnect to the same chat.
- **Your phone picks up where you left off.** Follow progress, answer approvals, send messages, and open terminals from the Android app or a mobile browser.
- **Your own agents and accounts.** QingCode runs the official programs you installed and signed in to. It ships no model, proxies no model requests, and never reads or stores your agent credentials.
- **Remote access you can host.** Connect your phone directly, or through a [QingCode Hub](./apps/hub/README.md) on your own server.
- **The rest of the dev loop.** Files, diffs, Git, terminals, a browser preview, run configurations, and scheduled tasks sit next to the chat.

## Quick start

### 1. Download the desktop app

Use a [trusted mirror for your region](#download-sources) when it carries the latest stable installer for your platform.

| Platform | File |
|---|---|
| Windows x64 | `*-x64.exe` |
| macOS, Apple silicon | `*-macos-arm64.dmg` |
| macOS, Intel | `*-macos-x64.dmg` |
| Linux x64 | `*-linux-x64.tar.gz`, then extract and run `qingcode` |
| Android 8.0+ | `*-android.apk`, connects to a paired computer or an online device in your account |

Choose the standard downloads above for most setups. If your computer is offline and your Windows x64 or Linux x64 (glibc) SSH host lacks Node.js, choose a file with `-offline` in its name from a stable release. Both editions work without installing Node.js on your computer. See [Install notes](#install-notes) for Gatekeeper, Ubuntu, and checksums.

### 2. Sign in to an agent

Install at least one agent on the machine where your project lives, and sign in with its own program. For npm installs, prefer a trusted registry that serves that machine's network. In **Settings → Agents → Agent install source**, select **npm mirror** if npmmirror suits the target. New QingCode configurations start with the public npm registry, and the confirmation dialog shows the registry in use.

QingCode chats through the Codex CLI. If you only have the Codex desktop app, you usually need to install the CLI separately. The two can coexist. Install it from **Settings → Agents**. On Windows without npm, you can use the official OpenAI script there instead.

| Agent | Sign in |
|---|---|
| [Codex](https://github.com/openai/codex) | Run `codex login` |
| [Claude Code](https://code.claude.com/docs/en/overview) | Run `claude`, then enter `/login` |
| [pi](https://github.com/earendil-works/pi) | Configure a provider in pi |

### 3. Start a chat

1. Click **+** next to **Workspace** in the sidebar, then pick a host and a project folder. Add remote machines in **Settings → Connections**.
2. Press `Ctrl+N`, choose the agent, model, and access mode, and send a message.

### 4. Connect your phone (optional)

Sign in to Hub under **Settings → Mobile access → My devices**, choose **Add phone**, and scan the code on Android. You can also enable the gateway for direct pairing with a single computer. On an iPhone, use the [mobile web app](./docs/web.en.md). If the phone can't reach your computer directly, [connect through a self-hosted Hub](./HELP.md#connect-through-a-self-hosted-hub). Hub access over the public internet is still being validated.

## Features

| Area | What you can do |
|---|---|
| **Chats** | Resume, search, rename, archive, and fork chats, or edit and resend a message. See plans, subagents, and background tasks as they run |
| **Sending while running** | Queue messages, steer the current turn, or interrupt and send. Queued messages can be edited and reordered, and they survive restarts |
| **Approvals** | Choose Ask for approval, Approve for me, or Full access. Agent questions and MCP requests appear as cards |
| **Models and usage** | Switch model and reasoning effort. See context use and account quota, and compact a chat when it gets long |
| **Remote hosts** | Use a password, key file, or ssh-agent. QingCode confirms the host fingerprint, then deploys and starts its server |
| **Files and Git** | Browse, search, and edit files. Review diffs, comment on changed lines, resolve conflicts, commit, switch branches, and work in separate worktrees |
| **Terminal** | Open tabbed terminals that survive disconnects, search their output, and send a selection to the chat |
| **Browser preview** | Open a dev server, including one on an SSH host, then mark up page elements and send the notes to the agent |
| **Run configurations** | Start or stop a group of services in one click with `.qingcode/run.json` |
| **Scheduled tasks** | Run prompts daily, on weekdays, or weekly on the target machine |
| **Web version** | Use the mobile web app on a phone, or the full desktop interface in another computer's browser. See the [web version guide](./docs/web.en.md) |
| **Interface** | Dark, Gray, and Light themes, English and Chinese, and a command palette |

Support varies by agent and by device. The [agent capability matrix](./docs/agent-capabilities.md) and [desktop and mobile comparison](./docs/client-capabilities.md) have the details, both in Chinese.

### Three ways to use Claude

Choose a mode for each host in **Settings → Agent → Claude conversation mode**. Your phone follows the same setting.

| Mode | What you get |
|---|---|
| **SDK** (default) | Structured chat through the official Agent SDK, with side chats and approval cards |
| **Terminal chat** | A chat view of the official CLI. Switch between chat, terminal, and split views of the same session |
| **Terminal** | The official CLI in its original interface |

All three modes can use the skills in your project or user `.agents/skills` folder, called as `/agents:skill-name`. Codex and pi share the same copy. This requires Claude Code 2.1.356 or later.

## How it works

```mermaid
flowchart LR
  phone["Android app"] -->|"same account, directly or via Hub"| remote["Linux or Windows host"]
  phone -->|"paired"| desktop["QingCode desktop app"]
  web["Mobile browser"] --> desktop
  desktop --> local["This computer"]
  desktop -->|"SSH or TLS"| remote
  local --> a1["Codex · Claude Code · pi"]
  remote --> a2["Codex · Claude Code · pi"]
```

Each target machine runs the same small QingCode server, which starts the official agents and keeps chats and terminals alive. Android can reach an online device in your account even when the computer that created the account is off. If you connect through a paired desktop app, keep that computer and QingCode running.

You decide on approvals, either one by one or through the access mode you choose. QingCode uses only public interfaces, and its logs never contain tokens, passwords, or private keys. The [agent adapter rules](./docs/agent-adapters.md) (Chinese) set out the full terms.

## Download sources

Prefer a trusted release mirror on your local network or in your region. Choose the same release tag, platform, and edition. Verify the downloaded installer against `SHA256SUMS-<version>.txt` from the official release. If a mirror is unavailable, is behind, or lacks the file, use [GitHub Releases](https://github.com/Fracizz/QingCode/releases/latest). Builds configured with a Gitee mirror can offer Windows standard installers and Android APKs there. The official release page also carries macOS, Linux, offline, and Hub packages.

## Install notes

- **macOS:** The packages are ad-hoc signed, so Gatekeeper may block the first launch.
- **Ubuntu:** If your system restricts unprivileged user namespaces, add an AppArmor profile for the `qingcode` executable. See the [Ubuntu release notes](https://github.com/ubuntu/ubuntu-release-notes/blob/main/docs/24.04/index.md#unprivileged-user-namespace-restrictions).
- **SSH hosts:** QingCode uses an existing Node.js 18 or later when available. Otherwise, the desktop app automatically sets up a private runtime in `~/.qingcode-next/runtimes/` on the host. It leaves your system Node, PATH, and shell configuration alone. Terminals, projects, and agents use your own development environment. The standard edition downloads the runtime on demand from the GitHub archive, falls back to nodejs.org if needed, and caches the verified file on your computer. The offline edition bundles the Windows x64 and Linux x64 (glibc) runtimes and handles other hosts the same way as the standard edition. Both editions reuse the same cache on the host. The host needs no internet access. For offline setup, put the exact official archive named in the connection message in `node-runtime/` under the desktop app’s data directory.
- **Remote Server updates.** Builds with a release key check GitHub for stable Server updates when TLS access or an account node is enabled. A newer desktop app can also relay signed updates over TLS or Hub if the host cannot reach GitHub. The Server waits until idle and attempts to restore the previous version if startup fails. Older hosts need one local or SSH deployment of a build with the release key.
- **Hub server:** Download `*-hub-linux-x64.tar.gz` or `*-hub-linux-arm64.tar.gz` and follow the [Hub deployment guide](./apps/hub/README.md) (Chinese).
- **Checksums:** Each release includes `SHA256SUMS-<version>.txt`.

<details>
<summary><b>Updates</b></summary>

<br />

Windows and Android check for updates at startup and every 6 hours by default. If an automatic check fails, QingCode retries once after 15 minutes. Settings show the last check, its result and the next scheduled check. You can turn off either check or change the interval under **Software update** in settings. When the update dialog offers a mirror that serves your network, select it before starting the download. You can switch sources during the download. Updates install only after you confirm.

Stable builds receive stable updates. Beta builds can receive newer beta or stable releases. Windows updates keep your current edition. The offline edition receives only stable in-app updates from GitHub. On macOS and Linux, follow the [download source guide](#download-sources) to install a newer version.

</details>

<details>
<summary><b>Upgrading from the old QingCode (v0.1.x)</b></summary>

<br />

The old QingCode was a terminal workbench built with Tauri and Rust. Its last stable release is v0.1.23. Use the [`archive/rust-tauri`](https://github.com/Fracizz/QingCode/tree/archive/rust-tauri) branch as a read-only reference when looking up that implementation.

- **Windows:** The installer replaces the old version and keeps its data. On launch, QingCode offers to import your old connections and projects.
- **Android:** The APK installs over the old app.

</details>

## Documentation

- [User guide](./HELP.md), including [keyboard shortcuts](./HELP.md#keyboard-shortcuts) and [FAQ](./HELP.md#faq)
- [Web version](./docs/web.en.md)
- In Chinese: [Hub deployment](./apps/hub/README.md), [agent capabilities](./docs/agent-capabilities.md), [desktop and mobile comparison](./docs/client-capabilities.md), and [roadmap](./docs/roadmap.md)

Found a bug or have an idea? [Open an issue](https://github.com/Fracizz/QingCode/issues/new).

## Build from source

You need Node.js 22.12 or later and pnpm 11.

For dependency downloads, use your network's trusted npm mirror when available. Set `pnpm_config_registry` to its URL in the build shell before running `pnpm install`. For the separate Electron binary download, set `ELECTRON_MIRROR` to a mirror URL that serves the requested Electron release. With those variables unset, the commands use the configured pnpm registry and Electron's official download source.

```bash
git clone https://github.com/Fracizz/QingCode.git
cd QingCode
pnpm install
pnpm --filter @qn/desktop exec install-electron   # download the Electron binary
pnpm dev      # build the server and start the desktop app
pnpm check    # type checks and tests
```

See the [development workflow](./docs/development.md) for local Git and Agent checks, generated files and platform acceptance.

| Path | Contents |
|---|---|
| `apps/desktop` | Electron desktop app (React, TypeScript) |
| `apps/mobile` | Mobile web app and the Android shell |
| `apps/hub` | Self-hosted Hub, written in Go |
| [`apps/website`](./apps/website/) | QingCode website (static HTML, CSS, and JavaScript) |
| `packages/server` | Server that runs on each target machine |
| `packages/codex-client` | Chat logic shared by desktop and mobile |
| `packages/protocol` | Message types between the app and the server |

## Acknowledgments

- [Orca](https://github.com/stablyai/orca), [Paseo](https://github.com/getpaseo/paseo), [T3 Code](https://github.com/pingdotgg/t3code), and the official Codex app inspired QingCode's features and interactions.
- QingCode connects to agents through the [Codex App Server](https://learn.chatgpt.com/docs/app-server), the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) and [Claude Code CLI](https://code.claude.com/docs/en/cli-reference), and [pi's RPC mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md).
- Usage history can read reports from [ccusage](https://github.com/ccusage/ccusage).
- The mobile interface draws on Android's [Material Design 3 guidelines](https://developer.android.com/design/ui/mobile/guides/components/material-overview).

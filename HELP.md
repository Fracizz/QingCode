# QingCode User Guide

> For QingCode users. Covers targets, projects, conversations, files, Git, terminals, run configurations, scheduled tasks, and the mobile app. Per-agent coverage follows the [Agent capability matrix](docs/agent-capabilities.md), and platform differences are listed in [Desktop vs. mobile](docs/client-capabilities.md). Both documents are in Chinese.
>
> **English** · [简体中文](./帮助文档.md)

On desktop, click the question mark at the bottom of the left sidebar and choose **Online user guide** to read this guide in your default browser. The menu also lets you [report a bug](https://github.com/Fracizz/QingCode/issues/new) or [visit the GitHub repository](https://github.com/Fracizz/QingCode).

## Contents

- [Quick start](#quick-start)
- [Targets](#targets)
- [Projects and trust](#projects-and-trust)
- [Conversations](#conversations)
- [Files and search](#files-and-search)
- [Git](#git)
- [Terminal](#terminal)
- [Run configurations](#run-configurations)
- [Scheduled tasks](#scheduled-tasks)
- [Mobile (Android)](#mobile-android)
- [Settings](#settings)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [FAQ](#faq)

---

## Quick start

The first time you open QingCode, follow the three on-screen steps: choose a folder, set up an AI assistant, and start chatting. To do it yourself instead:

1. Install and authenticate the official agent on the target machine. For Codex, run `codex login`. For Claude, run `/login` inside the official `claude` program. For pi, configure a provider in the official program.
2. Open QingCode. The local target is available by default. Add remote machines from the sidebar or from **Settings → Connections**.
3. Pick a target, click **Add project…**, and choose the project folder. Decide whether to trust the project when you first open it.
4. Press `Ctrl+N` for a new session, choose the agent, model, and access mode in the composer, and send a message.
5. To continue on your phone, enable the gateway in **Settings → Mobile access** and pair by scanning the QR code.

---

## Targets

A target is the machine that runs the agent. Local, SSH, and TLS direct targets all run the same server, so sessions, files, Git, and terminals behave the same on each.

### SSH targets

1. Click **Add remote connection** or **Add SSH connection**, then enter the host, port, and user name. Authenticate with a password, a private key file, or ssh-agent.
2. Use **Test connection** to check authentication, the host fingerprint, and the remote environment.
3. On the first connection, check the SHA-256 host fingerprint and confirm it. If the fingerprint of a saved host changes, a red warning appears and the connection is refused by default. Find out whether the server was really reinstalled or replaced first.
4. Once connected, the app deploys and starts the resident remote server automatically. You can choose to remember the password, which is stored encrypted with the system safeStorage.

The remote host needs Node 18 or later. If Node is missing and the installer bundles Node for that platform, the bundled Node is pushed and used. Otherwise you are asked to install it. Disconnecting SSH does not stop the remote daemon, so running sessions and terminals stay alive.

### TLS direct

Use **Add direct target** to connect straight to the remote server's TLS port, so day-to-day traffic does not go through SSH. The client pins the server certificate fingerprint, and each client is authorized separately and can be revoked. By default the server only accepts connections from loopback, private networks, and the Tailscale range.

### Managing connections

**Settings → Connections** lists saved local and remote targets, where you can edit or delete them and manage SSH host fingerprints.

### Status dots

The sidebar and the bottom status bar use dots to show the connection state of a target. Hover over a dot to see its label.

| Dot | Meaning |
| --- | --- |
| Hollow circle | Not connected |
| Blinking yellow | Connecting or deploying |
| Green | Ready |
| Red | Connection failed |
| Blue | The project has running sessions, including an agent working in a terminal |

The blue dot only appears while the target is ready. Where it shows depends on the sidebar layout:

- **Show by project**: the dot in the host tag on the project row turns blue, whether the project is expanded or collapsed.
- **Group by host**: a collapsed project shows a blue dot at the end of its row.
- **Phone**: a project with running sessions shows a blue dot.

---

## Projects and trust

- Each target can hold several project folders, and sessions are organized by project folder.
- Drag projects in the project settings to reorder them. Deleting a project removes its record and revokes its trust while keeping the files on disk. Hidden projects do not appear in the desktop sidebar or on the phone.
- Only trust projects whose source you know. Untrusted projects cannot start run configurations or save scheduled tasks, and the agent can only work in Ask for approval mode. You can grant trust later from the project menu. Adding a removed folder again requires a new trust decision.

---

## Conversations

### Managing sessions

- `Ctrl+N` creates a new session. The default agent for new sessions is set per target, for the local machine and each remote, in **Settings → Agent**. When none is set or the preferred agent is unavailable, an available agent is picked automatically.
- Sessions can be resumed from history, renamed, archived, and restored. **Bulk manage** in the project menu lets you archive several at once.
- The **⋯** menu in the conversation header copies the whole conversation as Markdown.
- Permanent deletion and file checkpoint rollback are desktop-only and depend on the agent.

### Sending messages

- Under **Settings → General → Send shortcut**, choose `Enter` to send with either `Shift+Enter` or `Ctrl+Enter` for a new line, or choose `Ctrl+Enter` to send and `Enter` for a new line. When `Ctrl+Enter` inserts a new line, use `Ctrl+Shift+Enter` to send in the alternate mode or save a queued edit.
- Hide models you don't need in the model picker. Hidden models disappear from the model lists on both desktop and phone.
- Type `@` to search for and reference project files. Images can be picked, pasted, or dropped in. Local non-image files are uploaded to the target before being referenced.
- Type `/` to open the slash menu, which lists conversation commands, the agent's native commands, and skills.
- Shortcut chips above the main composer insert frequently used text. Add and reorder them in **Settings → General**.
- Select text to quote it in your next message, optionally with a comment. Claude sessions suggest a next prompt that you can tap or fill in with `Tab`.

### Sending while running

While the agent is running, new messages are **queued** by default and sent after the current turn ends. You can also **steer** the current turn or **interrupt and send** right away. Queued messages can be edited and survive restarts. The stop button interrupts the current turn. After an interruption, send "continue" in the same session to resume.

### Approvals and access modes

| Mode | Behavior |
|---|---|
| Ask for approval | You decide each time a permission is needed |
| Approve for me | Routine agent requests are approved automatically |
| Full access | No approval requests at all. Use only in trusted projects |

Agent questions, MCP forms, and approval requests appear as cards in the message stream. pi has no approval mechanism of its own, and the interface says so.

### Forks and edit-and-resend

- Fork a whole session, or continue from a completed reply. Forks open in a side panel on desktop.
- Edit a sent message and resend it: Codex rolls back the original session, while Claude and pi fork a new session from the start of that turn and send there, keeping the original. Editing is unavailable while a turn is running.

### Plans, subagents, and background tasks

Agents that support them show plans, subagent records, and background tasks. Background tasks can be viewed and stopped individually.

### Usage and compaction

The composer area shows context usage, account quota, and a tool-call summary for the turn. Quota is read only through official interfaces. After 10 idle minutes it stops refreshing automatically, and you can refresh it by hand. Manual compaction asks for confirmation. It reduces context usage but does not restore quota you have already used.

---

## Files and search

- The file panel docks to the right of the conversation and can be collapsed. `Ctrl+Shift+E` toggles the explorer and `Ctrl+Shift+F` toggles search.
- `Ctrl+P` quickly opens a file by name.
- The CodeMirror editor saves with `Ctrl+S` and jumps to a line with `Ctrl+G`. Diff views and conflict merging are supported.
- From the file tree or the viewer, you can add a file path to the current chat draft.
- Search uses `rg` on the target machine. If it is missing, import and manage a managed copy offline in **Settings → Plugins**.

---

## Git

`Ctrl+Shift+G` opens source control, where you can view status, history, and diffs, and stage, commit, switch branches, pull, and push.

Push and pull only use credentials already on the target machine, such as ssh-agent or a credential helper. When credentials would have to be entered, the operation fails fast with a message instead of hanging on a password prompt.

---

## Terminal

- The conversation and file views share the **Terminal** button in the title bar. You can also toggle it with ``Ctrl+` `` or from the command palette.
- Click **+** or run **New terminal** to start a shell. Recent tabs, panel height, and the maximized state are remembered per project.
- Terminals are hosted by the target daemon. After closing the window or losing the network, reconnect to reattach to the same terminal.
- Output can be searched, and selected output can be added to the current chat draft.
- Linux targets use a Python PTY, falling back to `script` when needed. Windows targets can use the system ConPTY.

---

## Run configurations

`Ctrl+Shift+R` opens the run panel. Click **New run configuration** to add a group of tasks, then start or stop the whole group in one click. Configurations are saved in the project's `.qingcode/run.json` and are compatible with the classic QingCode. Run configurations are disabled for untrusted projects.

---

## Scheduled tasks

Open **Scheduled tasks** from the project toolbar or the command palette, or press `Ctrl+Shift+Y`.

- Schedules can be daily, weekdays, or weekly, and run in the time zone saved with the task. The form previews the next three trigger times.
- Only trusted projects can save, enable, or run tasks immediately. New tasks start paused, and you can tick Enable when saving.
- Each run creates its own session, and the 50 most recent runs are kept. When a run needs approval or has a question, open the session from the run record to handle it.
- Scheduling happens on the target machine. While enabled tasks exist, they keep running after the client disconnects. Every run uses your own agent quota.

See [Scheduled tasks](docs/scheduled-tasks.md) (Chinese) for the detailed rules.

---

## Mobile (Android)

Use direct access when the phone and computer share a Wi-Fi network or you have set up port forwarding. Otherwise use a Hub. Pair with one of the two. Their pairing info is not interchangeable: direct connection info can be reused, while Hub pairing info works once within five minutes.

### Connect through a self-hosted Hub

1. Follow the [Hub deployment guide](apps/hub/README.md) to set up a public server and issue a personal login code.
2. Paste the login code in **Settings → Mobile access → My devices** on your computer and continue. Direct access can stay off.
3. Select **Add phone**. Hub sharing turns on automatically and a pairing QR code appears. Scan or paste it on Android within five minutes. Generate a separate code for each device. A new code replaces the previous one. To manage registered computers on Android, tap **Manage Hub devices** on the connections page and sign in with your personal Hub login code. This is optional for chat. The desktop and Android apps can share a single IPv4 port, TCP 16003 by default.
4. For Safari, install the web certificate on the computer first. Expand **iPhone or browser** under **Add phone**, scan the web address QR code with the camera, then import the one-time pairing information on the page.

Keep QingCode running on the computer. Turning off Hub sharing disconnects the relay. To revoke a phone across all routes, open its **⋯** menu under **My devices** and select **Remove**.

### Reach every device with one account

With an account, your phones and computers connect straight to the device that holds the project. The computer that created the account can be off. Everything is in **Settings → Mobile access → My devices** on the computer.

1. Sign in to a Hub on your main computer. QingCode creates the account automatically and brings this computer online after system sign-in. If the Hub already has an account, this computer asks to join it. If some computers are offline and it can't tell, no account is created. Follow the prompt to join or create one yourself.
2. Add a server: connect to the SSH host in QingCode, then select **Add to account** under **Servers you can add**. With several hosts connected, select **Add all**. Hosts must be able to reach the Hub, and they start automatically on boot once added.
3. Add a phone: select **Add phone** and scan the code. It joins the account once paired. Android phones already paired with this computer also join automatically when they connect.
   If the computer isn't nearby to scan, open **Manage Hub devices** on the phone's connection page, sign in with the same login code, and approve the phone on a computer.
4. Add another computer: sign in to the Hub on the new computer with the same login code. Your existing computer shows a request. If the six-digit numbers match, select **Numbers match, join** on the new computer and **Numbers match, allow** on the existing one. The existing computer must have QingCode open and be signed in to the same Hub. Decline if the numbers differ or it isn't you.
   If you can't use the existing computer at that moment, select **Add computer** there first, copy the join link, and paste it in **My devices** on the new computer. It doesn't need to sign in to the Hub. The link is valid for 24 hours and works once.
5. On the phone's connections page, tap any project under **My devices** to open it. On the chats or projects page, tap a device name at the top to switch. To use terminals from the phone, allow them first on the computer under **My devices**.

The graph at the top of **My devices** shows which phones and computers are connected to each device, and whether they connect directly or through the Hub.

**Use your work computer's projects at home.**

1. On the work computer, select **Add computer**, copy the join link, and send it to yourself. Leave that computer on with QingCode open.
2. Install QingCode on the home computer, open **My devices**, and paste the link. The work computer's projects are listed with all of them selected. Select **Add all**, or clear the ones you don't need first. Your choices appear in the sidebar, with the same sessions and status you see at work and no SSH setup.
3. From then on, select a project name under the work computer to open it. To use a new folder, select **Add project** in its **⋯** menu. Once joined, the work computer only needs to be on and connected. The QingCode window can be closed.

It works the other way round too. For servers in the account, select **Open**.

**Each computer manages its own project list.**

- Removing or hiding a project at home only affects the list at home. The list, scheduled tasks, and files at work stay as they are. A project removed at work can still be used at home.
- To add one back, expand **Not added** below that device in **My devices** and select **Add**.
- If you chose **Add all** at first, projects added there later appear automatically, but ones you removed don't come back. If you chose only some, new projects wait under **Not added**. You can switch this in the device's **⋯** menu.
- Phones show the projects of the device they connect to. You can clear unused server projects under **Not added**, which also hides them on phones.
- Update both computers to a version that supports this. An older version still tries to remove projects from the other computer's list.

Agents still sign in separately on each device. All computers in the account are equal and can add, rename, and remove devices. A computer must be signed in to the Hub before you add phones or servers from it. Computers that joined with 0.0.13-beta.28 or earlier get these actions automatically once both sides are updated and open.

View the recovery code under **Account management** and save it offline. It recovers the account if every computer is broken or lost. If a computer is lost, removing it is not enough. Leave the account and create a new one. Removing a phone also unpairs it from the computers in the account. A phone that leaves the account is not added back automatically. Pair it again to rejoin. Phones and browsers marked **This computer only** are not in the account. Safari is not supported.

### Pair directly

1. On the computer, open **Settings → Mobile access → Direct access**, enable direct access, set a pairing password of 6–20 characters with no whitespace, and save.
2. Install QingCode on the phone (Android 8.0 or later), tap **Scan to connect**, and scan the pairing QR code on the computer. The phone pairs and connects automatically. If you scanned with the system camera, tap **Pair and save** to confirm. If you already have a connection, use **Scan QR code** under **Add connection**. You can also copy the connection info on the computer and choose **Paste from clipboard** on the phone.
3. On the first connection the phone checks the certificate fingerprint, so another device cannot pose as this computer.

The pairing info contains the password, so only send it to your own phone. The phone must be able to reach the computer over LAN or Tailscale, or through a forwarding address such as frp entered under **Public addresses**. The computer has to keep running for the phone to connect.

Regenerating the certificate unpairs every device, and saved phone connections must be imported again.

### What you can do

- Browse projects and sessions on the computer's connected targets, create sessions, send messages, handle approvals and questions, pick models, and view plans and usage.
- Browse, search, and download project files read-only.
- Use terminals: first turn on **Allow my paired phones to open terminals in projects** under **Mobile access → My devices** on the computer. Phone terminals are isolated per paired device.
- Save several computers and switch between them at any time. Adding targets and confirming SSH fingerprints must be done on the computer.
- In-app updates, plus Dark, Gray, and Light themes and following the Android dark mode.

---

## Settings

`Ctrl+,` opens settings, with a search box at the top.

| Section | Contents |
|---|---|
| General | Send shortcut, sending while running, default permissions, connect on startup, auto-archive inactive sessions, theme, interface language, font size, interface density, composer shortcut chips |
| Agent | Default agent for new sessions per target, enable or disable agents, detect versions, executable path (empty = auto-detect) |
| Plugins | Import and manage target-machine tools offline, such as `rg` |
| Connections | Saved local and remote targets |
| Mobile access | My devices: QingCode Hub, computers and servers in the account, phones, and phone terminal permission. Direct access: direct mobile access, mobile web, addresses, and certificate |
| About | Version and third-party notices |

The interface supports Simplified Chinese and English, follows the system language by default, and reloads after you switch.

---

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+N` | New session |
| `Ctrl+Shift+P` / `F1` | Command palette |
| `Ctrl+P` | Quick open file |
| `Ctrl+,` | Open settings |
| `Ctrl+B` | Toggle sidebar |
| `Ctrl+Shift+E` | Toggle explorer |
| `Ctrl+Shift+F` | Toggle search |
| `Ctrl+Shift+G` | Toggle source control |
| `Ctrl+Shift+R` | Toggle run panel |
| `Ctrl+Shift+Y` | Toggle scheduled tasks |
| ``Ctrl+` `` | Toggle terminal |
| `Ctrl+S` | Save file |
| `Ctrl+G` | Go to line |

---

## FAQ

### The agent is reported as not signed in or unavailable

On the machine that runs the agent, sign in with the official program, for example `codex login` or `/login` inside `claude`. Check the executable path in **Settings → Agent**. QingCode never installs or upgrades agents for you.

### SSH says the remote host needs Node 18 or later

Install Node 18 or later on the remote host. Prefer a trusted Node.js mirror on that host's network that carries the required version. If none is available, get the installer from Node.js. You can also use a QingCode installer that bundles Node for that platform. [Node.js downloads](https://nodejs.org/en/download)

### The SSH host fingerprint changed

A changed fingerprint can mean the server was reinstalled, or it can mean a man-in-the-middle attack. Ask the administrator first, and accept the new fingerprint only once you have confirmed the reason.

### Git push asks for authentication

QingCode does not handle Git credentials. Set up ssh-agent or a credential helper on the target so that `git push` in a terminal completes without prompts.

### Run configurations or Full access are unavailable

The project is not trusted yet. Trust it from the project menu and try again.

### The phone cannot connect to the computer

- Check that mobile access is enabled on the computer and that the app is running.
- Check that the phone can reach the computer's address and port. When using frp or port forwarding, enter the address the phone actually uses under **Public addresses**.
- After changing the port on the computer, edit the saved connection on the phone. After regenerating the certificate, import the connection info again.

### There is no terminal entry on the phone

Turn on **Allow my paired phones to open terminals in projects** under **Settings → Mobile access → My devices** on the computer.

const repo = 'https://github.com/Fracizz/QingCode'

export default {
  lang: 'en',
  ogLocale: 'en_US',
  path: '/',
  assets: '/assets/en',
  title: 'QingCode: your coding agents, at your desk and on your phone',
  description: 'Run Claude Code, Codex, and pi on your own computers and servers, then pick up the same chat on your phone.',
  skip: 'Skip to main content',
  nav: { label: 'Main', open: 'Open menu', close: 'Close menu', features: 'Features', start: 'Quick start', faq: 'FAQ', docs: 'Docs', releases: 'Releases', download: 'Download' },
  docsUrl: `${repo}/blob/master/HELP.md`,
  stars: 'QingCode on GitHub',
  sample: 'Screenshots and times use sample data. Select a screenshot to enlarge it.',
  hero: {
    title: 'Start at your desk. <br>Carry on from your phone.',
    text: 'Run Claude Code, Codex, and pi on your own computers and servers. Each chat lives on the machine that runs it, so your phone opens the same one.',
    download: 'Download QingCode',
    downloadFor: 'Download for {name}',
    source: 'View source on GitHub',
    latest: 'Latest release',
    platforms: 'Windows, macOS, Linux, and Android',
    desktopAlt: 'Claude Code reproduces a duplicate order on dev-linux, with the failed test in the chat and the fix in the diff on the right',
    phoneAlt: 'The same Duplicate orders chat listed on a phone, with dev-linux selected at the top',
  },
  agents: {
    title: 'Your agents, your accounts',
    text: 'QingCode runs the official programs you already installed and signed in to. It ships no model, proxies no model requests, and never reads or stores your agent credentials.',
    list: [
      ['claude', 'Claude Code', 'https://code.claude.com/docs/en/overview', 'Run <code>claude</code>, then <code>/login</code>'],
      ['codex', 'Codex', 'https://github.com/openai/codex', 'Run <code>codex login</code>'],
      ['pi', 'pi', 'https://github.com/earendil-works/pi', 'Configure a provider in pi'],
    ],
  },
  relay: {
    title: 'Close the window. <br>The agent keeps going.',
    text: 'Chats and terminals run on the target machine. Shut your laptop or lose the network, then reconnect to the same chat from any of your devices.',
    chart: 'Timeline of one chat: the desktop disconnects at 18:05, dev-linux keeps running throughout, and the phone connects at 18:20',
    lanes: ['Desktop', 'dev-linux', 'Phone'],
    connected: 'Connected',
    working: 'Claude Code working',
    waiting: 'Needs you',
    done: 'Chat kept',
    steps: [
      ['18:02', 'Ask at your desk', 'Send “Fix the duplicate orders” to Claude Code on your Linux server.'],
      ['18:05', 'Head out', 'Close QingCode. The agent keeps reading, editing, and running tests.'],
      ['18:20', 'Approve on your phone', 'The agent asks before it runs a command. Answer from the approval card.'],
      ['18:26', 'Review the result', 'Read the reply on your phone, or check the full diff when you’re back.'],
    ],
  },
  phone: {
    title: 'Every machine, one tap apart',
    text: 'Add your computers and servers to one account. On Android, pick a machine at the top of the screen to see its chats and projects.',
    link: 'Compare desktop and mobile features',
    linkNote: 'In Chinese',
    reel: 'Phone screenshots',
    shots: [
      ['hub-devices', 'See what’s online', 'My devices on a phone, showing which of five machines are online and how each one is connected'],
      ['hub-sessions', 'Open a chat on dev-linux', 'Chats on dev-linux grouped by project on a phone'],
      ['hub-projects', 'Switch to Win-PC', 'Win-PC selected at the top of the phone screen, with its six projects below'],
    ],
  },
  features: {
    title: 'The rest of the job sits next to the chat',
    alt: 'Codex adds a debounce to product search in the dark theme, with the diff on the right',
    list: [
      ['diff', 'Files and diffs', 'Browse, search, and edit files. Comment on a changed line and send it back to the agent.'],
      ['branch', 'Git', 'Commit, switch branches, resolve conflicts, and give a task its own worktree.'],
      ['terminal', 'Terminals', 'Open tabbed terminals that survive disconnects. Send selected output to the chat.'],
      ['globe', 'Browser preview', 'Open a dev server, even one on an SSH host. Mark up the page and send your notes.'],
      ['play', 'Run configurations', 'Start or stop a group of services in one click with <code>.qingcode/run.json</code>.'],
      ['clock', 'Scheduled tasks', 'Run a prompt daily, on weekdays, or weekly on the machine you choose.'],
      ['queue', 'Message queue', 'Line up messages while the agent works, steer the current turn, or interrupt it.'],
      ['shield', 'Approvals', 'Decide each request yourself, or set an access mode for the chat.'],
    ],
  },
  hub: {
    title: 'Connect the way your network allows',
    text: 'QingCode sets up the remote side for you. Windows hosts get the same features as Linux hosts.',
    routes: [
      ['SSH', 'Sign in with a password, key file, or ssh-agent. QingCode checks the host fingerprint, then deploys its server.'],
      ['TLS', 'Connect the desktop app straight to a machine, without going through SSH.'],
      ['Pairing', 'Scan a code to connect your phone to one computer.'],
      ['Hub', `Reach all your machines through a <a href="${repo}/blob/master/apps/hub/README.md">relay you host yourself</a>. Access over the public internet is still being validated.`],
    ],
    promptTitle: 'No public IP? Let an AI assistant set up the Hub',
    promptText: 'With an always-on Linux machine, you can connect an Android phone through Cloudflare’s free plan. Give this prompt to an assistant that can use Chrome on your computer and reach that machine.',
    promptLabel: 'Cloudflare setup prompt',
    copy: 'Copy prompt',
    copied: 'Copied',
    copyFailed: 'Selected. Copy it manually',
    prompt: `Use the Chrome browser on this computer, already signed in to Cloudflare,
to help me set up free remote access for QingCode Hub so that my Android
phone can reach my computers from outside my network.

Project repository: https://github.com/Fracizz/QingCode
Read the Hub deployment guide first: https://github.com/Fracizz/QingCode/blob/master/apps/hub/README.md
Prefer a trusted regional mirror for packages, and verify them against the checksums in the official release. If the mirror lacks a package, use https://github.com/Fracizz/QingCode/releases/latest
Cloudflare private network routing guide: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/private-net/cloudflared/connect-cidr/

1. Check my always-on Linux host and reuse an existing Hub. If there is none,
   pick the matching Hub package from the sources above and deploy it on a
   fixed private IPv4 address and TCP port 16003.
2. Open dash.cloudflare.com in Chrome and use the Zero Trust free plan.
   Run cloudflared on the Hub host and add a /32 private network route for
   the Hub's private IP.
3. Allow my email address to enroll devices, set the phone's profile to
   Traffic and DNS mode, and add the same /32 address to the Include list
   in Split Tunnels.
4. Check that the Hub and the tunnel are online. Tell me the team name and
   give me a command that creates a regular user's sign-in code in a private
   terminal. Then guide me through signing in with Cloudflare One Agent,
   pairing by QR code in QingCode, and testing with Wi-Fi turned off.

If you can't tell which host or Cloudflare account to use, ask me first.
Don't enable paid services, open public ports, or overwrite existing settings.
Don't print passwords, tokens, or sign-in codes in the conversation.`,
  },
  start: {
    title: 'Quick start',
    steps: [
      ['Install the desktop app', '<a href="#download">Download QingCode</a> for Windows, macOS, or Linux. You don’t need Node.js on your computer.'],
      ['Sign in to an agent', 'On the machine that holds your project, install Claude Code, Codex, or pi and <a href="#agents">sign in with its own program</a>.'],
      ['Open a project', 'Select <b>+</b> next to <b>Workspace</b>, then pick a host and a folder. Add remote machines in <b>Settings → Connections</b>.'],
      ['Send your first message', 'Press <kbd>Ctrl</kbd> <kbd>N</kbd>, choose the agent, model, and access mode, and tell it what you need.'],
    ],
  },
  faq: {
    title: 'Questions',
    list: [
      ['Where do my code and credentials go?', 'Your code stays on the machine that holds the project. The agent runs there and talks to its own provider, so QingCode never sits between you and the model. Its logs never contain tokens, passwords, or private keys.'],
      ['Does my computer have to stay on?', 'Only if your phone connects through it. When a server is online in your Hub account, Android reaches it directly, even with your computer off. If you paired with a desktop app, keep that computer and QingCode running.'],
      ['Can I use an iPhone?', `Yes, through the <a href="${repo}/blob/master/docs/web.en.md">mobile web app</a>. The installable app is Android only.`],
      ['What does a remote host need?', 'An SSH account and the agent you want to use. QingCode uses Node.js 18 or later if the host has it. Otherwise it puts a private runtime in <code>~/.qingcode-next/runtimes/</code> and leaves your system Node, PATH, and shell configuration alone.'],
      ['Do all agents support the same features?', `Not quite. The <a href="${repo}/blob/master/docs/agent-capabilities.md">capability matrix</a> (in Chinese) lists what works with each one.`],
      ['Why does macOS block the first launch?', 'The macOS packages are ad-hoc signed, so Gatekeeper may stop them the first time. You can verify your download against the checksum file in the release.'],
      ['I still use QingCode v0.1. Can I upgrade?', 'Yes. The Windows installer replaces the old version, keeps its data, and offers to import your connections and projects. On Android, install the new APK over the old app.'],
    ],
    more: 'Read the full user guide',
  },
  download: {
    title: 'Download QingCode',
    text: 'Install the desktop app first, then add your phone.',
    notes: 'Release notes',
    apple: 'Apple silicon',
    help: `If your computer is offline and the SSH host has no Node.js, get a package with <code>-offline</code> in its name from <a href="${repo}/releases/latest">GitHub Releases</a>. You can also use a <a href="${repo}/blob/master/README.md#download-sources">trusted regional mirror</a>. Each release includes a checksum file.`,
  },
  footer: { issues: 'Report an issue', web: 'Web version', webUrl: `${repo}/blob/master/docs/web.en.md` },
  dialog: { label: 'Enlarged screenshot', original: 'Open original', close: 'Close' },
  other: { path: '/zh/', lang: 'zh-CN', name: '中文', label: '切换到中文' },
}

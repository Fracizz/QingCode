# T80 Keep unsent desktop drafts across restarts

Status: implemented, pending acceptance in the installed app on Windows.

Unsent text in the desktop main chat lived only in memory, so quitting, updating or a renderer crash lost it. The phone already keeps drafts on the device.

## Behavior

- The main chat saves each draft to the local app data of this desktop 300 ms after the last edit, and at once when the window closes. It covers new chats and existing chats, per target, project and chat.
- A draft keeps its text, quotes, skill references, files that finished uploading, and the Agent picked for a new chat. The pencil marks in the sidebar return with it.
- Images and unfinished uploads are not kept, because their contents can be large or no longer match the target. Their placeholders are removed and a notice says how many to add again.
- Sending or clearing a draft removes the saved copy. At most 50 drafts are kept, for 30 days after the last edit. When storage is full, the longest draft is given up first.
- Drafts are stored as plain text in the Electron profile and never leave this computer.

## Limits

- The web workbench keeps its current behavior, because the browser may be shared.
- Side chats and terminal chat keep their drafts only while the window is open.

## Acceptance

1. Unit tests cover restore, sent drafts, expiry, damaged data, full storage and the web workbench.
2. In the installed app, type in a new chat and an existing chat, quit, and reopen. Repeat after an update and after ending the renderer process.
3. Attach an image and a file, restart, and check that only the file returns and the notice appears.

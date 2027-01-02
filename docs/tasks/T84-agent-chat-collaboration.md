# T84 Let an Agent start other chats and read their results

Status: first version implemented. Pending acceptance with the real Codex CLI, on Windows and over Linux SSH.

## Problem

An Agent can only use subagents of its own vendor. It cannot hand a task to another Agent or ask for a review by another model. Cross-target delegation (T55 and T56) covered this, but was removed on 2026-12-11 to be redesigned around prompts. The code is in the `archive/t55-delegation` branch.

## Decision

On 2027-01-02 the maintainer allowed this as an opt-in per chat, as an exception in [adapter spec section 4](../agent-adapters.md#4-用量限额与并发). The first version follows the narrower options of the proposal: Agents can start chats and read results but cannot send follow-up messages, and everything stays on one target.

## Behavior

- **Work with other chats** in the chat menu of a Codex or Claude SDK chat holds the switch. It is off by default, needs a trusted project, and states that new chats use quota.
- While it is on, the daemon adds a short note to each message of that chat. The note is hidden in the chat. It names three commands: `qn chat start`, `qn chat read` and `qn chat list`.
- A started chat is a normal chat in the same project directory. The "Work with other chats" dialog in the chat menu of both chats links them. The user can open, continue or stop it.
- It starts at the ask-for-approval level, whatever the level of the first chat. For Codex this is a read-only sandbox. Only the user answers approvals, on any device.
- At most three started chats run at a time per target. They cannot start further chats. The existing one-hour limit for background runs applies.
- Stopping the first chat, switching this off, archiving the chat or withdrawing project trust stops started chats that are still running.
- At a usage limit the chat stops and the command reports it. There is no retry and no change of Agent or account.

## Trust boundary

- The shared `qn` token does not say which chat is calling. Each enabled chat therefore gets its own random grant, and every command needs it. Clients never receive the grant. Switching off discards it.
- The grant is in the message text that the Agent stores. An unsandboxed process of the same user could read it there, but such a process can already start an Agent by itself.
- `qn` cannot switch this on, and a start is refused unless the first chat is running a turn.
- The desktop backend supplies Agent paths and configuration directories. Agents that are disabled, or a Claude that runs in the terminal, are left out.
- Grants, links and the latest answers (up to 32,000 characters) are in `collaboration.json` in the daemon state directory, with mode 0600.

## Limits

- Codex can ask for approval to run `qn`, because its sandbox can block the local connection.
- The switch is on the desktop only. On the phone, started chats and their approvals appear like any others.
- Messages with a skill or slash command carry no note.

## Validation

- `packages/server/src/collaboration` covers grants, limits, stopping, restart, usage limits and continued chats. `agentctl.e2e.test.ts` checks the permission boundary against a real daemon.
- The real Claude CLI 2.1.358 with a local fake model starts a chat through its Bash tool, waits and receives the answer. Run `QN_SCENARIO=collaborate` with the command in [T68](T68-real-cli-fake-model-tests.md). The same scenario for Codex needs an installed Codex CLI and has not been run.

## Later

Follow-up messages to a started chat, once it is clear how often Agents use these commands and whether they loop.

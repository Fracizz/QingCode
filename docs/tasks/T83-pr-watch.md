# T83 Watch a pull request and continue the chat

Status: backlog, not started. Builds on [T71](T71-pr-ci-status.md) and the consent model of [T70](T70-resume-after-limit.md).

After pushing, the user has to come back, check CI and reviews, and ask the Agent to fix failures. T71 shows the state and can prepare a draft, but nothing happens while the user is away.

## Scope

- Offer **Watch this PR** on a chat whose branch has an open pull request. The user turns it on for each pull request. It is off by default and has no global switch.
- The confirmation shows what triggers a message, the text that will be sent, the maximum number of messages and that they use quota.
- Triggers are finished checks with at least one failure, a new review that requests changes, and a merge conflict. Success, merge and close only notify.
- The daemon polls with the fixed read-only `gh` queries of T71, so watching continues after the client disconnects and survives a daemon restart.
- Both desktop and mobile show the watch and can cancel it.

## Constraints

- Update [adapter spec section 4](../agent-adapters.md#4-用量限额与并发) with this opt-in exception before implementing it.
- Logs, reviews and comments come from GitHub and are untrusted. Label the source, limit the length, keep the chat's permission mode and never answer approvals.
- Consider review text only from people with write access. Others could otherwise direct the Agent.
- Send at most one message per head commit and trigger, and at most three per watch. Register before sending, and do not resend when the result is unknown.
- Wait while the chat is running or has a pending approval or question. Stop on merge, close, a usage limit, archive, deletion, loss of trust or a manual stop.
- No merge, close, comment or push by QingCode.

## Acceptance

1. Tests cover duplicate events, new commits, flaky checks, restart, cancellation, limits and unknown results.
2. On a real repository, a failing check wakes the chat once, and the watch ends after the merge with every client closed.

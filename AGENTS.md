# QingCode Repository Guide

## Start with the relevant contract

- [Roadmap and task cards](docs/roadmap.md) define feature scope and acceptance.
- [MVP design](docs/mvp.md) records the baseline architecture and protocol.
- For delivery, reconnect, daemon upgrades, Windows terminal, or Android updates, check the matching [postmortem](docs/postmortem/README.md) and regression scenario.

## Architecture boundaries

- Desktop calls go from the renderer through MessagePort to the backend, then to the target daemon. Local and SSH targets use the same daemon, which owns live sessions and terminals across reconnects.
- Mobile calls go through the paired desktop or a device node gateway. Hub provides an optional relay. For mobile RPC changes, update the protocol allowlist and check gateway policy on both paths.
- Codex uses app-server, Claude structured chat uses the official Agent SDK, and pi is bridged to the shared protocol. Claude terminal and terminal chat use the official interactive CLI in the same PTY.
- Place shared desktop and mobile conversation behavior in `packages/codex-client`. Use `AGENT_CAPABILITIES` and the target's reported capabilities to choose each Agent's entry point and fallback.
- For changes to shared conversation behavior, verify the affected Codex, Claude and pi paths across desktop main chat, side chat and applicable mobile entry points. Update the relevant capability matrices when support changes.

## Decisions that require judgment

- Use official public Agent interfaces and documented read-only session data. Leave credentials, login, logout, provider setup and approval decisions with the user, because QingCode must preserve the Agent's trust boundary.
- Agree with the maintainer before changing contract ownership, session ownership or the trust model, because mixed-version clients and live sessions depend on those boundaries.

## Code entry points

| Area | Start here |
| --- | --- |
| Backend ↔ daemon types and frames | [packages/protocol/src](packages/protocol/src) |
| Renderer ↔ desktop backend API | [backendApi.ts](apps/desktop/src/shared/backendApi.ts) |
| Target lifecycle and Agent adapters | [daemon.ts](packages/server/src/daemon.ts), [Codex](packages/server/src/codexHost.ts), [Claude](packages/server/src/claude), [pi](packages/server/src/pi) |
| Target files, Git and PTY | [workspace](packages/server/src/workspace), [terminal](packages/server/src/terminal) |
| Agent capability declarations | [agents.ts](packages/protocol/src/agents.ts) |
| Desktop window, bridge, SSH and deploy | [main](apps/desktop/src/main), [preload](apps/desktop/src/preload), [backend](apps/desktop/src/backend) |
| Shared chat, quota and RPC | [packages/codex-client/src](packages/codex-client/src) |
| Desktop UI, Mobile Web and Android | [desktop features](apps/desktop/src/renderer/src/features), [Mobile Web](apps/mobile/web/src), [Android](apps/mobile/android) |
| Mobile RPC and Hub routes | [mobile.ts](packages/protocol/src/mobile.ts), [gateway policy](apps/desktop/src/backend/mobile/gatewayPolicy.ts), [node gateway](apps/desktop/src/backend/node/gateway.ts), [Hub](apps/hub/README.md) |

## Commands

Run from the repository root. See [build from source](README.md#build-from-source) for setup.

| Task | Command |
| --- | --- |
| Desktop integration | `pnpm dev` |
| Desktop type checks | `pnpm --filter @qn/desktop typecheck` |
| Targeted tests | `pnpm exec vitest run packages/codex-client/src` |
| Workspace type checks, conventions and tests | `pnpm check` |
| Mobile Web build | `pnpm --filter @qn/mobile build:web` |
| Hub Go tests | `(cd apps/hub && go test ./...)` |

## Read on demand

- Agent integration and platform coverage: [adapter spec](docs/agent-adapters.md), [Agent matrix](docs/agent-capabilities.md), [client matrix](docs/client-capabilities.md).
- UI: [interaction and layout](docs/design/ui-shell.md), [theme and contrast](docs/design/contrast.md).
- Validation: [preview baselines and developer workflow](docs/development.md), [simulation](docs/simulation.md), [Windows](docs/windows-acceptance.md), [Android](apps/mobile/android/tests/README.md).
- Release and compatibility: [release notes guide](docs/release-notes/README.md).

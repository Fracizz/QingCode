# QingCode Next Development Conventions

`AGENTS.md` and `CLAUDE.md` must remain identical in full. When modifying either file, synchronize the other in the same change and verify with `cmp -s AGENTS.md CLAUDE.md`.

First read the read-only [MVP design](docs/mvp.md), then find the relevant task card in the [roadmap](docs/roadmap.md), make changes within scope, and verify against the acceptance items. The MVP architecture, protocol, and interfaces follow the design. For details not specified in the documentation, use the simplest viable approach and note assumptions at delivery.

## Agent and Client Adaptation

- **Codex, Claude, pi**: The user installs the chosen Agent on the target machine and completes login or provider configuration in the official program before starting a conversation. QingCode drives the authenticated official program and develops only against capabilities that are officially public from the vendor and applicable to the current integration scenario. First read the [Agent adaptation specification](docs/agent-adapters.md) and [capability matrix](docs/agent-capabilities.md); compliance clauses take precedence. The daemon initializes and relays Codex, while Claude and pi are each converted by a bridge layer to the shared protocol. Approvals are decided by the user, and logs must not output tokens, passwords, or private keys.
- **Adapt by capability**: When changing conversation features, check all three Agents and determine entry points and fallbacks based on `AGENT_CAPABILITIES` and the target's actual capabilities. When capabilities change, synchronize the declarations and matrix, and place shared logic in `packages/codex-client`.
- **Claude integration and authentication boundaries**: All Claude integration operations must use SDK or CLI capabilities that are officially public from Anthropic, supported by the target version, and applicable to that use case; see the [Agent adaptation specification](docs/agent-adapters.md#21-claude-agent-sdk-使用范围). QingCode may query necessary authentication status read-only through official interfaces. Login, logout, and authentication configuration are handled by the user in the official program on the target machine; QingCode is prohibited from reading authentication configuration and credentials and from performing any authentication changes on the user's behalf.
- **Desktop and mobile**: When shared behavior changes, check the applicable entry points in desktop main chat, side chat, and mobile, and verify the affected Agent and client combinations. Adjust interactions for mouse, keyboard, or touch, record changes in [desktop-mobile capability alignment](docs/client-capabilities.md), and note platform differences. When adding mobile RPCs, check the gateway allowlist.

## Where to Start Changes

Desktop requests go from the renderer via MessagePort to the backend, then connect to the daemon on the target machine. Local and SSH targets run the same server. Mobile accesses targets through the gateway of a paired computer.

| Change area | Code entry point |
| --- | --- |
| Frame, request, and event types between backend and daemon | `packages/protocol/src`. Official Codex protocol generated artifacts are in `vendor/codex-protocol` and are read-only. |
| Agent sessions on the target machine | `codexHost.ts`, `claude/`, and `pi/` under `packages/server/src`. Capability declarations are in `packages/protocol/src/agents.ts`. |
| Files, Git, and terminal on the target machine | `workspace/` and `terminal/` under `packages/server/src`. |
| Conversation state, quotas, and RPC shared by desktop and mobile | `packages/codex-client/src`. Shared message handling logic for both clients goes here. |
| Electron inter-process calls, SSH, and deployment | `apps/desktop/src/shared/backendApi.ts` defines the desktop invocation contract; `backend/` under `apps/desktop/src` handles connection and deployment, `main/` handles native windows and safeStorage, and `preload/` exposes the bridge interface. |
| Desktop UI | `apps/desktop/src/renderer/src`. Features such as files, Git, terminal, and settings are in `features/`; layout follows the [desktop UI specification](docs/design/ui-shell.md). |
| Mobile Web, Android, and computer-side gateway | `apps/mobile/web/src`, `apps/mobile/android`, `apps/desktop/src/backend/mobile`. |

## Implementation Constraints

- TypeScript strict, ESM, two-space indentation, single quotes. Follow the file's style for semicolons; omit them by default. Separate pure logic from I/O, and place Vitest unit tests nearby in `*.test.ts`.
- Use only `@theme` tokens for UI colors. Outlines of input controls must have contrast ≥ 3:1, and secondary text ≥ 4.5:1; see the [contrast specification](docs/design/contrast.md) for details.
- Controls in desktop and mobile UIs must use project icons; system or browser built-in icons are prohibited. Buttons, links, and drag handles use the arrow cursor, and usage instructions use in-UI copy or the in-app tooltip component. See the [icon and cursor specification](docs/design/ui-shell.md#图标与光标) for details.
- On the Node side, use only built-in modules and already-installed dependencies permitted by the task card. Do not run `pnpm install`, `pnpm add`, `npm install`, or download resources. Do not modify any `package.json`, `pnpm-lock.yaml`, or root configuration. If a dependency is missing, report its name and purpose for the lead to handle.
- The legacy project `D:\code\qingcode` is read-only. Do not run `git commit`, `git push`, `git checkout`, or `git stash`; the lead reviews and commits.

## Development and Acceptance

Run the following commands from the repository root. For desktop integration, use `pnpm dev`; it builds the server first, then starts Electron.

| Scenario | Command or acceptance entry point |
| --- | --- |
| Type checking | For desktop, use `pnpm --filter @qn/desktop typecheck`, which covers both Node and Web configurations. For other packages, use `pnpm exec tsc -p <包路径>/tsconfig.json`. |
| Targeted tests | `pnpm exec vitest run <改动目录>`. For example, mobile gateway integration can use `pnpm exec vitest run apps/mobile/web/src apps/desktop/src/backend/mobile`. |
| Full-repository regression | `pnpm check` runs type checking and Vitest for each package. |
| Platform acceptance | For mobile Web builds, use `pnpm --filter @qn/mobile build:web`. For native changes, see the [Android testing guide](apps/mobile/android/tests/README.md); for Windows targets, see the [Windows acceptance guide](docs/windows-acceptance.md). |

At delivery, list the changed files, implementation highlights, verification commands and results, unfinished items and assumptions, and any dependency or cross-package interface issues requiring the lead's attention.

## Documentation Language

Write documentation in English by default. Code comments and docstrings should be written in English unless a task explicitly requires otherwise.

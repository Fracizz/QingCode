# QingCode Next Development Conventions

`AGENTS.md` and `CLAUDE.md` must remain identical in full. When modifying either file, sync the other in the same change, and verify with `cmp -s AGENTS.md CLAUDE.md`.

First read the read-only [MVP design](docs/mvp.md), then find the relevant task card from the [roadmap](docs/roadmap.md); modify within scope and verify against the acceptance items. The MVP architecture, protocol, and interfaces are defined by the design. For details not specified in the docs, adopt the simplest feasible approach and note the assumptions at delivery.

## Agent and Client Adaptation

- **Codex, Claude, pi**: The user installs the chosen Agent on the target machine and completes login or provider configuration in the official program before starting a conversation. QingCode drives the Agent through the vendor's official, publicly available capabilities applicable to the current scenario, and allows read-only access to non-authentication data on the target machine, including directly reading and parsing session files. First read the [Agent adapter spec](docs/agent-adapters.md) and the [capability matrix](docs/agent-capabilities.md); compliance clauses take precedence. The daemon initializes and relays Codex, Claude uses the official Agent SDK by default while users may switch targets to the official interactive CLI, and pi is converted to the shared protocol by the bridge layer. Approvals are decided by the user, and logs must never output tokens, passwords, or private keys.
- **Adapt by capability**: When changing conversation features, check all three Agents and decide entry points and fallbacks based on `AGENT_CAPABILITIES` and the target's actual capabilities. Sync capability changes to the declarations and the matrix, and put shared logic in `packages/codex-client`.
- **Claude integration and authentication boundaries**: Terminal and terminal chat share the official CLI's PTY. Structured conversation is driven only through the official Agent SDK; targets where the user selects terminal or terminal chat do not use it. QingCode may display conversations via read-only SDK interfaces, the CLI's public events, or by directly reading session files; see [Agent adapter spec](docs/agent-adapters.md#21-claude-对话模式). QingCode may query necessary authentication status read-only through official interfaces. Login, logout, and authentication configuration are handled by the user in the official program on the target machine; QingCode is forbidden from reading authentication configuration and credentials, and from performing any authentication changes on the user's behalf.
- **Desktop and mobile**: When shared behavior changes, check the desktop main chat, side chat, and applicable mobile entry points, and verify the affected Agent and client combinations. Adjust interactions for mouse, keyboard, or touch, and record changes in [Dual-platform capability alignment](docs/client-capabilities.md) with platform differences noted. When adding mobile RPCs, check the gateway allowlist.

## Where to Start Changes

Before changing message delivery, reconnection recovery, daemon upgrades, Windows terminal, or Android updates, first search the [postmortem library](docs/postmortem/README.md) by module and keyword, and check the relevant regression scenarios.

Desktop requests go from the renderer through MessagePort to the backend, then connect to the daemon on the target machine. Local and SSH targets run the same server. Mobile accesses targets through the gateway of a paired computer.

| Change area | Code entry point |
| --- | --- |
| Frame, request, and event types between backend and daemon | `packages/protocol/src`. Generated official Codex protocol artifacts are in `vendor/codex-protocol` and are read-only. |
| Agent sessions on the target machine | `codexHost.ts`, `claude/`, and `pi/` under `packages/server/src`. Capability declarations are in `packages/protocol/src/agents.ts`. |
| Files, Git, and terminal on the target machine | `workspace/` and `terminal/` under `packages/server/src`. |
| Conversation state, quotas, and RPC shared by desktop and mobile | `packages/codex-client/src`. Shared message handling logic for both ends goes here. |
| Electron inter-process calls, SSH, deployment | `apps/desktop/src/shared/backendApi.ts` defines the desktop call contract; `backend/` under `apps/desktop/src` handles connection and deployment, `main/` handles native windows and safeStorage, and `preload/` exposes the bridge interface. |
| Desktop UI | `apps/desktop/src/renderer/src`. Features such as files, Git, terminal, and settings live in `features/`; layout follows the [desktop UI spec](docs/design/ui-shell.md). |
| Mobile Web, Android, and computer-side gateway | `apps/mobile/web/src`, `apps/mobile/android`, `apps/desktop/src/backend/mobile`. |

## Implementation Constraints

- TypeScript strict, ESM, two spaces, single quotes. Semicolons follow the file's style, omitted by default. Separate pure logic from I/O, and place Vitest unit tests alongside in `*.test.ts`.
- UI colors use only `@theme` tokens. Editable control outlines have contrast ≥ 3:1, secondary text ≥ 4.5:1; see the [contrast spec](docs/design/contrast.md) for details.
- Controls in both desktop and mobile UIs use project icons; system or browser-provided icons are prohibited. Buttons, links, and drag handles use the arrow cursor; instructions use in-UI copy or the in-app hint component. See [Icon and cursor spec](docs/design/ui-shell.md#图标与光标).
- Prefer Node built-in modules and already-installed dependencies; adding new ones is allowed when truly necessary. Use `pnpm add` to install into the package that actually uses it, and commit `package.json` and `pnpm-lock.yaml` together; do not use `npm install`. Before adding, check the license, maintenance status, and installed package size. Ask the user first in the following cases: contains native modules or install scripts, significantly increases install size, needs to be deployed to the target machine with the server, has license restrictions, and when upgrading core dependencies such as Electron or modifying root configuration.
- The legacy project `D:\code\qingcode` is read-only. Running `git commit`, `git push`, `git checkout`, or `git stash` is prohibited; the steward reviews and commits.
- When committing, do not add `Co-authored-by` attribution for Claude, Cursor, or Codex; keep real co-authors. New clones run `git config --local core.hooksPath .githooks` at the repository root to enable commit message filtering.

## Development and Acceptance

The following commands run from the repository root. Use `pnpm dev` for desktop integration; it builds the server first, then launches Electron.

Windows desktop dev previews and acceptance screenshots use a 1920 × 1080 CSS px content viewport by default. Higher resolutions also keep 16:9; verify the actual viewport size before screenshotting. Test small windows and high-scaling scenarios separately as needed.

Mobile dev previews and acceptance screenshots are simulated per the table below by default. In landscape, both viewport and screenshot swap width and height, while the device pixel ratio stays unchanged.

| Baseline device | Portrait content viewport (CSS px) | Simulated device pixel ratio (DPR) | Portrait screenshot (pixels) |
| --- | --- | --- | --- |
| Phone [OPPO Find X9](https://www.oppo.com/cn/smartphones/series-find-x/find-x9/specs/) | 390 × 857 | `1256 / 390` | 1256 × 2760 |
| Tablet [OnePlus Pad 2 Pro](https://www.ithome.com/0/852/737.htm) | 1200 × 1696 | 2 | 2400 × 3392 |

Viewport and DPR are project simulation values; screenshot resolution is determined by the device screen specification. Before screenshotting, verify the actual content viewport and DPR, output at device pixels, and verify image dimensions. Test split-screen and soft keyboard scenarios separately as needed.

| Scenario | Command or acceptance entry point |
| --- | --- |
| Type checking | For desktop use `pnpm --filter @qn/desktop typecheck`, covering both Node and Web configs. For other packages use `pnpm exec tsc -p <package path>/tsconfig.json`. |
| Targeted tests | `pnpm exec vitest run <changed directory>`. For example, mobile gateway integration can use `pnpm exec vitest run apps/mobile/web/src apps/desktop/src/backend/mobile`. |
| Full-repo regression | `pnpm check` runs type checking and Vitest for each package. |
| Platform acceptance | For mobile Web build use `pnpm --filter @qn/mobile build:web`. For native changes see [Android testing notes](apps/mobile/android/tests/README.md); for Windows targets see [Windows acceptance notes](docs/windows-acceptance.md). |

At delivery, list the changed files, implementation highlights, verification commands and results, unfinished items and assumptions, any new dependencies with rationale, and cross-package interface issues that need the steward's handling.

## Documentation Language

Write documentation in English by default. Code comments and docstrings should be written in English unless a task explicitly requires otherwise.

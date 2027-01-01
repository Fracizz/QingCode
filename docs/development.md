# Development workflow

## Setup and conventions

Follow [Build from source](../README.md#build-from-source) for Node, pnpm and Electron setup. Work within the matching [task card](roadmap.md) and use its acceptance criteria. Keep the MVP design as a read-only baseline. Record any assumptions where the applicable documents leave a decision open.

Use strict TypeScript and ESM, two spaces, single quotes and the file's existing semicolon style. Separate pure logic from I/O and colocate Vitest tests with the logic they cover. Write documentation, comments and docstrings in English by default.

Use the project UI components and icons, the theme tokens and the in-app hint component. Match mouse, keyboard and touch interactions to the client. The [UI shell](design/ui-shell.md#图标与光标) and [contrast](design/contrast.md) specifications define the detailed rules and exceptions.

## Dependencies and generated files

Prefer Node built-ins and existing dependencies. Use `pnpm --filter <workspace-package> add <dependency>` for an addition and review the owning manifest and lockfile together. Check the license, maintenance and installed size. Get approval first for native modules, install scripts, a significant size increase, server-side deployment, license restrictions, or an upgrade to a core dependency such as Electron. Get approval for changes to root dependency configuration.

Run `pnpm check:lockfile` to check manifest and lockfile consistency offline with a frozen lockfile. Use pnpm to regenerate the lockfile when a dependency change requires it.

`vendor/codex-protocol/CODEX_VERSION` pins the official CLI used for the generated TypeScript and JSON schema. Run `pnpm check:protocol` with that version on PATH or pass the path to the pinned executable, for example `pnpm check:protocol /path/to/codex`. The check regenerates into a temporary directory and compares file names and content with the checked-in snapshot.

For an approved protocol upgrade, generate both trees into a fresh directory using the new official CLI, replace the two generated trees and update `CODEX_VERSION` together. Run the snapshot check and review the contract changes against the [Agent adapter specification](agent-adapters.md).

```sh
codex app-server generate-ts --out <temporary-directory>/ts
codex app-server generate-json-schema --out <temporary-directory>/schema
```

## Local Git and Agent checks

Activate the repository's Git hooks once per clone with `git config --local core.hooksPath .githooks`. If you already have a local hook chain, integrate the repository hooks into it. The commit hooks filter generated Agent attribution and preserve actual contributors. The pre-push hook checks that existing branches advance by fast-forward and existing tags keep their object IDs. If the remote tip is missing locally, fetch it so that Git can check ancestry. For publication, integrate the remote changes or use a new ref.

The root guides are mirrored Markdown files. The [conventions suite](../packages/codex-client/src/conventions.test.ts) checks their byte parity, the guide's line budget and its relative paths. Both that suite and the local hook tests run under `pnpm check`. Run `pnpm check:local` for hook tests alone.

The repository ships project hook configuration for [Codex](../.codex/hooks.json), [Claude Code](../.claude/settings.json) and [Gemini CLI](../.gemini/settings.json). Review the project hook in the client and use its normal trust flow. In Codex, check `/hooks` for the exact loaded definition. In Gemini CLI, the project settings include `AGENTS.md` as a context file.

The Agent hook checks direct Git force and verification flags, broad process selectors, and direct writes to the lockfile or the vendored protocol in the matched shell and editing tools. It examines literal paths and common direct commands. Indirect commands, scripts and tools outside the configured events have their own execution paths. The Git hook only runs when it is installed and invoked. CI and server-side branch protection are the points of enforcement for shared branches.

Keep `pnpm dev` in its owning terminal session and stop it from that session. In development scripts, retain the child process handle and stop the child you started. The Linux [simulation runner](../scripts/simulate.mjs) tracks the detached process group it creates so it can also clean up its child processes. When recovering a detached process manually, check its PID, owner, start time and command before targeting that one process.

## Preview baselines

Use a 1920 × 1080 CSS px content viewport for Windows desktop previews and acceptance screenshots. Use the same 16:9 aspect ratio at higher resolutions. Test smaller windows and high scale factors separately when relevant.

| Mobile device | Portrait content viewport (CSS px) | Simulated DPR | Portrait screenshot (pixels) |
| --- | --- | --- | --- |
| OPPO Find X9 phone | 390 × 857 | 1256 / 390 | 1256 × 2760 |
| OnePlus Pad 2 Pro tablet | 1200 × 1696 | 2 | 2400 × 3392 |

Swap width and height in landscape and keep the DPR. Verify the actual content viewport and DPR before capturing, save at device pixels and check the resulting image dimensions. Test split-screen and soft-keyboard scenarios separately when relevant.

## Acceptance and delivery

Use `pnpm dev` for desktop integration. It builds the daemon before launching Electron. Use `pnpm exec vitest run <changed-directory>` for focused tests and the appropriate workspace package's `typecheck` command for focused type checks.

For cross-client changes, check the affected Agent modes and client entry points. Record platform differences in the [client matrix](client-capabilities.md), and update the [Agent matrix](agent-capabilities.md) when capability support changes. Use the [simulation guide](simulation.md) for reproducible delivery and reconnection scenarios and the [Windows](windows-acceptance.md) and [Android](../apps/mobile/android/tests/README.md) notes for device acceptance.

Report the changed files and behavior, exact verification commands and observed results, and any assumptions or pending coverage. Identify new dependencies and why they are needed, and flag contract or package-boundary changes that require maintainer review.

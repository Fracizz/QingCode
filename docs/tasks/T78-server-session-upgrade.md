# T78  Keep chat available during Server updates

## User experience

The desktop connects to a running compatible Server first. On SSH the desktop probes the existing endpoint, performs the normal authenticated handshake and publishes readiness before uploading a newer build. Stale metadata, a missing runtime or a failed handshake fall back to deployment. Explicit replacement still uses the full deployment path.

During a long turn the user can send immediately on the available version. Once the new session runtime is ready, new conversations use it. Settings → Connections shows the versions, switched Agents and remaining old turns and terminals. The desktop main chat, side chat and mobile gateway share the same routing.

## Ownership and compatibility

- One daemon owns the socket, direct listener, account node, scheduler, workspace and replay sequence. Each Agent can have one current provider and one retiring provider. A further upgrade waits for full replacement. File, Git and other daemon services change on full replacement.
- A versioned CJS bundle supplies Codex, Claude SDK, pi and new PTY creation. The installer pins the script and ConPTY under the Server state directory. On Windows the local launch also probes a separate copy of the Electron Node runtime so the installer can replace application files. A copy or launch failure can fall back to the installed executable.
- Local and SSH ensure use internal IPC. The signed updater keeps its existing verification and Node requirements. The daemon checks the digest, ABI marker, build identity and exports. Bump the marker in the build and the runtime ABI together on incompatible changes to the host, shared stores, replay or terminal contracts.
- A running provider must open successfully with its existing configuration before routing changes. A failed open keeps that Agent on its old provider. Providers that have never opened are initialized on demand. Existing terminals retain their original process. CLI terminal chat follows the terminal lifecycle.
- Thread commands and approval responses follow their owner. Shared replay, pending interactions and submission IDs survive the handoff. A released conversation resumes on the next send. A failed resume returns an error without forwarding the user message. Private sessions, live background work, pending interactions and scheduled wakeups delay retirement.
- Idle replacement rechecks activity and retains the normal rollback and cooldown behavior. It can briefly reconnect clients. An older Server without this ABI needs one idle replacement before live switching is available. A runtime requiring a different Node executable also waits for full replacement. Force update remains interruptible by design and can stop active work.

## Acceptance

1. Delay SSH upload and verify chat is usable before transfer finishes. Disconnect during preparation and check that a stale result cannot replace a newer link. Repeat with invalid daemon metadata and verify ordinary deployment.
2. Start a turn and shell on A. Install B and keep the same authenticated connection. Start another conversation and shell. Resolve identical native approval IDs independently, check replay and interrupt routing, and continue the first thread on B after its provider exits.
3. Simulate an incompatible bundle, an Agent startup failure and a failed resume. Preserve active work and never resubmit a message automatically. A sibling exit must leave an unrelated scheduled turn running.
4. On installed Windows and real SSH targets, repeat with Codex, Claude SDK including a sleeping loop, pi and terminal chat. Check the desktop side chat and a paired Android client during reconnect. Verify only one scheduler fires, close the shells and verify full idle replacement and rollback on a bad build.

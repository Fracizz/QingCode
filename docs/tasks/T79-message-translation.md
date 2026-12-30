# T79 — Translate outgoing messages on the target node

## Scope and setup

The feature defaults to off. Open a structured chat in the desktop main or side panel on a local or SSH target. Choose **Message translation → Configure translation on this node** next to the composer. Use a dedicated OpenCode API key or enter the base URL of an OpenAI-compatible API, including the version path. Choose a model, test the fixed sample, select the target language, and enable the node default or a conversation override. The provider can charge for test requests. The phone uses the profile on the selected node.

The OpenCode preset uses the authenticated [inference catalog](https://opencode.ai/docs/console/api/models/) and the [Chat Completions endpoint](https://opencode.ai/docs/console/models/). Free-only chat entries are excluded. The custom provider uses GET /models and POST /chat/completions. Changing the endpoint requires entering the key for the new service. Use HTTPS for external providers. A local endpoint can work without a key.

The node stores its configuration and key in plain text in `translation/settings.json` under the daemon state directory. Settings reads omit the key. Configure the provider only on a machine you trust. The translation service receives the current prompt with protected text replaced by placeholders. Literal detection is heuristic. Review sensitive messages before sending, or skip translation. Individual node defaults and conversation overrides are shared across clients. The next-message exception applies to the next eligible submission in the conversation from any device, including a queued send. It expires on use or daemon restart.

## Delivery and history

- The shared Agent host prepares regular user text before forwarding turn/start and turn/steer. Queued messages use the settings in effect at dispatch. Slash commands, continuation actions, structured answers, nontext attachments, internal scheduled tasks and PTY input bypass translation. The MVP handles one editable text part with optional separate quoted context. It leaves multiple independent text parts and nonempty text-element offsets unchanged.
- The English preset skips Latin-only text. Fenced code, inline code, Markdown quotes and recognized literals are masked. Translation is cancelled on timeout, provider rejection, or missing placeholders. A failure leaves the message unsent. Retry using the usual send controls or disable translation and retry. A second simultaneous submission during translation is rejected so it cannot overtake the first.
- The Agent receives the translated text, including the optional reply-language instruction. QingCode stores original and sent text in per-conversation JSON files under `translation/messages/`. Back up this directory together with native sessions. A confirmed Agent item restores the original bubble, with a separate action to view and copy the sent text. Copy and edit use the original. History reads never call a provider.
- The mapping uses the Agent, thread and submitted message identity, plus confirmed native IDs. A fork can reuse matching IDs from the parent. Native items control history order, rollback and visibility. Missing mappings fall back to native text. The global transcript scanner uses unique confirmed translations within the same thread for original-text search. The native CLI and clients without translation support show actual submitted text.
- Clearing the profile removes its key, preferences and counters while preserving previous message records. Approved ephemeral threads keep translation records in memory. Different nodes maintain independent profiles and message histories. No cross-node provider sharing, cross-node mapping import, PTY translation or bulk history translation is included.

## Acceptance

1. Verify default-off behavior, test the provider, toggle one chat and skip one message. Check regular sends, steering, editing, mobile relay and quotes.
2. Check real-time and paginated history on a second connection, including identical translations for different originals. Restart the daemon, clear the key and reopen the conversation. Check fork, rollback and deletion.
3. Simulate timeout, malformed output, changed placeholders, cancellation and detach. Confirm no unintended Agent submission or duplicate translation on retry.
4. Run `pnpm check`, `pnpm --filter @qn/server build` and `pnpm --filter @qn/mobile build:web`. Use local mock APIs for automation. Verify real providers and installed clients separately.

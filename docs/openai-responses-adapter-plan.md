# OpenAI Responses API adapter plan

Add opt-in Responses API support to Multihog and native SillyTavern generation. Reuse Marinara Engine’s protocol translation where it fits, while preserving Multihog’s prompts, agent workflows, tool execution and campaign behavior.

## Connection settings

- Add an **API Format** selector with **Chat Completions** and **Responses** to OpenAI, Custom and OpenRouter connections. Save each provider’s choice independently.
- Default missing settings and existing profiles to Chat Completions. Use no model-name routing or database migration.
- Carry the selection as `apiFormat` in captured generation profiles and queued snapshots. Keep sampler presets independent of the format.
- Honor the selection in Multihog's dispatcher and native generation. This includes Test Message and extension requests. Leave other providers unchanged.

## Shared adapter

Place protocol translation on the server and use it from both request paths. Keep existing Chat Completions behavior unchanged.

- Translate ordered messages, supported media, function definitions, tool calls and tool results into Responses input items. Preserve message order and system instructions.
- Map token limits to `max_output_tokens`, JSON schemas to `text.format`, and reasoning settings to Responses fields. Preserve tool schemas and strictness.
- Resolve the selected endpoint from the provider base or an explicit Custom URL without duplicating path suffixes. Preserve authentication, proxy settings, custom headers and supported OpenRouter routing options.
- Use `store: false`. Current [OpenAI reasoning documentation](https://developers.openai.com/api/docs/guides/reasoning) says stateless responses include encrypted reasoning by default. Omit the legacy `include` field by default, especially for third-party endpoints.
- Filter parameters that the selected provider or model does not support. Do not silently retry through another API format.

## Decode responses

Normalize streaming and JSON responses into the existing Multihog events for text, reasoning, tool calls and completion. Translate the same output into Chat Completions JSON and SSE for native SillyTavern consumers.

- Map `item_id` to `call_id` when `response.output_item.added` opens a function call. Accumulate argument deltas per item and return results using `call_id`. See the [function-calling stream examples](https://developers.openai.com/api/docs/guides/function-calling).
- Handle interleaved calls and duplicate completion events. Emit a tool call only after its arguments are complete and the response has a valid terminal outcome.
- Map output-token exhaustion to `length`. Surface provider failures, refusals, malformed events and disconnects through existing error handling. Accept a JSON response when a provider ignores the streaming request.
- Preserve cancellation, timeout handling and secret redaction. Avoid reporting success on a stream that ends before a terminal event.

## Preserve tool continuity

Carry opaque encrypted reasoning items back with the associated tool calls when supplied by the provider. Replay them only to the same provider and model.

Use optional metadata in existing tool and durable job payloads where needed for narrator rounds, Companion actions, Lorebook Agent requests and paused client tools. Keep this metadata out of visible chat and reasoning displays. Exclude it from diagnostic logs. Bound its size and preserve existing tool permissions and commit behavior.

## Accounting and attribution

- Map input, output, cached and reasoning token counts to existing accounting fields. Retain the distinction between missing, invalid and reported usage.
- Extend request measurement and diagnostic redaction for Responses input items, media, function arguments, tool results and encrypted reasoning.
- If code is adapted from Marinara, add a source and license header to the adapter. Record the upstream commit, source path and modifications in `THIRD_PARTY_NOTICES.md` and retain applicable license notices. Both repositories identify their code as AGPLv3.

The inspected reference is [Marinara’s OpenAI provider](https://github.com/Pasta-Devs/Marinara-Engine/blob/743be3a04298f1286cf2120dda72fd12ec5badc5/packages/server/src/services/llm/providers/openai.provider.ts). Record the actual source revision used during implementation.

## Validation

- Verify existing profiles and Chat Completions requests retain their behavior. Test independent format selection, reload, profile capture and queued snapshots for all three providers.
- Exercise native Test Message, normal and quiet generation, and extension requests.
- Exercise narrator, Companion, State Tracker, Lorebook Agent, map agents and utility generation with mocked Responses output.
- Test interleaved tool calls, fragmented arguments, duplicate events, paused and resumed tools, encrypted reasoning replay and provider/model changes.
- Test JSON schemas, Unicode chunk boundaries, refusals, cancellation, truncation, disconnects and JSON returned to streaming requests.
- Verify usage totals and details, including missing usage. Check that diagnostics redact credentials, media and encrypted reasoning.
- Run relevant Node tests, the Multihog extension’s `npm test` if extension code changes, ESLint on changed JavaScript files and `git diff --check`. Restart the server for browser verification. Report live provider testing separately from mocked tests.

## Scope

Keep Marinara as the reference repository. Leave campaign mechanics, prompts, tool definitions and storage architecture unchanged. Hosted tools, subscription authentication and provider-managed conversation history are outside this work.

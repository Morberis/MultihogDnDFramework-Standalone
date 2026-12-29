# Subscription protocol reference

This connector targets [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference). The [subscription preview limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) apply even when a general OpenAI API example uses more controls. See the [setup and transport guide](README.md) for installation and saved-profile configuration.

## Local endpoints

Use the connector's loopback bearer credential. Keep the subscription token in the protected provider store. The listener accepts authenticated model discovery at `GET /v1/models` and inference at `POST /v1/responses`. Authentication, catalog access, model availability and request validation occur before inference. The account controls eligibility. Model discovery projects IDs, names, reasoning levels, defaults, input modalities and context windows when available. A host may show fewer fields.

The connector always requests streaming HTTP inference upstream with `store: false`, or the equivalent `response.create` frame over WebSocket. A nonstreaming local caller receives a completed JSON response. A streaming caller may see provisional text before the authoritative result. Require `response.completed` with completed status. A broken connection, `response.failed`, an incomplete result or the end of the stream alone cannot establish success. A failure after the first delta is reported in the stream even though the HTTP headers have already been sent.

## Reading a response

The connector translates the [Responses event stream](https://developers.openai.com/api/reference/resources/responses/streaming-events/) for MultiHog. Incoming fields and outbound request options have separate rules. A provider can report metadata such as usage, service tier, moderation or cache information even when a subscription client cannot request those options. The connector reads the fields it needs and returns a limited game-facing result. It does not copy the original prompt, provider headers or arbitrary metadata into diagnostics.

An assistant message may carry a `phase`. The native game needs the final answer. Some clients concatenate every assistant message in the completed result, so withholding only the live commentary deltas is insufficient. Check the delivered text in both streaming and nonstreaming modes. An explicit `final_answer` announcement allows live display. Without an announcement, or with a null or missing phase, the connector buffers the text until the completed items identify what belongs in the answer. This can delay display on some models. If the stream breaks first, it discards the buffered text. A progress update alone cannot complete a native game turn.

On a WebSocket, connection information can arrive before a response is assigned to a stream. `codex.response.metadata`, `codex.rate_limits` and `responsesapi.websocket_timing` carry information about the connection or service. They cannot supply text, authorize a tool or mark a turn as complete. Reported transport is available in the local `X-STCS-Transport-Used` header on successful inference. The requested policy alone cannot prove which transport was used.

The host executes only tools declared for the request. A newly recognized field cannot add a game action, change the selected tool or authorize access to a file. A subscription response can contain data the game has no handler for. An unsupported action must produce an explicit failure before the host is given an actionable result. A function or custom tool needs a matching `call_id`. The separate item `id` can be omitted. When two tools have the same name, the resolved namespace must agree across the announcement, completed item and final response. See the [SDK response types](https://github.com/openai/openai-node/blob/master/src/resources/responses/responses.ts) for the broader API surface.

## Request modes

The optional local header `X-STCS-Responses-Mode` selects how to handle fields. It is independent of `X-STCS-Transport`.

- `compat` is the stock MultiHog default. Known unsupported sampling and output controls are omitted and named in the local response header `X-STCS-Unsupported-Fields`. A caller that requires a hard output limit should choose a provider that implements one.
- `strict` rejects unsupported controls before contacting the provider.
- `advanced` uses strict validation and adds direct tool namespaces, custom tools and developer-supplied `additional_tools`. This mode is for an authenticated caller that understands these results. The game can only act on tools it knows how to handle.

Use array input, instructions or developer messages, an account model ID and model-appropriate reasoning effort. The bridge supports reasoning summary requests, structured text formats and verbosity, prompt cache keys, parallel tool selection, allowed tool choices and supported text, image and file inputs. It does not upload files. Never send a private link or content to a provider unless that transfer is intended.

When available for the selected model and account, [web search](https://developers.openai.com/api/docs/guides/tools-web-search/) can include `web_search_call.action.sources` for source URLs and `web_search_call.results` for text and image metadata. The connector validates returned records without fetching the links. Model availability, source quality, policy and billing belong to the service. Tests use synthetic web results.

## Tool history and continuation

The host owns tool execution. The connector translates the game's local functions to a namespace and checks returned calls against the definitions. When native history is reconstructed, an authenticated marker links the account and model, earlier input, response text and ordered calls to the signed round. Encrypted reasoning stays opaque. Replacing the tool name, its arguments or the underlying context invalidates the continuation. The stock Lorebook text-action path is accepted only for an action matching the signed assistant text and the expected output. Keep the replay credential private and separate from the listener key.

A trusted Node session can use a completed response on the same socket as a predecessor. It can submit only the new input, including a matching tool output. The local listener rejects a client-supplied predecessor. The ordinary profile route has no reliable conversation binding, so it sends the complete request. The [WebSocket guide](https://developers.openai.com/api/docs/guides/websocket-mode/) describes the service's connection lifetime and named streams. A connection failure after possible dispatch requires explicit reconciliation, even when no output arrived.

## Limits and evidence

The external Windows provider supplies sign-in, token refresh, protected account storage and sign-out. Other hosted tools, arbitrary remote endpoints and unrelated API-key features are outside this subscription route. Profile headers select transport and validation only. No automatic tool execution, retry after an uncertain send or live provider qualification is implied. Recheck supported fields, session behavior and the pinned host dispatcher when upgrading.

## Test coverage

Run the installer tests with a pinned external provider and native host. The following fixtures use synthetic data.

| Check | Evidence in `connector/tests` |
| --- | --- |
| Saved transport selection, native errors after provisional text, native tool requests and complete replies | `native-dispatch.test.mjs` |
| Account model discovery, subscription errors, input and output support, strict and compatible controls | `subscription-multihog-bridge.test.mjs` |
| Full input, pre-dispatch HTTP fallback, interrupted delivery and no duplicate generation | `transport.test.mjs` |
| Named streams, connection ownership, custom and ordinary tools, duplicate outputs and refusal | `session.test.mjs` |
| Published response error codes and sensitive field filtering | `response-errors.test.mjs` |
| Connector launch configuration | `subscription-multihog-launch.test.mjs` |

The session checks use the tool definitions offered on the original request. A new request cannot retroactively authorize a tool. Only an explicit warmup may return an empty completion. A requested tool result must correspond to one prior call and can appear only once in a continuation.

## Handling errors

For an HTTP error, read `error.status`, `error.code`, `error.stage` and `error.message`. After streaming begins, inspect `response.failed` and its `response.error` even on HTTP 200. Discard provisional text on failure. For `response.incomplete`, a recognized cause distinguishes `max_output_tokens` from `content_filter`. On a WebSocket, `outcome_unknown` identifies where the connection or frame processing failed after submission. Check the result before retrying. The message includes the diagnostic label because some host paths preserve only the message. Depending on where the failure occurred, the error may include `transport`, `cause`, `field` or a recognized provider `param`. Unknown names are treated as untrusted input. No diagnostic needs the original provider body, authorization header, chat text, image, tool arguments or account identifier.

| Failure location | What to check |
| --- | --- |
| Local authentication or routing | Confirm the saved Custom profile key, loopback port and endpoint. A local rejection happens before provider dispatch. |
| Request body, headers or validation | Verify the request format, transport policy and relevant field. No provider inference has started. |
| Account, model discovery or selection | Check sign-in, model availability and the selected reasoning effort. A credential rejection from OpenAI may require reconnecting the account. |
| Provider dispatch | Check the reported status and plan limits. A socket interruption after dispatch leaves the outcome uncertain. |
| Stream, output or terminal validation | Check the reported event or field. Missing completion, refusal, an incomplete response and contradictory records do not produce a usable answer. |
| Continuity or delivery | Check the saved turn before retrying. The provider may have finished even if the local caller received no answer. |

The [subscription error guide](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery) describes provider-specific recovery. Reconcile an uncertain turn before deciding to resend. Never paste unsanitized requests or provider errors into a support issue.

## Managed installation

The connector's own settings workspace uses authenticated JSON POST requests on `/api/plugins/codex-connect/v1/control` with the host CSRF token. Native role assignments use the host's role definitions, versioned saved profiles and global configuration revision. New assignments leave provider presets alone. A stale revision requires review. Account selection is scoped to the authenticated user's physical data directory. Local port and key material stays separate for each account. An installation without an approved provider can serve setup instructions.

The diagnostic view uses aggregate counts and a last-request summary. It does not store request or reply text. Inputs and outputs are counted only when both are reported. Cached and reasoning counts depend on available detail fields. The elapsed time starts on the local listener. A completed response can omit its reasoning level. The selected effort on a request does not prove a particular amount of internal computation.

The offline management suite covers role-specific effort, native profile recovery, secrets and startup. The dispatcher suite sends independent inputs through the same listener concurrently. These synthetic tests do not measure the live model's context capacity.

# Optional gameplay plugins (API v1)

A trusted server plugin can offer one or more gameplay operations. MultiHog selects one plugin per turn and remains responsible for validation, rolling, saving and publishing. This interface is separate from narrator recall.

## Operator setup

Install a reviewed package using the normal server plugin loader. The plugin must initialize successfully and have a unique plugin ID. Set `enableServerPlugins: true` and `gameplayPlugin: example` in the server configuration, replacing `example` with its ID. Restart the server. For reproducible upgrades, keep the files immutable during a process lifetime. Review automatic plugin updates before enabling them.

**Trust and cost.** A server plugin runs with the privileges of the server process. Review its code and dependencies first. A scene plugin can initiate additional model requests, including character details, through the configured provider. A lore repair can also consume a request. Account for provider privacy and usage costs. The hook interface itself has no external service dependency.

The default is an empty ID. Empty selection, missing plugins and incompatible declarations leave **new turns** on their native path. The browser cannot select a plugin. Every new turn that selects a provider saves the ID, major version, revision, code digest and offered groups with the queued snapshot. The server finishes loading plugins before polling saved jobs. A group omitted from the declaration follows its usual native path.

**Recovery.** Keep the original package available until its jobs finish. A changed setting can select a different package for new turns. An existing turn resolves only its recorded ID and implementation. If a required implementation is unavailable, restore the matching package and retry the failed job through normal recovery, or cancel the turn. Never edit a saved pin or substitute a new implementation mid-turn.

## Plugin exports

This single-file ES module registers a ruling hook that keeps every native roll. Save it as `plugins/example.mjs` and use the ID `example` above. The hook can inspect the skill lines without changing the result.

```js
export const info = { id: 'example', name: 'Example', description: 'Keep native rulings' };
export async function init() {}

export const gameplayV1 = {
    version: 1,
    revision: '1',
    groups: {
        ruling: {
            prepare({ tool, preparedArgs, actors }) {
                // Return null to keep the native ruling.
                return null;
            },
        },
    },
};
```

List every local gameplay dependency in `gameplayV1.files`, using relative JS or JSON filenames within the plugin directory. The loader hashes the entry and declared files. Bump the revision if any other dependency or setting changes behavior. This is a compatibility check for trusted server code. It provides no sandbox, signature verification or dependency discovery. Unknown groups, unknown major versions and incomplete groups decline the whole declaration.

## Operations

- **prompt.project** runs synchronously on selected assistant history before token accounting, on default choice examples and on a newly authored choice block. Each invocation gets a stage (`history`, `examples`, `choice`) and text. Examples and choices also receive actor labels and skill lines. The second argument exposes the native choice stripper. Return a string or null. Returning a string for history takes responsibility for the history pass, including preserved literals. History projection runs only when the native choice contribution is active in the user message. The native history opt-out and custom example settings still apply. Persisted chat, player input and tool results stay untouched.
- **ruling.prepare** receives stock normalized dice arguments and skill facts. A null result keeps the existing ruling. The only proposal is `{ formula }`. Dice terms, actor, action, comparison and target remain under host control. Existing receipts take precedence on replay. The host records the original request identity when an adjustment occurs. Native validation and rolling still follow.
- **npcScene.plan / open** handle planning and execution separately. Decline at planning to retain native behavior. A planner may defer the ending of a speaking scene. MultiHog validates its tool shape, ordered speakers, dependency graph and terminal fields. A session uses scoped callbacks for writer dependencies, conclusion requests, checkpoint reads and writes, and native rolls. Only the final verified result is eligible for normal publication. Aborting or losing the job lease prevents a stale commit. A provider response lost before a durable checkpoint can require generation again.
- **lore.describe / prepare** use the current catalog and operation schema. Return guidance and propose scoped operations through the supplied validation and preparation callbacks. MultiHog retains native revision checks and persistence. World import and cleanup keep their existing paths.
- **map.prepare** receives native map proposals and evidence for the current assistant message. Corrections are subject to the existing map transaction and revision checks. An automatic occupancy pass can supply an empty operation list so evidence for a missed change can still be examined. A decline keeps the original result. Exit and intended-entry passes cannot infer a transfer. Manual map editing remains native.

For counted choices in a deferred ending, the session receives optional `context.choiceFacts` from the frozen turn. It contains selected sheet rows and player-visible observations near the last known position. Treat missing facts as unknown and give later scene events precedence. Keep this context out of individual writers and witness requests.

The Prompt Library shows the two fixed Lorebook repair instructions. A repair must finish successfully with one tool call before the host can validate and commit the result. Checkpointed witness outcomes must pass the same publication checks as actor text.

## Return values and recovery

Keep the implementation stateless between calls. Only data stored by the host survives worker replacement. The objects passed to a handler are scoped to its operation. Treat them as read-only. Callback functions such as `prepare` and `rollOnce` belong to the current job and cannot be saved for later use.

| Group | Expected result |
| --- | --- |
| prompt | A string, or null to decline. When taking over history filtering, process all eligible rows consistently. A string claims the history pass for this prompt. |
| ruling | Null, or exactly `{ formula }` with the same dice terms. No DC, acting character or outcome overrides. |
| npcScene | A plan exposes `tool`, `instruction` and `normalize`. An open session supplies `writerInstruction`, `validateWriterReply`, `dependencies` and `finish`. |
| lore | Guidance from `describe`. The asynchronous `prepare` must pass the candidate through the native preparation callback exactly once. Return `{ status: 'ready', commit, prepared }` with the unchanged commit and callback result, or supply diagnostics on failure. |
| map | Return `{ status: 'native' }` to defer, `{ status: 'ready', transaction }` to propose a replacement, or `{ status: 'needs-correction', diagnostics }` to request correction within the existing attempt limit. |

The NPC session returns `{ segments, conclusion }` from `finish`. Keep segment order, narrative text, speaker IDs and stored public replies intact. Include `text` in the conclusion. When a native choice count is present, return `choices` as an ordered array of plain strings, one per slot. Numbering is optional. MultiHog checks any supplied numbers and renders the buttons. Supply `ending` only for a native location/time footer.

## How a scene runs

1. For an eligible append or reply, the host looks up present NPC candidates. No candidates, a declined plan or choices without a native button count keep ordinary narration. Combat, batch generation, travel follow-ups and reply prefills bypass this handoff. Disabling choices still permits scenes.
2. In `plan`, use `native.buildNpcSceneTool(candidates, { ending })` with `['segments']` required. Provide an instruction and a normalizer matching `native.normalizeNpcScenePlan`. The narrator must submit a single terminal scene tool call without accompanying prose. A narration-only plan carries its own ending. A speaking plan defers the ending and assigns each speaker visible narration IDs and earlier speakers it depends on.
3. In `open`, provide the writer instruction and a validator that returns the accepted text unchanged. The host dispatches writers in order. Each sees its own actor and sheet excerpt, visible narration and declared predecessors. Return the exact public words of those predecessors from `dependencies(index, responses)`, keyed by actor ID as `{ [id]: { text } }`. A private attempt is excluded. A recorded public witness outcome is included. If the writer requests a check, put one `<attempt>…</attempt>` on a separate final line after the public text. Inline or repeated attempt markers and markers in public outcomes are invalid.
4. Use `generate(messages)` for additional scene requests. Use `once(key, input, execute)` for a decision or outcome that must survive a retry. Keys are `witness:<npcKey>:decision`, `witness:<npcKey>:outcome`, `ending:decision` and `ending:outcome`. Reuse requires matching input. A terminal result wraps the conclusion as `{ text: conclusion }`. A witness outcome wraps plain public text. A decision can instead supply `checks`. Where enabled, `rollOnce` records a native check for a planned speaker's attempt.
5. Return the completed result from `finish(responses)`. MultiHog validates the rows, checks for an extra rendered menu and passes one reply to the normal publication path. A counted ending requires a complete set of choices. A malformed ending fails before its terminal checkpoint. Retry can reuse completed speakers, witness results and rolls. If the earlier rows already form a menu, `NPC_SCENE_PRIOR_CHOICES` indicates that retrying the ending alone cannot resolve it.

Scene records share the existing narrator tool receipt storage and its limits. The browser's prompt inspector and subsequent narrator rounds omit those internal receipts. This does not encrypt them in storage or hide requests from the model provider. Changes to the source participants or their sheet excerpts invalidate a saved plan. Cancel a conflicting turn rather than applying old speaker text to a new scene. A package change can also prevent resume as described above.

See [the two-speaker test](../tests/gameplay-turn.test.js) for the handoff, a failed ending and recovery after reopening the database. [Operation tests](../tests/gameplay-operations.test.js) exercise the lore and map callbacks.

## Maintainer checks

Exercise the server plugin loader, queue and recovery against the exact package on each host upgrade. Check missing, unselected and selected modes. From the repository root, run the host tests below and the plugin's own integration tests.

```sh
npm --prefix tests run test:unit -- --runInBand --runTestsByPath gameplay-provider.test.js gameplay-turn.test.js gameplay-operations.test.js prompt-inspection.test.js narrator-recall.test.js
```

Verify the prepared model input and saved result independently. A successful import alone does not prove that a new host version still calls the operations.

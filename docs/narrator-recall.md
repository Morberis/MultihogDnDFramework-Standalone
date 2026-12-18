# Narrator recall for server plugins

A campaign can refer back to a detail from many turns ago. A server plugin can look up
that detail on Send and return a short passage for the Narrator. The same callback works
with a local journal, a full-text index or a remote search service. The plugin owns search,
storage and any credentials. Multihog assembles the prompt and saves the turn.

## Enable one provider

Install a trusted server plugin and set its `info.id` in `config.yaml`, then restart the server.

```yaml
enableServerPlugins: true
narratorRecallPlugin: archive
narratorRecallMaxTokens: 1024
```

An empty ID (the default) disables recall. A missing plugin or export leaves Send unchanged.
Only the selected plugin receives this callback. The setting applies to all users of this
server. A plugin can opt out per chat by returning `null`. Server plugins are trusted
in-process code. Review how a plugin stores and shares chat text before enabling it.
The hook itself makes no network requests.

## Configure lookup limits

These settings are optional. Omit a setting to use its default. Restart the server
after editing `config.yaml`.

| Setting | Default | What happens at the limit |
| --- | ---: | --- |
| `narratorRecallTimeoutMs` | 2000 | Abort the lookup and continue Send without recall. |
| `narratorRecallMaxTranscriptBytes` | 1048576 | Stop at the first older message that does not fit. If the current input cannot fit, skip the lookup. |
| `narratorRecallMaxBytes` | 262144 | Omit the passage if its raw text or quoted section exceeds the limit. |
| `narratorRecallMaxTokens` | 1024 | Omit the passage if the complete section exceeds the reference token budget. |

Use positive integers. The timer accepts at most 2,147,483,647 milliseconds.
The other settings accept up to 9,007,199,254,740,991 (the largest JavaScript safe
integer). Invalid values fall back independently, with one warning per affected
setting per process. Defaults are starting points. A larger transcript can expose
more history to the selected plugin. Larger passages use more memory and CPU.
A longer timeout can delay the Narrator when retrieval is unavailable.

Byte limits use UTF-8. The `cl100k_base` token count includes the heading and all quote
markers. Raising one limit leaves the others in force. The 3,000-row scan and the
tokenizer workload check still apply.

This allowance applies only to recall. The model's tokenizer and available context can
differ. Leave room for the rest of the prompt, tools and the reply. Including more
history can increase latency and cost or cause the provider to reject the request.

## Plugin example

Add this export alongside the plugin's existing `info` and `init`. The example searches
recent mentions of a treaty, preferring the newest complete passages that fit.
For an external index, scope searches by user and chat and account for edits, deleted
messages and changes to the selected variant.

```js
export function provideNarratorRecall({ currentInput, history, fits }) {
    const topic = /\btreaty\b/i;
    if (!topic.test(currentInput.text)) return null;
    const matches = history.filter(row => topic.test(row.text)).slice(-3);
    let passage = '';
    for (const { text } of matches.reverse()) {
        const candidate = passage ? text + '\n\n' + passage : text;
        if (fits(candidate)) passage = candidate;
    }
    return passage || null;
}
```

The hook runs on a new text message from the player in a character chat. It skips groups, swipes,
continuations and replies without a new player message. The callback receives a plain
object with these fields.

- `userRoot` is the local user directory. Keep it on the server.
- `chatId`, `chatRevision`, `runId`, `ownerKey` and `scenarioId` identify the turn.
  The scenario ID can be null. Copies and branches have their own chat IDs.
- `currentInput` is the saved player message. `history` contains earlier selected messages,
  oldest first. Both use `messageId`, `variantId` (nullable), `ordinal`, `revision`,
  `role` (`user` or `assistant`), `speaker` and `text`. The window scans the newest 3,000
  rows including the current message and keeps whole messages (1 MiB by default) by speaker
  and text. It skips system, hidden, private, tool, summary and level-up messages.
  Narrator text uses the same bench timing and difficulty concealment as the prompt.
- `maxTokens` is the server's reference token limit for this lookup. Call `fits(text)`
  with the complete proposed string, including separators. It returns a boolean
  synchronously using the same formatting and limits as the final check.
- `fitsWithin(text, tokenCap)` checks a smaller plugin budget against the same
  formatted section. The lower of the two token limits wins. A non-positive or
  unsafe integer cap returns `false`. To enforce a per-user budget, check each
  complete proposed passage with this helper before returning it.
- `signal` is an AbortSignal. Pass it to any asynchronous lookup and stop work on abort.

Return the passage as a string, or return `null` when there is no match. The callback
may be asynchronous. Keep it read-only and avoid blocking the event loop.
Multihog stops waiting at the configured deadline (two seconds by default). Errors and empty results leave the prompt unchanged.
Multihog checks the final return independently and skips the whole passage if it exceeds
the token limit. Both the raw return and the quoted section must fit within the configured byte limit. Very long uninterrupted runs of letters, whitespace or symbols can also
block the server while it counts tokens. A separate check estimates their combined
cost before tokenization. If either safeguard rejects a candidate, `fits(text)`
returns `false`. Try fewer whole passages. Neither check changes the configured allowance.
While a lookup is pending, the worker renews its 30-second job lease every 15 seconds.
The lookup timeout does not extend crash recovery. Stop cancels the turn. A late result cannot change the committed prompt.

The passage goes to the configured Narrator model as quoted history before the current input.
Include only text suitable for that model and this user. The passage is retained in the
prompt snapshot and visible in prompt inspection. Narrator retries reuse that snapshot,
even if the budget changes. An interruption before the snapshot commits can run the
lookup again.

# Voyage AI for MultiHog

This server plugin searches a save’s selected history and active text references for relevant narrator context. It includes a management page for model changes, reference searches and remote indexing. It also exports a server-side [Voyage AI client](API.md) for explicit inference, file and batch operations. The management page works without the optional shortcut.

## Management access

Use authenticated MultiHog accounts for remote access and for any server behind a reverse proxy. With accounts disabled, management is intended only for the server owner connecting directly through localhost or a loopback IP. Do not expose an accountless server through a proxy that can conceal the client address. The plugin cannot distinguish such a proxy from a local browser. Everyone allowed to play on an accountless server shares the default user’s game data and recall settings. If those players must be isolated, enable accounts before configuring recall.

## Install or update the independent package

Use the release directory produced by the build, or extract a verified archive outside the game. Use physical paths to MultiHog and an existing user folder with an extensions directory. Use `-` in place of the user folder to omit the shortcut. Check the targets first. Stop the server and back up the user directory before installation or update.

    node install.mjs check "<host>" "<user-folder>"
    node install.mjs install "<host>" "<user-folder>"

The installer checks hashes, refuses unmanaged or locally changed installations and keeps previous versions outside the loaders under `.connector-versions`. Move an older manual install outside the loader first, retaining its data. Apply the host configuration below and restart. Open **Voyage settings** in Extensions or use the direct URL. Removing the shortcut leaves server recall available.

To restore the last managed software version, stop the server, use the same targets and restart. Check data compatibility before restoring software. The installer preserves user settings, references and indexes. Index rollback and provider jobs are independent.

    node install.mjs rollback "<host>" "<user-folder>"

## Development verification

Run `node voyage-connector/verify-install.mjs <package-folder>` against the built folder. For the installed scope and shutdown checks, set `STCS_MULTIHOG_STOCK_ROOT` to an isolated host with this plugin installed. Run `node --test voyage-connector/lorebooks.test.mjs voyage-connector/verify-lore.mjs` from the source root. These checks use temporary accounts and synthetic provider responses. They cover two-batch cancellation, selected lore and image exclusions. They do not require a provider key.

## Build from source

In extras/voyage-recall of a clean MultiHog Git checkout, run the following commands with Node 24 and a fresh output directory.

    npm ci --ignore-scripts
    npm test
    npm run build

The complete package is written to release/. The following instructions describe the server-only alternative.

For a server-only build, run `node voyage-connector/build.mjs`. Place the resulting `release/voyage-recall` directory under MultiHog's `plugins` directory. The bundle contains the server entry, management page, local JavaScript and CSS, license, third-party notices and two guides. Keep these eight files together. The build expects a new directory and prints a digest for each file.

## Host configuration

MultiHog 2026.12.280 supplies the [narrator recall interface](https://github.com/MultihogAurelius/MultihogDnDFramework-Standalone/blob/main/docs/narrator-recall.md). A server without this interface cannot request memories on Send.

Set these host settings and restart the server.

```yaml
enableServerPlugins: true
narratorRecallPlugin: voyage-recall
```

MultiHog selects one recall provider at a time. Record any previous selection before enabling Voyage. Restoring the previous setting and restarting switches back without deleting saved indexes. On 2026.12.280, the host defaults to a 2,000 ms timeout and a 1,024-token allowance. Configure narratorRecallTimeoutMs and narratorRecallMaxTokens in config.yaml if needed. A host timeout lets Send continue without the lookup.

## Configure recall

Sign in to MultiHog and open `/api/plugins/voyage-recall/manage` on the same server. The page uses your host session and CSRF token. It works independently of the main chat UI. Require HTTPS across a network and restrict access to the user data directory. Its settings file contains the API key in plaintext with owner-only permissions requested where supported.

1. Decide which saves should stay private. Installing the plugin alone does not activate recall. Saving a Voyage key enables automatic recall for every eligible existing and future save for that user by default. To exclude an identified save before setup, choose the save, set its mode to **Off** and save that choice before adding the key. You can also exclude saves by chat ID as described below. With the Voyage shortcut installed, the server can identify the exact active native save on open and after settings changes; a normal message is not required first. It records the latest observed binding and enabled saves locally. This is a list of identified saves, never an enumeration of the host database.
   If recall is enabled for the active save, the shortcut asks the server to prepare selected history in the background on startup, chat load and committed-message events. The server verifies that exact chat, owner and scenario against native state before sending history for document embeddings. It does not create a search query. If indexing is still in progress when you send, recall can use completed verified groups and resume the rest later. Saving a key or changing recall settings also alerts open game tabs when browser storage is available. With storage restricted, reopening the save triggers preparation. Without the shortcut, the server can still retrieve on Send.
2. Read `GET /api/plugins/voyage-recall/v1/settings`. Verify the returned `lastSeen` belongs to the intended save, especially if more than one tab is active. It includes `chatId`, `ownerKey` and `scenarioId` (possibly null). The response also includes `revision`, `hasKey`, `models`, `rerankModels` and the identified saves and their modes in `saves`, along with `options`, `defaultRecall` and `disabledChatIds`. It never returns the key.
3. Send a JSON POST to the same path using the current revision. An example for a trusted client holding the current settings and a user-supplied key follows.

```js
const change = {
    revision: settings.revision,
    key: enteredKey,
    options: { model: 'voyage-context-4', memoryBudget: 1024, rerankModel: 'rerank-3-lite' },
};
```

Omit `key` to keep the current credential. Use the latest revision for every update.

- Send `{ revision, disable: chatId }` to exclude a save. The exclusion survives disconnect, key rotation and restart. Exclusions may be set before the first key is saved.
- Send `{ revision, enable: { ...settings.lastSeen, ...settings.options } }` to re-enable the verified current save and pin its owner, scenario, initial model and budget. Existing indexes use the active model shown in the workspace. Check `lastSeen` before applying it. Change the nested options to use a different budget or enable reranking.
- Send `{ revision, defaultRecall: false }` to allow only explicit overrides, or `{ revision, defaultRecall: true }` to restore default-on behavior with existing exclusions. An older grant-only settings file cannot distinguish missing grants from prior opt-outs. It stays in explicit-only mode until migrated with this setting.
- Send `{ revision, key: null }` to disconnect completely. This stops all recall while preserving preferences. The returned `defaultRecall` is false while disconnected.

A 409 means another edit won. Read the current settings before retrying. A 400 means the edit is invalid. Authentication errors and unavailable settings never grant access.

## Presets and save preferences

**Test connection** sends one fixed synthetic query to Voyage with the saved key. It uses voyage-4 and can incur a charge. It does not send game content. A stored key alone does not prove provider access.

| Preset | History model | Requested allowance | Reranking |
| --- | --- | --- | --- |
| Economy | voyage-context-4 | 400 tokens | Off |
| Balanced | voyage-context-4 | 1,024 tokens | rerank-3-lite |
| High Recall | voyage-context-4 | 4,000 tokens | rerank-3 |
| Custom | Chosen history model | 100–4,000 tokens | Chosen model or Off |

**Export saved preferences** downloads the current account defaults and configured rates. The file omits credentials, drafts, save identities, overrides and memories. Keep a separate protected backup to recover the full installation.

**Inherit** follows the account preference. **Off** excludes a save. **Custom** pins its model, allowance and reranker. Changing a preference does not convert stored vectors. Check the active index separately. For the settings API use `{revision, setSave: {chatId, ownerKey, scenarioId, mode}}` with mode `inherit` or `off`. For `custom`, add `options` inside `setSave`. An existing grant with another owner or scenario cannot be rebound this way. Verify the save before clearing an obsolete grant with the explicit disable action.

## Manage one save

Select an identified save deliberately. Check the chat ID, owner and scenario before importing anything. The plugin has no automatic file import. Book search requires separate selection for this save. Import text you want to make searchable. Adding a document or image stores it locally. Build the corresponding index to include new or edited records in searches. For text you can choose an immediate build or submit a batch. Indexing images sends their contents to Voyage, including any embedded metadata. Settings changes are revision checked. The authenticated workspace API is `POST /api/plugins/voyage-recall/v1/workspace`. Each request includes `binding`, the settings `revision`, and `action`. Use `view` first to get current versions.

| Layer | Default for a new configuration | What it can contribute |
| --- | --- | --- |
| Selected conversation | `voyage-context-4` | Earlier committed, narrator-visible events |
| Text library | `voyage-4` | Active lore, characters, locations, items, abilities and other references |
| Reranking | `rerank-3-lite` | A new order of the same verified passages |
| Visual library | `voyage-multimodal-3.5` | Explicit searches only, outside ordinary Send |

Existing saved settings, including reranking Off, remain intact. Older model names do not guarantee continued provider availability.

**Search.** Short or referential queries retain the player's text and append up to two labelled recent speaker excerpts. Recent messages are excluded from historical candidates. No additional language model is involved. The plugin searches the two text layers concurrently when both exist. An active reference can also be used before the chat has accumulated history. The plugin alternates ranks, removes duplicates, then optionally reranks up to twelve passages. A provider fault, invalid permutation or missed rerank deadline keeps the initial ordering. Cancelled or revoked requests cannot publish a fallback. The final fit uses the host's measured allowance for the whole contribution, including separators. The host renders it as quoted historical context. Treat references as evidence only.

**Chat memories.** In History, expand **Inspect chat passages** to review the last connector lookup and current comparison. Choose **Prioritize** to favor a relevant passage before the 12-result shortlist and after reranking, or **Exclude** to omit it from subsequent recall results and reranking requests. Neither choice changes the transcript, normal context, local embeddings or what is sent for indexing. Other messages with identical wording can still qualify. The host determines what fits in the final prompt.

Choices stay local to this save and exact message version, variant and passage. After a change to the selected history, use Send to refresh the index. Older indexes without passage identities acquire them on the next eligible Send. **Undo** also works for unmatched choices and when disconnected. Concurrent changes discard stale results without retrying the request. Earlier plugin versions ignore these choices.

**Compare.** Run the same question with Off, `rerank-3-lite` and `rerank-3`. Check the initial order, reranked order, fit preview and timing. The comparison uses cached older history and the current library. The preview uses a conservative UTF-8 byte allowance because only Send exposes the host tokenizer. An explicit comparison can send text to Voyage and incur charges. Timing and reported usage describe that request, not a general quality ranking. Check [current model pricing](https://docs.voyageai.com/docs/pricing).

**Change a model.** The settings default applies when a conversation index is created. To move an existing index, use its own rebuild control. Text and conversation embeddings have different contracts. Move general text from `voyage-3` to `voyage-4`, and conversation history from `voyage-context-3` to `voyage-context-4`. Equal vector lengths alone do not imply compatibility. A rebuild sends the selected layer's source data for re-embedding. Confirm the transfer, especially for images. Ordinary Send never starts a model migration. A background rebuild continues while the page is closed. Refresh to see progress. A server restart requires an explicit resume or a new build. If the source changed, refresh and rebuild from the latest version. Keep the current generation active until verification and publication succeed. Rollback restores an earlier model without rolling back the story.

**Remote work.** Start a batch only when you intend to upload a snapshot of the save's text library. Refresh the job and apply its output after completion. The plugin checks identity, rows and source version before publication. The file and job controls are scoped to the selected save and credential. If a local apply is interrupted, refresh that job. The connector checks the publication record stored with the index. An applied result stays applied even after later edits. If the original source is unchanged and the write never reached disk, choose Apply again. An edited source requires a new batch. A rejected cancellation may be retried explicitly. If the provider might already have accepted it, check job status instead. Removing a key does not delete provider files or cancel provider work. Check and clean up remote data before disconnecting. If a submission outcome is uncertain, reconcile it before starting another paid job. See [Voyage batch processing](https://docs.voyageai.com/docs/batch-inference).

**Recovery.** Back up the entire per-user `.multihog-voyage` folder while quiescent before installing an upgrade. Local state includes credentials, selected text, reference data and derived indexes. Protect it like the underlying save. Keep only one server process per data root. A local rebuild uses a staged replacement, with the previous generation available for recovery. A failed or interrupted operation can leave a checkpoint. Check the active model and last completed group before resuming. To remove the plugin, select a different provider or clear the provider setting, stop the server, remove the plugin directory and restart. Retain the data folder if you may reinstall.

## Optional lorebook search

MultiHog remains in charge of local lore and activation. No book is selected by default. Use this optional search to look for related passages when wording differs. No improvement in ordinary turn quality has been established. For the lowest cost and least disclosure, leave books unselected.

Preview books and counts for the selected save. Confirm only the books whose active, visible lore titles and text may go to Voyage. Selection starts indexing with voyage-4. Send checks changes and reuses matching vectors. Native lorebooks stay untouched. The local index stores content fingerprints and vectors. Search rereads current source text. Send suppresses identified entries already active in native routing. Manual comparison can still show these. A changed scope, partial projection or unverifiable binding prevents stale entries from being used. Deselecting a book withdraws it from future lookups but cannot retract previous requests.

Use the workspace `lore.select` action with the current lore `version` and explicit `bookIds`. An empty array removes selection. The separate text and visual libraries support local inspection, export and clearing a derived index without a provider request. Clearing an index leaves source records intact. **Export selected index** includes the private sources for that layer, even excluded sources, and matched active vectors. API clients using `text.export` or `visual.export` receive sources only unless they explicitly set `includeIndex: true`. Protect these downloads as carefully as the game data.

An excluded image stays local during a rebuild. Exclusion removes the matching vector from the active and rollback indexes. Include the image and rebuild to search it again. Earlier software lacks this exclusion control. Before starting a visual rebuild on older software, check which images are stored there.

## Check the last lookup

After a turn, read the authenticated settings endpoint again. Match `lastSeen` to the save you are checking. `lastRecall` contains a short `message`, a stable `code` and a `status`.

| Status | Meaning |
| --- | --- |
| `pending` | Retrieval has started. |
| `success` | The connector returned a contribution to the host. This does not prove how a model used it. |
| `empty` | The save has too little eligible history or the search found no matching passage. |
| `degraded` | The plugin preserved usable candidates. Check the message for the unavailable search or reranking step. |
| `skipped` | Recall was disabled, cancelled or ineligible. |
| `failed` | Check the suggested action. A rejected key, missing access, quota, timeout, malformed return and connection failure have distinct codes. |

A lookup failure contributes no text and leaves ordinary Send available. The account summary shows the newest lookup. Each save can show its latest returned passages separately. The host may omit or trim a contribution. An older result cannot replace it after another lookup starts. The field is `null` at startup and after a settings edit. The summary is transient and excludes provider bodies, chat text and credentials. The selected save’s inspector may show private passages. Comparison uses the typed query. Explicitly including recent context adds that text to the search. Preview cannot predict the final host token budget. Settings request failures return an HTTP error, a code in `error` and an actionable `message`. No game content is added for a diagnostic.

The standalone plugin’s authenticated `POST /api/plugins/voyage-recall/v1/warm` accepts only `{ chatId }`. It resolves the signed-in user's current native character save and effective recall grant on the server. A different active chat, owner, scenario, selected variant, settings revision or history revision cancels stale preparation. The endpoint reports completion or partial preparation without exposing message text.

Inspect lastSeen and lastRecall in GET /api/plugins/voyage-recall/v1/settings under your own signed-in session. Check the selected provider and host deadline if no passage appears.

## Usage

Core account and save settings retain the previous release's format. The plugin derives the preset name from the saved model, allowance and reranker. Keep the local `pricing.json` with `settings.json` in a protected backup. A pricing warning means the saved rates need review. A failed rate update leaves other settings available and the browser keeps the unsaved rates for correction.

The selected save reports measured operations. Token totals can be partial. Add your own USD rates per million reported tokens to estimate costs. Missing prices or usage do not establish zero cost. Verify storage, batch charges and account balances with the provider.

## What leaves the server

Opening an eligible save with recall enabled and the shortcut installed can send committed history to Voyage before your next Send. The shortcut supplies only a chat ID to the local server. It never submits the typed draft. The server verifies the current account, save and selected transcript. Preparation sends eligible portions of that history for embedding, with no search query and no automatic lorebook indexing. The next Send can reuse current groups and only fill gaps. The 2,999-row preparation window reserves a position for the upcoming player message and omits two recent committed rows. Send omits three including the new player message. The host’s byte limit can narrow the transcript further.

A configured user can retrieve each eligible save's own prior events unless excluded. Explicit overrides must match the chat owner and scenario. The plugin embeds eligible committed passages and the current query. It uses the host's selected transcript, excludes the latest three rows as historical candidates and may include recent excerpts in the search query, and reuses unchanged vectors. Earlier alternative replies, other saves, and unrelated settings are outside that projection. Optional reranking sends the query and eligible candidates to Voyage to change their order. Returned indices can select only the supplied passages. Files, batches and multimodal inputs require separate explicit calls. A provider can charge for each request.

The contextual cache supports `voyage-context-4` and `voyage-context-3` using 1,024-dimensional floats. The local allowance is 100–4,000 tokens per save, further limited by MultiHog's own recall budget, bytes and deadline. Unsupported, expired, disabled or mismatched recall contributes nothing. A failed history lookup contributes no history. Changes during a lookup suppress stale output. Data already sent cannot be recalled. Disabling leaves existing local caches intact under the authenticated user's `.multihog-voyage` directory. Keep separate user roots for independent servers.

Automatic history preparation and Send share four embedding requests per plugin process. At most three can be used for preparation. Queued Send requests go first. Manual index maintenance is separate. If history retrieval times out or the history provider is unavailable, an already completed independent reference search may still supply verified passages before the host deadline. This requires the same active save, current source, settings and authorization. Cancellation suppresses the result.

## Verify offline

For a new installation on an existing save, set `MULTIHOG_HOST_ROOT` to the isolated host source. Run `node voyage-connector/verify-warm.mjs <packaged-plugin-index.mjs> 720` and repeat with 96 and 3010. This test uses temporary source links and real host repositories with synthetic saves, offline responses and a captured prompt snapshot callback. It checks reuse across the subsequent Send and excludes private, hidden and tool messages, suggestions, local lore and an earlier chat.

Run `npm test` and `node voyage-connector/verify.mjs <host-root> release/plugins/voyage-recall`. Run each host in a separate process. Optionally set `VOYAGE_PLAYWRIGHT_ENTRY` to a local Playwright module file and `VOYAGE_CHROMIUM_PATH` to a Chromium executable to include a headless browser check. The check loads the built package with MultiHog's plugin loader, uses the real recall snapshot code and a temporary database, and replaces the external provider with synthetic embeddings. It supplies a fixture user in place of login middleware. It does not exercise a paid account, browser login, or provider quotas.

The [Voyage API reference](https://docs.voyageai.com/llms.txt) describes model availability and additional client operations. The project license covers this implementation.

# Map Evolution delivery plan — transit and siege

**Status — proposed experiments, December 2026.** Start with one raiding party, one road and one defended village. The first milestone ends when the same group can leave, arrive, confront a defense and carry consequences home. Then exercise the same transfer through a hosted gateway. Keep the rest of the world small enough to inspect every decision.

This plan takes precedence over the [preliminary transit proposal](cross-map-transit-spec.md) for implementation order and geography. Reuse the [current world map](Multihog%20location%20tiers%20and%20world%20maps.md). No new lorebook routes, map tiers or parallel world store.

## What we need to learn first

Can a player fortify a gate, leave the village and return to discover what the raiders actually did about it? Can we follow the evidence from the original defense through the attackers' decision to the next Narrator prompt?

“Siege” describes the test situation. The model decides whether to wait, negotiate, attack, turn back or try something else. Code owns identity, custody, valid connections, time, atomic writes and fair rolls. A group reaching the gate has gained no automatic right to enter, knowledge of the defenders' secrets or guaranteed victory.

## One reusable Testing Ground fixture

| Place | Seed | What it tests |
|---|---|---|
| Stronghold | 16 residents and a distinct group of 8 goblin raiders carrying a marked satchel. Their provisions are running low and they know about the village granary. | An existing group leaves for a reason. Its cargo, purpose and identity survive the trip. |
| Village | A road approach outside the north gate, a granary, militia and a chapel. Make the gate visibly barricaded in the siege variant. | Arrival, local response and the difference between reaching a defense and passing it. |
| Hosted undercroft | A known group of undead below the chapel and an existing hosted gateway to the chapel area. | A child map can affect its parent and a change upstairs can affect the next decision downstairs. |

Use an existing T2 route (`scope.value.spatial.routes[]`) between the first two sites. Routes store `{ id, from, to, name, distance, known, learned }` in **km** (straight-line bearing and distance come from `world.sites[id]` coordinates via `relativePosition`), and `route.known` / `route.learned` plus `site.state` / `site.learned` are **player discovery state**, not NPC knowledge. Optional local entrance hints (`fromAreaId` / `toAreaId`) live directly on `scope.value.spatial.routes[]` (validated only when set, falling back to `areas[0]`). For deterministic tests seed an 18 km road, departure at 08:00 and a six-hour journey (`travel_minutes: 360`), and set `toAreaId` to the village's `north-gate-approach` explicitly. These numbers belong to the fixture.

Keep the undercroft quiet until the road case works. Starting with an existing raiding party lets us test identity before introducing group splitting, merging or recruitment.

## Slice 1 architecture decisions

These contracts govern the Stronghold ↔ Village milestone before broader campaign use:

- **Decoupled single-shot departure vs. arrival (no `inspect_location` on overland departure):** Keep [map-evolution-executor.js](../src/multihog/map-evolution-executor.js) single-shot for Slice 1. Add one `DEPART_ASSET` operation naming `asset_id`, `route_id`, `to_site`, `travel_minutes`, `cause`, `purpose`, and `thread_status`. Departing raiders do not inspect the destination's live map.
- **Model-chosen `travel_minutes`:** Do not hardcode pace enums (`foot` / `mounted` / `forced`). The model infers `travel_minutes` from `distance` (km), route/destination context, and the group's circumstances; code enforces only plumbing bounds (`Number.isSafeInteger(travel_minutes)` with `1 <= travel_minutes <= 525600` for overland routes; `>= 0` later for hosted gateways). Deterministic fixtures pass `360` directly for the 18 km / 6-hour road.
- **End-of-window departure and two-phase tick execution:** `departedAt = currentMinutes`, so for overland routes `arrivesAt = currentMinutes + travel_minutes > currentMinutes` always (a newly created overland journey cannot arrive in the same tick). Each tick runs:
  1. **Phase 1 — Land due arrivals (pure code, no LLM):** Select `in_transit` journeys with `arrivesAt <= currentMinutes`, ordered by `(arrivesAt ASC, journeyId ASC)`. When multiple journeys arrive at the *same* site at *different* `arrivesAt` timestamps inside one long jump, step chronologically by distinct `arrivesAt` timestamp; simultaneous arrivals at the same timestamp batch together.
  2. **Phase 2 — Post-arrival evolution only:** Advance `mapEvolutionLastFiredBySite[toSiteId]` to `Math.max(lastFired, arrivesAt)` (no pre-arrival LLM pass for the quiet gap), then run the destination's Map Evolution LLM pass only over the remaining post-arrival window `[arrivesAt, currentMinutes]`. If `currentMinutes === arrivesAt` (0 remaining minutes), skip the post-arrival LLM pass.
- **Journey storage (`mapEvolutionJourneys` in the `map` component):** Store active journeys plus bounded recent arrived metadata in the `map` campaign component (alongside `mapEvolutionThreadsBySite` and `mapEvolutionBacklogBySite`), committed atomically with source/destination `setMap` inside `repository.completeJob(...)` under `expectedRevision`, `expectedScopeRevision`, and `expectedBookRevisions`. This automatically inherits `branch-state.js` cloning and `LOC:<n>` ID remapping, `variant-effects.js` swipe/rebuild diffs, and Testing Ground undo (`captureEvolutionLeaves`). Update `detach-map` in [evolution-sandbox.js](../src/multihog/evolution-sandbox.js) to guard/handle sites referenced by active `in_transit` journeys.
- **Strict single-owner custody and cross-map identity (`entity_id`):** Assign an immutable `entity_id` in `map_assets.extra_json` on first departure. On departure, atomically remove the carrier *and all recursively contained cargo* (`location === carrierId`) from source `map_assets`, hold the full payload inside the `in_transit` journey, and close/transform the source thread pointing to `journeyId`. On arrival, insert carrier and cargo into `toSiteId`'s resolved `entryAreaId` (`fromAreaId`/`toAreaId` fallback to `areas[0]`), clear active custody on the journey (`status: 'arrived'`), and seed an open arrival thread. Disambiguate colliding local `asset_id`s deterministically while preserving `entity_id`, and deduplicate by `entity_id` on return. Keep `SET_ASSET state: "LEFT"` only for unmapped or unsupported departures.
- **Three-layer knowledge boundary (no player-knowledge confusion, no live destination leak):**
  - *Objective physical geography:* Outgoing `world.routes[]` (`route_id`, `name`, `to_site`, destination label, `distance` km, derived bearing) regardless of `route.known` or `site.state`.
  - *Baseline regional destination context:* Short capped excerpt of the destination LOC entry's `renderedCore` / `Overview` (with `[PRIVATE]` stripped) — never live destination map state and never player `route.learned` / `site.learned`.
  - *Actor-specific knowledge and intent:* Source asset `detail` and open causal threads (updated organically when returning survivors bring back intel). On arrival, structure the handoff into `observable` physical arrival vs. private `actorIntent` so defenders do not gain omniscient knowledge of raider plans.
- **Player bubble on arrival:** If the player stands in `entryAreaId` when `arrivesAt` hits, Phase 1 still lands the arriving group physically (`knowledge: "UNREVEALED"`), while Phase 2's normal player-bubble freeze prevents Map Evolution from resolving combat or mutating the frozen area, handing the standoff to the Narrator.

## Build and measure in order

### 0. Capture today's failure

- Start from [Testing Ground](../src/multihog/evolution-sandbox.js), the [evolution executor](../src/multihog/map-evolution-executor.js) and its [prompt](../public/scripts/extensions/multihog/map-evolution-prompt.js). Trace one departure through the actual writes and the next village prompt. Today the executor runs single-shot JSON (`collectText` + `parseMapArchitectResponse`, up to 3 attempts) with `prepareDungeonMapTransaction` scoped to a single `entryId`; the prompt directs departures to `LEFT` and allows unrelated local arrivals. Record what happens before changing it.
- Add a headless scenario using the repository's `scripts/test-*-prompt.js` conventions (currently only `scripts/test-spatial-prompt.js` exists). Use disposable SQLite campaigns, real production composition, validation, writes and reloads. Advance to explicit game times without generating chat turns (`evolution-sandbox.js` already supports `set-time`, `advance-time`, `map-transaction`, `clear-memory`, `detach-map`, `replace-map` and `edit-map-asset`). Keep scenario setup and assertions in the harness, execution in production code.
- Maps live in relational SQLite tables (`map_sites`, `map_areas`, `map_connections`, `map_assets` in [map-store.js](../src/lorebooks/map-store.js)), not embedded `[MAP]` blocks. Local asset IDs are already scoped per map (`PRIMARY KEY (entry_id, asset_id)`), so two maps can reuse the same local ID. Thread/backlog/report state lives in the `map` component (`mapEvolutionThreadsBySite`, `mapEvolutionBacklogBySite`, `mapEvolutionWorldReportApplications`) and clocks/last-site live in `scheduler` (`mapEvolutionLastFiredBySite`, `mapEvolutionNextDueBySite`, `mapEvolutionIntervalHoursBySite`, `mapEvolutionLastSiteId`), all keyed by compact `LOC:<n>` `entryId`. Record the smallest storage change needed for one journey, including container references, gateway FKs (`host_entry_id`/`host_area_id`), component revisions and Testing Ground isolation.

**Exit when** we can rerun the same input and inspect both maps, the carried item, committed time and downstream context at each checkpoint. Preserve this baseline even if the prose sounds convincing.

### 1. Move one group out and back

First use fixed proposals through the production validator. Separate mechanical failures from model choices.

1. A departure emits `DEPART_ASSET` naming the existing `asset_id`, `route_id`, `to_site`, model-inferred `travel_minutes` (`360` in the fixed fixture), `cause`, `purpose`, and `thread_status`. Resolve the payload from authoritative state, assign an immutable `entity_id` in `map_assets.extra_json` on first departure, carry a short factual handoff split into `observable` arrival vs. private `actorIntent`, and link the source thread to `journeyId`.
2. Atomically remove the carrier and all recursively contained cargo from source `map_assets` and create an `in_transit` entry in `mapEvolutionJourneys` (in the `map` component) with a stable operation ID and `departedAt = currentMinutes`. At 11:00, reload. The eight raiders and satchel exist only in `mapEvolutionJourneys`. The sixteen residents remain home.
3. Advance the village to 14:00: Phase 1 lands due arrivals once at the route's `toAreaId` (`north-gate-approach`), clears active custody (`status: 'arrived'`), seeds the arrival thread, and advances `mapEvolutionLastFiredBySite[toSiteId]` to `Math.max(lastFired, arrivesAt)` without a pre-arrival LLM pass. Phase 2 runs only over `[arrivesAt, currentMinutes]` — two hours for a window ending at 16:00, none when `arrivesAt === currentMinutes`. Multiple arrivals at the same site at distinct timestamps step chronologically; simultaneous arrivals batch together. A due arrival must not wait for a routine site tick.
4. In a controlled continuation, record two losses and acquisition of a specific existing sack of grain. Send the six survivors home. Verify the losses, custody, `entity_id` continuity (no duplicate on return), purpose and resulting facts at both sites after reload. The return is a new `DEPART_ASSET` journey by the same group.

**Exit when** each committed checkpoint has exactly one physical owner per surviving entity and item. Replay departure and arrival, restart mid-trip, inject failure between writes, and try a stale revision, a colliding ID and an invalid route. Failed proposals leave prior state intact. Retries cannot duplicate a group, cargo or simulated time. Run the same journey in short steps and one long advance.

Keep this first path sequential and limited to supported mapped destinations. Reject unsupported transfers before removing anything. Preserve unrelated local operations and legacy history. Use the existing per-user SQLite write path and expected revisions, with inference outside transactions. Verify save/load, branch isolation, undo and Testing Ground wherever new durable data is introduced.

### 2. Let the model conduct the siege

Run the same world twice with the same model and settings. Change only the barricade. Start one pair at the approach so a decision to stay home cannot hide a broken siege. Then repeat from the stronghold with only the motive supplied.

- Give the departure agent objective outgoing `world.routes[]` (`route_id`, `name`, `to_site`, destination label, `distance` km, derived bearing) plus a short capped excerpt of the destination LOC entry's `renderedCore` / `Overview` with `[PRIVATE]` stripped — never live destination map state and never player `route.learned` / `site.learned`. Give the arrival agent the visible approach, remaining elapsed window, and the split `observable` / `actorIntent` handoff. Keep local work cheap and prevent arbitrary foreign writes.
- Follow the first response and at least one subsequent decision. Did the defenders react to actual arrivals? Did attackers account for the barrier? Is any breach, retreat, theft or loss reflected in the next committed state and prompt?
- Place the player at the gate in a separate run. Phase 1 still lands the arriving group physically (`knowledge: "UNREVEALED"`), while Phase 2 respects the player bubble. Hand the standoff to the Narrator before resolving player actions or disclosing hidden plans (`actorIntent`). Also inspect what the Narrator learns when the player returns later.

**Exit when** the end-to-end handoff works and repeated runs show whether the model uses the changed fact. Identical tactics can be reasonable. Walking through an intact barricade without explanation is a failure. Record refusals to raid separately from transit failures. Add no siege phases, hostility flags or mandated outcomes.

### 3. Reuse transit through the chapel

Move an existing group upstairs through the hosted gateway. Resolve the actual parent area from the authoritative `map_sites.host_entry_id` and `map_sites.host_area_id` foreign keys (`hostSite` and `site` are derived display paths). No invented overland route or generic village spawn. Test an immediate crossing and replay it. Barricade the entrance upstairs and inspect the next undercroft decision. Both sides must refer to the same physical obstruction. Clearing the source must leave earlier arrivals upstairs intact.

**Exit when** the gateway works in both directions, a repeated advance creates no extra undead, and changes on either side reach the other side's relevant context. Then run both threats together. Reverse processing order for fixed simultaneous arrivals and check that neither group gains extra time or overwrites the other. Let the model decide how the situations interact.

## Evidence and next decision

For each case save the fixture, model/settings, clock boundaries, relevant prompt excerpts, tool calls, first rejection, retries, before/after state and next read. Report first-shot and recovered results separately. Record calls, rounds, lookups, tokens and latency. Follow [repository validation and dyno practices](../AGENTS.md), including dry runs and offline regression tests. Label live behavior unverified if inference is unavailable.

Review **mechanical correctness** separately from **gameplay**. A valid commit can still leave the village unaware of a raid. A compelling account can conceal duplicated troops. Trace the first divergence before changing prompts or adding machinery. Keep prompts and Prompt Library synchronized and update the player guide with shipped behavior.

After these cases, pick the next slice from demonstrated gaps. Before enabling broader campaign use, cover unmapped arrivals and later placement, T1 open-country continuity, delayed work and catch-up before player-visible reads, restart recovery and applicable save/export paths. Keep unimplemented paths explicitly unsupported. Add group splitting, broader inspection or en-route encounters independently when a case needs them.

## Longer-term questions — outside the first milestone

These are experiments to preserve, not prerequisites for moving the first group.

| Question | Future experiment |
|---|---|
| Can ordinary circumstances produce cooperation, conflict or stability? | Start two neutral settlements without assigned enemies. Vary one fact such as access to a shared forest. Compare repeated runs with a quiet control. Trace the decisions and information that actually traveled. |
| Does the pace work for an RPG? | Inspect what a returning player can discover or influence after one night, three days and a week. Avoid event quotas. Let the model choose consequential detail from grounded circumstances. A rolled economic pressure score cannot explain a shortage. |
| Is observing and intervening fun on its own? | Add an unusual civilization, advance 30 ticks, inspect developments, branch and change one fact. Explore AFK downtime, interruption and entering play later. A clock advance need not invoke every agent. |
| Can history accumulate without losing causality? | Compare current [closed-thread compression](../src/multihog/evolution-memory.js) with [Summaryception-style recursive layers](../public/scripts/extensions/summaryception/README.md). Force repeated promotions. Check whether a false accusation stays distinct from the truth, a rebuilt gate stays rebuilt and an unresolved obligation still shapes a later decision. |
| When do travelers meet? | Compare overlapping and disjoint journeys. Only genuine opportunities qualify for a persisted external roll. Replaying a journey must never reroll it. |

For now, preserve enough identity, timing and causal evidence to run those experiments later. Start by finding out whether eight goblins can reach a gate and whether the gate matters.

## Implementation changelog

Append one dated entry here whenever a step or slice lands so shipped behavior stays distinct from planned work.

- **2026-12-26 — Spec audit & Slice 1 architecture locked (docs only, no runtime changes yet):**
  - Audited [map-evolution-transit-plan.md](map-evolution-transit-plan.md), [cross-map-transit-spec.md](cross-map-transit-spec.md), and [Multihog location tiers and world maps.md](Multihog%20location%20tiers%20and%20world%20maps.md) against the relational map store (`src/lorebooks/map-store.js`) and world map (`src/lorebooks/spatial-world.js`, km-based routes).
  - Locked Slice 1 contracts: single-shot `DEPART_ASSET` with model-chosen `travel_minutes`, end-of-window departure with two-phase tick execution (post-arrival evolution only, chronological stepping for multi-timestamp arrivals), `mapEvolutionJourneys` in the `map` component, `entity_id` in `map_assets.extra_json`, optional route `fromAreaId`/`toAreaId`, and the three-layer knowledge boundary (`world.routes[]`, destination `renderedCore`/`Overview`, and source/arrival `observable` vs. `actorIntent`).
  - Steps 0–3 not yet implemented.
- **2026-12-26 — Steps 0 & 1 implemented on `feat/map-evolution-transit`:**
  - Added `mapEvolutionJourneys` to the `map` campaign component (`schema-registry.js`, `defaults.js`, `state-hydration.js`) and optional `fromAreaId`/`toAreaId` route entrance hints in `src/lorebooks/spatial-world.js` (hidden from non-GM `projectWorld`).
  - Added pure transit module `public/scripts/extensions/multihog/map-transit-lib.js` (`stripPrivateMarkers`, `normalizeJourney`, `buildJourneyFromDeparture`, `appendJourneys`, `dueJourneysAt`, `applyJourneyArrivalToDocument`, `formatOutgoingRoutesForEvolution`), using shared `generateUuid()`.
  - Added `entity_id` preservation and `DEPART_ASSET` validation/extraction (with recursive cargo subtree and `PLAYER_BUBBLE_FROZEN` / `INVALID_ROUTE` / `UNSUPPORTED_TRANSIT_DESTINATION` / `ENTITY_ALREADY_IN_TRANSIT` guards) in `public/scripts/extensions/multihog/dungeon-reality.js`, plus digest/thread support in `map-evolution-lib.js` and `documentOverride`/`transitContext` in `src/multihog/dungeon-map-context.js`.
  - Implemented two-phase tick execution (chronological arrival batching, post-arrival evolution only, zero-LLM arrival-only fast path, `setMap` `operationIds` merging) in `src/multihog/map-evolution-executor.js` and `ACTIVE_TRANSIT_JOURNEY` guard in `src/multihog/evolution-sandbox.js`.
  - Updated `map-evolution-prompt.js` and `map-evolution-prompt-builder.js` (1:1 with Prompt Library via shared export) with `DEPART_ASSET` and `## OUTGOING ROUTES`.
  - Added headless dyno harness `scripts/test-transit-prompt.js` (`baseline`, `mechanical`, `siege` suites + `--dry-run`) and offline regression suites `public/scripts/extensions/multihog/tests/map-transit-lib.test.js` and `tests/map-transit.test.js`.
  - Next: Step 2 live LLM siege runs (`node scripts/test-transit-prompt.js --suite siege`) and Step 3 hosted chapel undercroft gateway transit.
- **2026-12-26 — Step 2 live dynos & prompt/validator fixes on `feat/map-evolution-transit`:**
  - Fixed arrival-thread 240-char truncation in `map-transit-lib.js` (`truncateAtWord`, deduplicated `purpose`/`cause`, compact `[PRIVATE INTENT: ...]`).
  - Tightened `map-evolution-prompt.js` and `map-evolution-prompt-builder.js`: explicit `SET_CONNECTION` (`from`/`to`/`state`/`detail`) and `SET_AREA` (`area_id`, not `asset_id`) contracts, valid non-living states (rejecting `BROKEN`/`FULL`), `DEPART_ASSET` cargo/field rules (no `state`/`detail`), non-binding foot-speed context (`~3–5 km/h`), `[PRIVATE INTENT: ...]` confidentiality note, `thread_status` reminder, origin/destination geography cue, and replaced the legacy `ADD_ASSET` mapped-arrival line so arrivals from mapped sites in `OUTGOING ROUTES` must come through transit. Left `SET_CONNECTION` bypass creation unrestricted.
  - Exempted unrevealed `MAP_EVOLUTION` non-kill assets (`DEACTIVATED`, `TAKEN`, `CLEARED`, `EXPIRED`, `DISMISSED`) from `PLAY_CANON_LOCKED` in `dungeon-reality.js` while keeping `DEAD`, `DESTROYED`, `REMOVED`, and `KNOWN` play outcomes permanently locked.
  - Added `siege_long_arc` (48h) and `siege_week_arc` (7-day, with `Sergeant Hal` and faction population tracking) to `scripts/test-transit-prompt.js` with guaranteed partial trace saving on failed stages.
  - Live results on `Qwen4-35B-A3B-Unbound v2.0`:
    - `siege` suite (5/5 completed, 0/2 refused to raid, `firstShot` 2/11 = 18%, player bubble held).
    - `siege_long_arc` (48h, 13 stages, `firstShot` 10/12 = 83.3%, second raid launched with surviving veterans and same `entity_id`; exposed legacy `ADD_ASSET` goblin leak `19 → 32`).
    - `siege_week_arc` (165.5h / Day 1 → Day 8, 29/29 stages finalized, 7 cross-map journeys in both directions, `250–360m` travel times, goblins strictly conserved `24 → 18` with zero hallucinated mapped-site arrivals, `firstShot` 13/29 = 44.8% driven largely by 5 `PLAY_CANON_LOCKED` hits on `Bramble Plug`, `compress: 0` with Attempt-1 prompt tokens growing `~5k → ~18k`).
  - Next: review Map Evolution history compression & prompt growth before Step 3 hosted chapel undercroft gateway transit.
- **2026-12-26 — Unified layered compression & map detail compaction on `feat/map-evolution-transit`:**
  - Added pure helper `public/scripts/extensions/multihog/map-compaction-lib.js` (`extractPrivateSuffix`, `estimateMapDetailTokens`, `findCompactionCandidates`, `applyMapCompaction`) with strict guardrails: preserves `[PRIVATE]` suffixes verbatim, rejects longer rewrites, never touches frozen areas or `SUBDUNGEON`/`SUBINTERIOR` gateways, and only prunes unrevealed spent `MAP_EVOLUTION` props with no cargo and no live open thread.
  - Upgraded `map-evolution-lib.js` with layered digest support (`layer`, `partitionLayeredCompression`, `applyLayeredThreadDigests`, `ERA DIGEST (L1)` formatting), lowered `DEFAULT_MAP_EVOLUTION_COMPRESS_THRESHOLD` from `10000` → `3500` (synced in `defaults.js`, `settings.html`, and tests), and trimmed `MAP_EVOLUTION_BACKLOG_PROMPT_ENTRIES` from `10` → `6` (matching `evolutionAttentionHint`'s window).
  - Updated `map-evolution-compress-prompt.js` (and `map-evolution-prompt.js` to keep `asset.detail` present-state focused), `src/multihog/evolution-memory.js` (unified layered digest + map detail/prop compaction pass), and `src/multihog/map-evolution-executor.js` (commits compacted map documents atomically in the same `setMap` write).
  - Added unit coverage in `public/scripts/extensions/multihog/tests/map-compaction-lib.test.js` and SQLite integration test in `tests/map-transit.test.js`.
  - Next: Step 3 hosted chapel undercroft (Tristram/Darkest Dungeon single-source setup) live dyno.
- **2026-12-26 — Step 3 hosted gateway transit implemented on `feat/map-evolution-transit`:**
  - Preserved authoritative `(host_entry_id, host_area_id)` on `setMap` in `src/lorebooks/map-store.js` when `hosting` is omitted, preventing updates from wiping `host_area_id` when the parent gateway asset's name differs from the child map label.
  - Added pure hosted-gateway helpers in `public/scripts/extensions/multihog/map-transit-lib.js`: `summarizeGatewayBoundary` (boundary-only `SUBDUNGEON`/`SUBINTERIOR` + occupying `OBJECT`/`TRAP`/`HAZARD` + `geometry`, stripped of `[PRIVATE]`, excluding living actors/loot/buildings/other areas) and `buildHostedGatewaysForSites`; updated `describeCarrierForObservable` (`emerged through ...`) and `formatOutgoingRoutesForEvolution` (renders `HOSTED GATEWAY` links even when overland `routes` is empty).
  - Updated `DEPART_ASSET` in `public/scripts/extensions/multihog/dungeon-reality.js` to accept `transitContext.gateways` alongside `routes` and permit `travel_minutes: 0` for hosted gateways while keeping `>= 1` for overland routes.
  - Updated `src/multihog/map-evolution-executor.js` to carry `hostAreaId` on mapped sites, load `locRows` when gateways exist without overland routes, rebuild live `gateways` per site pass, and flush newly created immediate (`arrivesAt <= currentMinutes`) gateway crossings deterministically after the site loop completes (same atomic commit, zero extra time, order-independent on joint ticks).
  - Updated `map-evolution-prompt.js` and `map-evolution-prompt-builder.js` (1:1 with Prompt Library) to document `HOSTED GATEWAY` crossings, boundary obstructions, and `SUBDUNGEON`/`SUBINTERIOR` `detail`-only barricading.
  - Added unit tests in `map-transit-lib.test.js`, hosting preservation test in `tests/map-store.test.js`, Step 3 integration tests in `tests/map-transit.test.js`, plus `gateway_mechanical` and the single-source `tristram_undercroft_arc` scenario in `scripts/test-transit-prompt.js`.
  - Next: run live `tristram_undercroft_arc` dyno (no overland threat yet) and evaluate gateway transit, obstruction awareness, and live layered compression + detail compaction.
- **2026-12-26 — Compression prompt fix, Tristram live dynos & combined two-threat scenario on `feat/map-evolution-transit`:**
  - Scaled map-detail compaction trigger with `mapEvolutionCompressThreshold` (`src/multihog/evolution-memory.js`), switched `DEFAULT_MAP_EVOLUTION_COMPRESS_SYSTEM_PROMPT` and user prompt from exact character caps to approximate word ranges with 3 domain-diverse examples and a generous safety-rail ceiling (`33ac1e22e`), and added standalone `scripts/test-compress-prompt.js` (4/4 first-shot in 24s; `hamlet_heavy_arc` dropped from 86s / 23.5k cTok / 68.6k CoT chars to 11.6s / 2.5k cTok / 7.3k CoT chars with zero character-counting thrash).
  - Live Tristram runs on `Qwen4-35B-A3B-Unbound v2.0` (`--compress-threshold 1750`):
    - `tristram_undercroft_arc`: 20/22 stages finalized (55% `firstShot`), 1 gateway crossing up, exposed exact-char-cap compression retry thrash (52s/86s).
    - `tristram_adventurers_arc` (`8fa9b6744`, with `Vesper the Torchbearer` and `Kellan the Wardbreaker`): **22/22 stages finalized** (16m53s, **81.8% `firstShot`**), **0 `CAUSE_TOO_LONG`**, **0 `OPERATION_ID_CONFLICT`**, **5 bidirectional gateway crossings** (`2u/3d`, including `Acolyte Morvath` ascending and descending with the same `entity_id`), **18 assets compacted**, **2 spent props pruned**, **1 L1 era digest promoted** (3s), humans `14 → 12`, undead `14 → 1`.
  - Added Step 3 reverse-order simultaneous-arrival test (`tests/map-transit.test.js`) and combined two-threat scenario `combined_two_threats_arc` (`Goblin Stronghold` overland + `Cathedral Undercroft` hosted gateway + garrisoned `Oakhaven Town` with 24 military + 2 adventurers + 3 sellswords + 2 townsfolk) in `scripts/test-transit-prompt.js`.
  - Next: run live `combined_two_threats_arc` dyno (`--compress-threshold 1750`).
- **2026-12-26 — Combined two-threat live dyno & departure-direction anchor fix on `feat/map-evolution-transit`:**
  - Live `combined_two_threats_arc` (`f9c2d46f1`, `--compress-threshold 1750`): **30/30 stages finalized** (22m50s, **80.0% `firstShot`**), **11 cross-map journeys** (`8` overland road + `3` hosted gateway, including `4 Mounted outriders` and `Sergeant Hal` counter-marching north to `Goblin Stronghold`, `Kellan` and `Brother Aldric` descending into `Cathedral Undercroft`, and `7 Goblin raiders` withdrawing north), **11 compression calls** (max 14s, 0 dropped, 0 char-counting CoT), **24 assets compacted**, **2 L1 era digests promoted**, **0 `CAUSE_TOO_LONG`**, **0 `OPERATION_ID_CONFLICT`**.
  - Fixed wrong-direction `DEPART_ASSET` ping-pong (`Ford band raiders` leaving `Goblin Stronghold` while intending to regroup at the burrow-fortress) and `LEFT` misuse toward mapped sites by adding explicit `(leaving ${fromLabel})` anchors in `formatOutgoingRoutesForEvolution` (`map-transit-lib.js`) and explicit direction/`LEFT` rules in `map-evolution-prompt-builder.js`.
  - Fixed `gate-watch` faction classification in `countCombinedPopulation` (`scripts/test-transit-prompt.js`).
  - Next: design server-owned Map Evolution dice-roll tool for fair mechanical combat resolution.
- **2026-12-26 — Map Evolution `ResolveClash` combat autoresolve tool implemented on `feat/map-evolution-transit`:**
  - Added pure module `public/scripts/extensions/multihog/map-clash-lib.js` (`RESOLVE_CLASH_TOOL`, `clashPairKey`, `executeResolveClash`, `formatClashReceiptsForCorrection`): Total War / Jagged Alliance-style opposed `2d6` + power-ratio + fortification + tactical-edge autoresolve reading authoritative headcounts directly from the map document, enforcing frozen-area guards, returning binding `killed`/`wounded`/`surviving_count`/`morale` outcomes across 5 bands (`decisive_attacker`, `costly_attacker`, `stalemate`, `costly_defender`, `decisive_defender`).
  - Upgraded `runSitePass` in `src/multihog/map-evolution-executor.js` to a bounded native tool-calling loop (`MAX_CLASH_TOOL_ROUNDS = 2`) with a per-pass `clashPairKey` anti-reroll cache so validation retries receive pinned receipts and cannot reroll already-resolved clashes.
  - Updated `map-evolution-prompt.js`, `map-evolution-prompt-builder.js`, and `scripts/test-transit-prompt.js` (`tools` forwarding + `tool_call` yielding + clash telemetry).
  - Added unit tests (`map-clash-lib.test.js`) and full executor round-trip + anti-reroll integration test (`tests/map-transit.test.js`).

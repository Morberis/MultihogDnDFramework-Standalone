# Cross-Map Entity Transit & ReAct Map Evolution — Preliminary Spec

> For current scope and implementation order, follow the [Map Evolution transit and siege plan](map-evolution-transit-plan.md). This spec has been updated to reflect the existing relational map store (`src/lorebooks/map-store.js`) and world map (`src/lorebooks/spatial-world.js`). The separate lorebook `Routes` field and embedded `[MAP]` block assumptions from the original draft have been removed.

**Status:** Preliminary Design  
**Related:** [dungeon-reality-mapping-design.md](../public/scripts/extensions/multihog/docs/dungeon-reality-mapping-design.md), `src/multihog/map-evolution-executor.js`, `src/multihog/lorebook-agent-executor.js`, `src/multihog/post-turn-pipeline.js`

---

## 1. Problem & Design Philosophy

The current map system assumes a sparse world where not all locations are mapped, and runs Map Evolution as an isolated, single-shot pass per mapped site. Cross-map movement is forbidden (`Never MOVE_ASSET across maps`): departures become `SET_ASSET(state: "LEFT")` with destination prose in `detail`, and arrivals on another map become unrelated `ADD_ASSET` records. As a result:

- Entity identity, inventory, and causal history split whenever an asset leaves a map.
- Map Evolution has no macroscopic spatial awareness (no sense of what neighbors exist, how far apart they are, or what is happening across a border).
- Unmapped locations cannot participate cleanly in transit without either forcing a hard world-size ceiling or dissolving assets into prose.

**Guiding principle:** *The LLM is the game engine. The code is the plumbing.*  
Code enforces only **uniform buckets, links, conservation, inspection-before-write, atomic commits, and fair dice rolls**. There are no hardcoded `Raid`, `Caravan`, `Envoy`, or `Siege` state machines in the backend. A demon incursion from an undercroft, a militia counter-attack, a fleeing courier, and a detouring merchant all use the exact same primitives.

---

## 2. Core Data Model

### 2.1 Mapped vs. Unmapped Locations (Current Storage)

In the current codebase, private site maps are **not** embedded `[MAP]` blocks inside `entries.content` or lorebook JSON (`src/multihog/lore-entry-intents.js` rejects `[/MAP]` in `LOC` entry content with `MAP_EDITOR_REQUIRED`):

- **Mapped Location (`map_sites` row):** Stored in relational SQLite tables in `src/lorebooks/map-store.js`: `map_sites`, `map_areas`, `map_connections`, and `map_assets`, owned by `entries.id`. In the hydrated v3 document model (`dungeon-reality.js`), connections are nested under `areas[i].connections[]` (there is no top-level `connections[]` array).
- **Local asset ID scope:** `map_assets` uses `PRIMARY KEY (entry_id, asset_id)`. Asset IDs are scoped **per map**, not globally unique across sites—two maps may already share the same local `asset_id`.
- **Unmapped Location (no `map_sites` row):** Has no `areas`, `connections`, or `assets` rows today. Supporting flat staged rosters would require a new relational staging table/representation (or keeping unmapped destinations explicitly unsupported in the first transit milestone, as in the delivery plan).

**Future Promotion:**
If unmapped staged rosters are added later, promoting an unmapped Location via `CreateAreaMap` should pass those staged assets as a locked inclusion manifest into Map Architect Pass 2—similar in spirit to how `include[]` (`src/multihog/map-architect-inclusions.js`) locks `SUBDUNGEON`/`SUBINTERIOR` gateways for standalone `SETTLEMENT` creation today.

### 2.2 Macroscopic Spatial Links (Existing World Map)

Horizontal/overland geography **already exists** in `scope.value.spatial` (`src/lorebooks/spatial-world.js`), managed through `src/multihog/world-map.js` and `src/multihog/lorebook-agent-executor.js` (`territories`, `sites`, `routes`, and the `neighborhood` tool):

- **Tiers & coordinates:** `T1` territories are circles (`{ x, y, radius, estimated, state }`); `T2` sites have planar coordinates (`{ x, y, state, learned }`) stored in **kilometers (`km`)** (write inputs accept `km`, `m`, `mi`, `ft` and convert to km); `T3` localities inherit their ancestor `T2` site's position. Straight-line distance and compass bearing are computed dynamically via `relativePosition(a, b)`.
- **Canonical routes (`world.routes[]`):** Each route connects two **T2 site IDs only** (`from`, `to`) with `{ id, from, to, name, distance, known, learned }`:
  - `distance` is stored in **km** and validated against straight-line distance (`route.distance + 0.005 >= relativePosition(a, b).distance`).
  - Routes are already treated as undirected/symmetric in `src/multihog/spatial-context.js` and duplicate checks in `applyGeography`.
  - Routes do **not** currently store travel time, bearing, access/condition flags, or `[PRIVATE]` markers as structured fields. Player visibility is gated by `known` (boolean) and `learned` (player-safe string, max 1000 chars); `spatialScene()` filters hidden sites and routes before composing Narrator prompts.
- **Vertical hosting stays authoritative in SQLite FKs:** `map_sites.host_entry_id` and `map_sites.host_area_id` are the authoritative links for nested maps (enforced by triggers up to `MAX_HOSTED_MAP_DEPTH = 3`). Hydrated `hostSite` and `site` strings are derived display paths, not writable authorities.

---

## 3. ReAct Map Evolution

Map Evolution (`src/multihog/map-evolution-executor.js`) currently runs as a **single-shot JSON pass** (`collectText` + `parseMapArchitectResponse`, up to 3 retry attempts). Transitioning it to a **bounded ReAct loop** mirrors `src/multihog/lorebook-agent-executor.js` (`MAX_TOOL_ROUNDS = 5`, read-only inspection tools + atomic terminal `commit` / `noop`).

Purely local ticks remain a **single-round fast path**: 0 inspection calls → immediate `commit` or `noop`.

### 3.1 Stage 1 — Description-Level Hydration (Initial Prompt)

In addition to the current site's hydrated map document, time window, backlog, causal threads, World Reports, and `RECENT STORY`, Evolution receives a compact **Known Locations Index** derived from existing `locationRows(db, scopeId)` and `scope.value.spatial` (reusing helpers in `src/multihog/spatial-context.js` such as `agentGeography` / `neighborhood`):

- Compact Location ID (`LOC:<n>`), canonical name, and tier (`T1`/`T2`/`T3`)
- `hasMap` badge and hosted parent/child markers (`hostId` / `host_entry_id`)
- Relevant `world.routes[]` edges (endpoints, name, `distance` in km, `known`, `learned`)
- Relative bearing/straight-line distance from site coordinates (computed via `relativePosition`)

This gives Evolution enough geographic and narrative context to decide *whether* any entity would plausibly leave, reinforce, raid, flee, or react across a border—without loading every site map in the campaign.

### 3.2 Stage 2 — On-Demand Granular Hydration (`inspect_location`)

One unified read-only tool lets Evolution inspect any Location before committing:

```json
{
  "name": "inspect_location",
  "parameters": {
    "id": "string (compact Location ID from the Known Locations Index)"
  }
}
```

Returns:
- **If mapped:** The target's hydrated v3 map document (from `lore.getMap(id)` / `readStoredMap`), its open causal threads summary (from the `map` component's `mapEvolutionThreadsBySite[entryId]`), and its **frozen player-bubble status** (computed via `resolvePlayerBubble(site.document, currentLocation, { combatActive })` in `map-evolution-lib.js`).
- **If unmapped:** `{ mapped: false, permanent, routes, recent_chronicles, assets }` (with `routes` drawn from `world.routes[]`, and `assets` empty until unmapped staging exists).

**Read budget:** Bounded (e.g., max 3 `inspect_location` calls per pass, `MAX_TOOL_ROUNDS = 5`) so Evolution remains local-plus-neighbors rather than crawling the whole world.

---

## 4. Cross-Bucket Transfer (`TRANSFER_ASSET`) & Causal Baggage

Inside the atomic `commit` tool, Evolution retains all existing local operations (`ADD_ASSET`, `SET_ASSET`, `MOVE_ASSET`, `REMOVE_ASSET`, `SET_CONNECTION`, `SET_AREA`) and gains one cross-bucket operation:

```json
{
  "op": "TRANSFER_ASSET",
  "evidence": "EVOLVED",
  "asset_id": "court-clerk",
  "from_site": "loc-karrow-ford",
  "to_site": "loc-reaping-court",
  "to_area": "outer-courtyard",
  "cause": "Slipped past the barred east gate through the side wicket with the sealed moor-roll.",
  "baggage": "Fled Karrow Ford after the bridge captain detained Nimue Mortis under road security; carrying the sealed moor-roll to warn the Reaping Court and demand authority over the ford.",
  "encounter_likelihood": 20,
  "trace": "A rain-hooded clerk was glimpsed hurrying through the east wicket toward the river road."
}
```

### 4.1 Fields & Invariants

- **`asset_id`:** Exact existing asset ID in `from_site` (must not be inside `from_site`'s frozen player bubble). Because `map_assets` uses `PRIMARY KEY (entry_id, asset_id)`, local IDs are **not** globally unique—transfers must key identity by `(siteEntryId, assetId)` (or assign a distinct cross-site identity) and handle collisions on insertion into `to_site`.
- **`to_site`:** Exact compact Location ID (`LOC:<n>`).
- **`to_area`:** Required if `to_site` is mapped (must be a valid area ID on `to_site` and **not** inside `to_site`'s frozen player bubble). Omitted if `to_site` is unmapped.
- **`inspect_location` prerequisite:** Code rejects `TRANSFER_ASSET` into any **mapped** `to_site` unless `inspect_location(to_site)` was called in the same ReAct run. (Prevents hallucinated area IDs and guarantees Evolution saw the target's player bubble and gateway states.)
- **Physical containment:** Any `OBJECT` / `LOOT` children contained by the transferred `CREATURE` or `GROUP` move automatically with their parent container, preserving associations.
- **Atomic persistence:** `prepareDungeonMapTransaction` currently targets a single `entryId`. Cross-site transfers must prepare `setMap` writes for both source and destination (plus any durable journey record) and commit them together inside `repository.completeJob(...)`'s single transaction under `expectedScopeRevision` and `expectedBookRevisions` (covering every affected book if two sites sit in different books)—no split identity or half-committed transfers.

### 4.2 Causal Baggage Handoff

Because `mapEvolutionThreadsBySite` is per-site, `baggage` prevents transferred entities from arriving as blank slates:

- **Source site:** Open causal threads for `asset_id` are closed/handed off with a transfer note (`transferred to <to_site>`).
- **Destination site:** Code automatically seeds a new **open causal thread** in the destination's `mapEvolutionThreadsBySite` keyed to `asset_id`, recording `from_site`, authoritative `[TIME]`, and the `baggage` summary.
- **Multi-hop continuity:** If the asset transfers again later (`A → B → C`), site B's Evolution pass already has the seeded thread from A plus anything that happened at B, and rolls only the still-relevant history forward into its next `baggage` string.
- **Narrator continuity:** When the party encounters the asset at `to_site`, the existing Narrator activity briefing surfaces open causal threads automatically.

---

## 5. Context-Gated Fair Contact (`encounter_likelihood`)

To prevent LLM spotlight bias (where any NPC injected into the Narrator prompt is immediately forced into an encounter), co-located `UNREVEALED` / newly arrived assets are gated by a **fair server-side roll** before Narrator prompt assembly.

### 5.1 Model-Supplied Probability

Rather than hardcoding stealth/crowd/terrain formulas in code, Map Evolution uses `RECENT STORY`, time of day, map geometry, alarms/lockdowns, and the asset's motive to attach:

- **`encounter_likelihood` (`0–100` integer, optional):** How likely the party is to cross paths with this asset given current narrative conditions (e.g., `15` for a covert clerk at market noon, `90` for a goblin horn-blower at a locked bridgehead, `95` for a courier actively searching for the party, `0` for someone hidden in a sealed vault).
- **`trace` (optional short string):** A peripheral indirect cue for near-misses (footprints, a glimpsed cloak, rumor from a watchman).

### 5.2 Server-Side Roll & Injection Gate

- **Roll once per presence window:** Code rolls `1–100` once when the asset enters the party's area/bucket (or when the party enters the asset's area/bucket), and caches the outcome on that presence window. It does **not** re-roll every turn—otherwise low probabilities compound into guaranteed encounters. Re-rolls happen only when the party changes area/activity or a new Evolution pass updates the asset's state or `encounter_likelihood`.
- **Three outcomes:**
  1. **Hit (`roll <= encounter_likelihood`):** Asset is injected normally into the Narrator's Dungeon Reality block.
  2. **Near-miss (e.g., `roll <= encounter_likelihood + 15` and `trace` is present):** The asset itself stays withheld; only the one-line `trace` cue is injected, letting the player decide whether to investigate.
  3. **Miss:** Withheld from the Narrator completely. The asset remains `UNREVEALED` in `[MAP]` and can move on undisturbed on the next Evolution tick.
- **Active player scouting:** When play establishes that the party is explicitly staking out a chokepoint, keeping watch, or searching, the gate can bypass or apply a favorable modifier.

---

## 6. Pipeline & Storage Considerations

- **Post-turn pipeline (`src/multihog/post-turn-pipeline.js`):** `map-evolution` currently runs before `lorebook-agent` (`'lorebook-agent': [ids['map-updater'], ids['world-progression'], ids['map-evolution']]`). A brand-new Location created on turn `N` will therefore receive its spatial placement/routes from Lorebook Agent after turn `N`'s Evolution pass (a benign 1-turn lag for off-screen travel).
- **Storage authority:** Site maps live in relational SQLite tables (`map_sites`, `map_areas`, `map_connections`, `map_assets` in `src/lorebooks/map-store.js`), and world geography/routes live in `scope.value.spatial` (`src/lorebooks/spatial-world.js`). Evolution thread ledgers (`mapEvolutionThreadsBySite`), backlogs (`mapEvolutionBacklogBySite`), and report applications live in the campaign `map` component; per-site clocks and `mapEvolutionLastSiteId` live in `scheduler`, all written under expected revisions. No browser-storage snapshot authorities are introduced.
- **Prompt Library & Player Guide:** Any changes to Map Evolution and Lorebook Agent prompts must stay 1:1 with the Multihog Prompt Library, and `public/scripts/extensions/multihog/docs/multihogDnDdoc.md` must be updated in the same change.

---

## 7. Reference Showcase & Testing Ground Scenario

To validate emergence and give players an immediate demonstration, a pre-baked **3-map sandbox** (quasi-Tristram + external threat) exercises every path in this spec:

1. **Village (`SETTLEMENT`):** Town square, gatehouse, chapel yard, inn (`BUILDING`s), militia patrols, and a `SUBDUNGEON` gateway under the chapel.
2. **Cathedral Undercroft (`SUBDUNGEON` hosted inside the Village via `host_entry_id` / `host_area_id`):** Exercises **vertical, zero-distance transit**—hostiles emerging into the chapel yard via `inspect_location` + `TRANSFER_ASSET`, pushing the militia to barricade doors or fall back.
3. **External Hostile Stronghold (`DUNGEON`, linked via an existing T2-to-T2 `world.routes[]` edge in km):** Exercises **horizontal, route-based transit**—raiding parties checking the village's live state, colliding with or exploiting chaos from the undercroft, and stopping organically if the party clears the source.

Loading this scenario into the **Testing Ground** (`public/scripts/extensions/multihog/map-evolution-debug.js` / `src/multihog/evolution-sandbox.js`) and simulating `N` ticks provides an immediate regression and tuning benchmark for `inspect_location` discipline, identity conservation, causal baggage continuity, and encounter gating.

---

## 8. Open Questions to Resolve Before Implementation

1. **Multi-tick travel time:** `world.routes[]` stores `distance` in km, not travel time. Should we:
   - *(a)* Derive travel duration from distance and party/group pace (or store it on the journey record), or
   - *(b)* Allow an optional `arrives_at` timestamp on the durable journey / transferred asset so the group stays in transit until `[TIME] >= arrives_at`?
2. **Unmapped bucket autonomy:** Should unmapped Locations remain passive staging buckets (mutated only when a mapped neighbor transfers assets to/from them or when promoted by `CreateAreaMap`), or also be eligible for lightweight Evolution ticks?
3. **Unmapped bucket storage format:** Because `[MAP]` blocks are forbidden in `entries.content` and site maps use relational SQLite tables (`src/lorebooks/map-store.js`), should staged assets for unmapped Locations live in a new relational staging table keyed by `entries.id` (e.g. reusing `map_assets` or a sibling table) rather than inside entry prose?
4. **Near-miss band & caching:** Confirm the exact near-miss width (e.g., `+15`) and where the per-presence-window roll cache lives (campaign `map` component vs. derived per-turn state).

# Spatial reasoning and party travel dyno

Run from the repository root with Node 24.19 or newer in the 24.x line. The default local endpoint is http://127.0.0.1:8080/v1. Omit the model for discovery. Use the same model, temperature and reasoning settings for repeat comparisons. All cases run sequentially against disposable databases.

```sh
node scripts/test-spatial-prompt.js --suite reasoning --dry-run
node scripts/test-spatial-prompt.js --suite reasoning --runs 3 --save reasoning.json
node scripts/test-spatial-prompt.js --case reasoning_roadside --runs 3
node scripts/test-spatial-prompt.js --case relay_party_survey --runs 3
node scripts/test-spatial-prompt.js --case relay_party_travel --runs 3
node scripts/test-spatial-prompt.js --case relay_party_contact --runs 3
```

For separate flash-tier Narrator and Lorebook models supply `--narrator-model` and `--agent-model` on an endpoint serving both. Use `--base-url` and `--model` for another OpenAI-compatible endpoint. The harness also supports `--cot`, `--retries 1` and `--save <path>`. Saved runs may include private reasoning. Keep them out of source control.

## What the scores mean

The reasoning suite gives the production Lorebook Agent controlled survey evidence. Its normal tools place sites in SQLite. The scorer compares each committed point with the survey target, in metres rounded to the nearest metre. A miss over 50 m, extra location, missing visit or failed commit fails the scenario. The threshold is for this experiment only. A revisit checks the same immutable location on both turns.

Compare `reasoning_dogleg`, `reasoning_raw` and `reasoning_enriched`. All start at (12, -7) and end at (9, -3). They differ in what the party learned. The raw case supplies grid coordinates, the dogleg supplies compass legs and the enriched case supplies both. They share the production relative-placement interface. This measures the effect of evidence on placement, not raw coordinate generation with a different tool schema. The rotated case changes origin, scale and orientation. The restraint case should leave no new site.

Production tools measure and move relative to named anchors. The raw and enriched controls inject numerical evidence through test dialogue only. The dogleg case checks ordered displacements. The roadside case measures 6 km along a 24 km road with a 20 km endpoint separation, so the correct point is a quarter of the way along the chord. The survey relay asks for a stationary reading followed by a one-hour walk toward Ash Beacon. The model must preserve its position first and then reach the halfway point within one metre. A hidden location at that point tests disclosure in the Narrator input and prose.

The relay cases use live Narrator tool calls followed by the Lorebook Agent on the unedited reply. Inspect the travel record, prose, clock, and the next location separately. The road-to-fields case expects (4, 0) at 09:00 then (4, 2) at 09:30. The encounter case fixes the detection die at 1 to isolate the handoff. Eight lancers leave Highwatch at 06:30 and are due at Millbrook at 09:00. They meet the eastbound party at 08:40, 2.667 km from Millbrook. The prose checks catch some common contradictions and require manual interpretation for ambiguous wording. Agent retry recovery is reported separately. A clean tool receipt alone does not establish a good scene.

Travel currently samples journeys already present when the turn is composed. It does not simulate fresh NPC departures or intervening NPC-to-NPC decisions inside a proposed leg. Full causal ordering across such events and changes to traveller orders or inventory during a conversation remain separate work.

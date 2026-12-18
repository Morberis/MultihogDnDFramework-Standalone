**Breaking release. Start a new campaign.** Earlier campaigns are unsupported. Leave their data untouched. Give the player and each companion reliable advancement while leaving room for the AI to invent skills and abilities that fit the story. Keep implementation on a dedicated branch for extended testing. Create `codex/character-progression` from `main`. Leave merging to a separate decision after testing.

# The editable memo is canon

The player can add facts in any wording and they take effect immediately. Guidance shapes AI decisions. It cannot invalidate or silently change an edit.

## Calculators advise. The AI applies changes.

Give the AI the current memo, any active guidance and suggested gains at creation and level-up. Calculate only from available inputs. Skip uncertain calculations and let the AI interpret the text. The AI decides how to apply suggestions in context, subject to player choices. Calculators never write to the sheet, validate its contents or block a save. Keep XP event accounting, eligibility checks and dice rolls deterministic.

# Progression design

## XP and party awards

The Narrator judges accomplishments and amounts. Use `[XP:PARTY:150|Found the vault]` for party distribution or the character’s name as displayed in the memo, such as `[XP:Nimue Mortis:50|Picked the lock]`, for an individual. The framework tracks XP and level thresholds. The State Tracker has no award or accounting role.

Use the cumulative XP thresholds in public/scripts/multihog/xp-progression.js. Levels 1–10 require 0, 300, 900, 2,700, 6,500, 14,000, 23,000, 34,000, 48,000 and 64,000 XP. Levels 11–20 require 85,000, 100,000, 120,000, 140,000, 165,000, 195,000, 225,000, 265,000, 305,000 and 355,000 XP.

Each chat defaults to shared XP, which grants the full award to each eligible character. Split mode divides the award among eligible characters. Player-only mode gives the full award to the player.

Benched companions receive no party awards and take no share. On return, the AI evaluates the assignment and the framework calculates a level-scaled XP reward once per assignment. Use the recorded outcome. A failed off-screen assignment earns partial XP and a critical failure earns none. Ordinary failed checks still earn no XP. Apply 150% for critical success, 100% for success, 25% for failure and 0% for critical failure.

## Multihog Core

The memo stored in SQLite is the character sheet. Accept freeform edits, additions and exceptions without validation or a matching backend character schema. If a parser misses a fact, keep the text available to the AI. Never reconstruct or overwrite it from hidden defaults. The tables below describe Multihog Core progression guidance. Treat all character advancement tables as suggestions. For example, if the memo says a curse freezes Nimue’s BAB, the AI can keep +2 even when the half track suggests +3.

For base attack bonus (BAB), multiply level by the track rate and round down. Full (100%), moderate (75%) and slow (50%) reach BAB +8 and unlock the second attack at levels 8, 11 and 16 respectively. Minimal (15%) reaches only +3 at level 20. The second attack takes −5. Higher BAB never adds a third attack. Dual wielding adds one offhand attack at −5 from the base total, with no ability modifier to offhand damage unless a trait or feat grants it. Cap attacks at three.

Strong saves use 2 + floor(level / 2). Weak saves use floor(level / 3). Add CON for Fortitude, DEX for Reflex and WIS for Will, plus applicable bonuses.

## Hit points

Start level 1 at maximum hit die plus CON. Gain at least 1 HP per level. Default to fixed HP gains using the die average rounded up. Also support one roll, one roll with a minimum of half the die size, the higher of two rolls, and maximum HP gain. Add the Constitution modifier after determining the die result.

When original pre-CON contributions are available and applicable, use them to advise on HP. For a permanent CON change, sum `max(1, stored contribution + CON modifier)` over all earned levels for both old and new modifiers. Suggest the difference once, preserving other bonuses and all rolls. Count a newly earned level once using its final modifier. Preserve damage taken on level-up. Nimue at 18/28 HP gaining 6 maximum HP ends at 24/34.

## Level-up choices

Provide the same guidance in Assisted, Automatic and Manual modes. Players default to Assisted, where they select or edit AI suggestions. Companions default to Automatic, where the AI allocates rewards. Manual lets the user allocate rewards directly.

Grant one general feat at levels 1, 3, 6, 9, 12, 15 and 18, for seven by level 20. Grant one attribute point at levels 4, 8, 12, 16 and 20. Grant one new class feature or upgrade at level 1 and every even level, for 11 by level 20. At level 12, grant the feature, general feat and attribute point together. Multihog Core sets no universal attribute cap. Individual progression documents may suggest limits.

Each level grants the archetype’s base skill ranks plus half the INT modifier, rounded down, with a minimum of one rank. Martial, Heavy Martial, Spellcaster and Hybrid start with 2 ranks per level. Skirmisher and Noncombatant get 4, and Specialist gets 6. As a Spellcaster with INT +4, Nimue earns 4 ranks per level. Cap invested ranks in each skill at character level. Attribute modifiers, equipment, feats and situational bonuses do not count toward the cap.

## Spellcasting

Choose casting independently of combat archetype. Full casters reach tier 9, half casters reach tier 5, third casters reach tier 4 and non-casters gain no spells from leveling. The AI uses the selected guidance for spell choices.

Use only the 2014 D&D 5e spell slot columns for Wizard (full), Paladin (half) and Eldritch Knight (third). Use Multihog’s spells-known budgets, with no daily preparation or casting-stat bonus slots.

Full casters start at level 1 with 4 spells and 3 cantrips and learn 2 spells per later level. Half casters start at level 2 with 2 spells and 2 cantrips and learn 1 spell per later level. Third casters start at level 3 with 2 spells and 2 cantrips and learn 1 spell every two levels starting at level 5. All three gain a cantrip at levels 4 and 10. Spells learned through play are additional.

## Swipes and edits

Each swipe retains its own progression. Switching to a response without the award removes the resulting level and benefits. Switching back restores the original recipients, XP, HP rolls and choices exactly once. After a manual edit, recalculate affected XP and automatically reverse only levels and benefits no longer earned. Wording changes that leave awards intact preserve all rolls and choices. Reconcile award changes through the AI using the current memo. Never overwrite unrelated player edits with a calculated sheet or apply a stale AI response.

## Progression Manager

All progression documents are optional, including bundled ones. Character Creator, Quick Start, recruitment and level-up must work for players and companions with zero documents and no setup. With none active, omit document text entirely. The AI uses the memo and any applicable calculator suggestions. Never silently substitute a bundled document. Let users activate, disable and switch optional text documents per chat. Include selected guidance in creation and level-up prompts. A document can describe ranks, abilities, exceptions or an entire build in ordinary language. No mechanical fields, conversion or validation are required.

Allow individual opt-outs from shared guidance. Pass the user’s priority order to the AI and favor personal guidance over shared guidance. Preserve explicit memo facts. Do not parse prose into executable rules or field conflicts.

Open the same Progression Manager from Character Creator, Quick Start, the character sheet, the party panel, the level-up window and Multihog Settings. Show the relevant character or party on entry and manage the reusable library from Settings. Give Progression its own top-level section in Settings.

Replace the old reference document manager with the new library. Start with bundled rules and user-created documents only.

Document changes apply to future level-ups. Keep pending choices unless the player explicitly regenerates them with the new documents. Preserve XP, existing rolls and completed levels either way. Disabling the last applicable document returns that character to this same no-document behavior.

# Campaign creation and recruitment

Character Creator and Quick Start write ordinary editable memo entries. A player can paste a character or add custom mechanics at any time. No document assignment, archetype classification or registration is required for the AI to recognize them.

Apply the same principle to recruitment and manual party edits. An unrecognized format may affect a display or automated calculation only.

# Core rules and award processing

## Archetype defaults

Each row lists the hit die, BAB track and strong saves. All other saves are weak.

- Heavy Martial — d12, full, Fortitude

- Martial — d10, full, Fortitude

- Skirmisher — d8, moderate, Reflex

- Hybrid — d8, moderate, Fortitude and Will

- Specialist — d8, moderate, Reflex and Will

- Spellcaster — d6, slow, Will

- Noncombatant — d6, minimal, Will

## Advancement rules

Grant one normal skill budget at level 1. Permanent INT changes affect future budgets only. Apply the per-level Constitution rule in Hit points.

For generated characters, suggest XP in the selected level’s range. Level 20 has no upper threshold. Resolve earned levels in order. Never reject a memo edit over a level or XP mismatch.

## Award processing

Reserve PARTY for group awards. Require a positive safe integer amount and a nonempty reason. For individual awards, match the name against the active memo roster for the originating turn. Ignore case, trim whitespace and collapse repeated spaces. Require exactly one match with an existing actor UUID. Reject unknown or ambiguous names. Record the award against that UUID and reuse it for unchanged awards on edits or swipes, even after a rename. Individual grants bypass every distribution mode. Hide valid tags in rendered prose and retain the source for edits.

In src/multihog/combat-chain.js, remove XP tags from the prompt copy of prior narration before taking the last 8,000 characters for ‘Already narrated’. Preserve the raw prefix, checkpoint offsets and assembled source. Filtering has no award side effects. Process the final assembled outer turn once, including all combat segments. Never open level-up UI during a segment. Queue automatic choices without AI calls until the player accepts the result by continuing play or explicitly opening the level-up flow. Recheck the selected variant before committing results.

For unsupported campaigns, show a new-campaign notice and block progression writes before initialization. Never infer missing records or convert old data. Determine campaign support independently of memo formatting. A missing character field never makes a campaign unsupported.

## Bench reward scale

The baseline for a standard successful assignment is 10% of the companion’s current level span. Multiply by task weight (routine 0, minor 0.5, standard 1, major 2) and the agreed outcome multiplier. Round down once. At the level cap, grant no progression XP.

# Implementation and playtesting

Use fresh campaigns for live tests. Keep backups and user data out of Git. Back up and verify affected databases before any schema change.

## Delivery milestones

1. Create the dedicated branch. Test calculator outputs against fixed examples. Verify level 12 suggests all three rewards, retries keep the HP roll and calculator calls leave the memo unchanged.

2. Keep chat writes revision-checked. Reuse existing identity bindings for automated awards where available. Test pasted companions, arbitrary new fields, duplicate names, renames and rejoining without requiring a second sheet.

3. Replace chat-wide level checks with per-character awards and pending levels. Test simultaneous level-ups, edits, swipes and retries. Verify plain prose grants no XP and replaying the same response cannot double an award.

4. Connect the text library to all six entry points. Test prompt inclusion, priority, opt-outs and per-chat switching.

5. Test creation and level-up with custom guidance, no documents and unconventional memo entries. Verify the AI sees the user’s wording and the framework never rejects an edit because it diverges from guidance. Test an explicit exception to normal BAB scaling and a sheet with no recognizable BAB. Both must remain usable without forced normalization. Test a fresh chat with no documents, then enable and disable the last document and regenerate pending choices. Verify no document text is injected, no setup prompt blocks progress and XP and rolls remain intact.

6. Run extension tests, ESLint on changed JavaScript, storage and recovery suites and git diff --check. Restart the server for live tests. Keep each milestone in a focused commit and leave the branch unmerged during playtesting.

# Release checks

Use SQLite as the sole authority. Keep transactions synchronous and revision-checked. Reject stale writes with 409. Test duplicate deliveries, delayed saves and chat switches. Keep histories bounded and preserve unknown fields.

Verify the tracker, repository and Level-Up Agent agree on one XP owner. Key rewards by stable chat, message, response variant and actor IDs. Confirm no duplicate grants after a retry, restart or return from the bench.

Put a valid award in the first combat segment. Verify the next prompt contains no award text or partial tag at the truncation boundary. Verify the assembled source retains the tag and grants XP exactly once at completion. Complete a multi-segment combat turn with awards in different segments. Verify no partial grants or mid-turn prompts. Swipe away before continuing and confirm zero companion advancement calls. Return and continue to resolve each pending level once.

At level 5, verify a standard bench success earns 750 XP and a failure earns 187 XP. Verify a hand-edited level 5 entry with 0 XP remains editable. Award 900 XP to a new level 1 character and verify level 2 completes before level 3.

With stored contributions 6 and 2, changing CON from −1 to −2 changes their total from 6 to 5, a loss of 1 HP. Reversing the change restores 6. Test a manually edited memo, case and spacing variations, unknown names and duplicate names. Verify a unique match receives an individual award in player-only mode and that renaming the actor and replaying the swipe preserves the original recipient. Test permanent INT loss without removing ranks and permanent CON loss with a 1 HP floor per level. Verify an unsupported campaign shows the notice without writes.

Run the extension’s npm test suite and relevant app-state, lorebook, chat, projection, migration and recovery tests. Verify the branch contains no user data. Check narrow screens for single-line button labels and wrapping groups.

Before merging, playtest new campaigns through creation, recruitment, level-up, switching documents, changing swipes and returning companions. Keep the branch available for extended user testing. Test an invented skill with no recognized syntax through save, reload and level-up. Confirm the original text survives and reaches the AI.

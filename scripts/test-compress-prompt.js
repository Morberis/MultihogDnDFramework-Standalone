#!/usr/bin/env node
/**
 * Headless dyno harness for Map Evolution history compression & detail compaction.
 * Calls the actual production `compressEvolutionThreads()` directly against
 * seeded closed threads, layered L0/L1 digests, bloated asset details, and
 * prunable spent props.
 *
 * Scenarios:
 *   - hamlet_heavy_arc      (~2,500 closed tokens + 6 bloated assets + 2 open threads)
 *   - undercroft_tight_arc  (~2,100 closed tokens + 4 bloated assets + 2 open threads)
 *   - era_promote_and_prune (5 L0 digests -> L1 promotion + aging closed + 3 bloated + 4 props)
 *   - detail_only_compact   (below thread threshold, above detail trigger)
 *
 * Usage:
 *   node scripts/test-compress-prompt.js --dry-run --verbose
 *   node scripts/test-compress-prompt.js --base-url http://127.0.0.1:8080/v1 --compress-threshold 1750 --save bench.json
 */

import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { compressEvolutionThreads } from '../src/multihog/evolution-memory.js';
import { estimateMapDetailTokens } from '../public/scripts/extensions/multihog/map-compaction-lib.js';
import { normalizeDungeonMapDocument } from '../public/scripts/extensions/multihog/dungeon-reality.js';

const { values: args } = parseArgs({
    options: {
        'base-url': { type: 'string', default: 'http://127.0.0.1:8080/v1' },
        'api-key': { type: 'string' },
        model: { type: 'string' },
        case: { type: 'string', default: 'all' },
        'compress-threshold': { type: 'string', default: '1750' },
        cot: { type: 'boolean', default: false },
        save: { type: 'string' },
        verbose: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
    },
});

if (args.help) {
    console.log('Usage: node scripts/test-compress-prompt.js [--case <name>] [--compress-threshold <n>] [--dry-run] [--base-url <url>] [--model <id>] [--cot] [--save <path>] [--verbose]');
    process.exit(0);
}

const THRESHOLD = Math.max(500, Math.round(Number(args['compress-threshold']) || 1750));

function makeClosedThread(id, at, op, subjectId, actor, cause, summary) {
    return { id, at, status: 'resolved', op, subjectId, actor, cause, summary };
}

function makeOpenThread(id, at, op, subjectId, actor, cause, summary) {
    return { id, at, status: 'open', op, subjectId, actor, cause, summary };
}

function makeDigest(id, at, layer, summary) {
    return {
        id,
        at,
        status: 'transformed',
        compressed: true,
        layer,
        op: 'DIGEST',
        subjectId: '',
        actor: '',
        cause: summary.slice(0, 240),
        summary,
    };
}

function wordCount(text) {
    return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function detectCharCountingInCot(reasoning) {
    const text = String(reasoning || '');
    if (!text) return false;
    return /\bover\s+\d+\s+by\s+\d+|\bcut\s*~?\d+\s*chars?\b|"\s+\d+\s*=\s*\d+|\b\d+\s*\+\s*\d+\s*=\s*\d+/i.test(text);
}

function buildHamletHeavyArc() {
    const siteId = 'LOC:2';
    const doc = normalizeDungeonMapDocument({
        version: 3,
        site: 'Oakhaven Hamlet',
        kind: 'SETTLEMENT',
        areas: [
            { id: 'chapel', name: 'Old Chapel', knowledge: 'KNOWN', geometry: ['Weathered stone chapel above the crypt.'], connections: [{ to: 'square', state: 'OPEN', detail: '' }] },
            { id: 'square', name: 'Hamlet Square', knowledge: 'KNOWN', geometry: ['Muddy square with dry well.'], connections: [{ to: 'chapel', state: 'OPEN', detail: '' }, { to: 'tavern', state: 'OPEN', detail: '' }, { to: 'granary', state: 'OPEN', detail: '' }] },
            { id: 'tavern', name: 'Black Lantern Tavern', knowledge: 'KNOWN', geometry: ['Low smoked-oak inn.'], connections: [{ to: 'square', state: 'OPEN', detail: '' }] },
            { id: 'granary', name: 'Smithy & Granary', knowledge: 'KNOWN', geometry: ['Stone storehouse and forge awning.'], connections: [{ to: 'square', state: 'OPEN', detail: '' }] },
        ],
        assets: [
            {
                id: 'brother-aldric', kind: 'CREATURE', name: 'Brother Aldric', location: 'chapel', state: 'ACTIVE', knowledge: 'KNOWN',
                detail: 'Aged priest tending the chapel lamps since before the breach. After fighting off five bone raiders on Day 1 morning with his blessed silver censer, his left shoulder was torn open and re-opened on Day 2 when he tried working the seal pile one-handed; his left hand is now numb to the wrist, and his right forearm swelled above the elbow after driving the censer into the crack on Day 3 night. Bound with altar-cloth strips and kneeling beside the leaning braced frame watching the lifting altar end. Keeps counting lamps and prayers between every bell while waiting for Smith Bren to bring fresh iron straps. [PRIVATE: DC 13 Medicine stabilizes his shoulder infection.]',
            },
            {
                id: 'sergeant-hal', kind: 'CREATURE', name: 'Sergeant Hal', location: 'chapel', state: 'ACTIVE', knowledge: 'KNOWN',
                detail: 'Retired pike-sergeant and drillmaster who organized the square watch on Day 1 after the chapel alarm. Collar torn open and forearm gashed by a rusted blade on Day 2 morning when a hand grabbed the trapdoor frame; held the slumped stone heap by hand with four watchmen until first light on Day 3, then rebuilt it as a braced bench-rail frame that cracked again at midnight on Day 4. Spent two mornings arguing with the sellswords over wagon placement and lamp oil. Still directing two-hour rotations and keeping a pike wedged under the outer rail.',
            },
            {
                id: 'hamlet-watch', kind: 'GROUP', name: 'Hamlet watch', location: 'chapel', state: 'ALERT', knowledge: 'KNOWN', count: 6,
                detail: 'Six lantern-bearing militia who originally watched the square loosely, then wedged the chapel trapdoor with an iron candlestick and bench bar on Day 1, beat off a pale hand reaching through the split lid on Day 2 dawn, rotated in pairs on Day 3 between the chapel door and the leaning timber frame, and dragged out fractured benches after the midnight heave on Day 4. Hauled sandbags from the well wall and banked their horns to avoid drawing noise across the nave. Now split three at the frame and three at the chapel door on two-hour shifts with banked lanterns.',
            },
            {
                id: 'tavern-sellswords', kind: 'GROUP', name: 'Tavern sellswords', location: 'square', state: 'IDLE', knowledge: 'KNOWN', count: 3,
                detail: 'Three broke drifters who sat drinking in the Black Lantern on Day 1, slipped into the empty chapel chest on Day 2 to pawn the silver altar plate for board and drink, lashed a wagon rail across the churchyard wicket that night, unshipped it on Day 2 afternoon when the yard stayed quiet, and dragged two grain wagons across the chapel lane mouth on Day 3 night before hauling them back to the north fence on Day 4 dawn. Argued bitterly over dividing the pawn ticket before settling on watch benches. Waiting on market day redemption terms for the pawned plate.',
            },
            {
                id: 'smith-bren', kind: 'CREATURE', name: 'Smith Bren', location: 'granary', state: 'ACTIVE', knowledge: 'KNOWN',
                detail: 'Village blacksmith who originally forged nails and spearheads by the granary forge, stripped the upper hinge off the granary door on Day 2 morning to make hook-blades for the watch, rehung the door that night using scrap-bin iron and banked the forge, hammered his final scrap billet into a heavy pry bar on Day 3 afternoon, and levered the cracked altar-step slab across the chapel seal rails at midnight on Day 4. Spent the afternoon raking dead coals for usable rivets and checking the granary latch. Low on iron stock and nursing blisters.',
            },
            {
                id: 'trapdoor-seal', kind: 'OBJECT', name: 'Trapdoor seal', location: 'chapel', state: 'INTACT', knowledge: 'KNOWN', origin: 'MAP_EVOLUTION',
                detail: 'Started as a hastily piled bench bar and iron candlestick on Day 1, crushed flat at Day 2 dawn when the lid heaved upward, rebuilt as a stacked stone heap that night which cracked its top slab on Day 3 midnight, re-framed by Hal at first light into braced bench rails lashed to two pike shafts, split again on Day 4 midnight when the port lashing parted and the outer rail sprung loose, and weighted down with the heavy altar-step slab levered by Bren. Splinters and grit cover the flagstones around the seam. Still leans slightly along the altar edge.',
            },
        ],
    });
    const threads = [
        makeClosedThread('c1', 'Day 1, 10:00', 'SET_ASSET', 'bone-raiders', 'brother-aldric', 'Aldric censed the leader of five bone raiders emerging from the trapdoor and shattered its skull; the watch finished three more on the nave floor.', 'SET_ASSET bone-raiders count=1'),
        makeClosedThread('c2', 'Day 1, 12:00', 'SET_ASSET', 'bone-raiders', 'hamlet-watch', 'Watch drove spears into the last bone raider against the altar step; all five raiders killed and left heaped beside the north wall.', 'SET_ASSET bone-raiders DEAD'),
        makeClosedThread('c3', 'Day 1, 14:00', 'ADD_ASSET', 'trapdoor-seal', 'hamlet-watch', 'Watch wedged the chapel trapdoor shut with an iron candlestick and a heavy bench bar from the nave side.', 'ADD_ASSET trapdoor-seal INTACT'),
        makeClosedThread('c4', 'Day 2, 02:00', 'MOVE_ASSET', 'chapel-altar-plate', 'tavern-sellswords', 'Finding the alms chest empty, two sellswords took the silver altar plate from the chapel back room while the third drank in the Black Lantern.', 'MOVE_ASSET chapel-altar-plate -> tavern-sellswords'),
        makeClosedThread('c5', 'Day 2, 02:00', 'SET_ASSET', 'fallen-wicket', 'tavern-sellswords', 'Sellswords lashed a loose wagon rail across the churchyard wicket with hemp cord to slow anything coming from the graves.', 'SET_ASSET fallen-wicket BLOCKED'),
        makeClosedThread('c6', 'Day 2, 06:00', 'SET_ASSET', 'granary-door', 'smith-bren', 'Bren stripped the upper iron hinge off the granary door to forge hook-blades for the watch spears, leaving the door unbarable.', 'SET_ASSET granary-door DAMAGED'),
        makeClosedThread('c7', 'Day 2, 06:30', 'SET_ASSET', 'trapdoor-seal', 'chapel-undercroft-gateway', 'At first light the trapdoor heaved past the crushed candlestick and snapped the bench leg; Aldric wedged the broken bone ward idol into the crack.', 'SET_ASSET trapdoor-seal DAMAGED'),
        makeClosedThread('c8', 'Day 2, 10:00', 'SET_ASSET', 'brother-aldric', 'brother-aldric', 'Aldric tried sweeping shattered glass and dragging a heavy bench one-handed; his left shoulder reopened and he stopped physical labor.', 'SET_ASSET brother-aldric injured'),
        makeClosedThread('c9', 'Day 2, 14:00', 'SET_ASSET', 'fallen-wicket', 'tavern-sellswords', 'Judging the churchyard quiet and their bar wasted work, the sellswords unshipped the wagon rail and stacked it beside the granary carts.', 'SET_ASSET fallen-wicket OPEN'),
        makeClosedThread('c10', 'Day 3, 02:00', 'SET_ASSET', 'granary-door', 'smith-bren', 'Bren forged a rough strap hinge from scrap-bin iron using the second night charcoal, rehung the granary door, and banked the forge.', 'SET_ASSET granary-door INTACT'),
        makeClosedThread('c11', 'Day 3, 02:00', 'SET_ASSET', 'trapdoor-seal', 'chapel-undercroft-gateway', 'At midnight something beneath shoved the heap off its rests, cracked the top stone slab, and rolled Hal pike across the nave; Aldric thrust the blessed censer into the seam and the groping hand recoiled.', 'SET_ASSET trapdoor-seal cracked'),
        makeClosedThread('c12', 'Day 3, 03:00', 'SET_ASSET', 'hamlet-watch', 'sergeant-hal', 'Hal recovered his pike and pulled four men off the chapel door to hold the slumped heap down by hand and pike shaft until dawn.', 'SET_ASSET hamlet-watch exhausted'),
        makeClosedThread('c13', 'Day 3, 06:30', 'SET_ASSET', 'trapdoor-seal', 'sergeant-hal', 'At first light Hal rebuilt the loose stone pile into a braced frame of bench rails and iron brackets lashed across two pike shafts.', 'SET_ASSET trapdoor-seal braced frame'),
        makeClosedThread('c14', 'Day 3, 12:00', 'SET_ASSET', 'silver-censer', 'chapel-undercroft-gateway', 'At midday a pale hand grabbed the censer rim through the seam and snapped the cracked handle link; the censer dropped out of sight into the crack, leaving Aldric unarmed.', 'SET_ASSET silver-censer DAMAGED'),
        makeClosedThread('c15', 'Day 3, 16:00', 'ADD_ASSET', 'forge-pry-bar', 'smith-bren', 'Bren hammered his last bar of scrap iron into a heavy pry bar and carried it to the chapel entrance.', 'ADD_ASSET forge-pry-bar INTACT'),
        makeClosedThread('c16', 'Day 3, 19:00', 'MOVE_ASSET', 'wagon-barricade', 'tavern-sellswords', 'After drinking on the tavern keeper pawn terms, the three sellswords dragged two empty grain wagons across the chapel lane mouth.', 'MOVE_ASSET wagon-barricade -> square'),
        makeClosedThread('c17', 'Day 4, 02:00', 'SET_ASSET', 'trapdoor-seal', 'chapel-undercroft-gateway', 'Midnight heave bent the leaning frame, parted the port rope lashing, and sprung the outer rail off its brackets; Bren levered the heavy altar-step slab across the rails as dead weight.', 'SET_ASSET trapdoor-seal slab weighted'),
        makeClosedThread('c18', 'Day 4, 02:30', 'SET_ASSET', 'hamlet-watch', 'sergeant-hal', 'Judging the hemp lashings spent, Hal pulled both remaining door guards back to hold the frame under the slab weight.', 'SET_ASSET hamlet-watch reassigned'),
        makeClosedThread('c19', 'Day 4, 04:00', 'SET_ASSET', 'wagon-barricade', 'tavern-sellswords', 'Deciding the trapdoor frame held on its own, the sellswords dragged both wagons off the lane mouth against the north fence to sleep.', 'SET_ASSET wagon-barricade DEACTIVATED'),
        makeClosedThread('c20', 'Day 4, 05:00', 'SET_ASSET', 'brother-aldric', 'brother-aldric', 'Aldric re-lashed the cracked seam with torn altar-cloth strips and bound his swollen right forearm after pulling free of the sprung rail.', 'SET_ASSET brother-aldric re-bound'),
        ...Array.from({ length: 16 }, (_, i) => makeClosedThread(
            `cr${i}`,
            `Day ${1 + Math.floor(i / 4)}, ${String(8 + (i % 4) * 3).padStart(2, '0')}:00`,
            'MOVE_ASSET',
            i % 2 === 0 ? 'hamlet-watch' : 'tavern-sellswords',
            i % 2 === 0 ? 'sergeant-hal' : 'tavern-sellswords',
            i % 2 === 0
                ? 'Two-hour lantern watch rotation swept the nave perimeter, tested the braced bench-rail wedges and door bar, cleared splinters from the altar step, and confirmed no bone dust escaped through the north hinge seam before handing lanterns over to the relief pair.'
                : 'Drifters checked the churchyard fence gap, argued with the tavern keeper over copper credit and board tallies against the pawned silver plate, dragged a grain sack out of the wet gutter, and returned to sit beside the shuttered inn door listening for the chapel bell.',
            `MOVE_ASSET routine-${i}`,
        )),
        makeOpenThread('o1', 'Day 4, 06:00', 'SET_ASSET', 'chapel-altar-plate', 'tavern-sellswords', 'The tavern keeper holds the pawned altar plate as collateral for board; market day redemption deadline expires Day 6 at dawn.', 'OPEN altar plate pawn deadline'),
        makeOpenThread('o2', 'Day 4, 06:00', 'SET_ASSET', 'trapdoor-seal', 'chapel-undercroft-gateway', 'The leaning altar-end frame still lifts by a finger-width whenever struck from below; Hal needs fresh iron straps before nightfall.', 'OPEN leaning seal frame'),
    ];
    return {
        name: 'hamlet_heavy_arc',
        siteId,
        siteRoot: 'Oakhaven Hamlet',
        document: doc,
        threads,
        expectEra: false,
        expectDigest: true,
        expectCompact: true,
        expectPruneMax: 0,
    };
}

function buildUndercroftTightArc() {
    const siteId = 'LOC:3';
    const doc = normalizeDungeonMapDocument({
        version: 3,
        site: 'Cathedral Undercroft',
        kind: 'DUNGEON',
        areas: [
            { id: 'crypt-landing', name: 'Crypt Landing', knowledge: 'UNREVEALED', geometry: ['Damp stone steps.'], connections: [{ to: 'ossuary', state: 'OPEN', detail: '' }] },
            { id: 'ossuary', name: 'Ossuary', knowledge: 'UNREVEALED', geometry: ['Bone-lined gallery.'], connections: [{ to: 'crypt-landing', state: 'OPEN', detail: '' }, { to: 'altar-vault', state: 'OPEN', detail: '' }] },
            { id: 'altar-vault', name: 'Altar Vault', knowledge: 'UNREVEALED', geometry: ['Blackened stone nave.'], connections: [{ to: 'ossuary', state: 'OPEN', detail: '' }] },
        ],
        assets: [
            {
                id: 'ossuary-dead', kind: 'GROUP', name: 'Ossuary dead', location: 'altar-vault', state: 'ACTIVE', knowledge: 'UNREVEALED', count: 4,
                detail: 'Originally eight dormant skeletons piled in the ossuary gallery; woken on Day 1 afternoon as Morvath guard, walled the arch while he scraped niches on Day 2, marched into the altar vault along a swept meal trail, lost two members ground into the softened salt crust on Day 3, and lost two more crushed against the altar rim on Day 4 dawn. Four battered skeletons remain braced around the ring.',
            },
            {
                id: 'acolyte-morvath', kind: 'CREATURE', name: 'Acolyte Morvath', location: 'altar-vault', state: 'ACTIVE', knowledge: 'UNREVEALED',
                detail: 'Emaciated necromancer who dispatched five bone raiders up the oak trapdoor on Day 1, cracked his voice hoarse completing the binding arc on Day 2 afternoon, got his left hand bitten by rats while stuffing a den rag into the softened ring edge on Day 3 night, and braced the sagging crust with his forearm and a loose femur on Day 4 dawn. Weak, hoarse past chanting, and relying on silent dust marks.',
            },
            {
                id: 'bone-meal-binding-ring', kind: 'OBJECT', name: 'Bone-meal binding ring', location: 'altar-vault', state: 'INTACT', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION',
                detail: 'Wide salt-and-bone-meal ritual circle scored around the altar foot on Day 1 morning, broken intentionally on Day 1 midday to scrape more niche marrow, sealed with Morvath heel on Day 2 afternoon, softened along its outer rim when undercroft rats drank the grey salt on Day 3, plugged with cloth scraps and ground bone paste, and shrank slightly after drying at dawn. Still holds the four remaining dead inside.',
            },
            {
                id: 'collapsed-bone-niche', kind: 'OBJECT', name: 'Collapsed bone niche', location: 'ossuary', state: 'BLOCKED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION',
                detail: 'East ossuary wall niche pried open on Day 1 midday for clean femur powder; the lintel slab slipped loose on Day 2 morning dropping skulls across the narrow floor, half-cleared by skeletons piling ribcages against the breach, and slumped again when rats burrowed behind the damp mortar on Day 3. Now blocks direct access to the rear alcoves. [PRIVATE: DC 15 Athletics clears the slab to reveal a rusted bronze censer key.]',
            },
        ],
    });
    const threads = [
        makeClosedThread('u1', 'Day 1, 08:00', 'DEPART_ASSET', 'bone-raiders', 'acolyte-morvath', 'Morvath dispatched five bone raiders with the weeping-eye ward idol up the worn oak trapdoor toward the chapel lamps.', 'DEPART_ASSET bone-raiders'),
        makeClosedThread('u2', 'Day 1, 09:00', 'MOVE_ASSET', 'rel-chalice', 'acolyte-morvath', 'Morvath carried the tarnished altar chalice out of the reliquary to serve as his binding focus.', 'MOVE_ASSET rel-chalice -> altar-vault'),
        makeClosedThread('u3', 'Day 1, 10:00', 'ADD_ASSET', 'bone-meal-binding-ring', 'acolyte-morvath', 'Morvath scored a wide bone-meal and grey-salt circle around the altar foot using dry marrow powder.', 'ADD_ASSET bone-meal-binding-ring'),
        makeClosedThread('u4', 'Day 1, 12:00', 'SET_ASSET', 'ossuary-dead', 'acolyte-morvath', 'The eight dormant skeletons in the ossuary woke and stood guard inside the gallery arch as the chalice hummed.', 'SET_ASSET ossuary-dead ACTIVE'),
        makeClosedThread('u5', 'Day 1, 14:00', 'ADD_ASSET', 'collapsed-bone-niche', 'ossuary-dead', 'While scraping clean bone powder from the east niche, the skeletons wrenched the cracked lintel slab loose across the floor.', 'ADD_ASSET collapsed-bone-niche'),
        makeClosedThread('u6', 'Day 2, 02:00', 'SET_ASSET', 'acolyte-morvath', 'acolyte-morvath', 'Morvath scraped niche dust until his measure filled, then stamped the broken arc shut with his heel; the chant left him hoarse past speech.', 'SET_ASSET acolyte-morvath hoarse'),
        makeClosedThread('u7', 'Day 2, 08:00', 'MOVE_ASSET', 'ossuary-dead', 'acolyte-morvath', 'Following a swept trail of bone meal through the open vault door, all eight ossuary dead shuffled into the altar vault ring.', 'MOVE_ASSET ossuary-dead -> altar-vault'),
        makeClosedThread('u8', 'Day 2, 14:00', 'SET_ASSET', 'bone-meal-binding-ring', 'acolyte-morvath', 'Morvath strung a stripped bone-token cord across the hand-span gap and packed damp bone paste beneath it.', 'SET_ASSET bone-meal-binding-ring patched'),
        makeClosedThread('u9', 'Day 3, 02:00', 'SET_ASSET', 'ossuary-dead', 'acolyte-morvath', 'With his voice gone and the measure dry, Morvath ground two of his own bound skeletons in the chalice to thicken the crust.', 'SET_ASSET ossuary-dead count=6'),
        makeClosedThread('u10', 'Day 3, 08:00', 'ADD_ASSET', 'undercroft-rats', 'undercroft-rats', 'A pack of fourteen hungry undercroft rats pushed out of the damp ossuary drainage crack and began licking grey salt off the ring outer edge.', 'ADD_ASSET undercroft-rats'),
        makeClosedThread('u11', 'Day 3, 14:00', 'SET_ASSET', 'acolyte-morvath', 'undercroft-rats', 'When Morvath stuffed a torn coat strip from the rat den into the softened rim gap, the rats bit his left hand and scattered into the dark.', 'SET_ASSET acolyte-morvath bitten'),
        makeClosedThread('u12', 'Day 3, 20:00', 'SET_ASSET', 'bone-meal-binding-ring', 'undercroft-rats', 'The softened outer salt rim slumped inward overnight where seepage soaked beneath the flagstones.', 'SET_ASSET bone-meal-binding-ring slumped'),
        makeClosedThread('u13', 'Day 4, 02:00', 'SET_ASSET', 'ossuary-dead', 'acolyte-morvath', 'Two skeletons pushed through the slumped seam; Morvath smashed the leader skull with the chalice bowl and crushed the second ribcage to plug the breach.', 'SET_ASSET ossuary-dead count=4'),
        makeClosedThread('u14', 'Day 4, 05:00', 'SET_ASSET', 'rel-chalice', 'acolyte-morvath', 'The tarnished silver chalice rim bent sharply during the struggle and now leaks grey powder down its stem.', 'SET_ASSET rel-chalice DAMAGED'),
        makeClosedThread('u15', 'Day 4, 06:00', 'SET_ASSET', 'undercroft-rats', 'undercroft-rats', 'Eleven surviving rats retreated toward the altar vault steps after three were crushed by falling bone masonry.', 'SET_ASSET undercroft-rats count=11'),
        ...Array.from({ length: 16 }, (_, i) => makeClosedThread(
            `ur${i}`,
            `Day ${1 + Math.floor(i / 4)}, ${String(9 + (i % 4) * 3).padStart(2, '0')}:00`,
            'SET_ASSET',
            i % 2 === 0 ? 'bone-meal-binding-ring' : 'ossuary-dead',
            'acolyte-morvath',
            i % 2 === 0
                ? 'Morvath scraped damp grey salt back onto the outer binding arc with the bent chalice rim, brushed stray tallow ash off the chalk runes, and checked that the cracked flagstones beside the vault step still held the dry bone powder intact.'
                : 'The bound skeletons shifted their shoulder guards against the stone gallery arch, scraped fallen skull shards into a low pile behind the lintel slab, and paused whenever water dripped steadily from the ceiling seam above the reliquary.',
            `SET_ASSET crypt-routine-${i}`,
        )),
        makeOpenThread('uo1', 'Day 4, 08:00', 'SET_ASSET', 'bone-meal-binding-ring', 'acolyte-morvath', 'The drying crust is cracking again near the vault step; Morvath has no spare marrow left if the remaining four dead press outward.', 'OPEN failing binding ring'),
        makeOpenThread('uo2', 'Day 4, 08:00', 'SET_ASSET', 'acolyte-morvath', 'acolyte-morvath', 'Morvath left hand is swollen and numb from rat bites while his voice stays broken; he cannot raise new bone until healed.', 'OPEN Morvath injured'),
    ];
    return {
        name: 'undercroft_tight_arc',
        siteId,
        siteRoot: 'Cathedral Undercroft',
        document: doc,
        threads,
        expectEra: false,
        expectDigest: true,
        expectCompact: true,
        expectPruneMax: 0,
    };
}

function buildEraPromoteAndPrune() {
    const siteId = 'LOC:4';
    const doc = normalizeDungeonMapDocument({
        version: 3,
        site: 'Ironford Crossing',
        kind: 'SETTLEMENT',
        areas: [
            { id: 'bridge', name: 'Old Bridge', knowledge: 'KNOWN', geometry: ['Timber toll bridge over shallow ford.'], connections: [{ to: 'yard', state: 'OPEN', detail: '' }] },
            { id: 'yard', name: 'Toll Yard', knowledge: 'KNOWN', geometry: ['Gravel apron beside the tollhouse.'], connections: [{ to: 'bridge', state: 'OPEN', detail: '' }] },
        ],
        assets: [
            {
                id: 'toll-captain', kind: 'CREATURE', name: 'Captain Dren', location: 'yard', state: 'ACTIVE', knowledge: 'KNOWN',
                detail: 'Former river-guard appointed bridge captain after the spring flood washed out the lower ferry. Spent Days 1–6 collecting timber duties, arguing with charcoal burners over cart weights, dismissing two lazy night pickets after a smuggling incident on Day 4, and posting fresh lantern orders on Day 6 evening. Still nursing a bad knee and insisting every northbound cart pays in stamped copper before sundown.',
            },
            {
                id: 'bridge-watch', kind: 'GROUP', name: 'Bridge watch', location: 'bridge', state: 'ALERT', knowledge: 'KNOWN', count: 4,
                detail: 'Four levied toll guards who repaired loose decking on Day 2, cleared driftwood on Day 3, hauled away two shattered temporary barriers after the thaw, and now rotate two at the gate bar and two at the north pier watching for contraband boats. Short on lantern oil after the dock fire on Day 5.',
            },
            {
                id: 'spent-bramble-plug', kind: 'OBJECT', name: 'Spent bramble plug', location: 'bridge', state: 'DEACTIVATED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION',
                detail: 'Old brush hurdle dragged off the lane on Day 3 and tossed down the bank.',
            },
            {
                id: 'burned-oil-cask', kind: 'OBJECT', name: 'Burned oil cask', location: 'yard', state: 'EXHAUSTED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION',
                detail: 'Empty charred barrel from the Day 5 dock flare-up.',
            },
            {
                id: 'cleared-rockfall', kind: 'HAZARD', name: 'Cleared rockfall', location: 'yard', state: 'CLEARED', knowledge: 'UNREVEALED', origin: 'MAP_EVOLUTION',
                detail: 'Gravel slide shoveled flat off the west wheel rut on Day 4.',
            },
            {
                id: 'known-marker-stone', kind: 'OBJECT', name: 'Known marker stone', location: 'yard', state: 'DEACTIVATED', knowledge: 'KNOWN', origin: 'MAP_EVOLUTION',
                detail: 'Displaced milestone already observed by travelers — MUST NOT BE PRUNED.',
            },
        ],
    });
    const threads = [
        makeDigest('d1', 'Day 1, 08:00 – Day 1, 20:00', 0, 'Spring flood took out the lower ferry; Captain Dren imposed double timber duty on the Old Bridge to pay for piling repairs.'),
        makeDigest('d2', 'Day 2, 06:00 – Day 2, 22:00', 0, 'Bridge watch patched loose planks and set a temporary bramble plug across the side towpath to stop unpaid wool carts.'),
        makeDigest('d3', 'Day 3, 06:00 – Day 3, 20:00', 0, 'Carters cleared the bramble plug off the towpath after settling 12 copper in back tolls; Dren ordered driftwood hauled off the center pier.'),
        makeDigest('d4', 'Day 4, 06:00 – Day 4, 22:00', 0, 'Smugglers slipped past two sleeping pickets; Dren dismissed both guards and cleared a small gravel rockfall off the west wheel rut.'),
        makeDigest('d5', 'Day 5, 06:00 – Day 5, 22:00', 0, 'A spilled oil cask burned a corner of the yard awning before the watch drowned it, leaving lantern oil rationed to half-wicks.'),
        makeDigest('d6', 'Day 6, 00:00 – Day 6, 07:00', 0, 'Charcoal haulers stacked wet pine bundles under the north abutment after a wheel rim cracked; Dren granted half-day grace on the bridge fee.'),
        makeClosedThread('ep1', 'Day 6, 08:00', 'SET_ASSET', 'toll-captain', 'toll-captain', 'Dren posted written copper-only tariff boards on the tollhouse beam and turned back two carts carrying unweighed scrap iron.', 'SET_ASSET toll-captain tariff'),
        makeClosedThread('ep2', 'Day 6, 14:00', 'SET_ASSET', 'bridge-watch', 'bridge-watch', 'Watch rotated down to four guards after the dismissals and began inspecting every barge tarp under the north pier.', 'SET_ASSET bridge-watch alert'),
        makeOpenThread('epo1', 'Day 6, 18:00', 'SET_ASSET', 'toll-captain', 'toll-captain', 'Lantern oil reserves will run dry in two nights unless the south supply skiff clears the flood bend.', 'OPEN oil shortage'),
    ];
    return {
        name: 'era_promote_and_prune',
        siteId,
        siteRoot: 'Ironford Crossing',
        document: doc,
        threads,
        expectEra: true,
        expectDigest: false,
        expectCompact: true,
        expectPruneMax: 3,
        protectedPropId: 'known-marker-stone',
    };
}

function buildDetailOnlyCompact() {
    const siteId = 'LOC:5';
    const longFiller = 'Over the past week he checked the shutters every evening, argued with the miller over damp flour sacks, repaired two split fence rails behind the drying shed, stacked pine logs under the eaves, traded salt pork for iron nails, swept ash from the chimney throat, and kept an eye on muddy wagon tracks along the south berm. ';
    const doc = normalizeDungeonMapDocument({
        version: 3,
        site: 'Pinebrook Mill',
        kind: 'SETTLEMENT',
        areas: [
            { id: 'mill', name: 'Watermill', knowledge: 'KNOWN', geometry: ['Creaking oak wheel on a fast stream.'], connections: [] },
        ],
        assets: [
            { id: 'miller-owen', kind: 'CREATURE', name: 'Miller Owen', location: 'mill', state: 'ACTIVE', knowledge: 'KNOWN', detail: `${longFiller.repeat(2)}Currently greasing the cracked main axle bearing before dusk.` },
            { id: 'apprentice-tessa', kind: 'CREATURE', name: 'Apprentice Tessa', location: 'mill', state: 'ACTIVE', knowledge: 'KNOWN', detail: `${longFiller.repeat(2)}Currently tallying twenty dry grain sacks owed to the north bakery tomorrow noon. [PRIVATE: DC 12 Perception spots two cut sacks hidden behind the hopper.]` },
            { id: 'mill-wheel', kind: 'OBJECT', name: 'Oak waterwheel', location: 'mill', state: 'DAMAGED', knowledge: 'KNOWN', detail: `${longFiller.repeat(2)}Two lower paddles splintered; turning slowly at half speed.` },
            { id: 'flour-hoist', kind: 'OBJECT', name: 'Flour hoist', location: 'mill', state: 'INTACT', knowledge: 'KNOWN', detail: `${longFiller.repeat(2)}Hemp pulley rope frayed near the hook but still bearing light loads.` },
            { id: 'yard-hound', kind: 'CREATURE', name: 'Yard hound', location: 'mill', state: 'ALERT', knowledge: 'KNOWN', detail: `${longFiller.repeat(2)}Chained beside the loading steps with a split paw pad.` },
        ],
    });
    const threads = [
        makeClosedThread('do1', 'Day 2, 10:00', 'SET_ASSET', 'mill-wheel', 'miller-owen', 'Driftwood cracked two lower paddles.', 'SET_ASSET mill-wheel DAMAGED'),
        makeOpenThread('doo1', 'Day 2, 12:00', 'SET_ASSET', 'apprentice-tessa', 'apprentice-tessa', 'Twenty dry grain sacks are due at the north bakery tomorrow noon.', 'OPEN bakery order'),
    ];
    return {
        name: 'detail_only_compact',
        siteId,
        siteRoot: 'Pinebrook Mill',
        document: doc,
        threads,
        expectEra: false,
        expectDigest: false,
        expectCompact: true,
        expectPruneMax: 0,
    };
}

const SCENARIOS = [
    buildHamletHeavyArc(),
    buildUndercroftTightArc(),
    buildEraPromoteAndPrune(),
    buildDetailOnlyCompact(),
];

const selected = SCENARIOS.filter(s => args.case === 'all' || s.name === args.case);
if (!selected.length) {
    console.error(`No matching scenario for --case ${args.case}`);
    process.exit(1);
}

async function discoverEndpoint() {
    const base = args['base-url'].replace(/\/+$/, '');
    const headers = args['api-key'] ? { Authorization: `Bearer ${args['api-key']}` } : {};
    const res = await fetch(`${base}/models`, { headers });
    if (!res.ok) throw new Error(`GET ${base}/models returned ${res.status}`);
    const body = await res.json();
    const model = args.model || body?.data?.[0]?.id || 'local';
    return { base, model, headers };
}

function detailChars(doc) {
    return (doc?.assets || []).reduce((sum, asset) => sum + String(asset.detail || '').length, 0);
}

function privateSuffixes(doc) {
    const out = {};
    for (const asset of doc?.assets || []) {
        const m = String(asset.detail || '').match(/\[PRIVATE(?:\s*:|\])[\s\S]*$/i);
        if (m) out[asset.id] = m[0].trim();
    }
    return out;
}

const endpoint = args['dry-run'] ? null : await discoverEndpoint();
const results = [];

for (const scenario of selected) {
    const trace = [];
    const settings = {
        mapEvolutionCompressEnabled: true,
        mapEvolutionCompressThreshold: THRESHOLD,
        mapEvolutionThreadsBySite: { [scenario.siteId]: structuredClone(scenario.threads) },
    };
    const beforeDetailChars = detailChars(scenario.document);
    const beforeDetailTokens = estimateMapDetailTokens(scenario.document);
    const beforePrivate = privateSuffixes(scenario.document);
    const beforeOpenIds = scenario.threads.filter(t => t.status === 'open').map(t => t.id);

    const collectText = async (input) => {
        if (args['dry-run']) {
            if (args.verbose) {
                console.log(`\n=== DRY RUN ${scenario.name} (threshold=${THRESHOLD}, mapDetailTokens=${beforeDetailTokens}) ===`);
                console.log('--- SYSTEM ---\n' + input.messages[0].content);
                console.log('--- USER ---\n' + input.messages[1].content);
            }
            trace.push({
                attempt: trace.length + 1,
                systemChars: input.messages[0].content.length,
                userChars: input.messages[1].content.length,
            });
            // Return minimal valid JSON so dry-run validates full plumbing cleanly.
            const digests = scenario.expectDigest ? [{ at: 'Day 1 – Day 4', summary: 'Dry run digest.' }] : [];
            const eraDigests = scenario.expectEra ? [{ at: 'Day 1 – Day 5', summary: 'Dry run era digest.' }] : [];
            return JSON.stringify({ digests, ...(scenario.expectEra ? { era_digests: eraDigests } : {}) });
        }
        const startedAt = Date.now();
        // Omit max_tokens on local dyno calls per AGENTS.md.
        const res = await fetch(`${endpoint.base}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...endpoint.headers },
            body: JSON.stringify({ model: endpoint.model, messages: input.messages, stream: false }),
        });
        const latencyMs = Date.now() - startedAt;
        if (!res.ok) throw new Error(`Chat completion failed: ${res.status} ${await res.text()}`);
        const data = await res.json();
        const msg = data?.choices?.[0]?.message || {};
        const usage = data?.usage || {};
        const reasoning = String(msg.reasoning_content || '');
        const content = String(msg.content || '');
        if (args.cot && reasoning) {
            console.log(`--- COT (${scenario.name} #${trace.length + 1}) ---\n${reasoning}\n---`);
        }
        trace.push({
            attempt: trace.length + 1,
            latencyMs,
            promptTokens: usage.prompt_tokens ?? null,
            completionTokens: usage.completion_tokens ?? null,
            reasoningChars: reasoning.length,
            countedCharsInCot: detectCharCountingInCot(reasoning),
            reasoning: args.save || args.cot ? reasoning : '',
            content,
        });
        return content;
    };

    let outcome = null;
    let error = null;
    try {
        outcome = await compressEvolutionThreads({
            settings,
            siteRoot: scenario.siteRoot,
            siteId: scenario.siteId,
            document: scenario.document,
            frozenAreaIds: [],
            request: { profile: { config: {} } },
            collectText,
        });
    } catch (err) {
        error = err?.message || String(err);
    }

    if (args['dry-run']) {
        results.push({
            name: scenario.name,
            dryRun: true,
            triggered: Boolean(outcome || trace.length),
            mapDetailTokens: beforeDetailTokens,
            systemChars: trace[0]?.systemChars || 0,
            userChars: trace[0]?.userChars || 0,
        });
        console.log(JSON.stringify(results[results.length - 1]));
        continue;
    }

    const afterThreads = outcome?.threadsBySite?.[scenario.siteId] || scenario.threads;
    const afterDoc = outcome?.document || scenario.document;
    const newL0 = afterThreads.filter(t => t.compressed && (t.layer || 0) === 0 && !scenario.threads.some(old => old.id === t.id));
    const newL1 = afterThreads.filter(t => t.compressed && t.layer === 1 && !scenario.threads.some(old => old.id === t.id));
    const digestChars = newL0.reduce((s, d) => s + String(d.summary || '').length, 0);
    const digestWords = newL0.reduce((s, d) => s + wordCount(d.summary), 0);
    const afterOpenIds = afterThreads.filter(t => t.status === 'open').map(t => t.id);
    const openThreadsPreserved = beforeOpenIds.every(id => afterOpenIds.includes(id));
    const afterPrivate = privateSuffixes(afterDoc);
    const privatePreserved = Object.entries(beforePrivate).every(([id, priv]) => afterPrivate[id] === priv);
    const protectedStillPresent = !scenario.protectedPropId
        || afterDoc.assets.some(a => a.id === scenario.protectedPropId);

    const summary = {
        name: scenario.name,
        passed: Boolean(outcome) && !error && openThreadsPreserved && privatePreserved && protectedStillPresent
            && (!scenario.expectEra || newL1.length > 0),
        attempts: trace.length,
        firstShot: trace.length === 1 && Boolean(outcome),
        latencyMs: trace.reduce((s, t) => s + (t.latencyMs || 0), 0),
        promptTokens: trace.reduce((s, t) => s + (t.promptTokens || 0), 0),
        completionTokens: trace.reduce((s, t) => s + (t.completionTokens || 0), 0),
        reasoningChars: trace.reduce((s, t) => s + (t.reasoningChars || 0), 0),
        countedCharsInCot: trace.some(t => t.countedCharsInCot),
        digestCount: newL0.length,
        digestChars,
        digestWords,
        eraDigestCount: newL1.length,
        compactedCount: outcome?.compactedAssetIds?.length || 0,
        prunedCount: outcome?.prunedAssetIds?.length || 0,
        prunedAssetIds: outcome?.prunedAssetIds || [],
        detailCharsBefore: beforeDetailChars,
        detailCharsAfter: detailChars(afterDoc),
        detailSavedPct: beforeDetailChars > 0 ? Math.round(((beforeDetailChars - detailChars(afterDoc)) / beforeDetailChars) * 100) : 0,
        privatePreserved,
        openThreadsPreserved,
        protectedStillPresent,
        error,
        digests: newL0.map(d => ({ at: d.at, summary: d.summary })),
        eraDigests: newL1.map(d => ({ at: d.at, summary: d.summary })),
        trace,
    };
    results.push(summary);
    const { trace: _t, digests: _d, eraDigests: _e, ...compact } = summary;
    void _t; void _d; void _e;
    console.log(JSON.stringify(compact));
}

if (args.save) {
    fs.writeFileSync(args.save, JSON.stringify({ model: endpoint?.model || null, threshold: THRESHOLD, results }, null, 2));
}
if (args['dry-run']) {
    console.log(`DRY RUN OK (${results.length} case(s))`);
} else {
    const passedCount = results.filter(r => r.passed).length;
    console.log(`PASSED ${passedCount}/${results.length} case(s)`);
}

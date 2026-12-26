import { clampRelationshipValue, getNpcRelationshipMax }
    from '../../public/scripts/extensions/multihog/src/state/relationship-math.js';
import { MultihogStateError } from './errors.js';

const invalid = (message, path) => {
    throw new MultihogStateError(
        message,
        'LOREBOOK_AGENT_INVALID_ACTION',
        502,
        path ? { rule: 'commit_shape', path } : undefined,
    );
};

/** $record:N is local to this commit only; it is never an entity identity or a persisted key. */
export function prepareInitialNpcRelationships(args, settings, now = Date.now()) {
    const initial = new Map();
    for (const [itemIndex, item] of (args.rel || []).entries()) {
        if (!settings.npcRelationshipBars) {
            invalid('rel is unavailable because NPC relationship bars are disabled for this campaign. Omit rel.', 'rel');
        }
        const rawId = typeof item.id === 'string' ? item.id.trim() : '';
        const match = rawId.match(/^(?:NPC:)?\$record:(0|[1-9]\d*)$/i);
        if (!match) {
            if (/^NPC:[1-9]\d*$/i.test(rawId)) {
                invalid(`rel[${itemIndex}].id (${rawId}) refers to an existing NPC. rel is only for initial values of new NPCs created in record[] of this same commit (using "$record:N"); ongoing relationship changes for existing NPCs are tracked automatically—omit existing NPCs from rel.`, `rel[${itemIndex}].id`);
            }
            invalid(`rel[${itemIndex}].id (${JSON.stringify(rawId || item.id)}) must reference a newly created NPC in record[] using "$record:N" (0-based index in record[]). Ongoing relationship changes for existing NPCs are tracked automatically—omit existing NPCs from rel.`, `rel[${itemIndex}].id`);
        }
        if (!['friendship', 'affection'].includes(item.field)) {
            invalid(`rel[${itemIndex}].field must be "friendship" or "affection".`, `rel[${itemIndex}].field`);
        }
        if (!Number.isSafeInteger(item.delta) || Math.abs(item.delta) > 10000) {
            invalid(`rel[${itemIndex}].delta must be an integer from -10000 to 10000.`, `rel[${itemIndex}].delta`);
        }
        const index = Number(match[1]);
        const targetRecord = args.record?.[index];
        if (!targetRecord) {
            const count = Array.isArray(args.record) ? args.record.length : 0;
            invalid(`rel[${itemIndex}].id ($record:${index}) is out of range for record[] (length ${count}, 0-based). Use "$record:N" matching a new NPC in record[], or omit rel.`, `rel[${itemIndex}].id`);
        }
        if (String(targetRecord.category || '').toUpperCase() !== 'NPC') {
            invalid(`rel[${itemIndex}].id ($record:${index}) points to a ${String(targetRecord.category || 'non-NPC').toUpperCase()} record, not an NPC. Only newly created NPC records accept initial rel values.`, `rel[${itemIndex}].id`);
        }
        if (!initial.has(index)) initial.set(index, { values: { friendship: 0, affection: 0 }, logs: [], fields: new Set() });
        const entry = initial.get(index);
        if (entry.fields.has(item.field)) {
            invalid(`rel[${itemIndex}] duplicates "${item.field}" for $record:${index}. Supply each relationship field at most once per new NPC.`, `rel[${itemIndex}]`);
        }
        entry.fields.add(item.field);
        entry.values[item.field] = clampRelationshipValue(item.delta, getNpcRelationshipMax(settings));
        entry.logs.push({ timestamp: now, field: item.field, delta: item.delta, newValue: entry.values[item.field], source: 'lorebook_initial' });
    }
    return {
        initializedCount: initial.size,
        operations: [...initial].flatMap(([index, entry]) => [
            { type: 'set', path: `npcRelationshipValues.$created:${index}`, value: entry.values },
            { type: 'set', path: `npcRelationshipLog.$created:${index}`, value: entry.logs },
        ]),
    };
}

/** Resolve private create references after lore insertion, before revisioned component writes/effects. */
export function resolveCreatedRelationshipWrites(writes, loreResult, kind) {
    const created = new Map((loreResult?.created || []).map(item => [Number(item.operationIndex), item.id]));
    return writes.map(write => !Array.isArray(write?.operations) ? write : ({ ...write, operations: write.operations.map(operation => {
        const parts = String(operation.path || '').split('.');
        if (!parts.some(part => part.startsWith('$created:'))) return operation;
        if (kind !== 'lorebook-agent' || write.component !== 'tracker' || operation.type !== 'set'
            || parts.length !== 2 || !['npcRelationshipValues', 'npcRelationshipLog'].includes(parts[0])
            || !/^\$created:(0|[1-9]\d*)$/.test(parts[1])) {
            invalid('Created relationship write could not be resolved to a newly created NPC entry.');
        }
        const id = created.get(Number(parts[1].slice(9)));
        if (!id || !/^NPC:[1-9]\d*$/.test(id)) {
            invalid('Created relationship write could not be resolved to a newly created NPC entry.');
        }
        return { ...operation, path: `${parts[0]}.${id}` };
    }) }));
}

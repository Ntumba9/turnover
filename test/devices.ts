import { LocalStore, MemoryOutboxStore, Outbox, type FlushReport } from '../src/outbox/outbox.js';
import type { Op, SyncResponse } from '../src/sync/protocol.js';

/** One phone: its own local copy, its own queue, and a switch for cutting the connection. */
export interface Device {
    offline: boolean;
    outbox: Outbox;
    local: LocalStore;
    cursor: number;
}

export function device(url: string, deviceId: string, actor: string): Device {
    const state = { offline: false, cursor: 0, local: new LocalStore() } as Device;
    const client = {
        sync: async (request: { deviceId: string; actor: string; ops: Op[]; cursor?: number }): Promise<SyncResponse> => {
            if (state.offline) throw new Error('no signal on this phone');
            const response = await fetch(`${url}/sync`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(request),
            });
            if (!response.ok) throw new Error(`sync failed with ${response.status}`);
            return (await response.json()) as SyncResponse;
        },
    };
    state.outbox = new Outbox(new MemoryOutboxStore(), client, { deviceId, actor }, state.local);
    return state;
}

interface ItemPayload {
    items: {
        id: string;
        kind: 'housekeeping' | 'maintenance';
        room: string;
        serviceDate: string;
        fields: Record<string, { value: unknown; rev: number }>;
    }[];
}

/** A phone that has just installed the app: it pulls the current rooms once. */
export async function bootstrap(url: string, target: Device): Promise<void> {
    const body = (await (await fetch(`${url}/items`)).json()) as ItemPayload;
    for (const item of body.items) {
        const fields: Record<string, { value: unknown; rev: number; pending: boolean }> = {};
        for (const [field, state] of Object.entries(item.fields)) fields[field] = { value: state.value, rev: state.rev, pending: false };
        target.local.put({ id: item.id, kind: item.kind, room: item.room, serviceDate: item.serviceDate, fields });
    }
}

/**
 * The app's rule for a held change: the field goes back onto the server's value
 * at the version the server reported, and the conflict card keeps both sides. The
 * engine on its own leaves the losing value marked pending, because a queued write
 * still sits on top of it.
 */
export function settle(target: Device, report: FlushReport): void {
    for (const result of report.conflicts) {
        if (result.status !== 'conflict') continue;
        const item = target.local.get(result.itemId);
        if (!item) continue;
        target.local.put({
            ...item,
            fields: { ...item.fields, [result.field]: { value: result.theirs, rev: result.theirsRev, pending: false } },
        });
    }
}

export async function pull(url: string, target: Device): Promise<void> {
    const body = (await (await fetch(`${url}/changes?cursor=${target.cursor}`)).json()) as { changes: never[]; cursor: number };
    target.local.mergeChanges(body.changes);
    target.cursor = body.cursor;
}

export async function itemFields(url: string, itemId: string): Promise<Record<string, { value: unknown; rev: number }>> {
    const body = (await (await fetch(`${url}/items/${itemId}`)).json()) as { item: { fields: Record<string, { value: unknown; rev: number }> } };
    return body.item.fields;
}

export async function serverNote(url: string, itemId: string): Promise<{ value: unknown; rev: number } | null> {
    const fields = await itemFields(url, itemId);
    const note = fields.note;
    return note ? { value: note.value, rev: note.rev } : null;
}

export interface OpenConflict {
    id: string;
    itemId: string;
    field: string;
    mine: unknown;
    theirs: unknown;
    baseRev: number;
    currentRev: number;
    actor: string;
}

export async function openConflicts(url: string): Promise<OpenConflict[]> {
    const body = (await (await fetch(`${url}/conflicts`)).json()) as { conflicts: OpenConflict[] };
    return body.conflicts;
}

export interface ResolveAnswer {
    status: number;
    error?: string;
    conflict?: OpenConflict;
}

export async function resolve(
    url: string,
    conflictId: string,
    resolution: 'mine' | 'theirs',
    actor: string,
    deviceId: string,
): Promise<ResolveAnswer> {
    const response = await fetch(`${url}/conflicts/${conflictId}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution, actor, deviceId }),
    });
    const body = (await response.json()) as { error?: string; conflict?: OpenConflict };
    return { status: response.status, error: body.error, conflict: body.conflict };
}

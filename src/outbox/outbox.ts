import type { FieldKey, ItemKind } from '../domain/fields.js';
import type { ChangeRow, CreateOp, DeleteOp, Op, OpResult, RestoreOp, SetOp, SyncResponse } from '../sync/protocol.js';

export interface PendingOp {
    op: Op;
    attempts: number;
}

/** Where queued operations live. The browser will back this with IndexedDB. */
export interface OutboxStore {
    all(): Promise<PendingOp[]>;
    save(pending: PendingOp): Promise<void>;
    remove(opId: string): Promise<void>;
}

export class MemoryOutboxStore implements OutboxStore {
    private readonly ops = new Map<string, PendingOp>();

    async all(): Promise<PendingOp[]> {
        return [...this.ops.values()];
    }

    async save(pending: PendingOp): Promise<void> {
        this.ops.set(pending.op.opId, pending);
    }

    async remove(opId: string): Promise<void> {
        this.ops.delete(opId);
    }
}

export interface SyncClient {
    sync(request: { deviceId: string; actor: string; ops: Op[]; cursor?: number }): Promise<SyncResponse>;
}

export interface FlushReport {
    applied: OpResult[];
    removed: OpResult[];
    restored: OpResult[];
    conflicts: OpResult[];
    rejected: OpResult[];
    changes: ChangeRow[];
    cursor: number;
}

export interface LocalField {
    value: unknown;
    /** The server version this value is based on. */
    rev: number;
    /** True while a queued operation carries this value. */
    pending: boolean;
}

export interface LocalItem {
    id: string;
    kind: ItemKind;
    room: string;
    serviceDate: string;
    fields: Partial<Record<FieldKey, LocalField>>;
}

/**
 * The phone's own copy. Reads come from here, never from the network, which is
 * why the app works with no signal. Server changes are merged on top when they
 * arrive; queued operations stay visible until the server confirms them.
 */
export class LocalStore {
    private readonly items = new Map<string, LocalItem>();

    put(item: LocalItem): void {
        this.items.set(item.id, item);
    }

    get(id: string): LocalItem | undefined {
        return this.items.get(id);
    }

    list(): LocalItem[] {
        return [...this.items.values()];
    }

    rev(itemId: string, field: FieldKey): number {
        return this.items.get(itemId)?.fields[field]?.rev ?? 0;
    }

    /** An optimistic write, visible before the server has seen it. */
    setLocal(itemId: string, field: FieldKey, value: unknown, pending = true): void {
        const item = this.items.get(itemId);
        if (!item) return;
        const current = item.fields[field];
        item.fields[field] = { value, rev: current?.rev ?? 0, pending };
    }

    /** The server has this field; it is no longer waiting on anything. */
    confirm(itemId: string, field: FieldKey): void {
        const current = this.items.get(itemId)?.fields[field];
        if (current) current.pending = false;
    }

    confirmItem(itemId: string): void {
        const item = this.items.get(itemId);
        if (!item) return;
        for (const field of Object.keys(item.fields) as FieldKey[]) {
            const current = item.fields[field];
            if (current) current.pending = false;
        }
    }

    /**
     * Nothing is queued, so nothing can be waiting. A field still marked pending
     * after that is stale: the queue may have been sent by the service worker while
     * the app was not looking, and a phone that says "waiting to sync" with an empty
     * queue is lying about itself.
     */
    confirmAll(): void {
        for (const item of this.items.values()) {
            for (const field of Object.keys(item.fields) as FieldKey[]) {
                const current = item.fields[field];
                if (current) current.pending = false;
            }
        }
    }

    /** The room is gone on the server; it goes here too. */
    remove(id: string): void {
        this.items.delete(id);
    }

    /** Server truth wins, unless a queued operation is still on top of it. */
    mergeChanges(changes: ChangeRow[]): void {
        for (const change of changes) {
            if (change.field === 'record') {
                if ((change.value as { deleted?: boolean } | null)?.deleted === true) this.items.delete(change.itemId);
                continue;
            }
            const item = this.items.get(change.itemId);
            if (!item) continue;
            const current = item.fields[change.field];
            if (current?.pending) continue;
            item.fields[change.field] = { value: change.value, rev: change.rev, pending: false };
        }
    }
}

/**
 * The queue between the phone and the server. Every operation carries an id the
 * phone generated, so a flush that is retried after a dropped connection is
 * applied exactly once: the server returns the result it stored the first time.
 */
export class Outbox {
    constructor(
        private readonly store: OutboxStore,
        private readonly client: SyncClient,
        private readonly who: { deviceId: string; actor: string },
        private readonly local: LocalStore = new LocalStore(),
    ) {}

    localState(): LocalStore {
        return this.local;
    }

    /**
     * Who is holding this phone now. Small lodges share a phone: the person who
     * writes next is the one whose name goes in the record, not the one whose name
     * the phone was set up with.
     */
    setActor(actor: string): void {
        this.who.actor = actor;
    }

    async pending(): Promise<PendingOp[]> {
        return this.store.all();
    }

    async create(item: { id: string; kind: ItemKind; room: string; serviceDate: string; fields: Partial<Record<FieldKey, unknown>> }): Promise<string> {
        const op: CreateOp = {
            type: 'create',
            opId: crypto.randomUUID(),
            itemId: item.id,
            kind: item.kind,
            room: item.room,
            serviceDate: item.serviceDate,
            fields: item.fields,
            clientTs: new Date().toISOString(),
        };
        await this.store.save({ op, attempts: 0 });
        this.local.put({ id: item.id, kind: item.kind, room: item.room, serviceDate: item.serviceDate, fields: {} });
        for (const [field, value] of Object.entries(item.fields) as [FieldKey, unknown][]) {
            this.local.setLocal(item.id, field, value);
        }
        return op.opId;
    }

    /**
     * Queues a field write. Two writes to the same field before a flush collapse
     * into one operation that keeps the original base version, so the server
     * compares against the version the person actually started from.
     */
    async set(itemId: string, field: FieldKey, value: unknown): Promise<string> {
        const pending = await this.store.all();
        const existing = pending.find(
            (entry): entry is PendingOp & { op: SetOp } =>
                entry.op.type === 'set' && entry.op.itemId === itemId && entry.op.field === field,
        );
        if (existing) {
            existing.op.value = value;
            existing.op.clientTs = new Date().toISOString();
            await this.store.save(existing);
            this.local.setLocal(itemId, field, value);
            return existing.op.opId;
        }
        const baseRev = this.local.rev(itemId, field);
        const op: SetOp = {
            type: 'set',
            opId: crypto.randomUUID(),
            itemId,
            field,
            value,
            baseRev,
            clientTs: new Date().toISOString(),
        };
        await this.store.save({ op, attempts: 0 });
        this.local.setLocal(itemId, field, value);
        return op.opId;
    }

    /**
     * Queues the removal of a room, carrying the versions this phone was looking
     * at. A room that never reached the server is simply forgotten: there is
     * nothing to tell the server about a room it has never heard of.
     */
    async remove(itemId: string): Promise<string | null> {
        const pending = await this.store.all();
        const mine = pending.filter((entry) => entry.op.itemId === itemId);
        if (mine.some((entry) => entry.op.type === 'create')) {
            for (const entry of mine) await this.store.remove(entry.op.opId);
            this.local.remove(itemId);
            return null;
        }
        const item = this.local.get(itemId);
        const base: Partial<Record<FieldKey, number>> = {};
        if (item) {
            for (const field of Object.keys(item.fields) as FieldKey[]) base[field] = item.fields[field]?.rev ?? 0;
        }
        for (const entry of mine) await this.store.remove(entry.op.opId);
        const op: DeleteOp = {
            type: 'delete',
            opId: crypto.randomUUID(),
            itemId,
            base,
            clientTs: new Date().toISOString(),
        };
        await this.store.save({ op, attempts: 0 });
        return op.opId;
    }

    /**
     * Puts a removed room back. A removal still in the queue is taken out of it,
     * and the room never left this phone; a removal the server already took is
     * answered with a restore that goes through the queue like any other write.
     */
    async restore(itemId: string): Promise<string | null> {
        const pending = await this.store.all();
        const removal = pending.find((entry) => entry.op.type === 'delete' && entry.op.itemId === itemId);
        if (removal) {
            await this.store.remove(removal.op.opId);
            return null;
        }
        const already = pending.find((entry) => entry.op.type === 'restore' && entry.op.itemId === itemId);
        if (already) return already.op.opId;
        const op: RestoreOp = {
            type: 'restore',
            opId: crypto.randomUUID(),
            itemId,
            clientTs: new Date().toISOString(),
        };
        await this.store.save({ op, attempts: 0 });
        return op.opId;
    }

    /**
     * Sends everything queued in one batch. A transport error leaves the queue
     * intact, so the next flush sends the same operation ids.
     */
    async flush(cursor = 0): Promise<FlushReport> {
        const pending = await this.store.all();
        const report: FlushReport = { applied: [], removed: [], restored: [], conflicts: [], rejected: [], changes: [], cursor };

        if (pending.length === 0) return report;

        const response = await this.client.sync({
            deviceId: this.who.deviceId,
            actor: this.who.actor,
            cursor,
            ops: pending.map((entry) => entry.op),
        });

        for (const result of response.results) {
            await this.store.remove(result.opId);
            if (result.status === 'applied') {
                report.applied.push(result);
                if (pending.length === 1 && pending[0]?.op.type === 'create') {
                    this.local.confirmItem(result.itemId);
                } else {
                    for (const field of Object.keys(result.revs) as FieldKey[]) {
                        this.local.confirm(result.itemId, field);
                    }
                }
            } else if (result.status === 'deleted') {
                report.removed.push(result);
                this.local.remove(result.itemId);
            } else if (result.status === 'restored') {
                report.restored.push(result);
            } else if (result.status === 'conflict') {
                report.conflicts.push(result);
                // The server has an answer, and it is not the one this phone wrote:
                // the field is waiting on a person, not on the network. Leaving it
                // marked pending would keep the phone showing its own value for good,
                // because a pending field never takes the server's.
                if (result.field !== 'record') this.local.confirm(result.itemId, result.field);
            }
            else report.rejected.push(result);
        }

        this.local.mergeChanges(response.changes);
        report.changes = response.changes;
        report.cursor = response.cursor;
        return report;
    }
}

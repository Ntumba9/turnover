import type { FieldKey } from '../domain/fields.js';
import { LocalStore, type LocalItem, type OutboxStore, type PendingOp } from '../outbox/outbox.js';
import type { PendingPhoto, PhotoStore } from '../outbox/photos.js';
import type { RemovedRoom } from '../domain/removed.js';

const STORE_OUTBOX = 'outbox';
const STORE_ITEMS = 'items';
const STORE_META = 'meta';
const STORE_LOG = 'log';
const STORE_PHOTOS = 'photos';
const STORE_REMOVED = 'removed';

export interface LogEntry {
    id?: string;
    at: string;
    kind: 'queued' | 'applied' | 'conflict' | 'rejected' | 'pulled' | 'resolved' | 'error';
    room: string;
    field: string;
    value: string;
    detail: string;
    opId?: string;
}

interface StoredOp {
    opId: string;
    op: PendingOp['op'];
    attempts: number;
    queuedAt: string;
}

function request<T>(source: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        source.onsuccess = () => resolve(source.result);
        source.onerror = () => reject(source.error ?? new Error('indexeddb request failed'));
    });
}

function settled(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('indexeddb transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('indexeddb transaction aborted'));
    });
}

/**
 * One IndexedDB database per device. Two tabs on the same origin therefore hold
 * two separate local copies, which is what the demo needs: the phone in the
 * corridor and the phone at the front desk share nothing but the server.
 */
export class DeviceDb {
    private constructor(private readonly db: IDBDatabase) {}

    static async open(name: string): Promise<DeviceDb> {
        const opening = indexedDB.open(name, 2);
        opening.onupgradeneeded = () => {
            const db = opening.result;
            if (!db.objectStoreNames.contains(STORE_OUTBOX)) db.createObjectStore(STORE_OUTBOX, { keyPath: 'opId' });
            if (!db.objectStoreNames.contains(STORE_ITEMS)) db.createObjectStore(STORE_ITEMS, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META);
            if (!db.objectStoreNames.contains(STORE_LOG)) db.createObjectStore(STORE_LOG, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(STORE_PHOTOS)) db.createObjectStore(STORE_PHOTOS, { keyPath: 'id' });
            if (!db.objectStoreNames.contains(STORE_REMOVED)) db.createObjectStore(STORE_REMOVED, { keyPath: 'itemId' });
        };
        const db = await request(opening);
        return new DeviceDb(db);
    }

    async getAll<T>(store: string): Promise<T[]> {
        const tx = this.db.transaction(store, 'readonly');
        const rows = await request(tx.objectStore(store).getAll() as IDBRequest<T[]>);
        await settled(tx);
        return rows;
    }

    async get<T>(store: string, key: IDBValidKey): Promise<T | undefined> {
        const tx = this.db.transaction(store, 'readonly');
        const row = await request(tx.objectStore(store).get(key) as IDBRequest<T | undefined>);
        await settled(tx);
        return row;
    }

    async put(store: string, value: unknown, key?: IDBValidKey): Promise<void> {
        const tx = this.db.transaction(store, 'readwrite');
        const target = tx.objectStore(store);
        if (key === undefined) target.put(value);
        else target.put(value, key);
        await settled(tx);
    }

    async delete(store: string, key: IDBValidKey): Promise<void> {
        const tx = this.db.transaction(store, 'readwrite');
        tx.objectStore(store).delete(key);
        await settled(tx);
    }

    async clear(store: string): Promise<void> {
        const tx = this.db.transaction(store, 'readwrite');
        tx.objectStore(store).clear();
        await settled(tx);
    }

    async clearAll(): Promise<void> {
        await this.clear(STORE_OUTBOX);
        await this.clear(STORE_ITEMS);
        await this.clear(STORE_META);
        await this.clear(STORE_LOG);
        await this.clear(STORE_PHOTOS);
        await this.clear(STORE_REMOVED);
    }
}

/**
 * The removed rooms this phone knows about, so a reload does not lose the way
 * back to a room somebody removed by mistake.
 */
export class IdbRemovedStore {
    constructor(private readonly db: DeviceDb) {}

    async all(): Promise<RemovedRoom[]> {
        return this.db.getAll<RemovedRoom>(STORE_REMOVED);
    }

    async put(entry: RemovedRoom): Promise<void> {
        await this.db.put(STORE_REMOVED, entry);
    }

    async remove(itemId: string): Promise<void> {
        await this.db.delete(STORE_REMOVED, itemId);
    }

    async replace(entries: RemovedRoom[]): Promise<void> {
        await this.db.clear(STORE_REMOVED);
        for (const entry of entries) await this.db.put(STORE_REMOVED, entry);
    }
}

/** Photos waiting to be sent, kept whole until the server has them. */
export class IdbPhotoStore implements PhotoStore {
    constructor(private readonly db: DeviceDb) {}

    async all(): Promise<PendingPhoto[]> {
        return this.db.getAll<PendingPhoto>(STORE_PHOTOS);
    }

    async save(photo: PendingPhoto): Promise<void> {
        await this.db.put(STORE_PHOTOS, photo);
    }

    async remove(id: string): Promise<void> {
        await this.db.delete(STORE_PHOTOS, id);
    }
}

/** The outbox queue, on IndexedDB, behind the engine's own OutboxStore shape. */
export class IdbOutboxStore implements OutboxStore {
    constructor(private readonly db: DeviceDb) {}

    async all(): Promise<PendingOp[]> {
        const rows = await this.db.getAll<StoredOp>(STORE_OUTBOX);
        rows.sort((left, right) => left.queuedAt.localeCompare(right.queuedAt));
        return rows.map((row) => ({ op: row.op, attempts: row.attempts }));
    }

    async save(pending: PendingOp): Promise<void> {
        const existing = await this.db.get<StoredOp>(STORE_OUTBOX, pending.op.opId);
        const row: StoredOp = {
            opId: pending.op.opId,
            op: pending.op,
            attempts: pending.attempts,
            queuedAt: existing?.queuedAt ?? new Date().toISOString(),
        };
        await this.db.put(STORE_OUTBOX, row);
    }

    async remove(opId: string): Promise<void> {
        await this.db.delete(STORE_OUTBOX, opId);
    }
}

/**
 * The engine's LocalStore, kept in IndexedDB so a reload does not lose the
 * phone's copy. Every write the engine makes is written through.
 */
export class IdbLocalStore extends LocalStore {
    constructor(private readonly db: DeviceDb) {
        super();
    }

    /** Loads the stored copy before the first render. */
    async hydrate(): Promise<void> {
        const items = await this.db.getAll<LocalItem>(STORE_ITEMS);
        for (const item of items) super.put(item);
    }

    override put(item: LocalItem): void {
        super.put(item);
        void this.db.put(STORE_ITEMS, item);
    }

    override setLocal(itemId: string, field: FieldKey, value: unknown, pending = true): void {
        super.setLocal(itemId, field, value, pending);
        const item = super.get(itemId);
        if (item) void this.db.put(STORE_ITEMS, item);
    }

    override confirm(itemId: string, field: FieldKey): void {
        super.confirm(itemId, field);
        const item = super.get(itemId);
        if (item) void this.db.put(STORE_ITEMS, item);
    }

    override confirmItem(itemId: string): void {
        super.confirmItem(itemId);
        const item = super.get(itemId);
        if (item) void this.db.put(STORE_ITEMS, item);
    }

    override mergeChanges(changes: Parameters<LocalStore['mergeChanges']>[0]): void {
        super.mergeChanges(changes);
        const touched = new Set(changes.map((change) => change.itemId));
        for (const itemId of touched) {
            const item = super.get(itemId);
            // A room the server says is gone has to go from the device too, or a
            // reload brings it back from the stored copy and it never leaves again.
            if (item) void this.db.put(STORE_ITEMS, item);
            else void this.db.delete(STORE_ITEMS, itemId);
        }
    }

    override remove(id: string): void {
        super.remove(id);
        void this.db.delete(STORE_ITEMS, id);
    }

    override confirmAll(): void {
        super.confirmAll();
        for (const item of this.list()) void this.db.put(STORE_ITEMS, item);
    }
}

/** What the sync panel shows: what was sent, and what the server did with it. */
export class IdbLog {
    constructor(private readonly db: DeviceDb) {}

    async append(entry: LogEntry): Promise<void> {
        const id = `${entry.at}-${Math.random().toString(36).slice(2, 8)}`;
        await this.db.put(STORE_LOG, { ...entry, id });
        const rows = await this.db.getAll<LogEntry>(STORE_LOG);
        if (rows.length <= 120) return;
        rows.sort((left, right) => left.at.localeCompare(right.at));
        for (const row of rows.slice(0, rows.length - 120)) if (row.id) await this.db.delete(STORE_LOG, row.id);
    }

    async list(): Promise<LogEntry[]> {
        const rows = await this.db.getAll<LogEntry>(STORE_LOG);
        rows.sort((left, right) => left.at.localeCompare(right.at));
        return rows;
    }

    async clear(): Promise<void> {
        await this.db.clear(STORE_LOG);
    }
}

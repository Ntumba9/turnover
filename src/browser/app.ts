import { canTransition, type FieldKey, type ItemKind } from '../domain/fields.js';
import { addDays, shouldFollowToday, todayIso } from '../domain/days.js';
import { describeRefusal } from '../domain/refusals.js';
import { duplicateOf, onlyMine, statusCounts, unfinishedOn } from '../domain/rooms.js';
import { Outbox, type FlushReport, type LocalField, type LocalItem, type PendingOp } from '../outbox/outbox.js';
import type { ChangeRow, Op } from '../sync/protocol.js';
import { Api, ApiError, joinVisitorSession, type HistoryEntry, type ItemView, type ServerConflict } from './api.js';
import { DeviceDb, IdbLocalStore, IdbLog, IdbOutboxStore, IdbPhotoStore, IdbRemovedStore, type LogEntry } from './idb.js';
import { nextRetry, retryLine } from '../outbox/backoff.js';
import { PhotoQueue, type PendingPhoto } from '../outbox/photos.js';
import { pruneRemoved, type RemovedRoom } from '../domain/removed.js';
import { urgencyBadge } from '../domain/fields.js';
import { waitingLine } from '../domain/waiting.js';
import { shrinkPhoto } from './photos.js';

type Role = 'housekeeping' | 'front-desk';

interface DeviceConfig {
    id: string;
    role: Role;
    actor: string;
    title: string;
    people: string[];
    /** Whose phone this is. A housekeeper's phone can hide everybody else's rooms. */
    owner?: string;
}

const DEVICES: Record<Role, DeviceConfig> = {
    housekeeping: {
        id: 'phone-housekeeping',
        role: 'housekeeping',
        actor: 'Nomsa',
        title: 'Housekeeping',
        people: ['Nomsa', 'Lerato', 'Sipho'],
        owner: 'Nomsa',
    },
    'front-desk': {
        id: 'phone-front-desk',
        role: 'front-desk',
        actor: 'Thabo',
        title: 'Front desk',
        people: ['Nomsa', 'Lerato', 'Sipho'],
    },
};

const FIELD_LABEL: Record<string, string> = {
    status: 'Status',
    assignee: 'Assigned to',
    note: 'Note',
    priority: 'Priority',
    photo: 'Picture',
    record: 'Removed',
};

/** A picture field holds an id nobody wants to read; what matters is which way it went. */
function fieldValue(field: string, value: string): string {
    if (field !== 'photo') return value;
    return value === 'null' || value === '' ? 'removed' : 'added';
}

const STATUS_LABEL: Record<string, string> = {
    dirty: 'Dirty',
    cleaning: 'Cleaning',
    ready: 'Ready',
    inspected: 'Inspected',
    open: 'Open',
    in_progress: 'In progress',
    blocked: 'Blocked',
    done: 'Done',
};

interface StatusAction {
    to: string;
    label: string;
    secondary?: boolean;
}

const ACTIONS: Record<string, StatusAction[]> = {
    dirty: [{ to: 'cleaning', label: 'Start cleaning' }],
    cleaning: [
        { to: 'ready', label: 'Mark ready' },
        { to: 'dirty', label: 'Back to dirty', secondary: true },
    ],
    ready: [
        { to: 'inspected', label: 'Mark inspected' },
        { to: 'cleaning', label: 'Back to cleaning', secondary: true },
    ],
    inspected: [{ to: 'cleaning', label: 'Back to cleaning', secondary: true }],
    open: [
        { to: 'in_progress', label: 'Start work' },
        { to: 'blocked', label: 'Blocked', secondary: true },
    ],
    in_progress: [
        { to: 'done', label: 'Done' },
        { to: 'blocked', label: 'Blocked', secondary: true },
    ],
    blocked: [
        { to: 'in_progress', label: 'Resume' },
        { to: 'done', label: 'Done', secondary: true },
    ],
    done: [{ to: 'open', label: 'Reopen', secondary: true }],
};

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | undefined | ((event: Event) => void)>;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === false) continue;
        if (key.startsWith('on') && typeof value === 'function') {
            node.addEventListener(key.slice(2), value as EventListener);
            continue;
        }
        if (key === 'class') {
            node.className = String(value);
            continue;
        }
        if (key === 'value' && (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement)) {
            node.value = String(value);
            continue;
        }
        node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
}

function text(value: unknown): string {
    if (value === null || value === undefined) return 'empty';
    const string = String(value);
    return string.length ? string : 'empty';
}

function clock(iso: string | null): string {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function shortId(id: string): string {
    return id.slice(0, 8);
}

function describe(error: unknown): string {
    if (error instanceof ApiError) return error.message;
    if (error instanceof Error) return error.message;
    return 'something went wrong';
}

function fieldKey(itemId: string, field: FieldKey | 'record'): string {
    return `${itemId}:${field}`;
}

function readDate(iso: string): string {
    const parsed = new Date(`${iso}T00:00:00`);
    if (Number.isNaN(parsed.getTime())) return iso;
    return parsed.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
}

function roomOrder(item: LocalItem): string {
    const number = Number(/(\d+)/.exec(item.room)?.[1] ?? 0);
    return `${String(number).padStart(3, '0')}-${item.kind}`;
}

class App {
    private readonly api = new Api('');
    private db!: DeviceDb;
    private local!: IdbLocalStore;
    private outbox!: Outbox;
    private photos!: PhotoQueue;
    private log!: IdbLog;
    private cursor = 0;
    private syncOn = true;
    private conflicts: ServerConflict[] = [];
    private queued: PendingOp[] = [];
    /** Pictures taken on this phone that the server has not got yet. */
    private picturesWaiting: PendingPhoto[] = [];
    private entries: LogEntry[] = [];
    private readonly history = new Map<string, { rev: number; actor: string; at: string }>();
    /** Whether this phone is showing only its owner's rooms. Off until somebody asks. */
    private mineOnly = false;
    private stateOnly: string | null = null;
    /** The date this screen was last drawn for, so a phone open past midnight notices. */
    private seenDay = todayIso();
    private selected: string | null = null;
    private confirmRemove: string | null = null;
    private readonly drafts = new Map<string, string>();
    private readonly draftPhotos = new Map<string, PendingPhoto>();
    private readonly photoUrls = new Map<string, string>();
    private readonly histories = new Map<string, HistoryEntry[]>();
    private readonly historyMore = new Map<string, boolean>();
    private readonly removed = new Map<string, { room: string; kind: string; actor: string; at: string; serviceDate?: string }>();
    private removedOpen: string | null = null;
    private removedStore!: IdbRemovedStore;
    /** Who is holding this phone, which is not always the person it was set up for. */
    private holder = '';
    /** Who works here, when the lodge has told the server. Empty means the built-in three. */
    private staff: string[] = [];
    private backgroundFlush: ServiceWorkerRegistration | null = null;
    private historyOnly: 'all' | 'decisions' = 'all';
    private day: string | null = null;
    private addOpen = false;
    private newRoom = '';
    private newKind: ItemKind = 'housekeeping';
    private panelOpen = false;
    private lastSync: string | null = null;
    private syncError: string | null = null;
    private notice: string | null = null;
    /** The queued write a notice is about, so it can go once that write lands. */
    private noticeOp: string | null = null;
    private running = false;
    private timer: number | null = null;
    private retryIn = 0;
    private retryAt: number | null = null;
    private lastSignature: string | null = null;

    constructor(private readonly device: DeviceConfig) {}

    async start(): Promise<void> {
        await joinVisitorSession(this.api);
        // A lodge's own people, when it has set them. Until then the three the app
        // ships with, so a demo has names on it without anybody configuring anything.
        try {
            const health = await this.api.health();
            if (Array.isArray(health.staff) && health.staff.length > 0) this.staff = health.staff;
        } catch {
            // No answer yet: the phone works from its own copy and its own names.
        }
        this.db = await DeviceDb.open(`turnover-${this.device.id}`);
        // What the service worker needs to send this phone's queue with the app closed.
        await this.db.put('meta', { id: this.device.id, actor: this.device.actor }, 'device');
        await this.db.put('meta', this.api.visitorName() ?? '', 'visitor');
        this.local = new IdbLocalStore(this.db);
        await this.local.hydrate();
        await this.loadDrafts();
        this.log = new IdbLog(this.db);
        this.outbox = new Outbox(new IdbOutboxStore(this.db), this.api, { deviceId: this.device.id, actor: this.device.actor }, this.local);
        this.removedStore = new IdbRemovedStore(this.db);
        await this.loadRemoved();
        const held = await this.db.get<string>('meta', 'holder');
        const remembered = typeof held === 'string' && held !== '' ? held : (this.staff[0] ?? this.device.actor);
        // A name remembered from before the lodge set its own list is not a person
        // here any more, so the phone goes back to the first of the real ones.
        this.holder = this.staff.length > 0 && !this.staff.includes(remembered) ? this.staff[0]! : remembered;
        this.outbox.setActor(this.holder);
        this.photos = new PhotoQueue(new IdbPhotoStore(this.db), this.api, {
            deviceId: this.device.id,
            actor: this.device.actor,
        });

        const cursor = await this.db.get<number>('meta', 'cursor');
        this.cursor = typeof cursor === 'number' ? cursor : 0;
        const syncOn = await this.db.get<boolean>('meta', 'syncOn');
        this.syncOn = syncOn !== false;

        await this.refresh();
        this.render();
        if (this.syncOn) await this.sync();
        window.addEventListener('online', () => this.wake());
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                this.followTheDay();
                this.wake();
            }
        });
        // The countdown is display only: it keeps the line honest while the phone waits.
        window.setInterval(() => {
            if (this.retryAt !== null) this.render();
        }, 1000);
        // A phone left open across midnight was still showing yesterday's rooms.
        window.setInterval(() => this.followTheDay(), 60_000);
        this.followAReset();
        this.keepTheAppOnThePhone();
    }

    /**
     * The way-in page can put a visitor's rooms back, which deletes this phone's
     * copy underneath it. A phone that is open has to start again rather than keep
     * showing rooms that no longer exist on the server.
     */
    private followAReset(): void {
        try {
            const channel = new BroadcastChannel('turnover');
            channel.addEventListener('message', (event: MessageEvent) => {
                if ((event.data as { type?: string } | null)?.type !== 'reset') return;
                // Clear this phone's own copy rather than trusting a delete from the
                // other tab: this page holds the database open, so that delete waits.
                void this.db.clearAll().then(() => location.reload());
            });
        } catch {
            // A browser without channels still works; the person reloads by hand.
        }
    }

    /**
     * The app itself, so a phone that reloads in a corridor with no signal still
     * opens. The rooms were already here; the code that draws them was not.
     */
    private keepTheAppOnThePhone(): void {
        if (!('serviceWorker' in navigator)) return;
        if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
        void navigator.serviceWorker
            .register('/sw.js', { type: 'module' })
            .then((registration) => {
                // Whatever is queued goes out when the browser next has a connection,
                // whether or not this page is still open.
                navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
                    const data = event.data as { type?: string; results?: { sent?: number }[] } | null;
                    if (data?.type !== 'turnover:flushed') return;
                    const sent = (data.results ?? []).reduce((total, entry) => total + (entry.sent ?? 0), 0);
                    if (sent > 0) {
                        void this.log.append({
                            at: new Date().toISOString(),
                            kind: 'pulled',
                            room: '',
                            field: '',
                            value: '',
                            detail: `${sent} change${sent === 1 ? '' : 's'} sent while this app was in the background`,
                        });
                        // Whoever sent it, the phone wrote a value on its own copy that
                        // the server may not have taken. Reading the rooms back is what
                        // stops the screen showing something the record never had.
                        void this.fetchItems().then(() => this.render());
                    }
                    void this.sync();
                });
                this.backgroundFlush = registration;
            })
            .catch(() => {
                // A phone that will not keep the app is still a working phone while it has signal.
            });
    }

    /**
     * The removed rooms this phone kept from the last time it was open, so a phone
     * that reloaded still has a way back to a room somebody removed by mistake.
     */
    private async loadRemoved(): Promise<void> {
        const stored = await this.removedStore.all();
        const kept = pruneRemoved(stored, new Date());
        for (const entry of kept) {
            this.removed.set(entry.itemId, {
                room: entry.room,
                kind: entry.kind,
                actor: entry.actor,
                at: entry.at,
                serviceDate: entry.serviceDate,
            });
        }
        if (kept.length !== stored.length) await this.removedStore.replace(kept);
    }

    /** Moves to the new day when the date has turned over, unless somebody picked a day. */
    private followTheDay(): void {
        const now = todayIso();
        if (!shouldFollowToday(this.day, this.seenDay, now)) return;
        this.seenDay = now;
        this.stateOnly = null;
        this.render();
    }

    /** Something suggests the network is back: try now instead of waiting out the backoff. */
    private wake(): void {
        if (!this.syncOn || this.running) return;
        this.retryIn = 0;
        this.retryAt = null;
        if (this.timer !== null) window.clearTimeout(this.timer);
        this.timer = null;
        void this.sync();
    }

    private schedule(delayMs: number): void {
        if (this.timer !== null) window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void this.sync(), delayMs);
        this.retryIn = delayMs;
        this.retryAt = Date.now() + delayMs;
    }

    private async refresh(): Promise<void> {
        this.queued = await this.outbox.pending();
        this.picturesWaiting = await this.photos.pending();
        this.entries = await this.log.list();
        await this.surfaceRefusals();
        this.askForBackgroundFlush();
    }

    /**
     * A write the service worker sent while the app was closed is refused without the
     * app being there to hear it: the worker writes what the server said into the same
     * log the panel shows, and this reads it back. Said once, because a refusal that
     * keeps reappearing is a phone that looks broken.
     */
    private async surfaceRefusals(): Promise<void> {
        const refused = this.entries.filter((entry) => entry.kind === 'rejected');
        const newest = refused[refused.length - 1];
        if (newest === undefined) return;
        const seen = await this.db.get<string>('meta', 'refusalSeen');
        if (typeof seen === 'string' && seen >= newest.at) return;
        await this.db.put('meta', newest.at, 'refusalSeen');
        // The app's own path already said this and reloaded the room.
        if (this.notice !== null && this.notice.includes(describeRefusal(newest.detail ?? ''))) return;
        this.notice = `${newest.room === '' ? 'That change' : newest.room}: ${describeRefusal(newest.detail ?? '')}. This phone now shows what the record has.`;
        await this.fetchItems();
    }

    /**
     * Tells the browser there is something to send. It wakes the service worker when
     * a connection comes back, which is the difference between a note landing on the
     * drive home and a note landing when somebody next opens the app.
     */
    private askForBackgroundFlush(): void {
        if (this.queued.length === 0 && this.picturesWaiting.length === 0) return;
        const registration = this.backgroundFlush as (ServiceWorkerRegistration & { sync?: { register(tag: string): Promise<void> } }) | null;
        if (!registration?.sync) return;
        void registration.sync.register('turnover-flush').catch(() => {
            // No background sync here; the phone still syncs while the app is open.
        });
    }

    /**
     * The view is rebuilt only when what it shows has changed. The poll runs every
     * few seconds, and replacing the page on each pass would take the cursor out of
     * a note someone is halfway through typing.
     */
    private render(): void {
        const root = document.getElementById('app');
        if (!root) return;
        const signature = this.signature();
        if (signature === this.lastSignature) return;
        this.lastSignature = signature;
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const focus = active?.dataset.focus;
        const start = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active.selectionStart : null;
        root.replaceChildren(this.view());
        if (focus) {
            const again = root.querySelector<HTMLElement>(`[data-focus="${focus}"]`);
            if (again) {
                again.focus();
                if (start !== null && (again instanceof HTMLInputElement || again instanceof HTMLTextAreaElement)) {
                    again.setSelectionRange(start, start);
                }
            }
        }
    }

    private signature(): string {
        const items = (this.local?.list() ?? [])
            .map((item) => [
                item.id,
                item.room,
                item.kind,
                Object.entries(item.fields)
                    .map(([field, state]) => [field, String(state?.value), state?.rev, state?.pending])
                    .sort(),
            ])
            .sort();
        return JSON.stringify({
            selected: this.selected,
            confirmRemove: this.confirmRemove,
            removedOpen: this.removedOpen,
            removed: [...this.removed.entries()],
            historyMore: [...this.historyMore.entries()],
            histories: [...this.histories.entries()].map(([id, entries]) => [id, entries.length]),
            historyOnly: this.historyOnly,
            day: this.currentDay(),
            mineOnly: this.mineOnly,
            stateOnly: this.stateOnly,
            holder: this.holder,
            addOpen: this.addOpen,
            newRoom: this.newRoom,
            newKind: this.newKind,
            syncOn: this.syncOn,
            error: this.syncError,
            retryIn: this.retryAt === null ? 0 : Math.max(0, Math.ceil((this.retryAt - Date.now()) / 1000)),
            notice: this.notice,
            panel: this.panelOpen,
            lastSync: this.lastSync ? clock(this.lastSync) : '',
            conflicts: this.conflicts.map((conflict) => [conflict.id, conflict.currentRev]),
            queued: this.queued.map((entry) => [entry.op.opId, JSON.stringify(entry.op)]),
            pictures: this.picturesWaiting.map((picture) => picture.id),
            entries: this.entries.map((entry) => entry.id ?? entry.at),
            items,
        });
    }

    // ---------- sync ----------

    private async sync(): Promise<void> {
        if (!this.syncOn || this.running) return;
        this.running = true;
        let sent: Op[] = [];
        try {
            sent = (await this.outbox.pending()).map((entry) => entry.op);
            if (sent.length > 0) {
                const names = new Map([
                    ...this.local.list().map((item) => [item.id, item.room] as [string, string]),
                    ...[...this.removed.entries()].map(([id, entry]) => [id, entry.room] as [string, string]),
                ]);
                const report = await this.outbox.flush(this.cursor);
                this.cursor = report.cursor;
                await this.db.put('meta', this.cursor, 'cursor');
                await this.recordFlush(report, sent, names);
            }
            // Pictures go after the ticket that points at them: the server will
            // not store a photo against a room it has never heard of.
            const pictures = await this.photos.drain();
            if (pictures.uploaded.length > 0) {
                await this.log.append({
                    at: new Date().toISOString(),
                    kind: 'pulled',
                    room: '',
                    field: '',
                    value: '',
                    detail: `${pictures.uploaded.length} picture${pictures.uploaded.length === 1 ? '' : 's'} uploaded`,
                });
            }
            if (pictures.failed.length > 0) {
                await this.log.append({
                    at: new Date().toISOString(),
                    kind: 'error',
                    room: '',
                    field: '',
                    value: '',
                    detail: `picture not sent yet: ${pictures.failed[0]?.reason ?? 'upload failed'}. It stays queued.`,
                });
            }
            if (pictures.refused.length > 0) {
                // A refusal is not a delay: the picture will never go, so it comes off
                // the queue and the person is told, rather than the bar saying "1
                // picture waiting" for the rest of the shift.
                await this.log.append({
                    at: new Date().toISOString(),
                    kind: 'error',
                    room: '',
                    field: '',
                    value: '',
                    detail: `picture refused and taken off the queue: ${pictures.refused[0]?.reason ?? 'the server said no'}.`,
                });
                this.picturesWaiting = await this.photos.pending();
            }
            await this.pull();
            this.syncError = null;
            this.retryIn = 0;
            this.retryAt = null;
            this.lastSync = new Date().toISOString();
        } catch (error) {
            this.syncError = describe(error);
            await this.log.append({
                at: new Date().toISOString(),
                kind: 'error',
                room: '',
                field: '',
                value: '',
                detail: `${this.syncError}. Nothing was lost: the queue is kept.`,
            });
        } finally {
            this.running = false;
            await this.refresh();
            // The phone retries on its own: soon after a drop, less often as it
            // drags on, and straight away if the browser says the network is back.
            if (this.syncOn) this.schedule(this.syncError ? nextRetry(this.retryIn) : 3000);
            this.render();
        }
    }

    /**
     * The engine's flush leaves a losing field marked pending, because a queued
     * write is still on top of it. Nothing is queued once the conflict exists, so
     * the field is put back on the server's value here and the conflict card keeps
     * both sides. The version moves with it, so the next write compares against
     * what the server actually holds.
     */
    private async recordFlush(report: FlushReport, sent: Op[], names: Map<string, string>): Promise<void> {
        for (const change of report.changes) this.noteChange(change);
        let refused: string | null = null;
        const results = new Map(
            [...report.applied, ...report.removed, ...report.restored, ...report.conflicts, ...report.rejected].map((result) => [
                result.opId,
                result,
            ]),
        );
        for (const op of sent) {
            const result = results.get(op.opId);
            if (!result) continue;
            if (this.noticeOp === op.opId) {
                this.notice = null;
                this.noticeOp = null;
            }
            const room = op.type === 'create' ? op.room : names.get(op.itemId) ?? 'Room';
            const field = op.type === 'create' ? 'new item' : op.type === 'set' ? op.field : 'record';
            const value =
                op.type === 'create'
                    ? Object.keys(op.fields).join(', ')
                    : op.type === 'set'
                      ? text(op.value)
                      : op.type === 'delete'
                        ? 'removed'
                        : 'put back';
            const at = new Date().toISOString();
            if (result.status === 'restored') {
                await this.log.append({
                    at,
                    kind: 'applied',
                    room,
                    field,
                    value,
                    opId: op.opId,
                    detail: 'back on the server; every phone gets it again on its next pull',
                });
            } else if (result.status === 'deleted') {
                if (this.selected === result.itemId) this.selected = null;
                await this.log.append({
                    at,
                    kind: 'applied',
                    room,
                    field,
                    value,
                    opId: op.opId,
                    detail: 'removed on the server; every phone drops it on its next pull',
                });
            } else if (result.status === 'applied') {
                const revs = Object.values(result.revs);
                await this.log.append({
                    at,
                    kind: 'applied',
                    room,
                    field,
                    value,
                    opId: op.opId,
                    detail: `applied as version ${revs.length === 1 ? revs[0] : revs.join(', ')}`,
                });
            } else if (result.status === 'conflict') {
                const item = result.field === 'record' ? undefined : this.local.get(result.itemId);
                if (item && result.field !== 'record') {
                    const fields: Partial<Record<FieldKey, LocalField>> = { ...item.fields };
                    fields[result.field] = { value: result.theirs, rev: result.theirsRev, pending: false };
                    this.local.put({ ...item, fields });
                }
                await this.log.append({
                    at,
                    kind: 'conflict',
                    room,
                    field: result.field,
                    value: text(result.yours),
                    opId: op.opId,
                    detail:
                        result.field === 'record'
                            ? 'held as a conflict: the room changed after this phone last looked'
                            : `held as a conflict: the server has ${text(result.theirs)} from ${result.theirsActor}`,
                });
            } else {
                // The server said no. The phone had already written the value on its
                // own copy, so without this it goes on showing something the record
                // does not have, and nothing on the screen says why.
                await this.log.append({ at, kind: 'rejected', room, field, value, opId: op.opId, detail: result.reason });
                refused = `${room}: ${describeRefusal(result.reason)}. This phone now shows what the record has.`;
            }
        }
        // A room that was put back is one this phone no longer holds: the fields
        // have to come from the server before it can be shown again.
        const putBack = report.changes.some(
            (change) =>
                change.field === 'record' &&
                (change.value as { deleted?: boolean } | null)?.deleted === false &&
                !this.local.get(change.itemId),
        );
        if (putBack || refused !== null) await this.fetchItems();
        if (refused !== null) this.notice = refused;
        this.conflicts = await this.api.conflicts();
    }

    private async pull(): Promise<void> {
        const pulled = await this.api.changes(this.cursor);
        const known = new Set(this.local.list().map((item) => item.id));
        const missing = pulled.changes.some((change) => !known.has(change.itemId));
        if (missing) await this.fetchItems();
        this.local.mergeChanges(pulled.changes);
        // The service worker sends the queue when the app is not looking, so the
        // "waiting" marks have to be reconciled against a queue that is now empty.
        if ((await this.outbox.pending()).length === 0) this.local.confirmAll();
        for (const change of pulled.changes) this.noteChange(change);
        if (this.selected && !this.local.get(this.selected)) this.selected = null;
        if (pulled.cursor !== this.cursor) {
            this.cursor = pulled.cursor;
            await this.db.put('meta', this.cursor, 'cursor');
        }
        if (pulled.changes.length > 0) {
            await this.log.append({
                at: new Date().toISOString(),
                kind: 'pulled',
                room: '',
                field: '',
                value: '',
                detail: `${pulled.changes.length} change${pulled.changes.length === 1 ? '' : 's'} pulled, cursor ${pulled.cursor}`,
            });
        }
        this.conflicts = await this.api.conflicts();
    }

    private async fetchItems(): Promise<void> {
        const items = await this.api.items();
        for (const item of items) {
            const existing = this.local.get(item.id);
            const fields: Partial<Record<FieldKey, LocalField>> = {};
            for (const [field, state] of Object.entries(item.fields) as [FieldKey, ItemView['fields'][FieldKey]][]) {
                if (!state) continue;
                const held = existing?.fields[field];
                fields[field] = held?.pending ? held : { value: state.value, rev: state.rev, pending: false };
                this.history.set(fieldKey(item.id, field), { rev: state.rev, actor: state.actor, at: state.updatedAt });
            }
            this.local.put({ id: item.id, kind: item.kind, room: item.room, serviceDate: item.serviceDate, fields });
        }
    }

    /** One change, wherever it came from: the pull, or this phone's own flush. */
    private noteChange(change: ChangeRow): void {
        this.remember(change);
        if (change.field !== 'record') return;
        const value = change.value as { deleted?: boolean; room?: string; kind?: string; serviceDate?: string } | null;
        if (value?.deleted) {
            const entry = {
                room: value.room ?? 'A room',
                kind: value.kind ?? 'housekeeping',
                actor: change.actor,
                at: change.at,
                serviceDate: value.serviceDate,
            };
            this.removed.set(change.itemId, entry);
            void this.removedStore.put({ itemId: change.itemId, ...entry } satisfies RemovedRoom);
        } else if (value?.deleted === false) {
            const known = this.removed.delete(change.itemId);
            void this.removedStore.remove(change.itemId);
            if (this.removedOpen === change.itemId) this.removedOpen = null;
            // A phone that was still saying the removal was queued has to stop saying it.
            if (known) this.notice = `${value.room ?? 'The room'} is back on the list.`;
        }
    }

    private remember(change: ChangeRow): void {
        const held = this.history.get(fieldKey(change.itemId, change.field));
        if (held && held.rev > change.rev) return;
        this.history.set(fieldKey(change.itemId, change.field), { rev: change.rev, actor: change.actor, at: change.at });
    }

    private async write(itemId: string, field: FieldKey, value: unknown): Promise<void> {
        const item = this.local.get(itemId);
        const opId = await this.outbox.set(itemId, field, value);
        await this.log.append({
            at: new Date().toISOString(),
            kind: 'queued',
            room: item?.room ?? 'Room',
            field,
            value: text(value),
            opId,
            detail: 'written on this phone, waiting for a connection',
        });
        await this.refresh();
        this.render();
        if (this.syncOn) await this.sync();
    }

    /**
     * A room the property has that the phone was not given: a new unit, or one
     * that was removed by mistake. It goes through the outbox like any other
     * write, so it works with no signal and lands exactly once.
     */
    private async addRoom(): Promise<void> {
        const room = this.newRoom.trim();
        if (room === '') {
            this.notice = 'Give the room a name, like Room 7.';
            this.render();
            return;
        }
        const serviceDate = this.currentDay();
        const clash = duplicateOf(this.local.list(), { room, kind: this.newKind, serviceDate }) !== undefined;
        if (clash) {
            this.notice = `${room} is already on today's list as ${this.newKind === 'maintenance' ? 'a maintenance ticket' : 'housekeeping'}.`;
            this.render();
            return;
        }
        const itemId = crypto.randomUUID();
        const opId = await this.outbox.create({
            id: itemId,
            kind: this.newKind,
            room,
            serviceDate,
            fields: { status: this.newKind === 'maintenance' ? 'open' : 'dirty' },
        });
        await this.log.append({
            at: new Date().toISOString(),
            kind: 'queued',
            room,
            field: 'status',
            value: this.newKind === 'maintenance' ? 'Open' : 'Dirty',
            opId,
            detail: 'new room, waiting for a connection',
        });
        this.addOpen = false;
        this.newRoom = '';
        this.notice = `${room} added.`;
        await this.refresh();
        this.render();
        if (this.syncOn) await this.sync();
    }

    // ---------- actions ----------

    private toggleSync(): void {
        this.syncOn = !this.syncOn;
        void this.db.put('meta', this.syncOn, 'syncOn');
        this.notice = this.syncOn ? null : 'Sync is off on this phone. Writes stay on this device until it is back on.';
        this.render();
        if (this.syncOn) void this.sync();
    }

    private select(itemId: string | null): void {
        this.selected = itemId;
        this.notice = null;
        this.render();
        if (itemId !== null) void this.loadHistory(itemId);
    }

    /** The change stream is the record of who changed what, so it is read back rather than rebuilt. */
    private async loadHistory(itemId: string, before?: number): Promise<void> {
        try {
            const page = await this.api.history(itemId, {
                before,
                only: this.historyOnly === 'decisions' ? 'decisions' : undefined,
            });
            const earlier = before === undefined ? [] : this.histories.get(itemId) ?? [];
            this.histories.set(itemId, [...earlier, ...page.history]);
            this.historyMore.set(itemId, page.hasMore);
        } catch {
            // A phone with no signal still shows the room; the history can wait for the next visit.
            return;
        }
        if (this.selected === itemId || this.removedOpen === itemId) this.render();
    }

    /** Two views of the same record: everything, or only the moves that were decisions. */
    private historyToggle(): HTMLElement {
        const option = (value: 'all' | 'decisions', label: string) =>
            el(
                'button',
                {
                    class: `chip ${this.historyOnly === value ? 'on' : ''}`,
                    'data-focus': `history-${value}`,
                    onclick: () => {
                        if (this.historyOnly === value) return;
                        this.historyOnly = value;
                        const id = this.selected ?? this.removedOpen;
                        if (id !== null) {
                            this.histories.delete(id);
                            this.historyMore.delete(id);
                            void this.loadHistory(id);
                        }
                        this.render();
                    },
                },
                label,
            );
        return el('div', { class: 'chips' }, option('all', 'Everything'), option('decisions', 'Decisions'));
    }

    private historyList(itemId: string): HTMLElement | '' {
        const history = this.histories.get(itemId);
        if (!history || history.length === 0) return '';
        const list = el('ol', { class: 'history' });
        for (const entry of history) {
            list.append(
                el(
                    'li',
                    {},
                    el('span', { class: 'when' }, clock(entry.at)),
                    el('span', { class: 'what' }, `${entry.actor} ${this.historyLine(entry)}`),
                ),
            );
        }
        if (this.historyMore.get(itemId)) {
            const last = history[history.length - 1];
            list.append(
                el(
                    'li',
                    { class: 'more' },
                    el(
                        'button',
                        { class: 'btn ghost', onclick: () => void this.loadHistory(itemId, last?.seq) },
                        'Show earlier',
                    ),
                ),
            );
        }
        return list;
    }

    private historyLine(entry: HistoryEntry): string {
        const value = entry.value;
        switch (entry.field) {
            case 'status':
                return `moved the status to ${STATUS_LABEL[String(value)] ?? String(value)}`;
            case 'assignee':
                return value ? `assigned it to ${String(value)}` : 'cleared the assignee';
            case 'note':
                return value ? 'wrote a note' : 'cleared the note';
            case 'priority':
                return `set the priority to ${String(value)}`;
            case 'photo':
                return value ? 'added a picture' : 'removed the picture';
            case 'record':
                return 'removed the room';
            default:
                return `changed the ${entry.field}`;
        }
    }

    private async setStatus(item: LocalItem, to: string): Promise<void> {
        const from = String(item.fields.status?.value ?? '');
        if (!canTransition(item.kind, from, to)) {
            this.notice = `${STATUS_LABEL[from] ?? from} cannot go straight to ${STATUS_LABEL[to] ?? to}.`;
            this.render();
            return;
        }
        await this.write(item.id, 'status', to);
    }

    /**
     * Removing a room. It leaves this phone only when the server says so, so the
     * card keeps showing it, marked as waiting, until the server confirms.
     */
    private async removeItem(item: LocalItem): Promise<void> {
        this.confirmRemove = null;
        const opId = await this.outbox.remove(item.id);
        if (opId) {
            await this.log.append({
                at: new Date().toISOString(),
                kind: 'queued',
                room: item.room,
                field: 'record',
                value: 'removed',
                opId,
                detail: 'removal written on this phone, waiting for a connection',
            });
            this.notice = this.syncOn
                ? 'Removal sent. The room goes from both phones once the server has it.'
                : 'Removal queued. The room goes when sync is back on.';
            this.noticeOp = opId;
        } else {
            this.selected = null;
            this.notice = 'That room never left this phone, so it is gone.';
        }
        await this.refresh();
        this.render();
        if (this.syncOn) await this.sync();
    }

    /**
     * Putting a room back. A removal that never left this phone is taken out of
     * the queue and the room stays; one the server has already taken goes back as
     * a change like any other, so it works with no signal and lands exactly once.
     */
    private async restoreItem(itemId: string): Promise<void> {
        const room = this.removed.get(itemId)?.room ?? this.local.get(itemId)?.room ?? 'Room';
        const cancelled = this.queued.some((entry) => entry.op.type === 'delete' && entry.op.itemId === itemId);
        const opId = await this.outbox.restore(itemId);
        await this.log.append({
            at: new Date().toISOString(),
            kind: opId === null ? 'applied' : 'queued',
            room,
            field: 'record',
            value: 'put back',
            opId: opId ?? undefined,
            detail:
                opId === null
                    ? 'the removal never left this phone, so the room is kept'
                    : 'put back on this phone, waiting for a connection',
        });
        if (this.removedOpen === itemId) this.removedOpen = null;
        if (opId === null) this.selected = itemId;
        this.notice =
            opId === null
                ? `${room} is kept. The removal is out of the queue.`
                : this.syncOn
                  ? `${room} is going back. It returns on both phones once the server has it.`
                  : `${room} goes back when sync is back on.`;
        this.noticeOp = opId;
        if (cancelled) this.confirmRemove = null;
        await this.refresh();
        this.render();
        if (this.syncOn) await this.sync();
    }

    /**
     * What somebody has typed and not saved yet, kept on the device. A phone in a
     * corridor locks, reloads or runs out of battery mid-note; the sentence should
     * still be there when it comes back.
     */
    private keepDraft(itemId: string, value: string): void {
        this.drafts.set(itemId, value);
        void this.storeDrafts();
    }

    private async storeDrafts(): Promise<void> {
        const kept: Record<string, string> = {};
        for (const [itemId, value] of this.drafts) {
            if (value !== '') kept[itemId] = value;
        }
        await this.db.put('meta', kept, 'drafts');
    }

    private async loadDrafts(): Promise<void> {
        const kept = (await this.db.get<Record<string, string>>('meta', 'drafts')) ?? {};
        const known = new Set(this.local.list().map((item) => item.id));
        const owner = (key: string) => key.replace(/^(problem|priority):/, '');
        for (const [key, value] of Object.entries(kept)) {
            // A draft for a room this phone no longer has is no use to anyone.
            if (known.has(owner(key)) && value !== '') this.drafts.set(key, value);
        }
    }

    private async saveNote(item: LocalItem): Promise<void> {
        const draft = this.drafts.get(item.id) ?? String(item.fields.note?.value ?? '');
        const current = String(item.fields.note?.value ?? '');
        if (draft === current) {
            this.notice = 'Nothing to save.';
            this.render();
            return;
        }
        await this.write(item.id, 'note', draft);
        this.drafts.delete(item.id);
        await this.storeDrafts();
    }

    private async setPriority(item: LocalItem, value: string): Promise<void> {
        await this.write(item.id, 'priority', value);
    }

    private async setAssignee(item: LocalItem, value: string): Promise<void> {
        await this.write(item.id, 'assignee', value === '' ? null : value);
    }

    /**
     * A picture is shrunk here, on the phone, before anything is queued. One that
     * is still too big after shrinking is refused with its size, not sent slowly.
     */
    private async pickPhoto(item: LocalItem, file: File | null): Promise<void> {
        if (!file) return;
        try {
            const shrunk = await shrinkPhoto(file);
            const id = crypto.randomUUID();
            this.photoUrls.set(id, URL.createObjectURL(shrunk.blob));
            this.draftPhotos.set(item.id, {
                id,
                itemId: item.id,
                mime: shrunk.mime,
                width: shrunk.width,
                height: shrunk.height,
                blob: shrunk.blob,
            });
            this.notice = `Picture ready, ${Math.round(shrunk.bytes / 1024)} KB.`;
        } catch (error) {
            this.draftPhotos.delete(item.id);
            this.notice = describe(error);
        }
        this.render();
    }

    /**
     * A picture on the room itself. The housekeeper is in front of the stain and the
     * front desk needs to see it, so it goes on the room rather than on a ticket
     * somebody has to raise first. Shrunk here, queued like the ticket's picture,
     * and written as a field change so it syncs and can be replaced or removed.
     */
    private async pickRoomPhoto(item: LocalItem, file: File | null): Promise<void> {
        if (!file) return;
        try {
            const shrunk = await shrinkPhoto(file);
            const id = crypto.randomUUID();
            this.photoUrls.set(id, URL.createObjectURL(shrunk.blob));
            await this.photos.queue({
                id,
                itemId: item.id,
                mime: shrunk.mime,
                width: shrunk.width,
                height: shrunk.height,
                blob: shrunk.blob,
            });
            await this.write(item.id, 'photo', id);
            this.notice = `Picture on ${item.room}, ${Math.round(shrunk.bytes / 1024)} KB. It goes with the next sync.`;
        } catch (error) {
            this.notice = describe(error);
            this.render();
        }
    }

    private async clearRoomPhoto(item: LocalItem): Promise<void> {
        await this.write(item.id, 'photo', null);
        this.notice = `Picture taken off ${item.room}. The old one stays in the history.`;
    }

    private draftPhotoView(item: LocalItem): HTMLElement | '' {
        const draft = this.draftPhotos.get(item.id);
        if (!draft) return '';
        return el(
            'div',
            { class: 'draft-photo' },
            el('img', { class: 'photo', src: this.photoUrls.get(draft.id) ?? '', alt: 'The picture on this ticket' }),
            el(
                'button',
                {
                    class: 'btn ghost',
                    onclick: () => {
                        this.draftPhotos.delete(item.id);
                        this.render();
                    },
                },
                'Remove the picture',
            ),
        );
    }

    private photoSrc(item: LocalItem): string | null {
        const id = item.fields.photo?.value;
        if (typeof id !== 'string' || id === '') return null;
        return this.photoUrls.get(id) ?? `/photos/${id}`;
    }

    private async reportProblem(item: LocalItem): Promise<void> {
        const draft = this.drafts.get(`problem:${item.id}`) ?? '';
        if (draft.trim().length === 0) {
            this.notice = 'Write what is wrong before sending it to maintenance.';
            this.render();
            return;
        }
        const priority = this.drafts.get(`priority:${item.id}`) ?? 'normal';
        const id = crypto.randomUUID();
        const picture = this.draftPhotos.get(item.id);
        const opId = await this.outbox.create({
            id,
            kind: 'maintenance',
            room: item.room,
            serviceDate: item.serviceDate,
            fields: { status: 'open', assignee: null, priority, note: draft.trim(), photo: picture?.id ?? null },
        });
        if (picture) {
            await this.photos.queue({ ...picture, itemId: id });
            this.draftPhotos.delete(item.id);
        }
        // The next report starts clean rather than with the last one's urgency.
        this.drafts.delete(`problem:${item.id}`);
        this.drafts.delete(`priority:${item.id}`);
        await this.storeDrafts();
        // Whoever wrote it should hear that it landed. Whether the ticket has reached
        // the server is a different question, and the card's own badge answers that.
        this.notice = `${item.room} reported to maintenance.`;
        await this.log.append({
            at: new Date().toISOString(),
            kind: 'queued',
            room: item.room,
            field: 'new item',
            value: draft.trim(),
            opId,
            detail: picture
                ? 'maintenance item and its picture written on this phone, waiting for a connection'
                : 'maintenance item written on this phone, waiting for a connection',
        });
        await this.refresh();
        this.render();
        if (this.syncOn) await this.sync();
    }

    private async resolve(conflict: ServerConflict, resolution: 'mine' | 'theirs'): Promise<void> {
        const removal = conflict.field === 'record';
        try {
            await this.api.resolve(conflict.id, resolution, this.device.actor, this.device.id);
            await this.log.append({
                at: new Date().toISOString(),
                kind: 'resolved',
                room: this.local.get(conflict.itemId)?.room ?? 'Room',
                field: conflict.field,
                value: removal ? (resolution === 'mine' ? 'removed' : 'kept') : resolution === 'mine' ? text(conflict.mine) : text(conflict.theirs),
                detail: removal
                    ? resolution === 'mine'
                        ? 'removed the room anyway'
                        : 'kept the room'
                    : resolution === 'mine'
                      ? 'kept my value'
                      : 'took the other value',
            });
            this.notice = removal
                ? resolution === 'mine'
                    ? 'The room was removed.'
                    : 'The room stays.'
                : resolution === 'mine'
                  ? 'Your value is saved.'
                  : 'Their value stays.';
            await this.pull();
        } catch (error) {
            if (error instanceof ApiError && error.status === 409) {
                this.notice = `${error.message}. The latest values were loaded; look before deciding.`;
                await this.pull();
            } else {
                this.syncError = describe(error);
            }
        }
        await this.refresh();
        this.render();
    }

    private async resetDemo(): Promise<void> {
        try {
            await this.api.resetDemo();
            this.notice = 'Demo data reset. Reload both phones.';
        } catch (error) {
            this.notice = `Could not reset: ${describe(error)}`;
        }
        this.render();
    }

    private async forgetDevice(): Promise<void> {
        await this.db.clearAll();
        location.reload();
    }

    // ---------- views ----------

    private openRemoved(itemId: string): void {
        this.removedOpen = itemId;
        this.notice = null;
        this.render();
        void this.loadHistory(itemId);
    }

    private removedView(itemId: string): HTMLElement {
        const entry = this.removed.get(itemId);
        const section = el(
            'section',
            { class: 'detail' },
            el(
                'button',
                {
                    class: 'back',
                    onclick: () => {
                        this.removedOpen = null;
                        this.render();
                    },
                },
                'All rooms',
            ),
            el('div', { class: 'detail-head' }, el('h2', {}, entry?.room ?? 'A room'), el('span', { class: 'pill' }, 'Removed')),
            el('p', { class: 'meta' }, entry ? `${entry.actor} removed it at ${clock(entry.at)}.` : 'This room is gone.'),
        );
        const waiting = this.queued.some((queued) => queued.op.type === 'restore' && queued.op.itemId === itemId);
        section.append(
            el(
                'div',
                { class: 'actions' },
                waiting
                    ? el('p', { class: 'fine' }, 'Put back on this phone. It reaches the server with the next sync.')
                    : el(
                          'button',
                          { class: 'btn primary', onclick: () => void this.restoreItem(itemId) },
                          'Put this room back',
                      ),
            ),
            el(
                'p',
                { class: 'fine' },
                'It comes back as it was, with its notes and its history, on every phone. Nothing else here can be changed.',
            ),
        );
        section.append(el('h3', { class: 'label' }, 'What happened'), this.historyToggle());
        const history = this.historyList(itemId);
        if (history !== '') section.append(history);
        return section;
    }

    private view(): HTMLElement {
        const wrap = el('div', { class: 'phone' }, this.topbar());
        wrap.append(this.holderbar());
        wrap.append(this.syncbar());
        if (this.notice) wrap.append(el('p', { class: 'notice' }, this.notice));
        const main = el('main', { class: 'main' });
        const selected = this.selected ? this.local.get(this.selected) : undefined;
        if (this.removedOpen) main.append(this.removedView(this.removedOpen));
        else if (selected) main.append(this.detail(selected));
        else {
            const open = this.conflicts.length;
            if (open > 0) main.append(this.conflictSection());
            main.append(this.daybar());
            main.append(this.list());
        }
        wrap.append(main);
        wrap.append(this.panel());
        return wrap;
    }

    private topbar(): HTMLElement {
        const on = this.syncOn;
        return el(
            'header',
            { class: 'topbar' },
            el(
                'div',
                { class: 'brand' },
                el('span', { class: 'name' }, 'Turnover'),
                el('span', { class: 'who' }, `${this.device.title} phone`),
            ),
            el(
                'button',
                {
                    class: `switch ${on ? 'on' : 'off'}`,
                    'data-focus': 'sync-toggle',
                    'aria-pressed': on ? 'true' : 'false',
                    onclick: () => this.toggleSync(),
                },
                el('span', { class: 'dot' }),
                on ? 'Sync on' : 'Sync off',
            ),
        );
    }

    /** A shared phone: whoever is holding it says so, and the record follows. */
    private holderbar(): HTMLElement {
        const people = this.people();
        return el(
            'div',
            { class: 'holder' },
            el('span', {}, 'Holding this phone'),
            el(
                'select',
                {
                    class: 'holder-name',
                    'data-focus': 'holder',
                    onchange: (event: Event) => void this.holdAs((event.target as HTMLSelectElement).value),
                },
                ...people.map((person) => el('option', { value: person, selected: person === this.holder }, person)),
            ),
        );
    }

    /** The names this phone offers: the lodge's own when it has them. */
    private people(): string[] {
        if (this.staff.length > 0) return this.staff;
        return [this.device.actor, ...this.device.people.filter((person) => person !== this.device.actor)];
    }

    private async holdAs(person: string): Promise<void> {
        if (person === this.holder) return;
        this.holder = person;
        await this.db.put('meta', person, 'holder');
        this.outbox.setActor(person);
        this.notice = `${person} is holding this phone. What happens next is in their name.`;
        this.render();
    }

    private syncbar(): HTMLElement {
        const waiting = this.queued.length + this.picturesWaiting.length;
        const pending = waitingLine({ changes: this.queued.length, pictures: this.picturesWaiting.length });
        let line: string;
        if (!this.syncOn) line = waiting === 0 ? 'Offline. Nothing waiting.' : `Offline. ${pending}.`;
        else if (this.syncError) {
            const waitingPart = waiting === 0 ? '' : ` ${pending}.`;
            const soon = this.retryAt === null ? '' : ` ${retryLine(Math.max(0, this.retryAt - Date.now()))}`;
            line = `Can't reach the server.${waitingPart}${soon}`;
        }
        else if (this.lastSync) line = waiting === 0 ? `Synced at ${clock(this.lastSync)}.` : `Synced at ${clock(this.lastSync)}. ${pending}.`;
        else line = 'Not synced yet.';
        return el(
            'div',
            { class: `syncbar ${this.syncOn ? '' : 'off'} ${this.syncError ? 'bad' : ''}` },
            el('span', { class: 'state' }, this.syncOn ? (this.syncError ? 'No signal' : 'Online') : 'Offline'),
            el('span', { class: 'line' }, line),
        );
    }

    /** The days this phone holds rooms for, oldest first. */
    private days(): string[] {
        return [...new Set(this.local.list().map((item) => item.serviceDate))].sort();
    }

    /**
     * The day the phone is working. A person picks it; until they do it is the
     * day the property is on, so a phone that opens at eleven at night does not
     * land on an empty tomorrow.
     */
    private currentDay(): string {
        if (this.day !== null) return this.day;
        const days = this.days();
        return days.includes(todayIso()) ? todayIso() : days[0] ?? todayIso();
    }

    private setMine(only: boolean): void {
        this.mineOnly = only;
        this.stateOnly = null;
        this.render();
    }

    /** One state at a time, or none. Tapping the state that is on takes it off. */
    private setState(state: string | null): void {
        this.stateOnly = state;
        this.render();
    }

    private pickDay(day: string): void {
        this.day = day;
        this.stateOnly = null;
        this.addOpen = false;
        this.newRoom = '';
        this.render();
    }

    /** Today, tomorrow, and any other day this phone has rooms for. */
    private daybar(): HTMLElement {
        const today = todayIso();
        const ahead = addDays(today, 1);
        const chosen = this.currentDay();
        const days = [...new Set([today, ahead, ...this.days()])].sort();
        const bar = el(
            'div',
            { class: 'daybar' },
            el(
                'button',
                {
                    class: 'chip step',
                    'data-focus': 'day-before',
                    'aria-label': `The day before ${readDate(chosen)}`,
                    onclick: () => this.pickDay(addDays(chosen, -1)),
                },
                '\u2190',
            ),
        );
        for (const day of days) {
            const label = day === today ? 'Today' : day === ahead ? 'Tomorrow' : readDate(day);
            bar.append(
                el(
                    'button',
                    {
                        class: `chip ${day === chosen ? 'on' : ''}`,
                        'data-focus': `day-${day}`,
                        onclick: () => this.pickDay(day),
                    },
                    label,
                ),
            );
        }
        bar.append(
            el(
                'button',
                {
                    class: 'chip step',
                    'data-focus': 'day-after',
                    'aria-label': `The day after ${readDate(chosen)}`,
                    onclick: () => this.pickDay(addDays(chosen, 1)),
                },
                '\u2192',
            ),
        );
        return bar;
    }

    private list(): HTMLElement {
        const day = this.currentDay();
        const forDay = this.local.list().filter((item) => item.serviceDate === day);
        // "Mine" is the person holding the phone now, not the person it was set up
        // for: Lerato after lunch should see her rooms, not Nomsa's.
        const owner = this.device.owner === undefined ? undefined : this.holder;
        const mine = owner === undefined ? [] : onlyMine(forDay, owner);
        const shown = this.mineOnly ? mine : forDay;
        // Somebody about to walk the property wants the dirty rooms, not all twenty.
        // The counts are the buttons, so the number and the filter are one thing.
        const counts = statusCounts(shown);
        const items = (this.stateOnly === null
            ? shown
            : shown.filter((item) => String(item.fields.status?.value ?? '') === this.stateOnly)
        ).sort((left, right) => roomOrder(left).localeCompare(roomOrder(right)));
        const heading = day === todayIso() ? 'Rooms today' : `Rooms for ${readDate(day)}`;
        const section = el(
            'section',
            { class: 'rooms' },
            el('h2', { class: 'section-title' }, heading, el('span', { class: 'count' }, String(items.length))),
        );
        // A room belongs to its day, so one nobody got to yesterday does not follow
        // itself forward. The first thing a manager needs in the morning is that it is
        // still there, which is the one thing a list of today's rooms cannot say.
        const before = addDays(day, -1);
        const left = day === todayIso() ? unfinishedOn(this.local.list(), before) : [];
        if (left.length > 0) {
            const shown = left.slice(0, 5).map((item) => item.room);
            const rest = left.length - shown.length;
            const names = shown.join(', ') + (rest > 0 ? ` and ${rest} more` : '');
            section.append(
                el(
                    'p',
                    { class: 'left-over' },
                    `${names} ${left.length === 1 ? 'was' : 'were'} not finished on ${readDate(before)}. `,
                    el(
                        'button',
                        { class: 'link', 'data-focus': 'left-over-day', onclick: () => this.pickDay(before) },
                        'Show that day',
                    ),
                ),
            );
        }
        if (owner !== undefined && forDay.length > 0) {
            // A phone that belongs to somebody can leave everybody else's rooms out.
            // With no rooms on the day there is nothing to filter, and two chips
            // reading zero are two things to press that do nothing.
            section.append(
                el(
                    'div',
                    { class: 'chips mine' },
                    el(
                        'button',
                        {
                            class: `chip ${this.mineOnly ? '' : 'on'}`,
                            'data-focus': 'all-rooms',
                            onclick: () => this.setMine(false),
                        },
                        `All ${forDay.length}`,
                    ),
                    el(
                        'button',
                        {
                            class: `chip ${this.mineOnly ? 'on' : ''}`,
                            'data-focus': 'my-rooms',
                            onclick: () => this.setMine(true),
                        },
                        `Mine ${mine.length}`,
                    ),
                ),
            );
        }
        if (counts.length > 0) {
            // Twenty rooms sorted by number say nothing at a glance about how much
            // work is left. The counts say it, worst state first, and each one is the
            // filter for that state, so the number is also the way to the rooms.
            const states = el('div', { class: 'chips states' });
            for (const entry of counts) {
                const on = this.stateOnly === entry.state;
                states.append(
                    el(
                        'button',
                        {
                            class: `chip ${on ? 'on' : ''}`,
                            'data-focus': `state-${entry.state}`,
                            onclick: () => this.setState(on ? null : entry.state),
                        },
                        `${STATUS_LABEL[entry.state] ?? entry.state} ${entry.count}`,
                    ),
                );
            }
            section.append(states);
        }
        const gone = this.removedSection(day);
        if (items.length === 0) {
            const said =
                this.stateOnly !== null
                    ? `No room on this list is ${(STATUS_LABEL[this.stateOnly] ?? this.stateOnly).toLowerCase()} any more.`
                    : this.mineOnly && forDay.length > 0
                    ? 'None of this day\'s rooms are assigned to you.'
                    : gone !== null && forDay.length === 0
                      ? // The last room of a day is the one most likely to be removed by
                        // mistake, and it used to take the way back off the screen with it.
                        `Nothing is left on the list for ${readDate(day)}. What was removed is below.`
                      : this.days().length === 0
                        ? // A phone that has synced and found nothing is not waiting for
                          // its first sync; saying so on a screen that says "Synced at
                          // 03:42" reads as a bug in the app.
                          this.lastSync !== null
                            ? 'No rooms on this day yet.'
                            : this.syncOn
                              ? 'No rooms yet. Waiting for the first sync.'
                              : 'No rooms on this phone yet. Turn sync on to pull them.'
                        : `No rooms on the list for ${readDate(day)} yet.`;
            section.append(el('p', { class: 'empty' }, said));
        }
        for (const item of items) section.append(this.roomCard(item));
        if (gone !== null) section.append(gone);
        section.append(this.addRoomRow());
        return section;
    }

    /**
     * Rooms somebody removed, kept on the phone so a mistake has a way back. It
     * stays on the screen when the day's list is empty: removing the last room of
     * a day must not take the way back to it off the screen as well. A room belongs
     * to its day here too, so yesterday's removal does not sit under today's list.
     */
    private removedSection(day: string): HTMLElement | null {
        const mine = [...this.removed.entries()].filter(
            // An entry from before the phone kept the day stays where it is, because
            // losing the way back to a room is worse than a row on the wrong day.
            ([, entry]) => entry.serviceDate === undefined || entry.serviceDate === day,
        );
        if (mine.length === 0) return null;
        const gone = el(
            'section',
            { class: 'gone' },
            el('h2', { class: 'section-title' }, 'Removed', el('span', { class: 'count' }, String(mine.length))),
        );
        for (const [itemId, entry] of mine) {
            gone.append(
                el(
                    'article',
                    { class: 'room gone-room', onclick: () => this.openRemoved(itemId) },
                    el('div', { class: 'room-head' }, el('h3', {}, entry.room), el('span', { class: 'pill' }, 'Removed')),
                    el('p', { class: 'meta' }, `${entry.actor} removed it at ${clock(entry.at)}`),
                ),
            );
        }
        return gone;
    }

    /** Adding a room is rare, so it stays a quiet line until it is needed. */
    private addRoomRow(): HTMLElement {
        if (!this.addOpen) {
            return el(
                'p',
                { class: 'add-line' },
                el(
                    'button',
                    {
                        class: 'back',
                        onclick: () => {
                            this.addOpen = true;
                            this.notice = null;
                            this.render();
                        },
                    },
                    'Add a room',
                ),
            );
        }
        return el(
            'div',
            { class: 'add-room' },
            el('h2', { class: 'section-title' }, 'Add a room'),
            el('label', { class: 'label' }, 'Room'),
            el('input', {
                class: 'input',
                type: 'text',
                value: this.newRoom,
                placeholder: 'Room 7',
                maxlength: '40',
                'data-focus': 'new-room',
                oninput: (event: Event) => {
                    this.newRoom = (event.target as HTMLInputElement).value;
                },
            }),
            el('label', { class: 'label' }, 'Kind'),
            el(
                'select',
                {
                    class: 'input',
                    value: this.newKind,
                    'data-focus': 'new-kind',
                    onchange: (event: Event) => {
                        this.newKind = (event.target as HTMLSelectElement).value as ItemKind;
                        this.render();
                    },
                },
                el('option', { value: 'housekeeping' }, 'Housekeeping'),
                el('option', { value: 'maintenance' }, 'Maintenance'),
            ),
            el(
                'div',
                { class: 'actions' },
                el('button', { class: 'btn primary', onclick: () => void this.addRoom() }, 'Add room'),
                el(
                    'button',
                    {
                        class: 'btn ghost',
                        onclick: () => {
                            this.addOpen = false;
                            this.newRoom = '';
                            this.render();
                        },
                    },
                    'Cancel',
                ),
            ),
        );
    }

    /** Housekeeping moves rooms. Front desk moves maintenance tickets. Notes are open to both. */
    private mayMoveStatus(item: LocalItem): boolean {
        return this.device.role === 'housekeeping' ? item.kind === 'housekeeping' : item.kind === 'maintenance';
    }

    private roomCard(item: LocalItem): HTMLElement {
        const status = String(item.fields.status?.value ?? '');
        const note = String(item.fields.note?.value ?? '');
        const assignee = item.fields.assignee?.value ? String(item.fields.assignee.value) : 'Unassigned';
        const waiting = Object.values(item.fields).some((field) => field?.pending);
        const conflicted = this.conflicts.some((conflict) => conflict.itemId === item.id);
        const urgency = urgencyBadge(item.kind, item.fields.priority?.value);
        const action = this.mayMoveStatus(item) ? ACTIONS[status]?.[0] : undefined;
        const next = action && canTransition(item.kind, status, action.to) ? action : undefined;

        const card = el(
            'article',
            { class: `room ${conflicted ? 'has-conflict' : ''}`, onclick: () => this.select(item.id) },
            el(
                'div',
                { class: 'room-head' },
                el('h3', {}, item.room),
                el('span', { class: `pill s-${status}` }, STATUS_LABEL[status] ?? status),
            ),
            el('p', { class: 'meta' }, `${assignee}, ${item.kind === 'maintenance' ? 'maintenance' : 'housekeeping'}`),
            note ? el('p', { class: 'note' }, note) : null,
            this.photoSrc(item)
                ? el('img', { class: 'photo thumb', src: this.photoSrc(item) ?? '', alt: `Picture on ${item.room}` })
                : null,
            el(
                'div',
                { class: 'badges' },
                urgency ? el('span', { class: `badge urgency ${urgency === 'Low' ? 'low' : ''}` }, urgency) : null,
                conflicted ? el('span', { class: 'badge conflict' }, 'Needs a decision') : null,
                waiting ? el('span', { class: 'badge waiting' }, 'Waiting to sync') : null,
            ),
        );
        if (next) {
            card.append(
                el(
                    'button',
                    {
                        class: 'btn primary small',
                        onclick: (event: Event) => {
                            event.stopPropagation();
                            void this.setStatus(item, next.to);
                        },
                    },
                    next.label,
                ),
            );
        }
        return card;
    }

    private detail(item: LocalItem): HTMLElement {
        const status = String(item.fields.status?.value ?? '');
        const note = this.drafts.get(item.id) ?? String(item.fields.note?.value ?? '');
        const assignee = item.fields.assignee?.value ? String(item.fields.assignee.value) : '';
        const statusState = this.history.get(fieldKey(item.id, 'status'));
        const section = el(
            'section',
            { class: 'detail' },
            el('button', { class: 'back', onclick: () => this.select(null) }, 'All rooms'),
            el(
                'div',
                { class: 'detail-head' },
                el('h2', {}, item.room),
                el('span', { class: `pill s-${status}` }, STATUS_LABEL[status] ?? status),
            ),
            el(
                'p',
                { class: 'meta' },
                `${item.kind === 'maintenance' ? 'Maintenance' : 'Housekeeping'} for ${readDate(item.serviceDate)}`,
            ),
            statusState ? el('p', { class: 'meta small' }, `Last status change: ${statusState.actor} at ${clock(statusState.at)}`) : null,
        );

        const mine = this.conflicts.filter((conflict) => conflict.itemId === item.id);
        for (const conflict of mine) section.append(this.conflictCard(conflict));

        const actions = this.mayMoveStatus(item) ? ACTIONS[status] ?? [] : [];
        const allowed = actions.filter((action) => canTransition(item.kind, status, action.to));
        if (allowed.length > 0) {
            const row = el('div', { class: 'actions' });
            for (const action of allowed) {
                row.append(
                    el(
                        'button',
                        { class: `btn ${action.secondary ? 'secondary' : 'primary'}`, onclick: () => void this.setStatus(item, action.to) },
                        action.label,
                    ),
                );
            }
            section.append(el('h3', { class: 'label' }, 'Status'), row);
        }

        if (item.kind === 'maintenance') {
            const priority = String(item.fields.priority?.value ?? 'normal');
            section.append(
                el('h3', { class: 'label' }, 'Urgency'),
                el(
                    'select',
                    {
                        class: 'input',
                        'data-focus': `priority-${item.id}`,
                        onchange: (event: Event) => void this.setPriority(item, (event.target as HTMLSelectElement).value),
                    },
                    ...(['low', 'normal', 'urgent'] as const).map((level) =>
                        el('option', { value: level, selected: priority === level }, level === 'normal' ? 'Normal' : level === 'urgent' ? 'Urgent' : 'Low'),
                    ),
                ),
            );
        }

        section.append(
            el('h3', { class: 'label' }, 'Assigned to'),
            el(
                'select',
                {
                    class: 'input',
                    'data-focus': `assignee-${item.id}`,
                    onchange: (event: Event) => void this.setAssignee(item, (event.target as HTMLSelectElement).value),
                },
                el('option', { value: '', selected: assignee === '' }, 'Unassigned'),
                ...(this.staff.length > 0 ? this.staff : this.device.people).map((person) =>
                    el('option', { value: person, selected: assignee === person }, person),
                ),
            ),
        );

        if (item.kind === 'housekeeping') {
            const picture = this.photoSrc(item);
            section.append(
                el('h3', { class: 'label' }, 'Picture'),
                picture
                    ? el('img', { class: 'photo', src: picture, alt: `Picture on ${item.room}` })
                    : el(
                          'p',
                          { class: 'fine' },
                          'A picture of what is wrong goes on the room, so the front desk sees it without walking over.',
                      ),
                el(
                    'div',
                    { class: 'actions' },
                    el(
                        'label',
                        { class: 'pick', 'data-focus': `room-photo-${item.id}` },
                        picture ? 'Replace the picture' : 'Add a picture',
                        el('input', {
                            type: 'file',
                            accept: 'image/*',
                            capture: 'environment',
                            onchange: (event: Event) =>
                                void this.pickRoomPhoto(item, (event.target as HTMLInputElement).files?.[0] ?? null),
                        }),
                    ),
                    picture
                        ? el('button', { class: 'btn ghost', onclick: () => void this.clearRoomPhoto(item) }, 'Remove the picture')
                        : null,
                ),
            );
        } else if (this.photoSrc(item)) {
            section.append(
                el('h3', { class: 'label' }, 'Picture'),
                el('img', { class: 'photo', src: this.photoSrc(item) ?? '', alt: `Picture on the ticket for ${item.room}` }),
            );
        }

        section.append(
            el('h3', { class: 'label' }, 'Note'),
            el('textarea', {
                class: 'input note-input',
                rows: 3,
                'data-focus': `note-${item.id}`,
                placeholder: 'Anything the next person needs to know',
                oninput: (event: Event) => this.keepDraft(item.id, (event.target as HTMLTextAreaElement).value),
            }, note),
            el(
                'div',
                { class: 'actions' },
                el('button', { class: 'btn secondary', onclick: () => void this.saveNote(item) }, 'Save note'),
            ),
        );

        // Whoever finds the broken thing reports it. The housekeeper is usually the one
        // standing in the room, and making her walk to the desk to say it is how a tap
        // stays dripping until the afternoon.
        if (item.kind === 'housekeeping') {
            const draft = this.drafts.get(`problem:${item.id}`) ?? '';
            const priority = this.drafts.get(`priority:${item.id}`) ?? 'normal';
            section.append(
                el('h3', { class: 'label' }, 'Report a problem'),
                el('input', {
                    class: 'input',
                    type: 'text',
                    'data-focus': `problem-${item.id}`,
                    placeholder: 'What is wrong in this room',
                    value: draft,
                    oninput: (event: Event) => this.keepDraft(`problem:${item.id}`, (event.target as HTMLInputElement).value),
                }),
                el(
                    'div',
                    { class: 'row' },
                    el(
                        'select',
                        {
                            class: 'input',
                            'data-focus': `priority-${item.id}`,
                            onchange: (event: Event) => this.keepDraft(`priority:${item.id}`, (event.target as HTMLSelectElement).value),
                        },
                        el('option', { value: 'low', selected: priority === 'low' }, 'Low'),
                        el('option', { value: 'normal', selected: priority === 'normal' }, 'Normal'),
                        el('option', { value: 'urgent', selected: priority === 'urgent' }, 'Urgent'),
                    ),
                    el(
                        'label',
                        { class: 'pick', 'data-focus': `photo-${item.id}` },
                        'Add a picture',
                        el('input', {
                            type: 'file',
                            accept: 'image/*',
                            capture: 'environment',
                            onchange: (event: Event) => void this.pickPhoto(item, (event.target as HTMLInputElement).files?.[0] ?? null),
                        }),
                    ),
                ),
                this.draftPhotoView(item),
                el(
                    'div',
                    { class: 'actions' },
                    el('button', { class: 'btn primary', onclick: () => void this.reportProblem(item) }, 'Send to maintenance'),
                ),
            );
        }

        section.append(el('h3', { class: 'label' }, 'History'), this.historyToggle());
        const history = this.historyList(item.id);
        if (history !== '') section.append(history);
        else if (this.histories.has(item.id)) section.append(el('p', { class: 'fine' }, 'No decisions yet.'));

        const removalWaiting = this.queued.some((queued) => queued.op.type === 'delete' && queued.op.itemId === item.id);
        if (removalWaiting) {
            section.append(
                el('h3', { class: 'label' }, 'Remove'),
                el('p', { class: 'fine' }, 'The removal is on this phone and has not reached the server yet.'),
                el(
                    'div',
                    { class: 'actions' },
                    el('button', { class: 'btn primary', onclick: () => void this.restoreItem(item.id) }, 'Keep this room'),
                ),
            );
        } else
            section.append(
            el('h3', { class: 'label' }, 'Remove'),
            this.confirmRemove === item.id
                ? el(
                      'div',
                      { class: 'actions' },
                      el('button', { class: 'btn danger', onclick: () => void this.removeItem(item) }, 'Yes, remove it'),
                      el(
                          'button',
                          {
                              class: 'btn secondary',
                              onclick: () => {
                                  this.confirmRemove = null;
                                  this.render();
                              },
                          },
                          'Keep it',
                      ),
                  )
                : el(
                      'button',
                      {
                          class: 'btn ghost',
                          'data-focus': 'remove',
                          onclick: () => {
                              this.confirmRemove = item.id;
                              this.render();
                          },
                      },
                      'Remove this room',
                  ),
            el(
                'p',
                { class: 'fine' },
                'It goes from both phones. If someone changed the room after this phone last synced, the decision comes back to you.',
            ),
        );

        return section;
    }

    private conflictSection(): HTMLElement {
        const section = el(
            'section',
            { class: 'conflicts' },
            el(
                'h2',
                { class: 'section-title' },
                'Needs a decision',
                el('span', { class: 'count' }, String(this.conflicts.length)),
            ),
            el('p', { class: 'lede small' }, 'Two people changed the same thing from the same version. Nothing was lost.'),
        );
        for (const conflict of this.conflicts) section.append(this.conflictCard(conflict));
        return section;
    }

    private conflictCard(conflict: ServerConflict): HTMLElement {
        const item = this.local.get(conflict.itemId);
        if (conflict.field === 'record') return this.deleteConflictCard(conflict, item);
        const winner = this.history.get(fieldKey(conflict.itemId, conflict.field));
        const known = winner && winner.rev === conflict.currentRev;
        const theirsWho = known ? winner.actor : 'someone else';
        const theirsWhen = clock(known ? winner.at : conflict.createdAt);
        return el(
            'article',
            { class: 'conflict-card' },
            el(
                'button',
                {
                    class: 'conflict-title',
                    onclick: () => {
                        if (item) this.select(item.id);
                    },
                },
                `${item?.room ?? 'Room'}, ${(FIELD_LABEL[conflict.field] ?? conflict.field).toLowerCase()}`,
            ),
            el(
                'div',
                { class: 'sides' },
                el(
                    'div',
                    { class: 'side mine' },
                    el('span', { class: 'side-label' }, `Yours (${conflict.actor})`),
                    el('p', {}, text(conflict.mine)),
                ),
                el(
                    'div',
                    { class: 'side theirs' },
                    el('span', { class: 'side-label' }, `Theirs (${theirsWho} at ${theirsWhen})`),
                    el('p', {}, text(conflict.theirs)),
                ),
            ),
            el('p', { class: 'fine' }, `${item?.room ?? 'The room'} shows ${theirsWho}'s value until someone decides.`),
            el(
                'div',
                { class: 'actions' },
                el('button', { class: 'btn primary', onclick: () => void this.resolve(conflict, 'mine') }, 'Keep mine'),
                el('button', { class: 'btn secondary', onclick: () => void this.resolve(conflict, 'theirs') }, 'Use theirs'),
            ),
        );
    }

    /**
     * A removal that would have thrown away somebody else's change. The card says
     * what moved and who moved it, and the room stays until a person decides.
     */
    private deleteConflictCard(conflict: ServerConflict, item: LocalItem | undefined): HTMLElement {
        const changed = (conflict.theirs as { changed?: { field: FieldKey; actor: string; at: string }[] } | null)?.changed ?? [];
        const what = changed.length
            ? changed.map((entry) => `${FIELD_LABEL[entry.field] ?? entry.field} changed by ${entry.actor} at ${clock(entry.at)}`).join(', ')
            : 'the room changed after this phone last looked';
        return el(
            'article',
            { class: 'conflict-card' },
            el(
                'button',
                {
                    class: 'conflict-title',
                    onclick: () => {
                        if (item) this.select(item.id);
                    },
                },
                `${item?.room ?? 'Room'} was removed`,
            ),
            el(
                'div',
                { class: 'sides' },
                el(
                    'div',
                    { class: 'side mine' },
                    el('span', { class: 'side-label' }, `Yours (${conflict.actor})`),
                    el('p', {}, 'Remove the room'),
                ),
                el(
                    'div',
                    { class: 'side theirs' },
                    el('span', { class: 'side-label' }, 'Since you last synced'),
                    el('p', {}, what),
                ),
            ),
            el('p', { class: 'fine' }, `${item?.room ?? 'The room'} is still here until someone decides.`),
            el(
                'div',
                { class: 'actions' },
                el('button', { class: 'btn primary', onclick: () => void this.resolve(conflict, 'mine') }, 'Remove it'),
                el('button', { class: 'btn secondary', onclick: () => void this.resolve(conflict, 'theirs') }, 'Keep the room'),
            ),
        );
    }

    private panel(): HTMLElement {
        const sent = this.entries.filter((entry) => entry.kind !== 'queued').slice().reverse();
        const opsSent = this.entries.filter((entry) => entry.opId && entry.kind !== 'queued').length;
        const waitingFor = new Map(this.entries.filter((entry) => entry.kind === 'queued' && entry.opId).map((entry) => [entry.opId, entry]));
        const section = el(
            'section',
            { class: `panel ${this.panelOpen ? 'open' : ''}` },
            el(
                'button',
                { class: 'panel-head', 'data-focus': 'panel-toggle', onclick: () => { this.panelOpen = !this.panelOpen; this.render(); } },
                el('span', { class: 'panel-title' }, 'Sync panel'),
                el(
                    'span',
                    { class: 'panel-count' },
                    this.queued.length + this.picturesWaiting.length === 0
                        ? `${opsSent} sent`
                        : `${this.queued.length + this.picturesWaiting.length} queued, ${opsSent} sent`,
                ),
                el('span', { class: 'chev' }, this.panelOpen ? 'Hide' : 'Show'),
            ),
        );
        if (!this.panelOpen) return section;

        const waitingCount = this.queued.length + this.picturesWaiting.length;
        section.append(el('h3', { class: 'label' }, `Waiting to send (${waitingCount})`));
        if (waitingCount === 0) section.append(el('p', { class: 'empty' }, 'Nothing waiting.'));
        for (const entry of this.queued) {
            const op = entry.op;
            const room = op.type === 'create' ? op.room : this.local.get(op.itemId)?.room ?? 'Room';
            const field = op.type === 'create' ? 'new item' : op.type === 'set' ? op.field : 'record';
            const value =
                op.type === 'create'
                    ? Object.keys(op.fields).join(', ')
                    : op.type === 'set'
                      ? text(op.value)
                      : op.type === 'delete'
                        ? 'removed'
                        : 'put back';
            const written = waitingFor.get(op.opId)?.at;
            section.append(
                el(
                    'div',
                    { class: 'queue-row' },
                    el('span', { class: 'op' }, shortId(op.opId)),
                    el('span', { class: 'what' }, `${room}, ${(FIELD_LABEL[field] ?? field).toLowerCase()}: ${fieldValue(field, value)}`),
                    el('span', { class: 'when' }, written ? clock(written) : ''),
                ),
            );
        }
        // A picture is not an operation: it has its own queue, and the person who
        // took it deserves to see it in the same place as everything else waiting.
        for (const picture of this.picturesWaiting) {
            const room = this.local.get(picture.itemId)?.room ?? 'A room';
            section.append(
                el(
                    'div',
                    { class: 'queue-row' },
                    el('span', { class: 'op' }, shortId(picture.id)),
                    el('span', { class: 'what' }, `${room}, picture: waiting to upload`),
                    el('span', { class: 'when' }, ''),
                ),
            );
        }

        section.append(el('h3', { class: 'label' }, 'What the server did'));
        if (sent.length === 0) section.append(el('p', { class: 'empty' }, 'Nothing sent yet.'));
        for (const entry of sent) section.append(
            el(
                'div',
                { class: `log-row ${entry.kind}` },
                el('span', { class: 'when' }, clock(entry.at)),
                el('span', { class: 'op' }, entry.opId ? shortId(entry.opId) : ''),
                el(
                    'span',
                    { class: 'what' },
                    entry.kind === 'pulled' || entry.kind === 'error'
                        ? entry.detail
                        : `${entry.room}, ${(FIELD_LABEL[entry.field] ?? entry.field).toLowerCase()}: ${fieldValue(entry.field, entry.value)}`,
                ),
                entry.kind === 'pulled' || entry.kind === 'error'
                    ? null
                    : el('span', { class: 'detail' }, entry.detail),
            ),
        );
        return section;
    }
}

/**
 * The page without a device is the way in: it opens the two phones and can put
 * the demo data back. It owns no local database of its own.
 */
class Launcher {
    private readonly api = new Api('');
    private demo = false;
    private publicDemo = false;
    private notice: string | null = null;

    constructor(private readonly root: HTMLElement) {}

    async start(): Promise<void> {
        try {
            const health = await this.api.health();
            this.demo = health.demo === true;
            this.publicDemo = health.publicDemo === true;
            if (this.publicDemo) await joinVisitorSession(this.api);
        } catch {
            this.demo = false;
            this.publicDemo = false;
        }
        this.render();
    }

    private async reset(): Promise<void> {
        try {
            await this.api.resetDemo();
            await this.forgetThePhones();
            this.tellThePhones();
            this.notice = 'Demo data reset. The phones that are open start again by themselves.';
        } catch (error) {
            this.notice = `Could not reset: ${describe(error)}`;
        }
        this.render();
    }

    /**
     * A visitor's own rooms, put back to how they started. The phones keep a copy
     * of the rooms on this machine, so that copy goes too, otherwise a phone would
     * show the old rooms until it happened to sync.
     */
    private async startAgain(): Promise<void> {
        try {
            await this.api.resetSession();
            await this.forgetThePhones();
            this.tellThePhones();
            this.notice = 'Your rooms are back to how they started. The phones that are open start again by themselves.';
        } catch (error) {
            this.notice = `Could not start again: ${describe(error)}`;
        }
        this.render();
    }

    /**
     * The phones' copies, gone. The delete waits for the page holding the database to
     * close, which is what the reload the phones do next is for.
     */
    private async forgetThePhones(): Promise<void> {
        for (const device of Object.values(DEVICES)) {
            await new Promise<void>((resolve) => {
                const request = indexedDB.deleteDatabase(`turnover-${device.id}`);
                request.onsuccess = () => resolve();
                request.onerror = () => resolve();
                request.onblocked = () => resolve();
            });
        }
    }

    /** Phones on this browser hear it and start again, rather than being reloaded by hand. */
    private tellThePhones(): void {
        try {
            new BroadcastChannel('turnover').postMessage({ type: 'reset' });
        } catch {
            // No channels: the notice still says what to do.
        }
    }

    private render(): void {
        this.root.replaceChildren(
            el(
                'div',
                { class: 'launcher' },
                el('h1', {}, 'Turnover'),
                el('p', { class: 'lede' }, 'Housekeeping and maintenance for a small lodge, built for the corridor where the signal stops.'),
                el(
                    'ol',
                    { class: 'steps' },
                    el('li', {}, 'Open both phones below. Each tab keeps its own local database, so neither can read the other.'),
                    el('li', {}, 'Turn sync off in both tabs. That is the corridor with no signal.'),
                    el('li', {}, 'Open Room 4 in both and write a note. Neither note can leave its phone.'),
                    el('li', {}, 'Turn sync back on, housekeeping first. Its note lands. The front desk note comes back as a conflict card with both values, who wrote each one and when.'),
                ),
                el(
                    'div',
                    { class: 'actions phones' },
                    el('a', { class: 'btn primary', href: '/?device=housekeeping', target: '_blank', rel: 'noreferrer' }, 'Housekeeping phone'),
                    el('a', { class: 'btn secondary', href: '/?device=front-desk', target: '_blank', rel: 'noreferrer' }, 'Front desk phone'),
                ),
                this.demo || this.publicDemo
                    ? el(
                          'div',
                          { class: 'actions demo-actions' },
                          this.demo ? el('button', { class: 'btn ghost', onclick: () => void this.reset() }, 'Reset the demo data') : null,
                          this.publicDemo
                              ? el('button', { class: 'btn ghost', onclick: () => void this.startAgain() }, 'Start again with fresh rooms')
                              : null,
                      )
                    : null,
                this.notice ? el('p', { class: 'notice' }, this.notice) : null,
                el(
                    'p',
                    { class: 'fine' },
                    this.demo
                        ? 'Rooms, names and notes are fictional. Nothing leaves this machine.'
                        : 'Rooms, names and notes are fictional. This is a public demo: this browser gets its own copy of the rooms, and so does everyone else who opens the link.',
                ),
            ),
        );
    }
}

async function main(): Promise<void> {
    const root = document.getElementById('app');
    if (!root) return;
    const role = new URLSearchParams(location.search).get('device');

    if (role === null) {
        await new Launcher(root).start();
        return;
    }

    const device = DEVICES[role as Role];
    if (!device) {
        root.replaceChildren(el('p', { class: 'notice' }, `No phone called ${role}. Open the housekeeping or front desk phone.`));
        return;
    }
    root.replaceChildren(el('p', { class: 'loading' }, 'Opening the local copy'));
    await new App(device).start();
}

void main();

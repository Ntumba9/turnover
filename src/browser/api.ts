import type { FieldKey, ItemKind } from '../domain/fields.js';
import type { ChangeRow, SyncRequest, SyncResponse } from '../sync/protocol.js';

/**
 * The shapes the server returns, mirrored for the browser. The engine's own
 * read module is server side and pulls in node:crypto, so the app declares the
 * JSON it expects rather than importing server code.
 */
export interface FieldState {
    value: unknown;
    rev: number;
    actor: string;
    updatedAt: string;
}

export interface ItemView {
    id: string;
    kind: ItemKind;
    room: string;
    serviceDate: string;
    updatedAt: string;
    fields: Partial<Record<FieldKey, FieldState>>;
}

export interface ServerConflict {
    id: string;
    itemId: string;
    /** A field, or 'record' when a delete is held against a change made after it. */
    field: FieldKey | 'record';
    mine: unknown;
    theirs: unknown;
    baseRev: number;
    currentRev: number;
    actor: string;
    deviceId: string;
    createdAt: string;
    resolvedAt: string | null;
    resolution: 'mine' | 'theirs' | null;
}

export interface HistoryEntry {
    seq: number;
    field: string;
    value: unknown;
    actor: string;
    deviceId: string;
    at: string;
}

export interface PulledChanges {
    changes: ChangeRow[];
    cursor: number;
    hasMore: boolean;
}

/** The server answered and said no. */
export class ApiError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
        this.name = 'ApiError';
    }
}

/** The request never reached the server, or the answer never came back. */
export class NetworkError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'NetworkError';
    }
}

export class Api {
    constructor(private readonly base = '') {}

    private async call<T>(path: string, init?: RequestInit): Promise<T> {
        let response: Response;
        try {
            response = await fetch(`${this.base}${path}`, init);
        } catch {
            throw new NetworkError('no connection to the server');
        }
        if (!response.ok) {
            let message = `${response.status} ${response.statusText}`;
            try {
                const body = (await response.json()) as { error?: unknown };
                if (typeof body.error === 'string') message = body.error;
            } catch {
                // Keep the status line when the body is not JSON.
            }
            throw new ApiError(response.status, message);
        }
        return (await response.json()) as T;
    }

    sync(request: SyncRequest): Promise<SyncResponse> {
        return this.call<SyncResponse>('/sync', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(request),
        });
    }

    changes(cursor: number, limit = 200): Promise<PulledChanges> {
        return this.call<PulledChanges>(`/changes?cursor=${cursor}&limit=${limit}`);
    }

    async items(): Promise<ItemView[]> {
        const body = await this.call<{ items: ItemView[] }>('/items');
        return body.items;
    }

    async history(
        itemId: string,
        options: { before?: number; fields?: string } = {},
    ): Promise<{ history: HistoryEntry[]; hasMore: boolean }> {
        const query = new URLSearchParams();
        if (options.before !== undefined) query.set('before', String(options.before));
        if (options.fields !== undefined) query.set('fields', options.fields);
        const suffix = query.toString() === '' ? '' : `?${query.toString()}`;
        return this.call<{ history: HistoryEntry[]; hasMore: boolean }>(`/items/${itemId}/history${suffix}`);
    }

    async conflicts(): Promise<ServerConflict[]> {
        const body = await this.call<{ conflicts: ServerConflict[] }>('/conflicts');
        return body.conflicts;
    }

    resolve(conflictId: string, resolution: 'mine' | 'theirs', actor: string, deviceId: string): Promise<{ conflict: ServerConflict }> {
        return this.call<{ conflict: ServerConflict }>(`/conflicts/${conflictId}/resolve`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ resolution, actor, deviceId }),
        });
    }

    upload(payload: {
        photoId: string;
        itemId: string;
        mime: string;
        width: number;
        height: number;
        data: string;
        actor: string;
        deviceId: string;
    }): Promise<{ photoId: string; url: string; duplicate: boolean }> {
        return this.call<{ photoId: string; url: string; duplicate: boolean }>('/photos', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
        });
    }

    health(): Promise<{ ok: boolean; demo?: boolean }> {
        return this.call<{ ok: boolean; demo?: boolean }>('/health');
    }

    resetDemo(): Promise<{ seeded: number }> {
        return this.call<{ seeded: number }>('/demo/reset', { method: 'POST' });
    }
}

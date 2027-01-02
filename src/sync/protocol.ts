import type { FieldKey, ItemKind } from '../domain/fields.js';

export interface CreateOp {
    type: 'create';
    opId: string;
    itemId: string;
    kind: ItemKind;
    room: string;
    serviceDate: string;
    fields: Partial<Record<FieldKey, unknown>>;
    clientTs?: string;
}

export interface SetOp {
    type: 'set';
    opId: string;
    itemId: string;
    field: FieldKey;
    value: unknown;
    baseRev: number;
    clientTs?: string;
}

export interface DeleteOp {
    type: 'delete';
    opId: string;
    itemId: string;
    /**
     * The field versions the person was looking at when they removed the item.
     * A field that has moved since means somebody changed the room while this
     * phone was away, and the delete is held as a conflict rather than taken.
     */
    base: Partial<Record<FieldKey, number>>;
    clientTs?: string;
}

/**
 * Putting a removed room back. The row was kept when it was removed, so this
 * asks for the same room, with its fields and its history as they were, rather
 * than a new one under the same name.
 */
export interface RestoreOp {
    type: 'restore';
    opId: string;
    itemId: string;
    clientTs?: string;
}

export type Op = CreateOp | SetOp | DeleteOp | RestoreOp;

export type OpResult =
    | { opId: string; status: 'applied'; itemId: string; revs: Partial<Record<FieldKey, number>>; seq: number }
    | { opId: string; status: 'deleted'; itemId: string; seq: number }
    | { opId: string; status: 'restored'; itemId: string; seq: number }
    | {
          opId: string;
          status: 'conflict';
          itemId: string;
          /** A field, or 'record' for a delete held against a change made after it. */
          field: FieldKey | 'record';
          conflictId: string;
          yours: unknown;
          theirs: unknown;
          theirsRev: number;
          theirsActor: string;
          theirsAt: string;
      }
    | { opId: string; status: 'rejected'; itemId: string; reason: string };

export interface SyncRequest {
    deviceId: string;
    actor: string;
    cursor?: number;
    ops: Op[];
}

export interface ChangeRow {
    seq: number;
    itemId: string;
    /** 'record' is the item itself: today, only its removal. */
    field: FieldKey | 'record';
    value: unknown;
    rev: number;
    actor: string;
    deviceId: string;
    at: string;
    /**
     * Why the value changed. 'edit' is somebody writing it; 'took' and 'kept' are a
     * decision settled from the board, in favour of the phone's value or the room's.
     */
    reason: ChangeReason;
}

export type ChangeReason = 'edit' | 'kept' | 'took';

export interface SyncResponse {
    results: OpResult[];
    changes: ChangeRow[];
    cursor: number;
    hasMore: boolean;
}

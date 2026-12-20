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

export type Op = CreateOp | SetOp;

export type OpResult =
    | { opId: string; status: 'applied'; itemId: string; revs: Partial<Record<FieldKey, number>>; seq: number }
    | {
          opId: string;
          status: 'conflict';
          itemId: string;
          field: FieldKey;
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
    field: FieldKey;
    value: unknown;
    rev: number;
    actor: string;
    deviceId: string;
    at: string;
}

export interface SyncResponse {
    results: OpResult[];
    changes: ChangeRow[];
    cursor: number;
    hasMore: boolean;
}

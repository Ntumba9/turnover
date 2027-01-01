export type ItemKind = 'housekeeping' | 'maintenance';

export const FIELDS = ['status', 'assignee', 'priority', 'note', 'photo'] as const;
export type FieldKey = (typeof FIELDS)[number];

export function isFieldKey(value: unknown): value is FieldKey {
    return typeof value === 'string' && (FIELDS as readonly string[]).includes(value);
}

export function isItemKind(value: unknown): value is ItemKind {
    return value === 'housekeeping' || value === 'maintenance';
}

export const STATUSES: Record<ItemKind, readonly string[]> = {
    housekeeping: ['dirty', 'cleaning', 'ready', 'inspected'],
    maintenance: ['open', 'in_progress', 'blocked', 'done'],
};

export const PRIORITIES = ['low', 'normal', 'urgent'] as const;

/**
 * Which status changes are allowed, per kind. Same to same is always allowed,
 * so a repeated tap is not an error. Rework moves back to cleaning.
 */
const TRANSITIONS: Record<ItemKind, Record<string, readonly string[]>> = {
    housekeeping: {
        dirty: ['cleaning'],
        cleaning: ['ready', 'dirty'],
        ready: ['inspected', 'cleaning'],
        inspected: ['cleaning'],
    },
    maintenance: {
        open: ['in_progress', 'blocked'],
        in_progress: ['blocked', 'done', 'open'],
        blocked: ['in_progress', 'done'],
        done: ['open'],
    },
};

export function canTransition(kind: ItemKind, from: string, to: string): boolean {
    if (from === to) return true;
    return (TRANSITIONS[kind][from] ?? []).includes(to);
}

/**
 * Priority is a maintenance idea. A picture is not: the housekeeper is the one
 * standing in front of the stain, and the front desk is the one who has to see it.
 */
export function fieldsFor(kind: ItemKind): readonly FieldKey[] {
    return kind === 'maintenance'
        ? ['status', 'assignee', 'priority', 'note', 'photo']
        : ['status', 'assignee', 'note', 'photo'];
}

export type Validation = { ok: true } | { ok: false; reason: string };

export function validateField(kind: ItemKind, field: FieldKey, value: unknown): Validation {
    if (!fieldsFor(kind).includes(field)) {
        return { ok: false, reason: `${kind} items have no ${field} field` };
    }
    switch (field) {
        case 'status':
            return typeof value === 'string' && STATUSES[kind].includes(value)
                ? { ok: true }
                : { ok: false, reason: `unknown ${kind} status` };
        case 'priority':
            return typeof value === 'string' && (PRIORITIES as readonly string[]).includes(value)
                ? { ok: true }
                : { ok: false, reason: 'unknown priority' };
        case 'assignee':
            if (value === null) return { ok: true };
            return typeof value === 'string' && value.trim().length > 0 && value.length <= 80
                ? { ok: true }
                : { ok: false, reason: 'assignee must be 1 to 80 characters, or null' };
        case 'note':
            if (value === null) return { ok: true };
            return typeof value === 'string' && value.length <= 2000
                ? { ok: true }
                : { ok: false, reason: 'note must be 2000 characters or fewer, or null' };
        case 'photo':
            if (value === null) return { ok: true };
            return isUuid(value) ? { ok: true } : { ok: false, reason: 'photo must be a photo id, or null' };
    }
}

/**
 * What a ticket's urgency is worth showing on a list. A housekeeper who writes
 * "the ceiling is coming down" should not look the same as one who writes "the
 * tap drips", and the front desk should be able to see the difference without
 * opening every ticket.
 */
export function urgencyBadge(kind: ItemKind, priority: unknown): 'Urgent' | 'Low' | null {
    if (kind !== 'maintenance') return null;
    if (priority === 'urgent') return 'Urgent';
    if (priority === 'low') return 'Low';
    return null;
}

export function isIsoDate(value: unknown): value is string {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function isUuid(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * How long to wait before the next try after the server could not be reached.
 *
 * Two seconds, then double, capped at half a minute. The cap matters as much as
 * the growth: a phone left on a desk with no signal should not knock every few
 * seconds all night, and one that walks back into signal should not wait longer
 * than half a minute to be useful again.
 */
export const FIRST_RETRY_MS = 2_000;
export const MAX_RETRY_MS = 30_000;

export function nextRetry(previous: number): number {
    if (previous <= 0) return FIRST_RETRY_MS;
    return Math.min(MAX_RETRY_MS, previous * 2);
}

/** What the phone says while it waits, in whole seconds. */
export function retryLine(delayMs: number): string {
    const seconds = Math.max(1, Math.round(delayMs / 1000));
    return `Trying again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
}

/**
 * Days as the app says them: a plain YYYY-MM-DD, never a timestamp. Kept here
 * rather than in the browser bundle so the arithmetic can be tested, and kept
 * in UTC so a phone in one timezone cannot put a room on the wrong day.
 */
export function todayIso(now: Date = new Date()): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function addDays(iso: string, days: number): string {
    const [year, month, day] = iso.split('-').map(Number);
    const date = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1));
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

export function isIsoDay(value: string): boolean {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime());
}

/**
 * Whether a phone that has been open since before midnight should move itself on to
 * the new day. It does when nobody has picked a day by hand and the date has turned
 * over; a phone showing a day somebody chose is left where they put it.
 */
export function shouldFollowToday(picked: string | null, seen: string, now: string): boolean {
    if (picked !== null) return false;
    return seen !== now;
}

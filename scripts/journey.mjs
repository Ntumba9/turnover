#!/usr/bin/env node
/**
 * One day's work on a phone, driven end to end against a running demo.
 *
 * Start the demo in one terminal, the board in another, and this in a third:
 *
 *   npm run demo
 *   TURNOVER_API=http://localhost:4000 php -S 127.0.0.1:8080 -t board
 *   PHOTO=/path/to/a.jpg node scripts/journey.mjs
 *
 * It plans tomorrow: adds a room, assigns it, reports a problem on it, puts a
 * picture on it, waits for the queue to drain, removes the room and puts it back,
 * and then asks the board whether tomorrow's page has it. Every step is printed
 * with ok or FAIL, and the script exits non-zero if any of them failed, so it can
 * be run by hand before showing the thing to anybody.
 *
 * PHOTO is optional: without it the picture steps are skipped and said to be
 * skipped. BOARD is optional too, and pointing it at the public demo will not work:
 * that deployment gives each visitor their own rooms, so the board, which reads the
 * shared set, cannot see the room this script adds. BASE points at another port or
 * at the deployed app.
 * Needs a Chrome to drive: CHROME=/path/to/chrome if it is not the usual one.
 */
let puppeteer;
try {
    puppeteer = (await import('puppeteer-core')).default;
} catch {
    console.error('This script drives a browser: npm i -D puppeteer-core, then run it again.');
    process.exit(1);
}

const BASE = process.env.BASE ?? 'http://localhost:4000';
const BOARD = process.env.BOARD ?? '';
const PHOTO = process.env.PHOTO ?? '';
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(page, fn, arg, timeout = 25000) { const d = Date.now() + timeout; while (Date.now() < d) { if (await page.evaluate(fn, arg)) return; await sleep(200); } throw new Error('timeout: ' + fn.toString().slice(0, 70)); }
// A button that appears after a render is waited for, not slept at: over a mobile
// connection the confirm under a removal takes longer to draw than a fixed pause.
const clickText = async (page, text, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
        const ok = await page.evaluate((t) => { const n = [...document.querySelectorAll('button, a')].find((c) => (c.textContent ?? '').trim() === t); if (!n) return false; n.click(); return true; }, text);
        if (ok) break;
        if (Date.now() > deadline) throw new Error(`no button "${text}"`);
        await sleep(200);
    }
    await sleep(300);
};
const openRoom = async (page, room) => {
    await page.evaluate((want) => { const c = [...document.querySelectorAll('article.room:not(.gone-room)')].find((n) => n.querySelector('h3')?.textContent === want); if (!c) throw new Error('no room ' + want); c.click(); }, room);
    await sleep(600);
};
const bar = (page) => page.evaluate(() => document.querySelector('.syncbar')?.textContent.trim());
const step = async (name, fn) => { try { const detail = await fn(); console.log('ok   ', name, detail ? `- ${detail}` : ''); return true; } catch (error) { console.log('FAIL ', name, '-', error.message); return false; } };

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'], defaultViewport: { width: 430, height: 900, deviceScaleFactor: 2 } });
const page = await browser.newPage();
const failures = [];
try {
    await page.goto(`${BASE}/?device=housekeeping`, { waitUntil: 'domcontentloaded' });
    await waitFor(page, () => document.querySelectorAll('article.room').length > 0);

    // What yesterday left, which is the first thing anybody asks in the morning.
    if (!await step('what yesterday left is said today', async () => {
        await page.evaluate(() => document.querySelector('[data-focus="day-before"]')?.click());
        await sleep(500);
        await clickText(page, 'Add a room');
        await waitFor(page, () => Boolean(document.querySelector('input')));
        await page.evaluate(() => { const i = document.querySelector('input'); i.focus(); i.value = 'Room 8'; i.dispatchEvent(new Event('input', { bubbles: true })); });
        await clickText(page, 'Add room');
        await waitFor(page, () => [...document.querySelectorAll('article.room h3')].some((h) => h.textContent === 'Room 8'));
        await clickText(page, 'Today');
        await sleep(600);
        const said = await page.evaluate(() => document.querySelector('.left-over')?.textContent ?? '');
        if (!/Room 8 was not finished/.test(said)) throw new Error('today does not say yesterday left Room 8: ' + said.trim());
        await clickText(page, 'Show that day');
        await sleep(600);
        const heading = await page.evaluate(() => document.querySelector('.rooms .section-title')?.textContent ?? '');
        if (!/Rooms for/.test(heading)) throw new Error('the link did not go to that day');
        await clickText(page, 'Today');
        await sleep(500);
        return 'Room 8';
    })) failures.push('yesterday');

    // Tomorrow's rooms, the way a manager plans them.
    if (!await step('open tomorrow', async () => { await clickText(page, 'Tomorrow'); await waitFor(page, () => /Tomorrow/.test(document.querySelector('.days .day-now')?.textContent ?? document.body.innerText)); })) failures.push('tomorrow');
    if (!await step('add a room for tomorrow', async () => {
        await clickText(page, 'Add a room');
        await waitFor(page, () => Boolean(document.querySelector('input')));
        await page.evaluate(() => { const i = document.querySelector('input'); i.focus(); i.value = 'Room 9'; i.dispatchEvent(new Event('input', { bubbles: true })); });
        await clickText(page, 'Add room');
        await waitFor(page, () => [...document.querySelectorAll('article.room h3')].some((h) => h.textContent === 'Room 9'));
    })) failures.push('add room');

    if (!await step('the states filter the list', async () => {
        const chips = await page.$$eval('.chips.states .chip', (nodes) => nodes.map((node) => (node.textContent ?? '').trim()));
        if (chips.length === 0) throw new Error('no state chips');
        const wanted = chips[0].replace(/ \d+$/, '');
        await clickText(page, chips[0]);
        const pills = await page.$$eval('article.room:not(.gone-room) .pill', (nodes) => nodes.map((node) => (node.textContent ?? '').trim()));
        if (pills.length === 0) throw new Error('nothing left after the filter');
        if (!pills.every((pill) => pill === wanted)) throw new Error(`a room that is not ${wanted} is still on the list`);
        await clickText(page, chips[0]);
        return wanted;
    })) failures.push('state filter');

    if (!await step('assign it to somebody', async () => {
        await openRoom(page, 'Room 9');
        await page.evaluate(() => { const s = [...document.querySelectorAll('select')].find((n) => /assignee/.test(n.getAttribute('data-focus') ?? '')); s.value = 'Lerato'; s.dispatchEvent(new Event('change', { bubbles: true })); });
        await sleep(600);
        const who = await page.evaluate(() => document.querySelector('.room-meta, .meta')?.textContent ?? '');
        return who.includes('Lerato') ? 'Lerato' : who;
    })) failures.push('assign');

    if (!await step('report a problem on it', async () => {
        await page.evaluate(() => { const i = [...document.querySelectorAll('input, textarea')].find((n) => /problem/.test(n.getAttribute('data-focus') ?? '')); if (i) { i.focus(); i.value = 'Shower head broken'; i.dispatchEvent(new Event('input', { bubbles: true })); } });
        await sleep(400);
        await clickText(page, 'Send to maintenance');
        await waitFor(page, () => /reported to maintenance/i.test(document.body.innerText), undefined, 15000);
        return 'reported';
    })) failures.push('report');

    if (PHOTO === '') {
        console.log('skip  a picture goes with the room - set PHOTO to a jpeg to include it');
    } else if (!await step('a picture goes with the room', async () => {
        const input = await page.$('input[type=file]');
        if (!input) return 'no file input on this room';
        await input.uploadFile(PHOTO);
        await sleep(2500);
        const photos = await page.$$eval('img.photo', (n) => n.length);
        if (photos === 0) throw new Error('no picture shown');
        return `${photos} picture(s)`;
    })) failures.push('picture');

    if (!await step('the queue drains', async () => { await waitFor(page, () => /Synced at/.test(document.querySelector('.syncbar')?.textContent ?? ''), undefined, 25000); return await bar(page); })) failures.push('sync');

    if (!await step('remove it and put it back', async () => {
        await clickText(page, 'All rooms');
        await openRoom(page, 'Room 9');
        await clickText(page, 'Remove this room');
        await clickText(page, 'Yes, remove it');
        await waitFor(page, () => [...document.querySelectorAll('.gone-room h3')].some((h) => h.textContent === 'Room 9'));
        // A room belongs to its day, so tomorrow's removal is not on today's list.
        await clickText(page, 'Today');
        await sleep(400);
        if (await page.evaluate(() => [...document.querySelectorAll('.gone-room h3')].some((h) => h.textContent === 'Room 9'))) {
            throw new Error('Room 9 is on today\'s removed list');
        }
        await clickText(page, 'Tomorrow');
        await sleep(400);
        await page.evaluate(() => { const c = [...document.querySelectorAll('.gone-room')].find((n) => n.querySelector('h3')?.textContent === 'Room 9'); c.click(); });
        await sleep(600);
        await clickText(page, 'Put this room back');
        await waitFor(page, () => [...document.querySelectorAll('article.room:not(.gone-room) h3')].some((h) => h.textContent === 'Room 9'), undefined, 20000);
    })) failures.push('remove/restore');

    if (BOARD === '') {
        console.log('skip  the board shows it - set BOARD to a running board to include it');
    } else if (!await step('the board shows it', async () => {
        const answer = await (await fetch(`${BOARD}/index.php?day=` + new Date(Date.now() + 86400000).toISOString().slice(0, 10))).text();
        if (!answer.includes('Room 9')) throw new Error('Room 9 is not on the board for tomorrow');
        return 'Room 9 on tomorrow\'s board';
    })) failures.push('board');

    if (failures.length === 0) {
        console.log('every step passed');
    } else {
        console.log('failed:', failures.join(', '));
        process.exitCode = 1;
    }
} finally { await browser.close(); }

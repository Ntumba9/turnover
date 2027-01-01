#!/usr/bin/env node
/**
 * The pictures in the README, made by driving the app rather than drawn.
 *
 * Start the demo in one terminal and this in another:
 *
 *   npm run demo
 *   npm run screenshots
 *
 * It opens the housekeeping phone and the front desk phone, cuts their signal,
 * writes a note on the same room from both, and takes the pictures as the
 * conflict appears and is decided. Then it does the same for a removal, and
 * takes the two page pictures the README uses for the room list and a room.
 *
 * Needs a Chrome to drive: CHROME=/path/to/chrome if it is not the usual one.
 */
import { mkdirSync } from 'node:fs';

// Kept out of package.json on purpose: the app does not need a browser to run, and
// nobody installing the app should download one. The screenshots are a maintainer's job.
let puppeteer;
try {
    puppeteer = (await import('puppeteer-core')).default;
} catch {
    console.error('This script drives a browser: npm i -D puppeteer-core, then run it again.');
    process.exit(1);
}

const BASE = process.env.BASE ?? 'http://localhost:4000';
const OUT = process.env.OUT ?? 'screenshots';
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const record = (step, detail = {}) => {
    const at = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`[${at}s] ${step} ${JSON.stringify(detail)}`);
};

async function waitFor(page, fn, arg, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await page.evaluate(fn, arg)) return;
        await sleep(150);
    }
    throw new Error(`timed out waiting for ${fn.toString().slice(0, 90)}`);
}

async function clickText(page, selector, text) {
    const clicked = await page.evaluate(
        (sel, want) => {
            const node = [...document.querySelectorAll(sel)].find((candidate) => (candidate.textContent ?? '').trim() === want);
            if (!node) return false;
            node.click();
            return true;
        },
        selector,
        text,
    );
    if (!clicked) throw new Error(`no ${selector} with the text "${text}"`);
}

async function openRoom(page, room) {
    await page.evaluate((want) => {
        const card = [...document.querySelectorAll('article.room')].find((node) => node.querySelector('h3')?.textContent === want);
        card?.click();
    }, room);
    await sleep(600);
}

async function setSync(page, want) {
    const label = await page.$eval('[data-focus="sync-toggle"]', (node) => node.textContent.trim());
    if (label !== want) await page.evaluate(() => document.querySelector('[data-focus="sync-toggle"]').click());
    await waitFor(page, (expected) => document.querySelector('[data-focus="sync-toggle"]')?.textContent.trim() === expected, want, 8000);
}

async function writeNote(page, text) {
    await page.evaluate((value) => {
        const area = document.querySelector('textarea[data-focus^="note-"]');
        area.focus();
        area.value = value;
        area.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
    await clickText(page, 'button', 'Save note');
}

async function shot(page, name) {
    await page.bringToFront();
    await sleep(250);
    await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
    record(`shot ${name}.png`);
}

const rooms = (page) => page.$$eval('article.room h3', (nodes) => nodes.map((node) => node.textContent));

/** Two phones, no signal, the same room: the conflict the README opens with. */
async function conflictPictures(context) {
    const housekeeping = await context.newPage();
    const frontDesk = await context.newPage();
    for (const [page, device] of [
        [housekeeping, 'housekeeping'],
        [frontDesk, 'front-desk'],
    ]) {
        await page.goto(`${BASE}/?device=${device}`, { waitUntil: 'domcontentloaded' });
        await waitFor(page, () => document.querySelectorAll('article.room').length > 0);
    }
    record('both phones open', { housekeeping: (await rooms(housekeeping)).length, frontDesk: (await rooms(frontDesk)).length });

    await setSync(housekeeping, 'Sync off');
    await setSync(frontDesk, 'Sync off');
    await openRoom(housekeeping, 'Room 4');
    await writeNote(housekeeping, 'Bathroom floor still wet. Left a towel on the rail.');
    await openRoom(frontDesk, 'Room 4');
    await writeNote(frontDesk, 'Guest asked for a late check-out, room needed by 2pm.');
    for (const page of [housekeeping, frontDesk]) {
        await clickText(page, 'button', 'All rooms');
        await waitFor(page, () => Boolean(document.querySelector('.badge.waiting')));
    }
    await shot(housekeeping, 'offline');

    await setSync(housekeeping, 'Sync on');
    await waitFor(housekeeping, () => !document.querySelector('.badge.waiting'));
    await setSync(frontDesk, 'Sync on');
    await waitFor(frontDesk, () => Boolean(document.querySelector('.conflict-card')));
    await sleep(400);
    await shot(frontDesk, 'conflict');

    await frontDesk.evaluate(() => document.querySelector('[data-focus="panel-toggle"]').click());
    await waitFor(frontDesk, () => Boolean(document.querySelector('.panel.open .log-row')));
    await shot(frontDesk, 'sync-panel');

    await clickText(frontDesk, 'button', 'Keep mine');
    await waitFor(frontDesk, () => !document.querySelector('.conflict-card'));
    record('the front desk decided, and the other phone has the value', {
        housekeeping: await housekeeping.evaluate(() => {
            const card = [...document.querySelectorAll('article.room')].find((node) => node.querySelector('h3')?.textContent === 'Room 4');
            return card?.querySelector('.note')?.textContent ?? '';
        }),
    });

    // The two page pictures, on the same run so they match what the app looks like now.
    const phone = await context.newPage();
    await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
    await phone.goto(`${BASE}/?device=housekeeping`, { waitUntil: 'domcontentloaded' });
    await waitFor(phone, () => document.querySelectorAll('article.room').length > 0);
    await shot(phone, 'room-list');
    await openRoom(phone, 'Room 4');
    await shot(phone, 'room-detail');
    await phone.close();
    await housekeeping.close();
    await frontDesk.close();
}

/** A removal held against a change the other phone made: the second conflict picture. */
async function removalPictures(context) {
    const housekeeping = await context.newPage();
    const frontDesk = await context.newPage();
    for (const [page, device] of [
        [housekeeping, 'housekeeping'],
        [frontDesk, 'front-desk'],
    ]) {
        await page.goto(`${BASE}/?device=${device}`, { waitUntil: 'domcontentloaded' });
        await waitFor(page, () => document.querySelectorAll('article.room').length > 0);
    }

    await setSync(housekeeping, 'Sync off');
    await openRoom(frontDesk, 'Room 3');
    await writeNote(frontDesk, 'Guest extended, room needed again at 2pm.');
    await waitFor(frontDesk, () => /Synced at/.test(document.querySelector('.syncbar')?.textContent ?? ''));

    await openRoom(housekeeping, 'Room 3');
    await clickText(housekeeping, 'button', 'Remove this room');
    await waitFor(housekeeping, () => Boolean([...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Yes, remove it')));
    await clickText(housekeeping, 'button', 'Yes, remove it');
    await waitFor(housekeeping, () => /1 change waiting/.test(document.querySelector('.syncbar')?.textContent ?? ''));

    await setSync(housekeeping, 'Sync on');
    await waitFor(housekeeping, () => Boolean(document.querySelector('.conflict-card')));
    await sleep(400);
    await shot(housekeeping, 'delete-conflict');

    await clickText(housekeeping, 'button', 'Remove it');
    await waitFor(housekeeping, () => !document.querySelector('.conflict-card'));
    // The other phone learns about the removal on its next pull.
    await waitFor(frontDesk, () => ![...document.querySelectorAll('article.room h3')].some((node) => node.textContent === 'Room 3'), undefined, 20000);
    record('the room is gone from both phones');
    await housekeeping.close();
    await frontDesk.close();
}

mkdirSync(OUT, { recursive: true });
const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--font-render-hinting=none',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
    ],
    defaultViewport: { width: 430, height: 900, deviceScaleFactor: 2 },
});

try {
    const context = browser.defaultBrowserContext();
    await conflictPictures(context);
    await removalPictures(context);
    record('done', { into: OUT });
} finally {
    await browser.close();
}

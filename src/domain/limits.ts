/**
 * What one set of demo rooms may hold.
 *
 * The deployed app is a public demo with no login: anybody can make rooms and
 * pictures in their own set. That is the point of it, and it also means one
 * script could fill the database. These are the ceilings: far above a real lodge
 * and far below anything that would hurt.
 */

export const MAX_ROOMS_PER_SESSION = 400;
export const MAX_PHOTOS_PER_SESSION = 120;

/** Pictures are capped by weight as well as by number: 120 of them at the phone's
 *  ceiling would still be tens of megabytes in one set of rooms. */
export const MAX_PHOTO_BYTES_PER_SESSION = 24 * 1024 * 1024;

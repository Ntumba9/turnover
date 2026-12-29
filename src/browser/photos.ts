/**
 * Shrinking a picture, which only a browser can do.
 *
 * The phone shrinks a picture before it leaves the device, and refuses one that
 * is still too big rather than spending a shift's data on it. The queue that
 * sends it lives in the engine, in ../outbox/photos.ts.
 */

import { MAX_PHOTO_BYTES, type PendingPhoto } from '../outbox/photos.js';

export { PhotoQueue, toBase64 } from '../outbox/photos.js';
export type { PendingPhoto, PhotoReport, PhotoStore, PhotoUploader } from '../outbox/photos.js';

const EDGES = [1280, 1024, 800];
const QUALITIES = [0.72, 0.6, 0.5, 0.42];

export interface ShrunkPhoto {
    blob: Blob;
    mime: 'image/jpeg';
    width: number;
    height: number;
    bytes: number;
}

export class PhotoTooBig extends Error {
    constructor(readonly bytes: number) {
        super(`That picture is ${Math.round(bytes / 1024)} KB even after shrinking. Try a smaller one.`);
        this.name = 'PhotoTooBig';
    }
}

export class PhotoUnreadable extends Error {
    constructor() {
        super('That file is not a picture this phone can read.');
        this.name = 'PhotoUnreadable';
    }
}

function loadImage(file: Blob): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const image = new Image();
        image.onload = () => {
            URL.revokeObjectURL(url);
            resolve(image);
        };
        image.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new PhotoUnreadable());
        };
        image.src = url;
    });
}

function draw(image: HTMLImageElement, edge: number): { canvas: HTMLCanvasElement; width: number; height: number } {
    const scale = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new PhotoUnreadable();
    context.drawImage(image, 0, 0, width, height);
    return { canvas, width, height };
}

function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
    return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new PhotoUnreadable())), 'image/jpeg', quality);
    });
}

/**
 * Shrinks a picture to something a phone on a weak connection can send. Tries
 * the largest allowed size first and steps down only when the result is over the
 * cap, so a normal photo is not softened for nothing.
 */
export async function shrinkPhoto(file: Blob): Promise<ShrunkPhoto> {
    const image = await loadImage(file);
    let smallest = Number.POSITIVE_INFINITY;
    for (const edge of EDGES) {
        const { canvas, width, height } = draw(image, edge);
        for (const quality of QUALITIES) {
            const blob = await encode(canvas, quality);
            smallest = Math.min(smallest, blob.size);
            if (blob.size <= MAX_PHOTO_BYTES) {
                return { blob, mime: 'image/jpeg', width, height, bytes: blob.size };
            }
        }
    }
    throw new PhotoTooBig(smallest);
}

export type PhotoDraft = PendingPhoto;

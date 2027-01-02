/**
 * The photo queue, in engine code so it can be tested without a browser.
 *
 * The upload carries an id the phone made, so a retry after a dropped connection
 * is stored once, not twice.
 */

export const MAX_PHOTO_BYTES = 640 * 1024;

export interface PendingPhoto {
    id: string;
    itemId: string;
    mime: 'image/jpeg';
    width: number;
    height: number;
    blob: Blob;
}

export interface PhotoStore {
    all(): Promise<PendingPhoto[]>;
    save(photo: PendingPhoto): Promise<void>;
    remove(id: string): Promise<void>;
}

export interface PhotoUploader {
    upload(payload: {
        photoId: string;
        itemId: string;
        mime: string;
        width: number;
        height: number;
        data: string;
        actor: string;
        deviceId: string;
    }): Promise<{ photoId: string; url: string; duplicate: boolean }>;
}

export interface PhotoReport {
    uploaded: string[];
    waiting: number;
    failed: { id: string; reason: string }[];
    /**
     * Pictures the server refused outright: too big, not a picture, or a room it
     * has never heard of. They are taken off the queue, because trying again will
     * not change the answer and a queue that never empties is a lie about what the
     * phone still owes.
     */
    refused: { id: string; reason: string }[];
}

/** The server said no to this picture, rather than "not now". */
function refusedStatus(error: unknown): number | null {
    const status = (error as { status?: unknown }).status;
    if (typeof status !== 'number') return null;
    // 408 and 429 are the server asking for the same picture again in a moment.
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) return status;
    return null;
}

/**
 * Base64 for an upload body. Done by hand rather than with FileReader so the
 * queue behaves the same in a browser and under the tests.
 */
export async function toBase64(blob: Blob): Promise<string> {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
}

/**
 * The photo queue. It drains after the ticket that points at a picture has
 * landed, so a photo is never sent against a room the server has not got.
 */
export class PhotoQueue {
    constructor(
        private readonly store: PhotoStore,
        private readonly uploader: PhotoUploader,
        private readonly who: { deviceId: string; actor: string },
    ) {}

    async pending(): Promise<PendingPhoto[]> {
        return this.store.all();
    }

    async queue(photo: PendingPhoto): Promise<void> {
        await this.store.save(photo);
    }

    /** One pass over the queue. A photo that fails stays queued for the next try. */
    async drain(): Promise<PhotoReport> {
        const report: PhotoReport = { uploaded: [], waiting: 0, failed: [], refused: [] };
        for (const photo of await this.store.all()) {
            try {
                const data = await toBase64(photo.blob);
                await this.uploader.upload({
                    photoId: photo.id,
                    itemId: photo.itemId,
                    mime: photo.mime,
                    width: photo.width,
                    height: photo.height,
                    data,
                    actor: this.who.actor,
                    deviceId: this.who.deviceId,
                });
                await this.store.remove(photo.id);
                report.uploaded.push(photo.id);
            } catch (error) {
                const reason = error instanceof Error ? error.message : 'upload failed';
                if (refusedStatus(error) !== null) {
                    await this.store.remove(photo.id);
                    report.refused.push({ id: photo.id, reason });
                    continue;
                }
                report.waiting++;
                report.failed.push({ id: photo.id, reason });
            }
        }
        return report;
    }
}

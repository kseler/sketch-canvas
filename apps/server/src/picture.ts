import type { SketchBrief } from './brief';
import { DEV_IMAGE_TIER, type GenerateImage } from './generateImage';
import { buildImagePrompt } from './imagePrompt';
import type { ImageStore } from './imageStore';
import { RoomGoneError, type ImageRecord, type RoomImages } from './roomImages';

// From a checked brief to a picture on everyone's canvas, in order:
// prompt (free) → moderation (free, fails closed) → image (paid, through paidCall) → stored on our
// server → logged and a small record into the room's Yjs document. Any step that fails stops the rest: no
// picture is paid for unless the check passed, and none is shared unless it was stored.
// Stop (`signal`) ends it at the next step: the image call is cut off or never made, and a picture
// that arrives anyway is not stored or shared.

export type CheckContent = (text: string) => Promise<void>;

// The picture was paid for but couldn't be stored or shared (disk full, no permission). The cost
// is already counted; this only makes the failure say what really happened.
export class PictureStorageError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The picture was made but could not be saved.', options);
    this.name = 'PictureStorageError';
  }
}

export type Area = { x: number; y: number; w: number; h: number };

export type MakePicture = (request: { roomId: string; brief: SketchBrief; area: Area; signal?: AbortSignal }) => Promise<ImageRecord>;

export function createMakePicture(deps: {
  checkContent: CheckContent;
  generateImage: GenerateImage;
  store: ImageStore;
  rooms: Pick<RoomImages, 'add'>;
  now?: () => Date;
}): MakePicture {
  const now = deps.now ?? (() => new Date());
  return async ({ roomId, brief, area, signal }) => {
    const prompt = buildImagePrompt(brief);
    // Moderation is free and short (10 s at most), so it isn't cut off; paidCall checks the signal
    // before the image call starts.
    await deps.checkContent(prompt);
    const picture = await deps.generateImage({ roomId, prompt, tier: DEV_IMAGE_TIER, signal });
    // Stopped while the picture was being made: it is likely paid for, but nobody wants it.
    signal?.throwIfAborted();
    try {
      const { id, url } = await deps.store.save(picture.png);
      try {
        // Stopped while saving: nobody gets it.
        signal?.throwIfAborted();
        const record: ImageRecord = { kind: 'image', id, url, ...area, createdAt: now().toISOString() };
        await deps.rooms.add(roomId, record);
        return record;
      } catch (error) {
        // Stopped, the room closed, or the log write failed: the file has no log line, so nothing
        // would ever serve or delete it. Delete it now (a failed delete changes nothing else).
        try {
          await deps.store.remove(id);
        } catch {
          // Nothing more to do: the original error is what the job reports.
        }
        throw error;
      }
    } catch (error) {
      if (signal?.aborted || error instanceof RoomGoneError) throw error; // not a storage problem
      throw new PictureStorageError({ cause: error });
    }
  };
}

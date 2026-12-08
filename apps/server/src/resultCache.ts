import { createHash } from 'node:crypto';
import { SKETCH_BRIEF_JSON_SCHEMA, type SketchBrief } from './brief';
import { BRIEF_MODEL, BRIEF_SYSTEM_PROMPT } from './describeSketch';
import { IMAGE_MODEL, IMAGE_SIZE, type ImageTier } from './generateImage';
import { buildImagePrompt } from './imagePrompt';

// The result cache: the same sketch, sent again from the same room, gets the picture we already
// made, with no AI call and no cost.
//
//   key   = SHA-256 of everything that decides the picture (see resultKey)
//   value = the brief and the stored picture's id and url (never the picture's bytes)
//
// It lives in memory, so a restart empties it. Only finished pictures go in: a failed, refused or
// stopped job never does. It needs no size limit: every entry is a picture someone paid for, so
// the daily budget caps how fast it grows.

export type CachedResult = { brief: SketchBrief; picture: { id: string; url: string } };
export type ResultCache = Map<string, CachedResult>;

// What generates the picture apart from the sketch: our fixed instructions to Claude (system
// prompt, brief schema, model) and the template that turns the brief into the image prompt.
// Editing any of them changes this hash, so pictures made with the old text stop matching.
// The template is hashed as its source code, so editing a comment in it also counts as a change
// (a few cache misses, never a wrong picture).
// Anything else that changes the picture and isn't hashed here (a helper buildImagePrompt starts
// calling, a new parameter on the brief call): bump PROMPT_REV.
const PROMPT_REV = 1;
export const PROMPT_VERSION = sha256(
  [PROMPT_REV, BRIEF_MODEL, BRIEF_SYSTEM_PROMPT, JSON.stringify(SKETCH_BRIEF_JSON_SCHEMA), buildImagePrompt.toString()].join('\n'),
);

// The room is in the key, so a room only ever gets back its own pictures. Mode is 'generate' for
// now; draft-then-final and instant mode will add others (CLAUDE.md instant-mode rule 6).
export function resultKey(request: { roomId: string; sketch: Uint8Array; mode: 'generate'; tier: ImageTier }): string {
  return sha256(
    [request.roomId, sha256(request.sketch), PROMPT_VERSION, request.mode, IMAGE_MODEL, IMAGE_SIZE, request.tier].join('\n'),
  );
}

// Drops the entries for these pictures (a room that expired, roomExpiry.ts). The key can't say which
// room an entry belongs to (it is a hash), but its picture can.
export function dropCached(cache: ResultCache, pictureIds: readonly string[]): void {
  if (pictureIds.length === 0) return;
  const gone = new Set(pictureIds);
  for (const [key, value] of cache) if (gone.has(value.picture.id)) cache.delete(key);
}

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

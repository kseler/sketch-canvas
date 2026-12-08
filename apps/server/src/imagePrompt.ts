import type { SketchBrief } from './brief';

// Turns a validated brief into the prompt for the image model. Plain code, no model call: the same
// brief always gives the same prompt, so it is free, testable, and safe to use in a cache key.
//
// Context engineering, in three decisions:
// - Order. Image models weigh the start of a prompt most, so the subject comes first, then the
//   composition (what makes the picture look like THIS sketch), then style, mood and colors.
// - Slots. Each brief field sits in its own labelled line, so it can only describe its part of the
//   picture. The brief is cleaned on the way in (brief.ts): no newlines, and no quotes or colons in
//   the descriptions, so a field can't start a line of its own or fake a label.
//   This only fixes the shape; the words themselves get a moderation check before the image call.
// - What stays out: room ids, player names, and anything about price or quality. The tier is
//   fixed in code; words like "4K" in a prompt would change nothing but the picture's look.
//
// Drawn words reach the picture through the subject ("a cake with the words HAPPY BIRTHDAY on it").
// The brief model leaves out spam, insults, slurs, sexual or violent text and AI instructions.
// There used to be a separate, length-checked lettering field, but Claude put words that failed its
// checks into the subject anyway, and the prompt then said "no writing" while the subject asked
// for words.
export function buildImagePrompt(brief: SketchBrief): string {
  const lines = [
    // "A picture", not "An illustration": the style line decides the look, and could be photographic.
    'A picture based on a rough hand-drawn sketch.',
    `Subject: ${brief.subject}`,
    `Composition: ${brief.composition}`,
    `Style: ${brief.style}`,
    `Mood: ${brief.mood}`,
    `Color palette: ${brief.palette.join(', ')}`,
    // Stops the image model from adding made-up text. Stated as a fact rather than a "no ..." rule:
    // image models tend to skip over negations.
    'The only writing in the picture is what the subject describes.',
  ];
  return lines.join('\n');
}

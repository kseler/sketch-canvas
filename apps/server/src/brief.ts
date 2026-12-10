import { z } from 'zod';

// The structured brief the vision model returns for a sketch. Model output is untrusted input:
// it is always checked with this schema before it is used (CLAUDE.md rule 2).
//
// Two layers, on purpose:
// - SKETCH_BRIEF_JSON_SCHEMA goes to the API as the output format. It fixes the SHAPE: these five
//   fields, these types, nothing else. Its descriptions double as instructions to the model.
// - SketchBrief (zod) then checks the CONTENT the shape can't: lengths, colors as #rrggbb, what
//   characters each field may use, and no contact details. Text drawn on the canvas can steer the
//   model, and drawn words reach the picture through the subject; these limits cap how much it can
//   make it write. Whether the words are acceptable is judged by the model and by a moderation
//   check before the image call.

export const BRIEF_LIMITS = {
  subject: 200,
  style: 120,
  mood: 120,
  composition: 300,
  colors: 6,
} as const;

// Format characters are invisible (bidi controls, zero-width, tag characters), and so are a few
// "filler" letters that render as blank: all removed. Control characters such as newlines and tabs,
// and line/paragraph separators, break a line: they become a space. Every brief field ends up in
// one line of the image prompt; a newline there could fake a new line of instructions.
// (The web app cleans what it shows the same way.)
const INVISIBLE = /[\p{Cf}\u115F\u1160\u3164\uFFA0]/gu;
const LINE_BREAKERS = /[\p{Cc}\u2028\u2029]/gu;
// Typographic apostrophes and dashes, which models like to write ("Don’t", "Mother–Daughter"), in
// their plain form.
const APOSTROPHES = /[\u2018\u2019\u02BC]/gu;
const DASHES = /[\u2010-\u2015\u2212]/gu;

// NFKC first: it folds lookalikes such as fullwidth "ＦＲＥＥ" into "FREE" and joins decomposed
// accents ("e" + U+0301 into "é"), so every later check sees one plain form. Then removes invisible
// characters, turns line breaks into spaces, collapses spaces, trims.
export function cleanBriefText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(LINE_BREAKERS, ' ')
    .replace(APOSTROPHES, "'")
    .replace(DASHES, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

// Double-quote marks of any script, and the colon. Every line of the image prompt starts with a
// "Label:", so a description containing a colon could fake a label line ("a cat. Style: photo"),
// and quotes could fake a quoted instruction.
// Also lookalikes an image model might read as quotes or a label: primes, ditto marks, backtick,
// and colon-like letters and signs. Straight apostrophes stay ("a cat's tail").
// U+0903 (Devanagari visarga, a colon lookalike) is a combining mark, so it sits outside the
// brackets: inside a character class it reads as if it combined with its neighbour.
const QUOTES_AND_COLONS =
  /["`\u201C\u201D\u201E\u201F\u00AB\u00BB\u2039\u203A\u02BA\u02EE\u301D\u301E\u301F\u2032-\u2037\u3003\u05F4:\uFF1A\uFE13\uFE55\uA789\u2236\u02D0\u0589\u205A]|\u0903/gu;

// For subject, style, mood, composition: cleaned, quotes and colons replaced by spaces.
export function cleanDescription(value: string): string {
  return cleanBriefText(cleanBriefText(value).replace(QUOTES_AND_COLONS, ' '));
}

// Contact details: a web address or domain (shop.com), an email or @handle, a phone number (7 or
// more digits, spaces, dashes, dots or brackets between them allowed). A drawn ad or scam needs one
// of these to reach anyone, and moderation doesn't look for ads. The model is told to leave them
// out (describeSketch.ts); a brief that still has one is unusable, so the job fails before the
// image call. Checked after cleaning: fullwidth ＠ and ． are plain by then. The colon is gone too,
// so "https://shop.com" is matched by its domain.
// Letters and digits of any script, so a lookalike domain (Cyrillic shоp.соm) or Arabic-Indic
// digits count too. Besides "." the dot can be a lookalike NFKC leaves alone (ideographic 。, middle
// dots). A toll-free number with letters (1-800-FLOWERS) has too few digits, so it has its own.
const CONTACT_DETAILS = [
  /[\p{L}\p{N}-][.\u3002\u06D4\u0964\u00B7\u2027\u30FB]\p{L}{2,}/u,
  /@[\p{L}\p{N}_]/u,
  /\p{Nd}(?:[\s().-]*\p{Nd}){6}/u,
  /(?:^|\s)1[\s.-]8\d\d[\s.-]/u, // the separator after 1 keeps years (a 1850 map) out
];

// The check's message, so a failed brief can say which check it was (describeSketch.ts).
export const CONTACT_DETAILS_MESSAGE = 'has contact details';

export function hasContactDetails(text: string): boolean {
  return CONTACT_DETAILS.some((pattern) => pattern.test(text));
}

const description = (max: number) =>
  z
    .string()
    .transform(cleanDescription)
    .pipe(z.string().min(1).max(max).refine((text) => !hasContactDetails(text), CONTACT_DETAILS_MESSAGE));

export const SketchBrief = z.object({
  subject: description(BRIEF_LIMITS.subject),
  style: description(BRIEF_LIMITS.style),
  mood: description(BRIEF_LIMITS.mood),
  // Lowercase, so the same colors always give the same prompt (and the same cache key later).
  palette: z
    .array(z.string().regex(/^#[0-9a-fA-F]{6}$/).transform((color) => color.toLowerCase()))
    .min(1)
    .max(BRIEF_LIMITS.colors),
  composition: description(BRIEF_LIMITS.composition),
});

export type SketchBrief = z.infer<typeof SketchBrief>;

const field = (description: string) => ({ type: 'string', description });

// Shape only: types, required fields, no extra fields. The limits live in zod above, so the API
// never has to support every JSON Schema keyword.
export const SKETCH_BRIEF_JSON_SCHEMA = {
  type: 'object',
  properties: {
    subject: field(
      `The main subject of the sketch, in a few words, with any words written on it, e.g. a cake with the words HAPPY BIRTHDAY on it. At most ${BRIEF_LIMITS.subject} characters.`,
    ),
    style: field(`An art style that suits the sketch, e.g. "watercolor" or "flat vector". At most ${BRIEF_LIMITS.style} characters.`),
    mood: field(`The mood of the picture, in a few words. At most ${BRIEF_LIMITS.mood} characters.`),
    palette: {
      type: 'array',
      items: { type: 'string', description: 'A color as #rrggbb, e.g. #3a7bd5.' },
      description: `1 to ${BRIEF_LIMITS.colors} colors that suit the picture.`,
    },
    composition: field(`Where things are placed and how they are framed. At most ${BRIEF_LIMITS.composition} characters.`),
  },
  required: ['subject', 'style', 'mood', 'palette', 'composition'],
  additionalProperties: false,
} as const;

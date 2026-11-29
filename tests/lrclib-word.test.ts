import { expect, test } from "bun:test";
import { parseLyricsfile } from "../src/utils/Lyrics/providers/Lyricsfile.ts";
import { toSyllable } from "../src/utils/Lyrics/providers/LrcMux.ts";

const FILE = `version: '1.0'
metadata:
  title: Test
  duration_ms: 20000
lines:
- text: one two three
  start_ms: 1000
  end_ms: 4000
  words:
  - text: 'one '
    start_ms: 1000
  - text: "two "
    start_ms: 2000
  - text: three
    start_ms: 3000
- text: it''s here
  start_ms: 5000
  end_ms: 6000
plain: |
  one two three
  it's here
`;

test("a Lyricsfile's lines and words are read, each word ending where the next starts", () => {
  const lines = parseLyricsfile(FILE)!;
  expect(lines.length).toBe(2);
  expect(lines[0].words).toEqual([
    { text: "one ", start: 1000, end: 2000 },
    { text: "two ", start: 2000, end: 3000 },
    { text: "three", start: 3000, end: 4000 },
  ]);
  expect(lines[1].words).toBeNull();
});

test("it becomes the viewer's word-synced shape", () => {
  const out = toSyllable(parseLyricsfile(FILE)!)!;
  expect(out.Type).toBe("Syllable");
  expect(out.Content[0].Lead.Syllables.map((s: any) => s.Text)).toEqual(["one", "two", "three"]);
  expect(out.Content[0].Lead.Syllables[1].StartTime).toBe(2);
});

test("a document it cannot read gives null instead of an error", () => {
  expect(parseLyricsfile("not: yaml\n")).toBeNull();
  expect(parseLyricsfile("lines:\n  garbage\n")).toBeNull();
});

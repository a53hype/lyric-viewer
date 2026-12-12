import type { MuxLine } from "./LrcMux.ts";

/**
 * Reads the lines of an LRCLIB "Lyricsfile" (a YAML document, see https://lrclib.net/docs) as far as the viewer needs them:
 * each line's text, start and end, and for a word-synced one its words with their start times. Only that part of YAML is read
 * (lists of `key: value` entries, values plain or quoted), not YAML in general; anything it does not understand gives null.
 * Times come back in milliseconds, as in the file. Words carry no end of their own, so each runs until the next word starts
 * (the last until its line ends).
 */
export function parseLyricsfile(yaml: string): MuxLine[] | null {
  const rows = yaml.replace(/\r/g, "").split("\n");
  const lines: any[] = [];
  let inLines = false;
  let base = -1;
  let line: any = null;
  let word: any = null;
  let inWords = false;
  let wordDash = -1;

  for (const row of rows) {
    if (row.trim() === "" || row.trim().startsWith("#")) continue;
    if (/^[A-Za-z_]\w*:/.test(row)) {
      // A top-level key: only `lines:` is read, and the section ends where the next key starts.
      inLines = /^lines:\s*(\[\s*\])?\s*$/.test(row);
      if (!inLines && lines.length > 0) break;
      continue;
    }
    if (!inLines) continue;

    const item = /^(\s*)-\s+([A-Za-z_]\w*):\s*(.*)$/.exec(row);
    const key = /^(\s+)([A-Za-z_]\w*):\s*(.*)$/.exec(row);
    if (item) {
      const indent = item[1].length;
      if (base < 0) base = indent;
      if (indent === base) {
        line = { words: [] };
        lines.push(line);
        word = null;
        inWords = false;
        assign(line, item[2], item[3]);
      } else if (line && inWords) {
        word = {};
        wordDash = indent;
        line.words.push(word);
        assign(word, item[2], item[3]);
      } else return null;
    } else if (key) {
      // A key belongs to the word only when it sits deeper than that word's own "- " (a line's start_ms and end_ms can come after its
      // words list, at the line's depth, and must not be taken for the last word's).
      if (key[2] === "words") {
        inWords = true;
        word = null;
      } else if (word && key[1].length > wordDash) assign(word, key[2], key[3]);
      else if (line) {
        word = null;
        assign(line, key[2], key[3]);
      }
    } else return null;
  }

  const out: MuxLine[] = [];
  for (const l of lines) {
    if (typeof l.text !== "string") continue;
    const start = typeof l.start_ms === "number" ? l.start_ms : undefined;
    const end = typeof l.end_ms === "number" ? l.end_ms : undefined;
    const raw: any[] = l.words.filter((w: any) => typeof w.text === "string" && typeof w.start_ms === "number");
    const words = raw.map((w, i) => ({
      text: w.text as string,
      start: w.start_ms as number,
      end: (raw[i + 1]?.start_ms ?? end ?? w.start_ms + 300) as number,
    }));
    out.push({ text: l.text, start, end, words: words.length > 0 ? words : null });
  }
  return out.length > 0 ? out : null;
}

function assign(target: any, key: string, raw: string): void {
  const value = scalar(raw.trim());
  if (value !== undefined) target[key] = value;
}

function scalar(v: string): string | number | undefined {
  if (v === "" || v === "|" || v === ">" || v === "|-" || v === ">-") return v === "" ? "" : undefined;
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'");
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v === "~" || v === "null") return "";
  return v;
}

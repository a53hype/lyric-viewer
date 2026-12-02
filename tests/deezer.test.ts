import { expect, test } from "bun:test";
import { describeMedia } from "../src/deezer.ts";

test("a 320 kbps MP3 is recognised from its size and the song's length", () => {
  expect(describeMedia("audio/mpeg", 9_600_000, 240)).toBe("MP3 · 320 kbps");
});

test("FLAC shows an average, not a made-up round figure", () => {
  expect(describeMedia("audio/flac", 30_000_000, 240)).toBe("FLAC · ~1,000 kbps");
});

test("with no usable size or length only the format is named", () => {
  expect(describeMedia("audio/mpeg", 0, 240)).toBe("MP3");
  expect(describeMedia("application/octet-stream", 5_000_000, 200)).toBe("~200 kbps");
});

import { describeProbe } from "../src/deezer.ts";

test("the format is named from what the stream declares, with no measured bitrate", () => {
  expect(describeProbe({ name: "FLAC", rate: 44100, depth: 16, declaredKbps: 0 })).toBe("FLAC 16-bit / 44.1 kHz");
  expect(describeProbe({ name: "MP3", rate: 44100, depth: 0, declaredKbps: 320 })).toBe("MP3 / 44.1 kHz · 320 kbps");
  expect(describeProbe(null)).toBe("");
});

import { deezerArtCandidates } from "../src/deezer.ts";

test("Deezer's cover is asked for at larger sizes, biggest first, keeping the original last", () => {
  const url = "https://cdn-images.dzcdn.net/images/cover/0123456789abcdef0123456789abcdef/500x500-000000-80-0-0.jpg";
  const out = deezerArtCandidates(url);
  expect(out[0]).toBe("https://cdn-images.dzcdn.net/images/cover/0123456789abcdef0123456789abcdef/1800x1800-000000-80-0-0.jpg");
  expect(out[out.length - 1]).toBe(url);
});

test("addresses that are not Deezer's image host are not used", () => {
  expect(deezerArtCandidates("https://evil.example/images/cover/abc/500x500-000000-80-0-0.jpg")).toEqual([]);
  expect(deezerArtCandidates("http://cdn-images.dzcdn.net/images/cover/abc/500x500.jpg")).toEqual([]);
  expect(deezerArtCandidates(undefined)).toEqual([]);
});

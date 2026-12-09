import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { WORKER_BASE } from "./shim.ts";
import { safeUrl, type Credit } from "./credit.ts";
import { parseTTML } from "./utils/Lyrics/ttml/parser.ts";
import { parseLrcToLine, parsePlainToStatic, syllablesToLine } from "./utils/Lyrics/providers/Lrc.ts";
import { rankCandidates } from "./utils/Lyrics/providers/Match.ts";
import type { TrackInfo } from "./utils/Lyrics/providers/types.ts";

const API = "https://lyrics.api.dacubeking.com";
const SESSION_FILE = fileURLToPath(new URL("../data/betterlyrics-session.json", import.meta.url));
const REQUEST_TIMEOUT_MS = 35_000;
const MAX_VIDEO_CANDIDATES = 3;

type StoredSession = { jwt: string; expiresAt: number };
type VideoCandidate = { videoId: string; title: string; artists: string[]; durationMs: number };
export type BetterLyricsAnswer = { lyrics: any; credit: Credit; sync: "syllable" | "word" | "line" | "none"; provider: string };

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  try {
    const part = jwt.split(".")[1];
    if (!part) return null;
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readSession(): StoredSession | null {
  try {
    if (!existsSync(SESSION_FILE)) return null;
    const session = JSON.parse(readFileSync(SESSION_FILE, "utf8")) as StoredSession;
    if (typeof session.jwt !== "string" || !session.jwt || !Number.isFinite(session.expiresAt)) {
      rmSync(SESSION_FILE, { force: true });
      return null;
    }
    if (Date.now() >= session.expiresAt - 30_000) {
      rmSync(SESSION_FILE, { force: true });
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function betterLyricsStatus(): { connected: boolean; expiresAt: number | null } {
  const session = readSession();
  return { connected: !!session, expiresAt: session?.expiresAt ?? null };
}

/** Exchanges the browser's Turnstile token for a Better Lyrics JWT and keeps it on this PC only. */
export async function connectBetterLyrics(turnstileToken: string): Promise<{ expiresAt: number }> {
  if (typeof turnstileToken !== "string" || turnstileToken.length < 20 || turnstileToken.length > 8192) {
    throw new Error("The Cloudflare verification token was missing or invalid. Please try again.");
  }

  const response = await fetch(`${API}/verify-turnstile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: turnstileToken }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json().catch(() => ({})) as { jwt?: string; error?: string };
  if (!response.ok || typeof body.jwt !== "string" || !body.jwt) {
    throw new Error(body.error || `Better Lyrics verification failed (HTTP ${response.status}). Please retry the challenge.`);
  }

  const payload = decodeJwtPayload(body.jwt);
  const exp = Number(payload?.exp);
  // Use the JWT's actual expiry rather than assuming a fixed session length.
  const expiresAt = Number.isFinite(exp) && exp > 0 ? exp * 1000 : Date.now() + 60 * 60_000;
  mkdirSync(dirname(SESSION_FILE), { recursive: true });
  writeFileSync(SESSION_FILE, JSON.stringify({ jwt: body.jwt, expiresAt } satisfies StoredSession), { mode: 0o600 });
  return { expiresAt };
}

export function disconnectBetterLyrics(): void {
  rmSync(SESSION_FILE, { force: true });
}

function creditFor(provider: string, attribution?: any): Credit {
  if (provider === "spicy") {
    const person = (role: string, value: any) =>
      typeof value?.username === "string" && value.username.trim()
        ? [{ role, name: value.username.trim(), url: safeUrl(value.url) }]
        : [];
    return {
      text: "Lyrics from Spicy Lyrics",
      people: [
        ...person("uploaded by", attribution?.uploader),
        ...person("made by", attribution?.maker),
      ],
    };
  }

  const labels: Record<string, string> = {
    binimum: "BiniLyrics",
    golyrics: "GoLyrics",
    qq: "QQ Music",
    kugou: "KuGou",
    lrclib: "LRCLIB",
  };
  return { text: `Lyrics from ${labels[provider] ?? "Better Lyrics"}`, people: [] };
}

function timingRank(provider: string, timingType: unknown, lyrics: any): BetterLyricsAnswer["sync"] | null {
  if (lyrics?.Type === "Static") return "none";
  if (lyrics?.Type === "Line") return "line";
  if (lyrics?.Type !== "Syllable") return null;

  // The API explicitly identifies Spicy/Bini's hand-created syllable timing. QQ/KuGou
  // TTML is word-timed, even though the viewer represents both with its Syllable model.
  if ((provider === "spicy" || provider === "binimum") && String(timingType ?? "").toLowerCase() === "syllable") {
    return "syllable";
  }
  return "word";
}

function parseProvider(provider: string, results: any, durationMs: number): BetterLyricsAnswer | null {
  if (!results || typeof results !== "object") return null;

  if (provider === "lrclib") {
    if (typeof results.synced === "string" && results.synced.trim()) {
      const lyrics = parseLrcToLine(results.synced, durationMs / 1000);
      if (lyrics) {
        lyrics.source = "lrclib";
        return { lyrics, credit: creditFor(provider), sync: "line", provider };
      }
    }
    if (typeof results.plain === "string" && results.plain.trim()) {
      const lyrics = parsePlainToStatic(results.plain);
      if (lyrics) {
        lyrics.source = "lrclib";
        return { lyrics, credit: creditFor(provider), sync: "none", provider };
      }
    }
    return null;
  }

  if (typeof results.lyrics !== "string" || !results.lyrics.trim()) return null;
  let lyrics: any = parseTTML(results.lyrics);
  if (!lyrics) return null;
  if (String(results.timingType ?? "").toLowerCase() === "line" && lyrics.Type === "Syllable") {
    lyrics = syllablesToLine(lyrics);
    if (!lyrics) return null;
  }
  const sync = timingRank(provider, results.timingType, lyrics);
  if (!sync) return null;

  const sourceKeys: Record<string, string> = {
    binimum: "binilyrics",
    golyrics: "golyrics",
    qq: "qqmusic",
    kugou: "kugou",
    lrclib: "lrclib",
  };
  lyrics.source = provider === "spicy" ? "spicy_lyrics" : (sourceKeys[provider] ?? provider);
  if (provider === "spicy" && results.attribution) {
    lyrics.UploadAttribution = {
      Uploader: results.attribution.uploader
        ? { username: results.attribution.uploader.username, url: safeUrl(results.attribution.uploader.url) }
        : undefined,
      Maker: results.attribution.maker
        ? { username: results.attribution.maker.username, url: safeUrl(results.attribution.maker.url) }
        : undefined,
    };
  }
  return { lyrics, credit: creditFor(provider, results.attribution), sync, provider };
}

function betterThan(a: BetterLyricsAnswer, b: BetterLyricsAnswer): boolean {
  const rank: Record<BetterLyricsAnswer["sync"], number> = { syllable: 4, word: 3, line: 2, none: 1 };
  if (rank[a.sync] !== rank[b.sync]) return rank[a.sync] > rank[b.sync];
  const order = ["spicy", "binimum", "qq", "kugou", "golyrics", "lrclib"];
  return order.indexOf(a.provider) < order.indexOf(b.provider);
}

async function videoCandidates(track: TrackInfo): Promise<VideoCandidate[]> {
  const query = [track.artist, track.name].filter(Boolean).join(" ").slice(0, 200);
  if (!query) return [];
  const url = `${WORKER_BASE}/ytm/search?q=${encodeURIComponent(query)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`YouTube Music search returned HTTP ${response.status}`);
  const data = await response.json() as { songs?: VideoCandidate[] };
  if (!Array.isArray(data.songs)) return [];
  return rankCandidates(track, data.songs.filter((song) =>
    song && /^[\w-]{11}$/.test(song.videoId) && typeof song.title === "string" && Array.isArray(song.artists)
  )).slice(0, MAX_VIDEO_CANDIDATES);
}

async function lyricsForVideo(track: TrackInfo, video: VideoCandidate, jwt: string): Promise<BetterLyricsAnswer | null> {
  const form = new URLSearchParams({
    token: jwt,
    videoId: video.videoId,
    song: track.name,
    artist: (track.artists?.length ? track.artists : [track.artist]).filter(Boolean).join(", "),
  });
  if (track.album) form.set("album", track.album);
  // Better Lyrics only starts the Spicy/QQ/KuGou provider lookups when duration is present.
  // Use the matched YouTube Music candidate's duration when Windows/SMTC didn't report one.
  const durationMs = track.durationMs > 0 ? track.durationMs : video.durationMs;
  if (durationMs > 0) form.set("duration", String(durationMs / 1000));

  const response = await fetch(`${API}/v2/lyrics`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    if (response.status === 403) {
      disconnectBetterLyrics();
      throw new Error("Better Lyrics session expired or was refused. Reconnect it in Settings.");
    }
    if (response.status === 429) throw new Error("Better Lyrics rate limit reached. Please try again later.");
    throw new Error(`Better Lyrics returned HTTP ${response.status}${errorBody ? `: ${errorBody.slice(0, 160)}` : ""}`);
  }

  if (!response.body) throw new Error("Better Lyrics returned an empty response stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let dataLines: string[] = [];
  let best: BetterLyricsAnswer | null = null;
  let streamError = "";
  let done = false;

  const dispatch = () => {
    if (dataLines.length === 0) {
      eventName = "message";
      return;
    }
    const raw = dataLines.join("\n");
    dataLines = [];
    const type = eventName;
    eventName = "message";
    let data: any;
    try { data = JSON.parse(raw); } catch { return; }

    if (type === "error") {
      streamError = String(data?.message ?? "Better Lyrics provider error");
      return;
    }
    if (type === "done") {
      done = true;
      return;
    }
    if (type !== "provider" || typeof data?.provider !== "string") return;
    const candidate = parseProvider(data.provider, data.results, track.durationMs);
    if (candidate && (!best || betterThan(candidate, best))) best = candidate;
  };

  const consumeLine = (line: string) => {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === "") {
      dispatch();
    } else if (line.startsWith("event:")) {
      eventName = line.slice(6).trim() || "message";
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  };

  try {
    while (!done) {
      const { value, done: closed } = await reader.read();
      if (closed) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer) consumeLine(buffer);
    dispatch();
  } finally {
    try { await reader.cancel(); } catch { /* stream may already be closed */ }
  }

  if (best) return best;
  if (streamError) throw new Error(streamError);
  return null;
}

/** Better Lyrics' server-side aggregator, authenticated by its own Turnstile session. */
export async function fetchFromBetterLyrics(track: TrackInfo): Promise<BetterLyricsAnswer | null> {
  const session = readSession();
  if (!session) return null;

  const videos = await videoCandidates(track);
  if (videos.length === 0) return null;
  let best: BetterLyricsAnswer | null = null;
  let lastError: unknown;
  for (const video of videos) {
    try {
      const answer = await lyricsForVideo(track, video, session.jwt);
      if (answer && (!best || betterThan(answer, best))) best = answer;
      // Nothing in the remaining candidates can outrank a syllable-timed result.
      if (best?.sync === "syllable" && best.provider === "spicy") break;
    } catch (error) {
      lastError = error;
      if (/session expired|reconnect/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }
  if (best) return best;
  if (lastError) throw lastError;
  return null;
}

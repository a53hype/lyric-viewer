import { acceptYtmState } from "./ytmControls.ts";

// The Deezer desktop app, read through Chromium's debugging port.
//
// The app is a Chromium window around the Deezer web player. When it is started with --remote-debugging-port=9222 (a shortcut can
// carry that: see the README), this connects to that page on this PC only (127.0.0.1) and does two things with it:
//   - asks it what is playing and for the audio format its player reports (the same probe the browser extensions use), and
//   - watches the audio files it downloads, whose type and size tell the format and the average bitrate when the player hides them.
// Nothing is changed in the app and nothing is sent anywhere but to the viewer. Without the debugging port this does nothing.

const PORT = 9222;
const PROBE_PATH = new URL("./deezer/quality-probe.js", import.meta.url);
const POLL_MS = 750;
const RETRY_MS = 4000;

type Media = { path: string; mime: string; bytes: number; at: number };

let probeSource = "";
try {
  probeSource = await Bun.file(PROBE_PATH).text();
} catch {
  // Without the probe only the downloaded files are used.
}

let socket: WebSocket | null = null;
let nextId = 1;
const waiting = new Map<number, (result: any) => void>();
let media: Media[] = [];
const requests = new Map<string, Media>();
let lastTitle = "";
// The song's length from Windows (Deezer's player keeps its audio element out of the page, so the page cannot say).
let lengthS: () => number = () => 0;
let lastFormat = "";
let lastFormatTitle = "";
let lastReport = "";
let notes: string[] = [];

const note = (text: string) => {
  notes = [...notes.slice(-30), `${new Date().toISOString().slice(11, 19)} ${text}`];
};

function send(method: string, params: object = {}): Promise<any> {
  return new Promise((resolve) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return resolve(null);
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve(null);
    }, 3000);
    waiting.set(id, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

const PAGE = `(() => {
  const a = document.querySelector("audio");
  const m = navigator.mediaSession && navigator.mediaSession.metadata;
  let probe = null;
  try { const c = window.__lvQuality && window.__lvQuality(); if (c) probe = { name: c.name || "", rate: c.rate || 0, depth: c.depth || 0, declaredKbps: c.declaredKbps || 0 }; } catch (e) {}
  return JSON.stringify({
    title: (m && m.title) || "",
    art: m && m.artwork && m.artwork.length ? String(m.artwork[m.artwork.length - 1].src || "") : "",
    artist: (m && m.artist) || "",
    duration: a && isFinite(a.duration) ? a.duration : 0,
    volume: a ? (a.muted ? 0 : a.volume) : 1,
    audioSrc: a ? String(a.currentSrc || "").split("?")[0].slice(0, 160) : "(no audio element)",
    probe,
  });
})()`;

/**
 * Deezer's cover at full size. Its pictures come from its image host with the size in the address ("/images/cover/<id>/500x500-000000-80-0-0.jpg"),
 * and asking for a bigger size gives the same picture sharper. Biggest first; the player's own address is the last resort.
 */
export function deezerArtCandidates(url: string | undefined): string[] {
  if (!url) return [];
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  if (parsed.protocol !== "https:" || !/(^|\.)dzcdn\.net$/.test(parsed.hostname)) return [];
  const sized = /(\/images\/(?:cover|artist|playlist|talk)\/[0-9a-f]+\/)\d+x\d+[^/]*$/i;
  if (!sized.test(parsed.pathname)) return [url];
  return [1800, 1400, 1000].map((px) => `${parsed.origin}${parsed.pathname.replace(sized, `$1${px}x${px}-000000-80-0-0.jpg`)}`).concat(url);
}

let artNow: { title: string; url: string } | null = null;
/** The cover address Deezer's player has for the song that is playing (null for any other song). */
export function deezerArtFor(title: string | undefined): string | undefined {
  return artNow && title && artNow.title === title ? artNow.url : undefined;
}

/** The format the player's audio data declares: codec, bit depth and sample rate (and a bitrate only when the stream itself states one). */
export function describeProbe(p: { name?: string; rate?: number; depth?: number; declaredKbps?: number } | null): string {
  if (!p?.name) return "";
  const kHz = p.rate ? `${Number((p.rate / 1000).toFixed(1))} kHz` : "";
  const format = [p.depth ? `${p.name} ${p.depth}-bit` : p.name, kHz].filter(Boolean).join(" / ");
  return [format, p.declaredKbps ? `${p.declaredKbps} kbps` : ""].filter(Boolean).join(" · ");
}

/** The format and average bitrate of a downloaded audio file, from its type and size and the song's length. */
export function describeMedia(mime: string, bytes: number, durationS: number): string {
  const codec = /flac/i.test(mime) ? "FLAC" : /mpeg|mp3/i.test(mime) ? "MP3" : /mp4|aac|m4a/i.test(mime) ? "AAC" : /ogg|opus/i.test(mime) ? "Opus" : "";
  if (!(bytes > 0) || !(durationS > 20)) return codec;
  const kbps = (bytes * 8) / durationS / 1000;
  // Constant-rate MP3 sits on 128, 256 or 320; anything else is an average, shown as one.
  const snapped = codec === "MP3" ? [64, 96, 128, 192, 256, 320].find((s) => Math.abs(kbps - s) / s < 0.06) : undefined;
  const rate = snapped ? `${snapped} kbps` : `~${Math.round(kbps).toLocaleString("en-US")} kbps`;
  return [codec, rate].filter(Boolean).join(" · ");
}

function onMessage(raw: string): void {
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof msg.id === "number") {
    waiting.get(msg.id)?.(msg.result ?? null);
    waiting.delete(msg.id);
    return;
  }
  if (msg.method === "Network.responseReceived") {
    const r = msg.params?.response;
    const type = String(r?.mimeType ?? "");
    if (msg.params?.type !== "Media" && !/^audio\//i.test(type)) return;
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(r?.headers ?? {})) h[k.toLowerCase()] = String(v);
    const total = /\/(\d+)\s*$/.exec(h["content-range"] ?? "")?.[1] ?? h["content-length"] ?? "0";
    let path = "";
    try {
      path = new URL(String(r?.url)).pathname.slice(0, 120);
    } catch {}
    const entry: Media = { path, mime: type, bytes: Number(total) || 0, at: Date.now() };
    requests.set(String(msg.params?.requestId), entry);
    media = [...media.filter((m) => m.path !== entry.path || m.bytes !== entry.bytes), entry].slice(-12);
  }
}

async function poll(): Promise<void> {
  const out = await send("Runtime.evaluate", { expression: PAGE, returnByValue: true });
  let page: any = null;
  try {
    page = JSON.parse(out?.result?.value ?? "null");
  } catch {}
  if (!page?.title) return;

  if (typeof page.art === "string" && page.art) artNow = { title: page.title, url: page.art };
  if (page.title !== lastTitle) {
    // A new song: files older than a few seconds belong to the previous one (the next song is fetched late, not early).
    lastTitle = page.title;
    const cutoff = Date.now() - 4000;
    media = media.filter((m) => m.at >= cutoff);
  }
  // Files the player fetched in pieces show up several times; the first one after the change is the song itself.
  const file = [...media].sort((a, b) => a.at - b.at).find((m) => m.bytes > 100_000);
  const duration = Number(page.duration) > 0 ? Number(page.duration) : lengthS();
  const fromFile = file ? describeMedia(file.mime, file.bytes, duration) : "";
  // The player's own measurement of the stream rate is not used: it reads far too low on Deezer's chunks and flickers.
  // The declared format stays up for the whole song, even in a moment the probe has nothing to report.
  const format = describeProbe(page.probe);
  if (format) {
    lastFormat = format;
    lastFormatTitle = page.title;
  }
  const kept = format || (lastFormatTitle === page.title ? lastFormat : "");
  // A file's average bitrate is added only when it is a believable figure for the format (a file fetched in pieces can look far smaller).
  const rate = /FLAC/i.test(kept) ? (/~(\d[\d,]*) kbps/.exec(fromFile)?.[1] ?? "").replace(/,/g, "") : "";
  const believable = rate !== "" && Number(rate) >= 200 && Number(rate) <= 4000;
  const text = kept ? (believable ? `${kept} · ~${Number(rate).toLocaleString("en-US")} kbps` : kept) : fromFile;
  lastReport = JSON.stringify({ title: page.title, probe: page.probe, fromFile, audioSrc: page.audioSrc, art: page.art, duration, files: media.slice(-6) });

  acceptYtmState({
    site: "deezer",
    title: page.title,
    like: false,
    shuffle: false,
    repeat: "NONE",
    volume: Math.round((Number(page.volume) || 0) * 100),
    quality: text ? `Deezer · ${text}` : undefined,
  });
}

async function connect(): Promise<void> {
  let list: any[] = [];
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(1500) });
    list = (await res.json()) as any[];
  } catch {
    return;
  }
  const target = list.find((t) => t.type === "page" && /^https:\/\/www\.deezer\.com\//.test(String(t.url)) && typeof t.webSocketDebuggerUrl === "string");
  if (!target || !/^ws:\/\/127\.0\.0\.1:/.test(target.webSocketDebuggerUrl)) return;

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  socket = ws;
  ws.onmessage = (event) => onMessage(String(event.data));
  ws.onclose = () => {
    if (socket === ws) socket = null;
    note("disconnected from Deezer");
  };
  ws.onerror = () => {};
  await new Promise<void>((resolve) => {
    ws.onopen = () => resolve();
    setTimeout(resolve, 3000);
  });
  if (ws.readyState !== WebSocket.OPEN) return;
  note("connected to Deezer");
  await send("Network.enable");
  if (probeSource) {
    // Hooks the audio pipeline for the songs that follow, and any page load after this one.
    await send("Page.addScriptToEvaluateOnNewDocument", { source: probeSource });
    await send("Runtime.evaluate", { expression: probeSource });
  }
}

export function startDeezer(changed: () => void, songLengthS: () => number): void {
  lengthS = songLengthS;
  setInterval(() => {
    if (!socket) void connect();
  }, RETRY_MS);
  setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN) void poll().then(changed);
  }, POLL_MS);
}

/** What the connector sees, for working out what Deezer's player does when its quality does not show. */
export function deezerDebug(): string {
  return [`connected: ${socket?.readyState === WebSocket.OPEN}`, `last report: ${lastReport || "none yet"}`, "--- log:", ...notes].join("\n");
}

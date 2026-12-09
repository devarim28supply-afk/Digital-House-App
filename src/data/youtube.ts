import { createSignal } from "solid-js";

/**
 * YouTube on the sidebar TV (Kaalob 2026-12-09): friends in a videochat
 * listen to the same music together. Anyone pastes a YouTube link (a video
 * or a playlist); it plays now or goes on one shared queue. Anyone can pause,
 * skip or jump; it happens for everyone in that videochat.
 *
 * The call carries it, like the TV's channel (data/tvObs.ts tvShared): each
 * person's LiveKit attribute "dh-yt" holds the newest state, everyone copies
 * the newest, so it outlives whoever made it and a late joiner gets it at
 * once. Only the state travels; each computer plays YouTube itself, at the
 * position the state says (pos at posAt, the sender's clock).
 */

export type YtItem = { id: string; title: string; by: string };
export type YtState = {
  /** when this state was made: the newest wins */
  at: number;
  /** YouTube is on the TV */
  on: boolean;
  /** queue[0] is playing; the rest is up next */
  queue: YtItem[];
  /** seconds into queue[0] at posAt (ms, the maker's clock) */
  pos: number;
  posAt: number;
  paused: boolean;
  /** the last thing someone did, for the line under the TV */
  note?: { by: string; what: string; at: number };
};

export type YtAction =
  | { kind: "play"; items: YtItem[] }
  | { kind: "add"; items: YtItem[] }
  | { kind: "remove"; index: number }
  | { kind: "skip"; id: string }
  | { kind: "ended"; id: string }
  | { kind: "pause"; pos: number }
  | { kind: "resume" }
  | { kind: "seek"; pos: number }
  | { kind: "off" };

export const YT_QUEUE_MAX = 50;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LIST_RE = /^[A-Za-z0-9_-]{10,64}$/;

/** Where the song is now, in seconds. */
export function ytPosNow(s: YtState, now = Date.now()) {
  return s.paused ? s.pos : s.pos + Math.max(0, now - s.posAt) / 1000;
}

/** The next state after someone did something. at: newer than the state it changes. */
export function ytApply(base: YtState | undefined, action: YtAction, by: string, at: number): YtState | undefined {
  const s: YtState = base ?? { at: 0, on: false, queue: [], pos: 0, posAt: at, paused: false };
  const queue = s.on ? [...s.queue] : [];
  const fresh = (q: YtItem[], what: string): YtState => ({ at, on: q.length > 0, queue: q.slice(0, YT_QUEUE_MAX), pos: 0, posAt: at, paused: false, note: { by, what, at } });
  switch (action.kind) {
    case "play":
      if (!action.items.length) return undefined;
      return fresh([...action.items, ...queue.slice(1)], "put this on");
    case "add": {
      if (!action.items.length) return undefined;
      if (!queue.length) return fresh(action.items, "put this on");
      return { ...s, at, queue: [...queue, ...action.items].slice(0, YT_QUEUE_MAX), note: { by, what: action.items.length > 1 ? `added ${action.items.length} songs` : "added a song", at } };
    }
    case "remove":
      if (action.index < 1 || action.index >= queue.length) return undefined;
      return { ...s, at, queue: queue.filter((_, i) => i !== action.index), note: { by, what: "took a song off", at } };
    case "skip":
    case "ended":
      // only the song that was playing moves on (two people pressing Skip at once skip once)
      if (queue[0]?.id !== action.id) return undefined;
      return { ...fresh(queue.slice(1), action.kind === "skip" ? "skipped" : "put this on"), note: action.kind === "skip" ? { by, what: "skipped", at } : s.note };
    case "pause":
      if (!queue.length || s.paused) return undefined;
      return { ...s, at, pos: Math.max(0, action.pos), posAt: at, paused: true, note: { by, what: "paused it", at } };
    case "resume":
      if (!queue.length || !s.paused) return undefined;
      return { ...s, at, posAt: at, paused: false, note: { by, what: "played it", at } };
    case "seek":
      if (!queue.length) return undefined;
      return { ...s, at, pos: Math.max(0, action.pos), posAt: at, note: { by, what: "jumped", at } };
    case "off":
      return { at, on: false, queue: [], pos: 0, posAt: at, paused: false, note: { by, what: "turned YouTube off", at } };
  }
}

/** A state from someone's attribute, checked (it came from another computer). */
export function ytParse(raw: string | undefined): YtState | undefined {
  try {
    const v = JSON.parse(raw || "null") as Partial<YtState> | null;
    if (!v || typeof v.at !== "number" || !Number.isFinite(v.at)) return undefined;
    const queue = (Array.isArray(v.queue) ? v.queue : [])
      .filter((q): q is YtItem => Boolean(q) && typeof q.id === "string" && ID_RE.test(q.id))
      .slice(0, YT_QUEUE_MAX)
      .map((q) => ({ id: q.id, title: String(q.title ?? "").slice(0, 120), by: String(q.by ?? "").slice(0, 64) }));
    const num = (n: unknown, d: number) => (typeof n === "number" && Number.isFinite(n) ? n : d);
    const note = v.note && typeof v.note.by === "string" && typeof v.note.what === "string" ? { by: v.note.by.slice(0, 64), what: v.note.what.slice(0, 40), at: num(v.note.at, v.at) } : undefined;
    return { at: v.at, on: v.on === true && queue.length > 0, queue, pos: Math.max(0, num(v.pos, 0)), posAt: num(v.posAt, v.at), paused: v.paused === true, note };
  } catch {
    return undefined;
  }
}

/** A pasted link: its video, its playlist, or both. Undefined: not a YouTube link. */
export function ytLink(text: string): { video?: string; list?: string } | undefined {
  const raw = text.trim();
  if (ID_RE.test(raw)) return { video: raw };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return undefined;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  let video: string | undefined;
  if (host === "youtu.be") video = url.pathname.split("/")[1];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    const [, first, second] = url.pathname.split("/");
    video = first === "watch" ? (url.searchParams.get("v") ?? undefined) : ["shorts", "embed", "live", "v"].includes(first) ? second : undefined;
  } else return undefined;
  const list = url.searchParams.get("list") ?? undefined;
  const out = { video: video && ID_RE.test(video) ? video : undefined, list: list && LIST_RE.test(list) ? list : undefined };
  return out.video || out.list ? out : undefined;
}

/** A video's title (api/yt-title.ts). Undefined: gone, private, or not allowed outside YouTube. */
export async function ytTitle(id: string): Promise<string | undefined> {
  try {
    const r = await fetch(`/api/yt-title?id=${id}`);
    if (!r.ok) return undefined;
    const body = (await r.json()) as { title?: string };
    return body.title || "YouTube video";
  } catch {
    return "YouTube video";
  }
}

// ---- the YouTube player (the IFrame Player API) ----------------------------
/* eslint-disable @typescript-eslint/no-explicit-any */
export type YtPlayer = any;
let apiReady: Promise<any> | undefined;
/** YouTube's player script, loaded once. Resolves with window.YT. */
export function ytApi(): Promise<any> {
  const w = window as any;
  if (w.YT?.Player) return Promise.resolve(w.YT);
  apiReady ??= new Promise((done) => {
    const before = w.onYouTubeIframeAPIReady;
    w.onYouTubeIframeAPIReady = () => {
      before?.();
      done(w.YT);
    };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    document.head.append(s);
  });
  return apiReady;
}

/** A playlist's videos (up to max), read with a hidden player: no API key needed. */
export async function ytPlaylist(list: string, max = YT_QUEUE_MAX): Promise<string[]> {
  const YT = await ytApi();
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-9999px;top:0;width:200px;height:120px";
  const inner = document.createElement("div");
  host.append(inner);
  document.body.append(host);
  try {
    return await new Promise<string[]>((done) => {
      const stop = window.setTimeout(() => done([]), 10000);
      const player = new YT.Player(inner, {
        height: "120",
        width: "200",
        playerVars: { listType: "playlist", list, autoplay: 0 },
        events: {
          onReady: () => {
            // the list comes in once the player has cued it
            let tries = 0;
            const look = window.setInterval(() => {
              const ids = (player.getPlaylist?.() as string[] | null) ?? [];
              if (ids.length || ++tries > 20) {
                window.clearInterval(look);
                window.clearTimeout(stop);
                done(ids.filter((id) => ID_RE.test(id)).slice(0, max));
                player.destroy?.();
              }
            }, 250);
          },
          onError: () => {
            window.clearTimeout(stop);
            done([]);
          },
        },
      });
    });
  } finally {
    host.remove();
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ---- between the call (VoiceRoom) and the TV (SideTv) ----------------------
/** The newest YouTube state of the call you are in (channelKey "<server>/<channel>"). */
const [ytShared, setYtShared] = createSignal<(YtState & { channelKey: string }) | undefined>();
export { setYtShared, ytShared };
/** Someone pressed something on the TV: the call makes the next state and tells everyone. */
const [ytAsk, setYtAsk] = createSignal<{ channelKey: string; action: YtAction; n: number } | undefined>();
export { ytAsk };
let askN = 0;
export const askYt = (channelKey: string, action: YtAction) => setYtAsk({ channelKey, action, n: ++askN });

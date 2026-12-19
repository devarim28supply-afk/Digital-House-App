import type { LocalVideoTrack } from "livekit-client";

/**
 * Background blur on your own webcam (Kaalob): Off, Light, Medium or Strong,
 * picked from the gear on your own tile. The blur is done in this browser,
 * before the picture is sent, so everyone in the call sees it blurred. The
 * desktop app does the same in its own way (windows/runner/background_blur.cpp),
 * with the same person-cutout model (MediaPipe's selfie segmenter).
 *
 * The blur code (LiveKit's track processors with MediaPipe) is only loaded
 * the first time blur is turned on.
 */

export type BlurLevel = "" | "light" | "medium" | "strong";
export const BLUR_LEVELS: BlurLevel[] = ["", "light", "medium", "strong"];
/** kept in this browser for your next call */
export const BLUR_KEY = "dh_bg_blur";

const RADIUS: Record<Exclude<BlurLevel, "">, number> = { light: 6, medium: 14, strong: 30 };

export function keptBlur(): BlurLevel {
  try {
    const kept = localStorage.getItem(BLUR_KEY) ?? "";
    return (BLUR_LEVELS as string[]).includes(kept) ? (kept as BlurLevel) : "";
  } catch {
    return "";
  }
}

export function keepBlur(level: BlurLevel) {
  try {
    localStorage.setItem(BLUR_KEY, level);
  } catch {
    /* private window: for this visit only */
  }
}

/** Whether this browser can blur a webcam (the same test LiveKit's processor makes). */
export function blurSupported(): boolean {
  if (typeof window === "undefined") return false;
  const modern = typeof MediaStreamTrackGenerator !== "undefined" && typeof MediaStreamTrackProcessor !== "undefined";
  const fallback = typeof HTMLCanvasElement !== "undefined" && typeof VideoFrame !== "undefined" && "captureStream" in HTMLCanvasElement.prototype;
  if (!modern && !fallback) return false;
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") return false;
  try {
    return Boolean(document.createElement("canvas").getContext("webgl2"));
  } catch {
    return false;
  }
}

declare const MediaStreamTrackGenerator: unknown;
declare const MediaStreamTrackProcessor: unknown;

const PROCESSOR_NAME = "background-processor";
/** the blur each camera track has now (0 = none) */
const applied = new WeakMap<LocalVideoTrack, number>();
/** one change at a time: turning blur on, off, and on again quickly must end where the last pick says */
let queue: Promise<void> = Promise.resolve();

/** Puts the blur picked on your camera track (or takes it off). Safe to call again with the same pick. */
export function applyBlur(track: LocalVideoTrack | undefined, level: BlurLevel): Promise<void> {
  const run = async () => {
    if (!track) return;
    const radius = level ? RADIUS[level] : 0;
    const now = applied.get(track) ?? 0;
    const processor = track.getProcessor();
    if (radius === now && (radius === 0 || processor?.name === PROCESSOR_NAME)) return;
    if (!radius) {
      if (processor?.name === PROCESSOR_NAME) await track.stopProcessor();
      applied.set(track, 0);
      return;
    }
    const { BackgroundProcessor } = await import("@livekit/track-processors");
    if (processor?.name === PROCESSOR_NAME && "switchTo" in processor) {
      await (processor as unknown as { switchTo: (o: { mode: "background-blur"; blurRadius: number }) => Promise<void> }).switchTo({ mode: "background-blur", blurRadius: radius });
    } else {
      await track.setProcessor(BackgroundProcessor({ mode: "background-blur", blurRadius: radius }, PROCESSOR_NAME));
    }
    applied.set(track, radius);
  };
  queue = queue.then(run).catch((err) => console.warn("background blur:", err));
  return queue;
}

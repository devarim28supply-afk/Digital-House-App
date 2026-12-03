import { Show, onCleanup } from "solid-js";

import { type Channel, spaceUrl } from "../data/store";
import { auth } from "../firebase";

/**
 * Virtual Space (store.ts VIRTUAL_SPACE_TILE): CamDisplay's backrooms2 fills
 * the tile. It is another site, so it can't read our login: when it loads it
 * asks ("vs-ready") and we answer with a LiveKit pass from api/dh-token.ts
 * (space: true), which only Digital House members get, named with their
 * cozycave name. No videochat here: the space has its own webcam faces.
 */
export function SpacePane(props: {
  serverId: string;
  channel: Channel;
  /** no Videochat/Room switch for this tile */
  onToggle?: (t: undefined) => void;
}) {
  props.onToggle?.(undefined);
  // phones get no 3D (cozycave is phone-first: bottom tabs, no 3D rooms)
  const phone = window.matchMedia("(max-width:600px)").matches;
  const url = phone ? "" : spaceUrl();
  const origin = url ? new URL(url).origin : "";
  let frame: HTMLIFrameElement | undefined;

  async function pass() {
    const idToken = await auth.currentUser?.getIdToken();
    if (!idToken) throw new Error("Log in first");
    const res = await fetch("/api/dh-token", {
      method: "POST",
      headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ serverId: props.serverId, channelId: props.channel.id, space: true }),
    });
    const body = (await res.json().catch(() => ({}))) as { url?: string; token?: string; error?: string };
    if (!res.ok || !body.url || !body.token) throw new Error(body.error || "Could not get into Virtual Space");
    return { url: body.url, token: body.token };
  }

  const onMessage = async (e: MessageEvent) => {
    if (!frame || e.source !== frame.contentWindow || e.origin !== origin) return;
    if ((e.data as { type?: string })?.type !== "vs-ready") return;
    try {
      frame.contentWindow?.postMessage({ type: "vs-pass", ...(await pass()) }, origin);
    } catch (err) {
      frame.contentWindow?.postMessage({ type: "vs-error", error: (err as Error).message }, origin);
    }
  };
  window.addEventListener("message", onMessage);
  onCleanup(() => window.removeEventListener("message", onMessage));

  return (
    <div class="room-pane">
      <div class="pane-layer room-layer">
        <Show
          when={url}
          fallback={
            <div class="room-blocked">
              <p>
                <b>{props.channel.name}</b> {phone ? "needs a computer: open it on a PC or in the desktop app." : "is not available here."}
              </p>
            </div>
          }
        >
          <iframe
            ref={frame}
            src={url}
            title={props.channel.name}
            allow="camera; microphone; fullscreen; autoplay; pointer-lock; display-capture"
          />
        </Show>
      </div>
    </div>
  );
}

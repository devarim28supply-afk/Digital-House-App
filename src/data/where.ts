import { createSignal } from "solid-js";

/**
 * Where you are in the app, for the Online list: the call you joined and
 * the room you are looking at (a tile's Room view). The Shell turns these
 * into your presence's "where".
 */
const [inCall, setInCall] = createSignal<string | undefined>();
const [inRoom, setInRoom] = createSignal<string | undefined>();

export { inCall, inRoom, setInCall, setInRoom };

/** Where you are streaming right now (stream mode), for your presence. */
const [streamingIn, setStreamingIn] = createSignal<{ serverId: string; channelId: string; team?: string } | undefined>();
export { setStreamingIn, streamingIn };

/** A LIVE tile was clicked: show this person's stream big once the call is up. */
const [watchRequest, setWatchRequest] = createSignal<string | undefined>();
export { setWatchRequest, watchRequest };

/** You own the open call's server, or you are an admin: the call shows its Remove button. */
const [canRemoveFromCall, setCanRemoveFromCall] = createSignal(false);
export { canRemoveFromCall, setCanRemoveFromCall };

/**
 * Living Room's 3D TV has its own remote (backlight color/opacity, room
 * light on/off) - LivingRoomBroadcast.tsx sets `tvRemoteAvailable` while
 * it's mounted, and owns `tvRemoteOpen`'s actual panel. A plain shared
 * signal (same pattern as inCall/streamingIn above) instead of prop-
 * drilling through RoomPane.tsx, which this needs to reach through
 * without touching.
 */
const [tvRemoteAvailable, setTvRemoteAvailable] = createSignal(false);
const [tvRemoteOpen, setTvRemoteOpen] = createSignal(false);
export { tvRemoteAvailable, setTvRemoteAvailable, tvRemoteOpen, setTvRemoteOpen };

/**
 * Where the TV's bottom edge actually lands on screen, as a fraction (0
 * top, 1 bottom) of the 3D panel's own height - projected live from the
 * locked camera in LivingRoomBroadcast.tsx, recomputed on every resize.
 * VoiceRoom.tsx's broadcastPlan() reads this to park the webcam row right
 * below that edge instead of a fixed pixel offset tuned for one window
 * size, which could drift the row up into the screen on another.
 */
const [livingRoomTvBottom, setLivingRoomTvBottom] = createSignal(0.62);
export { livingRoomTvBottom, setLivingRoomTvBottom };
/** the TV's right edge as a fraction of the panel's width (0 to 1), projected the same way; the "TV on the left" layout reads it */
const [livingRoomTvRight, setLivingRoomTvRight] = createSignal(0.76);
export { livingRoomTvRight, setLivingRoomTvRight };

export function whereNow() {
  const room = inRoom();
  if (room) return `In ${room}`;
  const call = inCall();
  if (call) return `Videochat · ${call}`;
  return "";
}

/**
 * Spectate (Kaalob 2026-12-09): joining a videochat asks "Join videochat" or
 * "Spectate". The Shell sets `joinAsSpectator` before the call starts; the
 * call reads it when it asks for its pass and clears it on "Switch to
 * videochat". The call writes who is watching (`callWatchers`, uids, you
 * included) so the Shell's top bar can show their faces, centered.
 */
const [joinAsSpectator, setJoinAsSpectator] = createSignal(false);
export { joinAsSpectator, setJoinAsSpectator };
const [callWatchers, setCallWatchers] = createSignal<string[]>([]);
export { callWatchers, setCallWatchers };
/** The participant attribute a spectator carries (set in their pass, removed on Switch to videochat). */
export const SPECTATE_ATTR = "spectate";

import { bindCallControls, deafened, toggleMicrophone } from "../data/callControls";
import "../data/mouseAway";
import { DeveloperBadge } from "./DeveloperBadge";
import { For, type JSX, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";

import {
  ConnectionQuality,
  DisconnectReason,
  type LocalParticipant,
  type LocalTrackPublication,
  type LocalVideoTrack,
  type Participant,
  type RemoteTrack,
  Room,
  RoomEvent,
  Track,
  type TrackPublication,
  type TrackPublishOptions,
  type VideoCaptureOptions,
  VideoPresets,
} from "livekit-client";

import { type SeatControl, startSeats } from "../data/seats";
import { displayName, isNodeLounge, type Channel, type Profile } from "../data/store";
import { FEATURED_PICTURE, callLook, setCallLook } from "../data/callLook";
import { setCallFaces } from "../data/callFaces";
import { userPrefs } from "../data/prefs";
import { setTvObs, setTvObsBusy, setTvObsCall, setTvShared, tvObsAsk, tvSharedAsk } from "../data/tvObs";
import { type YtState, setYtShared, ytApply, ytAsk, ytParse } from "../data/youtube";
import { audit } from "../data/audit";
import { SPECTATE_ATTR, canRemoveFromCall, joinAsSpectator, livingRoomTvBottom, livingRoomTvRight, setCallWatchers, setInCall, setJoinAsSpectator, setStreamingIn, setWatchRequest, watchRequest } from "../data/where";
import { auth } from "../firebase";
import { Modal } from "./Modal";
import { GoLiveDialog, type GoLivePick, goLiveBitrate, goLiveSize } from "./GoLive";
import {
  CURTAIN_ATTR,
  CURTAIN_COLORS,
  CURTAIN_COLOR_ATTR,
  CURTAIN_COLOR_KEY,
  Curtains,
  DRESS_ATTRS,
  LIFT_ATTR,
  NEIGHBOR_ATTR,
  NEIGHBOR_LOOKS,
  NeighborFront,
  TILT_ATTR,
  type TileDress,
  TileDressGear,
  neighborCamStyle,
} from "./TileDress";
import { cameraOffStyle, faceStyle, faceText } from "./Shell";
import { type PipSpot, type ShareView, broadcastPlan, deskPlan, livingPhonePlan, livingSidePlan, phonePlan, phoneSharePlaces, pipSpotAt, shareSwipeTarget } from "./phoneCallLayout";
import { LivingRoomBroadcast } from "./LivingRoomBroadcast";
import { REACT_TOPIC, type ReactBoard, ReactionLayer, createReactBoard, packReaction, unpackReaction } from "./Reactions";
import { type BlurLevel, applyBlur, blurSupported, keepBlur, keptBlur } from "../data/backgroundBlur";
import { STREAM_COLOR_ATTR, STREAM_COLOR_KEY, STREAM_PALETTE, streamColors, streamHex } from "../data/streamColors";
import "./call-status.css";
import "./call-look.css";
import { setSidebarsLocked, sidebarsLocked } from "../data/sidebarLock";

/** Why a call ended that must NOT be answered by joining again: you chose it, or someone else did. */
const NO_REJOIN = new Set<DisconnectReason>([
  DisconnectReason.CLIENT_INITIATED,
  DisconnectReason.DUPLICATE_IDENTITY,
  DisconnectReason.PARTICIPANT_REMOVED,
  DisconnectReason.ROOM_DELETED,
  DisconnectReason.USER_REJECTED,
]);

/** A pass for this channel's LiveKit room, checked against Firestore. */
export async function fetchPass(serverId: string, channelId: string, wall = false, spectate = false) {
  const idToken = await auth.currentUser?.getIdToken();
  if (!idToken) throw new Error("Log in first.");
  const res = await fetch("/api/dh-token", {
    method: "POST",
    headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ serverId, channelId, wall, ...(spectate ? { spectate: true } : {}) }),
  });
  const body = (await res.json().catch(() => ({}))) as { url?: string; token?: string; error?: string };
  if (!res.ok || !body.url || !body.token) throw new Error(body.error || "Could not join the call.");
  return { url: body.url, token: body.token };
}

/** Disconnect one person from this channel's call (the server's owner and admins; the server checks). */
export async function removeFromCall(serverId: string, channelId: string, identity: string) {
  const idToken = await auth.currentUser?.getIdToken();
  if (!idToken) throw new Error("Log in first.");
  const res = await fetch("/api/dh-remove", {
    method: "POST",
    headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ serverId, channelId, identity }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || "Could not remove them.");
  }
}

/** How long a camera start or stop may take before the button stops waiting. */
const CAMERA_TIMEOUT_MS = 10_000;

type TileInfo = {
  key: string;
  participant: Participant;
  publication?: TrackPublication;
  screen: boolean;
  /** the sharer's 2nd screen */
  second?: boolean;
  /** OBS, shared as a screen */
  obs?: boolean;
  /** the Stream menu: a second webcam, shown as its own screen */
  streamCam?: boolean;
};

// A 2nd shared screen rides its own named track: LiveKit keeps one
// "screen share" per person, so this one is published beside it.
const SECOND_SCREEN = "screen-2";
// OBS shared as a screen (the Share screen menu): OBS's Virtual Camera on its
// own named track, shown as a screen share like the two above.
const OBS_SCREEN = "screen-obs";
// OBS on the sidebar TV (data/tvObs.ts): the same Virtual Camera, on another
// named track. Not a screen share and not a tile: the sidebar TV shows it.
// The sound that goes with screen 2 and with OBS shared as a screen. The
// call plays these like any other sound in it.
const SECOND_SCREEN_AUDIO = "screen-2-audio";
const OBS_SCREEN_AUDIO = "screen-obs-audio";
const TV_OBS = "tv-obs";
// Its sound, when the person adds one. The sidebar TV plays it (with its own
// speaker button), so the call does not play it the way it plays voices.
const TV_OBS_AUDIO = "tv-obs-audio";
// The Stream menu. A second webcam, shown on the primary webcam tile. Not a screen share.
const STREAM_CAM = "webcam-2";
// Stream mode (Kaalob): still a screen share, but it rides on the sharer's
// own tile as a small picture instead of a tile of its own.
const STREAM = "stream";
const STREAM_AUDIO = "stream-audio";
// While gaming, the PC and the upload are stretched (Kaalob's webcam got slow).
// The webcam keeps its frame rate (signing needs smooth motion more than
// sharpness) and goes first; the stream gives way.
const CAMERA_PUBLISH: TrackPublishOptions = {
  degradationPreference: "maintain-framerate",
  // 1 Mbps is plenty for signing; a home upload (Kaalob's measured ~2 Mbps
  // while streaming) cannot carry much more next to a stream
  videoEncoding: { maxBitrate: 1_000_000, maxFramerate: 30, priority: "high" },
};
// LiveKit's default camera is an exact 1280×720. Held upright, a phone's
// sensor is 9:16, the same shape as the tall tile - an ideal size was
// ignored and the camera stayed wide, so exact aspect is required and
// crop-and-scale reaches it from the sensor. Turned on its side, the same
// phone is a 16:9 tile, like a desktop's - phoneLandscape() tracks which
// way it is held right now (screen.orientation, where it exists), and
// every request below targets whichever shape that is, not always 9:16.
const PHONE_ASPECT = 9 / 16;
const PHONE_ASPECT_WIDE = 16 / 9;
function phoneLandscape(): boolean {
  if (typeof screen !== "undefined" && screen.orientation?.type) {
    return screen.orientation.type.startsWith("landscape");
  }
  if (typeof window === "undefined") return false;
  return window.innerWidth > window.innerHeight;
}
function phoneAspect(): number {
  return phoneLandscape() ? PHONE_ASPECT_WIDE : PHONE_ASPECT;
}
// iPhone and iPad Safari read the requested shape against the camera's own wide sensor and then turn the
// picture the way the phone is held (a diagnostics run on a real iPhone: asking for tall 9:16 upright gave a
// wide 16:9 picture). So there the shape is always asked for as WIDE, and the phone hands back tall when held
// upright and wide when held sideways, and keeps doing so as it turns.
const IS_IOS =
  typeof navigator !== "undefined" &&
  (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
// A phone or a tablet has two cameras: the front one (facing you) and the back one. The Flip
// button under the videochat picks which one your webcam is (Kaalob). Kept for this visit.
const [camFacing, setCamFacing] = createSignal<"user" | "environment">("user");
/** The camera request with the picked side added, on a touch device; a computer's is left as it is. */
const facingCapture = (capture: VideoCaptureOptions | undefined): VideoCaptureOptions | undefined =>
  COARSE_POINTER ? ({ ...(capture ?? {}), facingMode: camFacing() } as VideoCaptureOptions) : capture;

function phoneCameraCapture(loose = false): VideoCaptureOptions | undefined {
  if (typeof window === "undefined" || !COARSE_POINTER) return undefined;
  if (Math.min(window.innerWidth, window.innerHeight) >= PHONE_SHORT) return undefined;
  if (IS_IOS) {
    return {
      aspectRatio: loose ? { ideal: PHONE_ASPECT_WIDE } : { exact: PHONE_ASPECT_WIDE },
      resizeMode: "crop-and-scale",
      resolution: {
        width: { ideal: 1280 } as unknown as number,
        height: { ideal: 720 } as unknown as number,
        frameRate: { ideal: 30, max: 30 } as unknown as number,
      },
    } as VideoCaptureOptions;
  }
  const wide = phoneLandscape();
  const short = 720;
  const long = 1280;
  return {
    aspectRatio: loose ? { ideal: phoneAspect() } : { exact: phoneAspect() },
    resizeMode: "crop-and-scale",
    resolution: {
      width: { ideal: wide ? long : short } as unknown as number,
      height: { ideal: wide ? short : long } as unknown as number,
      frameRate: { ideal: 30, max: 30 } as unknown as number,
    },
  } as VideoCaptureOptions;
}
const STREAM_CAM_PUBLISH: TrackPublishOptions = {
  name: STREAM_CAM,
  source: Track.Source.Unknown,
  simulcast: false,
  degradationPreference: "maintain-framerate",
  videoEncoding: { maxBitrate: 700_000, maxFramerate: 30, priority: "low" },
};
// Stream mode is one capture. A small copy goes with it for the LIVE tile previews.
const STREAM_SIZE = { width: 1280, height: 720, maxBitrate: 2_000_000, layers: [VideoPresets.h360] };
// Attention (Kaalob, Deaf-first): your tile strobes white for everyone, 3 s.
const ATTENTION_TOPIC = "attention";
// A phone held sideways shows the Living Room edge to edge: the camera comes closer until the walls fill the panel.
const SIDEWAYS_ROOM_ZOOM = 1.1;
// ...and the room sits a little lower, so the top of the TV is not cut off by the screen edge.
const SIDEWAYS_ROOM_SHIFT = 0.06;
// Sideways, the Living Room has the TV big on the left and the faces in one column on the right (see livingSidePlan).
// Adding ?tvfloor=1 to the app address brings back the older layout with the faces on the floor under the TV.
const TV_SIDE = !(typeof location !== "undefined" && new URLSearchParams(location.search).has("tvfloor"));
const SIDE_ROOM = { zoom: 1.25, shiftDown: 0.17, shiftLeft: 0.11 };
// A phone is being turned: its picture is held still on every screen for a moment (see holdPicture).
const TURN_TOPIC = "dh-turn";
const TURN_HOLD_MS = 1400;
const TEAM_TOPIC = "dh-team";
/** The most streamers one team can have (Kaalob). */
const TEAM_MAX = 5;
const ATTENTION_MS = 3000;
type InsetCorner = "tl" | "tr" | "bl" | "br";
// the small picture's width, in % of its tile: from this big down to this small
const INSET_MAX = 30;
const INSET_MIN = 12;

// the call grid: gap between tiles, and the small Room view's width (of a tile)
const GAP = 10;
// A phone's short side. Desktop windows are not phones, even when narrow.
const PHONE_SHORT = 540;
const COARSE_POINTER = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
// Living Room (store.ts's LIVING_ROOM_TILE.roomKey): one fixed host - whoever
// joined the call first - permanently big, everyone else a small column,
// never the adaptive grid. Read off props.channel directly rather than a new
// prop, so this stays entirely inside VoiceRoom/phoneCallLayout.ts.
const LIVING_ROOM_ROOMKEY = "darkwood-living-room";
const BROADCAST_ROOMKEYS = new Set([LIVING_ROOM_ROOMKEY]);
const isBroadcastRoom = (roomKey?: string) => Boolean(roomKey && BROADCAST_ROOMKEYS.has(roomKey));
const SMALL_ROOM_VIEW = 0.4;
// double-click layout: this many small screens in the row under the big one
const SPOT_ROW_MAX = 4;

/** Where a Gestr room's live camera is watched from (store.roomCamOf). */
/** wide: spans the call like a shared screen; otherwise a normal tile. */
export type RoomViewSource = { tokenUrl: string; room: string; username: string; wide: boolean };

// The same shape the rooms give a name (their token servers check it).
const roomName = (raw: string) => raw.trim().replace(/\s+/g, "-").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32);

/**
 * Watch the 3D room's camera: a hidden, watch-only connection to the room's
 * own LiveKit media room, picking up its "roomcam" track. Someone standing in
 * the room streams it; with nobody there, there is no track and no Room view.
 */
// One watcher name per screen: two screens (or a quick rejoin) under the same
// name would knock each other out of the call.
const WATCH_TAG = Math.random().toString(36).slice(2, 8);

/**
 * The same watcher also picks up the webcams ("facecam") of the people
 * standing in the 3D room, so the videochat sees them too: onFace(name,
 * track) as they come and go (track undefined when gone).
 */
async function watchRoomCam(
  source: RoomViewSource,
  onTrack: (track: RemoteTrack | undefined) => void,
  onDropped: () => void,
  onFace: (name: string, track: RemoteTrack | undefined) => void,
) {
  const idToken = await auth.currentUser?.getIdToken();
  if (!idToken) return undefined;
  const params = new URLSearchParams({
    identity: `${roomName(source.username)}~peek-${WATCH_TAG}`,
    room: source.room,
    peek: "1",
  });
  const res = await fetch(`${source.tokenUrl}?${params}`, { headers: { Authorization: `Bearer ${idToken}` } });
  const body = (await res.json().catch(() => ({}))) as { url?: string; token?: string };
  if (!res.ok || !body.url || !body.token) return undefined;
  const watcher = new Room({ adaptiveStream: true });
  watcher
    .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub, participant) => {
      if (pub.trackName === "roomcam") onTrack(track);
      else if (pub.trackName === "facecam" && track.kind === Track.Kind.Video) onFace(participant.identity, track);
    })
    .on(RoomEvent.TrackUnsubscribed, (_track: RemoteTrack, pub, participant) => {
      if (pub.trackName === "roomcam") onTrack(undefined);
      else if (pub.trackName === "facecam") onFace(participant.identity, undefined);
    })
    .on(RoomEvent.ParticipantDisconnected, (participant) => onFace(participant.identity, undefined))
    .on(RoomEvent.Disconnected, () => {
      onTrack(undefined);
      onDropped();
    });
  await watcher.connect(body.url, body.token);
  return watcher;
}

/**
 * A voice/video channel. Join (or autoJoin, when the app opens it as your
 * call) connects; the mic and camera start off until you switch them on.
 */

type CamChoice = { id: string; label: string };

/** Windows lists one camera again as "Default - …" and "Communications - …". */
function bareCameraLabel(label: string) {
  return label.replace(/^(Default|Communications) - /i, "").trim();
}

/** The real webcams. The Default and Communications entries are the same cameras again. */
function listedCameras(devices: MediaDeviceInfo[]): CamChoice[] {
  return devices
    .filter((d) => d.kind === "videoinput" && d.deviceId !== "" && d.deviceId !== "default" && d.deviceId !== "communications")
    .map((d, i) => ({ id: d.deviceId, label: bareCameraLabel(d.label) || `Webcam ${i + 1}` }));
}

function savedStreamCam() {
  try {
    return localStorage.getItem("dh_webcam_2") || "";
  } catch {
    return "";
  }
}

function rememberStreamCam(id: string) {
  try {
    localStorage.setItem("dh_webcam_2", id);
  } catch {
    /* private mode */
  }
}

/** The webcam the browser calls Default. That one stays the primary camera. */
function primaryCameraId(devices: MediaDeviceInfo[]) {
  const fallback = devices.find((d) => d.kind === "videoinput" && d.deviceId === "default");
  const bare = bareCameraLabel(fallback?.label ?? "");
  const real = devices.find(
    (d) =>
      d.kind === "videoinput" &&
      d.deviceId !== "" &&
      d.deviceId !== "default" &&
      d.deviceId !== "communications" &&
      bare !== "" &&
      bareCameraLabel(d.label) === bare,
  );
  return real?.deviceId ?? "";
}

/** OBS went on without sound: how to give it sound, once. */
const OBS_NO_SOUND =
  'OBS is on, without sound: no "CABLE Output" sound device was found on this computer. To send OBS\'s sound too, install the free VB-CABLE (vb-audio.com/Cable) once, then in OBS open Settings > Audio > Advanced and set Monitoring Device to "CABLE Input". In Edit > Advanced Audio Properties, set your source\'s Audio Monitoring to "Monitor and Output". Then press OBS again.';

function screenLabel(tile: { second?: boolean; obs?: boolean; streamCam?: boolean }) {
  if (tile.streamCam) return "stream";
  if (tile.obs) return "OBS";
  if (tile.second) return "2nd screen";
  return "screen";
}

export function VoiceRoom(props: {
  serverId: string;
  channel: Channel;
  uid: string;
  name: string;
  profiles: Map<string, Profile>;
  /** join straight away (the room wall) instead of waiting for Join */
  autoJoin?: boolean;
  /** told about the live call, so the wall can publish the room's camera */
  onRoom?: (room: Room | undefined) => void;
  /** replaces the Camera button (the wall asks the room for its camera) */
  camera?: { on: boolean; toggle: () => void };
  /**
   * The 3D room's live camera as a "Room view" screen in this call. Only the
   * tile's videochat in Darkwood Node passes it, never the wall in the room.
   */
  roomView?: RoomViewSource;
  /** the room's wall: room webcams from roomView, but never the Room view itself */
  noRoomViewTile?: boolean;
  /**
   * The wall in a 3D room: watch the call only (an invisible, watch-only
   * pass under its own name), no tile for yourself, no buttons.
   */
  viewOnly?: boolean;
  /** teamed-up streamers in this call (uids): one screen per team, rotating every 10 s */
  teams?: string[][];
  /** Disconnect: the app hangs up its one call (it keeps the call alive across channels) */
  onLeave?: () => void;
  /**
   * The tile's Darkwood Room: this call hands out its four desks (data/seats),
   * and the room page asks it to sit, stand, and turn the camera or the
   * screen share on and off (one camera and one share for both).
   */
  seats?: boolean;
}) {
  const [room, setRoom] = createSignal<Room | undefined>();
  // A Television channel (made with + Channel) is a Living Room in every way
  // here: the same big TV, the same row of webcams under it.
  const tvKey = () => (props.channel.tv ? LIVING_ROOM_ROOMKEY : props.channel.roomKey);
  const [roomCamTrack, setRoomCamTrack] = createSignal<RemoteTrack | undefined>();
  // A broadcast room's layout is fixed (broadcastPlan, below) - a screen share
  // would have nowhere defined to go in it, so it's off there.
  const noShare = () => isBroadcastRoom(tvKey());
  // Hide / show the Room view, remembered per tile.
  const hiddenKey = () => `dh_roomview_hidden_${props.channel.id}`;
  const readHidden = () => {
    try {
      return localStorage.getItem(hiddenKey()) === "1";
    } catch {
      return false;
    }
  };
  const [roomViewHidden, setRoomViewHidden] = createSignal(readHidden());
  createEffect(on(() => props.channel.id, () => setRoomViewHidden(readHidden()), { defer: true }));
  function hideRoomView(hide: boolean) {
    setRoomViewHidden(hide);
    try {
      localStorage.setItem(hiddenKey(), hide ? "1" : "0");
    } catch {
      /* private mode */
    }
  }
  // A phone call is only the people. The room itself is the Room button, so the
  // in-call room camera stays out of these layouts. A desktop window, even a
  // narrow one, is unchanged.
  const [box, setBox] = createSignal({ w: 0, h: 0 });
  const coarsePhone = () =>
    COARSE_POINTER && Math.min(window.innerWidth, window.innerHeight) < PHONE_SHORT;
  // Phone or not is read off the browser window, never off the call's own box: the phone
  // layout drops the call's padding, which made the box taller than PHONE_SHORT, which
  // switched back to the desktop layout, which made it shorter again. A tablet in landscape
  // (call box just under 540 tall) flipped a few times a second: the page blinked and the
  // videos, rebuilt each time, stayed black. box() is still read so this re-checks on resize.
  const phoneNow = () => {
    box();
    return coarsePhone();
  };
  const showingRoomView = () =>
    Boolean(roomCamTrack()) && !roomViewHidden() && !props.noRoomViewTile && !phoneNow();
  let roomCamWatcher: Room | undefined;
  // Webcams of the people standing in the 3D room (their name -> video).
  const [roomFaces, setRoomFaces] = createSignal(new Map<string, RemoteTrack>());
  function setRoomFace(name: string, track: RemoteTrack | undefined) {
    setRoomFaces((prev) => {
      const next = new Map(prev);
      if (track) next.set(name, track);
      else next.delete(name);
      return next;
    });
  }
  // A room name is a member username: show their profile name.
  const roomFaceName = (name: string) => {
    for (const p of props.profiles.values()) if (roomName(p.username || "") === name) return displayName(p);
    return name;
  };
  const roomFaceColor = (name: string) => {
    for (const p of props.profiles.values()) if (roomName(p.username || "") === name) return p.color;
    return "#404040";
  };
  // Someone in the call AND in the room is one person: one tile, showing the
  // webcam from the room when their call camera is off. Room names may carry
  // "-ghost"; call identities are uids.
  const baseName = (name: string) => name.replace(/-ghost$/, "");
  const usernameOf = (identity: string) => roomName(props.profiles.get(identity)?.username || "");
  const callNames = () => {
    version();
    const names = new Set<string>();
    const current = room();
    if (!current) return names;
    for (const p of [current.localParticipant, ...current.remoteParticipants.values()]) {
      const name = usernameOf(p.identity);
      if (name) names.add(name);
    }
    return names;
  };
  const roomFaceOf = (identity: string) => {
    const name = usernameOf(identity);
    if (!name) return undefined;
    for (const [face, track] of roomFaces()) if (baseName(face) === name) return track;
    return undefined;
  };
  // people in the room who are not in the call: their own tiles
  const loneRoomFaces = () => [...roomFaces().entries()].filter(([face]) => !callNames().has(baseName(face)));
  const [joining, setJoining] = createSignal(false);
  /** Spectate: you watch, no tile, no mic or camera; your face shows in the top bar (where.ts) */
  const [watching, setWatching] = createSignal(!props.viewOnly && joinAsSpectator());
  /** a spectator: marked in their pass, or you while you watch */
  const isWatcher = (p: Participant) => (p.isLocal && !props.viewOnly ? watching() : p.attributes[SPECTATE_ATTR] === "1");
  /** "Name is watching", for a few seconds */
  const [watchToast, setWatchToast] = createSignal<{ uid: string; name: string } | undefined>();
  let watchToastTimer = 0;
  /** what the call is doing when it is not simply fine: shown as a chip in words and colour */
  const [conn, setConn] = createSignal<"" | "connecting" | "reconnecting" | "weak">("");
  /** the browser (iPhone Safari) is holding call sound back until a tap */
  const [audioBlocked, setAudioBlocked] = createSignal(false);
  /** mic and camera as they were when the call dropped, so the rejoin puts them back */
  let resume: { cam: boolean; mic: boolean } | undefined;
  let rejoinTimer = 0;
  const statusChip = () => (
    <Show when={conn() || audioBlocked()}>
      <div class="call-chip" classList={{ bad: conn() === "weak" || conn() === "reconnecting" }} role="status" aria-live="polite">
        <Show when={conn()}>
          <span class="call-chip-dot" aria-hidden="true" />
          <span>
            {conn() === "connecting"
              ? "Connecting…"
              : conn() === "reconnecting"
                ? "Connection lost. Reconnecting…"
                : "Weak connection. Video may freeze."}
          </span>
        </Show>
        <Show when={audioBlocked()}>
          <button
            type="button"
            onClick={() => {
              void room()
                ?.startAudio()
                .then(() => setAudioBlocked(false))
                .catch(() => {});
            }}
          >
            Tap to turn on sound
          </button>
        </Show>
      </div>
    </Show>
  );
  const [error, setError] = createSignal("");
  const [version, setVersion] = createSignal(0);
  const [speaking, setSpeaking] = createSignal(new Set<string>());
  // Whose picture is held still because their phone is turning. Turning a phone makes the camera hand over
  // frames of the new shape before the stream has caught up, and for a moment the picture looks stretched
  // or squashed. The last good frame stays on screen instead, on every screen, then the picture carries on.
  const [held, setHeld] = createSignal(new Set<string>());
  const holdTimers = new Map<string, number>();
  function holdPicture(identity: string) {
    window.clearTimeout(holdTimers.get(identity));
    setHeld((prev) => new Set(prev).add(identity));
    holdTimers.set(
      identity,
      window.setTimeout(() => {
        holdTimers.delete(identity);
        setHeld((prev) => {
          const next = new Set(prev);
          next.delete(identity);
          return next;
        });
      }, TURN_HOLD_MS),
    );
  }
  onCleanup(() => holdTimers.forEach((t) => window.clearTimeout(t)));
  const bump = () => setVersion((v) => v + 1);
  // Curtains and blinds being dragged change many times a second. They have their own count, so
  // only the curtains and the blinds are drawn again: counting them as a change to the call drew
  // every tile again from nothing each time, and the whole call blinked (Kaalob).
  const [dressVersion, setDressVersion] = createSignal(0);
  const audioHost = document.createElement("div");
  audioHost.hidden = true;
  document.body.appendChild(audioHost);

  createEffect(() => props.onRoom?.(room()));
  createEffect(() => {
    const current = room();
    // a spectator's mic stays off: the sidebar's mic button is not tied to this call while watching
    if (current && !props.viewOnly && !watching()) onCleanup(bindCallControls(current));
  });
  // On a phone the call's buttons (header and control row) slide away when nobody touches the screen for
  // 5 seconds, and slide back in on any touch. The CSS only acts when the phone is held sideways.
  createEffect(() => {
    if (!room() || props.viewOnly || !COARSE_POINTER) return;
    const root = document.documentElement;
    let timer = 0;
    const hide = () => {
      // a menu or dialog is open: keep the buttons and look again in 5 seconds
      if (document.querySelector(".dock-menu, .modal")) {
        timer = window.setTimeout(hide, 5000);
        return;
      }
      root.dataset.chrome = "hidden";
    };
    const show = () => {
      root.dataset.chrome = "shown";
      window.clearTimeout(timer);
      timer = window.setTimeout(hide, 5000);
    };
    root.dataset.callAuto = "1";
    show();
    document.addEventListener("pointerdown", show, true);
    document.addEventListener("keydown", show, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", show, true);
      document.removeEventListener("keydown", show, true);
      window.clearTimeout(timer);
      delete root.dataset.callAuto;
      delete root.dataset.chrome;
    });
  });
  // ?camdebug=1 on the app address: a text overlay with what this phone's camera is really doing
  createEffect(() => {
    if (!room() || props.viewOnly || !new URLSearchParams(location.search).has("camdebug")) return;
    const box = document.createElement("pre");
    box.style.cssText =
      "position:fixed;left:0;right:0;top:0;z-index:99999;margin:0;padding:max(6px,env(safe-area-inset-top)) 8px 6px;background:rgba(0,0,0,.88);color:#4ade80;font:10px/1.35 ui-monospace,Menlo,monospace;white-space:pre-wrap;pointer-events:none";
    document.body.appendChild(box);
    const tick = () => {
      const media = room()?.localParticipant.getTrackPublication(Track.Source.Camera)?.track?.mediaStreamTrack;
      const st = media?.getSettings();
      box.textContent = [
        `held: ${screen.orientation?.type ?? "unknown"} -> ${phoneLandscape() ? "sideways" : "upright"}; window ${window.innerWidth}x${window.innerHeight}`,
        media
          ? `camera now: ${st?.width}x${st?.height} aspect ${st?.aspectRatio?.toFixed?.(3)} resizeMode ${(st as { resizeMode?: string })?.resizeMode} facing ${st?.facingMode}`
          : "camera now: off",
        `asked: ${media ? JSON.stringify(media.getConstraints()) : "-"}`,
      ].join("\n");
    };
    tick();
    const timer = window.setInterval(tick, 600);
    onCleanup(() => {
      window.clearInterval(timer);
      box.remove();
    });
  });
  // The wall watches without LiveKit's data saver (see join), so it would download every video even
  // while its page is hidden. Hidden: other people's video is not downloaded until the page is back.
  createEffect(() => {
    const r = room();
    if (!r || !props.viewOnly) return;
    const paused = new Set<string>();
    const check = () => {
      const away = document.hidden;
      for (const p of r.remoteParticipants.values()) {
        for (const pub of p.videoTrackPublications.values()) {
          if (away && pub.isSubscribed) {
            paused.add(pub.trackSid);
            pub.setSubscribed(false);
          } else if (!away && paused.has(pub.trackSid)) pub.setSubscribed(true);
        }
      }
      if (!away) paused.clear();
    };
    const timer = window.setInterval(check, 2000);
    document.addEventListener("visibilitychange", check);
    onCleanup(() => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    });
  });
  // A phone screen that dims or locks mid-call stops the camera: keep it awake while the call is up,
  // and ask again when the page comes back to the front (the browser lets go of it in the background).
  createEffect(() => {
    if (!room() || props.viewOnly) return;
    let lock: WakeLockSentinel | undefined;
    const grab = async () => {
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      try {
        lock = await navigator.wakeLock?.request("screen");
      } catch {
        /* not allowed here (low battery, old browser): the call still works */
      }
    };
    const onVisible = () => void grab();
    void grab();
    document.addEventListener("visibilitychange", onVisible);
    onCleanup(() => {
      document.removeEventListener("visibilitychange", onVisible);
      void lock?.release().catch(() => {});
    });
  });
  createEffect(() => {
    const muted = deafened();
    audioHost.querySelectorAll<HTMLMediaElement>("audio,video").forEach(element => { element.muted = muted; });
  });


  // In a call: the Online list says so ("Videochat · <channel>").
  createEffect(() => {
    if (!room()) return;
    setInCall(props.channel.name);
    onCleanup(() => setInCall(undefined));
  });

  // Bumped on every hang-up: a join still connecting when you hang up (or
  // switch away) sees it changed and drops its connection instead of keeping it.
  let joinGen = 0;
  let joinTries = 0;
  function leave() {
    joinGen++;
    window.clearTimeout(rejoinTimer);
    setConn("");
    setAudioBlocked(false);
    const current = room();
    setRoom(undefined);
    current?.disconnect();
    audioHost.replaceChildren();
    setSpeaking(new Set<string>());
    const watcher = roomCamWatcher;
    roomCamWatcher = undefined;
    watcher?.disconnect();
    setRoomCamTrack(undefined);
    secondScreen?.track?.stop();
    secondScreen = undefined;
    setSecondOn(false);
    secondScreenAudio?.track?.stop();
    secondScreenAudio = undefined;
    obsScreen?.track?.stop();
    obsScreen = undefined;
    obsScreenAudio?.track?.stop();
    obsScreenAudio = undefined;
    setObsOn(false);
    tvObsPub?.track?.stop();
    tvObsPub = undefined;
    tvObsAudioPub?.track?.stop();
    tvObsAudioPub = undefined;
    streamCamGen++;
    const streamCam = streamCamPub;
    streamCamPub = undefined;
    streamCam?.track?.stop();
    setStreamCamOn(false);
    setStreamCamBusy(false);
    setStreamMenu(false);
    for (const pub of streamPubs) pub.track?.stop();
    streamPubs = [];
    setStreamOn(false);
    setStreamingIn(undefined);
    setRoomFaces(new Map<string, RemoteTrack>());
    seatControl?.stop();
    seatControl = undefined;
  }

  // Leaving the channel (or switching away) hangs up.
  createEffect(on(() => [props.serverId, props.channel.id], () => leave(), { defer: true }));
  onCleanup(() => {
    leave();
    audioHost.remove();
  });

  // The Room view watcher for this call; reconnects while the call lasts.
  function startRoomView(call: Room) {
    const source = props.roomView;
    if (!source || room() !== call) return;
    const retry = () => window.setTimeout(() => startRoomView(call), 3000);
    watchRoomCam(
      source,
      setRoomCamTrack,
      () => {
        if (room() === call) retry();
      },
      setRoomFace,
    )
      .then((watcher) => {
        if (room() !== call) {
          void watcher?.disconnect();
          return;
        }
        if (!watcher) {
          retry();
          return;
        }
        roomCamWatcher = watcher;
      })
      .catch(() => {
        if (room() === call) retry();
      });
  }

  async function join() {
    if (joining() || room()) return;
    setError("");
    setJoining(true);
    if (!resume) setConn("connecting");
    const gen = joinGen;
    try {
      const pass = await fetchPass(props.serverId, props.channel.id, Boolean(props.viewOnly), watching());
      // LiveKit pauses a video it cannot see attached on the page, and the
      // picture goes black. The wall (viewOnly) is a page turned in 3D space.
      // H.264 for everything we send: Chrome hands it to the graphics card's own
      // video encoder (NVENC), so a game holding the GPU's 3D engine near 100%
      // no longer starves the webcam and the stream (Kaalob's slow webcam).
      const phoneCap = phoneCameraCapture();
      const next = new Room({
        adaptiveStream: !props.viewOnly,
        dynacast: true,
        publishDefaults: { videoCodec: "h264" },
        // Without this, LiveKit fills a missing size with exact 1280×720 (16:9).
        ...(phoneCap ? { videoCaptureDefaults: phoneCap } : {}),
      });
      next
        .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub) => {
          // the sidebar TV's OBS sound is the TV's to play (SideTv), not the call's
          if (track.kind === Track.Kind.Audio && pub.trackName !== TV_OBS_AUDIO) {
            const element = track.attach(); element.muted = deafened(); audioHost.appendChild(element);
          }
          bump();
        })
        .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
          track.detach().forEach((el) => el.remove());
          bump();
        })
        .on(RoomEvent.ActiveSpeakersChanged, (who: Participant[]) => setSpeaking(new Set(who.map((p) => p.identity))))
        .on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
          if (topic === REACT_TOPIC && participant) landReaction(participant.identity, payload);
          if (topic === ATTENTION_TOPIC && participant) flashTile(participant.identity);
          if (topic === TURN_TOPIC && participant) holdPicture(participant.identity);
        })
        .on(RoomEvent.Reconnecting, () => setConn("reconnecting"))
        .on(RoomEvent.Reconnected, () => {
          setConn("");
          void next.startAudio().catch(() => {});
        })
        .on(RoomEvent.ConnectionQualityChanged, (quality, who) => {
          if (!who.isLocal) return;
          setConn((c) =>
            c === "reconnecting" ? c : quality === ConnectionQuality.Poor || quality === ConnectionQuality.Lost ? "weak" : "",
          );
        })
        .on(RoomEvent.AudioPlaybackStatusChanged, () => setAudioBlocked(!next.canPlaybackAudio))
        .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
          if (room() !== next) return;
          // the connection was lost (a phone changing from Wi-Fi to mobile data, a tunnel):
          // join again by itself and put mic and camera back; a hang-up or a removal stays hung up
          const keep = { cam: camShown(), mic: micOn() };
          leave();
          if (reason !== undefined && NO_REJOIN.has(reason)) return;
          resume = keep;
          joinTries = 0;
          setConn("reconnecting");
          rejoinTimer = window.setTimeout(() => void join(), 1500);
        });
      for (const event of [
        RoomEvent.ParticipantConnected,
        RoomEvent.ParticipantDisconnected,
        RoomEvent.TrackMuted,
        RoomEvent.TrackUnmuted,
        RoomEvent.LocalTrackPublished,
        RoomEvent.LocalTrackUnpublished,
        RoomEvent.TrackPublished,
        RoomEvent.TrackUnpublished,
      ]) {
        next.on(event, bump);
      }
      next.on(RoomEvent.ParticipantAttributesChanged, (changed) => {
        if (Object.keys(changed).every((name) => DRESS_ATTRS.has(name))) setDressVersion((v) => v + 1);
        else bump();
      });
      await next.connect(pass.url, pass.token);
      // Settings > Voice & Video: the camera and microphone you picked. Told to
      // the call before anything is turned on, so the first use is that device.
      // A device that is gone (unplugged) is skipped: the call uses the default.
      const picked = userPrefs();
      if (picked.micDevice) await next.switchActiveDevice("audioinput", picked.micDevice).catch(() => {});
      if (picked.camDevice) await next.switchActiveDevice("videoinput", picked.camDevice).catch(() => {});
      if (gen !== joinGen) {
        // hung up (or switched away) while this was connecting
        await next.disconnect();
        return;
      }
      setRoom(next);
      joinTries = 0;
      setConn("");
      const back = resume;
      resume = undefined;
      // Node Lounge's featured background: offered until you answer (not when a dropped call comes back)
      if (!props.viewOnly && !back && isNodeLounge(props.channel) && !callLook().featured) setOfferFeatured(true);
      // iPhone Safari holds sound back until it has been asked inside the page
      void next.startAudio().catch(() => {});
      setAudioBlocked(!next.canPlaybackAudio);
      bump();
      if (props.seats) seatControl = startSeats(next);
      // In the call: also watch the 3D room's camera (the Room view).
      if (props.roomView) startRoomView(next);
      // Joining never turns the camera on: you stay on your private screen (the camera-off tile)
      // until you press Camera yourself. Only a call that dropped and rejoined puts it back, and
      // only if you had turned it on before the drop.
      if (!props.viewOnly && !camShown() && back?.cam) void toggleCam();
      if (!props.viewOnly && back?.mic) void next.localParticipant.setMicrophoneEnabled(true).catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join the call.");
      if (gen === joinGen && joinTries < 6) {
        joinTries += 1;
        rejoinTimer = window.setTimeout(() => void join(), 5000);
      } else {
        resume = undefined;
        setConn("");
      }
    } finally {
      setJoining(false);
    }
  }

  if (props.autoJoin) queueMicrotask(() => void join());

  // The Darkwood Room (this tile's Room side) asks this call to sit, stand,
  // and turn the camera or the share on or off.
  let seatControl: SeatControl | undefined;
  createEffect(() => {
    if (!props.seats) return;
    const fromRoom = (e: MessageEvent) => {
      if (e.origin !== location.origin || !room()) return;
      const frames = document.querySelectorAll<HTMLIFrameElement>(".room-layer iframe");
      if (![...frames].some((f) => f.contentWindow === e.source)) return;
      const type = (e.data as { type?: string } | null)?.type;
      if (type === "dh-seat-sit") seatControl?.sit(Number((e.data as { seat?: unknown }).seat));
      if (type === "dh-seat-stand") seatControl?.stand();
      if (type === "dh-camera") void toggleCam();
      if (type === "dh-share") void toggle("screen");
    };
    window.addEventListener("message", fromRoom);
    onCleanup(() => window.removeEventListener("message", fromRoom));
  });

  const local = () => {
    version();
    return room()?.localParticipant;
  };
  const micOn = () => Boolean(local()?.isMicrophoneEnabled);
  const camOn = () => Boolean(local()?.isCameraEnabled);
  const screenOn = () => Boolean(local()?.isScreenShareEnabled);
  let secondScreen: LocalTrackPublication | undefined;
  let secondScreenAudio: LocalTrackPublication | undefined;
  const [secondOn, setSecondOn] = createSignal(false);
  // OBS (Kaalob): one more shared screen, beside screen 1 and 2. It is a
  // screen share in every way (its own tile, the same layout and zoom); only
  // its picture comes from OBS's Virtual Camera instead of the browser's
  // screen picker. Nothing to do with Stream, which stays as it is.
  let obsScreen: LocalTrackPublication | undefined;
  let obsScreenAudio: LocalTrackPublication | undefined;
  const [obsOn, setObsOn] = createSignal(false);
  const sharedCount = () => (screenOn() ? 1 : 0) + (secondOn() ? 1 : 0) + (obsOn() ? 1 : 0);
  const [shareMenu, setShareMenu] = createSignal(false);
  // Go Live (ui/GoLive.tsx): the window the Share button's menu opens
  const [goLiveOpen, setGoLiveOpen] = createSignal(false);
  /** what each of your shares shows now ("screen", "window", "OBS Virtual Camera"), by slot */
  const [shareNames, setShareNames] = createSignal<Record<string, string>>({});
  // a click anywhere else closes the share menu
  createEffect(() => {
    if (!shareMenu()) return;
    const close = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.(".share-wrap")) setShareMenu(false);
    };
    window.addEventListener("pointerdown", close);
    onCleanup(() => window.removeEventListener("pointerdown", close));
  });

  async function stopObs() {
    const pub = obsScreen;
    const sound = obsScreenAudio;
    obsScreen = undefined;
    obsScreenAudio = undefined;
    setObsOn(false);
    for (const one of [pub, sound]) {
      if (one?.track) await room()?.localParticipant.unpublishTrack(one.track).catch(() => {});
      one?.track?.stop();
    }
    bump();
  }

  // ---- OBS's sound (Kaalob: sound in everything, the proper way) -----------
  // OBS's Virtual Camera is a picture only: OBS never puts sound in it. The
  // proper way streamers get OBS's sound into another app is a virtual audio
  // cable: OBS plays its sound into the cable ("CABLE Input", set once in OBS
  // as the Monitoring Device), and the other end ("CABLE Output") is a sound
  // input this page can open. So wherever OBS's picture goes, this opens that
  // input and sends it along: exactly what OBS plays, nothing else from the
  // computer, so nobody hears their own voice back. Nothing to press.
  /** OBS's sound from the virtual cable, or undefined when there is no cable on this computer. */
  async function openObsSound(): Promise<MediaStreamTrack | undefined> {
    try {
      const cable = (list: MediaDeviceInfo[]) =>
        list.find((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications" && /cable output|vb-audio virtual cable/i.test(d.label));
      let devices = await navigator.mediaDevices.enumerateDevices();
      // the browser hides sound device names until it has allowed a microphone once
      if (!devices.some((d) => d.kind === "audioinput" && d.label)) {
        const probe = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        probe.getTracks().forEach((track) => track.stop());
        devices = await navigator.mediaDevices.enumerateDevices();
      }
      const device = cable(devices);
      if (!device) return undefined;
      // a film's or a game's sound as it is: none of the voice clean-up a microphone gets
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: device.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
        video: false,
      });
      return stream.getAudioTracks()[0];
    } catch {
      return undefined;
    }
  }
  /** OBS's sound, sent under `name` beside its picture. Says how to set it up when the cable is not there. */
  async function publishObsSound(me: LocalParticipant, name: string) {
    const sound = await openObsSound();
    if (!sound) {
      setError(OBS_NO_SOUND);
      return undefined;
    }
    try {
      return await me.publishTrack(sound, { name, source: Track.Source.Unknown, dtx: false, forceStereo: true });
    } catch {
      sound.stop();
      return undefined;
    }
  }
  /** OBS's Virtual Camera among this computer's cameras, or undefined. */
  async function findObs() {
    const obs = (list: MediaDeviceInfo[]) => list.find((d) => d.kind === "videoinput" && d.deviceId && /\bobs\b/i.test(d.label));
    let devices = await navigator.mediaDevices.enumerateDevices();
    // the browser hides camera names until it has allowed a camera once
    if (!devices.some((d) => d.kind === "videoinput" && d.label)) {
      const probe = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      probe.getTracks().forEach((track) => track.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
    }
    return obs(devices);
  }
  // ---- the sidebar TV's channel, the same for everyone (Kaalob) ------------
  // Each person in the call carries the TV's current choice in their own
  // LiveKit attribute ("dh-tv": the channel, or off, and when it was chosen).
  // The newest one is what everyone's TV shows. Everyone copies the newest
  // into their own attribute, so it is still there when the person who chose
  // it leaves, and someone joining later gets it at once.
  const TV_ATTR = "dh-tv";
  type TvChoice = { name: string; url: string; off: boolean; at: number };
  const tvChoiceOf = (p: Participant): TvChoice | undefined => {
    try {
      const v = JSON.parse(p.attributes[TV_ATTR] || "null") as Partial<TvChoice> | null;
      if (!v || typeof v.at !== "number" || !Number.isFinite(v.at)) return undefined;
      if (v.off === true) return { name: "", url: "", off: true, at: v.at };
      if (typeof v.name !== "string" || typeof v.url !== "string" || !/^https:\/\//.test(v.url)) return undefined;
      return { name: v.name.slice(0, 120), url: v.url, off: false, at: v.at };
    } catch {
      return undefined;
    }
  };
  let tvNewest = 0; // when the choice everyone is on was made
  createEffect(() => {
    version();
    const current = room();
    if (!current || props.viewOnly) return;
    let newest: TvChoice | undefined;
    for (const p of [current.localParticipant, ...current.remoteParticipants.values()]) {
      const choice = tvChoiceOf(p);
      if (choice && (!newest || choice.at > newest.at)) newest = choice;
    }
    tvNewest = newest?.at ?? 0;
    setTvShared(newest ? { channelKey: `${props.serverId}/${props.channel.id}`, ...newest } : undefined);
    // carry it too, so it does not leave with the person who chose it
    if (newest && tvChoiceOf(current.localParticipant)?.at !== newest.at) {
      void current.localParticipant.setAttributes({ [TV_ATTR]: JSON.stringify(newest) }).catch(() => {});
    }
  });
  // a channel picked (or the TV turned off) on your TV: for everyone
  createEffect(
    on(
      tvSharedAsk,
      (ask) => {
        const me = room()?.localParticipant;
        if (!ask || !me || props.viewOnly || ask.channelKey !== `${props.serverId}/${props.channel.id}`) return;
        // newer than whatever is on now, even if this computer's clock runs behind someone else's
        const at = Math.max(Date.now(), tvNewest + 1);
        const choice: TvChoice = ask.pick ? { name: ask.pick.name, url: ask.pick.url, off: false, at } : { name: "", url: "", off: true, at };
        void me.setAttributes({ [TV_ATTR]: JSON.stringify(choice) }).catch(() => setError("The TV could not be changed for everyone. Try again."));
      },
      { defer: true },
    ),
  );
  onCleanup(() => setTvShared(undefined));

  // ---- YouTube on the sidebar TV (Kaalob 2026-12-09, data/youtube.ts) -------
  // The same way as the TV's channel: everyone carries the newest state in
  // their "dh-yt" attribute; the newest one is what every TV plays.
  const YT_ATTR = "dh-yt";
  let ytNewest: YtState | undefined;
  createEffect(() => {
    version();
    const current = room();
    if (!current || props.viewOnly) return;
    let newest: YtState | undefined;
    for (const p of [current.localParticipant, ...current.remoteParticipants.values()]) {
      const s = ytParse(p.attributes[YT_ATTR]);
      if (s && (!newest || s.at > newest.at)) newest = s;
    }
    if (ytNewest && (!newest || ytNewest.at > newest.at)) newest = ytNewest; // yours, still on its way
    ytNewest = newest;
    setYtShared(newest ? { channelKey: `${props.serverId}/${props.channel.id}`, ...newest } : undefined);
    if (newest && ytParse(current.localParticipant.attributes[YT_ATTR])?.at !== newest.at) {
      void current.localParticipant.setAttributes({ [YT_ATTR]: JSON.stringify(newest) }).catch(() => {});
    }
  });
  createEffect(
    on(
      ytAsk,
      (ask) => {
        const me = room()?.localParticipant;
        if (!ask || !me || props.viewOnly || ask.channelKey !== `${props.serverId}/${props.channel.id}`) return;
        const next = ytApply(ytNewest, ask.action, props.uid, Math.max(Date.now(), (ytNewest?.at ?? 0) + 1));
        if (!next) return;
        // shown at once here; everyone else gets it from the attribute
        ytNewest = next;
        setYtShared({ channelKey: ask.channelKey, ...next });
        void me.setAttributes({ [YT_ATTR]: JSON.stringify(next) }).catch(() => setError("YouTube could not be changed for everyone. Try again."));
      },
      { defer: true },
    ),
  );
  onCleanup(() => setYtShared(undefined));

  // ---- OBS on the sidebar TV (Kaalob) --------------------------------------
  // The TV's OBS button (SideTv) asks; this call publishes your OBS for
  // everyone in it, and tells the TV whose OBS is on (data/tvObs.ts).
  let tvObsPub: LocalTrackPublication | undefined;
  // its sound, sent with it automatically (openObsSound, above)
  let tvObsAudioPub: LocalTrackPublication | undefined;
  const callKey = () => `${props.serverId}/${props.channel.id}`;
  async function stopTvObs() {
    const pub = tvObsPub;
    const sound = tvObsAudioPub;
    tvObsPub = undefined;
    tvObsAudioPub = undefined;
    // the sound goes with the picture
    for (const one of [pub, sound]) {
      if (one?.track) await room()?.localParticipant.unpublishTrack(one.track).catch(() => {});
      one?.track?.stop();
    }
    bump();
  }
  async function toggleTvObs() {
    const me = room()?.localParticipant;
    if (!me) return;
    setError("");
    if (tvObsPub) {
      await stopTvObs();
      return;
    }
    let media: MediaStreamTrack | undefined;
    setTvObsBusy(true);
    try {
      const device = await findObs();
      if (!device) {
        setError("OBS was not found. In OBS, press Start Virtual Camera, then try again.");
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: device.deviceId }, frameRate: { ideal: 30 }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      media = stream.getVideoTracks()[0];
      if (!media) return;
      media.contentHint = "motion";
      // OBS closed, or its Virtual Camera stopped: it comes off the TV
      media.addEventListener("ended", () => void stopTvObs());
      // the sidebar TV is small: a 360p copy goes with it, so it downloads that and not the whole picture
      tvObsPub = await me.publishTrack(media, { name: TV_OBS, source: Track.Source.Unknown, simulcast: true, videoSimulcastLayers: [VideoPresets.h360] });
      // its sound with it, automatically: the TVs play it (each with its own speaker button)
      tvObsAudioPub = await publishObsSound(me, TV_OBS_AUDIO);
    } catch (err) {
      media?.stop();
      if (err instanceof DOMException && err.name === "NotAllowedError") setError("The browser blocked the camera, so OBS could not be read.");
      else if (err instanceof DOMException && (err.name === "NotReadableError" || err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
        setError("OBS could not go on the TV. In OBS, press Start Virtual Camera, then try again.");
      } else setError(err instanceof Error ? err.message : "OBS could not go on the TV.");
    } finally {
      setTvObsBusy(false);
    }
    bump();
  }
  // the TV's OBS button, for this call's channel
  createEffect(
    on(
      tvObsAsk,
      (ask) => {
        if (ask && ask.channelKey === callKey() && !props.viewOnly) void toggleTvObs();
      },
      { defer: true },
    ),
  );
  // whose OBS is on the TV: someone else's first (a second person putting
  // theirs on takes over: yours comes off just below), else your own
  createEffect(() => {
    version();
    const current = room();
    if (!current || props.viewOnly) return;
    let found: { track: Track; by: string; mine: boolean; audio?: Track; sound: boolean } | undefined;
    for (const p of current.remoteParticipants.values()) {
      let picture: Track | undefined;
      let audio: Track | undefined;
      for (const pub of p.trackPublications.values()) {
        if (pub.isMuted || !pub.track) continue;
        if (pub.trackName === TV_OBS && pub.kind === Track.Kind.Video) picture = pub.track;
        if (pub.trackName === TV_OBS_AUDIO && pub.kind === Track.Kind.Audio) audio = pub.track;
      }
      if (picture) found = { track: picture, by: p.identity, mine: false, audio, sound: Boolean(audio) };
    }
    if (!found && tvObsPub?.track) found = { track: tvObsPub.track, by: current.localParticipant.identity, mine: true, sound: Boolean(tvObsAudioPub) };
    setTvObs(found ? { channelKey: callKey(), ...found } : undefined);
  });
  createEffect(() => {
    const current = room();
    if (!current || props.viewOnly) return;
    setTvObsCall(callKey());
    // someone else puts their OBS on while yours is on: theirs takes over
    const taken = (pub: TrackPublication) => {
      if (pub.trackName === TV_OBS && tvObsPub) void stopTvObs();
    };
    current.on(RoomEvent.TrackPublished, taken);
    onCleanup(() => {
      current.off(RoomEvent.TrackPublished, taken);
      setTvObsCall("");
      setTvObs(undefined);
      setTvObsBusy(false);
    });
  });

  // ---- Go Live (Kaalob: the same as the desktop app) ------------------------
  // Up to three shares at once, each in its own slot, as before: slot 1 is an
  // ordinary screen share, slots 2 and 3 go out under their own names
  // ("screen-2", "screen-obs"). Any slot takes a screen, a window or a device.
  type ShareSlot = "screen1" | typeof SECOND_SCREEN | typeof OBS_SCREEN;
  const slotUsed = (slot: ShareSlot) => (slot === "screen1" ? screenOn() : slot === SECOND_SCREEN ? secondOn() : obsOn());
  const shareSlots: ShareSlot[] = ["screen1", SECOND_SCREEN, OBS_SCREEN];
  const nameSlot = (slot: ShareSlot, name?: string) =>
    setShareNames((old) => {
      const next = { ...old };
      if (name) next[slot] = name;
      else delete next[slot];
      return next;
    });
  async function stopSlot(slot: ShareSlot) {
    nameSlot(slot);
    if (slot === SECOND_SCREEN) return stopSecondScreen();
    if (slot === OBS_SCREEN) return stopObs();
    // slot 1: the screen share and its sound
    await room()?.localParticipant.setScreenShareEnabled(false).catch(() => {});
    bump();
  }
  /** Go Live: share what was picked, with its sound, at the size and speed picked. */
  async function goLive(pick: GoLivePick) {
    setGoLiveOpen(false);
    const me = room()?.localParticipant;
    if (!me || noShare()) return;
    setError("");
    const slot = shareSlots.find((s) => !slotUsed(s));
    if (!slot) {
      setError("You are sharing 3 things already. Stop one first.");
      return;
    }
    const size = goLiveSize(pick.quality);
    const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    let video: MediaStreamTrack | undefined;
    let sound: MediaStreamTrack | undefined;
    try {
      if (pick.kind === "device") {
        // a camera, a capture card, OBS's Virtual Camera
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: pick.id }, frameRate: { ideal: pick.fps }, width: { ideal: size?.width ?? 3840 }, height: { ideal: size?.height ?? 2160 } },
          audio: false,
        });
        video = stream.getVideoTracks()[0];
        // its sound: the sound input picked for it, as it is (none of the voice clean-up a microphone gets)
        if (video && pick.sound) {
          sound = await navigator.mediaDevices
            .getUserMedia({ audio: { deviceId: { exact: pick.sound }, ...raw, channelCount: 2 }, video: false })
            .then((s) => s.getAudioTracks()[0])
            .catch(() => undefined);
          if (!sound) setError(`${pick.name} is on, without sound: that sound device could not be opened.`);
        }
      } else {
        // a screen or a window: the browser's own list, opened on that kind; its sound is the tick box there
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: pick.fps }, ...(size ? { width: { ideal: size.width }, height: { ideal: size.height } } : {}), displaySurface: pick.kind === "screen" ? "monitor" : "window" } as MediaTrackConstraints,
          audio: Boolean(pick.sound),
        });
        video = stream.getVideoTracks()[0];
        sound = stream.getAudioTracks()[0];
      }
      if (!video) {
        sound?.stop();
        return;
      }
      // fast: smooth movement first; slow: sharp text first
      video.contentHint = pick.fps >= 30 ? "motion" : "detail";
      // the browser's own "Stop sharing", a device unplugged, OBS closed: the share ends too
      video.addEventListener("ended", () => void stopSlot(slot));
      const encoding = { maxBitrate: goLiveBitrate(pick), maxFramerate: pick.fps };
      const first = slot === "screen1";
      // with a small 360p copy beside it: small tiles and previews download that, not the whole picture
      // (LiveKit bills every gigabyte viewers download)
      const small = [VideoPresets.h360];
      const pub = await me.publishTrack(
        video,
        first
          ? { source: Track.Source.ScreenShare, simulcast: true, videoEncoding: encoding, screenShareEncoding: encoding, screenShareSimulcastLayers: small }
          : { name: slot, source: Track.Source.Unknown, simulcast: true, videoEncoding: encoding, videoSimulcastLayers: small },
      );
      const surface = pick.kind === "device" ? "" : ((video.getSettings() as { displaySurface?: string }).displaySurface ?? "");
      nameSlot(slot, pick.kind === "device" ? pick.name : surface === "browser" ? "tab" : surface === "window" ? "window" : surface === "monitor" ? "screen" : pick.name);
      const soundPub = sound
        ? await me
            .publishTrack(
              sound,
              first
                ? { source: Track.Source.ScreenShareAudio, dtx: false }
                : { name: slot === SECOND_SCREEN ? SECOND_SCREEN_AUDIO : OBS_SCREEN_AUDIO, source: Track.Source.Unknown, dtx: false, forceStereo: pick.kind === "device" },
            )
            .catch(() => {
              sound?.stop();
              return undefined;
            })
        : undefined;
      if (slot === SECOND_SCREEN) {
        secondScreen = pub;
        secondScreenAudio = soundPub;
        setSecondOn(true);
      } else if (slot === OBS_SCREEN) {
        obsScreen = pub;
        obsScreenAudio = soundPub;
        setObsOn(true);
      }
    } catch (err) {
      video?.stop();
      sound?.stop();
      // picking nothing in the browser's list is not an error
      const blocked = err instanceof DOMException && err.name === "NotAllowedError";
      if (pick.kind === "device") setError(blocked ? "The browser blocked the camera, so that device could not be read." : `${pick.name} could not be shared. Is another app using it?`);
      else if (!blocked) setError(err instanceof Error ? err.message : "That could not be shared.");
    }
    bump();
  }
  // ---- stream mode --------------------------------------------------------
  let streamPubs: LocalTrackPublication[] = [];
  const [streamOn, setStreamOn] = createSignal(false);
  const [streamBusy, setStreamBusy] = createSignal(false);
  async function toggleStream() {
    const me = room()?.localParticipant;
    if (!me || streamBusy()) return;
    setError("");
    if (streamPubs.length) {
      await stopStream();
      return;
    }
    setStreamBusy(true);
    try {
      // a game or a window, smooth, with its sound if "share audio" is ticked
      const media = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30 }, width: { ideal: STREAM_SIZE.width }, height: { ideal: STREAM_SIZE.height } },
        audio: true,
      });
      const video = media.getVideoTracks()[0];
      if (!video) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      video.contentHint = "motion";
      video.addEventListener("ended", () => void stopStream());
      streamPubs = [
        await me.publishTrack(video, {
          name: STREAM,
          source: Track.Source.Unknown,
          // the small LIVE tile previews and small tiles take the small copy
          simulcast: true,
          // low priority: when the upload is tight, the stream gives way to the webcam
          videoEncoding: { maxBitrate: STREAM_SIZE.maxBitrate, maxFramerate: 30, priority: "low" },
          videoSimulcastLayers: [...STREAM_SIZE.layers],
          degradationPreference: "balanced",
        }),
      ];
      const audio = media.getAudioTracks()[0];
      if (audio) streamPubs.push(await me.publishTrack(audio, { name: STREAM_AUDIO, source: Track.Source.ScreenShareAudio }));
      setStreamOn(true);
      setTeam(undefined);
      setStreamingIn({ serverId: props.serverId, channelId: props.channel.id });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "NotAllowedError")) {
        setError(err instanceof Error ? err.message : "That could not be streamed.");
      }
    } finally {
      setStreamBusy(false);
    }
    bump();
  }
  // ---- reactions on a shared screen or a Stream (Reactions.tsx) -------------
  const reactBoard = createReactBoard();
  function landReaction(identity: string, data: Uint8Array) {
    const r = unpackReaction(data, personName(identity), streamHex(props.profiles.get(identity)?.color) ?? "#4ADE80");
    if (!r) return;
    reactBoard.add(r);
    // someone else reacted to your stream: you see it flash (nobody else does)
    const me = room()?.localParticipant;
    if (!me || props.viewOnly || identity === me.identity) return;
    for (const pub of me.trackPublications.values()) if (pub.trackSid === r.sid) reactBoard.flash(r.sid, streamGlow().get(me.identity) ?? STREAM_PALETTE[0]);
  }
  function sendReaction(sid: string, what: string, x: number, y: number) {
    const me = room()?.localParticipant;
    if (!me) return;
    const data = packReaction(sid, what, x, y);
    landReaction(me.identity, data); // yours shows at once
    me.publishData(data, { reliable: true, topic: REACT_TOPIC }).catch(() => setError("Could not send that. Check your connection."));
  }
  /** a video track's own id in the call, the same for everyone */
  const sidOf = (track: Track | undefined) => {
    void version();
    const current = room();
    if (!current || !track) return undefined;
    for (const p of [current.localParticipant, ...current.remoteParticipants.values()]) {
      for (const pub of p.trackPublications.values()) if (pub.track === track) return pub.trackSid;
    }
    return undefined;
  };

  // ---- streaming colors (data/streamColors.ts) ------------------------------
  const [myStreamColor, setMyStreamColor] = createSignal("");
  let streamColorTimer = 0;
  const isStreaming = (p: Participant) => {
    for (const pub of p.trackPublications.values()) {
      if (pub.kind !== Track.Kind.Video || pub.isMuted) continue;
      if (pub.source === Track.Source.ScreenShare || [SECOND_SCREEN, OBS_SCREEN, STREAM, STREAM_CAM].includes(pub.trackName)) return true;
    }
    return false;
  };
  /** everyone streaming in this call -> their color */
  const streamGlow = createMemo(() => {
    void version();
    const who = new Map<string, string | undefined>();
    const current = room();
    if (!current) return new Map<string, string>();
    if (!props.viewOnly && isStreaming(current.localParticipant)) who.set(current.localParticipant.identity, myStreamColor());
    for (const p of current.remoteParticipants.values()) if (isStreaming(p)) who.set(p.identity, dressAttr(p, STREAM_COLOR_ATTR));
    return streamColors(who);
  });
  createEffect(() => streamGlow().size > 0 && reactBoard.load());
  function sendStreamColor() {
    window.clearTimeout(streamColorTimer);
    streamColorTimer = 0;
    sendDress({ [STREAM_COLOR_ATTR]: myStreamColor() });
    try {
      localStorage.setItem(STREAM_COLOR_KEY, myStreamColor());
    } catch {
      /* private window: the color is for this call only */
    }
  }
  /** done false: the slider is still moving, the others are told a few times a second */
  function pickStreamColor(hex: string, done: boolean) {
    setMyStreamColor(hex);
    if (done) return sendStreamColor();
    if (!streamColorTimer) streamColorTimer = window.setTimeout(sendStreamColor, 120);
  }
  onCleanup(() => window.clearTimeout(streamColorTimer));

  // ---- attention: a white strobe around someone's tile ---------------------
  const [flashing, setFlashing] = createSignal(new Set<string>());
  const flashTimers = new Map<string, number>();
  function flashTile(identity: string) {
    window.clearTimeout(flashTimers.get(identity));
    setFlashing((prev) => new Set(prev).add(identity));
    flashTimers.set(
      identity,
      window.setTimeout(() => {
        flashTimers.delete(identity);
        setFlashing((prev) => {
          const next = new Set(prev);
          next.delete(identity);
          return next;
        });
      }, ATTENTION_MS),
    );
  }
  onCleanup(() => flashTimers.forEach((t) => window.clearTimeout(t)));
  /**
   * Ask for attention: your tile strobes on everyone's screen, or (to) only on
   * that one person's screen. Yours flashes too, so you know it went out.
   */
  async function callAttention(to?: string) {
    const me = room()?.localParticipant;
    if (!me) return;
    flashTile(me.identity);
    try {
      await me.publishData(new TextEncoder().encode("1"), {
        reliable: true,
        topic: ATTENTION_TOPIC,
        ...(to ? { destinationIdentities: [to] } : {}),
      });
    } catch {
      setError("Could not send that. Check your connection.");
    }
  }

  // ---- remove someone from the call (the server's owner and admins) -----------
  // ---- "talking to" (Kaalob) ----------------------------------------------
  // Click someone's NAME on their tile (not the picture): your picture appears beside their name on their
  // tile, and theirs beside your name on yours, for everyone in the call. It
  // says the two of you are talking directly. Click them again and both go;
  // click someone else and it moves there. One person at a time. It travels as your own LiveKit attribute
  // ("dh-to": who you are talking to), so everyone's call shows the same.
  const TO_ATTR = "dh-to";
  // your own choice shows at once, without waiting for the call to say it back
  const [myTalk, setMyTalk] = createSignal<string | undefined>();
  /** who each person is paired with: their uid -> the uids whose pictures go on their tile */
  // Each pair gets its own color (Kaalob): the name banners of the two people
  // glow in it, so with several pairs at once you can tell who is with whom.
  // The colors are handed out by the pairs' order, the same on everyone's screen.
  const TALK_COLORS = ["#facc15", "#38bdf8", "#f472b6", "#a78bfa", "#fb923c", "#34d399"];
  const talkers = createMemo(() => {
    version();
    const current = room();
    const map = new Map<string, string[]>();
    const colors = new Map<string, string>();
    const pairs: [string, string][] = [];
    if (!current) return { map, colors };
    const me = current.localParticipant;
    const here = new Set([me.identity, ...current.remoteParticipants.keys()]);
    for (const p of [me, ...current.remoteParticipants.values()]) {
      const to = p === me && myTalk() !== undefined ? myTalk()! : p.attributes[TO_ATTR] || "";
      if (!to || to === p.identity || !here.has(to)) continue;
      // both ways: you on their tile, and them on yours (once, if they clicked you too)
      for (const [tile, face] of [[to, p.identity], [p.identity, to]]) {
        const faces = map.get(tile) ?? [];
        if (!faces.includes(face)) map.set(tile, [...faces, face]);
      }
      pairs.push([p.identity, to]);
    }
    // one color per pair; someone in two pairs keeps the color of the one they chose themselves
    const keyOf = (a: string, b: string) => [a, b].sort().join("|");
    const order = [...new Set(pairs.map(([a, b]) => keyOf(a, b)))].sort();
    const colorOf = (a: string, b: string) => TALK_COLORS[order.indexOf(keyOf(a, b)) % TALK_COLORS.length];
    for (const [from, to] of pairs) if (!colors.has(to)) colors.set(to, colorOf(from, to));
    for (const [from, to] of pairs) colors.set(from, colorOf(from, to));
    return { map, colors };
  });
  function toggleTalk(uid: string) {
    const me = room()?.localParticipant;
    if (!me || uid === me.identity) return;
    const now = myTalk() ?? (me.attributes[TO_ATTR] || "");
    const next = now === uid ? "" : uid;
    setMyTalk(next);
    void me.setAttributes({ [TO_ATTR]: next }).catch(() => setMyTalk(undefined));
  }
  // out of the call: nothing of yours is left pointing at anyone
  createEffect(() => {
    if (!room()) setMyTalk(undefined);
  });

  // ---- curtains and neighbor mode (ui/TileDress.tsx), the same as in the desktop app ----
  // Each person sets their own, over their own picture, and everyone sees them: they travel as
  // your own LiveKit attributes, under the desktop app's names. Your own show at once, without
  // waiting for the call to say them back.
  const [myCurtain, setMyCurtain] = createSignal(0);
  const [myCurtainColor, setMyCurtainColor] = createSignal("black");
  const [myNeighbor, setMyNeighbor] = createSignal(0);
  const [myLift, setMyLift] = createSignal<number | undefined>();
  const [myTilt, setMyTilt] = createSignal<number | undefined>();
  let curtainSent = 0;
  let curtainTimer = 0;
  let blindsTimer = 0;
  const dressAttr = (p: TileInfo["participant"], name: string) => {
    version();
    dressVersion();
    return p.attributes[name] || "";
  };
  const dressNumber = (text: string) => {
    const v = Number.parseFloat(text);
    return Number.isFinite(v) ? v : undefined;
  };
  const curtainOf = (p: TileInfo["participant"]) => (p.isLocal ? myCurtain() : Math.min(1, Math.max(0, dressNumber(dressAttr(p, CURTAIN_ATTR)) ?? 0)));
  const curtainColorOf = (p: TileInfo["participant"]) => {
    const c = p.isLocal ? myCurtainColor() : dressAttr(p, CURTAIN_COLOR_ATTR);
    return CURTAIN_COLORS[c] ? c : "black";
  };
  const neighborOf = (p: TileInfo["participant"]) => {
    const n = p.isLocal ? myNeighbor() : Number.parseInt(dressAttr(p, NEIGHBOR_ATTR), 10) || 0;
    return NEIGHBOR_LOOKS[n] ? n : 0;
  };
  const liftOf = (p: TileInfo["participant"]) => (p.isLocal ? myLift() : dressNumber(dressAttr(p, LIFT_ATTR)));
  const tiltOf = (p: TileInfo["participant"]) => (p.isLocal ? myTilt() : dressNumber(dressAttr(p, TILT_ATTR)));
  const sendDress = (attrs: Record<string, string>) => void room()?.localParticipant.setAttributes(attrs).catch(() => {});
  function sendCurtain() {
    window.clearTimeout(curtainTimer);
    curtainTimer = 0;
    if (curtainSent === myCurtain()) return;
    curtainSent = myCurtain();
    sendDress({ [CURTAIN_ATTR]: myCurtain().toFixed(3) });
  }
  /** You dragged your curtains. done: you let go. While dragging, the others are told a few times a second. */
  function dragCurtain(closed: number, done: boolean) {
    setMyCurtain(closed);
    if (done) return sendCurtain();
    if (!curtainTimer) curtainTimer = window.setTimeout(sendCurtain, 120);
  }
  function sendBlinds() {
    window.clearTimeout(blindsTimer);
    blindsTimer = 0;
    sendDress({ [LIFT_ATTR]: myLift()?.toFixed(3) ?? "", [TILT_ATTR]: myTilt()?.toFixed(3) ?? "" });
  }
  /** You moved your blinds. done: you let go. */
  function moveBlinds(move: { lift?: number; tilt?: number }, done: boolean) {
    if (move.lift !== undefined) setMyLift(move.lift);
    if (move.tilt !== undefined) setMyTilt(move.tilt);
    if (done) return sendBlinds();
    if (!blindsTimer) blindsTimer = window.setTimeout(sendBlinds, 120);
  }
  function pickNeighbor(look: number) {
    window.clearTimeout(blindsTimer);
    blindsTimer = 0;
    setMyNeighbor(look);
    setMyLift(undefined);
    setMyTilt(undefined);
    sendDress({ [NEIGHBOR_ATTR]: look === 0 ? "" : String(look), [LIFT_ATTR]: "", [TILT_ATTR]: "" });
  }
  function pickCurtainColor(color: string) {
    setMyCurtainColor(color);
    sendDress({ [CURTAIN_COLOR_ATTR]: color });
    try {
      localStorage.setItem(CURTAIN_COLOR_KEY, color);
    } catch {
      /* private window: the color is for this call only */
    }
  }
  // Background blur on your webcam (data/backgroundBlur.ts): kept for your next call. Put on the
  // camera track whenever it is there, so a camera turned off and on again stays blurred.
  const canBlur = blurSupported();
  const [myBlur, setMyBlur] = createSignal<BlurLevel>(canBlur ? keptBlur() : "");
  function pickBlur(level: BlurLevel) {
    setMyBlur(level);
    keepBlur(level);
  }
  createEffect(() => {
    version();
    const level = myBlur();
    const current = room();
    if (!current || props.viewOnly || !canBlur) return;
    const track = current.localParticipant.getTrackPublication(Track.Source.Camera)?.track as LocalVideoTrack | undefined;
    void applyBlur(track, level);
  });
  /** the gear on your own tile */
  const myDress = (): TileDress => ({
    blur: canBlur ? myBlur() : undefined,
    onBlur: pickBlur,
    streamColor: myStreamColor(),
    streamShown: streamHex(myStreamColor()) ?? streamGlow().get(room()?.localParticipant.identity ?? "") ?? STREAM_PALETTE[0],
    onStreamColor: pickStreamColor,
    curtainColor: myCurtainColor(),
    onCurtainColor: pickCurtainColor,
    neighbor: myNeighbor(),
    onNeighbor: pickNeighbor,
    tilt: Math.min(1, Math.max(0, myTilt() ?? NEIGHBOR_LOOKS[myNeighbor()]?.tilt ?? 0)),
    onTilt: (tilt, done) => moveBlinds({ tilt }, done),
  });
  // A new call starts with your curtains open and without the neighbor window (every call: you
  // turn it on in the tile's settings each time, Kaalob's rule). The curtain color is the one
  // you picked last time.
  createEffect(
    on(room, (current) => {
      window.clearTimeout(curtainTimer);
      window.clearTimeout(blindsTimer);
      curtainTimer = 0;
      blindsTimer = 0;
      curtainSent = 0;
      setMyCurtain(0);
      setMyNeighbor(0);
      setMyLift(undefined);
      setMyTilt(undefined);
      if (!current || props.viewOnly) return;
      let kept = "black";
      try {
        kept = localStorage.getItem(CURTAIN_COLOR_KEY) ?? "black";
      } catch {
        /* private window */
      }
      if (!CURTAIN_COLORS[kept]) kept = "black";
      setMyCurtainColor(kept);
      let stream = "";
      try {
        stream = streamHex(localStorage.getItem(STREAM_COLOR_KEY) ?? "") ?? "";
      } catch {
        /* private window */
      }
      setMyStreamColor(stream);
      void current.localParticipant.setAttributes({ [CURTAIN_COLOR_ATTR]: kept, [STREAM_COLOR_ATTR]: stream }).catch(() => {});
    }),
  );
  onCleanup(() => {
    window.clearTimeout(curtainTimer);
    window.clearTimeout(blindsTimer);
  });

  // Remove is in the small "more" menu on the person's own tile, not in the row
  // of call buttons and not a button on the tile itself (Kaalob: too easy to
  // hit by accident): open the menu, pick Remove, then say yes.
  const [removeAsk, setRemoveAsk] = createSignal<{ uid: string; name: string } | undefined>();
  const [removing, setRemoving] = createSignal(false);
  async function confirmRemove() {
    const who = removeAsk();
    if (!who || removing()) return;
    setRemoving(true);
    try {
      await removeFromCall(props.serverId, props.channel.id, who.uid);
      audit("call.remove", { serverId: props.serverId, target: who.name, detail: props.channel.name });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove them.");
    } finally {
      setRemoving(false);
      setRemoveAsk(undefined);
    }
  }

  // ---- team up: two to five streams of the same game share one LIVE tile ---
  // Everyone in a team stores the same team key (the uid of whoever was
  // asked first), so the team holds together when any one player leaves.
  // An older app stores the mate's uid instead; the grouping handles both.
  const [team, setTeam] = createSignal<string | undefined>();
  const [teamOffer, setTeamOffer] = createSignal(false);
  const [teamWait, setTeamWait] = createSignal<string | undefined>();
  const [teamAsk, setTeamAsk] = createSignal<string | undefined>();
  /** Join a team (its key), or undefined to leave the team. */
  function teamUp(key: string | undefined) {
    setTeam(key);
    if (streamOn() || streamCamOn()) setStreamingIn({ serverId: props.serverId, channelId: props.channel.id, ...(key ? { team: key } : {}) });
  }
  const streamingNow = () => streamOn() || streamCamOn();
  // the other people streaming in this videochat: who you can team up with
  const otherStreamers = () => [...(room()?.remoteParticipants.values() ?? [])].filter((p) => streamOf(p) || streamCamOf(p));
  /** The team someone is in here (its members, them included), or [] when they are in none. */
  const teamWith = (uid: string) => teamScreens().find((members) => members.split(",").includes(uid))?.split(",") ?? [];
  const myTeam = () => teamWith(room()?.localParticipant.identity ?? "");
  async function sendTeam(to: string | string[], type: "ask" | "yes" | "no" | "cancel" | "leave" | "full", key?: string) {
    const me = room()?.localParticipant;
    const toList = typeof to === "string" ? [to] : to;
    if (!me || !toList.length) return;
    await me.publishData(new TextEncoder().encode(JSON.stringify(key ? { type, key } : { type })), {
      reliable: true,
      topic: TEAM_TOPIC,
      destinationIdentities: toList,
    });
  }
  /** Tell everyone else in your team that you are out (the rest stay a team). */
  function tellTeamLeft() {
    const me = room()?.localParticipant.identity;
    const mates = new Set(myTeam());
    const old = team();
    if (old && old !== me && room()?.remoteParticipants.has(old)) mates.add(old);
    if (me) mates.delete(me);
    if (mates.size) void sendTeam([...mates], "leave").catch(() => {});
  }
  function leaveTeam() {
    setTeamOffer(false);
    setTeamWait(undefined);
    if (team()) tellTeamLeft();
    teamUp(undefined);
  }
  async function askTeam(uid: string) {
    setTeamOffer(false);
    setTeamWait(uid);
    try {
      await sendTeam(uid, "ask");
    } catch {
      setTeamWait(undefined);
      setError("Could not send that. Check your connection.");
    }
  }
  function cancelAsk() {
    const uid = teamWait();
    setTeamWait(undefined);
    if (uid) void sendTeam(uid, "cancel");
  }
  async function answerTeam(yes: boolean) {
    const uid = teamAsk();
    setTeamAsk(undefined);
    if (!uid) return;
    // you are in a team already: they join it; otherwise you two start one, keyed by you
    const key = team() ?? room()?.localParticipant.identity;
    try {
      await sendTeam(uid, yes ? "yes" : "no", yes ? key : undefined);
    } catch {
      setError("Could not send that. Check your connection.");
      return;
    }
    if (yes) teamUp(key);
  }

  async function stopStream() {
    const pubs = streamPubs;
    streamPubs = [];
    setStreamOn(false);
    setStreamingIn(undefined);
    for (const pub of pubs) {
      if (pub.track) await room()?.localParticipant.unpublishTrack(pub.track).catch(() => {});
      pub.track?.stop();
    }
    bump();
  }
  // Someone's stream, if they are streaming.
  const streamOf = (participant: Participant) => {
    void version();
    for (const pub of participant.trackPublications.values()) {
      if (pub.trackName === STREAM && pub.kind === Track.Kind.Video && !pub.isMuted && pub.track) return pub.track;
    }
    return undefined;
  };
  /** Stream's webcam, shown on the primary webcam tile. This is not a screen share. */
  const streamCamOf = (participant: Participant) => {
    void version();
    for (const pub of participant.trackPublications.values()) {
      if (pub.trackName === STREAM_CAM && pub.kind === Track.Kind.Video && !pub.isMuted && pub.track) return pub.track;
    }
    return undefined;
  };
  // Wall Street's big panel: whoever's Stream (screen or webcam) is on right
  // now - a real webcam, or an OBS virtual camera through Stream's picker,
  // same as everywhere else Stream already works. Nobody streaming: empty.
  const broadcastTrack = createMemo(() => {
    if (!isBroadcastRoom(tvKey())) return undefined;
    void version();
    const current = room();
    if (!current) return undefined;
    for (const p of [current.localParticipant, ...current.remoteParticipants.values()]) {
      const t = streamOf(p) ?? streamCamOf(p);
      if (t) return t;
    }
    return undefined;
  });
  // Whose tile shows the stream big and the webcam small: your own choice,
  // only on your screen (double-click the small picture).
  const [swapped, setSwapped] = createSignal(new Set<string>());
  const swap = (identity: string) =>
    setSwapped((prev) => {
      const next = new Set(prev);
      if (next.has(identity)) next.delete(identity);
      else next.add(identity);
      return next;
    });

  // Which corner of a tile the small picture sits in: dragged there, only on
  // your screen (top left to start, like the drawing).
  const [corners, setCorners] = createSignal(new Map<string, InsetCorner>());
  const setCorner = (identity: string, corner: InsetCorner) =>
    setCorners((prev) => new Map(prev).set(identity, corner));
  // and how big it is (dragging its inner corner), also only on your screen
  const [insetSizes, setInsetSizes] = createSignal(new Map<string, number>());
  const setInsetSize = (identity: string, size: number) =>
    setInsetSizes((prev) => new Map(prev).set(identity, size));

  async function stopSecondScreen() {
    const pub = secondScreen;
    const sound = secondScreenAudio;
    secondScreen = undefined;
    secondScreenAudio = undefined;
    setSecondOn(false);
    for (const one of [pub, sound]) {
      if (one?.track) await room()?.localParticipant.unpublishTrack(one.track).catch(() => {});
      one?.track?.stop();
    }
    bump();
  }

  /**
   * Camera off is off everywhere (Kaalob): the 3D room open in this app (a
   * tile's Room side) turns its webcam off too, or your face would still
   * show on your avatar and through the room's webcams.
   */
  function cameraOffInRooms() {
    for (const frame of document.querySelectorAll<HTMLIFrameElement>(".room-layer iframe")) {
      try {
        frame.contentWindow?.postMessage({ type: "dh-camera-off" }, new URL(frame.src).origin);
      } catch {
        /* a room that is not loaded yet has no webcam on */
      }
    }
  }

  // The Camera button answers at once: it shows what you asked for while the
  // camera starts or stops, and quick extra clicks only change the wish. One
  // loop catches the camera up to your last click, each step with a way out;
  // the wish belongs to the call it was made in, so leaving or reconnecting
  // drops it instead of letting a slow start write over the next call.
  // This is the primary webcam: the browser's default camera, no device picker.
  const [camWant, setCamWant] = createSignal<boolean | undefined>();
  const camShown = () => camWant() ?? camOn();
  let camRun = 0; // one per call: an old loop sees the change and stops
  let camLooping = false;

  createEffect(() => {
    room();
    camRun++;
    camLooping = false;
    setCamWant(undefined);
  });

  // Flip: the other camera of this phone or tablet. With the webcam on, it changes over now;
  // with it off, the next time it is turned on.
  const [flipBusy, setFlipBusy] = createSignal(false);
  async function flipCamera() {
    if (flipBusy()) return;
    const next = camFacing() === "user" ? "environment" : "user";
    const pub = room()?.localParticipant.getTrackPublication(Track.Source.Camera);
    const track = pub?.videoTrack;
    if (!track || pub?.isMuted) {
      setCamFacing(next);
      return;
    }
    setFlipBusy(true);
    try {
      await (track as unknown as { restartTrack: (options: VideoCaptureOptions) => Promise<void> }).restartTrack({ ...(phoneCameraCapture(true) ?? {}), facingMode: next } as VideoCaptureOptions);
      setCamFacing(next);
      setError("");
    } catch {
      setError(`This device could not switch to its ${next === "user" ? "front" : "back"} camera.`);
    } finally {
      setFlipBusy(false);
      bump();
    }
  }

  /** One camera start or stop, and a way out if the browser never answers. */
  async function moveCamera(active: LocalParticipant, on: boolean) {
    let timer = 0;
    const attempt = (async () => {
      const capture = on ? facingCapture(phoneCameraCapture()) : undefined;
      try {
        await active.setCameraEnabled(on, capture, CAMERA_PUBLISH);
      } catch (err) {
        // A phone that rejects the full-frame request still has to open.
        // A permission refusal is not that: asking again would prompt twice.
        const name = err instanceof Error ? err.name : "";
        if (!capture || name === "NotAllowedError" || name === "SecurityError") throw err;
        // Still 9:16, without the exact ratio that this phone rejected.
        // A bare retry would open LiveKit's exact 1280×720, which is 16:9.
        await active.setCameraEnabled(true, facingCapture(phoneCameraCapture(true)), CAMERA_PUBLISH);
      }
    })()
      .then(
        () => ({ ok: true as const }),
        (err: unknown) => ({
          ok: false as const,
          message: err instanceof Error ? err.message : on ? "The camera could not be turned on." : "The camera could not be turned off.",
        }),
      )
      .finally(bump);
    const slow = new Promise<{ ok: false; message: string }>((resolve) => {
      timer = window.setTimeout(
        () => resolve({ ok: false, message: "The camera did not answer. Check the browser's camera permission, then try again." }),
        CAMERA_TIMEOUT_MS,
      );
    });
    const result = await Promise.race([attempt, slow]);
    window.clearTimeout(timer);
    return result;
  }

  // Turning this phone: hold my own picture still, and tell everyone else to hold mine.
  if (COARSE_POINTER && typeof screen !== "undefined" && screen.orientation) {
    const onTurn = () => {
      const current = room();
      if (!current) return;
      holdPicture(current.localParticipant.identity);
      void current.localParticipant.publishData(new TextEncoder().encode("turn"), { reliable: false, topic: TURN_TOPIC }).catch(() => {});
    };
    screen.orientation.addEventListener("change", onTurn);
    onCleanup(() => screen.orientation.removeEventListener("change", onTurn));
  }

  async function toggleCam() {
    if (watching()) return;
    const me = room()?.localParticipant;
    if (!me) return;
    setError("");
    const next = !camShown();
    setCamWant(next);
    if (!next) cameraOffInRooms();
    if (camLooping) return;
    camLooping = true;
    const run = camRun;
    try {
      let tried: boolean | undefined;
      for (;;) {
        const want = camWant();
        const active = room()?.localParticipant;
        if (run !== camRun || want === undefined || !active) break;
        if (active.isCameraEnabled === want) break;
        if (tried === want) break; // it did not take; do not spin
        tried = want;
        const result = await moveCamera(active, want);
        if (run !== camRun) return;
        if (!result.ok) {
          setError(result.message);
          break;
        }
        bump();
      }
    } finally {
      if (run === camRun) {
        camLooping = false;
        setCamWant(undefined);
        bump();
      }
    }
  }

  // Stream: one other webcam, shown as its own screen. It never takes the primary camera.
  let streamCamPub: LocalTrackPublication | undefined;
  let streamCamGen = 0;
  let streamCamDevice = savedStreamCam();
  let listedDevices: MediaDeviceInfo[] = [];
  const [streamCamOn, setStreamCamOn] = createSignal(false);
  const [streamCamBusy, setStreamCamBusy] = createSignal(false);
  const [streamMenu, setStreamMenu] = createSignal(false);
  const [camList, setCamList] = createSignal<CamChoice[]>([]);
  const [camListBusy, setCamListBusy] = createSignal(false);
  const streamLiveId = () => streamCamPub?.track?.mediaStreamTrack.getSettings().deviceId ?? "";
  const usingStream = (cam: CamChoice) => {
    if (!streamCamOn()) return false;
    if (streamLiveId() === cam.id) return true;
    const label = bareCameraLabel(streamCamPub?.track?.mediaStreamTrack.label ?? "");
    return label !== "" && label === bareCameraLabel(cam.label);
  };
  const primaryLive = () => {
    const track = room()?.localParticipant.getTrackPublication(Track.Source.Camera)?.track?.mediaStreamTrack;
    return { id: track?.getSettings().deviceId ?? "", label: bareCameraLabel(track?.label ?? "") };
  };
  /** The browser default camera, and the camera the Camera button already has open. */
  function isPrimaryDevice(id: string, label = "") {
    if (id === "default" || id === "communications") return true;
    const primaryId = primaryCameraId(listedDevices);
    if (primaryId && id === primaryId) return true;
    const live = primaryLive();
    if (live.id && live.id !== "default" && live.id !== "communications" && id === live.id) return true;
    const bare = bareCameraLabel(label);
    if (live.label && bare && live.label === bare) return true;
    const fallback = listedDevices.find((d) => d.kind === "videoinput" && d.deviceId === "default");
    const fallbackBare = bareCameraLabel(fallback?.label ?? "");
    return Boolean(fallbackBare && bare && fallbackBare === bare);
  }

  // A click anywhere else closes the Stream list.
  createEffect(() => {
    if (!streamMenu()) return;
    const close = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.(".cam-wrap")) setStreamMenu(false);
    };
    const refresh = () => void loadCameras();
    window.addEventListener("pointerdown", close);
    navigator.mediaDevices?.addEventListener("devicechange", refresh);
    onCleanup(() => {
      window.removeEventListener("pointerdown", close);
      navigator.mediaDevices?.removeEventListener("devicechange", refresh);
    });
  });

  /** Webcams other than the primary one. Names stay hidden until the browser allows a camera. */
  async function loadCameras() {
    setCamListBusy(true);
    try {
      let devices = await navigator.mediaDevices.enumerateDevices();
      const named = devices.some((d) => d.kind === "videoinput" && d.deviceId && d.label);
      if (!named && !streamCamOn() && !camOn()) {
        const probe = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        probe.getTracks().forEach((track) => track.stop());
        devices = await navigator.mediaDevices.enumerateDevices();
      }
      listedDevices = devices;
      let list = listedCameras(devices).filter((cam) => !isPrimaryDevice(cam.id, cam.label));
      const live = streamCamPub?.track?.mediaStreamTrack;
      const liveId = live?.getSettings().deviceId ?? "";
      const liveLabel = bareCameraLabel(live?.label ?? "");
      if (liveId && liveLabel) list = list.map((cam) => (cam.id === liveId ? { ...cam, label: liveLabel } : cam));
      setCamList(list);
      if (list.length === 0) setError(listedCameras(devices).length === 0 ? "No webcam found." : "No other webcam found.");
    } catch (err) {
      setStreamMenu(false);
      if (err instanceof DOMException && err.name === "NotAllowedError") setError("The browser blocked the webcam.");
      else setError(err instanceof Error ? err.message : "The webcams could not be listed.");
    } finally {
      setCamListBusy(false);
    }
  }

  function openStreamMenu() {
    if (streamMenu()) {
      setStreamMenu(false);
      return;
    }
    setError("");
    setStreamMenu(true);
    void loadCameras();
  }

  async function stopStreamCam() {
    streamCamGen++;
    const pub = streamCamPub;
    streamCamPub = undefined;
    setStreamCamOn(false);
    if (team()) tellTeamLeft();
    setTeam(undefined);
    setTeamOffer(false);
    setTeamWait(undefined);
    setTeamAsk(undefined);
    if (pub?.track) await room()?.localParticipant.unpublishTrack(pub.track).catch(() => {});
    pub?.track?.stop();
    if (!streamOn()) setStreamingIn(undefined);
    bump();
  }

  async function startStreamCam() {
    const me = room()?.localParticipant;
    const id = streamCamDevice;
    if (!me || !id) {
      setError("Choose a webcam for Stream.");
      return;
    }
    if (isPrimaryDevice(id)) {
      setError("That webcam is the primary camera.");
      return;
    }
    const token = ++streamCamGen;
    setStreamCamBusy(true);
    setError("");
    let media: MediaStreamTrack | undefined;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          deviceId: { exact: id },
          frameRate: { ideal: 30 },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      media = stream.getVideoTracks()[0];
      if (token !== streamCamGen || !media) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const settingsId = media.getSettings().deviceId ?? "";
      if (isPrimaryDevice(id, media.label) || (settingsId && isPrimaryDevice(settingsId, media.label))) {
        stream.getTracks().forEach((track) => track.stop());
        if (token === streamCamGen) setError("That webcam is the primary camera.");
        return;
      }
      media.contentHint = "motion";
      media.addEventListener("ended", () => {
        if (streamCamPub?.track?.mediaStreamTrack === media) void stopStreamCam();
      });
      const published = await me.publishTrack(media, STREAM_CAM_PUBLISH);
      if (token !== streamCamGen) {
        await me.unpublishTrack(published.track ?? media).catch(() => {});
        media.stop();
        return;
      }
      streamCamPub = published;
      setStreamCamOn(true);
      setStreamingIn({ serverId: props.serverId, channelId: props.channel.id });
      if (otherStreamers().length > 0) setTeamOffer(true);
    } catch (err) {
      media?.stop();
      if (token === streamCamGen) {
        if (err instanceof DOMException && err.name === "NotAllowedError") setError("The browser blocked the webcam.");
        else if (err instanceof DOMException && (err.name === "NotFoundError" || err.name === "OverconstrainedError")) {
          setError("That webcam could not be turned on.");
        } else setError(err instanceof Error ? err.message : "That webcam could not be turned on.");
      }
    } finally {
      if (token === streamCamGen) setStreamCamBusy(false);
    }
    bump();
  }

  /** Use this webcam as Stream. Picking the one already there turns Stream off. */
  async function chooseStreamCam(id: string) {
    setStreamMenu(false);
    const picked = camList().find((cam) => cam.id === id);
    if (isPrimaryDevice(id, picked?.label ?? "")) {
      setError("That webcam is the primary camera.");
      return;
    }
    streamCamDevice = id;
    rememberStreamCam(id);
    if (streamCamOn() && picked && usingStream(picked)) {
      await stopStreamCam();
      return;
    }
    if (streamCamOn()) await stopStreamCam();
    await startStreamCam();
  }

  async function toggle(kind: "mic" | "cam" | "screen") {
    if (watching()) return;
    if (kind === "cam") return toggleCam();
    const me = room()?.localParticipant;
    if (!me) return;
    setError("");
    try {
      if (kind === "mic") await toggleMicrophone();
      if (kind === "screen" && !noShare()) await me.setScreenShareEnabled(!me.isScreenShareEnabled, { audio: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "That device could not be turned on.");
    }
    bump();
  }

  // One tile per person, plus one per screen being shared (shown first).
  const tiles = createMemo<TileInfo[]>(() => {
    version();
    const current = room();
    if (!current) return [];
    const remote = [...current.remoteParticipants.values()];
    const people: Participant[] = props.viewOnly ? remote : [current.localParticipant, ...remote];
    const screens: TileInfo[] = [];
    const cams: TileInfo[] = [];
    for (const p of people) {
      // spectators have no tile (their face is in the top bar)
      if (isWatcher(p)) continue;
      for (const pub of p.trackPublications.values()) {
        if (pub.trackName === STREAM || pub.trackName === STREAM_AUDIO || pub.trackName === STREAM_CAM) continue;
        const second = pub.trackName === SECOND_SCREEN;
        const obs = pub.trackName === OBS_SCREEN;
        if (pub.kind !== Track.Kind.Video || pub.isMuted || (pub.source !== Track.Source.ScreenShare && !second && !obs)) continue;
        screens.push({ key: `${p.identity}:${pub.trackSid}`, participant: p, publication: pub, screen: true, second, obs });
      }
      cams.push({ key: `${p.identity}:cam`, participant: p, publication: p.getTrackPublication(Track.Source.Camera), screen: false });
    }
    // the order you gave them by dragging (swapTiles); tiles you never moved keep the usual order
    const usual = [...screens, ...cams];
    const mine = tileOrder();
    if (!mine.length) return usual;
    const place = (t: TileInfo) => {
      const at = mine.indexOf(t.key);
      return at < 0 ? mine.length + usual.indexOf(t) : at;
    };
    return [...usual].sort((a, b) => place(a) - place(b));
  });
  // Spectate: who is watching (you first), for the Shell's top bar
  createEffect(() => {
    if (props.viewOnly) return;
    version();
    const current = room();
    if (!current) {
      setCallWatchers([]);
      return;
    }
    const who = [current.localParticipant, ...current.remoteParticipants.values()].filter(isWatcher).map((p) => p.identity);
    setCallWatchers(who);
  });
  onCleanup(() => {
    if (props.viewOnly) return;
    setCallWatchers([]);
    window.clearTimeout(watchToastTimer);
  });
  // "Name is watching" when a spectator comes in
  createEffect(() => {
    const current = room();
    if (!current || props.viewOnly) return;
    const onJoin = (p: Participant) => {
      if (p.attributes[SPECTATE_ATTR] !== "1") return;
      setWatchToast({ uid: p.identity, name: nameOf(p) });
      window.clearTimeout(watchToastTimer);
      watchToastTimer = window.setTimeout(() => setWatchToast(undefined), 4000);
    };
    current.on(RoomEvent.ParticipantConnected, onJoin);
    onCleanup(() => current.off(RoomEvent.ParticipantConnected, onJoin));
  });
  /** Switch to videochat: drop the mark, get a tile; same connection, nothing reconnects */
  async function stopWatching() {
    const me = room()?.localParticipant;
    if (!me || !watching()) return;
    try {
      await me.setAttributes({ [SPECTATE_ATTR]: "" });
    } catch {
      setError("Could not switch to the videochat. Try again.");
      return;
    }
    setJoinAsSpectator(false);
    setWatching(false);
    bump();
  }

  // Drag a tile onto another one and the two switch places (as in the desktop app). Only on your
  // own screen, for this call.
  const [tileOrder, setTileOrder] = createSignal<string[]>([]);
  const [dragKey, setDragKey] = createSignal<string>();
  const [dropKey, setDropKey] = createSignal<string>();
  function swapTiles(from: string, to: string) {
    const keys = tiles().map((t) => t.key);
    const a = keys.indexOf(from);
    const b = keys.indexOf(to);
    if (a < 0 || b < 0 || a === b) return;
    [keys[a], keys[b]] = [keys[b], keys[a]];
    setTileOrder(keys);
  }

  // the name on a tile: their chosen videochat name, else their name
  const nameOf = (p: Participant) => {
    const profile = props.profiles.get(p.identity);
    return displayName(profile, p.name || "Member");
  };
  const personName = (uid: string) => {
    const here = room();
    const person = uid === here?.localParticipant.identity ? here.localParticipant : here?.remoteParticipants.get(uid);
    return person ? nameOf(person) : displayName(props.profiles.get(uid), "Member");
  };
  createEffect(() => {
    const current = room();
    if (!current) return;
    const onTeam = (payload: Uint8Array, participant?: Participant, _kind?: unknown, topic?: string) => {
      if (topic !== TEAM_TOPIC || !participant) return;
      let type = "";
      let key = "";
      try {
        const msg = JSON.parse(new TextDecoder().decode(payload)) as { type?: string; key?: string };
        type = msg.type ?? "";
        key = typeof msg.key === "string" ? msg.key : "";
      } catch {
        return;
      }
      const from = participant.identity;
      if (type === "ask") {
        if (!streamingNow() || teamAsk() || teamWait()) {
          void sendTeam(from, "no");
          return;
        }
        if (myTeam().length >= TEAM_MAX) {
          void sendTeam(from, "full");
          return;
        }
        setTeamOffer(false);
        setTeamAsk(from);
        return;
      }
      if (type === "yes" && teamWait() === from) {
        setTeamWait(undefined);
        // an older app sends no key: team up with them by their uid
        teamUp(key || from);
        return;
      }
      if (type === "full" && teamWait() === from) {
        setTeamWait(undefined);
        setError("That team is full.");
        return;
      }
      if ((type === "no" || type === "cancel") && (teamWait() === from || teamAsk() === from)) {
        setTeamWait(undefined);
        if (teamAsk() === from) setTeamAsk(undefined);
        return;
      }
      // someone left your team: you stay in it, unless nobody else is left
      if (type === "leave" && team()) {
        const me = room()?.localParticipant.identity;
        const rest = myTeam().filter((uid) => uid !== from && uid !== me);
        if (!rest.length) teamUp(undefined);
      }
    };
    current.on(RoomEvent.DataReceived, onTeam);
    onCleanup(() => current.off(RoomEvent.DataReceived, onTeam));
  });
  // The side-bar TV, opened big, shows this same row of webcams underneath.
  // A watch-only wall must not replace the call you are actually in.
  createEffect(() => {
    if (props.viewOnly) return;
    // Not in the call yet: leave the row to the watch-only strip.
    if (!room()) {
      setCallFaces(undefined);
      return;
    }
    const callers = tiles()
      .filter((t) => !t.screen)
      .map((t) => {
        const pub = t.publication;
        const on = Boolean(pub?.track) && !pub!.isMuted && pub!.isSubscribed;
        return {
          identity: t.participant.identity,
          name: nameOf(t.participant),
          video: on ? pub!.track!.mediaStream : undefined,
        };
      });
    setCallFaces({ channelKey: `${props.serverId}/${props.channel.id}`, callers });
  });
  onCleanup(() => {
    if (!props.viewOnly) setCallFaces(undefined);
  });

  // ---- the layout (Kaalob's drawings) --------------------------------------
  // Desktop, when somebody is on a phone: rows of mixed tiles. A desktop
  // camera stays 16:9. A phone camera is the vertical tile of that same
  // height, and a shorter row is centred. With nobody on a phone, the old
  // equal 16:9 grid stays, Room view included:
  //   1 person   [you][Room view]
  //   2 people   the two stacked on the left, the Room view on the right, centred
  //   3 people   a 2x2 grid, the Room view in the last spot
  //   4 or more  everyone in the grid, the Room view small at the top right
  // Phone (pointer is coarse and the short side is under 540px): the room view
  // stays hidden. You alone fill the phone. With other people, two wide
  // cameras stack full width. Everyone else sits in a small row at the bottom.
  // Your camera is the small vertical tile. Swipe right opens the channel
  // list. Swipe left opens the channel chat. When someone is sharing, that
  // same left swipe opens the screen shares instead. Tap a share to open it
  // beside the person sharing it. Swipe back to the call.
  let tilesEl: HTMLDivElement | undefined;
  let boxObserver: ResizeObserver | undefined;
  function watchBox(el: HTMLDivElement) {
    tilesEl = el;
    boxObserver?.disconnect();
    boxObserver = new ResizeObserver(([entry]) => setBox({ w: entry.contentRect.width, h: entry.contentRect.height }));
    boxObserver.observe(el);
  }
  let shareAlive = true;
  onCleanup(() => {
    shareAlive = false;
    boxObserver?.disconnect();
  });

  // A team (streamers who teamed up, Kaalob): one extra screen in the grid,
  // showing each member's stream for 10 s in turn. Only members here now.
  // Kept as plain text ("uid1,uid2") and only changed when a team really
  // changes: a rebuilt list would restart each screen's 10 s turn on every
  // call event.
  const teamScreens = createMemo(
    () => {
      void version();
      const here = room();
      if (!here) return [];
      const inCall = new Set([here.localParticipant.identity, ...here.remoteParticipants.keys()]);
      return (props.teams ?? [])
        .map((t) => t.filter((uid) => inCall.has(uid)))
        .filter((t) => t.length > 1)
        .map((t) => t.join(","));
    },
    [],
    { equals: (a, b) => a.length === b.length && a.every((k, i) => k === b[i]) },
  );
  const teamKey = (members: string) => `team:${members}`;
  // teamed-up players: their streams show only in the team screen, so their
  // own tiles show just the webcam (Kaalob)
  const inTeam = createMemo(() => new Set(teamScreens().flatMap((members) => members.split(","))));
  // a member's stream track (theirs, or your own)
  const streamFor = (uid: string) => {
    const here = room();
    if (!here) return undefined;
    const participant = uid === here.localParticipant.identity ? here.localParticipant : here.remoteParticipants.get(uid);
    return participant ? streamOf(participant) ?? streamCamOf(participant) : undefined;
  };
  const people = () => tiles().length + loneRoomFaces().length + teamScreens().length;
  const readPip = (): PipSpot => {
    try {
      const saved = localStorage.getItem("dh_phone_pip");
      if (saved === "top" || saved === "left" || saved === "right" || saved === "bottom") return saved;
    } catch {
      /* private mode */
    }
    return "top";
  };
  const [pipSpot, setPipSpot] = createSignal<PipSpot>(readPip());
  const [pipWide, setPipWide] = createSignal(window.innerWidth >= window.innerHeight);
  // Which cameras are taller than wide. Phone tiles use this: desktop stays
  // 16:9, a phone picture is the vertical tile beside it.
  const [frameWide, setFrameWide] = createSignal<Record<string, boolean>>({});
  // A tile is tall only when the picture that really arrives is taller than wide. What the sender
  // says about how it holds its phone is only a hint for the moment before the first frame, so a
  // phone that claims "upright" but sends a 16:9 picture is never drawn as a tall tile with the
  // wide picture letterboxed inside it.
  const isTall = (key: string, measured: Record<string, boolean>) => measured[key] === false;
  function rememberFrame(key: string, wide: boolean) {
    setFrameWide((prev) => (prev[key] === wide ? prev : { ...prev, [key]: wide }));
  }
  const setPip = (spot: PipSpot) => {
    setPipSpot(spot);
    try {
      localStorage.setItem("dh_phone_pip", spot);
    } catch {
      /* private mode */
    }
  };
  // Phone share pager. The shelf and an entered share are the same page, to
  // the right of the people. A tap enters; a swipe never does.
  const [shareView, setShareView] = createSignal<ShareView>("people");
  const [openShare, setOpenShare] = createSignal<string | undefined>();
  const [shareDragX, setShareDragX] = createSignal(0);
  const [shareDragging, setShareDragging] = createSignal(false);
  // the tiles whose picture really is tall (measured), for layouts that keep each tile the shape of its picture
  const tallKeys = () => tiles().filter((t) => !t.screen && isTall(t.key, frameWide())).map((t) => t.key);
  const broadcastBig = createMemo<JSX.CSSProperties | undefined>(() => {
    if (!isBroadcastRoom(tvKey())) return undefined;
    const { w, h } = box();
    if (w <= 0 || h <= 0) return undefined;
    const keys = tiles()
      .filter((t) => !t.screen)
      .map((t) => t.key)
      .concat(loneRoomFaces().map(([name]) => `face:${name}`), teamScreens().map(teamKey));
    if (phoneNow()) {
      if (TV_SIDE && w >= h) return livingSidePlan({ keys, portraitKeys: tallKeys(), width: w, height: h, tvRight: livingRoomTvRight() }).big as JSX.CSSProperties;
      return livingPhonePlan({ keys, portraitKeys: tallKeys(), width: w, height: h, landscape: w >= h, tvBottom: livingRoomTvBottom() }).big as JSX.CSSProperties;
    }
    return broadcastPlan({
      keys,
      width: w,
      height: h,
      stripHeight: tvKey() === LIVING_ROOM_ROOMKEY ? 150 : undefined,
      rowWidthRatio: tvKey() === LIVING_ROOM_ROOMKEY ? 0.53 : undefined,
      tvBottomRatio: tvKey() === LIVING_ROOM_ROOMKEY ? livingRoomTvBottom() : undefined,
    }).big as JSX.CSSProperties;
  });
  const layout = createMemo(() => {
    const n = people();
    const rv = showingRoomView();
    let cols: number;
    let rows: number;
    let small = false;
    const { w: boxW, h: boxH } = box();
    const phone = phoneNow() && n > 0 && !isBroadcastRoom(tvKey());
    if (phone) {
      const cams = tiles().filter((t) => !t.screen);
      const screens = tiles().filter((t) => t.screen);
      const local = cams.find((t) => t.participant.isLocal);
      const keys = [
        ...cams.filter((t) => t !== local).map((t) => t.key),
        ...loneRoomFaces().map(([name]) => `face:${name}`),
        ...teamScreens().map(teamKey),
        ...(local ? [local.key] : []),
      ];
      const landscape = (boxW || window.innerWidth) >= (boxH || window.innerHeight);
      const width = boxW || window.innerWidth;
      const height = boxH || window.innerHeight;
      const wide = frameWide();
      const plan = phonePlan({
        keys,
        localKey: local?.key,
        landscape,
        width,
        height,
        pipSpot: pipSpot(),
        pipWide: pipWide(),
        // every tile, your own included, is tall only when the picture it holds really is tall. How the
        // phone is held is only the guess for your own picture before its first frame is measured.
        portraitKeys: cams
          .filter((t) => isTall(t.key, wide))
          .map((t) => t.key),
      });
      const open = screens.find((t) => t.key === openShare());
      const entered = shareView() === "open" && open ? open : undefined;
      const sharePlaces = phoneSharePlaces({
        screenKeys: screens.map((t) => t.key),
        openKey: entered?.key,
        sharerKey: entered ? `${entered.participant.identity}:cam` : undefined,
        landscape,
        width,
        height,
      });
      return {
        n: keys.length,
        narrow: false,
        phone: true,
        scroll: plan.scroll,
        pipKey: plan.pipKey,
        places: { ...plan.places, ...sharePlaces } as Record<string, JSX.CSSProperties>,
        small: false,
        grid: plan.grid as JSX.CSSProperties,
        cols: 1,
        tileH: 0,
        smallSize: { width: "0px", height: "0px" },
      };
    }
    // Wall Street and Living Room: a permanent big panel (the Webcam/OBS
    // screen - whoever's Stream is on, below) plus a webcam-only row, on
    // its own layout entirely - never the narrow/grid/deskPlan branches
    // below, any size.
    if (isBroadcastRoom(tvKey()) && boxW > 0 && boxH > 0) {
      // webcams only here - a screen share has nowhere to go in this layout
      const cams = tiles().filter((t) => !t.screen);
      const keys = [
        ...cams.map((t) => t.key),
        ...loneRoomFaces().map(([name]) => `face:${name}`),
        ...teamScreens().map(teamKey),
      ];
      const { places } = phoneNow()
        ? TV_SIDE && boxW >= boxH
          ? livingSidePlan({ keys, portraitKeys: tallKeys(), width: boxW, height: boxH, tvRight: livingRoomTvRight() })
          : livingPhonePlan({ keys, portraitKeys: tallKeys(), width: boxW, height: boxH, landscape: boxW >= boxH, tvBottom: livingRoomTvBottom() })
        : broadcastPlan({
            keys,
            width: boxW,
            height: boxH,
            stripHeight: tvKey() === LIVING_ROOM_ROOMKEY ? 150 : undefined,
            rowWidthRatio: tvKey() === LIVING_ROOM_ROOMKEY ? 0.53 : undefined,
            tvBottomRatio: tvKey() === LIVING_ROOM_ROOMKEY ? livingRoomTvBottom() : undefined,
          });
      return {
        n: keys.length,
        narrow: false,
        phone: false,
        scroll: false,
        pipKey: undefined as string | undefined,
        places: places as Record<string, JSX.CSSProperties>,
        small: false,
        grid: {} as JSX.CSSProperties,
        cols: 1,
        tileH: 0,
        smallSize: { width: "0px", height: "0px" },
      };
    }
    // a tall narrow desktop window: one column, every tile full width, scrolling
    const narrow = boxW > 0 && boxW < 560 && boxH > boxW;
    if (narrow) {
      cols = 1;
      rows = Math.max(1, n + (rv ? 1 : 0));
    } else if (rv && n <= 3) {
      cols = n === 0 ? 1 : 2;
      rows = n >= 2 ? 2 : 1;
    } else {
      cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
      rows = Math.max(1, Math.ceil(n / cols));
      small = rv;
    }
    // the small Room view takes an extra column 40% of a tile wide
    const extra = small ? SMALL_ROOM_VIEW : 0;
    const { w, h } = box();
    const byWidth = (w - (cols - 1) * GAP - (small ? GAP : 0)) / (cols + extra);
    const byHeight = ((h - (rows - 1) * GAP) / rows) * (16 / 9);
    const tileW = narrow ? Math.floor(w) : Math.max(96, Math.floor(Math.min(byWidth, byHeight)));
    const tileH = Math.floor((tileW * 9) / 16);
    const smallW = Math.floor(tileW * SMALL_ROOM_VIEW);
    const wideMap = frameWide();
    const onPhone = (key: string) => {
      const tile = tiles().find((t) => t.key === key);
      if (!tile || tile.screen || tile.participant.isLocal) return wideMap[key] === false && !tile?.screen;
      return isTall(key, wideMap);
    };
    const gridKeys = [
      ...tiles().map((t) => t.key),
      ...loneRoomFaces().map(([name]) => `face:${name}`),
      ...teamScreens().map(teamKey),
    ];
    if (rv && !small && !narrow) gridKeys.push("roomview");
    const portraitKeys = gridKeys.filter(onPhone);
    if (portraitKeys.length > 0 && w > 0 && h > 0) {
      const packW = small ? Math.max(1, w - smallW - GAP) : w;
      const places = deskPlan({ keys: gridKeys, portraitKeys, width: packW, height: h, cols: narrow ? 1 : cols, gap: GAP });
      if (small) {
        places.roomview = {
          position: "absolute",
          left: `${Math.max(0, Math.round(w - smallW))}px`,
          top: "0px",
          width: `${smallW}px`,
          height: `${Math.floor((smallW * 9) / 16)}px`,
          "z-index": "1",
        };
      }
      return {
        n,
        narrow,
        phone: false,
        scroll: false,
        pipKey: undefined as string | undefined,
        places: places as Record<string, JSX.CSSProperties>,
        small,
        grid: {} as JSX.CSSProperties,
        cols,
        tileH,
        smallSize: { width: `${smallW}px`, height: `${Math.floor((smallW * 9) / 16)}px` },
      };
    }
    return {
      n,
      narrow,
      phone: false,
      scroll: false,
      pipKey: undefined as string | undefined,
      places: undefined as Record<string, JSX.CSSProperties> | undefined,
      small,
      grid: {
        "grid-template-columns": `repeat(${cols}, ${tileW}px)${small ? ` ${smallW}px` : ""}`,
        "grid-template-rows": `repeat(${rows}, ${tileH}px)`,
      },
      cols,
      tileH,
      smallSize: { width: `${smallW}px`, height: `${Math.floor((smallW * 9) / 16)}px` },
    };
  });
  // Where person i sits in the grid.
  function cellOf(i: number): JSX.CSSProperties {
    const l = layout();
    // one column: the Room view first, then everyone
    if (l.narrow) return { "grid-column": "1", "grid-row": String(i + 1 + (showingRoomView() ? 1 : 0)) };
    if (showingRoomView() && !l.small && l.n === 2) return { "grid-column": "1", "grid-row": String(i + 1) };
    if (showingRoomView() && !l.small && l.n === 3 && i === 2) return { "grid-column": "1", "grid-row": "2" };
    return { "grid-column": String((i % l.cols) + 1), "grid-row": String(Math.floor(i / l.cols) + 1) };
  }
  function roomViewCell(): JSX.CSSProperties {
    const l = layout();
    if (l.narrow) return { "grid-column": "1", "grid-row": "1" };
    if (l.small) return { "grid-column": String(l.cols + 1), "grid-row": "1", "align-self": "start", ...l.smallSize };
    if (l.n === 0) return { "grid-column": "1", "grid-row": "1" };
    if (l.n === 1) return { "grid-column": "2", "grid-row": "1" };
    if (l.n === 2) return { "grid-column": "2", "grid-row": "1 / span 2", "align-self": "center", height: `${l.tileH}px` };
    return { "grid-column": "2", "grid-row": "2" };
  }

  // ---- double-click: one screen big (Kaalob's drawings) --------------------
  // Double-click any screen (webcam, shared screen, Room view): it goes big on
  // top and every other one sits small in a centred row under it, all 16:9.
  // Double-click the big one, or Esc, to go back to the grid.
  const ROOM_VIEW_KEY = "roomview";
  const faceKey = (name: string) => `face:${name}`;
  const [focus, setFocus] = createSignal<string | undefined>();
  const order = createMemo(() => [
    ...(showingRoomView() && roomCamTrack() ? [ROOM_VIEW_KEY] : []),
    ...tiles().map((t) => t.key),
    ...loneRoomFaces().map(([name]) => faceKey(name)),
    ...teamScreens().map(teamKey),
  ]);
  // the big one left the call (or was hidden): back to the grid
  createEffect(() => {
    const big = focus();
    if (big && !order().includes(big)) setFocus(undefined);
  });
  createEffect(() => {
    if (!focus()) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setFocus(undefined);
    window.addEventListener("keydown", esc);
    onCleanup(() => window.removeEventListener("keydown", esc));
  });
  const toggleFocus = (key: string) => setFocus(focus() === key ? undefined : key);
  // A shared screen, opened big: Zoom grows it 50% and the mouse looks around it.
  const [zoomOn, setZoomOn] = createSignal(false);
  createEffect(() => {
    const key = focus();
    if (!tiles().some((t) => t.key === key && t.screen)) setZoomOn(false);
  });
  const spot = createMemo(() => {
    const big = focus();
    if (!big || layout().phone) return undefined;
    const rest = order().filter((k) => k !== big);
    const { w, h } = box();
    // The first 4 small ones sit in a row under the big one; from the 6th
    // screen on, the 5th small one and later stack in a column on its right.
    const row = rest.slice(0, SPOT_ROW_MAX);
    const col = rest.slice(SPOT_ROW_MAX);
    const r = row.length;
    const c = col.length;
    // one size for every small one: fits the row, at most about a quarter of
    // the width, and (with a column) the column fits the height
    let sw = r ? Math.min((w - (r - 1) * GAP) / r, w * 0.24) : 0;
    if (c) sw = Math.min(sw, ((h - (c - 1) * GAP) / c) * (16 / 9));
    // the big one takes what is left; then the small ones shrink until the
    // row fits under the big one and the column fits down its side
    const bigFor = (size: number) => {
      const smallH = (size * 9) / 16;
      const roomH = h - (r ? smallH + GAP : 0);
      const roomW = w - (c ? size + GAP : 0);
      return Math.min(roomW, (roomH * 16) / 9);
    };
    for (let i = 0; i < 12; i++) {
      const bw = bigFor(sw);
      const smallH = (sw * 9) / 16;
      const tall = (bw * 9) / 16 + (r ? GAP + smallH : 0);
      let next = sw;
      if (r) next = Math.min(next, (bw - (r - 1) * GAP) / r);
      if (c) next = Math.min(next, ((tall - (c - 1) * GAP) / c) * (16 / 9));
      if (next >= sw - 0.5) break;
      sw = next;
    }
    sw = Math.floor(sw);
    const sh = Math.floor((sw * 9) / 16);
    const bigW = Math.floor(bigFor(sw));
    const bigH = Math.floor((bigW * 9) / 16);
    const colH = c ? c * sh + (c - 1) * GAP : 0;
    const totalH = Math.max(bigH + (r ? GAP + sh : 0), colH);
    const totalW = bigW + (c ? GAP + sw : 0);
    const top = Math.max(0, (h - totalH) / 2);
    const left = Math.max(0, (w - totalW) / 2);
    const px = (n: number) => `${Math.round(n)}px`;
    const rects = new Map<string, JSX.CSSProperties>();
    rects.set(big, { left: px(left), top: px(top), width: px(bigW), height: px(bigH) });
    // the row, centred under the big one
    let x = left + (bigW - (r * sw + (r - 1) * GAP)) / 2;
    for (const key of row) {
      rects.set(key, { left: px(x), top: px(top + bigH + GAP), width: px(sw), height: px(sh) });
      x += sw + GAP;
    }
    // the column, down the big one's right side
    let y = top;
    for (const key of col) {
      rects.set(key, { left: px(left + bigW + GAP), top: px(y), width: px(sw), height: px(sh) });
      y += sh + GAP;
    }
    return rects;
  });
  const placeOf = (key: string, gridPlace: JSX.CSSProperties) => spot()?.get(key) ?? layout().places?.[key] ?? gridPlace;
  const openBig = (key: string) => {
    if (!layout().phone) toggleFocus(key);
  };
  // Your camera is the page to the left while other people are on the call.
  const selfPage = () => {
    if (!layout().phone) return false;
    const local = tiles().find((t) => !t.screen && t.participant.isLocal);
    return Boolean(local && layout().places?.[local.key]?.left === "-100%");
  };
  // A share left the call: leave the share pages. Your camera page stays.
  createEffect(() => {
    const keys = tiles()
      .filter((t) => t.screen)
      .map((t) => t.key);
    if (keys.length === 0) {
      setShareDragging(false);
      setShareDragX(0);
      setOpenShare(undefined);
      if (shareView() === "shelf" || shareView() === "open") setShareView("people");
      return;
    }
    const open = openShare();
    if (open && !keys.includes(open)) {
      setOpenShare(undefined);
      if (shareView() === "open") setShareView("shelf");
    }
  });
  createEffect(() => {
    if (shareView() === "self" && !selfPage()) setShareView("people");
  });
  const shareOn = () => layout().phone && shareView() !== "people";
  const shareShift = () => {
    const w = box().w;
    const view = shareView();
    const page = view === "self" ? 1 : view === "people" ? 0 : -1;
    return `translate3d(${Math.round(page * w + shareDragX())}px, 0, 0)`;
  };
  // Follow the finger. Right from the call reveals your camera. Left reveals
  // shares. The shelf does not slide onward into an entered share, and an
  // entered share only nudges: letting go is what returns to the shelf.
  function shareFollow(dx: number): number {
    const w = Math.max(1, box().w);
    const view = shareView();
    const shares = tiles().some((t) => t.screen);
    if (view === "open") return Math.max(-72, Math.min(72, dx * 0.35));
    if (view === "self") return dx < 0 ? Math.max(-w, dx) : Math.min(72, dx * 0.35);
    if (view === "people") {
      if (dx > 0) return selfPage() ? Math.min(w, dx) : Math.min(72, dx * 0.35);
      return shares ? Math.max(-w, dx) : Math.max(-72, dx * 0.35);
    }
    return dx < 0 ? Math.max(-72, dx * 0.35) : Math.min(w, dx);
  }
  let shareGesture: { x: number; y: number; id: number; locked: boolean } | undefined;
  // The page around the call opens chat on a left swipe, and the channel list
  // on a right swipe. This pager takes the first right swipe (your camera)
  // and a left swipe when someone is sharing. A right swipe while you are
  // already on your camera is left for the channel list.
  let pagerOwnsTouch = false;
  function shareDown(e: PointerEvent) {
    if (!layout().phone) return;
    const el = e.target as HTMLElement | null;
    if (!el || el.closest(".pip, .tile-inset, .inset-resize, .share-zoom, button")) return;
    shareGesture = { x: e.clientX, y: e.clientY, id: e.pointerId, locked: false };
  }
  function shareMove(e: PointerEvent) {
    const g = shareGesture;
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (!g.locked) {
      if (Math.abs(dx) < 10) return;
      const view = shareView();
      const shares = tiles().some((t) => t.screen);
      const mine = selfPage();
      const horizontal =
        Math.abs(dx) > Math.abs(dy) &&
        ((view === "people" && dx > 0 && mine) ||
          (view === "people" && dx < 0 && shares) ||
          (view === "self" && dx < 0) ||
          (view === "self" && dx > 0) ||
          ((view === "shelf" || view === "open") && dx > 0));
      if (!horizontal) {
        shareGesture = undefined;
        return;
      }
      g.locked = true;
      pagerOwnsTouch = true;
      setShareDragging(true);
      if (tilesEl) tilesEl.scrollTop = 0;
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        /* the pointer already ended */
      }
    }
    if (e.cancelable) e.preventDefault();
    setShareDragX(shareFollow(dx));
  }
  function shareUp(e: PointerEvent) {
    const g = shareGesture;
    if (!g || e.pointerId !== g.id) return;
    shareGesture = undefined;
    if (!g.locked) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    const w = box().w || 1;
    // Already on your camera: the next right swipe opens the channel list.
    if (shareView() === "self" && dx > 0 && Math.abs(dx) >= Math.min(48, w * 0.2) && Math.abs(dx) >= Math.abs(dy)) {
      setShareDragging(false);
      setShareDragX(0);
      (e.currentTarget as HTMLElement).dispatchEvent(new CustomEvent("dh-open-channels", { bubbles: true }));
      return;
    }
    const next = shareSwipeTarget(shareView(), dx, w, {
      self: selfPage(),
      shares: tiles().some((t) => t.screen),
    });
    setShareDragging(false);
    requestAnimationFrame(() => {
      if (!shareAlive) return;
      setShareDragX(0);
      if (next !== "open") setOpenShare(undefined);
      if (next !== shareView()) setShareView(next);
      if (tilesEl) tilesEl.scrollTop = 0;
    });
  }
  function enterShare(key: string) {
    if (!layout().phone || shareView() !== "shelf") return;
    if (!tiles().some((t) => t.screen && t.key === key)) return;
    setOpenShare(key);
    setShareView("open");
    if (tilesEl) tilesEl.scrollTop = 0;
  }
  const onSharePage = (key: string) => {
    const left = layout().places?.[key]?.left;
    return typeof left === "string" && left.startsWith("calc(100%");
  };

  // A LIVE tile brought you here: once the streamer's tile is up, it goes big
  // with their stream big (webcam small), then the request is done.
  createEffect(() => {
    const uid = watchRequest();
    if (!uid) return;
    // a teamed-up player: their stream lives in the team screen, show that big
    const team = teamScreens().find((members) => members.split(",").includes(uid));
    if (team) {
      setFocus(teamKey(team));
      setWatchRequest(undefined);
      return;
    }
    const tile = tiles().find((t) => !t.screen && t.participant.identity === uid);
    if (!tile || !(streamOf(tile.participant) || streamCamOf(tile.participant))) return;
    setFocus(tile.key);
    setSwapped((prev) => new Set(prev).add(uid));
    setWatchRequest(undefined);
  });

  // One tile tree. On a phone it lives in the sliding track; on a desktop it
  // stays the direct grid. The function is created once for this call, so
  // switching the wrapper does not invent a new component type each render.
  function CallTiles() {
    return (
      <>
        <Show when={showingRoomView() && roomCamTrack()}>
          {(track) => (
            <RoomViewTile
              track={track()}
              name={`${props.channel.name} · Room view`}
              small={!spot() && layout().small}
              style={placeOf(ROOM_VIEW_KEY, roomViewCell())}
              onHide={() => hideRoomView(true)}
              onDblClick={() => openBig(ROOM_VIEW_KEY)}
            />
          )}
        </Show>
        <For each={tiles()}>
          {(tile, i) => {
            const pip = () => layout().pipKey === tile.key && !onSharePage(tile.key);
            return (
              <Tile
                style={placeOf(tile.key, cellOf(i()))}
                swap={
                  layout().phone || props.viewOnly
                    ? undefined
                    : {
                        over: dropKey() === tile.key && dragKey() !== tile.key,
                        start: () => setDragKey(tile.key),
                        enter: () => dragKey() && setDropKey(tile.key),
                        end: () => { setDragKey(undefined); setDropKey(undefined); },
                        drop: () => { const from = dragKey(); if (from) swapTiles(from, tile.key); },
                      }
                }
                onDblClick={() => openBig(tile.key)}
                onPress={layout().phone && tile.screen ? () => enterShare(tile.key) : undefined}
                shareSlot={onSharePage(tile.key)}
                pip={pip()}
                onPipDrop={setPip}
                onFrame={(wide) => {
                  rememberFrame(tile.key, wide);
                  if (pip()) setPipWide(wide);
                }}
                tile={tile}
                version={version()}
                name={tile.screen ? `${nameOf(tile.participant)}'s ${screenLabel(tile)}` : nameOf(tile.participant)}
                profile={props.profiles.get(tile.participant.identity)}
                speaking={!tile.screen && speaking().has(tile.participant.identity)}
                flashing={!tile.screen && flashing().has(tile.participant.identity)}
                onAttention={
                  props.viewOnly || tile.screen
                    ? undefined
                    : () => void callAttention(tile.participant.isLocal ? undefined : tile.participant.identity)
                }
                held={!tile.screen && held().has(tile.participant.identity)}
                roomFace={tile.screen ? undefined : roomFaceOf(tile.participant.identity)}
                canZoom={Boolean(spot()) && tile.screen && focus() === tile.key}
                zoomed={zoomOn() && focus() === tile.key}
                onToggleZoom={() => setZoomOn((on) => !on)}
                forceOff={tile.participant.isLocal && !tile.screen && camWant() === false}
                talkers={tile.screen ? undefined : (talkers().map.get(tile.participant.identity) ?? []).map((uid) => ({ uid, name: personName(uid), profile: props.profiles.get(uid) }))}
                talkColor={tile.screen ? undefined : talkers().colors.get(tile.participant.identity)}
                onTalk={!props.viewOnly && !tile.screen && !tile.participant.isLocal ? () => toggleTalk(tile.participant.identity) : undefined}
                curtain={tile.screen ? 0 : curtainOf(tile.participant)}
                curtainColor={curtainColorOf(tile.participant)}
                onCurtain={!tile.screen && tile.participant.isLocal && !props.viewOnly ? dragCurtain : undefined}
                neighbor={tile.screen ? 0 : neighborOf(tile.participant)}
                lift={liftOf(tile.participant)}
                tilt={tiltOf(tile.participant)}
                onLift={!tile.screen && tile.participant.isLocal && !props.viewOnly ? (lift, done) => moveBlinds({ lift }, done) : undefined}
                dress={!tile.screen && tile.participant.isLocal && !props.viewOnly ? myDress() : undefined}
                onRemove={
                  canRemoveFromCall() && !props.viewOnly && !tile.screen && !tile.participant.isLocal
                    ? () => setRemoveAsk({ uid: tile.participant.identity, name: nameOf(tile.participant) })
                    : undefined
                }
                stream={
                  tile.screen || inTeam().has(tile.participant.identity) || isBroadcastRoom(tvKey())
                    ? undefined
                    : (streamOf(tile.participant) ?? streamCamOf(tile.participant))
                }
                swapped={swapped().has(tile.participant.identity)}
                onSwap={() => swap(tile.participant.identity)}
                streamColor={streamGlow().get(tile.participant.identity)}
                reactBoard={reactBoard}
                sidOf={sidOf}
                onReact={props.viewOnly ? undefined : sendReaction}
                corner={corners().get(tile.participant.identity) ?? "tl"}
                onCorner={(corner) => setCorner(tile.participant.identity, corner)}
                insetSize={insetSizes().get(tile.participant.identity) ?? INSET_MAX}
                onInsetSize={(size) => setInsetSize(tile.participant.identity, size)}
              />
            );
          }}
        </For>
        {/* people standing in the 3D room but not in the call: their webcams too */}
        <For each={loneRoomFaces()}>
          {([name, track], i) => (
            <RoomFaceTile
              style={placeOf(faceKey(name), cellOf(tiles().length + i()))}
              onDblClick={() => openBig(faceKey(name))}
              track={track}
              name={`${roomFaceName(name)} · in room`}
              username={[...props.profiles.values()].find(p => roomName(p.username || "") === name)?.username}
              color={roomFaceColor(name)}
            />
          )}
        </For>
        {/* a team's screen: each member's stream for 10 s in turn */}
        <For each={teamScreens()}>
          {(members, i) => (
            <TeamScreen
              style={placeOf(teamKey(members), cellOf(tiles().length + loneRoomFaces().length + i()))}
              onDblClick={() => openBig(teamKey(members))}
              uids={members.split(",")}
              streamFor={streamFor}
              reactBoard={reactBoard}
              sidOf={sidOf}
              onReact={props.viewOnly ? undefined : sendReaction}
              profileOf={(uid) => props.profiles.get(uid)}
              nameOf={(uid) => displayName(props.profiles.get(uid))}
            />
          )}
        </For>
      </>
    );
  }

  function StreamMenu() {
    return (
      <div
        class="cam-wrap"
        onKeyDown={(e) => {
          if (e.key === "Escape" && streamMenu()) {
            setStreamMenu(false);
            e.preventDefault();
          }
        }}
      >
        <button
          type="button"
          class="dock-btn icon-only"
          aria-pressed={streamCamOn()}
          aria-haspopup="menu"
          aria-expanded={streamMenu()}
          title={streamCamBusy() ? "Starting…" : streamCamOn() ? "Stream is on" : "Stream: show another webcam as its own screen"}
          aria-label="Stream"
          onClick={() => openStreamMenu()}
        >
          <DockFace kind="stream" word={streamCamBusy() ? "Starting" : "Stream"} full={streamCamBusy() ? "Starting…" : "Stream ▴"} />
        </button>
        <Show when={streamMenu()}>
          <div class="dock-menu" role="menu" aria-label="Stream">
            <Show when={camListBusy() && camList().length === 0}>
              <button type="button" disabled>
                <span>Finding webcams…</span>
              </button>
            </Show>
            <For each={camList()}>
              {(cam) => (
                <button type="button" role="menuitem" onClick={() => void chooseStreamCam(cam.id)}>
                  <span>{cam.label}</span>
                  <span aria-hidden="true">{usingStream(cam) ? "✓" : ""}</span>
                </button>
              )}
            </For>
            <Show when={team()}>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setStreamMenu(false);
                  leaveTeam();
                }}
              >
                <span>Leave the team</span>
              </button>
            </Show>
            <Show when={streamCamOn() && !camListBusy()}>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setStreamMenu(false);
                  void stopStreamCam();
                }}
              >
                <span>Stream off</span>
              </button>
            </Show>
          </div>
        </Show>
      </div>
    );
  }

  const [offerFeatured, setOfferFeatured] = createSignal(false);
  const answerFeatured = (featured: "on" | "off") => {
    setCallLook({ featured });
    setOfferFeatured(false);
  };

  // A tablet's videochat stays sideways (Kaalob): held upright, a card asks to turn it.
  // A tablet = a touch screen whose short side is not a phone's (the screen, not the
  // window, so a split-screen window still counts). Browsers only lock the turn in
  // full screen or an installed app; elsewhere the lock fails quietly and the card does it.
  const tabletScreen = COARSE_POINTER && Math.min(screen.width, screen.height) >= PHONE_SHORT;
  const portraitQuery = typeof window !== "undefined" ? window.matchMedia("(orientation: portrait)") : undefined;
  const [upright, setUpright] = createSignal(Boolean(portraitQuery?.matches));
  if (portraitQuery) {
    const onTurn = () => setUpright(portraitQuery.matches);
    portraitQuery.addEventListener("change", onTurn);
    onCleanup(() => portraitQuery.removeEventListener("change", onTurn));
  }
  createEffect(() => {
    if (!tabletScreen || !room() || props.viewOnly) return;
    const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    orientation.lock?.("landscape").catch(() => {});
    onCleanup(() => {
      try {
        screen.orientation.unlock();
      } catch {
        /* nothing was locked */
      }
    });
  });
  const askSideways = () => tabletScreen && Boolean(room()) && !props.viewOnly && upright();

  return (
    <div class="voice" classList={{ phone: Boolean(room()) && layout().phone }}>
      <Show when={askSideways()}>
        <div class="turn-sideways" role="alertdialog" aria-label="Turn your tablet sideways">
          <div class="turn-sideways-tablet" aria-hidden="true" />
          <p class="turn-sideways-title">Turn your tablet sideways</p>
          <p class="turn-sideways-text">The videochat works sideways (landscape).</p>
          <button type="button" class="btn turn-sideways-leave" onClick={() => (props.onLeave ? props.onLeave() : leave())}>
            Leave the call
          </button>
        </div>
      </Show>
      <Modal title="GTA6 background" open={offerFeatured() && !callLook().featured} onClose={() => setOfferFeatured(false)}>
        <img class="featured-offer-picture" src={FEATURED_PICTURE} alt="Palm trees at sunset in pink, purple and blue" />
        <p class="modal-text">Node Lounge has a featured videochat background. Turn it on? Only you see it.</p>
        <p class="modal-text">You can turn it off any time in Settings › Appearance › Node Lounge background.</p>
        <div class="featured-offer-actions">
          <button class="btn" type="button" onClick={() => answerFeatured("off")}>No thanks</button>
          <button class="btn primary" type="button" onClick={() => answerFeatured("on")}>Enable GTA6 background</button>
        </div>
      </Modal>
      <Show
        when={room()}
        fallback={
          <div class="voice-lobby">
            <h2>◉ {props.channel.name}</h2>
            <p>Voice and video. Your mic and camera stay off until you turn them on.</p>
            <button class="btn primary" type="button" disabled={joining()} onClick={() => void join()}>
              {joining() ? "Joining…" : "Join"}
            </button>
            {statusChip()}
            <Show when={error()}>
              <p class="form-error">{error()}</p>
            </Show>
          </div>
        }
      >
        <div
          class="tiles"
          classList={{
            spotlight: Boolean(spot()),
            narrow: !spot() && layout().narrow,
            placed: !spot() && !layout().phone && Boolean(layout().places),
            phone: layout().phone,
            "phone-scroll": layout().phone && layout().scroll,
            "share-away": shareOn(),
          }}
          ref={watchBox}
          style={spot() || layout().phone ? {} : layout().grid}
        >
          <Show when={broadcastBig()}>
            {(style) => (
              <div class="broadcast-big" style={style()}>
                <LivingRoomBroadcast
                  track={broadcastTrack}
                  serverId={props.serverId}
                  channel={props.channel}
                  zoom={phoneNow() && box().w >= box().h ? (TV_SIDE ? SIDE_ROOM.zoom : SIDEWAYS_ROOM_ZOOM) : 1}
                  shiftDown={phoneNow() && box().w >= box().h ? (TV_SIDE ? SIDE_ROOM.shiftDown : SIDEWAYS_ROOM_SHIFT) : 0}
                  shiftLeft={phoneNow() && box().w >= box().h && TV_SIDE ? SIDE_ROOM.shiftLeft : 0}
                />
              </div>
            )}
          </Show>
          <Show
            when={layout().phone}
            fallback={<CallTiles />}
          >
            <div
              class="phone-track"
              classList={{ dragging: shareDragging() }}
              style={{
                ...(layout().scroll ? layout().grid : {}),
                transform: shareShift(),
              }}
              onPointerDown={shareDown}
              onPointerMove={shareMove}
              onPointerUp={shareUp}
              onPointerCancel={shareUp}
              onTouchStart={() => {
                pagerOwnsTouch = false;
              }}
              onTouchMove={(e) => {
                if (pagerOwnsTouch) e.stopPropagation();
              }}
              onTouchEnd={(e) => {
                if (!pagerOwnsTouch) return;
                pagerOwnsTouch = false;
                e.stopPropagation();
              }}
              onTouchCancel={(e) => {
                if (!pagerOwnsTouch) return;
                pagerOwnsTouch = false;
                e.stopPropagation();
              }}
            >
              <CallTiles />
            </div>
          </Show>
        </div>
        {statusChip()}
        {/* a message about the call (OBS has no sound, the camera could not start...): a small
            window over the videochat, there until its x is clicked, as in the desktop app (Kaalob),
            not a red line under the tiles */}
        <Show when={error()}>
          <div class="call-note-anchor">
            <div class="call-note" role="alert">
              <b aria-hidden="true">!</b>
              <span>{error()}</span>
              <button type="button" class="icon-btn" title="Close this message" aria-label="Close this message" onClick={() => setError("")}>
                ✕
              </button>
            </div>
          </div>
        </Show>
        <Show when={watchToast()}>
          {(t) => (
            <div class="watch-toast" role="status" aria-live="polite">
              <span class="avatar" style={faceStyle(props.profiles.get(t().uid))}>{faceText(props.profiles.get(t().uid), t().name)}</span>
              {t().name} is watching
            </div>
          )}
        </Show>
        <Show when={watching() && !props.viewOnly}>
          <p class="watch-note">You are watching. Your camera and mic are off. Chat and reactions still work.</p>
        </Show>
        <div class="dock" classList={{ hidden: Boolean(props.viewOnly) }}>
          {/* Lock mode, as in the desktop app: the sidebars stop sliding in from the edges; click again to let them */}
          <Show when={!layout().phone && !props.viewOnly}>
            <button
              type="button"
              class="dock-btn icon-only"
              aria-pressed={sidebarsLocked() ? true : undefined}
              title={sidebarsLocked() ? "Unlock: let the sidebars slide in again" : "Lock: keep the sidebars from sliding in"}
              aria-label={sidebarsLocked() ? "Unlock the sidebars" : "Lock the sidebars"}
              onClick={() => setSidebarsLocked(!sidebarsLocked())}
            >
              <span class="dock-glyph" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="5" y="11" width="14" height="10" rx="2" />
                  <path d={sidebarsLocked() ? "M8 11V7a4 4 0 0 1 8 0v4" : "M8 11V7a4 4 0 0 1 7.6-1.8"} />
                </svg>
              </span>
              <span class="dock-word">{sidebarsLocked() ? "Locked" : "Lock"}</span>
              <span class="dock-full">{sidebarsLocked() ? "Locked" : "Lock"}</span>
            </button>
          </Show>
          {/* Spectate: no mic, camera or share; one button turns you into a full member */}
          <Show when={watching()}>
            <button type="button" class="dock-btn watch-switch" onClick={() => void stopWatching()}>
              Switch to videochat
            </button>
          </Show>
          <Show when={!watching()}>
          {/* mic and camera: an icon, not words (Kaalob). The words are the tooltip. */}
          <button type="button" class="dock-btn icon-only onoff" aria-pressed={micOn()} title={micOn() ? "Mic on" : "Mic off"} aria-label={micOn() ? "Mic on" : "Mic off"} onClick={() => void toggle("mic")}>
            <DockFace kind={micOn() ? "mic" : "mic-off"} word={micOn() ? "Mic" : "Muted"} full={micOn() ? "Mic on" : "Mic off"} />
          </button>
          <Show
            when={props.camera}
            fallback={
              <>
                <button
                  type="button"
                  class="dock-btn icon-only onoff"
                  aria-pressed={camShown()}
                  title={camWant() === true && !camOn() ? "Starting camera…" : camShown() ? "Camera on" : "Camera off"}
                  aria-label={camWant() === true && !camOn() ? "Starting camera" : camShown() ? "Camera on" : "Camera off"}
                  onClick={() => void toggle("cam")}
                >
                  <DockFace
                    kind={camShown() ? "cam" : "cam-off"}
                    word={camWant() === true && !camOn() ? "Starting" : "Camera"}
                    full={camWant() === true && !camOn() ? "Starting camera…" : camShown() ? "Camera on" : "Camera off"}
                  />
                </button>
                {/* a phone or a tablet only: its front or its back camera */}
                <Show when={COARSE_POINTER}>
                  <button
                    type="button"
                    class="dock-btn icon-only"
                    disabled={flipBusy()}
                    title={camFacing() === "user" ? "Front camera. Tap for the back camera" : "Back camera. Tap for the front camera"}
                    aria-label={camFacing() === "user" ? "Front camera. Switch to the back camera" : "Back camera. Switch to the front camera"}
                    onClick={() => void flipCamera()}
                  >
                    <span class="dock-glyph" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M4 8h3l1.5-2h7L17 8h3v11H4z" />
                        <path d="M9.2 13.5a3 3 0 0 1 5.3-1.6M14.8 13.5a3 3 0 0 1-5.3 1.6" />
                        <path d="M14.6 10.4v1.6H13M9.4 16.6V15H11" />
                      </svg>
                    </span>
                    <span class="dock-word">{camFacing() === "user" ? "Front" : "Back"}</span>
                    <span class="dock-full">{camFacing() === "user" ? "Front camera" : "Back camera"}</span>
                  </button>
                </Show>
                <Show when={!coarsePhone()}>
                  <StreamMenu />
                </Show>
              </>
            }
          >
            {(cam) => (
              <button type="button" class="dock-btn icon-only onoff" aria-pressed={cam().on} title={cam().on ? "Camera on" : "Camera off"} aria-label={cam().on ? "Camera on" : "Camera off"} onClick={() => cam().toggle()}>
                <DockFace kind={cam().on ? "cam" : "cam-off"} word="Camera" full={cam().on ? "Camera on" : "Camera off"} />
              </button>
            )}
          </Show>
          {/* one Share screen button; its menu shares (or stops) screen 1 and 2 */}
          <Show when={!noShare()}>
          <div
            class="share-wrap"
            classList={{ hidden: !CAN_SHARE }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && shareMenu()) {
                setShareMenu(false);
                e.preventDefault();
              }
            }}
          >
            <button
              type="button"
              class="dock-btn icon-only"
              aria-pressed={sharedCount() > 0}
              aria-haspopup="menu"
              aria-expanded={shareMenu()}
              title={sharedCount() === 0 ? "Share screen" : `Sharing ${sharedCount()}`}
              aria-label="Share screen"
              onClick={() => setShareMenu(!shareMenu())}
            >
              <DockFace
                kind="share"
                word={sharedCount() === 0 ? "Share" : "Sharing"}
                full={sharedCount() === 0 ? "Share screen ▴" : `Sharing ${sharedCount()} ▴`}
              />
            </button>
            <Show when={shareMenu()}>
              <div class="dock-menu" role="menu" aria-label="Share screen">
                {/* Go Live, then a Stop for each thing you share now */}
                <Show when={sharedCount() < shareSlots.length}>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShareMenu(false);
                      setGoLiveOpen(true);
                    }}
                  >
                    <span>Go Live...</span>
                  </button>
                </Show>
                <For each={shareSlots.filter((slot) => slotUsed(slot))}>
                  {(slot) => (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShareMenu(false);
                        void stopSlot(slot);
                      }}
                    >
                      <span>Stop {shareNames()[slot] ?? (slot === OBS_SCREEN ? "OBS" : "screen")}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
          </Show>
          </Show>
          <Show when={roomCamTrack() && roomViewHidden() && !props.noRoomViewTile && !layout().phone}>
            <button type="button" class="dock-btn" onClick={() => hideRoomView(false)}>
              Room view
            </button>
          </Show>
          {/* an X, not the word (Kaalob); "Disconnect" shows on hover. A phone keeps its icon and "Leave". */}
          <button type="button" class="dock-btn leave" title="Disconnect" aria-label="Disconnect" onClick={() => (props.onLeave ? props.onLeave() : leave())}>
            <DockFace kind="leave" word="Leave" full="✕" />
          </button>
        </div>
        <GoLiveDialog open={goLiveOpen()} onClose={() => setGoLiveOpen(false)} onGo={(pick) => void goLive(pick)} />
        <Modal title="Remove from call" open={Boolean(removeAsk())} onClose={() => setRemoveAsk(undefined)}>
          <p class="modal-text">Remove {removeAsk()?.name} from this call? They are only disconnected, and can join again.</p>
          <div class="modal-actions">
            {/* No comes first: it is the one the keyboard lands on, so Enter does not remove anyone */}
            <button type="button" class="dock-btn" onClick={() => setRemoveAsk(undefined)}>
              No, keep them
            </button>
            <button type="button" class="dock-btn leave" disabled={removing()} onClick={() => void confirmRemove()}>
              {removing() ? "Removing…" : "Yes, remove"}
            </button>
          </div>
        </Modal>
        <Modal title="Team up" open={teamOffer()} onClose={() => setTeamOffer(false)}>
          <p class="modal-text">Team up with someone who is live? They have to say yes. Up to 5 streamers in one team. Your face cameras stay on.</p>
          <div class="team-picks">
            <For each={otherStreamers()}>
              {(p) => {
                const size = () => teamWith(p.identity).length;
                const full = () => size() >= TEAM_MAX;
                return (
                  <button type="button" class="dock-btn" disabled={full()} onClick={() => void askTeam(p.identity)}>
                    {nameOf(p)}
                    {size() > 1 ? ` + ${size() - 1}` : ""}
                    {full() ? " (full)" : ""}
                  </button>
                );
              }}
            </For>
          </div>
          <div class="modal-actions">
            <button type="button" class="dock-btn" onClick={() => setTeamOffer(false)}>
              No
            </button>
          </div>
        </Modal>
        <Modal title="Team up" open={Boolean(teamWait())} onClose={cancelAsk}>
          <p class="modal-text">Waiting for {teamWait() ? personName(teamWait()!) : "them"} to say yes.</p>
          <div class="modal-actions">
            <button type="button" class="dock-btn" onClick={cancelAsk}>
              Cancel
            </button>
          </div>
        </Modal>
        <Modal title="Team up" open={Boolean(teamAsk())} onClose={() => void answerTeam(false)}>
          <p class="modal-text">
            {teamAsk() ? personName(teamAsk()!) : "Someone"} {myTeam().length > 1 ? "wants to join your team" : "wants to team up"}. One screen shows each stream for 10 seconds.
          </p>
          <div class="modal-actions">
            <button type="button" class="dock-btn" onClick={() => void answerTeam(false)}>
              No
            </button>
            <button type="button" class="dock-btn" onClick={() => void answerTeam(true)}>
              Approve
            </button>
          </div>
        </Modal>
      </Show>
    </div>
  );
}

/**
 * A double-tap for touch screens (some phones never send a double-click):
 * two taps within 320 ms. Mouse clicks are left to onDblClick.
 */
function doubleTap(handler: () => void) {
  let last = 0;
  return (e: PointerEvent) => {
    if (e.pointerType === "mouse") return;
    const now = performance.now();
    if (now - last < 320) {
      last = 0;
      handler();
    } else last = now;
  };
}

// Phone browsers cannot share a screen: hide Share screen there.
// Stream (a second webcam) is hidden on a phone too, but for a different
// reason - it is desktop rig gear, gated on coarsePhone() below, not this.
const CAN_SHARE = typeof navigator.mediaDevices?.getDisplayMedia === "function";

/** Attention's symbol: a screen that is flashing, which is what it does to your tile */
function AttentionIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="6.5" y="8" width="11" height="8" rx="1.5" />
      <path d="M12 2.8v2.4M12 18.8v2.4M2.6 12h1.9M19.5 12h1.9" />
      <path d="M4.6 5.2l1.7 1.5M19.4 5.2l-1.7 1.5M4.6 18.8l1.7-1.5M19.4 18.8l-1.7-1.5" />
    </svg>
  );
}

function DockFace(props: { kind: "mic" | "mic-off" | "cam" | "cam-off" | "stream" | "share" | "look" | "remove" | "leave"; word: string; full: string }) {
  return (
    <>
      <span class="dock-glyph" aria-hidden="true">
        {dockIcon(props.kind)}
      </span>
      <span class="dock-word">{props.word}</span>
      <span class="dock-full">{props.full}</span>
    </>
  );
}

function dockIcon(kind: "mic" | "mic-off" | "cam" | "cam-off" | "stream" | "share" | "look" | "remove" | "leave") {
  const pen = {
    viewBox: "0 0 24 24",
    fill: "none" as const,
    stroke: "currentColor",
    "stroke-width": 1.8,
    "stroke-linecap": "round" as const,
    "stroke-linejoin": "round" as const,
  };
  if (kind === "mic" || kind === "mic-off") {
    return (
      <svg {...pen}>
        <rect x="9" y="2.5" width="6" height="11" rx="3" />
        <path d="M6 11a6 6 0 0 0 12 0" />
        <path d="M12 17v3.5M8 21h8" />
        {kind === "mic-off" ? <path d="M4 4l16 16" /> : null}
      </svg>
    );
  }
  if (kind === "cam" || kind === "cam-off") {
    return (
      <svg {...pen}>
        <rect x="2.5" y="6.5" width="12.5" height="11" rx="2" />
        <path d="M15 10.5 21 7.5v9L15 13.5z" />
        {kind === "cam-off" ? <path d="M4 4l16 16" /> : null}
      </svg>
    );
  }
  if (kind === "stream") {
    return (
      // Stream (Kaalob): a screen with a small tile inside it, which is what a stream looks like here
      <svg {...pen}>
        <rect x="2.5" y="4.5" width="19" height="15" rx="2" />
        <rect x="11.5" y="7.5" width="7" height="5.5" rx="1" />
      </svg>
    );
  }
  if (kind === "share") {
    return (
      // Share screen (Kaalob): two screens, one over the other
      <svg {...pen}>
        <path d="M7 8.5V6.5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-2" />
        <rect x="3" y="8.5" width="14" height="11" rx="2" />
      </svg>
    );
  }
  if (kind === "look") {
    return (
      // Attention (Kaalob): a screen that is flashing, which is what it does to your tile
      <AttentionIcon />
    );
  }
  if (kind === "remove") {
    return (
      <svg {...pen}>
        <circle cx="9" cy="8" r="3.2" />
        <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" />
        <path d="M17 9h5" />
      </svg>
    );
  }
  return (
    <svg {...pen}>
      <path d="M10 7V5H5v14h5" />
      <path d="M10 12h9" />
      <path d="m16 8.5 3.5 3.5L16 15.5" />
    </svg>
  );
}

// A team screen shows each member this long, then the next (Kaalob).
const TEAM_TURN_MS = 10_000;

// The crossfade from one teammate's stream to the next (Kaalob).
const TEAM_FADE_MS = 1000;

/**
 * Teamed-up streamers: one screen in the call, each stream for 10 s in turn.
 * The next stream fades in over the current one (two videos, both playing
 * through the fade, so it never goes black). Instead of a name, every
 * teammate's profile photo sits in a row; the one playing now is bigger
 * and glows. Click a photo to stay on that player's stream; click it again
 * to go back to the rotation.
 */
function TeamScreen(props: {
  uids: string[];
  streamFor: (uid: string) => Track | undefined;
  profileOf: (uid: string) => Profile | undefined;
  nameOf: (uid: string) => string;
  style: JSX.CSSProperties;
  onDblClick: () => void;
  reactBoard: ReactBoard;
  sidOf: (track: Track | undefined) => string | undefined;
  onReact?: (sid: string, what: string, x: number, y: number) => void;
}) {
  const videos: HTMLVideoElement[] = [];
  // which of the two videos is in front, and the track each one shows
  const [front, setFront] = createSignal(0);
  const shown: (Track | undefined)[] = [undefined, undefined];
  const [turn, setTurn] = createSignal(0);
  // a clicked face: stay on that stream until the same face is clicked again
  const [locked, setLocked] = createSignal<string | undefined>();
  const timer = window.setInterval(() => {
    if (!locked()) setTurn((t) => t + 1);
  }, TEAM_TURN_MS);
  onCleanup(() => window.clearInterval(timer));
  createEffect(() => {
    const lock = locked();
    if (lock && !props.uids.includes(lock)) setLocked(undefined);
  });
  const current = () => {
    const lock = locked();
    if (lock && props.uids.includes(lock)) return lock;
    return props.uids[turn() % props.uids.length];
  };
  // Click the face that is already locked to let the 10 s rotation resume
  // from that player. Click any other face to hold their stream instead.
  function toggleLock(uid: string, e: MouseEvent) {
    e.stopPropagation();
    setLocked((cur) => {
      if (cur === uid) {
        const i = props.uids.indexOf(uid);
        if (i >= 0) setTurn(i);
        return undefined;
      }
      return uid;
    });
  }
  const track = () => props.streamFor(current());
  const strobe = () => {
    const sid = props.sidOf(track());
    return sid ? props.reactBoard.flashing().get(sid) : undefined;
  };
  let fadeTimer = 0;
  createEffect(() => {
    const t = track();
    if (!t) return;
    const now = front();
    if (shown[now] === t) return;
    if (!shown[now]) {
      // the first stream: straight in, no fade
      t.attach(videos[now]);
      shown[now] = t;
      return;
    }
    // the next stream goes into the back video, then fades in once it has a picture
    const back = 1 - now;
    const video = videos[back];
    if (shown[back] && shown[back] !== shown[now]) shown[back]!.detach(video);
    t.attach(video);
    shown[back] = t;
    const swap = () => {
      setFront(back);
      // after the fade, let the old one go (unless the same stream is still in front)
      window.clearTimeout(fadeTimer);
      fadeTimer = window.setTimeout(() => {
        const old = shown[now];
        if (old && old !== shown[back]) old.detach(videos[now]);
        shown[now] = undefined;
      }, TEAM_FADE_MS + 100);
    };
    if (video.readyState >= 2) swap();
    else video.addEventListener("loadeddata", swap, { once: true });
  });
  onCleanup(() => {
    window.clearTimeout(fadeTimer);
    shown.forEach((t, i) => t?.detach(videos[i]));
  });
  return (
    <article class="tile team-screen" classList={{ "react-strobe": Boolean(strobe()) }} style={{ ...props.style, ...(strobe() ? { "--flash": strobe() } : {}) }} onDblClick={props.onDblClick} onPointerUp={doubleTap(props.onDblClick)}>
      <video ref={(el) => (videos[0] = el)} class="team-video" classList={{ front: front() === 0 }} autoplay playsinline muted />
      <video ref={(el) => (videos[1] = el)} class="team-video" classList={{ front: front() === 1 }} autoplay playsinline muted />
      <Show when={props.sidOf(track())} keyed>
        {(sid) => <ReactionLayer board={props.reactBoard} sid={sid} video={() => videos[front()]} onSend={props.onReact && ((what, x, y) => props.onReact!(sid, what, x, y))} />}
      </Show>
      <span class="team-players">
        <span class="live-dot" aria-hidden="true" />
        <For each={props.uids}>
          {(uid) => (
            <button
              type="button"
              class="team-face"
              classList={{ on: uid === current(), locked: uid === locked() }}
              style={faceStyle(props.profileOf(uid))}
              title={uid === locked() ? `Locked on ${props.nameOf(uid)}. Click again to unlock.` : `Watch ${props.nameOf(uid)}`}
              aria-label={uid === locked() ? `Locked on ${props.nameOf(uid)}. Click again to unlock.` : `Watch ${props.nameOf(uid)}`}
              aria-pressed={uid === locked()}
              onClick={(e) => toggleLock(uid, e)}
              onDblClick={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
            >
              {faceText(props.profileOf(uid), props.nameOf(uid))}
            </button>
          )}
        </For>
      </span>
    </article>
  );
}

/** A webcam from someone standing in the 3D room, shown like a call tile. */
function RoomFaceTile(props: {
  track: RemoteTrack;
  name: string;
  color: string;
  username?: string;
  style: JSX.CSSProperties;
  onDblClick: () => void;
}) {
  let video: HTMLVideoElement | undefined;
  createEffect(() => {
    const t = props.track;
    if (!video) return;
    t.attach(video);
    onCleanup(() => t.detach(video!));
  });
  return (
    <article class="tile in-room" style={props.style} onDblClick={props.onDblClick} onPointerUp={doubleTap(props.onDblClick)}>
      <video ref={video} autoplay playsinline muted />
      <span class="tile-name">{props.name}<DeveloperBadge username={props.username} /></span>
    </article>
  );
}

/** The 3D room's live camera: a 16:9 tile like everyone's, small beside 4+ people. */
function RoomViewTile(props: {
  onDblClick: () => void;
  track: RemoteTrack;
  name: string;
  small: boolean;
  style: JSX.CSSProperties;
  onHide: () => void;
}) {
  let video: HTMLVideoElement | undefined;
  createEffect(() => {
    const t = props.track;
    if (!video) return;
    t.attach(video);
    onCleanup(() => t.detach(video!));
  });
  return (
    <article
      class="tile room-view"
      classList={{ small: props.small }}
      style={props.style}
      onDblClick={props.onDblClick}
      onPointerUp={doubleTap(props.onDblClick)}
    >
      <video ref={video} autoplay playsinline muted />
      <button class="room-view-hide" type="button" title="Hide the room view" onClick={props.onHide}>
        Hide
      </button>
      <span class="tile-name">
        <span class="live-dot" aria-hidden="true" /> {props.name}
      </span>
    </article>
  );
}

function Tile(props: {
  /** drag this tile onto another one and the two switch places (not on a phone) */
  swap?: { over: boolean; start: () => void; enter: () => void; end: () => void; drop: () => void };
  onDblClick: () => void;
  /** a single tap that did not turn into a drag. Phone shares use this to enter. */
  onPress?: () => void;
  /** this tile is drawn on the phone's share page, even inside a scrolling column */
  shareSlot?: boolean;
  style: JSX.CSSProperties;
  tile: TileInfo;
  version: number;
  name: string;
  profile?: Profile;
  speaking: boolean;
  /** their webcam from the 3D room, shown while their call camera is off */
  roomFace?: RemoteTrack;
  /** your own camera, already switched off (it is still stopping) */
  forceOff?: boolean;
  /** you run this server: a Remove button on this person's tile (it asks first) */
  onRemove?: () => void;
  /** the people talking to this person right now: their pictures go beside the name */
  talkers?: { uid: string; name: string; profile?: Profile }[];
  /** their pair's color: the name banner glows in it, the same on both people's tiles */
  talkColor?: string;
  /** a click on this person's name: you are talking to them (again: not any more) */
  onTalk?: () => void;
  /** they asked for attention: a white strobe around the tile */
  flashing?: boolean;
  /** the attention icon in the bottom right corner: on someone else, your tile flashes on their
      screen; on your own, it flashes for everyone */
  onAttention?: () => void;
  /** their phone is turning: keep the last good frame on screen for a moment */
  held?: boolean;
  /** their stream (stream mode): a small picture on their tile */
  stream?: Track;
  /** the stream big and the webcam small (double-click the small one) */
  swapped?: boolean;
  onSwap?: () => void;
  /** the corner the small picture sits in; dragging it picks another */
  corner?: InsetCorner;
  onCorner?: (corner: InsetCorner) => void;
  /** the small picture's width in % of the tile (INSET_MIN to INSET_MAX) */
  insetSize?: number;
  onInsetSize?: (size: number) => void;
  /** this tile is a shared screen opened big: offer the 50% mouse zoom */
  canZoom?: boolean;
  zoomed?: boolean;
  onToggleZoom?: () => void;
  /** phone 1-on-1: this tile is your camera, dragged onto an edge of the call */
  pip?: boolean;
  onPipDrop?: (spot: PipSpot) => void;
  /** your camera's own picture: wide when landscape, tall when portrait */
  onFrame?: (wide: boolean) => void;
  /** how far their curtains are drawn over their picture (0 = open, 1 = closed), and in which color */
  curtain?: number;
  curtainColor?: string;
  /** your own tile: you drag the curtains */
  onCurtain?: (closed: number, done: boolean) => void;
  /** neighbor mode: which of the six looks they wear (0 = none), and their blinds if they moved them */
  neighbor?: number;
  lift?: number;
  tilt?: number;
  /** your own window: you drag the blinds */
  onLift?: (lift: number, done: boolean) => void;
  /** your own tile: the gear with its settings (curtain color, neighbor mode, the slats) */
  dress?: TileDress;
  /** they are streaming: the color of the dot by their name and of their streaming screen's glow */
  streamColor?: string;
  /** reactions on their streaming screen */
  reactBoard: ReactBoard;
  sidOf: (track: Track | undefined) => string | undefined;
  onReact?: (sid: string, what: string, x: number, y: number) => void;
}) {
  let video: HTMLVideoElement | undefined;
  // neighbor mode: their tile is a house window, with them behind it
  const look = () => (props.tile.screen ? undefined : NEIGHBOR_LOOKS[props.neighbor ?? 0]);
  let inset: HTMLVideoElement | undefined;
  const track = (): Track | undefined => {
    void props.version;
    const pub = props.tile.publication;
    if (props.forceOff) return undefined;
    if (pub && !pub.isMuted && pub.track) return pub.track;
    // Their room webcam stands in only while they have never turned the call
    // camera on. Once they press Camera off (a muted camera), off means off.
    return pub ? undefined : props.roomFace;
  };

  // Stream mode: the big picture and the small one, swapped on double-click.
  const swapped = () => Boolean(props.stream && props.swapped);
  const big = () => (swapped() ? props.stream : track());
  const small = () => (props.stream ? (swapped() ? track() : props.stream) : undefined);
  // the whole tile is their streaming screen: a shared screen, or their Stream swapped into the big picture
  const bigStream = () => props.tile.screen || swapped();
  const bigSid = () => (bigStream() ? props.sidOf(big()) : undefined);
  const smallSid = () => (swapped() ? undefined : props.sidOf(small()));
  // someone reacted to your stream: it strobes like Attention, in your streaming color
  const strobe = (sid: string | undefined) => (sid ? props.reactBoard.flashing().get(sid) : undefined);

  createEffect(() => {
    const t = big();
    const el = video;
    if (!t || !el) return;
    t.attach(el);
    const report = () => {
      if (el.videoWidth) props.onFrame?.(el.videoWidth >= el.videoHeight);
    };
    el.addEventListener("loadedmetadata", report);
    el.addEventListener("resize", report);
    report();
    onCleanup(() => {
      el.removeEventListener("loadedmetadata", report);
      el.removeEventListener("resize", report);
      t.detach(el);
    });
  });
  createEffect(() => {
    const t = small();
    if (!t || !inset) return;
    t.attach(inset);
    onCleanup(() => t.detach(inset!));
  });

  // A phone that turns sends a moment of stretched, half-turned frames. They are
  // hidden behind black: the picture of that phone fades to black, and fades
  // back in when the turn is done (Kaalob: only the picture that got turned).
  // Someone else's picture stays black for as long as it is held (TURN_HOLD_MS);
  // your own, on your own phone, until your camera has settled: selfTurning, below.
  // The picture keeps playing underneath, so it is live the moment it comes back.
  const ownCamera = () => props.tile.participant.isLocal && !props.tile.screen;

  // Turning your own phone: your picture fades to black, the camera settles into
  // its new shape and the tile takes its new shape and place unseen, then the
  // picture fades back in. No frozen frame, no jump.
  // It comes back as soon as the camera is sending the turned picture (the
  // video says its size changed, a short moment for it to settle), or after
  // 0.6 s if this phone's camera never changes size on a turn, and never later
  // than 1.5 s. A camera that is still handing over (muted) is waited for.
  const [selfTurning, setSelfTurning] = createSignal(false);
  createEffect(() => {
    const el = video;
    if (!el || !ownCamera() || !props.held) return;
    setSelfTurning(true);
    const started = Date.now();
    let reshapedAt = 0;
    const onResize = () => (reshapedAt = Date.now());
    el.addEventListener("resize", onResize);
    const timer = window.setInterval(() => {
      const now = Date.now();
      const age = now - started;
      const camera = (el.srcObject as MediaStream | null)?.getVideoTracks()[0];
      const sending = !camera?.muted;
      const settled = reshapedAt ? now - reshapedAt > 220 : age > 600;
      if (age > 1500 || (sending && settled)) done();
    }, 60);
    const done = () => {
      window.clearInterval(timer);
      el.removeEventListener("resize", onResize);
      setSelfTurning(false);
    };
    onCleanup(done);
  });

  // your own camera as a mirror, unless Settings > Voice & Video turned that off
  // (never in neighbor mode: your window shows you as the others see you)
  const mirrored = () => userPrefs().mirrorCam && props.tile.participant.isLocal && !props.tile.screen && !swapped() && camFacing() === "user" && !look();

  // Zoomed share: 50% larger, and the point under the pointer stays in view.
  const [zoomOrigin, setZoomOrigin] = createSignal("50% 50%");
  createEffect(() => {
    if (props.zoomed) setZoomOrigin("50% 50%");
  });
  function trackZoom(e: PointerEvent) {
    if (!props.zoomed) return;
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = Math.min(100, Math.max(0, ((e.clientX - box.left) / box.width) * 100));
    const y = Math.min(100, Math.max(0, ((e.clientY - box.top) / box.height) * 100));
    setZoomOrigin(`${x}% ${y}%`);
  }

  // Drag the small picture: it follows the pointer, and on letting go it
  // snaps to the corner of the tile the pointer is in.
  const [drag, setDrag] = createSignal<{ x: number; y: number } | undefined>();
  let dragFrom: { x: number; y: number; moved: boolean } | undefined;
  function dragStart(e: PointerEvent) {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragFrom = { x: e.clientX, y: e.clientY, moved: false };
  }
  function dragMove(e: PointerEvent) {
    if (!dragFrom) return;
    const dx = e.clientX - dragFrom.x;
    const dy = e.clientY - dragFrom.y;
    if (!dragFrom.moved && Math.hypot(dx, dy) < 5) return;
    dragFrom.moved = true;
    setDrag({ x: dx, y: dy });
  }
  // Resize: drag the small picture's inner corner (the one toward the middle
  // of the tile). Toward the middle = bigger, toward its own corner = smaller.
  let resizeFrom: { x: number; width: number; tile: number } | undefined;
  function resizeStart(e: PointerEvent) {
    e.stopPropagation();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    const inset = handle.parentElement?.getBoundingClientRect();
    const tile = handle.closest(".tile")?.getBoundingClientRect();
    if (!inset || !tile) return;
    resizeFrom = { x: e.clientX, width: inset.width, tile: tile.width };
  }
  function resizeMove(e: PointerEvent) {
    if (!resizeFrom) return;
    e.stopPropagation();
    const onLeft = (props.corner ?? "tl").endsWith("l");
    const dx = (e.clientX - resizeFrom.x) * (onLeft ? 1 : -1);
    const size = ((resizeFrom.width + dx) / resizeFrom.tile) * 100;
    props.onInsetSize?.(Math.max(INSET_MIN, Math.min(INSET_MAX, size)));
  }
  function resizeEnd(e: PointerEvent) {
    if (resizeFrom) e.stopPropagation();
    resizeFrom = undefined;
  }

  // The tile is moved to another place in the call by its corners only (Kaalob), so a drag on
  // the picture is only ever the curtains or the blinds. A corner pressed: the tile can be dragged.
  const [cornerHeld, setCornerHeld] = createSignal(false);
  createEffect(() => {
    if (!cornerHeld()) return;
    const up = () => setCornerHeld(false);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("dragend", up);
    onCleanup(() => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("dragend", up);
    });
  });
  const tapTile = doubleTap(() => props.onDblClick());
  const insetTap = doubleTap(() => props.onSwap?.());
  // Phone self-view: follow the finger, then sit on the nearest edge.
  const [pipDrag, setPipDrag] = createSignal<{ x: number; y: number } | undefined>();
  let pipFrom: { x: number; y: number; moved: boolean } | undefined;
  let pressFrom: { x: number; y: number } | undefined;
  function pipDown(e: PointerEvent) {
    if (props.onPress) pressFrom = { x: e.clientX, y: e.clientY };
    if (!props.pip) return;
    if ((e.target as HTMLElement).closest(".tile-inset, .inset-resize, .share-zoom")) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pipFrom = { x: e.clientX, y: e.clientY, moved: false };
  }
  function pipMove(e: PointerEvent) {
    if (!pipFrom) return;
    const dx = e.clientX - pipFrom.x;
    const dy = e.clientY - pipFrom.y;
    if (!pipFrom.moved && Math.hypot(dx, dy) < 8) return;
    pipFrom.moved = true;
    setPipDrag({ x: dx, y: dy });
  }
  function pipUp(e: PointerEvent) {
    const from = pipFrom;
    pipFrom = undefined;
    setPipDrag(undefined);
    if (!from?.moved) return;
    e.stopPropagation();
    const stage = (e.currentTarget as HTMLElement).closest(".tiles")?.getBoundingClientRect();
    if (!stage) return;
    props.onPipDrop?.(pipSpotAt(e.clientX - stage.left, e.clientY - stage.top, stage.width, stage.height));
  }
  function dragEnd(e: PointerEvent) {
    // the tile's own double-tap (make it big) must not see this one
    e.stopPropagation();
    const from = dragFrom;
    dragFrom = undefined;
    setDrag(undefined);
    if (!from?.moved) return insetTap(e);
    const tile = (e.currentTarget as HTMLElement).closest(".tile")?.getBoundingClientRect();
    if (!tile) return;
    const top = e.clientY < tile.top + tile.height / 2;
    const left = e.clientX < tile.left + tile.width / 2;
    props.onCorner?.(`${top ? "t" : "b"}${left ? "l" : "r"}` as InsetCorner);
  }

  // A touch screen has no pointer to hover with: a tap on the tile shows its
  // small "more" button for a few seconds (Kaalob: tap to show).
  const [touched, setTouched] = createSignal(false);
  let touchedTimer = 0;
  const touchTile = () => {
    setTouched(true);
    window.clearTimeout(touchedTimer);
    touchedTimer = window.setTimeout(() => setTouched(false), 5000);
  };
  onCleanup(() => window.clearTimeout(touchedTimer));
  // the tile's small "more" menu (Remove lives in it): a click anywhere else closes it
  const [moreOpen, setMoreOpen] = createSignal(false);
  createEffect(() => {
    if (!moreOpen()) return;
    const close = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.(".tile-more")) setMoreOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setMoreOpen(false);
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", esc);
    onCleanup(() => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", esc);
    });
  });
  // their microphone is off (a person's tile only, never a shared screen)
  const micMuted = () => {
    void props.version;
    return !props.tile.screen && !props.tile.participant.isMicrophoneEnabled;
  };
  return (
    <article
      class="tile"
      classList={{
        speaking: props.speaking,
        screen: props.tile.screen,
        "share-slot": props.shareSlot,
        attention: Boolean(props.flashing),
        zoomed: props.zoomed,
        pip: props.pip,
        "swap-over": Boolean(props.swap?.over),
        dragging: Boolean(pipDrag()),
        touched: touched(),
        neighbor: Boolean(look()),
        "stream-glow": Boolean(props.streamColor && bigStream()),
        "react-strobe": Boolean(strobe(bigSid())),
      }}
      style={{
        ...(props.streamColor ? { "--stream": props.streamColor } : {}),
        ...(strobe(bigSid()) ? { "--flash": strobe(bigSid()) } : {}),
        ...props.style,
        ...(pipDrag() ? { transform: `translate(${pipDrag()!.x}px, ${pipDrag()!.y}px)` } : {}),
      }}
      draggable={Boolean(props.swap) && !props.pip && cornerHeld()}
      onDragStart={(e) => {
        if (!props.swap) return;
        e.dataTransfer?.setData("text/plain", "tile");
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        props.swap.start();
      }}
      onDragOver={(e) => {
        if (!props.swap) return;
        e.preventDefault();
        props.swap.enter();
      }}
      onDrop={(e) => {
        if (!props.swap) return;
        e.preventDefault();
        props.swap.drop();
        props.swap.end();
      }}
      onDragEnd={() => props.swap?.end()}
      onDblClick={props.onDblClick}
      // A click or tap anywhere on the tile but its buttons shows all its controls (and the emoji bar
      // on a shared screen) for 5 seconds, even without the mouse on it (Kaalob: good for tablets).
      onClick={(e) => {
        if ((e.target as Element | null)?.closest?.("button, a, input, select, textarea, [role=\"button\"], [role=\"menu\"]")) return;
        touchTile();
      }}
      onPointerDown={pipDown}
      onPointerUp={(e) => {
        if (pipFrom || pipDrag()) {
          pressFrom = undefined;
          pipUp(e);
          return;
        }
        tapTile(e);
        const from = pressFrom;
        pressFrom = undefined;
        if (!from || !props.onPress) return;
        if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > 10) return;
        props.onPress();
      }}
      onPointerMove={(e) => {
        if (pipFrom) pipMove(e);
        else trackZoom(e);
      }}
      onPointerCancel={pipUp}
    >
      <video
        ref={video}
        autoplay
        playsinline
        muted
        classList={{ hidden: !big(), mirror: mirrored(), "turn-fade": !props.tile.screen, away: !props.tile.screen && (ownCamera() ? selfTurning() : Boolean(props.held)) }}
        style={props.zoomed ? { transform: "scale(1.5)", "transform-origin": zoomOrigin() } : look() ? neighborCamStyle(look()!) : undefined}
      />
      <Show when={props.canZoom}>
        <button
          type="button"
          class="share-zoom"
          aria-pressed={Boolean(props.zoomed)}
          title={props.zoomed ? "Zoom off" : "Zoom in 50%. The view follows the mouse."}
          onClick={(e) => {
            e.stopPropagation();
            props.onToggleZoom?.();
          }}
          onDblClick={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
        >
          {props.zoomed ? "Zoom off" : "Zoom"}
        </button>
      </Show>
      <Show when={!big()}>
        <div class="tile-empty" style={{ ...cameraOffStyle(props.profile), ...(look() ? neighborCamStyle(look()!) : {}) }}>
          <span class="avatar big" style={faceStyle(props.profile)}>
            {faceText(props.profile, props.name)}
          </span>
        </div>
      </Show>
      {/* neighbor mode: the room, the blinds, the glass and the wall, in front of their picture */}
      <Show when={look()}>{(l) => <NeighborFront look={l()} lift={props.lift} tilt={props.tilt} onLift={props.onLift} />}</Show>
      <Show when={props.stream}>
        <div
          class={`tile-inset corner-${props.corner ?? "tl"}`}
          classList={{ dragging: Boolean(drag()), "stream-glow": Boolean(props.streamColor && !swapped()), "react-strobe": Boolean(strobe(smallSid())) }}
          style={{
            ...(strobe(smallSid()) ? { "--flash": strobe(smallSid()) } : {}),
            width: `${props.insetSize ?? INSET_MAX}%`,
            ...(drag() ? { transform: `translate(${drag()!.x}px, ${drag()!.y}px)` } : {}),
          }}
          title="Double-click to swap · drag to another corner"
          onPointerDown={dragStart}
          onPointerMove={dragMove}
          onPointerUp={dragEnd}
          onPointerCancel={dragEnd}
          onDblClick={(e) => {
            // swap, not the tile's own double-click (make it big)
            e.stopPropagation();
            props.onSwap?.();
          }}
        >
          <video
            ref={inset}
            autoplay
            playsinline
            muted
            classList={{ hidden: !small(), mirror: swapped() && props.tile.participant.isLocal && camFacing() === "user" }}
          />
          <Show when={!small()}>
            <span class="avatar" style={faceStyle(props.profile)}>
              {faceText(props.profile, props.name)}
            </span>
          </Show>
          {/* React on the small picture: it goes big, with the bar open (the phone's small self-view is too small for it) */}
          <Show when={smallSid()} keyed>
            {(sid) => (
              <ReactionLayer
                board={props.reactBoard}
                sid={sid}
                video={() => inset}
                onButton={
                  props.onReact && !props.pip
                    ? () => {
                        props.reactBoard.setOpen(sid);
                        props.onSwap?.();
                      }
                    : undefined
                }
              />
            )}
          </Show>
          <span
            class="inset-resize"
            title="Drag to resize"
            onPointerDown={resizeStart}
            onPointerMove={resizeMove}
            onPointerUp={resizeEnd}
            onPointerCancel={resizeEnd}
            onDblClick={(e) => e.stopPropagation()}
          />
        </div>
      </Show>
      {/* their curtains, over the picture and under the name */}
      <Show when={!props.tile.screen && ((props.curtain ?? 0) > 0 || props.onCurtain)}>
        <Curtains closed={props.curtain ?? 0} color={props.curtainColor ?? "black"} onDrag={props.onCurtain} />
      </Show>
      {/* the one handle the tile is moved by: at the top center edge (Kaalob), not the four corners */}
      <Show when={props.swap && !props.pip}>
        <span class="tile-grip" title="Drag onto another tile to switch places" onPointerDown={() => setCornerHeld(true)} />
      </Show>
      {/* reactions on their shared screen, or on their Stream while it is the big picture */}
      <Show when={bigSid()} keyed>
        {(sid) => <ReactionLayer board={props.reactBoard} sid={sid} video={() => video} onSend={props.onReact && !props.pip ? (what, x, y) => props.onReact!(sid, what, x, y) : undefined} />}
      </Show>
      {/* Attention (Kaalob): the icon in the bottom right corner. On someone else's tile your tile
          flashes on their screen; on your own it flashes for everyone. Yours flashes too, so you see it went. */}
      <Show when={props.onAttention}>
        {(send) => {
          const words = () =>
            props.tile.participant.isLocal
              ? "Attention: flash your tile for everyone (3 s)"
              : `Attention: flash your tile on ${props.name}'s screen (3 s)`;
          return (
            <button
              type="button"
              class="tile-attention"
              title={words()}
              aria-label={words()}
              onClick={(e) => {
                e.stopPropagation();
                send()();
              }}
              onDblClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
            >
              <AttentionIcon />
            </button>
          );
        }}
      </Show>
      {/* your own tile: a gear for your curtain color and neighbor mode */}
      <Show when={props.dress}>{(d) => <TileDressGear dress={d()} />}</Show>
      {/* Remove is not a button on the tile any more: it was too easy to hit by
          accident (Kaalob). A small "more" button opens a menu, Remove is in
          the menu, and it still asks before removing: three deliberate steps. */}
      <Show when={props.onRemove}>
        <div class="tile-more" onClick={(e) => e.stopPropagation()} onDblClick={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" class="tile-more-btn" title={`More for ${props.name}`} aria-label={`More for ${props.name}`} aria-haspopup="menu" aria-expanded={moreOpen()} onClick={() => setMoreOpen(!moreOpen())}>
            ⋯
          </button>
          <Show when={moreOpen()}>
            <div class="tile-more-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  props.onRemove?.();
                }}
              >
                Remove from call…
              </button>
            </div>
          </Show>
        </div>
      </Show>
      {/* a shared screen has no name banner: its border has its person's streaming color (Kaalob) */}
      <Show when={!props.tile.screen}>
      {/* "talking to" starts from the name, not the picture (Kaalob): a click on
          someone's name says you are talking to them; again, not any more.
          The click stays on the name: it does not open the tile big. */}
      <span
        class="tile-name"
        classList={{ talking: Boolean(props.talkColor), "can-talk": Boolean(props.onTalk) }}
        style={props.talkColor ? { "--talk": props.talkColor } : undefined}
        role={props.onTalk ? "button" : undefined}
        tabindex={props.onTalk ? 0 : undefined}
        title={props.onTalk ? (props.talkColor ? `Click to stop talking to ${props.name}` : `Click to show you are talking to ${props.name}`) : undefined}
        onClick={(e) => {
          if (!props.onTalk) return;
          e.stopPropagation();
          props.onTalk();
        }}
        onDblClick={(e) => props.onTalk && e.stopPropagation()}
        onPointerDown={(e) => props.onTalk && e.stopPropagation()}
        onPointerUp={(e) => props.onTalk && e.stopPropagation()}
        onKeyDown={(e) => {
          if (!props.onTalk || (e.key !== "Enter" && e.key !== " ")) return;
          e.preventDefault();
          props.onTalk();
        }}
      >
        {props.name}<DeveloperBadge username={props.profile?.username} />
        {/* who is talking to this person: their pictures, beside the name */}
        <For each={props.talkers ?? []}>
          {(who) => (
            <span class="avatar tile-talker" style={faceStyle(who.profile)} role="img" aria-label={`${who.name} and ${props.name} are talking`} title={`${who.name} and ${props.name} are talking`}>
              {faceText(who.profile, who.name)}
            </span>
          )}
        </For>
        {/* muted: a crossed-out microphone beside the name (Kaalob), on your own tile and on everyone's */}
        <Show when={micMuted()}>
          <span class="tile-muted" role="img" aria-label="Muted" title="Muted">
            {dockIcon("mic-off")}
          </span>
        </Show>
        {/* streaming: a glowing dot in the color of their streaming screen's border */}
        <Show when={props.streamColor}>
          <span class="stream-dot" role="img" aria-label="Streaming" title={`${props.name} is streaming`} />
        </Show>
      </span>
      </Show>
    </article>
  );
}

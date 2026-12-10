import { availabilityStatus, type Availability } from "./status";
import { customization, type Customization } from "./customization";
import {
  type Timestamp,
  FieldPath,
  addDoc,
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";

import { createSignal } from "solid-js";
import { db } from "../firebase";
import { type AuditAction, audit } from "./audit";

/** Do it, then note it in the action log (the Activity page). */
function logged<T>(work: Promise<T>, action: AuditAction, info: { serverId?: string; target?: string; detail?: string }) {
  return work.then((result) => {
    audit(action, info);
    return result;
  });
}

/*
 * Firestore layout (rules: M2A-Access-Control/firestore.rules):
 *
 *   profiles/{uid}       name, username, color,          everyone approved reads
 *                        photo, banner, background        your card's pictures
 *   presence/{uid}       lastSeen, activity, note                         heartbeat, self-written
 *   servers/{sid}        name, ownerUid, memberUids[]     only its members read
 *                        banner? (a picture URL across the top of the channels)
 *     channels/{cid}     name, kind "text"|"voice"|"room", position
 *                        room: image, and roomKey (a Gestr room) or url
 *                        text: parentId = the room tile it is the chat of
 *       messages/{mid}   authorUid, text, createdAt, editedAt?
 */

export type Profile = {
  /** came in through a guest link (data/guests.ts): no account, no DMs */
  guest?: boolean;
  uid: string;
  name: string;
  username: string;
  color: string;
  /** Public display name across status, chat, profiles and calls; legacy field name. */
  callName?: string;
  availability?: Availability;
  customization?: Customization;
  /** the three pictures on your profile card: uploaded URLs (a GIF keeps moving) */
  photo?: string;
  banner?: string;
  background?: string;
  /** picture or GIF behind your avatar when your camera is off (everyone in the call sees it) */
  cameraOffImage?: string;
}
/** Resolve the public name from the live profile, keeping account identity unchanged. */
export function displayName(profile: Pick<Profile, "callName" | "name" | "username"> | undefined, fallback = "Member"): string {
  return profile?.callName?.trim() || profile?.name?.trim() || profile?.username?.trim() || fallback;
}

/** Which picture on the profile card: the round face, the top strip, the card itself. */
export type ProfilePicture = "photo" | "banner" | "background" | "cameraoff";

export type Server = {
  id: string;
  name: string;
  ownerUid: string;
  memberUids: string[];
  banner?: string;
  /** the picture on the server's button in the left rail (a GIF keeps moving) */
  icon?: string;
  /** the one current announcement, shown under the server name (owner/admins edit it) */
  announcement?: string;
  /** everyone who gets in through M2A-access joins it on their own */
  open?: boolean;
  /** 8-character code an approved member can enter to join this server */
  inviteCode?: string;
  /**
   * "dm": a direct message between two people (data/dms.ts), not a server.
   * "server" (every server made from here on): the oversight dashboard's
   * admin query filters on this field, so it is never left unset.
   * Older servers made before this field existed carry neither value.
   */
  kind?: "dm" | "server";
  // ---- Server settings (ServerSettings.tsx). All optional: a server without them works as before. ----
  /** a few words about the server (Server Profile) */
  description?: string;
  /** false: no chat message when someone asks to join (Engagement). Missing means on. */
  announceJoins?: boolean;
  /** true: not shown in Find a server (Access). People then get in by invite code or by being added. */
  unlisted?: boolean;
  /** the server's roles, the most important first (Roles): a name and a color for people's names */
  roles?: ServerRole[];
  /** who has which roles: uid -> role ids */
  memberRoles?: Record<string, string[]>;
  /** words that cannot be sent in this server's chats (Safety Setup) */
  blockedWords?: string[];
  /** removed for good: cannot be added again or approved until unbanned (Bans) */
  bannedUids?: string[];
};
/** A role in one server: a label and a color for the names of the people who have it. */
export type ServerRole = { id: string; name: string; color: string };

/** The role that colors this person's name in this server: the first of the server's roles that they have. */
export function topRoleOf(server: Pick<Server, "roles" | "memberRoles"> | undefined, uid: string): ServerRole | undefined {
  const mine = server?.memberRoles?.[uid];
  if (!mine?.length) return undefined;
  return server?.roles?.find((role) => mine.includes(role.id));
}

/** A blocked word found in this text, or "" (whole words, any case). */
export function blockedWordIn(server: Pick<Server, "blockedWords"> | undefined, text: string): string {
  const words = server?.blockedWords;
  if (!words?.length || !text) return "";
  const lower = text.toLowerCase();
  for (const word of words) {
    const w = word.trim().toLowerCase();
    if (!w) continue;
    const at = lower.indexOf(w);
    if (at < 0) continue;
    // a whole word: not a piece of a longer one ("ass" does not block "class")
    const before = lower[at - 1] ?? " ";
    const after = lower[at + w.length] ?? " ";
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return word;
    // it may still stand alone later in the text
    const rest = new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(lower);
    if (rest) return word;
  }
  return "";
}
/**
 * "room" is a picture tile: click it for the room's video chat, and a toggle
 * flips the same pane to the room page itself (a Gestr 3D room or any link).
 * A tile has its own text channel (parentId = the tile): listed under the
 * picture, and shown in the right sidebar while the tile is open.
 */
export type Channel = {
  id: string;
  name: string;
  kind: "text" | "voice" | "room";
  position: number;
  image?: string;
  roomKey?: string;
  url?: string;
  parentId?: string;
  /** A Television channel (made with + Channel): it works the same as the
   * Living Room tile - the big TV with everyone's webcams under it, and its
   * own warm Darkwood Room on the Room side. */
  tv?: boolean;
  /** Living Room's TV remote (backlight/room light) - shared live across
   * everyone in the call, written straight onto the channel doc so it
   * rides the same real-time listener (watchChannels) every client
   * already has open, no new collection or Firestore rule needed. */
  lrLights?: { backlightOn: boolean; roomLightsOn: boolean; blColor: string; blOpacity: number };
};

/** Living Room's TV remote: one shared state for everyone in the call. */
export async function setLivingRoomLights(serverId: string, channelId: string, lights: Channel["lrLights"]) {
  await updateDoc(doc(db, "servers", serverId, "channels", channelId), { lrLights: lights });
}

/** The chat channel name for a tile: "Living Room" -> "livingroom-chat". */
export const tileChatName = (tileName: string) =>
  `${tileName.toLowerCase().replace(/[^a-z0-9]+/g, "") || "room"}-chat`;

// Gestr rooms a tile can point at: the local dev server on this PC, the
// live page everywhere else.
// cam: where the room's live camera ("roomcam") is watched from, for the
// Room view in the tile's videochat: the room's own token server (a hidden,
// watch-only pass) and its LiveKit media room. A new Gestr room adds a line.
type GestrRoom = {
  local: string;
  live: string;
  // wide: the Room view spans the call like a shared screen; otherwise it is
  // a normal tile, the same size as the people
  cam: { localToken: string; liveToken: string; room: string; wide: boolean };
};
const GESTR_ROOMS: Record<string, GestrRoom> = {
  // the room's dev server listens on localhost ([::1]), not 127.0.0.1
  // live it is /living/ on this same address, so the Firebase login is shared
  "gestr-living": {
    local: "http://localhost:5176/",
    live: "/living/",
    cam: { localToken: "http://localhost:5176/api/livekit-token", liveToken: "/living/api/livekit-token", room: "gestr-living", wide: false },
  },
};

const ON_THIS_PC = () => /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

/** Where this tile's room camera is watched from, or null for other tiles. */
export function roomCamOf(channel: Channel) {
  const room = channel.roomKey ? GESTR_ROOMS[channel.roomKey] : undefined;
  if (!room) return null;
  return { tokenUrl: ON_THIS_PC() ? room.cam.localToken : room.cam.liveToken, room: room.cam.room, wide: room.cam.wide };
}

/**
 * A tile picture: uploads are data URLs; the built-in ones ("/living.png")
 * are this app's own files, which live under /app/ on the live site.
 */
export function imageSrc(image?: string) {
  if (!image) return "";
  if (image.startsWith("/") && !image.startsWith("//")) return import.meta.env.BASE_URL + image.slice(1);
  return image;
}

/**
 * The tiles whose Room side is the Darkwood Room (room.html, this app's own
 * CSS 3D room where everyone walks around as their webcam). Every other tile
 * opens only its videochat for now, Room greyed out.
 *
 * Each key here gets its own, independent Darkwood Room: room.js already
 * scopes the LiveKit room to "dh-<server>-<tile>--room" (api/dh-token.ts),
 * so a new one here never shares a room, or a theme, with gestr-living or
 * any other. The value is the look room.html gives it (ROOM_THEMES below,
 * in src/room/room.js); gestr-living keeps no entry, so it keeps the
 * original Matrix rain with nothing new to opt into.
 */
const DARKWOOD_ROOM_TILES: Record<string, string> = {
  "gestr-living": "matrix",
  "darkwood-node-lounge": "matrix",
  "darkwood-living-room": "living",
};

/** The look of this tile's Darkwood Room, or undefined when it has none. */
const darkwoodThemeOf = (channel: Channel): string | undefined =>
  channel.tv ? "living" : Object.hasOwn(DARKWOOD_ROOM_TILES, channel.roomKey ?? "") ? DARKWOOD_ROOM_TILES[channel.roomKey!] : undefined;

export const hasDarkwoodRoom = (channel: Channel) => Boolean(darkwoodThemeOf(channel));

/**
 * Link tiles whose Room side is on: their link opens there. Other link tiles
 * (Don't Lie) stay videochat only, Room greyed out.
 */
const ROOM_LINK_SITES = new Set([
  "viperoneone.com", // VIPER 11 theater
  "rimyshrimp-white-torture-br.vercel.app", // White Torture
]);

/**
 * Sites that refuse to be shown inside another page. Their Room side is our
 * own copy of that page (/api/...), so the game still plays here with the
 * call's webcams underneath.
 */
const PLAY_IN_PAGE = new Set(["rimyshrimp-white-torture-br.vercel.app"]);

function linkSite(url?: string) {
  try {
    return new URL(url ?? "").hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Off the left sidebar for now. The channels stay. */
const HIDDEN_SIDEBAR_SITES = new Set([
  "dont-lie.vercel.app",
  "viperoneone.com",
  "rimyshrimp-white-torture-br.vercel.app",
]);

export function hiddenFromSidebar(channel: Channel) {
  const name = channel.name.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "");
  if (name === "dontlie" || name.startsWith("dontlie") || name === "whitetorture" || name.startsWith("whitetorture") || name === "viper11" || name.startsWith("viper11")) {
    return true;
  }
  return HIDDEN_SIDEBAR_SITES.has(linkSite(channel.url));
}


/** The page a tile's Room side shows, or "" when it has none. */
export function roomUrlOf(channel: Channel, serverId: string) {
  if (!channel.roomKey && ROOM_LINK_SITES.has(linkSite(channel.url))) {
    if (PLAY_IN_PAGE.has(linkSite(channel.url))) return "/api/white-torture";
    return channel.url!;
  }
  if (!hasDarkwoodRoom(channel)) return "";
  const theme = darkwoodThemeOf(channel);
  const q = new URLSearchParams({ s: serverId, c: channel.id, ...(theme && theme !== "matrix" ? { theme } : {}) });
  return `${import.meta.env.BASE_URL}room.html?${q}`;
}

/** The built-in tiles' pictures (Kaalob, 2026-11-17): the same in every server, old and new. */
const NODE_LOUNGE_IMAGE = "/node-lounge-tile.jpg";
const MOVIE_THEATRE_IMAGE = "/movie-theatre-tile.jpg";

export const LIVING_TILE: Omit<Channel, "id" | "position"> = {
  name: "Node Lounge",
  kind: "room",
  image: NODE_LOUNGE_IMAGE,
  roomKey: "gestr-living",
};

/**
 * Node Lounge on every server but the home one: the same Matrix-green
 * Darkwood Room, each server its own. It has its own roomKey on purpose:
 * "gestr-living" is how app versions before this one tell the home server
 * (a tab still open on one would take a server with that tile for Digital
 * House, and put every approved member on it).
 */
export const NODE_LOUNGE_TILE: Omit<Channel, "id" | "position"> = {
  name: "Node Lounge",
  kind: "room",
  image: NODE_LOUNGE_IMAGE,
  roomKey: "darkwood-node-lounge",
};

/** A second, separate sitting room - its own Darkwood Room, warm instead of
 * Node Lounge's cold Matrix green, not the same space. */
export const LIVING_ROOM_TILE: Omit<Channel, "id" | "position"> = {
  name: "Private Movie Theatre",
  kind: "room",
  image: MOVIE_THEATRE_IMAGE,
  roomKey: "darkwood-living-room",
};

/**
 * Virtual Space (Kaalob 2026-12-02): the Backrooms house from CamDisplay
 * (backrooms2: chess corner, pool table, garage, wall TV) inside the tile,
 * walked around as MetaPhysical with your webcam face, named by your
 * cozycave name. Digital House only. SpacePane.tsx shows it and hands it a
 * LiveKit pass (api/dh-token.ts space: true).
 */
const VIRTUAL_SPACE_IMAGE = "/virtual-space-tile.jpg";
export const VIRTUAL_SPACE_TILE: Omit<Channel, "id" | "position"> = {
  name: "Virtual Space",
  kind: "room",
  image: VIRTUAL_SPACE_IMAGE,
  roomKey: "virtual-space",
};
export const isVirtualSpace = (c: Pick<Channel, "roomKey">) => c.roomKey === VIRTUAL_SPACE_TILE.roomKey;
/** Where Virtual Space is served: CamDisplay's dev server on this PC, room3d on Vercel everywhere else. */
const SPACE_LOCAL = "http://localhost:5190/mtg/?type=mtg&env=backrooms2&embed=cozycave";
const SPACE_LIVE = "https://room3d-gold.vercel.app/?type=mtg&env=backrooms2&embed=cozycave";
export function spaceUrl() {
  return ON_THIS_PC() ? SPACE_LOCAL : SPACE_LIVE;
}
/**
 * The Virtual Space tile before its HOME_TILES entry has been written: the
 * home server's list gets it here, under Private Movie Theatre, so it shows
 * at once. No-op once the stored tile is there.
 */
export function withLocalSpace(list: Channel[], home: boolean): Channel[] {
  if (!home || !spaceUrl() || list.some(isVirtualSpace)) return list;
  const after = list.find((c) => c.roomKey === LIVING_ROOM_TILE.roomKey) ?? list.find((c) => c.roomKey === LIVING_TILE.roomKey);
  const position = after ? after.position + 0.5 : Math.min(0, ...list.map((c) => c.position)) - 1;
  return [...list, { id: VIRTUAL_SPACE_TILE.roomKey!, ...VIRTUAL_SPACE_TILE, position }].sort((a, b) => a.position - b.position);
}

/** A tile's picture as shown: a built-in tile always shows its own picture, whatever is stored. */
export function tileImage(c: Pick<Channel, "roomKey" | "image">) {
  if (c.roomKey === "gestr-living" || c.roomKey === "darkwood-node-lounge") return NODE_LOUNGE_IMAGE;
  if (c.roomKey === "darkwood-living-room") return MOVIE_THEATRE_IMAGE;
  if (c.roomKey === "virtual-space") return VIRTUAL_SPACE_IMAGE;
  return c.image;
}

/** The home server's built-in tiles, top to bottom, each with its own chat. */
const HOME_TILES: { tile: Omit<Channel, "id" | "position">; chat: string }[] = [
  { tile: LIVING_TILE, chat: tileChatName(LIVING_TILE.name) }, // #nodelounge-chat
  { tile: LIVING_ROOM_TILE, chat: tileChatName(LIVING_ROOM_TILE.name) }, // #livingroom-chat
  { tile: VIRTUAL_SPACE_TILE, chat: tileChatName(VIRTUAL_SPACE_TILE.name) }, // #virtualspace-chat
];

/** Every server's Node Lounge (the home server's has the older key). */
export const isNodeLounge = (c: Channel) => c.roomKey === "gestr-living" || c.roomKey === "darkwood-node-lounge";

/** Every other server starts with these two (Kaalob): Node Lounge and Living Room. */
const DEFAULT_TILES: typeof HOME_TILES = [
  { tile: NODE_LOUNGE_TILE, chat: tileChatName(NODE_LOUNGE_TILE.name) }, // #nodelounge-chat
  { tile: LIVING_ROOM_TILE, chat: tileChatName(LIVING_ROOM_TILE.name) }, // #livingroom-chat
];

/** A built-in tile (it is re-made if removed, so it has no delete button). */
export const isBuiltInTile = (c: Channel) => isVirtualSpace(c) || [...HOME_TILES, ...DEFAULT_TILES].some((h) => h.tile.roomKey === c.roomKey);

/**
 * The home server (Digital House, whatever it is called now): the one with
 * the first Node Lounge (LIVING_TILE), or a "Digital House" without tiles
 * yet. Another server's Node Lounge (NODE_LOUNGE_TILE) has a different
 * roomKey, so it never counts.
 */
export const isHomeServer = (server: Pick<Server, "name"> | undefined, channels: Channel[]) =>
  channels.some((c) => c.kind === "room" && c.roomKey === LIVING_TILE.roomKey) || Boolean(server?.name.startsWith("Digital House"));

/** A Television channel: Living Room, or one made with + Channel. It has the big TV in its videochat. */
export const isTvChannel = (c: Pick<Channel, "roomKey" | "tv">) => c.tv === true || c.roomKey === LIVING_ROOM_TILE.roomKey;

/** The pictures a new Videochat or Television channel gets when none is chosen. */
export const VIDEOCHAT_TILE_IMAGE = "/videochat-tile.svg";
export const TV_TILE_IMAGE = "/tv-tile.svg";
/** A picture, video or file sent in a chat (stored in Vercel Blob). */
export type ChatFile = { url: string; name: string; type: string; size: number };

export type Message = {
  id: string;
  authorUid: string;
  text: string;
  files: ChatFile[];
  sticker?: Sticker;
  /** the server an invite link in this message is for (data/invites.ts reads it), put there by the sender's app */
  invite?: unknown;
  /** emoji (or :name: for a server emoji) -> who reacted with it */
  reactions: Record<string, string[]>;
  createdAt: Date | null;
  editedAt: Date | null;
};

type Unsubscribe = () => void;

const PALETTE = ["#4ADE80", "#60A5FA", "#F472B6", "#FBBF24", "#A78BFA", "#2DD4BF", "#F87171", "#FB923C"];

function colorFor(uid: string) {
  let h = 0;
  for (const c of uid) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

const toDate = (t: unknown) => ((t as Timestamp | null)?.toDate?.() ?? null);

// ---- profiles ---------------------------------------------------------------

/** Keep your public face in step with your member record. */
export async function saveProfile(uid: string, name: string, username: string) {
  await setDoc(doc(db, "profiles", uid), { uid, name, username, color: colorFor(uid) }, { merge: true });
}

/** One picture on your card, or null to give that spot back its colour. */
export async function saveProfilePicture(uid: string, field: ProfilePicture, url: string | null) {
  await setDoc(doc(db, "profiles", uid), { [field]: url ?? deleteField() }, { merge: true });
}

/** The name on your videochat tile; empty goes back to your normal name. */
export async function saveCallName(uid: string, callName: string) {
  const clean = callName.trim().slice(0, 40);
  await setDoc(doc(db, "profiles", uid), { callName: clean || deleteField() }, { merge: true });
}

/** Save profile appearance and the optional public display name; account identity is unchanged. */
export async function saveCustomization(uid: string, value: Customization, photo?: string, banner?: string, displayName?: string, cameraOffImage?: string) {
  const cleanName = displayName?.trim().slice(0, 24);
  await setDoc(doc(db, "profiles", uid), {
    customization: customization(value),
    ...(photo !== undefined ? { photo: photo || deleteField() } : {}),
    ...(banner !== undefined ? { banner: banner || deleteField() } : {}),
    ...(cleanName !== undefined ? { callName: cleanName || deleteField() } : {}),
    ...(cameraOffImage !== undefined ? { cameraOffImage: cameraOffImage || deleteField() } : {}),
  }, { merge: true });
}

/** Manual member status; this updates only the signed-in user's public profile. */
export async function saveAvailability(uid: string, status: Availability) {
  await setDoc(doc(db, "profiles", uid), { availability: availabilityStatus(status) }, { merge: true });
}

export function watchProfiles(cb: (profiles: Map<string, Profile>) => void): Unsubscribe {
  return onSnapshot(collection(db, "profiles"), (snap) => {
    cb(new Map(snap.docs.map((d) => [d.id, { uid: d.id, ...(d.data() as Omit<Profile, "uid">) }])));
  });
}

// ---- presence ---------------------------------------------------------------

// Every heartbeat is read again by every open app, so reads grow with
// (people online)² / beat. 75 s keeps the window at 2.4 beats.
const HEARTBEAT_MS = 75_000;
// Coming back to the tab beats at once, but never more than this often.
const MIN_BEAT_GAP_MS = 20_000;
export const ONLINE_WINDOW_MS = 3 * 60_000;

/** Write a heartbeat now and every 75 s while the page is open. */
/**
 * Who is online and where. presence/{uid}: lastSeen (heartbeat), and where
 * ("In Living Room", "Videochat · Living Room") with whereAt; the 3D rooms
 * write "In <room>" for whoever stands in them (room-presence.js). A where
 * older than ONLINE_WINDOW_MS has expired (they left that place).
 */
/** Where someone is streaming (stream mode), shown as a LIVE tile to the server. */
/**
 * Where someone is streaming (stream mode), shown as a LIVE tile to the
 * server. team: the team key, the same for everyone in the team (the uid of
 * whoever was asked first; an older app stores the mate's uid). One LIVE tile
 * for the team, up to 5 streamers, rotating between them every 10 s.
 */
export type Streaming = { serverId: string; channelId: string; team?: string };
/** The videochat someone is in right now, so the others can be told (an incoming call). at: when they joined it. */
export type Calling = { serverId: string; channelId: string; channelName: string; serverName: string; at: number };
export type Presence = {
  lastSeen: number;
  where: string;
  whereAt: number;
  /** the server that call or room is in: every server has a Node Lounge and a
   * Living Room, so the name alone no longer says which one. Not set by the
   * 3D rooms' own pages, which belong to no server. */
  whereSid?: string;
  streaming?: Streaming;
  calling?: Calling;
  /** the game they play (their desktop app saw it running, or their console says so). on: "" for a computer, else "Xbox", "PS5"... */
  activity?: Activity;
  /** their custom status: a line of their own; until: when it clears itself (ms), 0 for never */
  note?: StatusNote;
};
export type Activity = { name: string; since: number; on: string };
export type StatusNote = { emoji: string; text: string; until: number };

/** Someone's custom status, if it has not cleared itself yet. */
export function noteNow(p?: Presence): { emoji: string; text: string } | undefined {
  const n = p?.note;
  if (!n || (!n.text && !n.emoji)) return undefined;
  if (n.until && n.until < Date.now()) return undefined;
  return { emoji: n.emoji, text: n.text };
}

/** "for 5 min", "for 2 h 10 min": how long a game has been played. */
export function playedFor(since: number): string {
  const min = Math.floor((Date.now() - since) / 60_000);
  if (min < 1) return "just started";
  if (min < 60) return `for ${min} min`;
  return `for ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

/** Your custom status (as in the desktop app). until: when it clears itself (ms), 0 for never. */
export const saveNote = (uid: string, emoji: string, text: string, until: number) => setDoc(doc(db, "presence", uid), { note: { emoji, text, until } }, { merge: true });
export const clearNote = (uid: string) => setDoc(doc(db, "presence", uid), { note: deleteField() }, { merge: true });

/** Heartbeat for this app; setWhere("") when you are not in a call or room. */
export function startPresence(uid: string) {
  let where = "";
  let whereSid = "";
  let calling: Calling | null = null;
  const ref = doc(db, "presence", uid);
  // With a place, say where; without one, only the heartbeat (merge), so a
  // 3D room tab of yours can still report that you stand in it.
  let lastBeat = 0;
  const beat = () => {
    lastBeat = Date.now();
    return setDoc(
      ref,
      {
        lastSeen: serverTimestamp(),
        ...(where ? { where, whereAt: serverTimestamp(), whereSid: whereSid || deleteField() } : {}),
        ...(calling ? { calling } : {}),
      },
      { merge: true },
    ).catch(() => {});
  };
  beat();
  const timer = window.setInterval(beat, HEARTBEAT_MS);
  const onVisible = () => document.visibilityState === "visible" && Date.now() - lastBeat > MIN_BEAT_GAP_MS && beat();
  document.addEventListener("visibilitychange", onVisible);
  return {
    setWhere(next: string, sid = "") {
      if (next === where && sid === whereSid) return;
      const left = Boolean(where) && !next;
      where = next;
      whereSid = next ? sid : "";
      // gone from that place: its server goes too, so a 3D room page of yours
      // (which writes only the place) is not pinned to the server you just left
      if (left) void setDoc(ref, { whereSid: deleteField(), lastSeen: serverTimestamp() }, { merge: true }).catch(() => {});
      else beat();
    },
    /** In a videochat: the people it is for get a popup. null when you leave it. */
    setCalling(next: Calling | null) {
      if (!next && !calling) return;
      calling = next;
      if (next) beat();
      else void setDoc(ref, { calling: deleteField(), lastSeen: serverTimestamp() }, { merge: true }).catch(() => {});
    },
    /** In stream mode: everyone in that server sees a LIVE tile. null when it ends. */
    setStreaming(streaming: Streaming | null) {
      // merge would keep an old "team" inside; leaving a team must remove it
      const value = streaming ? { ...streaming, team: streaming.team ?? deleteField() } : deleteField();
      void setDoc(ref, { streaming: value, lastSeen: serverTimestamp() }, { merge: true }).catch(() => {});
    },
    stop() {
      if (calling) void setDoc(ref, { calling: deleteField() }, { merge: true }).catch(() => {});
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    },
  };
}

export function watchPresence(cb: (presence: Map<string, Presence>) => void): Unsubscribe {
  return onSnapshot(collection(db, "presence"), (snap) => {
    cb(
      new Map(
        snap.docs.map((d) => {
          const data = d.data();
          return [
            d.id,
            {
              lastSeen: toDate(data.lastSeen)?.getTime() ?? Date.now(),
              where: typeof data.where === "string" ? data.where : "",
              whereAt: toDate(data.whereAt)?.getTime() ?? 0,
              whereSid: typeof data.whereSid === "string" && data.whereSid ? data.whereSid : undefined,
              streaming:
                data.streaming?.serverId && data.streaming?.channelId
                  ? {
                      serverId: data.streaming.serverId as string,
                      channelId: data.streaming.channelId as string,
                      ...(typeof data.streaming.team === "string" ? { team: data.streaming.team as string } : {}),
                    }
                  : undefined,
              calling:
                data.calling?.serverId && data.calling?.channelId
                  ? {
                      serverId: String(data.calling.serverId),
                      channelId: String(data.calling.channelId),
                      channelName: String(data.calling.channelName ?? "call"),
                      serverName: String(data.calling.serverName ?? ""),
                      at: Number(data.calling.at) || 0,
                    }
                  : undefined,
              activity:
                typeof data.activity?.name === "string" && data.activity.name
                  ? { name: data.activity.name as string, since: Number(data.activity.since) || 0, on: typeof data.activity.on === "string" ? (data.activity.on as string) : "" }
                  : undefined,
              note:
                typeof data.note?.text === "string"
                  ? { emoji: typeof data.note.emoji === "string" ? (data.note.emoji as string) : "", text: data.note.text as string, until: Number(data.note.until) || 0 }
                  : undefined,
            },
          ];
        }),
      ),
    );
  });
}

// ---- servers ----------------------------------------------------------------

/** Why the list of your servers could not load (a Firestore error code), shown on the empty screen so it can be fixed. */
export const [serverListError, setServerListError] = createSignal("");

export function watchServers(uid: string, cb: (servers: Server[]) => void): Unsubscribe {
  const repairing = new Set<string>();
  let asMember: Server[] = [];
  let asOwner: Server[] = [];
  const emit = () => {
    const byId = new Map<string, Server>();
    // Only servers you are in (or own). Nothing is shown or joined by itself any more: other servers are found by
    // searching their name and asking to join.
    for (const s of [...asMember, ...asOwner]) byId.set(s.id, s);
    const servers = [...byId.values()];
    servers.sort((a, b) => a.name.localeCompare(b.name));
    cb(servers);
    for (const s of servers) {
      if (s.kind === "dm" || repairing.has(s.id)) continue;
      const patch: { memberUids?: ReturnType<typeof arrayUnion>; kind?: "server" } = {};
      const home = s.ownerUid === uid && s.name.startsWith("Digital House");
      if (home && !s.memberUids.includes(uid)) patch.memberUids = arrayUnion(uid);
      // A server from before kind:"server" existed has no kind at all - this
      // query (member/owner/open, same as a regular person's own server
      // list) still finds it fine, but the staff-only oversight query
      // (where("kind","!=","dm")) silently drops a document missing the
      // field, so it never shows in Oversight or the Dashboard's server
      // list, and any audit entry about it shows a raw id instead of a
      // name. Anyone who is actually a member here backfills it the first
      // time they load their own server list - no separate migration needed.
      if (!s.kind) patch.kind = "server";
      if (home) void restoreHomeMembers(s.id).catch(() => {});
      if (!patch.memberUids && !patch.kind) continue;
      repairing.add(s.id);
      void updateDoc(doc(db, "servers", s.id), patch).catch(() => repairing.delete(s.id));
    }
  };
  const map = (snap: { docs: { id: string; data: () => Record<string, unknown> }[] }) =>
    snap.docs.map((d) => {
      const data = d.data() as Omit<Server, "id">;
      return { id: d.id, ...data, memberUids: data.memberUids ?? [] };
    });
  const unsubMember = onSnapshot(
    query(collection(db, "servers"), where("memberUids", "array-contains", uid)),
    (snap) => {
      setServerListError("");
      asMember = map(snap);
      emit();
    },
    (err) => {
      // keep what was already listed (do not blank the screen on a failed refresh) and say why
      console.error("servers (member) listener failed", err);
      setServerListError(String((err as { code?: string }).code ?? err));
      emit();
    },
  );
  const unsubOwner = onSnapshot(
    query(collection(db, "servers"), where("ownerUid", "==", uid)),
    (snap) => {
      asOwner = map(snap);
      emit();
    },
    (err) => {
      console.error("servers (owner) listener failed", err);
      emit();
    },
  );
  return () => {
    unsubMember();
    unsubOwner();
  };
}

/**
 * Every server, for the oversight dashboard (admins only; rules:
 * M2A-Access-Control's firestore.rules, servers/{sid} isAdmin() read). DMs
 * are excluded there too, so this never lists a private conversation.
 */
export function watchAllServers(cb: (servers: Server[]) => void, onError?: (err: Error) => void): Unsubscribe {
  // where("kind","!=","dm") matches the rule's own condition exactly (the
  // reason every server now carries kind:"server": Firestore excludes a
  // document from a "!=" query if the field is missing, which is also why a
  // server made before this field existed would not show up here until
  // migrated). The client-side filter stays as a second, harmless check.
  return onSnapshot(
    query(collection(db, "servers"), where("kind", "!=", "dm")),
    (snap) => {
      const servers = snap.docs
        .map((d) => {
          const data = d.data() as Omit<Server, "id">;
          return { id: d.id, ...data, memberUids: data.memberUids ?? [] };
        })
        .filter((s) => s.kind !== "dm");
      servers.sort((a, b) => a.name.localeCompare(b.name));
      cb(servers);
    },
    (err) => onError?.(err as unknown as Error),
  );
}

/** A new server: Node Lounge and Living Room (each with its chat), a text and a voice channel. */
export async function createServer(uid: string, name: string, channels?: Omit<Channel, "id">[], open = false) {
  const ref = doc(collection(db, "servers"));
  // The server first: the channel rules look the server up, and a write in
  // the same batch is not visible to that lookup yet.
  // kind:"server" (never unset after this) is what lets the oversight
  // dashboard's admin query filter DMs out at the database level, not only
  // in its own display: see watchAllServers and firestore.rules.
  await setDoc(ref, { name, ownerUid: uid, memberUids: [uid], open, kind: "server", createdAt: serverTimestamp() });
  const batch = writeBatch(db);
  const start = channels ?? [
    { name: "general", kind: "text", position: 0 },
    { name: "Lounge", kind: "voice", position: 1 },
  ];
  for (const ch of start) batch.set(doc(collection(ref, "channels")), ch);
  // Every server starts with Node Lounge and Living Room. The home server
  // (it passes its own channels) gets its tiles from ensureServerTiles once
  // the app watches it. Same ids and places as ensureServerTiles uses, so
  // that pass finds them and changes nothing.
  if (!channels) {
    const top = Math.min(0, ...start.map((c) => c.position)) - DEFAULT_TILES.length;
    for (const [i, { tile, chat }] of DEFAULT_TILES.entries()) {
      batch.set(doc(ref, "channels", tile.roomKey!), { ...tile, position: top + i });
      batch.set(doc(ref, "channels", `${tile.roomKey}-chat`), { name: chat, kind: "text", position: top + i, parentId: tile.roomKey });
    }
  }
  await batch.commit();
  audit("server.create", { serverId: ref.id, target: name });
  await syncDirectoryEntry(ref.id, name).catch(() => {});
  await setInviteCode(ref.id).catch(() => {});
  return ref.id;
}

// Invite codes. An approved member who has the code joins that server.
// invites/{code} is the lookup (you can read a code you already know, not the
// list). The server document holds the same code, and the join proof is
// servers/{id}/joins/{uid}. Rules check the proof before you add yourself.
const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function normalizeInviteCode(raw: string) {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function makeInviteCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join("");
}

/** A new code for this server. The previous code stops working. */
export async function setInviteCode(sid: string) {
  const serverRef = doc(db, "servers", sid);
  const current = await getDoc(serverRef);
  if (!current.exists()) throw new Error("That server is gone.");
  if (current.data().kind === "dm") throw new Error("A direct message has no invite code.");
  const old = typeof current.data().inviteCode === "string" ? current.data().inviteCode : "";
  let code = "";
  for (let i = 0; i < 5; i++) {
    code = makeInviteCode();
    const taken = await getDoc(doc(db, "invites", code));
    if (!taken.exists()) break;
    code = "";
  }
  if (!code) throw new Error("Could not make a code. Try again.");
  await updateDoc(serverRef, { inviteCode: code });
  await setDoc(doc(db, "invites", code), { serverId: sid });
  if (old && old !== code) await deleteDoc(doc(db, "invites", old)).catch(() => {});
  audit("server.invite", { serverId: sid });
  return code;
}

/** The server id behind a code, or an error when nothing uses it. */
export async function lookupInvite(raw: string) {
  const code = normalizeInviteCode(raw);
  if (code.length !== 8) throw new Error("Enter the 8-character code.");
  const snap = await getDoc(doc(db, "invites", code));
  const serverId = snap.data()?.serverId;
  if (!snap.exists() || typeof serverId !== "string" || !serverId) throw new Error("No server uses that code.");
  return { serverId, code };
}

/** Add yourself to the server this code belongs to. */
export async function redeemInvite(uid: string, serverId: string, code: string) {
  await setDoc(doc(db, "servers", serverId, "joins", uid), { code });
  await updateDoc(doc(db, "servers", serverId), { memberUids: arrayUnion(uid) });
  audit("member.add", { serverId, detail: "invite code" });
}

/** The home server, made once by the operator on first sign-in. Reopens Digital House if the lock closed it. */
export async function ensureHomeServer(uid: string) {
  const [mine, owned] = await Promise.all([
    getDocs(query(collection(db, "servers"), where("memberUids", "array-contains", uid))).catch(() => null),
    getDocs(query(collection(db, "servers"), where("ownerUid", "==", uid))).catch(() => null),
  ]);
  const docs = new Map(mine?.docs.map((d) => [d.id, d]) ?? []);
  for (const d of owned?.docs ?? []) docs.set(d.id, d);
  let hasReal = false;
  for (const s of docs.values()) {
    const data = s.data();
    if (data.kind === "dm") continue;
    hasReal = true;
    if (data.ownerUid !== uid) continue;
    const members = (data.memberUids as string[] | undefined) ?? [];
    const patch: { memberUids?: ReturnType<typeof arrayUnion>; open?: false } = {};
    if (!members.includes(uid)) patch.memberUids = arrayUnion(uid);
    // Digital House is private now. First every operator-approved member is put on its list (so nobody who was in
    // it by being open loses their place), then it closes: new people find it by searching and ask to join.
    if (typeof data.name === "string" && data.name.startsWith("Digital House") && data.open === true) {
      await restoreHomeMembers(s.id).catch(() => {});
      patch.open = false;
    }
    if (patch.memberUids || patch.open === false) await updateDoc(s.ref, patch).catch(() => {});
  }
  if (hasReal) return;
  // The Living Room tile and its chat are added by the app once it watches
  // this server's channels (ensureServerTiles), so they are made exactly once.
  await createServer(
    uid,
    "Digital House",
    [
      { name: "general", kind: "text", position: 1 },
      { name: "Lounge", kind: "voice", position: 2 },
    ],
    false, // private: people search for it and ask to join
  );
}

const restoredHomes = new Set<string>();
/**
 * Digital House: every approved member goes back on the server. arrayUnion
 * only adds, so nobody already there is removed. Open stays on.
 */
export async function restoreHomeMembers(sid: string) {
  if (restoredHomes.has(sid)) return;
  restoredHomes.add(sid);
  try {
    const snap = await getDocs(query(collection(db, "members"), where("status", "==", "approved")));
    const uids = snap.docs.map((d) => d.id);
    const before = await getDoc(doc(db, "servers", sid));
    const existing = new Set<string>((before.data()?.memberUids as string[] | undefined) ?? []);
    const added = uids.filter((u) => !existing.has(u));
    const wasOpen = before.data()?.open === true;
    for (let i = 0; i < uids.length; i += 100) {
      const chunk = uids.slice(i, i + 100);
      if (chunk.length) await updateDoc(doc(db, "servers", sid), { memberUids: arrayUnion(...chunk) });
    }
    if (!wasOpen) await updateDoc(doc(db, "servers", sid), { open: true });
    // only the pure routine re-check (nothing actually changed) stays quiet;
    // log only when this run truly added someone or opened the server
    if (added.length || !wasOpen) audit("member.add", { serverId: sid, detail: `restored ${added.length} approved member${added.length === 1 ? "" : "s"}` });
  } catch (err) {
    restoredHomes.delete(sid);
    throw err;
  }
}

/**
 * Every server's built-in tiles, each with its chat, made once: Node Lounge
 * (#nodelounge-chat) and Living Room (#livingroom-chat), in that order above
 * the other channels. The home server keeps its first Node Lounge
 * (HOME_TILES); every other server gets its own (DEFAULT_TILES). Also
 * renames a tile whose name has drifted from its spec, and gives a tile
 * without one its chat.
 */
export async function ensureServerTiles(sid: string, channels: Channel[], home: boolean) {
  const channelsRef = collection(db, "servers", sid, "channels");
  const specs = home ? HOME_TILES : DEFAULT_TILES;
  // The built-in tiles sit above everything else, in their own order.
  const others = channels.filter((c) => !isBuiltInTile(c) && !c.parentId);
  const top = others.reduce((min, c) => Math.min(min, c.position), 0) - specs.length;
  for (const [i, { tile: spec, chat }] of specs.entries()) {
    const position = top + i;
    // Two tabs loading the server at once can both see no tile yet and both
    // try to make one - keep whichever sorts first (lowest position, then
    // id) and delete the rest, plus any chat channel left pointing at a
    // deleted duplicate's now-gone id.
    const tileMatches = channels
      .filter((c) => c.kind === "room" && c.roomKey === spec.roomKey)
      .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    let tile = tileMatches[0];
    for (const dupe of tileMatches.slice(1)) {
      await deleteDoc(doc(channelsRef, dupe.id)).catch(() => {});
      for (const orphan of channels.filter((c) => c.parentId === dupe.id)) {
        await deleteDoc(doc(channelsRef, orphan.id)).catch(() => {});
      }
    }
    if (!tile) {
      // its own roomKey as the id, not addDoc's random one: two tabs racing
      // to create it both write the same document, never two.
      // The list this ran on can be an early, incomplete one: a tile that is
      // already there keeps its picture and everything else.
      const tileRef = doc(channelsRef, spec.roomKey!);
      if (!(await getDoc(tileRef)).exists()) await setDoc(tileRef, { ...spec, position });
      tile = { id: spec.roomKey!, ...spec, position };
    } else if (tile.name !== spec.name || tile.position !== position || tile.image !== spec.image) {
      // the built-in pictures are the same everywhere (Kaalob): an old one is replaced too
      await updateDoc(doc(channelsRef, tile.id), { name: spec.name, position, image: spec.image });
    }
    const textMatches = channels
      .filter((c) => c.kind === "text" && c.parentId === tile.id)
      .sort((a, b) => a.id.localeCompare(b.id));
    let text = textMatches[0];
    for (const dupe of textMatches.slice(1)) await deleteDoc(doc(channelsRef, dupe.id)).catch(() => {});
    if (!text) {
      const chatRef = doc(channelsRef, `${tile.id}-chat`);
      if (!(await getDoc(chatRef)).exists()) await setDoc(chatRef, { name: chat, kind: "text", position, parentId: tile.id });
    } else if (text.name !== chat) {
      await updateDoc(doc(channelsRef, text.id), { name: chat });
    }
  }
}

/** The first server of yours that has a tile for this Gestr room (the wall). */
export async function findRoomTile(uid: string, roomKey: string) {
  const mine = await getDocs(query(collection(db, "servers"), where("memberUids", "array-contains", uid)));
  // Every server has a Living Room now: the home server's comes first
  // (Digital House, then any open server).
  const rank = (data: { name?: unknown; open?: unknown }) =>
    typeof data.name === "string" && data.name.startsWith("Digital House") ? 0 : data.open === true ? 1 : 2;
  const ordered = [...mine.docs].sort((a, b) => rank(a.data()) - rank(b.data()));
  for (const s of ordered) {
    const tiles = await getDocs(query(collection(db, "servers", s.id, "channels"), where("roomKey", "==", roomKey)));
    const tile = tiles.docs[0];
    if (tile) return { serverId: s.id, channel: { id: tile.id, ...(tile.data() as Omit<Channel, "id">) } };
  }
  return null;
}

/**
 * A new tile and its own chat channel. With a link: a room tile (its Room
 * side opens that page). tv: a Television channel. Neither: a Videochat.
 */
export async function createRoomTile(
  sid: string,
  name: string,
  position: number,
  extra: { image: string; url?: string; tv?: true },
) {
  const channelsRef = collection(db, "servers", sid, "channels");
  const tile = await addDoc(channelsRef, { name, kind: "room", position, ...extra });
  await addDoc(channelsRef, { name: tileChatName(name), kind: "text", position, parentId: tile.id });
  audit("tile.create", { serverId: sid, target: name, detail: extra.url ?? (extra.tv ? "television" : "videochat") });
  return tile.id;
}

export const renameServer = (sid: string, name: string) =>
  logged(updateDoc(doc(db, "servers", sid), { name }), "server.rename", { serverId: sid, target: name });

/** Name, banner and icon together (Server settings). banner or icon: undefined leaves it, null removes it. */
export const saveServerSettings = (
  sid: string,
  name: string,
  banner: string | null | undefined,
  open: boolean,
  icon?: string | null,
  unlisted = false,
) => {
  if (!unlisted) void syncDirectoryEntry(sid, name).catch(() => {});
  return logged(
    updateDoc(doc(db, "servers", sid), {
      name,
      open,
      ...(banner === undefined ? {} : { banner: banner === null ? deleteField() : banner }),
      ...(icon === undefined ? {} : { icon: icon === null ? deleteField() : icon }),
    }),
    "server.settings",
    {
      serverId: sid,
      target: name,
      detail: `${open ? "open to everyone" : "closed"}${banner === undefined ? "" : banner === null ? ", banner removed" : ", banner changed"}${icon === undefined ? "" : icon === null ? ", icon removed" : ", icon changed"}`,
    },
  );
};

/**
 * The other server settings (ServerSettings.tsx): any of the optional fields
 * on the server. what: a few words for the audit log.
 */
export const saveServerExtras = (
  sid: string,
  patch: Partial<Pick<Server, "description" | "announceJoins" | "roles" | "memberRoles" | "blockedWords">>,
  what: string,
) => logged(updateDoc(doc(db, "servers", sid), patch), "server.settings", { serverId: sid, detail: what });

/** Show the server in Find a server, or take it off the list. */
export async function setServerListed(sid: string, name: string, listed: boolean) {
  await updateDoc(doc(db, "servers", sid), { unlisted: listed ? deleteField() : true });
  if (listed) await syncDirectoryEntry(sid, name);
  else await deleteDoc(doc(db, "serverDirectory", sid)).catch(() => {});
  audit("server.settings", { serverId: sid, detail: listed ? "listed in Find a server" : "taken off Find a server" });
}

/** Turn the invite code off: the code stops working and the server has none until a new one is made. */
export async function removeInviteCode(sid: string) {
  const serverRef = doc(db, "servers", sid);
  const current = await getDoc(serverRef);
  const old = typeof current.data()?.inviteCode === "string" ? (current.data()!.inviteCode as string) : "";
  await updateDoc(serverRef, { inviteCode: deleteField() });
  if (old) await deleteDoc(doc(db, "invites", old)).catch(() => {});
  audit("server.invite", { serverId: sid, detail: "invite code turned off" });
}

/** Ban: out of the server, and kept out (not added again, a join request not approved) until unbanned. */
export const banServerMember = (sid: string, uid: string) =>
  logged(updateDoc(doc(db, "servers", sid), { memberUids: arrayRemove(uid), bannedUids: arrayUnion(uid) }), "member.remove", {
    serverId: sid,
    target: uid,
    detail: "banned",
  });
export const unbanServerMember = (sid: string, uid: string) =>
  logged(updateDoc(doc(db, "servers", sid), { bannedUids: arrayRemove(uid) }), "member.add", { serverId: sid, target: uid, detail: "unbanned" });

export const setServerOpen = (sid: string, open: boolean) =>
  logged(updateDoc(doc(db, "servers", sid), { open }), "server.open", { serverId: sid, detail: open ? "open to everyone" : "closed" });

/**
 * Remove a whole server: every channel's messages, the channels, then the
 * server. Only its owner may (rules); the app never offers it for the home
 * server.
 */
export async function deleteServer(sid: string) {
  const channels = await getDocs(collection(db, "servers", sid, "channels"));
  for (const c of channels.docs) {
    const messages = await getDocs(collection(c.ref, "messages"));
    for (const m of messages.docs) await deleteDoc(m.ref);
    await deleteDoc(c.ref);
  }
  await deleteDoc(doc(db, "serverDirectory", sid)).catch(() => {}); // while the server still exists (the rule checks its owner)
  await deleteDoc(doc(db, "servers", sid));
  audit("server.delete", { serverId: sid });
}
export const addServerMembers = (sid: string, uids: string[]) =>
  logged(updateDoc(doc(db, "servers", sid), { memberUids: arrayUnion(...uids) }), "member.add", { serverId: sid, target: uids.join(",") });
export const removeServerMember = (sid: string, uid: string) =>
  logged(updateDoc(doc(db, "servers", sid), { memberUids: arrayRemove(uid) }), "member.remove", { serverId: sid, target: uid });

// ---- channels ---------------------------------------------------------------

/**
 * Rooms that are not part of this app any more. The M2A ACCESS Operation Room
 * moved to the construction project (desktop only, later), and the Trading
 * Floor was removed, so their tiles and chats are hidden here. Their documents are left alone, so the chat
 * history is still there if the room comes back.
 */
const HIDDEN_ROOM_KEYS = new Set(["m2a-operation", "darkwood-wall-street"]);

/** early: the list is the browser's own copy so far, and can be missing channels. */
export function watchChannels(sid: string, cb: (channels: Channel[], early: boolean) => void): Unsubscribe {
  return onSnapshot(query(collection(db, "servers", sid, "channels"), orderBy("position")), (snap) => {
    const all = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Channel, "id">) }));
    const hidden = new Set(all.filter((c) => c.roomKey && HIDDEN_ROOM_KEYS.has(c.roomKey)).map((c) => c.id));
    cb(all.filter((c) => !hidden.has(c.id) && !(c.parentId && hidden.has(c.parentId))), snap.metadata.fromCache);
  });
}

export const createChannel = (
  sid: string,
  name: string,
  kind: Channel["kind"],
  position: number,
  extra: { image?: string; url?: string } = {},
) =>
  logged(addDoc(collection(db, "servers", sid, "channels"), { name, kind, position, ...extra }), "channel.create", {
    serverId: sid,
    target: name,
    detail: kind,
  });

/** A picked image, shrunk to a tile-sized JPEG so it fits in the channel record. */
export function shrinkImage(file: File, maxWidth = 480): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const src = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, maxWidth / img.width);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext("2d");
      URL.revokeObjectURL(src);
      if (!ctx) return reject(new Error("Could not read that image"));
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => {
      URL.revokeObjectURL(src);
      reject(new Error("Could not read that image"));
    };
    img.src = src;
  });
}
/** A room tile's picture (a JPEG data URL, as when the tile was made). */
export const setTileImage = (sid: string, cid: string, image: string, tileName = "") =>
  logged(updateDoc(doc(db, "servers", sid, "channels", cid), { image }), "tile.picture", { serverId: sid, target: tileName || cid });
/** The server's one current announcement; empty clears it. */
export const setAnnouncement = (sid: string, text: string) =>
  logged(
    updateDoc(doc(db, "servers", sid), { announcement: text.trim() ? text.trim().slice(0, 1000) : deleteField() }),
    "server.announce",
    { serverId: sid, target: text.trim().slice(0, 80) },
  );
/**
 * A server's own channels in a new order (Server settings > Channels). The
 * built-in tiles are not part of it: they keep their place at the top
 * (ensureServerTiles). A tile's chat moves with it.
 */
export async function orderTiles(sid: string, tileIds: string[], channels: Channel[]) {
  const batch = writeBatch(db);
  tileIds.forEach((id, i) => {
    const position = i + 1;
    batch.update(doc(db, "servers", sid, "channels", id), { position });
    for (const chat of channels.filter((c) => c.parentId === id)) batch.update(doc(db, "servers", sid, "channels", chat.id), { position });
  });
  await batch.commit();
  audit("channel.order", { serverId: sid, detail: `${tileIds.length} channels` });
}
export const renameChannel = (sid: string, cid: string, name: string) =>
  logged(updateDoc(doc(db, "servers", sid, "channels", cid), { name }), "channel.rename", { serverId: sid, target: name });
/**
 * A channel and every message in it. Firestore never deletes a document's
 * subcollection on its own, so the messages go first, a few hundred at a
 * time; whoever runs the server may delete any message.
 */
export async function deleteChannel(sid: string, cid: string) {
  const messages = collection(db, "servers", sid, "channels", cid, "messages");
  for (;;) {
    const page = await getDocs(query(messages, limit(400)));
    if (page.empty) break;
    const batch = writeBatch(db);
    page.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  await deleteDoc(doc(db, "servers", sid, "channels", cid));
}

/** A room tile goes with its own chat channel(s). */
export async function deleteRoomTile(sid: string, tileId: string, channels: Channel[]) {
  for (const c of channels) if (c.parentId === tileId) await deleteChannel(sid, c.id);
  await deleteChannel(sid, tileId);
  audit("tile.delete", { serverId: sid, target: channels.find((c) => c.id === tileId)?.name ?? tileId });
}

// ---- messages ---------------------------------------------------------------

/** How many messages a chat loads at first, and how many more each "Load older messages" adds. */
export const MESSAGE_PAGE = 150;

export function watchMessages(
  sid: string,
  cid: string,
  cb: (messages: Message[], fromCache?: boolean) => void,
  count = MESSAGE_PAGE,
): Unsubscribe {
  const q = query(collection(db, "servers", sid, "channels", cid, "messages"), orderBy("createdAt", "desc"), limit(count));
  return onSnapshot(q, (snap) => {
    const rows = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        authorUid: data.authorUid as string,
        text: (data.text as string) ?? "",
        files: Array.isArray(data.files) ? (data.files as ChatFile[]) : [],
        sticker: data.sticker?.url ? (data.sticker as Sticker) : undefined,
        invite: data.invite as unknown,
        reactions: data.reactions && typeof data.reactions === "object" ? (data.reactions as Record<string, string[]>) : {},
        // a message we just sent has no server time yet: show it as now
        createdAt: toDate(data.createdAt) ?? new Date(),
        editedAt: toDate(data.editedAt),
      };
    });
    cb(rows.reverse(), snap.metadata.fromCache);
  });
}

export const sendMessage = (
  sid: string,
  cid: string,
  authorUid: string,
  text: string,
  files: ChatFile[] = [],
  sticker?: Sticker,
  invite?: object,
) =>
  addDoc(collection(db, "servers", sid, "channels", cid, "messages"), {
    authorUid,
    text,
    ...(files.length ? { files } : {}),
    ...(sticker ? { sticker } : {}),
    ...(invite ? { invite } : {}),
    createdAt: serverTimestamp(),
  });

/** Add (on) or take back your reaction on a message, like Discord. */
export const reactToMessage = (sid: string, cid: string, mid: string, uid: string, emoji: string, on: boolean) =>
  updateDoc(
    doc(db, "servers", sid, "channels", cid, "messages", mid),
    new FieldPath("reactions", emoji),
    on ? arrayUnion(uid) : arrayRemove(uid),
  );

export const editMessage = (sid: string, cid: string, mid: string, authorUid: string, text: string, invite?: object) =>
  updateDoc(doc(db, "servers", sid, "channels", cid, "messages", mid), {
    authorUid,
    text,
    invite: invite ?? deleteField(),
    editedAt: serverTimestamp(),
  });

export const deleteMessage = (sid: string, cid: string, mid: string) =>
  deleteDoc(doc(db, "servers", sid, "channels", cid, "messages", mid));

// ---- the server's own emojis -------------------------------------------------

/**
 * A server emoji (a picture or a little GIF), used in chat as :name:, or a
 * sticker (kind "sticker"): sent on its own, shown bigger.
 */
export type Emoji = {
  id: string;
  name: string;
  url: string;
  addedBy: string;
  animated: boolean;
  kind?: "emoji" | "sticker";
};

/** A sticker as sent in a message. */
export type Sticker = { url: string; name: string };

export function watchEmojis(sid: string, cb: (emojis: Emoji[]) => void): Unsubscribe {
  return onSnapshot(collection(db, "servers", sid, "emojis"), (snap) => {
    const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Emoji, "id">) }));
    cb(rows.sort((a, b) => a.name.localeCompare(b.name)));
  });
}

export const addEmoji = (sid: string, emoji: Omit<Emoji, "id">) =>
  logged(addDoc(collection(db, "servers", sid, "emojis"), { ...emoji, createdAt: serverTimestamp() }), "emoji.add", {
    serverId: sid,
    target: `:${emoji.name}:`,
    detail: emoji.kind === "sticker" ? "sticker" : "emoji",
  });

export const deleteEmoji = (sid: string, id: string, name = "") =>
  logged(deleteDoc(doc(db, "servers", sid, "emojis", id)), "emoji.delete", { serverId: sid, target: name ? `:${name}:` : id });

// ---- finding servers and asking to join --------------------------------------------------
// Anyone with a Darkwood Node account can search server NAMES (serverDirectory: name only, never channels, members
// or messages) and ask to join. The server's owner / admins approve from the server's settings.

export type DirectoryEntry = { id: string; name: string };

export function watchDirectory(cb: (entries: DirectoryEntry[]) => void, onError?: () => void): Unsubscribe {
  return onSnapshot(
    query(collection(db, "serverDirectory")),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, name: String(d.data().name ?? "") })).filter((e) => e.name)),
    () => onError?.(),
  );
}

/** The owner keeps their server's search entry (name only). Safe to call again: it just rewrites the name. */
export const syncDirectoryEntry = (sid: string, name: string) =>
  setDoc(doc(db, "serverDirectory", sid), { name: name.slice(0, 60), at: serverTimestamp() });

export type JoinRequest = { uid: string; name: string; username: string; at?: Date; announced?: boolean };

export const requestToJoin = (sid: string, uid: string, name: string, username: string) =>
  setDoc(doc(db, "servers", sid, "joinRequests", uid), { uid, name: name.slice(0, 60), username, at: serverTimestamp() });

export const cancelJoinRequest = (sid: string, uid: string) => deleteDoc(doc(db, "servers", sid, "joinRequests", uid));

/** Has this person already asked to join (their own request is the one they are allowed to read)? */
export async function hasRequestedJoin(sid: string, uid: string) {
  try {
    return (await getDoc(doc(db, "servers", sid, "joinRequests", uid))).exists();
  } catch {
    return false;
  }
}

export function watchJoinRequests(sid: string, cb: (requests: JoinRequest[]) => void): Unsubscribe {
  return onSnapshot(
    collection(db, "servers", sid, "joinRequests"),
    (snap) =>
      cb(
        snap.docs
          .map((d) => {
            const data = d.data();
            return { uid: d.id, name: String(data.name ?? ""), username: String(data.username ?? ""), at: toDate(data.at) ?? undefined, announced: data.announced === true };
          })
          .sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0)),
      ),
    () => cb([]),
  );
}

/** Approve: add the person to the server, then clear their request. */
export async function approveJoinRequest(sid: string, uid: string, name: string) {
  await updateDoc(doc(db, "servers", sid), { memberUids: arrayUnion(uid) });
  await deleteDoc(doc(db, "servers", sid, "joinRequests", uid)).catch(() => {});
  audit("member.add", { serverId: sid, target: uid, detail: `approved join request: ${name}` });
}

export async function declineJoinRequest(sid: string, uid: string, name: string) {
  await deleteDoc(doc(db, "servers", sid, "joinRequests", uid));
  audit("member.remove", { serverId: sid, target: uid, detail: `declined join request: ${name}` });
}

/** Mark that the server's admins have been told in its chat. */
export const markJoinRequestAnnounced = (sid: string, uid: string) =>
  updateDoc(doc(db, "servers", sid, "joinRequests", uid), { announced: true });

/** Tell the server's first text channel that someone wants to join (the owner's app does this once per request). */
export async function announceJoinRequest(sid: string, ownerUid: string, name: string, username: string) {
  const channels = await getDocs(query(collection(db, "servers", sid, "channels"), orderBy("position")));
  const first = channels.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Channel, "id">) })).find((c) => c.kind === "text" && !c.parentId);
  if (!first) return;
  await sendMessage(sid, first.id, ownerUid, `Join request: ${name} (@${username}) wants to join. Open the server settings to approve or decline.`);
}

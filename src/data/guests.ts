import { signInAnonymously, signOut, updateProfile } from "firebase/auth";
import { arrayRemove, arrayUnion, collection, doc, getDoc, getDocs, query, serverTimestamp, setDoc, updateDoc, where } from "firebase/firestore";

import { OWNER_EMAIL } from "../firebase-config.js";
import { auth, db } from "../firebase";

/**
 * Guest links (Kaalob 2026-12-10): a link that lets someone into ONE server without an account.
 *
 *   guestLinks/{code}  { serverId, on, createdAt }   made, listed and turned off by the owner account only
 *   guests/{uid}       { code, serverId, name, at }  one anonymous login that came in through a link
 *
 * The guest opens cozycave.app/app/?guest=<code>, gets Firebase's anonymous login, types a name, and is added
 * to that server's memberUids. In there they can do everything a member can (chat, videochat, camera, share
 * screen). They never reach another server, DMs, Find a server or settings. Turning the link off locks every
 * guest of it out at once (the rules check `on`), and takes them off the server's member list.
 * Rules: M2A-Access-Control firestore.rules (guestLinks, guests, isGuest()).
 */

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$/;
const PENDING_KEY = "dh_guest_code";

export type GuestLink = { code: string; serverId: string; on: boolean; createdAt?: number };
export type Guest = { uid: string; code: string; serverId: string; name: string };

export const guestLinkUrl = (code: string) => `https://cozycave.app/app/?guest=${code}`;

/** Only the owner account makes guest links (Kaalob: "only me"). */
export const canMakeGuestLinks = () => (auth.currentUser?.email ?? "").toLowerCase() === OWNER_EMAIL;

export const isGuestLogin = () => Boolean(auth.currentUser?.isAnonymous);

function makeCode() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

/** The guest code in this page's address (?guest=...), kept until the guest has joined. */
export function guestCodeFromUrl(): string {
  const params = new URLSearchParams(location.search);
  const raw = (params.get("guest") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (CODE_RE.test(raw)) {
    try {
      sessionStorage.setItem(PENDING_KEY, raw);
    } catch {
      /* private mode */
    }
    return raw;
  }
  try {
    return sessionStorage.getItem(PENDING_KEY) ?? "";
  } catch {
    return "";
  }
}

export function forgetGuestCode() {
  try {
    sessionStorage.removeItem(PENDING_KEY);
  } catch {
    /* private mode */
  }
  const url = new URL(location.href);
  if (url.searchParams.has("guest")) {
    url.searchParams.delete("guest");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
  }
}

// ---- the owner -----------------------------------------------------------

/** This server's guest links, newest first. */
export async function guestLinksOf(serverId: string): Promise<GuestLink[]> {
  const snap = await getDocs(query(collection(db, "guestLinks"), where("serverId", "==", serverId)));
  return snap.docs
    .map((d) => {
      const data = d.data();
      return {
        code: d.id,
        serverId,
        on: data.on === true,
        createdAt: typeof data.createdAt?.toMillis === "function" ? data.createdAt.toMillis() : undefined,
      };
    })
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

/** A new guest link for this server. Links already on stay on. */
export async function makeGuestLink(serverId: string): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const code = makeCode();
    if ((await getDoc(doc(db, "guestLinks", code))).exists()) continue;
    await setDoc(doc(db, "guestLinks", code), { serverId, on: true, createdAt: serverTimestamp() });
    return code;
  }
  throw new Error("Could not make a link. Try again.");
}

/** The guests who came in through this link. */
export async function guestsOf(code: string): Promise<Guest[]> {
  const snap = await getDocs(query(collection(db, "guests"), where("code", "==", code)));
  return snap.docs.map((d) => ({ uid: d.id, ...(d.data() as Omit<Guest, "uid">) }));
}

/**
 * Turn a link off: it stops working at once, everyone who came in with it is locked out (the rules check `on`)
 * and taken off the server's member list.
 */
export async function turnOffGuestLink(link: GuestLink) {
  await updateDoc(doc(db, "guestLinks", link.code), { on: false });
  const uids = (await guestsOf(link.code)).map((g) => g.uid);
  for (let i = 0; i < uids.length; i += 200) {
    const chunk = uids.slice(i, i + 200);
    if (chunk.length) await updateDoc(doc(db, "servers", link.serverId), { memberUids: arrayRemove(...chunk) });
  }
}

// ---- the guest -----------------------------------------------------------

export type LinkState = { ok: true; serverId: string } | { ok: false; reason: string };

/** Sign in without an account (when not signed in yet) and read the link. */
export async function openGuestLink(code: string): Promise<LinkState> {
  if (!auth.currentUser) await signInAnonymously(auth);
  const snap = await getDoc(doc(db, "guestLinks", code)).catch(() => null);
  const data = snap?.data();
  if (!snap || !snap.exists() || typeof data?.serverId !== "string") return { ok: false, reason: "This guest link does not exist." };
  if (data.on !== true) return { ok: false, reason: "This guest link has been turned off." };
  return { ok: true, serverId: data.serverId };
}

/** Your guest record, when this anonymous login already joined through a link. */
export async function myGuestRecord(): Promise<Guest | null> {
  const user = auth.currentUser;
  if (!user?.isAnonymous) return null;
  const snap = await getDoc(doc(db, "guests", user.uid)).catch(() => null);
  if (!snap?.exists()) return null;
  return { uid: user.uid, ...(snap.data() as Omit<Guest, "uid">) };
}

/** Is the link this guest came in with still on? */
export async function guestLinkOn(code: string): Promise<boolean> {
  const snap = await getDoc(doc(db, "guestLinks", code)).catch(() => null);
  return snap?.data()?.on === true;
}

/** Join the link's server as a guest under this name. */
export async function joinAsGuest(code: string, serverId: string, rawName: string): Promise<Guest> {
  const user = auth.currentUser;
  if (!user?.isAnonymous) throw new Error("Open the guest link again.");
  const name = rawName.trim().replace(/\s+/g, " ").slice(0, 32);
  if (!name) throw new Error("Type your name.");
  // the name on your videochat tile comes from the login (api/dh-token.ts): put it there, then get a fresh token
  await updateProfile(user, { displayName: name }).catch(() => {});
  await user.getIdToken(true).catch(() => {});
  const existing = await myGuestRecord();
  if (!existing) {
    await setDoc(doc(db, "guests", user.uid), { code, serverId, name, at: serverTimestamp() });
  } else if (existing.name !== name) {
    await updateDoc(doc(db, "guests", user.uid), { name });
  }
  // (the shell saves the colour; guest: true marks the card)
  await setDoc(doc(db, "profiles", user.uid), { uid: user.uid, name, username: "", guest: true }, { merge: true });
  const server = await getDoc(doc(db, "servers", serverId)).catch(() => null);
  const members = (server?.data()?.memberUids as string[] | undefined) ?? [];
  if (!members.includes(user.uid)) await updateDoc(doc(db, "servers", serverId), { memberUids: arrayUnion(user.uid) });
  return { uid: user.uid, code, serverId, name };
}

/** Leave: the anonymous login ends; this browser keeps nothing. */
export async function leaveAsGuest() {
  forgetGuestCode();
  await signOut(auth);
}

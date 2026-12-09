import { For, Show, createEffect, createMemo, createResource, createSignal, onCleanup, onMount } from "solid-js";
import { Portal, delegateEvents } from "solid-js/web";

import { Room, RoomEvent } from "livekit-client";

import { type Profile, displayName } from "../data/store";
import { deafened } from "../data/callControls";
import { askTvObs, askTvShared, tvObs, tvObsBusy, tvObsCall, tvShared } from "../data/tvObs";
import { inRoom } from "../data/where";
import { type YtItem, type YtPlayer, type YtState, askYt, ytApi, ytLink, ytPlaylist, ytPosNow, ytShared, ytTitle } from "../data/youtube";
import { auth } from "../firebase";
import { captionVideo } from "../room/livecaptions";
import { SOURCES, failedChannels, loadChannels, playChannel } from "../room/tv";
import { Modal } from "./Modal";

type Tv = { id: number; name: string; url: string; at: number; onAt: number };
/** A channel from the playlists (room/tv.js). */
type TvChannel = { name: string; logo: string; group: string; url: string };
/** The channel you chose for your own side TV. */
type Picked = { name: string; url: string };

/**
 * A channel's own caption text as the lines to show: tags out, empty rows
 * out, and only the newest two (Kaalob: two lines at a time).
 */
function lastTwoLines(text: string) {
  return text
    .split("\n")
    .map((row) => row.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(-2)
    .join("\n");
}
/** Keep `set` on the channel's own captions while it plays. Returns stop(). */
function followCaptions(player: { getCaptionText: () => string }, set: (text: string) => void) {
  const timer = window.setInterval(() => set(lastTwoLines(player.getCaptionText())), 200);
  return () => {
    window.clearInterval(timer);
    set("");
  };
}

/** 0 = captions off, 1 = the television's own, 2 = live captions made here. */
type CcMode = 0 | 1 | 2;
const CC_KEY = "dh_side_tv_cc";
function recallCcMode(): CcMode {
  try {
    const saved = localStorage.getItem(CC_KEY);
    return saved === "1" ? 1 : saved === "2" ? 2 : 0;
  } catch {
    return 0;
  }
}

// a phone or tablet: a touch screen with no pointer to hover with
const TOUCH_ONLY = matchMedia("(hover: none)").matches;

// your own channel, kept in this browser so the TV is still on it next time
const PICKED_KEY = "dh_side_tv";
function recallPicked(): Picked | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(PICKED_KEY) || "null") as Picked | null;
    return saved && typeof saved.name === "string" && /^https:\/\//.test(saved.url ?? "") ? { name: saved.name, url: saved.url } : undefined;
  } catch {
    return undefined;
  }
}
function rememberPicked(next: Picked | undefined) {
  try {
    if (next) localStorage.setItem(PICKED_KEY, JSON.stringify(next));
    else localStorage.removeItem(PICKED_KEY);
  } catch {
    /* private window: it lasts for this visit */
  }
}

/**
 * The TV screen at the top of the right side bar, above the people and the
 * chat (Kaalob). It is always there. A click on it lists every channel to
 * choose from. The TV is the same for everyone (Kaalob: they see what I
 * see): the channel one person picks plays on the TV of everyone in this
 * channel's videochat, and Off turns it off for everyone (data/tvObs.ts,
 * tvShared). Each browser plays the channel itself; only which channel it
 * is travels. Captions, sound, pop out and full screen stay your own.
 * (Outside the videochat there is nobody to share with: the TV is then your
 * own, on the channel you last picked there.) Hovering shows CC (captions), OBS and Off. There is no big
 * view for now (Kaalob: not needed right now).
 *
 * OBS (data/tvObs.ts): anyone in this channel's videochat can put their OBS
 * picture on this TV for everyone in it, with the OBS button. While it is on
 * it takes over the screen (no channel plays under it); when it stops, the
 * TV goes back to the channel it had.
 *
 * With no channel of your own, it shows the first TV turned on in the open
 * tile's Darkwood Room (props.room), only while a TV is on there; when that
 * one goes off, the next one still on (turned on earliest) takes its place,
 * and a channel change follows along. Hide takes that one off until that TV
 * is turned off (a different first TV brings it back). Muted to start (the
 * speaker is yours alone).
 *
 * The room says which TVs are on in its people's LiveKit attributes
 * (room.js publishTvs); this watches the room unseen (a hidden, watch-only
 * pass), so it works without opening the Room side.
 */
export function SideTv(props: { serverId: string; channelId: string; profiles: Map<string, Profile>; room: boolean }) {
  const [tv, setTv] = createSignal<Tv | undefined>();
  // your own channel, and the list it is chosen from
  // Outside the videochat: your own channel, kept in this browser.
  const [ownPick, setOwnPick] = createSignal<Picked | undefined>(recallPicked());
  // In the videochat: the one channel everyone is on (or none: off).
  const sharedPick = () => {
    const s = tvShared();
    return s && s.channelKey === `${props.serverId}/${props.channelId}` && !s.off ? { name: s.name, url: s.url } : undefined;
  };
  const sharing = () => tvObsCall() === `${props.serverId}/${props.channelId}`;
  const picked = (): Picked | undefined => (sharing() ? sharedPick() : ownPick());
  const [picking, setPicking] = createSignal(false);
  function choose(next: Picked | undefined) {
    setPicking(false);
    if (sharing()) {
      // a TV channel (or Off) takes YouTube off for everyone too
      if (ytState()?.on) askYt(`${props.serverId}/${props.channelId}`, { kind: "off" });
      // for everyone in the videochat: the call tells them (and this TV follows it too)
      askTvShared(`${props.serverId}/${props.channelId}`, next ?? null);
      return;
    }
    setOwnPick(next);
    rememberPicked(next);
  }
  const [sound, setSound] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [video, setVideo] = createSignal<HTMLVideoElement>();
  // where live captions (Caption 2, livecaptions.js) are written
  const [ccBox, setCcBox] = createSignal<HTMLDivElement>();
  // The captions never sit on the picture (Kaalob): they go in a strip under
  // the screen, two lines at a time. The channel's own CC is read as text
  // (ownCc); live captions fill the box in the same strip.
  const [ownCc, setOwnCc] = createSignal("");
  // Captions (Kaalob): one CC button, shown while the pointer is over the TV.
  // Each click moves on: off -> Caption 1 (the television's own) -> Caption 2
  // (live captions made here from the sound, for a channel that has none) ->
  // off. Where you leave it is kept in this browser.
  const [ccMode, setCcModeNow] = createSignal<CcMode>(recallCcMode());
  const nextCc = () => {
    const next = ((ccMode() + 1) % 3) as CcMode;
    setCcModeNow(next);
    try {
      localStorage.setItem(CC_KEY, String(next));
    } catch {
      /* private window: it lasts for this visit */
    }
  };
  // Hide: this TV (screen and when it was turned on) stays out of the side bar
  const keyOf = (t: Tv) => `${t.id}|${t.onAt}`;
  const [hidden, setHidden] = createSignal("");
  const shown = () => {
    const now = tv();
    return now && keyOf(now) !== hidden() ? now : undefined;
  };
  // what is on the screen: your own channel first, else the room's TV
  const playing = createMemo<Picked | undefined>(
    () => {
      const mine = picked();
      if (mine) return mine;
      const room = shown();
      return room ? { name: room.name, url: room.url } : undefined;
    },
    undefined,
    { equals: (a, b) => a?.url === b?.url && a?.name === b?.name },
  );

  // the room, watched unseen
  createEffect(() => {
    const { serverId, channelId } = props;
    // a tile without a Darkwood Room has no room TV to follow
    if (!props.room) return;
    const tag = `tv${Math.random().toString(36).slice(2, 8)}`;
    let room: Room | undefined;
    let gone = false;
    let retry = 0;
    const read = () => {
      if (!room) return;
      // every person in the room says the same TVs; take the newest word per screen
      const screens = new Map<number, Tv>();
      for (const p of room.remoteParticipants.values()) {
        let list: Tv[] = [];
        try {
          list = JSON.parse(p.attributes["dw-tv"] || "[]") as Tv[];
        } catch {
          /* not a list */
        }
        for (const t of list) {
          if (typeof t?.url !== "string" || !/^https:\/\//.test(t.url)) continue;
          const had = screens.get(t.id);
          if (!had || t.at > had.at) screens.set(t.id, t);
        }
      }
      const first = [...screens.values()].sort((a, b) => a.onAt - b.onAt || a.id - b.id)[0];
      setTv((now) => (now?.url === first?.url && now?.id === first?.id ? now : first));
    };
    async function connect() {
      try {
        const idToken = await auth.currentUser?.getIdToken();
        if (!idToken || gone) return;
        const res = await fetch("/api/dh-token", {
          method: "POST",
          headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ serverId, channelId, room: true, peek: tag }),
        });
        const pass = (await res.json()) as { url?: string; token?: string };
        if (!res.ok || !pass.url || !pass.token || gone) throw new Error("no pass");
        const next = new Room();
        next
          .on(RoomEvent.ParticipantAttributesChanged, read)
          .on(RoomEvent.ParticipantConnected, read)
          .on(RoomEvent.ParticipantDisconnected, read)
          .on(RoomEvent.Disconnected, () => {
            setTv(undefined);
            if (!gone) retry = window.setTimeout(() => void connect(), 5000);
          });
        // nothing to download: only the attributes are read
        await next.connect(pass.url, pass.token, { autoSubscribe: false });
        if (gone) return void next.disconnect();
        room = next;
        read();
      } catch {
        if (!gone) retry = window.setTimeout(() => void connect(), 10_000);
      }
    }
    void connect();
    onCleanup(() => {
      gone = true;
      window.clearTimeout(retry);
      setTv(undefined);
      void room?.disconnect();
    });
  });

  // ---- OBS on this TV -----------------------------------------------------
  const channelKey = () => `${props.serverId}/${props.channelId}`;
  const obs = createMemo(() => {
    const on = tvObs();
    return on && on.channelKey === channelKey() ? on : undefined;
  });
  // you are in this channel's videochat: only then can your OBS go on its TV
  const inCall = () => tvObsCall() === channelKey();
  // ---- YouTube on this TV (data/youtube.ts): only inside the videochat ------
  const yt = createMemo(() => {
    const s = ytShared();
    return inCall() && s && s.channelKey === channelKey() && s.on && s.queue.length ? (s as YtState) : undefined;
  });
  const ytState = () => {
    const s = ytShared();
    return s && s.channelKey === channelKey() ? (s as YtState) : undefined;
  };
  const doYt = (action: Parameters<typeof askYt>[1]) => askYt(channelKey(), action);
  const nameOf = (uid: string) => displayName(props.profiles.get(uid), "Someone");
  const [ytSound, setYtSound] = createSignal(true);
  const [ytTime, setYtTime] = createSignal({ pos: 0, dur: 0 });
  const [pickTab, setPickTab] = createSignal<string | undefined>();
  const obsName = () => {
    const on = obs();
    if (!on) return "";
    return on.mine ? "Your OBS" : `${displayName(props.profiles.get(on.by), "Someone")}'s OBS`;
  };
  // OBS's sound comes with its picture automatically. On to start (they put
  // it on for the room); the speaker button on the TV turns it off for you alone.
  // Your own is never played here: you already hear it from your computer.
  const [obsSound, setObsSound] = createSignal(true);
  createEffect(() => {
    const on = obs();
    const audio = on && !on.mine ? on.audio : undefined;
    if (!audio) return;
    const el = audio.attach() as HTMLMediaElement;
    el.hidden = true;
    document.body.append(el);
    createEffect(() => {
      el.muted = !obsSound() || deafened();
    });
    onCleanup(() => {
      audio.detach(el);
      el.remove();
    });
  });
  const [obsVideo, setObsVideo] = createSignal<HTMLVideoElement>();
  createEffect(() => {
    const on = obs();
    const el = obsVideo();
    if (!on || !el) return;
    on.track.attach(el);
    onCleanup(() => on.track.detach(el));
  });

  // play it (and again when the channel changes); nothing plays under OBS
  createEffect(() => {
    const now = obs() || yt() ? undefined : playing();
    const el = video();
    setFailed(false);
    if (!now || !el) return;
    const player = playChannel(el, now.url, { muted: true, overlay: false, onFail: () => setFailed(true) });
    // a channel without captions of its own: the strip just stays empty (no message, Kaalob)
    onCleanup(followCaptions(player, setOwnCc));
    // Caption 2: live captions, unless a Room side is showing (the room
    // captions the TV you face there)
    createEffect(() => {
      const box = ccBox();
      if (ccMode() !== 2 || !box || inRoom()) return;
      onCleanup(captionVideo(el, box));
    });
    onCleanup(() => player.destroy());
  });
  createEffect(() => {
    const el = video();
    if (el) el.muted = !sound();
  });

  // on the channel (not OBS): what the captions, the sound and Off belong to
  const onChannel = () => (obs() || yt() ? undefined : playing());

  // ---- Pop out (Kaalob): the TV in a small window of its own ---------------
  // The whole TV (the screen, the captions under it, its buttons) moves into a
  // little always-on-top window (the browser's Document Picture-in-Picture),
  // so it can sit anywhere on the screen, over other apps too. Closing that
  // window, or Pop in, puts it back in the sidebar. The same elements are
  // moved, not copied: the picture never stops.
  let tvEl: HTMLDivElement | undefined;
  let awayEl: HTMLDivElement | undefined;
  let popWindow: Window | undefined;
  const [popped, setPopped] = createSignal(false);
  type DocumentPip = { requestWindow: (size: { width: number; height: number }) => Promise<Window> };
  const documentPip = () => (window as unknown as { documentPictureInPicture?: DocumentPip }).documentPictureInPicture;
  function popIn() {
    const win = popWindow;
    popWindow = undefined;
    if (tvEl && awayEl && tvEl.ownerDocument !== document) awayEl.after(tvEl);
    setPopped(false);
    win?.close();
  }
  async function popOut() {
    if (popped()) return popIn();
    const api = documentPip();
    if (!api || !tvEl) {
      // an older browser: its plain picture-in-picture (the picture only, no captions or buttons)
      const el = obs() ? obsVideo() : video();
      void el?.requestPictureInPicture?.().catch(() => {});
      return;
    }
    try {
      const win = await api.requestWindow({ width: 560, height: 380 });
      // the same look there: this page's styles and its theme switches
      for (const node of document.querySelectorAll('style, link[rel="stylesheet"]')) win.document.head.append(node.cloneNode(true));
      for (const [key, value] of Object.entries(document.documentElement.dataset)) if (value !== undefined) win.document.documentElement.dataset[key] = value;
      win.document.title = "cozycave TV";
      win.document.body.className = "side-tv-window";
      // clicks on its buttons are handled by this page's code
      delegateEvents(["click"], win.document);
      win.document.body.append(tvEl);
      popWindow = win;
      setPopped(true);
      // its own X, or this page going away: back in the sidebar
      win.addEventListener("pagehide", () => {
        if (popWindow === win) popIn();
      });
    } catch {
      /* the browser refused the window: the TV stays where it is */
    }
  }
  onCleanup(popIn);

  // ---- Full screen (Kaalob): the TV over the whole screen ------------------
  // From the sidebar or from its own window (a small window cannot go full
  // screen itself, so the TV comes back to this page first). Esc, or Exit
  // full, ends it.
  const [full, setFull] = createSignal(false);
  const onFullChange = () => setFull(Boolean(tvEl) && document.fullscreenElement === tvEl);
  document.addEventListener("fullscreenchange", onFullChange);
  onCleanup(() => document.removeEventListener("fullscreenchange", onFullChange));
  async function toggleFull() {
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    if (popped()) popIn();
    await tvEl?.requestFullscreen().catch(() => {});
  }
  /** The channel list opens in this page: over the whole screen it would be hidden behind the TV. */
  async function openList() {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    setPicking(true);
  }
  // A touch screen has no pointer to hover with (Kaalob: tap to show). The
  // first tap on the TV shows its buttons and the channel's title for a few
  // seconds; a tap on the picture while they show opens the channel list.
  // A TV that is off has nothing to show first: a tap opens the list.
  const [tapped, setTapped] = createSignal(false);
  let tapTimer = 0;
  const showTools = () => {
    setTapped(true);
    window.clearTimeout(tapTimer);
    tapTimer = window.setTimeout(() => setTapped(false), 5000);
  };
  onCleanup(() => window.clearTimeout(tapTimer));
  function tapScreen() {
    if (TOUCH_ONLY && (playing() || obs()) && !tapped()) return showTools();
    void openList();
  }

  return (
    <>
    {/* where the TV sits in the sidebar while it is in its own window */}
    <div class="side-tv side-tv-away" ref={awayEl} hidden={!popped()}>
      <span>The TV is in its own window.</span>
      <button type="button" class="btn" onClick={popIn}>
        Bring it back
      </button>
    </div>
    <div class="side-tv" ref={tvEl} classList={{ off: !playing() && !obs() && !yt(), "cc-on": Boolean(onChannel()) && ccMode() !== 0, popped: popped() || full(), tapped: tapped() }}>
      <button
        type="button"
        class="side-tv-screen"
        title={sharing() ? "Click to choose a channel for everyone" : "Click to choose a channel"}
        aria-label={obs() ? `TV: ${obsName()}. Choose a channel` : playing() ? `TV: ${playing()!.name}. Choose a channel` : "TV is off. Choose a channel"}
        onClick={tapScreen}
      >
        <Show
          when={obs()}
          fallback={
            <Show when={yt()} fallback={
            <Show
              when={playing()}
              fallback={
                <span class="side-tv-off">
                  <b>TV</b>
                  <small>Click to choose a channel</small>
                </span>
              }
            >
              <video ref={setVideo} autoplay playsinline muted />
              <Show when={failed()}>
                <span class="side-tv-failed">This channel can't play here</span>
              </Show>
            </Show>
            }>
              {(s) => (
                <YtScreen
                  state={s()}
                  muted={!ytSound() || deafened()}
                  cc={ccMode() !== 0}
                  onEnded={(id) => doYt({ kind: "ended", id })}
                  onTime={setYtTime}
                  onBlocked={() => setYtSound(false)}
                />
              )}
            </Show>
          }
        >
          {/* someone's OBS, straight from the call: it takes over the screen */}
          <video ref={setObsVideo} autoplay playsinline muted />
        </Show>
      </button>
      {/* captions: under the screen, never on the picture, two lines at a time */}
      <Show when={onChannel() && ccMode() !== 0}>
        <div class="side-tv-cc">
          <Show when={ccMode() === 1 && ownCc()}>
            <span class="side-tv-cc-own">{ownCc()}</span>
          </Show>
          <div class="live-cc" ref={setCcBox} hidden />
        </div>
      </Show>
      <Show when={obs() ? obsName() : yt() ? `▶ ${yt()!.queue[0].title}` : playing()?.name}>{(name) => <span class="side-tv-name">{name()}</span>}</Show>
      <Show when={onChannel()}>
        <button
          type="button"
          class="icon-btn side-tv-sound"
          aria-pressed={sound()}
          aria-label={sound() ? "Mute the TV" : "Turn the TV sound on"}
          title={sound() ? "Mute (only for you)" : "Sound on (only for you)"}
          onClick={() => setSound((s) => !s)}
        >
          {sound() ? "🔊" : "🔇"}
        </button>
      </Show>
      {/* someone's OBS with sound: the speaker turns it off or on, for you alone */}
      <Show when={obs() && !obs()!.mine && obs()!.sound}>
        <button
          type="button"
          class="icon-btn side-tv-sound"
          aria-pressed={obsSound()}
          aria-label={obsSound() ? "Mute the TV" : "Turn the TV sound on"}
          title={obsSound() ? "Mute (only for you)" : "Sound on (only for you)"}
          onClick={() => setObsSound((s) => !s)}
        >
          {obsSound() ? "🔊" : "🔇"}
        </button>
      </Show>
      {/* over the screen while the pointer is on the TV: CC, OBS, and Off (or Hide) */}
      <div class="side-tv-tools" onClick={() => TOUCH_ONLY && showTools()}>
        <Show when={onChannel() || yt()}>
          <CcButton mode={ccMode()} onNext={nextCc} />
        </Show>
        {/* OBS: put your OBS on this TV for everyone in the videochat, or take it off */}
        <button
          type="button"
          class="side-tv-hide side-tv-obs-btn"
          classList={{ on: Boolean(obs()?.mine) }}
          disabled={!inCall() || tvObsBusy()}
          title={
            !inCall()
              ? "Join this channel's videochat to put OBS on the TV"
              : obs()?.mine
                ? "Take your OBS off the TV"
                : obs()
                  ? "Put your OBS on the TV instead (it takes over)"
                  : "Put your OBS on the TV for everyone here (OBS: Start Virtual Camera first)"
          }
          onClick={() => askTvObs(channelKey())}
        >
          {tvObsBusy() ? "OBS…" : obs()?.mine ? "Stop OBS" : "OBS"}
        </button>
        {/* Full screen: the TV over the whole screen */}
        <Show when={playing() || obs() || yt()}>
          <button type="button" class="side-tv-hide" title={full() ? "Leave full screen (Esc)" : "Show the TV over the whole screen"} onClick={() => void toggleFull()}>
            {full() ? "Exit full" : "Full"}
          </button>
        </Show>
        {/* Pop out: the TV in a small window of its own, on top of everything */}
        <Show when={(playing() || obs() || yt()) && !full() && !TOUCH_ONLY}>
          <button type="button" class="side-tv-hide" title={popped() ? "Put the TV back in the sidebar" : "Open the TV in its own small window, on top of everything"} onClick={() => void popOut()}>
            {popped() ? "Pop in" : "Pop out"}
          </button>
        </Show>
        <Show when={onChannel()}>
          <Show
            when={picked()}
            fallback={
              <button
                type="button"
                class="side-tv-hide"
                title="Take the room's TV off your side bar (it comes back with the next TV)"
                onClick={() => {
                  const room = shown();
                  if (room) setHidden(keyOf(room));
                }}
              >
                Hide
              </button>
            }
          >
            <button type="button" class="side-tv-hide" title={sharing() ? "Turn the TV off for everyone" : "Turn your TV off"} onClick={() => choose(undefined)}>
              Off
            </button>
          </Show>
        </Show>
        <Show when={yt() && !obs()}>
          <button type="button" class="side-tv-hide" title="Turn YouTube off for everyone" onClick={() => doYt({ kind: "off" })}>
            Off
          </button>
        </Show>
      </div>
      {/* YouTube: pause, skip, jump, your own sound, up next (for everyone in the videochat) */}
      <Show when={yt() && !obs() ? yt() : undefined}>
        {(s) => (
          <YtBar
            state={s()}
            time={ytTime()}
            sound={ytSound()}
            nameOf={nameOf}
            onSound={() => setYtSound((on) => !on)}
            onAct={doYt}
            onQueue={() => {
              setPickTab("youtube");
              void openList();
            }}
          />
        )}
      </Show>
      {/* over the whole app, not inside the side bar (which slides, and would carry the list with it) */}
      <Show when={picking()}>
        <Portal mount={document.querySelector<HTMLElement>(".shell") ?? document.body}>
          <ChannelPicker
            open
            now={yt() ? undefined : playing()?.url}
            canTurnOff={Boolean(picked()) || Boolean(yt())}
            onPick={choose}
            onClose={() => {
              setPicking(false);
              setPickTab(undefined);
            }}
            youtube={inCall() ? { state: yt(), nameOf, onAct: doYt } : undefined}
            tab={pickTab() ?? (yt() ? "youtube" : undefined)}
          />
        </Portal>
      </Show>
    </div>
    </>
  );
}

/** The CC button: each click moves on, off -> Caption 1 -> Caption 2 -> off. Its word says where it is now. */
function CcButton(props: { mode: CcMode; onNext: () => void }) {
  const title = () =>
    props.mode === 0
      ? "Captions are off. Click for Caption 1 (the television's own)"
      : props.mode === 1
        ? "Caption 1: the television's own. Click for Caption 2 (live captions)"
        : "Caption 2: live captions made here from the sound. Click to turn captions off";
  return (
    <button type="button" class="side-tv-hide side-tv-cc-btn" classList={{ on: props.mode !== 0 }} aria-label={title()} title={title()} onClick={props.onNext}>
      {props.mode === 0 ? "CC" : `CC ${props.mode}`}
    </button>
  );
}

// more than this in the list: type to narrow it down (the same as the room's own TV list)
const LIST_MAX = 300;
const isUs = (c: TvChannel) => /^(usa|united states)/i.test(c.group);

/**
 * Every channel to choose from: the kinds (News, Sports...) as tabs, a search box, and
 * the channels (the USA first; ones that did not play in this browser last,
 * greyed). A click on one puts it on the side TV.
 */
function ChannelPicker(props: {
  open: boolean;
  /** the channel on right now, marked in the list */
  now?: string;
  canTurnOff: boolean;
  onPick: (next: Picked | undefined) => void;
  onClose: () => void;
  /** in the videochat: the YouTube tab (the queue everyone shares) */
  youtube?: { state?: YtState; nameOf: (uid: string) => string; onAct: (a: Parameters<typeof askYt>[1]) => void };
  /** the tab to open on ("youtube", or a channel kind) */
  tab?: string;
}) {
  const [source, setSource] = createSignal<string>(props.tab === "youtube" && props.youtube ? "youtube" : SOURCES[0].id);
  const [search, setSearch] = createSignal("");
  // loaded the first time the list is opened, then kept (tv.js keeps the list)
  const [channels, { refetch }] = createResource(
    () => (props.open && source() !== "youtube" ? source() : undefined),
    (id) => loadChannels(id) as Promise<TvChannel[]>,
  );
  const failed = createMemo(() => (props.open ? (failedChannels() as Set<string>) : new Set<string>()));
  const found = createMemo(() => {
    if (channels.error) return [];
    const q = search().trim().toLowerCase();
    const bad = failed();
    return (channels() ?? [])
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.group.toLowerCase().includes(q))
      .sort((a, b) => Number(isUs(b)) - Number(isUs(a)) || Number(bad.has(a.url)) - Number(bad.has(b.url)));
  });
  const close = () => {
    setSearch("");
    props.onClose();
  };
  return (
    <Modal title="TV channels" class="tv-picker" open={props.open} onClose={close}>
      <div class="tv-picker-top">
        <div class="tv-picker-tabs" role="tablist">
          <Show when={props.youtube}>
            <button type="button" role="tab" class="tv-tab-yt" aria-selected={source() === "youtube"} onClick={() => setSource("youtube")}>
              YouTube
            </button>
          </Show>
          <For each={SOURCES}>
            {(src) => (
              <button type="button" role="tab" aria-selected={source() === src.id} onClick={() => setSource(src.id)}>
                {src.name}
              </button>
            )}
          </For>
        </div>
        <Show when={source() !== "youtube"}>
          <input class="emoji-search" placeholder="Find a channel" value={search()} onInput={(e) => setSearch(e.currentTarget.value)} />
        </Show>
      </div>
      <Show when={source() === "youtube" && props.youtube}>
        {(y) => <YtTab state={y().state} nameOf={y().nameOf} onAct={y().onAct} />}
      </Show>
      <div class="tv-picker-list" hidden={source() === "youtube"}>
        <Show when={!channels.error} fallback={
          <p class="tv-picker-note">
            Could not load the channel list.{" "}
            <button class="btn" type="button" onClick={() => void refetch()}>
              Try again
            </button>
          </p>
        }>
          <Show when={!channels.loading} fallback={<p class="tv-picker-note">Loading channels…</p>}>
            <Show when={found().length} fallback={<p class="tv-picker-note">No channel with that name.</p>}>
              <For each={found().slice(0, LIST_MAX)}>
                {(c) => (
                  <button
                    type="button"
                    class="tv-channel"
                    classList={{ now: props.now === c.url, bad: failed().has(c.url) }}
                    onClick={() => {
                      setSearch("");
                      props.onPick({ name: c.name, url: c.url });
                    }}
                  >
                    <Show when={c.logo.startsWith("https://")} fallback={<i aria-hidden="true" />}>
                      <img src={c.logo} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.visibility = "hidden")} />
                    </Show>
                    <span>{c.name}</span>
                    <small>{props.now === c.url ? "On now" : failed().has(c.url) ? `${c.group} · didn't play here` : c.group}</small>
                  </button>
                )}
              </For>
              <Show when={found().length > LIST_MAX}>
                <p class="tv-picker-note">Showing the first {LIST_MAX}. Type a name to find the rest.</p>
              </Show>
            </Show>
          </Show>
        </Show>
      </div>
      <div class="modal-actions">
        <Show when={props.canTurnOff}>
          <button class="btn danger" type="button" onClick={() => props.onPick(undefined)}>
            Turn TV off
          </button>
        </Show>
        <button class="btn" type="button" onClick={close}>
          Close
        </button>
      </div>
    </Modal>
  );
}

// ---- YouTube (Kaalob 2026-12-09, data/youtube.ts) ---------------------------

const fmtTime = (s: number) => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

/**
 * The YouTube player on the TV screen. It follows the shared state: the song
 * at queue[0], at the position the state says, paused or playing. Every
 * second it checks it is still in step (an ad or a slow connection pushes it
 * off) and jumps back when it is more than 3 s out. It has no controls of its
 * own: a click on the screen opens the channel list, the bar under it does the rest.
 */
function YtScreen(props: { state: YtState; muted: boolean; cc: boolean; onEnded: (id: string) => void; onTime: (t: { pos: number; dur: number }) => void; onBlocked: () => void }) {
  let host!: HTMLDivElement;
  let player: YtPlayer | undefined;
  let loadedId = "";
  let endedId = "";
  let gone = false;
  const [ready, setReady] = createSignal(false);
  const [failed, setFailed] = createSignal("");
  // in step with the state: the right song, playing or paused, at the right time
  const sync = (hard: boolean) => {
    const p = player;
    const s = props.state;
    const id = s.queue[0]?.id;
    if (!p || !ready() || !id) return;
    const want = ytPosNow(s);
    if (id !== loadedId) {
      loadedId = id;
      endedId = "";
      setFailed("");
      if (s.paused) p.cueVideoById(id, want);
      else p.loadVideoById(id, want);
      return;
    }
    const state = p.getPlayerState?.() as number; // -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued
    if (state === 0 || failed()) return; // ended here: waiting for the queue to move on
    const off = Math.abs((p.getCurrentTime?.() ?? 0) - want);
    if (s.paused) {
      if (state === 1 || state === 3) p.pauseVideo();
      if (off > 1) p.seekTo(want, true);
    } else {
      if (state !== 1 && state !== 3) p.playVideo();
      if ((hard && off > 1) || (state === 1 && off > 3)) p.seekTo(want, true);
    }
  };
  onMount(() => {
    void ytApi().then((YT) => {
      if (gone) return;
      const inner = document.createElement("div");
      host.append(inner);
      player = new YT.Player(inner, {
        width: "100%",
        height: "100%",
        playerVars: { autoplay: 1, controls: 0, disablekb: 1, playsinline: 1, rel: 0, fs: 0, iv_load_policy: 3, cc_load_policy: props.cc ? 1 : 0 },
        events: {
          onReady: () => setReady(true),
          onStateChange: (e: { data: number }) => {
            if (e.data === 0 && loadedId && endedId !== loadedId) {
              endedId = loadedId;
              props.onEnded(loadedId);
            }
          },
          onError: () => {
            // not allowed outside YouTube, gone, or private: say so, then the next song
            const id = loadedId;
            setFailed(id);
            window.setTimeout(() => {
              if (!gone && loadedId === id && endedId !== id) {
                endedId = id;
                props.onEnded(id);
              }
            }, 2500);
          },
        },
      });
    });
  });
  // the state changed (someone pressed something): follow it at once
  createEffect(() => {
    void props.state.at;
    sync(true);
  });
  // the browser would not start it with sound (no click on this page yet): start it muted
  let stuck = 0;
  const tick = window.setInterval(() => {
    sync(false);
    const st = player && ready() ? (player.getPlayerState?.() as number) : 1;
    stuck = !props.state.paused && (st === -1 || st === 5) ? stuck + 1 : 0;
    if (stuck === 3 && player) {
      player.mute();
      player.playVideo();
      props.onBlocked();
    }
    const p = player;
    if (p && ready()) props.onTime({ pos: p.getCurrentTime?.() ?? 0, dur: p.getDuration?.() ?? 0 });
  }, 1000);
  // your own sound (the speaker under the TV, or deafened in the call)
  createEffect(() => {
    if (!ready() || !player) return;
    if (props.muted) player.mute();
    else player.unMute();
  });
  // captions: YouTube's own, when the video has them
  createEffect(() => {
    if (!ready() || !player) return;
    try {
      if (props.cc) {
        player.loadModule?.("captions");
        player.setOption?.("captions", "track", { languageCode: "en" });
      } else player.unloadModule?.("captions");
    } catch {
      /* this video has no captions */
    }
  });
  onCleanup(() => {
    gone = true;
    window.clearInterval(tick);
    player?.destroy?.();
  });
  return (
    <span class="side-tv-yt">
      <div class="side-tv-yt-host" ref={host} />
      <Show when={failed()}>
        <span class="side-tv-failed">This video can't play here. Next song…</span>
      </Show>
    </span>
  );
}

/** Under the TV while YouTube plays: pause, skip, jump, your own sound, up next, who did what. */
function YtBar(props: {
  state: YtState;
  time: { pos: number; dur: number };
  sound: boolean;
  nameOf: (uid: string) => string;
  onSound: () => void;
  onAct: (a: Parameters<typeof askYt>[1]) => void;
  onQueue: () => void;
}) {
  const now = () => props.state.queue[0];
  const next = () => props.state.queue[1];
  const more = () => Math.max(0, props.state.queue.length - 2);
  const dur = () => props.time.dur;
  const pos = () => (props.state.paused ? props.state.pos : props.time.pos);
  const who = () => {
    const s = props.state;
    const first = now() ? `${props.nameOf(now()!.by)} added this` : "";
    const note = s.note && s.note.what !== "put this on" && s.note.what !== "added a song" ? `${props.nameOf(s.note.by)} ${s.note.what}` : "";
    return [first, note].filter(Boolean).join(" · ");
  };
  return (
    <div class="yt-bar">
      <div class="yt-controls">
        <button
          type="button"
          class="icon-btn"
          title={props.state.paused ? "Play for everyone" : "Pause for everyone"}
          aria-label={props.state.paused ? "Play for everyone" : "Pause for everyone"}
          onClick={() => props.onAct(props.state.paused ? { kind: "resume" } : { kind: "pause", pos: props.time.pos || ytPosNow(props.state) })}
        >
          {props.state.paused ? "▶" : "⏸"}
        </button>
        <button type="button" class="icon-btn" title="Skip for everyone" aria-label="Skip for everyone" onClick={() => now() && props.onAct({ kind: "skip", id: now()!.id })}>
          ⏭
        </button>
        <span class="yt-time">{fmtTime(pos())}</span>
        <span
          class="yt-seek"
          role="slider"
          aria-label="Jump to a part of the song, for everyone"
          aria-valuemin={0}
          aria-valuemax={Math.round(dur())}
          aria-valuenow={Math.round(pos())}
          title="Jump, for everyone"
          onClick={(e) => {
            if (!dur()) return;
            const box = e.currentTarget.getBoundingClientRect();
            props.onAct({ kind: "seek", pos: Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) * dur() });
          }}
        >
          <i style={{ width: dur() ? `${Math.min(100, (pos() / dur()) * 100)}%` : "0%" }} />
        </span>
        <span class="yt-time">{fmtTime(dur())}</span>
        <button type="button" class="icon-btn" aria-pressed={props.sound} title={props.sound ? "Mute (only for you)" : "Sound on (only for you)"} aria-label={props.sound ? "Mute YouTube for you" : "Turn YouTube sound on for you"} onClick={props.onSound}>
          {props.sound ? "🔊" : "🔇"}
        </button>
      </div>
      <div class="yt-next">
        <span>UP NEXT</span>
        <b>{next() ? next()!.title : "Nothing yet"}</b>
        <Show when={more()}>
          <span>+{more()}</span>
        </Show>
        <button type="button" class="btn yt-queue-btn" onClick={props.onQueue}>
          Queue
        </button>
      </div>
      <Show when={who()}>
        <div class="yt-who">{who()}</div>
      </Show>
    </div>
  );
}

/** The channel list's YouTube tab: paste a link (a video or a playlist), then the shared queue. */
function YtTab(props: { state?: YtState; nameOf: (uid: string) => string; onAct: (a: Parameters<typeof askYt>[1]) => void }) {
  const [link, setLink] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [note, setNote] = createSignal("");
  const me = () => auth.currentUser?.uid ?? "";
  async function add(now: boolean) {
    const found = ytLink(link());
    if (!found) {
      setNote("That is not a YouTube link.");
      return;
    }
    setBusy(true);
    setNote(found.list ? "Reading the playlist…" : "");
    try {
      let ids = found.video ? [found.video] : [];
      if (found.list) {
        const list = await ytPlaylist(found.list);
        if (list.length) {
          // a song in a playlist: start there, then the rest of the playlist
          const at = found.video ? list.indexOf(found.video) : -1;
          ids = at > 0 ? [...list.slice(at), ...list.slice(0, at)] : found.video && at < 0 ? [found.video, ...list] : list;
        }
      }
      const titles = await Promise.all(ids.map((id) => ytTitle(id)));
      const items: YtItem[] = ids.flatMap((id, i) => (titles[i] ? [{ id, title: titles[i]!, by: me() }] : []));
      const skipped = ids.length - items.length;
      if (!items.length) {
        setNote("That video can't play outside YouTube.");
        return;
      }
      props.onAct(now ? { kind: "play", items } : { kind: "add", items });
      setLink("");
      setNote(
        `${now ? "Playing" : "Added"} ${items.length > 1 ? `${items.length} songs` : `"${items[0].title}"`}.` + (skipped ? ` ${skipped} skipped (can't play outside YouTube).` : ""),
      );
    } finally {
      setBusy(false);
    }
  }
  const queue = () => (props.state?.on ? props.state.queue : []);
  return (
    <div class="yt-tab">
      <form
        class="yt-add"
        onSubmit={(e) => {
          e.preventDefault();
          void add(!queue().length);
        }}
      >
        <input class="emoji-search" placeholder="Paste a YouTube link (a video or a playlist)" value={link()} onInput={(e) => setLink(e.currentTarget.value)} disabled={busy()} />
        <button type="button" class="btn" disabled={busy() || !link().trim()} onClick={() => void add(false)}>
          Add to queue
        </button>
        <button type="button" class="btn primary" disabled={busy() || !link().trim()} onClick={() => void add(true)}>
          Play now
        </button>
      </form>
      <Show when={note()}>
        <p class="yt-tab-note">{note()}</p>
      </Show>
      <div class="tv-picker-list">
        <Show when={queue().length} fallback={<p class="tv-picker-note">Nothing on yet. Paste a link above: it plays for everyone in this videochat.</p>}>
          <For each={queue()}>
            {(q, i) => (
              <div class="yt-q-row" classList={{ now: i() === 0 }}>
                <span class="yt-q-num">{i() === 0 ? "▶" : i()}</span>
                <img class="yt-thumb" src={`https://i.ytimg.com/vi/${q.id}/mqdefault.jpg`} alt="" loading="lazy" />
                <span class="yt-q-text">
                  <b>{q.title}</b>
                  <small>
                    {i() === 0 ? "Playing now · " : ""}added by {props.nameOf(q.by)}
                  </small>
                </span>
                <Show
                  when={i() === 0}
                  fallback={
                    <button type="button" class="yt-x" title="Take it off the queue" aria-label={`Take ${q.title} off the queue`} onClick={() => props.onAct({ kind: "remove", index: i() })}>
                      ✕
                    </button>
                  }
                >
                  <button type="button" class="btn" onClick={() => props.onAct({ kind: "skip", id: q.id })}>
                    Skip
                  </button>
                </Show>
              </div>
            )}
          </For>
        </Show>
      </div>
      <p class="yt-tab-note">Everyone in this videochat hears the same song at the same moment. Anyone can add, skip, pause or jump.</p>
    </div>
  );
}

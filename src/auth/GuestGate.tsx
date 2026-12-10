import { type JSX, Match, Show, Switch, createSignal, onMount } from "solid-js";

import { auth } from "../firebase";
import { type Guest, forgetGuestCode, guestLinkOn, joinAsGuest, leaveAsGuest, myGuestRecord, openGuestLink } from "../data/guests";

import "./auth.css";

type Step = "checking" | "name" | "closed" | "ready";

/**
 * The door for a guest link (data/guests.ts): no account, only a name. Someone who already came in through a
 * link (same browser) goes straight in while that link is on. The children are the app itself, locked to the
 * one server.
 */
export function GuestGate(props: { code: string; children: (guest: Guest) => JSX.Element }) {
  const [step, setStep] = createSignal<Step>("checking");
  const [guest, setGuest] = createSignal<Guest | null>(null);
  const [serverId, setServerId] = createSignal("");
  const [message, setMessage] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  async function run() {
    setMessage("");
    try {
      const mine = auth.currentUser?.isAnonymous ? await myGuestRecord() : null;
      if (mine) {
        if (await guestLinkOn(mine.code)) {
          forgetGuestCode();
          setGuest(mine);
          setStep("ready");
          return;
        }
        // that link was turned off. A NEW link starts over with a new guest login.
        if (props.code && props.code !== mine.code) {
          // start over with a fresh guest login (openGuestLink below signs in again)
          await auth.signOut();
          return run();
        } else {
          setMessage("The guest link you used has been turned off.");
          setStep("closed");
          return;
        }
      }
      if (!props.code) {
        setMessage("Open your guest link again to come in.");
        setStep("closed");
        return;
      }
      const link = await openGuestLink(props.code);
      if (!link.ok) {
        setMessage(link.reason);
        setStep("closed");
        return;
      }
      setServerId(link.serverId);
      setStep("name");
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      setMessage(
        code === "auth/operation-not-allowed" || code === "auth/admin-restricted-operation"
          ? "Guest links are not switched on yet."
          : "Could not reach cozycave. Check your connection and try again.",
      );
      setStep("closed");
    }
  }

  onMount(() => void run());

  async function join(event: SubmitEvent) {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    setBusy(true);
    setMessage("");
    try {
      const g = await joinAsGuest(props.code, serverId(), String(form.get("name") ?? ""));
      forgetGuestCode();
      setGuest(g);
      setStep("ready");
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      setMessage(code === "permission-denied" ? "This guest link no longer works." : err instanceof Error ? err.message : "Could not join. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const card = (status: string, colour: string, body: JSX.Element) => (
    <main class="auth-page">
      <section class="auth-card">
        <header class="auth-bar">
          <span class="dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span class="prompt">
            <b>~/cozycave</b> $ guest
          </span>
          <span class="status" style={{ "--status-colour": colour }}>
            {status}
          </span>
        </header>
        <div class="auth-body">{body}</div>
      </section>
    </main>
  );

  return (
    <Switch>
      <Match when={step() === "ready" && guest()}>{(g) => props.children(g())}</Match>
      <Match when={step() === "checking"}>{null}</Match>
      <Match when={step() === "name"}>
        {card(
          "invited",
          "#4ADE80",
          <>
            <h1 class="auth-title">Join as a guest</h1>
            <p class="auth-note">You were invited to cozycave. No account needed: type the name people will see.</p>
            <form class="auth-form" onSubmit={join}>
              <label class="auth-field">
                <span>Your name</span>
                <input name="name" autocomplete="name" maxLength={32} required autofocus />
              </label>
              <Show when={message()}>
                <p class="auth-error" role="alert">
                  {message()}
                </p>
              </Show>
              <button class="auth-submit" type="submit" disabled={busy()}>
                Join
              </button>
            </form>
          </>,
        )}
      </Match>
      <Match when={step() === "closed"}>
        {card(
          "closed",
          "#F87171",
          <>
            <h1 class="auth-title">Can't come in</h1>
            <p class="auth-note">{message()}</p>
            <div class="auth-links">
              <button type="button" onClick={() => void run()}>
                Try again
              </button>
              <button type="button" onClick={() => void leaveAsGuest().then(() => location.assign("/app/"))}>
                Log in with an account
              </button>
            </div>
          </>,
        )}
      </Match>
    </Switch>
  );
}

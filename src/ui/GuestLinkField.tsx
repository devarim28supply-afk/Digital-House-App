import { For, Show, createEffect, createSignal, on } from "solid-js";

import { type GuestLink, canMakeGuestLinks, guestLinkUrl, guestLinksOf, guestsOf, makeGuestLink, turnOffGuestLink } from "../data/guests";
import type { Server } from "../data/store";

/**
 * Server settings > Invites, for the owner account only: guest links (data/guests.ts). Someone who opens one
 * comes into this server with only a name, no account. A link works until it is turned off here; turning it
 * off locks out everyone who came in with it.
 */
export function GuestLinkField(props: { server?: Server }) {
  const [links, setLinks] = createSignal<(GuestLink & { guests: number })[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [copied, setCopied] = createSignal("");

  async function load() {
    const sid = props.server?.id;
    if (!sid || !canMakeGuestLinks()) return;
    try {
      const on = (await guestLinksOf(sid)).filter((l) => l.on);
      setLinks(await Promise.all(on.map(async (l) => ({ ...l, guests: (await guestsOf(l.code).catch(() => [])).length }))));
    } catch {
      setError("Could not load the guest links.");
    }
  }
  createEffect(on(() => props.server?.id, () => void load()));

  async function create() {
    if (!props.server) return;
    setBusy(true);
    setError("");
    try {
      await makeGuestLink(props.server.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not make a link.");
    } finally {
      setBusy(false);
    }
  }

  async function turnOff(link: GuestLink) {
    setBusy(true);
    setError("");
    try {
      await turnOffGuestLink(link);
      await load();
    } catch {
      setError("Could not turn that link off. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(guestLinkUrl(code));
      setCopied(code);
      setTimeout(() => setCopied(""), 1500);
    } catch {
      setError("Could not copy. Select the link and copy it.");
    }
  }

  return (
    <Show when={canMakeGuestLinks()}>
      <div class="field">
        <span>Guest link</span>
        <small class="set-note">
          Anyone with this link comes into this server with just a name, no account. They can chat, join videochats, use
          their camera and share their screen here, and nothing else. It works until you turn it off.
        </small>
        <For each={links()}>
          {(link) => (
            <div class="invite-row">
              <code class="invite-code">{guestLinkUrl(link.code)}</code>
              <button class="btn" type="button" onClick={() => void copy(link.code)}>
                {copied() === link.code ? "Copied" : "Copy"}
              </button>
              <button class="btn danger" type="button" disabled={busy()} onClick={() => void turnOff(link)}>
                Turn off
              </button>
              <small>{link.guests === 1 ? "1 guest" : `${link.guests} guests`}</small>
            </div>
          )}
        </For>
        <div class="set-actions">
          <button class="btn" type="button" disabled={busy() || !props.server} onClick={() => void create()}>
            {busy() ? "Working…" : links().length ? "New guest link" : "Create guest link"}
          </button>
        </div>
        <Show when={error()}>
          <p class="form-error" role="alert">
            {error()}
          </p>
        </Show>
      </div>
    </Show>
  );
}

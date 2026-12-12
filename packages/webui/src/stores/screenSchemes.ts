/**
 * Screen-scheme registry state (the settings' 游戏内显示校准 pane's
 * screen-scheme picker and its app-wide event wiring share it).
 *
 * The backend's layout poller watches the connected monitor arrangement
 * and keeps a registry of every layout it has seen (fingerprinted) — the
 * anchor calibration stores one header-band block per scheme, so the
 * picker lists the registry and rows can delete stale entries. The list
 * is fetched once on first use and then kept current by the backend's
 * `wowsp://screen-schemes` push, which carries the FULL scheme list plus
 * `added` (the fingerprint that just appeared — the app-wide listener
 * turns it into the new-scheme toast; see ScreenSchemeToast).
 *
 * The state lives in a store rather than the settings section because the
 * event must be mounted APP-WIDE (the toast fires wherever the user is
 * when the backend records a new layout) while the picker reads the same
 * list; the section may not be mounted when an event lands, which is
 * fine — the next mount reads the stored list.
 */
import { defineStore } from "pinia";
import { ref } from "vue";

import { api, type ScreenSchemeInfo, type ScreenSchemesEvent } from "@/api";

export const useScreenSchemesStore = defineStore("screenSchemes", () => {
  const schemes = ref<ScreenSchemeInfo[]>([]);
  /** The latest backend push, verbatim — `added != null` is the
   *  new-scheme toast's trigger (ScreenSchemeToast watches it). */
  const lastEvent = ref<ScreenSchemesEvent | null>(null);

  let unlisten: (() => void) | null = null;
  /** Shared first-fetch promise — parallel first users (AppShell's mount
   *  and the settings section opening the picker) await one read. */
  let firstFetch: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    schemes.value = await api.fetchScreenSchemes();
  }

  /** Fetch the list once (first use). A failure leaves the empty list in
   *  place — the picker row shows its empty hint, and the next event (or
   *  a delete re-read) fills it; the promise stays resolved so first-use
   *  callers never reject into an unhandled lane. */
  function ensure(): Promise<void> {
    firstFetch ??= refresh().catch(() => {});
    return firstFetch;
  }

  /** App-wide mount (ScreenSchemeToast, AppShell): first fetch, then the
   *  ONE event subscription. Idempotent — AppShell remounts (dev HMR,
   *  shell recreations) must not stack listeners. */
  async function mount(): Promise<void> {
    if (unlisten) return;
    await ensure();
    const off = await api.listenScreenSchemes((event) => {
      lastEvent.value = event;
      schemes.value = event.schemes;
    });
    // The await lost a race with an unmount() (or a second mount won with
    // its own subscription): drop whichever listener we were handed.
    if (unlisten) {
      off?.();
      return;
    }
    unlisten = off ?? null;
  }

  function unmount(): void {
    unlisten?.();
    unlisten = null;
  }

  /** Delete one scheme through the backend RPC, then re-read the list.
   *  The backend's own event also carries the post-delete list, but the
   *  RPC's ack is the only ordering guarantee — the refresh keeps the
   *  picker honest even if the push is still in flight. */
  async function remove(fingerprint: string): Promise<void> {
    await api.deleteScreenScheme(fingerprint);
    await refresh().catch(() => {});
  }

  return { schemes, lastEvent, ensure, mount, unmount, refresh, remove };
});

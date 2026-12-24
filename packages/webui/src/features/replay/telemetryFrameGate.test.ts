import { describe, expect, it } from "vitest";

import { TELEMETRY_STALE_MS, telemetryFrameVerdict } from "./telemetryFrameGate";

describe("telemetryFrameVerdict", () => {
  const now = 1_000_000;

  it("mirrors the Rust poller's emit cap (ingame_plugin.rs TELEMETRY_STALE_MS)", () => {
    // A deliberate change-detector for a cross-language contract: the
    // poller drops frames older than 30 s before emitting, so this belt
    // must not sit BELOW it (a smaller value here would call frames the
    // poller still delivers stale and flap the consumers' lock). Change
    // both together, on purpose. Three more webui sites still hold the same
    // 30 s as bare literals and are NOT covered by this pin: the aim card's
    // intake gate and its freshness watchdog (overlay/aimcard.ts) and the
    // plugin store's identity freshness (stores/ingamePlugin.ts); the
    // builds bridge names it (stores/liveBuilds.ts PROBE_TTL_MS).
    expect(TELEMETRY_STALE_MS).toBe(30_000);
  });
  const frame = (t: number, players?: Record<string, boolean>) =>
    ({ t, battle: "b", ...(players ? { players } : {}) });

  it("reads a missing or non-number stamp as stale (the poller's rule), and a non-finite one as its own conservative choice", () => {
    // `Number.isFinite`: +Infinity would otherwise read as infinitely fresh.
    expect(telemetryFrameVerdict({}, now)).toEqual({ verdict: "stale" });
    expect(telemetryFrameVerdict({ t: NaN }, now)).toEqual({ verdict: "stale" });
    expect(telemetryFrameVerdict({ t: Infinity }, now)).toEqual({ verdict: "stale" });
    expect(telemetryFrameVerdict({ t: -Infinity }, now)).toEqual({ verdict: "stale" });
    // A non-finite CLOCK fails closed too (the `!(age <= cap)` form).
    expect(telemetryFrameVerdict(frame(now - 1, { a: true }), NaN)).toEqual({
      verdict: "stale",
    });
    expect(telemetryFrameVerdict({ t: NaN, players: {} }, now)).toEqual({
      verdict: "stale",
    });
  });

  it("applies a fresh frame that carries its alive map", () => {
    const gate = telemetryFrameVerdict(frame(now - 1, { a: true }), now);
    expect(gate).toEqual({ verdict: "apply", players: { a: true } });
  });

  it("applies the quit-clear too: a PRESENT empty map is the reset, never a hold", () => {
    expect(telemetryFrameVerdict(frame(now, {}), now)).toEqual({
      verdict: "apply",
      players: {},
    });
  });

  it("holds on a fresh fail-safe frame without a map (an outage, not a verdict)", () => {
    expect(telemetryFrameVerdict(frame(now), now)).toEqual({ verdict: "no-map" });
    expect(telemetryFrameVerdict(frame(now - TELEMETRY_STALE_MS), now)).toEqual({
      verdict: "no-map",
    });
  });

  it("releases on a stale frame — with OR without its map (stale wins)", () => {
    const stale = now - TELEMETRY_STALE_MS - 1;
    expect(telemetryFrameVerdict(frame(stale, { a: true }), now)).toEqual({ verdict: "stale" });
    // MUT:stale-before-no-map — the load-bearing precedence: a stale
    // players-less frame must still
    // reach the stale branch (the lock release), never the players-less
    // hold placed after it.
    expect(telemetryFrameVerdict(frame(stale), now)).toEqual({ verdict: "stale" });
  });
});

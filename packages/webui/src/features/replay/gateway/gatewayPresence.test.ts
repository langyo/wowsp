/** Pure presence mapping: the host frame → hero voice and the presence
 *  tag values the phone renders. The view itself is a thin consumer. */
import { describe, expect, it } from "vitest";

import {
  gatewayIconTone,
  heroVoiceOf,
  hostPresence,
  shouldAutoResume,
} from "./gatewayPresence";

describe("hostPresence", () => {
  it("distinguishes online, offline and the pre-hello unknown state", () => {
    expect(hostPresence(true)).toBe("online");
    expect(hostPresence(false)).toBe("offline");
    expect(hostPresence(null)).toBe("unknown");
  });
});

describe("gatewayIconTone", () => {
  it("is linked only while online with a live subscriber", () => {
    expect(gatewayIconTone("online", 2)).toBe("linked");
    expect(gatewayIconTone("online", 0)).toBe("online");
    // A stale count on a stopped publisher must not paint "linked".
    expect(gatewayIconTone("stopped", 2)).toBe("idle");
    expect(gatewayIconTone("captcha", 0)).toBe("pending");
    expect(gatewayIconTone("error", 0)).toBe("error");
  });
});

describe("shouldAutoResume", () => {
  it("resumes an enabled service whose publisher is stopped and has a route", () => {
    expect(shouldAutoResume({ enabled: true, phase: "stopped", route: "r:asia:1" })).toBe(true);
  });

  it("never resumes a service that is off, routeless, or already connecting", () => {
    expect(shouldAutoResume({ enabled: false, phase: "stopped", route: "r:asia:1" })).toBe(false);
    expect(shouldAutoResume({ enabled: true, phase: "stopped", route: null })).toBe(false);
    expect(shouldAutoResume({ enabled: true, phase: "online", route: "r:asia:1" })).toBe(false);
    expect(shouldAutoResume({ enabled: true, phase: "captcha", route: "r:asia:1" })).toBe(false);
    expect(shouldAutoResume({ enabled: true, phase: "connecting", route: "r:asia:1" })).toBe(false);
  });
});

describe("heroVoiceOf", () => {
  it("offline desktop wins over a retained battle", () => {
    const voice = heroVoiceOf({ hostOnline: false, ended: true, connected: true });
    expect(voice.tone).toBe("offline");
    expect(voice.hintKey).toBe("gateway.waitingHost");
  });

  it("connected + online desktop speaks the live waiting voice", () => {
    const voice = heroVoiceOf({ hostOnline: true, ended: false, connected: true });
    expect(voice).toMatchObject({ tone: "live", hintKey: "gateway.waitingBattle" });
  });

  it("connected without a host frame yet does not claim the desktop is online", () => {
    const voice = heroVoiceOf({ hostOnline: null, ended: false, connected: true });
    expect(voice).toMatchObject({ tone: "live", hintKey: "gateway.waitingPresence" });
  });

  it("a retained battle over its grace window keeps the ended voice", () => {
    const voice = heroVoiceOf({ hostOnline: true, ended: true, connected: true });
    expect(voice).toMatchObject({ tone: "ended", titleKey: "gateway.heroEndedTitle" });
  });

  it("disconnected keeps the idle voice even while the last presence was online", () => {
    const voice = heroVoiceOf({ hostOnline: true, ended: false, connected: false });
    expect(voice.tone).toBe("idle");
  });
});

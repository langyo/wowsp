/**
 * The battle clock: one parse for every surface that needs battle seconds.
 *
 * The panel's Vue composable and the bare-DOM overlay both ride this module,
 * so a parse that reads differently between the two is the failure mode this
 * file exists to prevent — and the cases that matter are the degenerate
 * stamps (mid-write arena files carry partial or absent values).
 */
import { describe, expect, it } from "vitest";

import { battleStartMs, battleElapsedS, battleClockLabel } from "./battleClock";

describe("battleStartMs", () => {
  it("parses the arena file's own stamp", () => {
    const ms = battleStartMs("12.07.2026 21:45:00");
    expect(ms).toBe(new Date(2026, 6, 12, 21, 45, 0).getTime());
  });

  it("accepts an ISO-style separator and a missing seconds part", () => {
    expect(battleStartMs("12.07.2026T21:45:03")).toBe(
      new Date(2026, 6, 12, 21, 45, 3).getTime(),
    );
    expect(battleStartMs("12.07.2026 21:45")).toBe(new Date(2026, 6, 12, 21, 45, 0).getTime());
  });

  it("reads nothing from a missing or malformed stamp", () => {
    expect(battleStartMs(null)).toBeNull();
    expect(battleStartMs(undefined)).toBeNull();
    expect(battleStartMs("")).toBeNull();
    // A mid-write arena file's half-written value.
    expect(battleStartMs("12.07.2026")).toBeNull();
    expect(battleStartMs("20260712_214500")).toBeNull();
  });
});

describe("battleElapsedS", () => {
  it("counts whole seconds from the stamp", () => {
    const dt = "12.07.2026 21:45:00";
    const now = new Date(2026, 6, 12, 21, 47, 30).getTime();
    expect(battleElapsedS(dt, now)).toBe(150);
  });

  it("never goes negative when the clock is behind the stamp", () => {
    const dt = "12.07.2026 21:45:00";
    const before = new Date(2026, 6, 12, 21, 44, 0).getTime();
    expect(battleElapsedS(dt, before)).toBe(0);
  });

  it("answers null for an unreadable stamp", () => {
    expect(battleElapsedS("nonsense", Date.now())).toBeNull();
    expect(battleElapsedS(null, Date.now())).toBeNull();
  });
});

describe("battleClockLabel", () => {
  it("formats as minutes and seconds", () => {
    // Minutes are zero-padded; hours only appear once there are any.
    expect(battleClockLabel(0)).toBe("00:00");
    expect(battleClockLabel(65)).toBe("01:05");
    expect(battleClockLabel(600)).toBe("10:00");
  });

  it("switches to the hour form past an hour", () => {
    expect(battleClockLabel(3723)).toBe("1:02:03");
  });

  it("reads nothing from an absent value", () => {
    expect(battleClockLabel(null)).toBeNull();
  });
});
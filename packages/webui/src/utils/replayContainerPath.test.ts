import { describe, expect, it } from "vitest";

import {
  REPLAY_CONTAINER_ACCEPT,
  REPLAY_CONTAINER_EXTENSIONS,
  isReplayContainerPath,
} from "./replayContainerPath";

describe("replay container rule", () => {
  it("is one list: every listed extension passes the predicate and feeds the picker's accept value", () => {
    expect([...REPLAY_CONTAINER_EXTENSIONS]).toEqual([".wowsreplay", ".korablireplay"]);
    for (const ext of REPLAY_CONTAINER_EXTENSIONS) {
      expect(isReplayContainerPath(`20260101_120000${ext}`), ext).toBe(true);
      expect(isReplayContainerPath(`C:\\picks\\battle${ext.toUpperCase()}`), ext).toBe(true);
    }
    // The exact string the mobile picker has always rendered.
    expect(REPLAY_CONTAINER_ACCEPT).toBe(".wowsreplay,.korablireplay");
  });

  it("matches a case-insensitive suffix only — not a prefix, a doubled extension or a non-string", () => {
    expect(isReplayContainerPath("temp.wowsreplay")).toBe(true);
    expect(isReplayContainerPath("x.KORABLIREPLAY")).toBe(true);
    for (const p of ["replay.txt", "a.wowsreplay.bak", "a.wowsreplay.tmp", "wowsreplay", "", null, undefined, 7]) {
      expect(isReplayContainerPath(p), String(p)).toBe(false);
    }
  });
});

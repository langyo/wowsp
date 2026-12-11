/**
 * Tests for the minimap-vision loader (visionEventsLoader.ts): the single
 * per-replay fetch behind the 点亮 badge's enemy half.
 *
 * Contract: one IPC call per replay path (the badge re-derives at 10 Hz, the
 * decode is seconds-scale), a failed load degrades to the shared EMPTY
 * vector instead of rejecting (the badge then keeps the sample-gap rule), and
 * a failure is EVICTED so a later call retries — a transient transport error
 * must not poison the cache for the session. Retention is capped so a long
 * replay-switching session does not accumulate every battle's events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({ read: vi.fn() }));

vi.mock("@/api", () => ({ api: { readReplayVisionEvents: probe.read } }));

import {
  EMPTY_VISION_EVENTS,
  loadVisionEvents,
  resetVisionEventLoads,
} from "./visionEventsLoader";

const EVENT = { time: 10, entityId: 5, visible: true, packedData: 1 };

beforeEach(() => {
  resetVisionEventLoads();
  probe.read.mockReset();
});
afterEach(() => resetVisionEventLoads());

describe("loadVisionEvents", () => {
  it("fetches a replay's vision events exactly once per path", async () => {
    probe.read.mockResolvedValue([EVENT]);
    const [a, b] = await Promise.all([
      loadVisionEvents("/r/a.wowsreplay"),
      loadVisionEvents("/r/a.wowsreplay"),
    ]);
    expect(probe.read).toHaveBeenCalledExactlyOnceWith("/r/a.wowsreplay");
    expect(a).toEqual([EVENT]);
    expect(b).toEqual([EVENT]);
  });

  it("keeps separate paths apart", async () => {
    probe.read.mockResolvedValue([EVENT]);
    await loadVisionEvents("/r/a.wowsreplay");
    await loadVisionEvents("/r/b.wowsreplay");
    expect(probe.read).toHaveBeenCalledTimes(2);
  });

  it("degrades a failed load to the shared empty vector", async () => {
    probe.read.mockRejectedValue(new Error("transport wedged"));
    await expect(loadVisionEvents("/r/a.wowsreplay")).resolves.toBe(
      EMPTY_VISION_EVENTS,
    );
  });

  it("evicts a failure so the next call retries", async () => {
    probe.read.mockRejectedValueOnce(new Error("transport wedged"));
    await loadVisionEvents("/r/a.wowsreplay");
    probe.read.mockResolvedValueOnce([EVENT]);
    await expect(loadVisionEvents("/r/a.wowsreplay")).resolves.toEqual([EVENT]);
    expect(probe.read).toHaveBeenCalledTimes(2);
  });

  it("retains a bounded set of paths (oldest rotates out first)", async () => {
    probe.read.mockResolvedValue([EVENT]);
    for (const n of [1, 2, 3, 4]) await loadVisionEvents(`/r/${n}.wowsreplay`);
    // The oldest path fell out of the cache and refetches; the newest is hot.
    await loadVisionEvents("/r/1.wowsreplay");
    await loadVisionEvents("/r/4.wowsreplay");
    expect(probe.read).toHaveBeenCalledTimes(5);
  });
});

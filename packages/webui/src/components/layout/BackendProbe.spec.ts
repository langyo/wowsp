/**
 * The shell's backend probe on its own — the ladder, the counters, and the
 * transport tier. `ShellStatusLight.test.tsx` proves the light MOUNTS this
 * probe and reacts to it; this suite proves the probe itself, because the
 * light's five assertions cannot see the difference between "amber" and
 * "reconnecting with a streak the popover can render" (P1b survived on
 * exactly that gap).
 *
 * What each case pins:
 *  - the first miss is amber (`disconnected`) and nothing more;
 *  - the SECOND consecutive miss escalates to `reconnecting`;
 *  - one answer clears the streak (the ladder is symmetric, not one-way);
 *  - the retry pair hikari renders as "Retrying N / M" never exceeds the
 *    depth — an unclamped attempt counter printed "Retrying 4 / 3";
 *  - the transport tier is hikari's canonical `local` (its set is
 *    {local, ws, sse, poll}; it builds the label key from this value);
 *  - the latency row is a MEASURED round trip, and absent before the first
 *    sample rather than a placeholder zero.
 *
 * The timer is driven by hand: `vi.useFakeTimers` + advancing to the next
 * beat is how the 15 s cadence is exercised without waiting 15 s per step.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { effectScope } from "vue";

import { PROBE_INTERVAL_MS, PROBE_RETRY_TOTAL, useBackendProbe } from "./BackendProbe";

const mocks = vi.hoisted(() => ({
  invocations: [] as string[],
  /** How many of the NEXT invokes fail before calls answer again. */
  failNext: 0,
  /** Fail every invoke (a backend that is down for the whole outage). */
  failAlways: false,
  /** Delay the answer by this many ms of fake time (a latency sample). */
  latencyMs: 0,
}));

vi.mock("@/transport", () => ({
  transport: {
    invoke: async (cmd: string) => {
      mocks.invocations.push(cmd);
      if (mocks.latencyMs > 0) await new Promise((r) => setTimeout(r, mocks.latencyMs));
      if (mocks.failAlways || mocks.failNext > 0) {
        if (mocks.failNext > 0) mocks.failNext -= 1;
        throw new Error("ipc bridge dropped the call");
      }
      return { active: null, accounts: [] };
    },
  },
}));

/** One probe inside its own effect scope, so `onScopeDispose` is exercised
 *  like it is under a component and the timer is always released. */
function startProbe() {
  const scope = effectScope();
  const probe = scope.run(() => useBackendProbe())!;
  return { probe, stop: () => scope.stop() };
}

/** Advance past one probe beat and let its promises settle. */
async function beat(): Promise<void> {
  await vi.advanceTimersByTimeAsync(PROBE_INTERVAL_MS);
  await flushPromises();
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.invocations.length = 0;
  mocks.failNext = 0;
  mocks.failAlways = false;
  mocks.latencyMs = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("BackendProbe", () => {
  it("asks the backend a harmless read-only command on start", async () => {
    const { probe, stop } = startProbe();
    await flushPromises();
    // The session snapshot: no arguments, no writes, present on every build.
    expect(mocks.invocations).toEqual(["get_session_state"]);
    expect(probe.result.value.state).toBe("connected");
    expect(probe.result.value.connected).toBe(true);
    stop();
  });

  it("MUT:probe-second-miss — the second consecutive miss escalates to reconnecting", async () => {
    const { probe, stop } = startProbe();
    await flushPromises();
    expect(probe.result.value.state, "healthy start").toBe("connected");

    // FIRST miss: amber, and nothing more. One dropped call is not a dead
    // backend, so it must not already claim a retry ladder.
    mocks.failAlways = true;
    await beat();
    expect(probe.result.value.state).toBe("disconnected");
    expect(probe.result.value.connected).toBe(false);

    // SECOND consecutive miss: the ladder is real — reconnecting, with the
    // streak visible to the popover.
    await beat();
    expect(probe.result.value.state).toBe("reconnecting");
    expect(probe.result.value.connected).toBe(false);
    expect(probe.result.value.retryCount).toBeGreaterThanOrEqual(2);
    stop();
  });

  it("clears the streak on one answer (the ladder is symmetric)", async () => {
    const { probe, stop } = startProbe();
    await flushPromises();
    mocks.failAlways = true;
    await beat();
    await beat();
    expect(probe.result.value.state).toBe("reconnecting");

    mocks.failAlways = false;
    await beat();
    expect(probe.result.value.state).toBe("connected");
    expect(probe.result.value.retryCount).toBe(0);
    expect(probe.result.value.retryTotal).toBe(0);
    stop();
  });

  it("MUT:probe-retry-past-depth — the retry pair never exceeds its depth", async () => {
    // hikari renders this pair as "Retrying {attemptNumber} / {maxRetries}"
    // with maxRetries defaulting to 3; an unclamped counter printed
    // "Retrying 4 / 3" on the fourth beat of an outage.
    const { probe, stop } = startProbe();
    await flushPromises();
    mocks.failAlways = true;
    for (let i = 0; i < 6; i += 1) {
      await beat();
      const r = probe.result.value;
      expect(r.attemptNumber, "attempt within depth").toBeLessThanOrEqual(PROBE_RETRY_TOTAL);
      expect(r.retryCount, "streak within depth").toBeLessThanOrEqual(PROBE_RETRY_TOTAL);
      expect(r.retryTotal, "depth reported while in the ladder").toBe(PROBE_RETRY_TOTAL);
    }
    stop();
  });

  it("reports hikari's canonical transport tier (local), not a local spelling", async () => {
    // The canonical set is {local, ws, sse, poll}: the label key is built
    // from the value (`statusBar.tier.local`) and only `local` earns the
    // excellent quality row. "ipc" rendered "Protocol ipc" and fair.
    const { probe, stop } = startProbe();
    await flushPromises();
    expect(probe.result.value.transportTier).toBe("local");
    expect(probe.result.value.tier).toBe("local");
    expect(["local", "ws", "sse", "poll"]).toContain(probe.result.value.transportTier);
    stop();
  });

  it("measures the round trip and reports no latency before the first sample", async () => {
    mocks.latencyMs = 40;
    const { probe, stop } = startProbe();
    const before = probe.result.value.latencyMs;
    expect(before, "no sample yet → null, never a fake zero").toBeNull();
    await vi.advanceTimersByTimeAsync(40);
    await flushPromises();
    expect(probe.result.value.latencyMs).toBeGreaterThanOrEqual(40);
    stop();
  });

  it("stops its timer with the owning scope", async () => {
    const { probe, stop } = startProbe();
    await flushPromises();
    const seen = mocks.invocations.length;
    stop();
    await beat();
    expect(mocks.invocations.length, "a disposed probe polls nothing").toBe(seen);
    expect(probe.result.value.state).toBe("connected");
  });
});

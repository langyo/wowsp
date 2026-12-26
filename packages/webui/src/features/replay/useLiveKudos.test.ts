/** useLiveKudos — LiveView's wiring of the page's battle signals into the
 *  kudos store: arm follows every arena replacement and cluster change
 *  (not the battle stamp alone), settle follows the latched replay and
 *  carries the current roster, and the first arm waits for the caller.
 *  The store is spied on, so each case reads the exact calls the wiring
 *  makes. */
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";

import type { ArenaInfo } from "@/api";
import { fakeAs } from "@/test-utils/fakes";
import { useBattleKudosStore } from "@/stores/battleKudos";
import { useLiveKudos } from "./useLiveKudos";

const arenaOf = (stamp: string): ArenaInfo =>
  fakeAs<ArenaInfo>({ dateTime: stamp, vehicles: [], raw: null });

describe("useLiveKudos", () => {
  let arm: ReturnType<typeof vi.spyOn>;
  let settle: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setActivePinia(createPinia());
    const kudos = useBattleKudosStore();
    arm = vi.spyOn(kudos, "arm");
    settle = vi.spyOn(kudos, "settle");
  });
  afterEach(() => {
    arm.mockRestore();
    settle.mockRestore();
  });

  function rig() {
    const arena = ref<ArenaInfo | null>(null);
    const realm = ref("");
    const ended = ref(false);
    const settledReplay = ref<string | null>(null);
    const firstArm = useLiveKudos({
      arena: () => arena.value,
      realm: () => realm.value,
      ended: () => ended.value,
      settledReplay: () => settledReplay.value,
    });
    return { arena, realm, ended, settledReplay, firstArm };
  }

  it("arms nothing on its own and leaves the first arm to the caller", () => {
    const r = rig();
    r.arena.value = arenaOf("2026-12-25 15:30:00");
    r.ended.value = true;

    expect(arm).not.toHaveBeenCalled();

    r.firstArm();

    expect(arm).toHaveBeenCalledTimes(1);
    expect(arm).toHaveBeenCalledWith(r.arena.value, "", true);
  });

  it("arms again when the poll replaces the arena object of the same battle", async () => {
    const r = rig();
    r.arena.value = arenaOf("2026-12-25 15:30:00");
    await nextTick();
    expect(arm).toHaveBeenCalledTimes(1);

    r.arena.value = arenaOf("2026-12-25 15:30:00");
    await nextTick();

    expect(arm).toHaveBeenCalledTimes(2);
  });

  it("arms when the cluster resolves and stays silent otherwise", async () => {
    const r = rig();
    r.arena.value = arenaOf("2026-12-25 15:30:00");
    await nextTick();
    expect(arm).toHaveBeenCalledTimes(1);

    r.realm.value = "asia";
    await nextTick();
    expect(arm).toHaveBeenCalledTimes(2);

    r.ended.value = true;
    await nextTick();

    // The ended flag is read at the next arm, not watched on its own.
    expect(arm).toHaveBeenCalledTimes(2);
    r.realm.value = "eu";
    await nextTick();
    expect(arm).toHaveBeenLastCalledWith(r.arena.value, "eu", true);
  });

  it("settles with the latched replay and the current roster", async () => {
    const r = rig();
    const arena = arenaOf("2026-12-25 15:30:00");
    r.arena.value = arena;
    r.settledReplay.value = "finished.wowsreplay";
    await nextTick();

    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith("finished.wowsreplay", arena);
  });

  it("ignores a replay path that clears again", async () => {
    const r = rig();
    r.arena.value = arenaOf("2026-12-25 15:30:00");
    r.settledReplay.value = "first.wowsreplay";
    await nextTick();
    expect(settle).toHaveBeenCalledTimes(1);

    r.settledReplay.value = null;
    await nextTick();

    expect(settle).toHaveBeenCalledTimes(1);
  });
});

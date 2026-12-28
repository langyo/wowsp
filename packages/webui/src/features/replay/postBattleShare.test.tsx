/**
 * Render-level pins for the shared roster-stat cells (rosterStatCols):
 * the loading face is the chasing three-dot primitive (the overlay Tab
 * table's own loader, one face everywhere) — a per-column spinner here
 * would read as a different loader for the same battle's pending numbers.
 * The settled-miss face stays the muted dash (dots mean 'coming').
 */
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { defineComponent } from "vue";

import { rosterStatCols } from "./postBattleShare";
import type { RosterStat } from "@/composables/useRosterStats";
import { statsPrefsState } from "@/stores/statsPrefs";

const view = () => ({ winrate: null, pr: null, battles: null, avgDamage: null, kd: null });

const Harness = defineComponent({
  props: { loading: { type: Boolean, default: false }, settled: { type: Boolean, default: false } },
  setup(props) {
    const stats = new Map<string, RosterStat>();
    if (props.settled) {
      stats.set("tina", {
        winrate: null,
        pr: null,
        avgDamage: null,
        battles: null,
        kd: null,
        loading: false,
        hidden: false,
      } as unknown as RosterStat); /* ts-escape-ok: test double — minimal RosterStat */
    }
    return () => rosterStatCols("tina", stats, props.loading, view);
  },
});

describe("rosterStatCols loading face", () => {
  it("renders the chasing dots while the lookup is pending", () => {
    statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
    const wrapper = mount(Harness, { props: { loading: true } });
    expect(wrapper.find(".chasing-dots").exists()).toBe(true);
    expect(wrapper.findAll(".chasing-dots i").length).toBeGreaterThan(0);
    expect(wrapper.html()).not.toContain("spinner");
  });

  it("keeps the settled-miss face on the dash — dots mean 'coming'", () => {
    statsPrefsState.value.overlayColumns = [{ scope: "global", metric: "winrate" }];
    const wrapper = mount(Harness, { props: { settled: true } });
    expect(wrapper.find(".chasing-dots").exists()).toBe(false);
  });
});

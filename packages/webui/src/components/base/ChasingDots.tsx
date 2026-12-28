import { defineComponent } from "vue";

import "./ChasingDots.scss";

/**
 * The chasing three-dot loading face — three beads whose brightness runs
 * one after the other in an unbroken loop while a lookup is still owed.
 *
 * This is the Vue side's single copy of the overlay Tab table's own loader
 * (loadingDots in overlay/main.ts + the .overlay-dots sheets there): the
 * main window's roster cells wear the SAME face the overlay's pending
 * numbers wear, so "these exact numbers are coming" reads identically in
 * both windows — one face everywhere (the immediate dash this replaces
 * read as a verdict the roster could not know yet). The static overlay
 * pages keep their own copies; this component is not imported there.
 *
 * The beads take the surrounding text color (currentColor) and size in em,
 * so a seat scales the face with its own font-size. The overlay passes
 * every bead's animation-delay inline, phase-locked to a shared clock,
 * because its render() rebuilds the whole DOM on every event; Vue keeps
 * these elements mounted across re-renders, so fixed negative delays in
 * the stylesheet give every instance the same mid-cycle start (no dead
 * first beat) and the chase simply runs.
 */
export default defineComponent({
  name: "ChasingDots",
  setup() {
    return () => (
      <span class="chasing-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    );
  },
});

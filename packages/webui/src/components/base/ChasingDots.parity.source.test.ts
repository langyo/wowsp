// @vitest-environment node
/**
 * Source contract for the ChasingDots parity pin: the Vue side's one loader
 * (components/base/ChasingDots.scss) must keep matching the overlay windows'
 * own copies bead for bead — the box geometry (inline-flex, gap 0.24em,
 * height 0.9em, the -0.07em lift), the bead (0.3em currentColor disc), the
 * ONE chase period (1.2s ease-in-out infinite), the keyframes curve (dim
 * 0.25 → bright 1 @40% → dim 0.25) and the reduced-motion rest (opacity
 * 0.55) — against .overlay-dots in overlay/overlay.scss and its chat.scss
 * copy ("复制自战绩表同款"). A drift in any SHARED constant re-opens the
 * "two different loaders" split this parity exists to prevent (the
 * component's own docstring claims bead-for-bead parity).
 *
 * The animation-delay divergence is INTENTIONAL and stays OUT of the
 * contract: the overlay pages rebuild their whole DOM on every render(),
 * so their bead delays arrive INLINE per bead (phase-locked to a shared
 * clock — loadingDots in overlay/main.ts) and the sheets name only the
 * animation; Vue keeps this component's elements mounted across re-renders,
 * so its sheet carries fixed negative delays. The second test pins both
 * halves of that divergence so neither side can silently grow a delay.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const chasing = readFileSync(new URL("./ChasingDots.scss", import.meta.url), "utf8");
const overlay = readFileSync(new URL("../../overlay/overlay.scss", import.meta.url), "utf8");
const chat = readFileSync(new URL("../../overlay/chat.scss", import.meta.url), "utf8");

const OVERLAY_SHEETS = [
  ["overlay.scss", overlay],
  ["chat.scss", chat],
] as const;

/** First capture group of `re`, failing loudly when the shape vanished. */
function capture(src: string, re: RegExp, label: string): string {
  const m = src.match(re);
  expect(m, `${label}: shape gone (${String(re)})`).not.toBeNull();
  return m?.[1] ?? "";
}

it("keeps the shared loader constants in lockstep with the overlay copies", () => {
  for (const [label, sheet] of OVERLAY_SHEETS) {
    // Box geometry: one inline-flex row, 0.24em apart, 0.9em tall, lifted.
    const box = capture(sheet, /\.overlay-dots \{([^}]*)\}/, label);
    expect(box).toContain("display: inline-flex;");
    expect(box).toContain("gap: 0.24em;");
    expect(box).toContain("height: 0.9em;");
    expect(box).toContain("top: -0.07em;");
    // The bead: a 0.3em currentColor disc riding the one shared period
    // (1.2s = DOTS_PERIOD_MS in overlay/main.ts — the phase-lock math).
    const bead = capture(sheet, /\.overlay-dots i \{([^}]*)\}/, label);
    expect(bead).toContain("width: 0.3em;");
    expect(bead).toContain("height: 0.3em;");
    expect(bead).toContain("background: currentColor;");
    expect(bead).toContain("animation: overlay-dots-chase 1.2s ease-in-out infinite;");
    // The chase curve: dim 0.25 → bright 1 @40% → dim 0.25.
    expect(sheet).toMatch(
      /@keyframes overlay-dots-chase \{\s*0%,\s*100% \{\s*opacity: 0\.25;\s*\}\s*40% \{\s*opacity: 1;\s*\}\s*\}/,
    );
    // Reduced motion rests the beads at mid brightness.
    expect(sheet).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.overlay-dots i \{\s*animation: none;\s*opacity: 0\.55;\s*\}\s*\}/,
    );
  }

  // The Vue component mirrors every shared constant (nested SCSS form).
  const box = capture(chasing, /\.chasing-dots \{([\s\S]*?)\n  \}/, "ChasingDots.scss");
  expect(box).toContain("display: inline-flex;");
  expect(box).toContain("gap: 0.24em;");
  expect(box).toContain("height: 0.9em;");
  expect(box).toContain("top: -0.07em;");
  const bead = capture(
    chasing,
    /i \{([\s\S]*?)animation: chasing-dots-chase 1\.2s ease-in-out infinite;/,
    "ChasingDots.scss",
  );
  expect(bead).toContain("width: 0.3em;");
  expect(bead).toContain("height: 0.3em;");
  expect(bead).toContain("background: currentColor;");
  expect(chasing).toMatch(
    /@keyframes chasing-dots-chase \{\s*0%,\s*100% \{\s*opacity: 0\.25;\s*\}\s*40% \{\s*opacity: 1;\s*\}\s*\}/,
  );
  expect(chasing).toMatch(
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.chasing-dots i \{\s*animation: none;\s*opacity: 0\.55;\s*\}\s*\}/,
  );
});

it("keeps the intentional delay divergence (sheet-fixed here, phase-locked inline there)", () => {
  // Vue keeps the elements mounted across re-renders, so fixed negative
  // delays start every bead mid-cycle and the chase simply runs.
  expect(chasing).toContain("animation-delay: -0.4s;");
  // The overlay pages rebuild their whole DOM per render(), so their
  // delays arrive INLINE per bead — the sheets must NOT name any delay.
  for (const [label, sheet] of OVERLAY_SHEETS) {
    const bead = capture(sheet, /\.overlay-dots i \{([^}]*)\}/, label);
    expect(bead).not.toContain("animation-delay");
  }
});

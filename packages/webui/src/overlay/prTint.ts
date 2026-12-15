/** The Tab overlay's tier-colored plate emphasis.
 *
 *  When the settings' plate emphasis is `"color"` (the shipped default), a
 *  player row whose PR resolves to a rating band paints its dark content
 *  plate in that band's color — red band red, purple band purple — the
 *  overlay twin of the live roster's `prTintVars` wash (features/replay/
 *  LiveBattlePanel). Under `"neutral"` no triplet is produced at all and
 *  every row keeps the one fixed gray plate (the older look): the
 *  background simply does not grade people.
 *
 *  The overlay's plate is also the interface's surface (it floats over the
 *  battle, there is no panel behind it), so the tier color cannot ride on
 *  top of a neutral fill at a low alpha the way the panel's row wash does:
 *  it is MIXED into the neutral plate triplet here, and overlay.scss then
 *  applies the dial's opacity to the mixed result as the plate's FINAL
 *  alpha (the same contract the base chip rule keeps).
 *
 *  Pure data-in/data-out (no Vue, no DOM) — the bare-DOM overlay page and
 *  the unit tests both import it.
 */
import { prTier } from "@/utils/winrate";

/** The FIXED GRAY plate triplet the tier color blends into — exactly the
 *  fill overlay.scss's base `.overlay-chip` rule carries (10 14 20), which
 *  is also the plate every row keeps under the `"neutral"` emphasis. Kept
 *  in lockstep with that rule: a mixed plate must sit in the same visual
 *  range as the gray one, only tinted. */
export const PR_TINT_BASE: readonly [number, number, number] = [10, 14, 20];

/** How much of the tier color the plate keeps (0–1). The app's live-roster
 *  wash is a 14% overlay on top of its dark panel; the overlay's plate IS
 *  the dark surface, so the tint is mixed straight in at a stronger ratio
 *  — enough for a red / gold / green / teal / magenta / purple plate to
 *  read at a glance, dark enough that white figures stay legible over a
 *  bright battle frame. */
export const PR_TINT_MIX = 0.35;

/** The canonical `rgb(R G B)` triplets `prTier` answers. */
const RGB_TRIPLET = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\)$/;

/** The plate's tier-color triplet for one player's PR ("R G B", the value
 *  overlay.scss slots into `rgb(var(--overlay-chip-tint) / …)`), or null
 *  when there is nothing to emphasize: a missing rating (loading rows,
 *  no-data rows, ship-scoped PRs still owed) answers null and the row keeps
 *  the fixed gray plate. The tier color comes from the ONE shared band
 *  table (utils/winrate's prTier — the same colors the in-app surfaces
 *  grade by), mixed into PR_TINT_BASE at PR_TINT_MIX. The 战舰仙人 band's
 *  rainbow flag is deliberately ignored: a plate fill is one solid color,
 *  and the band's own purple still tells the tier apart from its neighbors
 *  — the rainbow gradient stays on the figure text where it belongs. */
export function prTintTriplet(pr: number | null | undefined): string | null {
  if (pr == null) return null;
  const m = RGB_TRIPLET.exec(prTier(pr).color);
  if (!m) return null;
  const tier: readonly [number, number, number] = [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
  ];
  const mixed = tier.map((c, i) =>
    Math.round(PR_TINT_BASE[i] + (c - PR_TINT_BASE[i]) * PR_TINT_MIX),
  );
  return mixed.join(" ");
}

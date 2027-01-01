/**
 * The review card's representative piggy (本场代表猪猪) — a deterministic
 * sticker pick from the bundled curated sticker set. Pools are keyed by
 * what the card is saying: praise celebrates with the verified community
 * sticker, encouragement speaks with the app's own mascot, and the loading
 * face waits. The pick is a stable hash of the settled replay path, so one
 * battle keeps its piggy across re-renders.
 *
 * Assets: `src/res/piggy/*.webp` — background-removed community memes from
 * the PigHub image library for praise and loading (see
 * RESOURCE_ATTRIBUTIONS' piggy entry), plus the app's own piggy mascot
 * (`pig-mascot.webp`, a copy of logo.webp) for the encouragement voice.
 * Served at `/piggy/<name>.webp` (src/res is Vite's publicDir).
 */
import type { BattleReview } from "./battleKudos";

export type PiggySlot =
  | { kind: "loading" }
  | { kind: "review"; review: BattleReview };

/** Pool key → bundled sticker names (without the `/piggy/` prefix or the
 *  `.webp` extension). Exported for the asset-existence contract test. */
export const POOLS: Record<string, string[]> = {
  // A deliberately SMALL curated set: only stickers whose cutout survived
  // adversarial asset review (clean silhouette, transparent corners, no
  // template decorations) ship at all — one verified image per voice beats
  // a wider pool with visibly damaged entries. All praise voices share the
  // same verified sticker; the tier still differs in the headline.
  loading: ["pig-boot"],
  "praise:stellar": ["pig-like-cloud"],
  "praise:great": ["pig-like-cloud"],
  "praise:good": ["pig-like-cloud"],
  // Encouragement and the neutral report speak as the app's OWN piggy
  // mascot (pig-mascot.webp, a copy of logo.webp): the community memes that
  // fit a comforting/neutral tone could not be background-removed cleanly,
  // and the mascot is the one pig whose calm reads as the app speaking.
  // Without same-mode same-ship history the card is that neutral report —
  // never an encouragement, and never driven by the AI score.
  "encourage:baseline": ["pig-mascot"],
  neutral: ["pig-mascot"],
};

/** A tiny stable string hash (FNV-1a) — good enough to pick stickers
 *  deterministically per battle, no crypto needed. */
export function piggyHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The pool key a card state maps to. Praise cards split per tier;
 *  encouragement (always baseline-backed) and the neutral report each have
 *  their own pool, both the app mascot. */
export function piggyPoolKey(slot: PiggySlot): string {
  if (slot.kind === "loading") return "loading";
  const { tone, tier } = slot.review;
  if (tone === "praise") return `praise:${tier}`;
  if (tone === "encourage") return "encourage:baseline";
  return "neutral";
}

/** The sticker (its `/piggy/<name>.webp` public URL) for one card state —
 *  deterministic per battle, drawn from the state's pool. Never null: every
 *  reachable state has a pool. */
export function piggyFor(slot: PiggySlot, battleKey: string | null): string {
  const pool = POOLS[piggyPoolKey(slot)] ?? POOLS.neutral;
  const idx = battleKey ? piggyHash(battleKey) % pool.length : 0;
  return `/piggy/${pool[idx]}.webp`;
}

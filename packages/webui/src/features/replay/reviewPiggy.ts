/**
 * The review card's representative piggy (本场代表猪猪) — a deterministic
 * sticker pick from the bundled PigHub sticker set. Pools are keyed by what
 * the card is saying: praise tiers celebrate, the encouragement voice
 * comforts, and the loading face waits. Within a pool the pick is a stable
 * hash of the settled replay path, so one battle keeps its piggy across
 * re-renders while different battles rotate through the pool.
 *
 * Assets: `src/res/piggy/*.webp`, background-removed community memes from
 * the PigHub image library (see RESOURCE_ATTRIBUTIONS' piggy entry). Served
 * at `/piggy/<name>.webp` (src/res is Vite's publicDir).
 */
import type { BattleReview } from "./battleKudos";

export type PiggySlot =
  | { kind: "loading" }
  | { kind: "review"; review: BattleReview };

const POOLS: Record<string, string[]> = {
  loading: ["pig-boot", "pig-sleepy", "pig-drowsy"],
  "praise:stellar": ["pig-saiyan"],
  "praise:great": ["pig-call", "pig-like-cloud"],
  "praise:good": ["pig-like", "pig-thumb"],
  "praise:ai": ["pig-call", "pig-saiyan", "pig-like-cloud", "pig-thumb"],
  "encourage:baseline": ["pig-pat", "pig-hug"],
  "encourage:ai": ["pig-pat", "pig-hug"],
  "encourage:default": ["pig-hug", "pig-pat"],
};

/** A tiny stable string hash (FNV-1a) — good enough to rotate stickers
 *  deterministically per battle, no crypto needed. */
export function piggyHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The pool key a card state maps to, or null when nothing fits (an
 *  unknown tier falls back to the plain praise pool through the caller). */
export function piggyPoolKey(slot: PiggySlot): string {
  if (slot.kind === "loading") return "loading";
  const { tone, tier, source } = slot.review;
  if (tone === "praise") {
    return tier === "encourage" ? "praise:ai" : source === "ai" ? "praise:ai" : `praise:${tier}`;
  }
  return `encourage:${source}`;
}

/** The sticker (its `/piggy/<name>.webp` public URL) for one card state —
 *  deterministic per battle, drawn from the state's pool. Never null: every
 *  reachable state has a pool. */
export function piggyFor(slot: PiggySlot, battleKey: string | null): string {
  const pool = POOLS[piggyPoolKey(slot)] ?? POOLS["encourage:default"];
  const idx = battleKey ? piggyHash(battleKey) % pool.length : 0;
  return `/piggy/${pool[idx]}.webp`;
}

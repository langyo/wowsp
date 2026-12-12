/**
 * hkTagTintStyle — the raw-color escape ON the standard HkTag anatomy.
 *
 * The 2026-12-12 query-surface direction retires AppTag from the status
 * pills: those pills press hikari's plain HkTag now, whose soft variants
 * cover the six tones but no RAW color. The surfaces that still paint from
 * a computed color — the battle-mode pills keyed off modeColor()'s
 * per-mode hexes, the map tag's accent voice over var(--color-accent) —
 * keep that paint through THIS helper instead of AppTag's `color` prop:
 * one inline style object restating hikari's own soft-variant recipe
 * (HkTag.scss: 10% tone background / 20% tone border / tone ink) over the
 * given color. The variant class underneath stays a valid `.hk-tag-*`
 * anatomy; the inline style out-ranks it, exactly how AppTag's soft
 * `color` face worked — the recipe just moved to hikari's standard ratios.
 *
 * Every raw-color tag site calls this — no per-site copies.
 */
export function hkTagTintStyle(color: string): Record<string, string> {
  return {
    background: `color-mix(in srgb, ${color} 10%, transparent)`,
    "border-color": `color-mix(in srgb, ${color} 20%, transparent)`,
    color,
  };
}

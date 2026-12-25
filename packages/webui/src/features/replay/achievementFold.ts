/**
 * One fold for earned achievements, shared by the self report's chips
 * (selfReportView) and the post-battle kudos card (battleKudos): duplicates
 * collapse into `name ×n` — ALL duplicates, not just consecutive ones (an
 * A · B · A earn order must still read A ×2 · B), first-earn order kept.
 * Dependency-free on purpose, so the pure evaluation layer that imports it
 * stays a pure module.
 */
export interface FoldedAchievement {
  name: string;
  count: number;
}

export function foldAchievementNames(
  achievements: readonly { name: string }[],
): FoldedAchievement[] {
  const byName = new Map<string, FoldedAchievement>();
  for (const a of achievements) {
    const hit = byName.get(a.name);
    if (hit) hit.count += 1;
    else byName.set(a.name, { name: a.name, count: 1 });
  }
  return [...byName.values()];
}

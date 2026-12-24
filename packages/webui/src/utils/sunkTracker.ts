/**
 * Per-battle sunk-player tracking — the frontend half of the sink
 * attribution pipeline.
 *
 * The Rust sink fast-path solves WHO sank by fingerprint-matching the Tab
 * table's name strips across the transition (`wowsp://sink-attrib`:
 * pre-sink alive-row indices per side). This tracker turns those row
 * indices into NAMES against the consumer's own layout — the decompiled
 * Tab sort key (utils/shipClass) keeps each side's alive order exact at
 * battle start — and then answers the one question every renderer has:
 * "is this side's sunk set TRUSTED right now?"
 *
 * The state machine per side is one-way within a battle:
 *
 * - EXACT from battle start (empty sunk set);
 * - a sink event whose rows all resolve against the current alive order
 *   keeps it EXACT (the named players join the sunk set);
 * - anything the solver could not explain — an event with a row out of
 *   range, or an anchor whose alive-count disagrees with the set —
 *   DEGRADES the side for the rest of the battle: the renderers keep the
 *   full order un-flagged rather than guessing (a missed sink cannot be
 *   recovered from, because later row indices are only meaningful against
 *   the layout the missed sink produced).
 *
 * A battle switch resets both sides to EXACT.
 */
export type SunkSide = "ally" | "enemy";

export interface TelemetrySunkSides {
  allies: readonly { name: string }[];
  enemies: readonly { name: string }[];
}

export interface TelemetrySunkSets {
  ally: Set<string>;
  enemy: Set<string>;
  rosterNames: Set<string>;
}

/**
 * Build the named sunk sets both webui consumers hand to SunkTracker from the
 * probe telemetry `players` alive map. Every row of the live split joins the
 * roster — `:Name:` bots included, so a bot reported not alive lands in its
 * side's set and the row list dims it; `players[name] === false` is the only
 * sunk test. An absent map (a fail-safe frame) yields empty sets.
 */
export function telemetrySunkSets(
  players: Record<string, boolean> | null | undefined,
  sides: TelemetrySunkSides,
): TelemetrySunkSets {
  const ally = new Set<string>();
  const enemy = new Set<string>();
  const rosterNames = new Set<string>();
  if (!players) return { ally, enemy, rosterNames };
  for (const [list, set] of [
    [sides.allies, ally],
    [sides.enemies, enemy],
  ] as const) {
    for (const v of list) {
      rosterNames.add(v.name);
      if (players[v.name] === false) set.add(v.name);
    }
  }
  return { ally, enemy, rosterNames };
}

interface SideState {
  sunk: Set<string>;
  exact: boolean;
}

export class SunkTracker {
  private battle: string | null = null;
  private readonly sides: Record<SunkSide, SideState> = {
    ally: { sunk: new Set(), exact: true },
    enemy: { sunk: new Set(), exact: true },
  };

  /** Bind to a battle (its `dateTime` identity). A different battle resets
   *  both sides; the same battle is a no-op. `null` clears everything. */
  reset(battle: string | null): void {
    if (battle === this.battle) return;
    this.battle = battle;
    for (const s of Object.values(this.sides)) {
      s.sunk.clear();
      s.exact = true;
    }
  }

  /** Resolve one sink event's row indices into names, against the given
   *  side's CURRENT (pre-event) alive order. `aliveOrderOf` must return
   *  the side's believed alive layout in row order (the sort-key order
   *  minus the current sunk set). Any unresolvable row — or an event
   *  arriving while the side is already degraded — degrades the side. */
  applyAttribution(
    rowsBySide: { ally?: number[]; enemy?: number[] },
    aliveOrderOf: (side: SunkSide) => string[],
  ): void {
    for (const side of ["ally", "enemy"] as const) {
      const rows = rowsBySide[side] ?? [];
      if (rows.length === 0) continue; // no attribution: the next reconcile decides
      const state = this.sides[side];
      if (!state.exact) continue;
      const order = aliveOrderOf(side);
      const names = rows.map((r) => order[r]);
      if (names.some((n) => n == null)) {
        state.exact = false;
        continue;
      }
      for (const n of names) state.sunk.add(n);
    }
  }

  /** Authoritative named sink sets from the in-game plugin's telemetry
   *  (wowsp://ingame-telemetry): REPLACES both sides' sets and keeps them
   *  EXACT — the plugin observes isAlive inside the client, so it outranks
   *  the luma solver by the priority chain. Names outside the roster
   *  (stale file, renamed player) are dropped rather than trusted. */
  applyNamedSunk(
    sunkBySide: { ally?: Set<string>; enemy?: Set<string> },
    rosterNames: Set<string>,
  ): void {
    for (const side of ["ally", "enemy"] as const) {
      const incoming = sunkBySide[side];
      if (!incoming) continue;
      const state = this.sides[side];
      state.sunk.clear();
      for (const n of incoming) {
        if (rosterNames.has(n)) state.sunk.add(n);
      }
      state.exact = true;
    }
  }

  /** Cross-check the sunk set against what the anchor's alive vector says
   *  (the side's sunk-row count). A disagreement — a sink the solver never
   *  explained, or a revive — degrades the side for the battle. */
  reconcile(side: SunkSide, sunkCount: number): void {
    const state = this.sides[side];
    if (state.exact && state.sunk.size !== sunkCount) {
      state.exact = false;
    }
  }

  /** The side's trusted sunk set, or NULL once degraded — callers keep
   *  the full order un-flagged instead of guessing. */
  sunkNames(side: SunkSide): Set<string> | null {
    return this.sides[side].exact ? this.sides[side].sunk : null;
  }

  /** Whether a named player is (trusted-)sunk; false when unknown or the
   *  side is degraded (the set is then untrusted residue). */
  isSunk(side: SunkSide, name: string): boolean {
    return this.sides[side].exact && this.sides[side].sunk.has(name);
  }
}

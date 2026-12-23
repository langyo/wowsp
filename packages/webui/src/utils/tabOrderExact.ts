/**
 * One shared battle-level "exact Tab order" verdict for the live panel's
 * telemetry pill and the transparent overlay's chip name column.
 *
 * WG/Lesta road: every roster row of BOTH sides carries a non-empty telemetry
 * sort key. CN single-team road: every row carries a client-truth localized
 * ship name — telemetry `shipNames` first, then the synthesized record's
 * `shipName`. Per-side key coverage still decides the SORT; this verdict is
 * all-or-nothing so the pill and the chip name column cannot disagree.
 */
export interface TabOrderExactRow {
  name: string;
  shipName?: string | null;
}

export interface TabOrderExactInput {
  /** Realm uses the CN ship-name-order comparator (utils/realms). */
  realmUsesShipNameOrder: boolean;
  /** The roster/descriptor classifies this Tab table as single-team. */
  singleTeamLayout: boolean;
  rows: readonly TabOrderExactRow[];
  sortKeys: Record<string, string> | null | undefined;
  shipNames: Record<string, string> | null | undefined;
}

/**
 * One row's client-truth localized ship name: the telemetry `shipNames`
 * entry when the map carries THIS row's own key and a non-blank value
 * (own-property lookup, so a nickname like `constructor` or `toString`
 * never reads an inherited Object.prototype member as a ship name), else
 * the synthesized record's `shipName`, else null. An empty or whitespace-only
 * own telemetry entry falls through to the row fallback; a whitespace-only
 * row name reads as absent too.
 */
export function resolveClientShipName(
  shipNames: Record<string, string> | null | undefined,
  row: TabOrderExactRow,
): string | null {
  const mapped =
    shipNames && Object.hasOwn(shipNames, row.name) ? shipNames[row.name] : undefined;
  if (mapped != null && mapped.trim() !== "") return mapped;
  const fallback = row.shipName;
  return fallback != null && fallback.trim() !== "" ? fallback : null;
}

export function tabOrderExact(input: TabOrderExactInput): boolean {
  const {
    realmUsesShipNameOrder: nameOrder,
    singleTeamLayout,
    rows,
    sortKeys,
    shipNames,
  } = input;
  if (rows.length === 0) return false;
  if (nameOrder && singleTeamLayout) {
    return rows.every((v) => (resolveClientShipName(shipNames, v) ?? "") !== "");
  }
  if (!sortKeys) return false;
  return rows.every((v) => {
    const key = sortKeys[v.name];
    return typeof key === "string" && key.length > 0;
  });
}

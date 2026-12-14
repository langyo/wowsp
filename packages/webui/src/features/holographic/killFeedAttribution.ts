/**
 * Kill-feed sink attribution — the pure decision layer behind markerUpdate's
 * post-battle sink block.
 *
 * A ship that has just sunk needs three things before the bottom-left feed can
 * show a card: (1) a feed gate decision (operations/tutorial PvE keep scripted
 * and bot victims out; a victim with no real identity is never shown), (2) the
 * victim's post-battle row (nickname join, scripted roster key, scripted hull,
 * or the roster-less AI-wave hull join), and (3) the killer's row + ship
 * identity. This module owns those decisions without touching Vue/Three/stores,
 * so every edge case is unit-testable; markerUpdate supplies the ship-name
 * resolver and the localized unified bot label (`replay.bot`).
 *
 * Invariants the feed relies on:
 *  - `killerKnown === false` means the killer cannot be attributed at all
 *    (no BattleResults payload, a 0 killer id, or a killer row that did not
 *    resolve) — the card renders VICTIM-ONLY, never `?`.
 *  - A known AI killer (`isAiName(killer.name)`) carries the unified
 *    `botLabel` nickname (never a raw `:Name:` / `IDS_*` / `#id` internal key)
 *    while its ship name/type still resolve from the row's shipId.
 *  - A known human killer keeps their nickname unchanged; when only the ship
 *    is missing the nickname is still a usable (non-`?`) label.
 *  - Sunk victim rows already consumed by an earlier sink event are skipped
 *    first, so repeated sinks of one hull consume distinct rows where the
 *    payload offers them (BattleResults carries no per-wave timestamps, so
 *    hull+side is the best available join for roster-less waves).
 */
import { isAiName, isAiSinkVictim, isScriptedUnitName } from "@/utils/aiNames";
import {
  findNpcVictimRow,
  findPlayerByAccount,
  type PostBattleData,
  type PostBattlePlayer,
} from "@/features/replay/postBattle";
import type { TeamRole } from "./teamColors";

/** The victim-side fields attribution reads from a map label. */
export interface KillVictimLabel {
  entityId: number;
  role: TeamRole;
  name: string;
  scripted?: boolean;
  shipName: string;
  shipId?: number;
  type?: string | null;
}

/** The roster fields the attribution joins against (`VehicleEntry` is
 *  structurally compatible). */
export interface KillRosterEntry {
  name: string;
  shipId: number;
}

/** Resolved killer ship identity (empty name + null type when unknown). */
export interface KillShipInfo {
  name: string;
  type: string | null;
}

export interface KillAttributionOptions {
  /** PvE operation (行动) layout flag — the historical feed gate. */
  operation: boolean;
  /** Tutorial/sandbox PvE (LOW_LVL_OPERATION / FIRST_BATTLE): two-team layout
   *  but scripted waves like an operation, so the feed gates them the same
   *  way (human sinks still show). */
  tutorialPve?: boolean;
  /** Localized unified bot label (`replay.bot`). */
  botLabel: string;
  /** Ship-name resolver: encyclopedia display name → offline DB (incl.
   *  runtime GameParams registrations) → model DB → empty. */
  resolveShip: (shipId: number | null | undefined) => KillShipInfo;
  /** Replay roster, used as the killer-row shipId fallback when the
   *  BattleResults row carries no shipId. */
  roster?: readonly KillRosterEntry[];
  /** Sunk victim-row account ids already consumed by earlier feed entries
   *  in this replay. Mutated in place when a sunk row is chosen. */
  consumedVictimRows?: Set<number>;
}

/** The fields a kill-feed card needs, shared by markerUpdate and
 *  HoloEventFeed (`killerKnown`/`killerIsBot` drive the card layout). */
export interface KillFeedAttribution {
  /** Victim's human nickname ("" for AI/scripted victims). */
  text: string;
  /** Victim's ship display name (never "?"). */
  shipName: string;
  /** Victim's ship type (HUD icon). */
  shipType: string | null;
  /** Side of the victim — the card's left tint bar follows it. */
  role: TeamRole;
  /** Side of the killer — opposite the victim except self-kills. */
  killerRole: TeamRole;
  /** Killer's ship display name ("" when the killer is unknown/unresolved). */
  killerShipName: string;
  /** Killer's ship type (HUD icon) or null. */
  killerShipType: string | null;
  /** Killer's nickname: human nickname, unified bot label for AI killers, or
   *  null when the killer is unknown. */
  killerName: string | null;
  /** False when no attribution exists (no BattleResults, killer=0, or an
   *  unresolvable killer row) — the card must render victim-only, never `?`. */
  killerKnown: boolean;
  /** The killer row is AI-controlled (bot fill / scripted unit / op wave). */
  killerIsBot: boolean;
  /** Killer ship GameParams id (for late runtime-ship refreshes). */
  killerShipId: number | null;
}

/** Whether the victim has enough identity to be shown in the feed at all: a
 *  resolved ship name, and — when the label fell back to the `#entityId`
 *  placeholder — a roster entry behind it. Unknown tutorial/decoder-miss
 *  entities are skipped instead of rendering `?` / `#id`. */
export function killVictimHasIdentity(
  label: Pick<KillVictimLabel, "name" | "shipName">,
  rosterEntry?: KillRosterEntry | null,
): boolean {
  if (!label.shipName || label.shipName === "?") return false;
  if (/^#\d+$/.test(label.name) && !rosterEntry) return false;
  return true;
}

/** Feed gate: operation/tutorial PvE suppress scripted + bot victims (human
 *  sinks still pass), and a victim with no real identity is never emitted. */
export function shouldEmitKillFeed(
  label: KillVictimLabel,
  rosterEntry: KillRosterEntry | null | undefined,
  opts: Pick<KillAttributionOptions, "operation" | "tutorialPve">,
): boolean {
  const feedOperation = !!opts.operation || !!opts.tutorialPve;
  if (isAiSinkVictim(feedOperation, label.scripted, rosterEntry?.name ?? null)) {
    return false;
  }
  return killVictimHasIdentity(label, rosterEntry);
}

/** Pick the best row among duplicate plain-name matches: same hull + expected
 *  side first (the `:Cradock:` case — two bots share a nickname across sides
 *  and hulls), then a sunk row, then an unused row. */
function rankNameMatches(
  matches: readonly PostBattlePlayer[],
  label: KillVictimLabel,
  sameSide: (p: PostBattlePlayer) => boolean,
  unused: (p: PostBattlePlayer) => boolean,
): PostBattlePlayer | undefined {
  if (matches.length <= 1) return matches[0];
  const hull = label.shipId;
  return (
    matches.find((p) => p.shipId === hull && sameSide(p) && !p.alive && p.killerId != null && unused(p)) ??
    matches.find((p) => p.shipId === hull && sameSide(p) && !p.alive && unused(p)) ??
    matches.find((p) => p.shipId === hull && sameSide(p) && !p.alive && p.killerId != null) ??
    matches.find((p) => p.shipId === hull && sameSide(p) && !p.alive) ??
    matches.find((p) => p.shipId === hull && sameSide(p)) ??
    matches.find((p) => sameSide(p) && !p.alive && p.killerId != null) ??
    matches.find((p) => sameSide(p) && !p.alive) ??
    matches.find((p) => !p.alive && p.killerId != null) ??
    matches[0]
  );
}

/** Pick the best row among scripted-ship / raw-roster-name matches: prefer
 *  sunk rows, unused rows, and rows with a killer id. */
function rankSunkRows(
  matches: readonly PostBattlePlayer[],
  unused: (p: PostBattlePlayer) => boolean,
): PostBattlePlayer | undefined {
  if (matches.length <= 1) return matches[0];
  return (
    matches.find((p) => !p.alive && p.killerId != null && unused(p)) ??
    matches.find((p) => !p.alive && unused(p)) ??
    matches.find((p) => !p.alive && p.killerId != null) ??
    matches.find((p) => !p.alive) ??
    matches.find((p) => p.killerId != null && unused(p)) ??
    matches[0]
  );
}

/** Resolve the victim row for a sink event (see module header). */
function resolveVictimRow(
  label: KillVictimLabel,
  rosterEntry: KillRosterEntry | null | undefined,
  pb: PostBattleData | null,
  operation: boolean,
  consumed: Set<number> | undefined,
): PostBattlePlayer | undefined {
  if (!pb?.players || !label.name) return undefined;
  const who = label.name;
  const vn = who.trim().toLowerCase();
  const selfTeam = pb.selfId != null ? findPlayerByAccount(pb.players, pb.selfId)?.team ?? null : null;
  const roleIsEnemy = label.role === "enemy";
  const sameSide = (p: PostBattlePlayer): boolean =>
    selfTeam == null || p.team == null || (p.team === selfTeam) !== roleIsEnemy;
  const unused = (p: PostBattlePlayer): boolean => !consumed?.has(p.accountId);
  // A scripted NPC victim sails under its SHIP name on the map (its roster
  // nickname is the raw `IDS_*` text key), so the display-name match could
  // grab a HUMAN who happens to share the ship's name — scripted victims join
  // through their roster entry's RAW nickname instead, with the shipId only
  // as the last resort. An UNLISTED operation/tutorial wave has neither
  // scripted flag nor roster row — the roster covers the player team only —
  // and its label reads the ship name too, so there the plain-name lookup is
  // gated to real nicknames; PvP keeps the old lookup even for the freak
  // nickname-equals-ship-name case.
  const shipNameFallback =
    !!operation && !!label.shipName && who === label.shipName;
  let victim: PostBattlePlayer | undefined;
  if (!(label.scripted || shipNameFallback)) {
    const matches = pb.players.filter((p) => (p.name ?? "").trim().toLowerCase() === vn);
    victim = rankNameMatches(matches, label, sameSide, unused);
  }
  if (!victim && rosterEntry && isScriptedUnitName(rosterEntry.name)) {
    const rn = rosterEntry.name.trim().toLowerCase();
    const matches = pb.players.filter((p) => (p.name ?? "").trim().toLowerCase() === rn);
    victim = rankSunkRows(matches, unused);
  }
  if (!victim && label.scripted && label.shipId != null) {
    const matches = pb.players.filter(
      (p) => p.shipId === label.shipId && isScriptedUnitName(p.name ?? ""),
    );
    victim = rankSunkRows(matches, unused);
  }
  if (!victim && !label.scripted && label.shipId != null) {
    // Unlisted PvE wave: join the post-battle AI row by hull + side, preferring
    // sunk rows and consuming distinct rows across repeated sinks of the hull.
    victim = findNpcVictimRow(pb.players, label.shipId, roleIsEnemy, selfTeam, consumed);
  }
  // A dead entity cannot map to a row that claims it SURVIVED (a respawn-event
  // non-final death, or a heuristic roster join landing on the wrong same-hull
  // player): re-resolve to an unused sunk row on the same side + hull. A
  // genuine survivor with no sunk hull-mate stays unresolved — the caller then
  // emits a victim-only card rather than a `?` killer.
  if (victim && victim.alive && victim.killerId == null) {
    const sid = label.shipId ?? victim.shipId;
    const side = victim.team;
    const sunk = pb.players.filter(
      (p) =>
        p.shipId === sid &&
        p.shipId != null &&
        !p.alive &&
        p.killerId != null &&
        p.accountId !== victim!.accountId &&
        (side == null || p.team == null || p.team === side) &&
        sameSide(p),
    );
    const pick = sunk.find(unused) ?? sunk[0];
    if (pick) victim = pick;
  }
  return victim;
}

/** Attribute one sink event for the kill feed. Call only after
 *  `shouldEmitKillFeed` accepted the victim; returns the feed fields
 *  (killerKnown=false when no attribution exists — never a `?`). */
export function attributeKillFeedSink(
  label: KillVictimLabel,
  rosterEntry: KillRosterEntry | null | undefined,
  pb: PostBattleData | null,
  opts: KillAttributionOptions,
): KillFeedAttribution {
  const consumed = opts.consumedVictimRows;
  const victim = resolveVictimRow(
    label,
    rosterEntry,
    pb,
    opts.operation,
    consumed,
  );
  if (victim && !victim.alive) consumed?.add(victim.accountId);

  const killer = victim?.killerId != null && pb
    ? findPlayerByAccount(pb.players, victim.killerId)
    : undefined;
  let killerShipId: number | null = killer?.shipId ?? null;
  if (killerShipId == null && killer && opts.roster?.length) {
    // The BattleResults row can lack a shipId for a listed player; the roster
    // entry (same nickname) still carries the hull.
    const kn = (killer.name ?? "").trim().toLowerCase();
    const hit = kn
      ? opts.roster.find(
          (v) => (v.name ?? "").trim().toLowerCase() === kn && v.shipId > 0,
        )
      : undefined;
    if (hit) killerShipId = hit.shipId;
  }
  const killerIsBot = killer ? isAiName(killer.name ?? "") : false;
  const killerName: string | null = killer
    ? killerIsBot
      ? opts.botLabel || null
      : killer.name || null
    : null;
  const ship = killerShipId != null ? opts.resolveShip(killerShipId) : { name: "", type: null };
  const killerShipName = ship.name;
  const killerShipType = ship.type;
  let killerRole: TeamRole = label.role === "enemy" ? "ally" : "enemy";
  // Self-kill (beached, detonation): the killer row is the victim's own row/team.
  if (killer && victim && victim.team != null && killer.team === victim.team) {
    killerRole = label.role;
  }
  const killerKnown = !!killer && !!(killerShipName || killerName);
  return {
    // Only human victims get a nickname row; AI labels already read as the
    // ship name (and the raw `:Name:` / `IDS_*` keys must never reach the DOM).
    text:
      label.name && !isAiName(label.name) && label.name !== (label.shipName ?? "")
        ? label.name
        : "",
    shipName: label.shipName,
    shipType: label.type ?? null,
    role: label.role,
    killerRole,
    killerShipName,
    killerShipType,
    killerName,
    killerKnown,
    killerIsBot,
    killerShipId,
  };
}

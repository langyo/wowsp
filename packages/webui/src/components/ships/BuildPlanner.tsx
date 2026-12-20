import {
  computed,
  defineComponent,
  h,
  onScopeDispose,
  ref,
  watch,
  type Component,
  type PropType,
} from "vue";
import {
  AlertTriangle,
  AudioWaveform,
  Ban,
  Binoculars,
  Bomb,
  Coins,
  Compass,
  Crosshair,
  Gauge,
  LocateFixed,
  Lock,
  Navigation,
  Paintbrush,
  Plane,
  Radar,
  RotateCcw,
  Shield,
  Ship,
  Target,
  Telescope,
  WavesHorizontal,
  Wrench,
  X,
} from "@lucide/vue";

import { HkButton, HkPopover, HkScrollContainer, HkSlider, HkTabs } from "@celestia-island/hikari";
import { i18n, t } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import type { HintTag } from "@/composables/globalTooltip";
import { AssetImage } from "@/components/base/AssetImage";
import { techTreeNode, type TechTreeRealm } from "@/utils/techTreeData";
import { researchOf, shipUpgradeChain } from "@/utils/shipUpgradeChain";
import { resolveNationFlag } from "@/utils/nationFlags";
import { tierToRoman } from "@wowsp/holo";
import { useShipsUiStore, type ShipsTreeRealm } from "@/stores/shipsUi";
import { useEncyclopediaStore } from "@/stores/encyclopedia";
import NationFlag from "@/components/base/NationFlag";
import type { ShipInfo } from "@/api";
import {
  buildUpgradeChainRows,
  componentDisplayOf,
  mountedComponents,
  resolvePreviousShip,
  variantMarkerOf,
  type UpgradeCell,
  type UpgradePanel,
  type UpgradeRow,
} from "./upgradeChainRows";
import {
  classSkills,
  recommendedSkills,
  SKILL_BUDGET,
  skillAffordable,
  skillClassFor,
  skillCost,
  skillIconUrl,
  skillPointsBelow,
  skillPointsSpent,
  skillTierGaps,
  skillUnavailable,
  TIER_UNLOCK,
  type Skill,
  type SkillRequirement,
} from "./skillTree";
import { type PlannerBuild } from "./modifierPipeline";
import {
  MODERNIZATIONS,
  pruneBuildForRealm,
  shipUpgradeSlots,
  signalsFor,
  upgradeMountable,
  type ModernizationEntry,
  type SignalEntry,
} from "./buildDefaults";
import { cxpForPoints, priceOf, retrainCredits } from "./costs";
import {
  isResearchBureauUpgrade,
  RB_UNIQUE_UPGRADE_RP,
  upgradeEffectRows,
} from "./upgradeEffects";
import { moduleStatsOf } from "@/utils/shipModuleStats";
import { api, type UpgradePrice } from "@/api";
import { isMobileApp } from "@/utils/platform";
import { gameNationOf } from "@/utils/nationCodes";
import DataObserver from "./DataObserver";
import commandersData from "../../data/commanders.json";
import commandersLestaData from "../../data/commanders_lesta.json";
import shipConsumablesData from "../../data/ship_consumables.json";
import shipConsumablesLestaData from "../../data/ship_consumables_lesta.json";
import "./BuildPlanner.scss";

/**
 * Ship build planner — the captain-skills tab, reworked as a 3-pane layout:
 *   Left rail:  4 icon buttons (skills / commanders / signals / upgrades)
 *               switching the center section.
 *   Center:     the active section's content.
 *   Right:      综合属性 stats panel (DataObserver) with the current-HP
 *               slider pinned on top (drives Adrenaline-Rush-style triggers).
 * The points bar spans above all three panes.
 *
 * Build state lives in the parent (ShipDetailModal) so it survives tab
 * switches and resets when the ship changes.
 *
 * Realm: the bar's WG/Lesta switch drives the shared shipsUi.treeRealm —
 * the same state the tech tree and encyclopedia consume — and re-scopes
 * every captain dataset here (skill tree, commanders, signals, skill
 * numbers in the pipeline). Switching prunes the build to the active
 * realm's catalogs (see the realm watch).
 */

// ── Asset resolvers (real in-game art under src/res/images) ──────────────
// import.meta.glob needs literal patterns, so each art class is globbed at
// module scope and mapped lowercase-stem → real filename stem.
function stemMapOf(paths: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const path of paths) {
    const file = path.split("/").pop()!;
    const stem = file.replace(/\.(webp|png)$/i, "");
    map.set(stem.toLowerCase(), stem);
  }
  return map;
}
const COMMANDER_STEMS = stemMapOf(
  Object.keys(import.meta.glob("../../res/images/commanders/*.{webp,png}")),
);
const SIGNAL_STEMS = stemMapOf(
  Object.keys(import.meta.glob("../../res/images/signals/*.{webp,png}")),
);
const MODERNIZATION_STEMS = stemMapOf(
  Object.keys(import.meta.glob("../../res/images/modernization/*.{webp,png}")),
);

function commanderIconUrl(portrait: string | undefined): string | null {
  if (!portrait) return null;
  const stem = portrait.replace(/\.(webp|png)$/i, "");
  const real = COMMANDER_STEMS.get(stem.toLowerCase());
  return real ? `/images/commanders/${real}.webp` : null;
}
function signalIconUrl(name: string): string | null {
  const real = SIGNAL_STEMS.get(name.toLowerCase());
  return real ? `/images/signals/${real}.webp` : null;
}
function modernizationIconUrl(name: string): string | null {
  const real = MODERNIZATION_STEMS.get(`icon_modernization_${name}`.toLowerCase());
  // The glob stems already carry the icon_modernization_ prefix.
  return real ? `/images/modernization/${real}.webp` : null;
}

// ── Data shapes (subsets of the extracted JSONs) ──────────────────────────
// Signal/modernization shapes + the mountability filters live in
// ./buildDefaults (the lineup editor counts slots with the same predicate).
interface CommanderTalent {
  activatorType: string;
  maxTriggerNum: number;
  actions: Array<{
    base: Record<string, unknown>;
    levels: Record<string, Record<string, unknown>>;
  }>;
}
interface CommanderEntry {
  name: string;
  person: string;
  nations: string[];
  portrait?: string;
  talents: CommanderTalent[];
  /** Skill codes this captain teaches at enhanced ("epic") values — the
   *  green corner ribbon on the skill tree. */
  epicSkills?: string[];
}

/** One rendered line of the flag hover card. */
interface FlagEffect {
  key: string;
  label: string;
  text: string;
  good: boolean;
}

/** Legendary-first, then by person — the roster sort both realms share. */
function sortCommanders(list: CommanderEntry[]): CommanderEntry[] {
  return list
    .slice()
    .sort(
      (a, b) => (b.talents.length > 0 ? 1 : 0) - (a.talents.length > 0 ? 1 : 0) || a.person.localeCompare(b.person),
    );
}
/** Roster per realm. commanders_lesta.json entries carry no epicSkills, so
 *  in Lesta mode the green epic ribbons drop out naturally; every tracked
 *  captain resolves to its portrait, with the initial-letter tile only as a
 *  defensive fallback for a future roster entry whose art is not staged. */
const COMMANDERS_BY_REALM: Record<TechTreeRealm, CommanderEntry[]> = {
  wg: sortCommanders(commandersData as CommanderEntry[]),
  lesta: sortCommanders(commandersLestaData as CommanderEntry[]),
};
/** Tech-tree index → consumable ability families (Spotter / Fighter / …)
 *  extracted from GameParams ShipAbilities (the WG API hides loadouts);
 *  backs the consumable-gated skill bans. */
const SHIP_CONSUMABLES = shipConsumablesData as Record<string, string[]>;
/** The LESTA realm's own families (baked from the Lesta dump by
 *  `build_planner_data.py --realm lesta`). The two clients share ship ids
 *  while their loadouts have diverged — Lesta's U-2501 mounts a
 *  SpeedBooster the WG one never carries — so Lesta-mode gating must ask
 *  the Lesta table, exactly like the commander datasets above. */
const SHIP_CONSUMABLES_LESTA = shipConsumablesLestaData as Record<string, string[]>;

/** skilltree.json / signals.json / modernizations.json language key for the
 *  current data-language setting (falls back to en). */
const DATA_KEY_BY_LANG: Record<string, string> = {
  "zh-CN": "zh",
  "zh-SG": "zh",
  "zh-TW": "tw",
  "ja-JP": "ja",
  "en-US": "en",
};

/** Signal modifier keys where BELOW 1 is the player-friendly side (reload
 *  times, burn/flood durations, dispersion, damage taken...); every unlisted
 *  key is higher-is-better — including GSMaxDist, which is secondary-battery
 *  RANGE (MY6 carries it at 1.05 = +5% range), and Lesta's shootShift
 *  (aim-point shift, 1.04 at tier 4 = faster/better). Polarity cross-checked
 *  against the Lesta tier gradients (values slide toward the better side as
 *  the tier climbs). Drives the green/red coloring of the flag hover card. */
const LOWER_IS_BETTER_EFFECTS = new Set([
  "ConsumableReloadTime",
  "auxTorpBoosterReloadCoeff",
  "GMIdealRadius",
  "GMSIdealRadius",
  "GSIdealRadius",
  "GSShotDelay",
  "burnTime",
  "collisionDamageNerf",
  "floodTime",
  "hydrophoneReloadCoeff",
  "planeBubbleArmorCoeff",
  "planeConsumableReloadTime",
  "planeSpreadMultiplier",
  "submarineLocatorReloadCoeff",
  "vulnerabilityDBomb",
]);

/** Additive percentage-point signal modifiers (0.01 = +1pp), not
 *  multipliers — formatted (and signed) differently from coefficients.
 *  burnChanceBonus / floodChanceCommonBonus are the Lesta yankee family's
 *  flat additive chances (WG's burnChanceFactor* split is caliber-gated). */
const PP_EFFECTS = new Set([
  "burnChanceBonus",
  "burnChanceFactorBig",
  "burnChanceFactorSmall",
  "floodChanceCommonBonus",
]);

/** Commander-talent modifier keys that are activation plumbing, never
 *  player-visible stats — dropped from the talent rows entirely.
 *  GSMShotDelay is data-dead too: 1.0 in every dict, duplicating the
 *  GSShotDelay row's label as "±0%". */
const TALENT_HIDDEN_KEYS = new Set([
  "useShipTierAsWorkTime",
  "scaleRegenWithShipTier",
  "ignoreRegenLimit",
  "rageModeFloorLevel",
  "GSMShotDelay",
]);
/** +N consumable-charge keys (additive counts, not multipliers). */
const TALENT_COUNT_KEYS = new Set([
  "additionalConsumables",
  "planeAdditionalConsumables",
  "torpedoReloaderAdditionalConsumables",
]);
/** Percent-of-max-HP-per-second regen keys (0.000417 = 0.04%/s). */
const TALENT_RATE_KEYS = new Set(["regenerationHPSpeed"]);
/** Flat per-second HP keys (300 = 300 HP/s), rendered as a bare number. */
const TALENT_UNIT_KEYS = new Set(["regenerationHPSpeedUnits"]);
/** Duration keys, rendered in seconds. */
const TALENT_SECOND_KEYS = new Set(["workTime"]);
/** Additive percentage-point talent keys (0.01 = +1pp). */
const TALENT_POINTS_KEYS = new Set(["burnChanceBonus"]);

/** i18n key exists? (avoids vue-i18n fallback warnings for data-driven keys) */
function hasMsg(key: string): boolean {
  // te() on the full message schema explodes type instantiation — go loose.
  return (i18n.global as { te: (k: string) => boolean }).te(key);
}

/** Per-role lucide glyph of one equipment-chain tile: the tile shows the
 *  equipment KIND (a hull for hull, a reticle for artillery, ...) instead of
 *  the bare A/B column letter — the letter shrinks into a corner chip. Keys
 *  are the normalized row roles; an unknown role falls back to the neutral
 *  Wrench (the rail glyph this section already uses). WavesHorizontal is
 *  this @lucide/vue version's name for the classic "waves" glyph (it is
 *  listed under the "waves" alias; a plain Waves export does not exist). */
const PARTS_ROLE_ICONS: Record<string, Component> = {
  hull: Ship,
  suo: LocateFixed,
  firecontrol: LocateFixed,
  artillery: Crosshair,
  atba: Target,
  torpedoes: WavesHorizontal,
  depthcharges: Bomb,
  airdefense: Shield,
  airarmament: Plane,
  fighter: Plane,
  torpedobomber: Plane,
  divebomber: Plane,
  skipbomber: Plane,
  airsupport: Telescope,
  pinger: AudioWaveform,
  sonar: AudioWaveform,
  radars: Radar,
  directors: Compass,
  finders: Binoculars,
  engine: Gauge,
  flightcontrol: Navigation,
  specials: Wrench,
  visualcustomizations: Paintbrush,
};

type Section = "parts" | "skills" | "captains" | "flags" | "upgrades" | "costs";

export default defineComponent({
  name: "BuildPlanner",
  props: {
    ship: { type: Object as PropType<ShipInfo>, required: true },
    build: { type: Object as PropType<PlannerBuild>, required: true },
    /** Install root — feeds the GameParams price walk for cost calc. */
    gameRoot: { type: String, default: "" },
    /** Raw GameParams entry the modal unpacked — forwarded to DataObserver
     *  for the per-band AA rows (WG's profile carries no usable AA data). */
    gameparams: { type: Object as PropType<Record<string, unknown> | null>, default: null },
    /** Section the rail opens on — hosts that arrive from a specific
     *  editor entry point (the lineup's 装备/旗帜/舰长/技能 menu items)
     *  land on their section instead of always "skills". */
    initialSection: { type: String as PropType<Section>, default: "skills" },
  },
  emits: {
    "update:build": (_v: PlannerBuild) => true,
    /** A next/previous-tier equipment card was clicked — the host closes
     *  the current detail and opens the requested ship. */
    openShip: (_shipId: number) => true,
  },
  setup(props, { emit }) {
    const { dataLanguage } = useLanguage();
    const shipsUi = useShipsUiStore();
    const section = ref<Section>(props.initialSection);

    /** Active server implementation — the SAME store state the tech tree
     *  and the encyclopedia consume, so the whole ships view moves as one
     *  coherent mode. */
    const realm = computed(() => shipsUi.treeRealm as TechTreeRealm);

    const dataLangKey = computed(() => DATA_KEY_BY_LANG[dataLanguage.value] ?? "en");

    /** Tree node of the planned ship in the selected branch source — a
     *  Lesta-only hull must resolve against the Lesta tree, not the WG
     *  default, or its index (consumables gate, recommended skills, unique
     *  upgrades) reads as null in Lesta mode. */
    function treeIndexOf(shipId: number): string | null {
      return techTreeNode(shipId, shipsUi.treeRealm)?.index ?? null;
    }

    function setBuild(patch: Partial<PlannerBuild>): void {
      emit("update:build", { ...props.build, ...patch });
    }

    /** Localized name/desc out of a data record ({en,ja,zh,tw} dict). */
    function dataText(dict: Record<string, string>, fallback: string): string {
      return dict?.[dataLangKey.value] || dict?.en || fallback;
    }

    // ── Skills section ─────────────────────────────────────────────────────
    const cls = computed(() => skillClassFor(props.ship.type));
    const tree = computed(() => classSkills(cls.value, realm.value));

    // ── Top bar ────────────────────────────────────────────────────────────
    // Weighted by tier row: a tier-2 skill costs 2 pts, tier-3 → 3, tier-4 → 4.
    const usedPoints = computed(() => skillPointsSpent(props.build.skills, tree.value));
    const remaining = computed(() => SKILL_BUDGET - usedPoints.value);

    const tiers = computed(() => {
      const out: Record<number, Skill[]> = { 1: [], 2: [], 3: [], 4: [] };
      for (const s of tree.value) out[s.tier]?.push(s);
      for (const list of Object.values(out)) list.sort((a, b) => a.column - b.column);
      return out;
    });

    /** Rows the in-game builder refuses: no pick here while a higher row
     *  carries one — the game forces ≥1 skill per tier. */
    const tierGaps = computed(() => skillTierGaps(props.build.skills, tree.value));

    /** Column count of this class's tree = max(column) + 1 (BB/CA/DD/CV → 6,
     *  SS → 5, the only five-column tree). Fixed per class — not per tier —
     *  so tier rows stay aligned even where a tier has fewer skills (gaps
     *  render as placeholders). */
    const skillColumns = computed(() => {
      let n = 0;
      for (const s of tree.value) n = Math.max(n, s.column + 1);
      return n;
    });

    /** Consumable ability families of THIS hull in the ACTIVE realm,
     *  keyed by its tech-tree index; null when the realm's table misses
     *  the hull — the consumable-skill gate then never bans
     *  (conservative). */
    const consumableFamilies = computed<ReadonlySet<string> | null>(() => {
      const idx = treeIndexOf(props.ship.shipId);
      const table = realm.value === "lesta" ? SHIP_CONSUMABLES_LESTA : SHIP_CONSUMABLES;
      const fams = idx ? table[idx] : undefined;
      return fams ? new Set(fams) : null;
    });

    function skillBan(skill: Skill): SkillRequirement | null {
      return skillUnavailable(skill.code, props.ship.defaultProfile as Record<string, unknown> | null, consumableFamilies.value);
    }

    // A build restored against another hull may carry skills this ship can
    // no longer pick (no torpedo tubes, no AA…) — prune them out of the
    // build object itself so the points counter refunds them.
    watch(
      () => props.ship,
      () => {
        const skills = { ...props.build.skills };
        let pruned = false;
        for (const code of Object.keys(skills)) {
          if (skillUnavailable(code, props.ship.defaultProfile as Record<string, unknown> | null, consumableFamilies.value)) {
            delete skills[code];
            pruned = true;
          }
        }
        if (pruned) setBuild({ skills });
      },
      { immediate: true },
    );

    // ── Realm switch prune ─────────────────────────────────────────────────
    // The active realm's catalogs, as membership sets for the prune.
    const realmSignals = computed(() => signalsFor(realm.value));
    const realmCommanders = computed(() => COMMANDERS_BY_REALM[realm.value]);
    const treeCodes = computed(() => new Set(tree.value.map((s) => s.code)));
    const signalIndices = computed(() => new Set(realmSignals.value.map((s) => s.index)));
    const commanderNames = computed(() => new Set(realmCommanders.value.map((c) => c.name)));

    // Switching WG ⇄ Lesta swaps the skill tree, the signal catalog
    // (PCEF00x ⇄ PCEF1xx — disjoint indices) and the commander roster under
    // a build that may reference the other realm's data (restored lineup
    // builds are always stamped WG). Prune the build in place — the same
    // contract as the ship-change prune above — so the points counter
    // refunds dead codes, flying flags stay resolvable and the selected
    // captain either exists or drops to standard. The hull-capability bans
    // also depend on the realm (consumableFamilies reads the realm-scoped
    // tech-tree index), so the ban pass rides the same patch — one emit,
    // no resurrection of a skill the ship watch just dropped.
    watch(
      realm,
      () => {
        const base = pruneBuildForRealm(
          props.build,
          treeCodes.value,
          signalIndices.value,
          commanderNames.value,
        );
        const skills = { ...(base ? base.skills : props.build.skills) };
        let banPruned = false;
        for (const code of Object.keys(skills)) {
          if (skillUnavailable(code, props.ship.defaultProfile as Record<string, unknown> | null, consumableFamilies.value)) {
            delete skills[code];
            banPruned = true;
          }
        }
        if (base || banPruned) {
          setBuild({
            skills: banPruned ? skills : base!.skills,
            signals: base ? base.signals : props.build.signals,
            commander: base ? base.commander : props.build.commander,
            // A realm switch resets the equipment-chain selections (a
            // module name belongs to one realm's bundle); no prune means
            // the map rides along untouched — spreading the patch would
            // otherwise stamp a literal undefined key on clean builds.
            ...(base ? { modules: base.modules } : {}),
          });
        }
      },
      { immediate: true },
    );

    function pointsBelowTier(tier: number): number {
      return skillPointsBelow(props.build.skills, tree.value, tier);
    }
    function tierUnlocked(tier: number): boolean {
      if (tier === 1) return true;
      return pointsBelowTier(tier) >= TIER_UNLOCK[tier as 2 | 3 | 4];
    }
    function toggleSkill(skill: Skill): void {
      if (props.build.skills[skill.code]) {
        const skills = { ...props.build.skills };
        delete skills[skill.code];
        setBuild({ skills });
      } else if (
        !skillBan(skill) &&
        skillAffordable(skill.tier, remaining.value) &&
        tierUnlocked(skill.tier)
      ) {
        setBuild({ skills: { ...props.build.skills, [skill.code]: 1 } });
      }
    }
    function skillName(skill: Skill): string {
      return dataText(skill.name, skill.code);
    }
    function skillHint(skill: Skill): string {
      const desc = skill.desc?.[dataLangKey.value] || skill.desc?.en || "";
      return desc.trim() ? desc : skillName(skill);
    }

    // ── Commanders section ─────────────────────────────────────────────────
    /** WG lowercase nation → GameParams nation of the current ship (drives
     *  both the commander pool and modernization gating). */
    const gpNation = computed(() => gameNationOf(props.ship.nation));
    /** Commanders usable on THIS ship in the active realm. Filtering by
     *  nation also drops the event-bound commanders (empty nations). The
     *  roster is pre-sorted legendary-first then by person — the filter
     *  preserves that order. */
    const shipCommanders = computed(() =>
      realmCommanders.value.filter((c) => c.nations.includes(gpNation.value)),
    );
    function commanderDisplayName(cmd: CommanderEntry): string {
      const key = `ships.commanders.${cmd.person}`;
      return hasMsg(key) ? t(key) : cmd.person.replace(/_/g, " ");
    }
    function activatorLabel(type: string): string {
      const key = `ships.skills.activator.${type}`;
      return hasMsg(key) ? t(key) : type.replace(/Activator$/, "");
    }
    function toggleCommander(name: string): void {
      setBuild({ commander: props.build.commander === name ? null : name });
    }
    const selectedCommander = computed(() =>
      props.build.commander
        ? realmCommanders.value.find((c) => c.name === props.build.commander) ?? null
        : null,
    );
    /** Skills the selected legendary captain teaches at enhanced ("epic")
     *  values, restricted to the current class tree — the green corner
     *  ribbon on the skill grid. */
    const epicSkills = computed(() => {
      const epic = selectedCommander.value?.epicSkills;
      if (!epic?.length) return new Set<string>();
      const codes = new Set(tree.value.map((s) => s.code));
      return new Set(epic.filter((c) => codes.has(c)));
    });
    /** Skills the game itself recommends for THIS ship (crew-presets table,
     *  most specific of exact ship / group / class) — the amber corner
     *  ribbon. Realm-scoped: the Lesta extract has no preset table, so the
     *  ribbon simply disappears in Lesta mode. */
    const recommended = computed(() =>
      recommendedSkills(treeIndexOf(props.ship.shipId), props.ship.type, realm.value),
    );
    /** Numeric key:value pairs of one modifier dict, with plain keys hidden
     *  when their *UI twin is present, internal enums and activation
     *  plumbing (tier-scaling / regen-cap switches, the dead GSMShotDelay)
     *  dropped, and zero-valued count / rate / duration plumbing (e.g. the
     *  "0s" on a tier-scaled duration) skipped. */
    function kvOf(dict: Record<string, unknown>): Array<[string, number]> {
      const kv: Array<[string, number]> = [];
      for (const [k, v] of Object.entries(dict ?? {})) {
        if (typeof v !== "number" || k === "uniqueType") continue;
        if (TALENT_HIDDEN_KEYS.has(k)) continue;
        if (
          v === 0 &&
          (TALENT_COUNT_KEYS.has(k) ||
            TALENT_RATE_KEYS.has(k) ||
            TALENT_UNIT_KEYS.has(k) ||
            TALENT_SECOND_KEYS.has(k))
        )
          continue;
        if (!k.endsWith("UI") && `${k}UI` in dict) continue; // UI twin wins
        kv.push([k, v]);
      }
      return kv.sort((a, b) => a[0].localeCompare(b[0]));
    }
    /** One talent's level rows: level → numeric key:value pairs. Talents
     *  without per-level data (most of them) fall back to their base block. */
    function talentRows(talent: CommanderTalent): Array<{ level: string; kv: Array<[string, number]> }> {
      const rows: Array<{ level: string; kv: Array<[string, number]> }> = [];
      for (const action of talent.actions ?? []) {
        for (const level of Object.keys(action.levels ?? {}).sort((a, b) => Number(a) - Number(b))) {
          const kv = kvOf(action.levels[level]);
          if (kv.length > 0) rows.push({ level, kv });
        }
      }
      if (rows.length === 0) {
        const base = kvOf(talent.actions?.[0]?.base ?? {});
        if (base.length > 0) rows.push({ level: "·", kv: base });
      }
      return rows;
    }
    /** Value text per key semantics: multipliers (the common case) read as
     *  signed percent of (v−1); consumable-charge keys are additive counts;
     *  regen rates are percent of max HP per second; durations are seconds. */
    function fmtTalentValue(k: string, v: number): string {
      if (TALENT_COUNT_KEYS.has(k)) return `+${v}`;
      if (TALENT_SECOND_KEYS.has(k)) return `${v}s`;
      if (TALENT_UNIT_KEYS.has(k)) return String(v);
      if (TALENT_RATE_KEYS.has(k)) {
        const pct = (v * 100).toFixed(2).replace(/\.?0+$/, "");
        return `${pct}%`;
      }
      if (TALENT_POINTS_KEYS.has(k)) return signedPct(v * 100);
      return signedPct((v - 1) * 100);
    }
    /** Catalog label for a talent modifier key (ships.talent.effect.*), or
     *  the raw key when the catalog has no entry for it. */
    function talentEffectLabel(k: string): string {
      const key = `ships.talent.effect.${k}`;
      return hasMsg(key) ? t(key) : k;
    }

    // ── Signals section ────────────────────────────────────────────────────
    function signalName(sig: SignalEntry): string {
      const key = `ships.signals.${sig.index}`;
      return hasMsg(key) ? t(key) : dataText(sig.names, sig.index);
    }
    function toggleSignal(index: string): void {
      const cur = props.build.signals;
      setBuild({
        signals: cur.includes(index) ? cur.filter((s) => s !== index) : [...cur, index],
      });
    }

    // ── Flag hover card (game-style rich tooltip) ──────────────────────────
    // data-hint is text-only, so the name + flavor + per-modifier breakdown
    // rides a rich hover card anchored under the hovered tile. HkPopover
    // (hover composition — no built-in hover trigger) owns the anchored
    // placement (viewport flip, the root DPI zoom's local space), the
    // overlay-root teleport that escapes the modal's transform/overflow,
    // the z-band and reduced motion; the panel's whole-surface mouse
    // enter/leave emits carry the pointer INTO the card, and this side
    // keeps only the short grace timer across that gap. One caveat stays
    // host-side: HkPopover repositions on window RESIZE and on the anchor's
    // own box changes, but NOT on an ancestor's scroll — the ship-detail
    // modal body scrolls, so a wheel there would leave the panel floating
    // off its tile (with the pointer parked on the panel, the grace would
    // never fire). The capture-phase scroll hide from the hand-rolled card
    // therefore stays: any scroll retracts the card immediately.
    const CARD_TIP_GRACE_MS = 180;
    /** Rich hover-card state — signal flags AND modernizations share the
     *  HkPopover plumbing (anchor, grace timer, overlay-root teleport);
     *  `kind` only picks the card body. */
    type CardTip =
      | { kind: "flag"; sig: SignalEntry; el: HTMLElement }
      | { kind: "mod"; mod: ModernizationEntry; el: HTMLElement };
    const cardTip = ref<CardTip | null>(null);
    let cardTipHideTimer: number | undefined;

    function cancelCardTipClose(): void {
      if (cardTipHideTimer !== undefined) {
        window.clearTimeout(cardTipHideTimer);
        cardTipHideTimer = undefined;
      }
    }
    function showCardTip(tip: CardTip): void {
      cancelCardTipClose();
      cardTip.value = tip;
      // Capture: the modal body scrolls, not the window (see the caveat).
      window.addEventListener("scroll", hideCardTip, true);
    }
    function hideCardTipSoon(): void {
      cancelCardTipClose();
      cardTipHideTimer = window.setTimeout(() => {
        cardTipHideTimer = undefined;
        cardTip.value = null;
      }, CARD_TIP_GRACE_MS);
    }
    function hideCardTip(): void {
      window.removeEventListener("scroll", hideCardTip, true);
      cancelCardTipClose();
      cardTip.value = null;
    }
    watch(section, hideCardTip);
    onScopeDispose(() => {
      window.removeEventListener("scroll", hideCardTip, true);
      cancelCardTipClose();
      cardTip.value = null;
    });

    /** Signed percent text, game-style: "+5%" / "−5%" / "+0.5%". */
    function signedPct(v: number): string {
      if (v === 0) return "±0%";
      const abs = Number.isInteger(v) ? String(Math.abs(v)) : String(Number(Math.abs(v).toFixed(1)));
      return `${v > 0 ? "+" : "−"}${abs}%`;
    }
    /** Resolve one modifier value for THIS ship — per-class dicts resolve by
     *  the WG class name; a dict missing the ship's class means the effect
     *  does not apply to this ship (same rule as modifierPipeline), so the
     *  line is skipped rather than showing another class's number. */
    function effectValue(raw: unknown): number | null {
      if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
      if (raw && typeof raw === "object") {
        const own = (raw as Record<string, unknown>)[props.ship.type];
        if (typeof own === "number" && Number.isFinite(own)) return own;
      }
      return null;
    }
    /** One hover-card line per modifier: i18n label + signed value, colored
     *  green when beneficial / red when harmful (multiplicative keys show
     *  (v−1)·100, additive burn-chance keys show v·100). */
    function flagEffects(sig: SignalEntry): FlagEffect[] {
      const out: FlagEffect[] = [];
      for (const [key, raw] of Object.entries(sig.modifiers ?? {})) {
        const v = effectValue(raw);
        if (v == null) continue;
        const pp = PP_EFFECTS.has(key);
        const pct = pp ? v * 100 : (v - 1) * 100;
        const good = pp ? v > 0 : v !== 1 && (v > 1) !== LOWER_IS_BETTER_EFFECTS.has(key);
        out.push({ key, label: t(`ships.flags.effect.${key}`), text: signedPct(pct), good });
      }
      return out;
    }

    // ── Upgrades section ───────────────────────────────────────────────────
    /** Slot indexes unlocked by the ship's tier (WoWS wiki "Ship:Upgrades":
     *  slot 1 @ T1, 2 @ T3, 3 @ T5, 4 @ T6, 5 @ T8, 6 @ T9). */
    const shipSlots = computed<number[]>(() => shipUpgradeSlots(props.ship.tier));

    /** Mountable modernizations for one slot — buildDefaults' shared
     *  predicate (type/nation/tier gates + the whitelist-vs-exclusion
     *  ships-list semantics), so the tab and every off-component count
     *  (the lineup's default builder) agree by construction. */
    function upgradesForSlot(slot: number): ModernizationEntry[] {
      const index = treeIndexOf(props.ship.shipId);
      return MODERNIZATIONS.filter(
        (m) => m.slot === slot && upgradeMountable(m, props.ship, index),
      );
    }
    function toggleUpgrade(slot: number, name: string): void {
      const upgrades = { ...props.build.upgrades };
      if (upgrades[slot] === name) delete upgrades[slot];
      else upgrades[slot] = name;
      setBuild({ upgrades });
    }
    /** Localized display name of a modernization by its catalog name —
     *  shared by the slot-title "mounted" readout and the cost rows. */
    function modLabel(name: string): string {
      const mod = MODERNIZATIONS.find((m) => m.name === name);
      return (mod?.names && dataText(mod.names, name)) || name;
    }

    // ── Cost panel data: GameParams price walk (loaded per game root,
    //    the first time the 成本计算 section opens; on the phone app the
    //    root stays empty and the backend resolves prices from the bundled
    //    offline pack) ──
    const prices = ref<Record<string, UpgradePrice> | null>(null);
    const pricesError = ref(false);
    let pricesLoadedFor = "";
    watch(
      () => [props.gameRoot, section.value] as const,
      ([root, sec]) => {
        // Desktop keeps the empty-root short-circuit (no install picked →
        // nothing to read); on the phone app the empty root is the NORMAL
        // state and the Rust side must decide (appdata cache → bundled
        // pack), so only the section gate applies there.
        if (sec !== "costs" || (!root && !isMobileApp()) || pricesLoadedFor === root) return;
        pricesLoadedFor = root;
        api
          .getUpgradePrices(root)
          .then((p) => {
            prices.value = p;
            pricesError.value = false;
          })
          .catch(() => {
            pricesError.value = true;
          });
      },
      { immediate: true },
    );

    const RAIL: Array<{ key: Section; labelKey: string; icon?: string; glyph?: Component }> = [
      // Rail top (the empty slot above 舰长技能): the equipment-chain
      // pseudo-section has no game art, so it renders a lucide glyph.
      { key: "parts", labelKey: "tabParts", glyph: Wrench },
      { key: "skills", labelKey: "tabSkills", icon: "/images/skills/gm_turn.webp" },
      { key: "captains", labelKey: "tabCaptains", icon: "/images/commanders/Yamamoto.webp" },
      { key: "flags", labelKey: "tabFlags", icon: "/images/signals/PCEF030_CK_SignalFlag.webp" },
      {
        key: "upgrades",
        labelKey: "tabUpgrades",
        icon: "/images/modernization/icon_modernization_PCM027_ConcealmentMeasures_Mod_I.webp",
      },
      // No game art exists for this pseudo-section — the rail renders a
      // lucide glyph for it instead (see the nav markup below).
      { key: "costs", labelKey: "tabCosts", glyph: Coins },
    ];

    // ── 装备选择 (equipment progression chain) ─────────────────────────────
    // One row per ShipUpgradeInfo ucType slot; the row runs left-to-right
    // from the slot's stock module through its researched modules (parallel
    // research options stack in one column). The data prep — slot ordering,
    // stock-first, depth/prev topology grouping, unlock filtering and the
    // previous-tier resolution — lives in ./upgradeChainRows so the layout
    // model is unit-tested without Vue.
    const encyclopedia = useEncyclopediaStore();
    /** Display lookup of the realm-aware encyclopedia list; `byId` is the
     *  realm-independent union, used only as a fallback for a ship the active
     *  branch prunes (the Lesta overlay already flows through the store). */
    const shipsById = computed(
      () => new Map<number, ShipInfo>(encyclopedia.ships.map((ship) => [ship.shipId, ship])),
    );
    const upgradeChain = computed(() => shipUpgradeChain(props.ship.shipId, realm.value));
    const upgradePanel = computed(() => buildUpgradeChainRows(upgradeChain.value, realm.value));
    /** The tech-tree predecessor (previous-tier card on the first row). */
    const previousShip = computed(() => resolvePreviousShip(props.ship.shipId, realm.value));

    function encyclopediaShip(shipId: number): ShipInfo | null {
      return shipsById.value.get(shipId) ?? encyclopedia.byId.get(shipId) ?? null;
    }
    function partsShipName(shipId: number): string {
      const info = encyclopediaShip(shipId);
      if (info) return encyclopedia.shipDisplayName(info);
      return techTreeNode(shipId, realm.value)?.name ?? "#" + shipId;
    }
    function partsShipTier(shipId: number): number | null {
      return encyclopediaShip(shipId)?.tier ?? techTreeNode(shipId, realm.value)?.tier ?? null;
    }
    function partsShipNation(shipId: number): string {
      return encyclopediaShip(shipId)?.nation ?? techTreeNode(shipId, realm.value)?.nation ?? "";
    }
    function partsShipType(shipId: number): string {
      return encyclopediaShip(shipId)?.type ?? techTreeNode(shipId, realm.value)?.type ?? "";
    }
    /** Localized label of one component/ucType role; event-ship roles the
     *  catalog does not know fall back to the raw role key. */
    function partsRoleLabel(role: string): string {
      const key = "ships.parts.role." + role;
      return hasMsg(key) ? t(key) : role;
    }
    /** Placeholder for values the module-economy extraction has not landed
     *  yet — the panel NEVER fakes a number. */
    const PARTS_DASH = "—";
    function partsNumber(value: number | null | undefined): string {
      return typeof value === "number" && Number.isFinite(value)
        ? value.toLocaleString()
        : PARTS_DASH;
    }
    function partsEdgeHint(xp: number | null): string {
      return t("ships.parts.xpNeeded", { xp: partsNumber(xp) });
    }
    function partsNextLineCard(links: UpgradeRow["nextShips"]): string {
      return JSON.stringify({
        title: t("ships.parts.nextShip"),
        rows: links.map((link) => ({
          label: partsShipName(link.shipId),
          value: t("ships.parts.xpNeeded", { xp: partsNumber(link.xpShip) }),
        })),
        note: t("ships.parts.nextLineNote"),
      });
    }
    function partsPrevLineCard(previousShipId: number, researchXp: number | null): string {
      return JSON.stringify({
        title: t("ships.parts.prevShip"),
        rows: [
          {
            label: partsShipName(previousShipId),
            value: t("ships.parts.prevLineXp", { xp: partsNumber(researchXp) }),
          },
        ],
      });
    }
    /** Name -> cell index of the WHOLE panel: the requires-module line can
     *  then name a cross-slot prerequisite the way the panel draws it
     *  (localized role + column letter, "Hull B") instead of the raw
     *  GameParams key. Modules outside this panel keep the raw key. */
    const partsCellByName = computed(() => {
      const map = new Map<string, { row: UpgradeRow; cell: UpgradeCell }>();
      for (const row of upgradePanel.value?.rows ?? []) {
        for (const cell of row.cells) map.set(cell.step.name, { row, cell });
      }
      return map;
    });

    /** Hover card of one module tile: localized role+variant title, the
     *  component roles it mounts, the required cross-slot module when the
     *  connector had to fall back to this slot's previous column, and the
     *  per-module stats the extracted pack knows. The raw GameParams entry
     *  name has no line of its own — it stays reachable on the cell's
     *  data-module attribute. */
    function partsModuleCard(cell: UpgradeCell, row: UpgradeRow): string {
      const hullStock = row.role === "hull" && cell.column === 0;
      const rows: Array<{ label: string; value: string }> = [];
      for (const mounted of mountedComponents(cell.step.components)) {
        // Parsed names read as "role + variant" ("Hull B"); names the parser
        // cannot shape ("AB1_Torpedoes", TIER-suffixed chains) stay verbatim.
        const display = mounted.names.map((name) => {
          const parsed = componentDisplayOf(name);
          return parsed ? partsRoleLabel(parsed.role) + " " + parsed.variant : name;
        });
        rows.push({ label: partsRoleLabel(mounted.role), value: display.join(", ") });
      }
      const prev = typeof cell.step.prev === "string" ? cell.step.prev : "";
      if (prev && cell.parentName !== prev) {
        // Cross-slot prerequisite (hull-locked torpedo/artillery tops): the
        // line keeps this slot's own previous column, the required module
        // rides the card instead.
        const required = partsCellByName.value.get(prev);
        rows.push({
          label: t("ships.parts.requiresModule"),
          value: required
            ? partsRoleLabel(required.row.role) + " " + required.cell.variant
            : prev,
        });
      }
      const marker = variantMarkerOf(cell.step.name);
      if (marker) {
        rows.push({
          label: t("ships.parts.variantRow"),
          value: t(
            "ships.parts.variant" +
              (marker === "stock" ? "Stock" : marker === "med" ? "Med" : "Top"),
          ),
        });
      }
      // Real per-module stats from the embedded pack (build_module_stats.py):
      // hull HP, artillery firing range + reload, torpedo-tube reload. A
      // row renders only when the pack KNOWS the value — the pack lists
      // fire-control/engine/CV rows as known-empty and genuinely unextracted
      // modules as absent, and both stay silent here rather than faking "—".
      const stats = moduleStatsOf(realm.value, cell.step.name);
      if (stats?.health != null) {
        rows.push({ label: t("ships.parts.statsHp"), value: stats.health.toLocaleString() });
      }
      if (stats?.rangeM != null) {
        rows.push({ label: t("ships.parts.statsRange"), value: (stats.rangeM / 1000).toFixed(1) + " km" });
      }
      if (stats?.reloadS != null) {
        rows.push({ label: t("ships.parts.statsReload"), value: stats.reloadS.toFixed(1) + " s" });
      }
      return JSON.stringify({
        title: hullStock
          ? t("ships.parts.stockHull")
          : partsRoleLabel(row.role) + " " + cell.variant,
        badge: cell.variant,
        rows,
        note: !props.gameparams
          ? t("ships.parts.gameparamsMissing")
          : stats
            ? undefined
            : t("ships.parts.statsMissing"),
      });
    }
    /** Hover card of a next/previous-tier ship mini card. */
    function partsShipCard(shipId: number): string {
      const type = partsShipType(shipId);
      const nation = partsShipNation(shipId);
      const tier = partsShipTier(shipId);
      return JSON.stringify({
        title: partsShipName(shipId),
        badge: tier != null ? tierToRoman(tier) : undefined,
        subtitle: type ? t("ships.type." + type) : undefined,
        subtitleFlagUrl: nation ? resolveNationFlag(nation, "flag") : undefined,
        note: t("ships.parts.openShipHint"),
      });
    }

    // The tiles are square and the connector sits centred in the gap between
    // two adjacent tiles, so the row geometry is pure arithmetic on the row
    // model (no DOM measurement) — the SVG edges and the absolutely placed
    // tiles share it.
    const PARTS_TILE = 56;
    const PARTS_GAP = 36;
    const PARTS_CELL_H = 76;
    const PARTS_LANE_GAP = 10;

    interface PartsEdge {
      key: string;
      d: string;
      xp: number | null;
    }
    interface PartsRowGeometry {
      trackW: number;
      trackH: number;
      edges: PartsEdge[];
      cellX: (cell: UpgradeCell) => number;
      cellY: (cell: UpgradeCell) => number;
    }

    function partsRowGeometry(row: UpgradeRow): PartsRowGeometry {
      const laneH = PARTS_CELL_H + PARTS_LANE_GAP;
      const trackW =
        row.columns.length * PARTS_TILE +
        Math.max(0, row.columns.length - 1) * PARTS_GAP;
      const trackH =
        row.laneCount * PARTS_CELL_H +
        Math.max(0, row.laneCount - 1) * PARTS_LANE_GAP;
      const cellX = (cell: UpgradeCell) => cell.column * (PARTS_TILE + PARTS_GAP);
      const cellY = (cell: UpgradeCell) => cell.lane * laneH;
      const byName = new Map(row.cells.map((cell) => [cell.step.name, cell]));
      const edges: PartsEdge[] = [];
      for (const cell of row.cells) {
        if (!cell.parentName) continue;
        const parent = byName.get(cell.parentName);
        if (!parent) continue;
        const x1 = cellX(parent) + PARTS_TILE;
        const y1 = cellY(parent) + PARTS_TILE / 2;
        const x2 = cellX(cell);
        const y2 = cellY(cell) + PARTS_TILE / 2;
        const d =
          y1 === y2
            ? "M " + x1 + " " + y1 + " L " + x2 + " " + y2
            : "M " + x1 + " " + y1 + " H " + (x1 + x2) / 2 + " V " + y2 + " H " + x2;
        edges.push({ key: cell.step.name, d, xp: cell.step.xp });
      }
      return { trackW, trackH, edges, cellX, cellY };
    }

    // ── Center-section renderers ───────────────────────────────────────────
    function renderSkills() {
      if (tree.value.length === 0) {
        return <p class="planner-v__empty">{t("ships.skills.noTree")}</p>;
      }
      const columns = skillColumns.value;
      const legend =
        epicSkills.value.size > 0 || recommended.value.size > 0 ? (
          <div key="ribbon-legend" class="skill-legend-v">
            {epicSkills.value.size > 0 ? (
              <span class="skill-legend-v__chip" data-hint={t("ships.skills.epicLegend")}>
                <span class="skill-legend-v__swatch skill-legend-v__swatch--epic" />
                {t("ships.skills.epicTag")}
              </span>
            ) : null}
            {recommended.value.size > 0 ? (
              <span class="skill-legend-v__chip" data-hint={t("ships.skills.recLegend")}>
                <span class="skill-legend-v__swatch skill-legend-v__swatch--rec" />
                {t("ships.skills.recTag")}
              </span>
            ) : null}
          </div>
        ) : null;
      const tierRows = [1, 2, 3, 4].map((tier) => {
        const unlocked = tierUnlocked(tier);
        const need = tier === 1 ? 0 : TIER_UNLOCK[tier as 2 | 3 | 4];
        // Dense column map — a sparse tier (CV tier-2) carries intentional
        // gaps that must hold their column position.
        const byColumn = new Map(tiers.value[tier].map((s) => [s.column, s]));
        const cells = [];
        for (let col = 0; col < columns; col++) {
          const skill = byColumn.get(col);
          if (!skill) {
            cells.push(
              <div class="skill-tile-v skill-tile-v--empty" key={`empty-${tier}-${col}`} />,
            );
            continue;
          }
          const picked = !!props.build.skills[skill.code];
          const banned = skillBan(skill);
          // Game-style affordance: with the points left, every unpicked
          // skill the row costs more than greys out — picked ones stay lit
          // so their points stay refundable.
          const affordable = skillAffordable(skill.tier, remaining.value);
          const pickable = unlocked && !banned && (picked || affordable);
          const enhanced = epicSkills.value.has(skill.code);
          const rec = recommended.value.has(skill.code);
          const name = skillName(skill);
          // Ribbon meanings ride the tooltip as tag chips (data-hint-tags,
          // rendered by the global hint) instead of a bolted-on sentence.
          const tags: HintTag[] = [];
          if (enhanced) tags.push({ tone: "epic", text: t("ships.skills.epicTag") });
          if (rec) tags.push({ tone: "rec", text: t("ships.skills.recTag") });
          cells.push(
            <div
              class={[
                "skill-tile-v",
                picked ? "skill-tile-v--active" : "",
                banned ? "skill-tile-v--banned" : "",
              ]}
              key={skill.code}
            >
              <button
                type="button"
                class="skill-tile-v__btn"
                disabled={!pickable}
                onClick={() => (pickable ? toggleSkill(skill) : null)}
                data-hint={
                  banned
                    ? t("ships.skills.notApplicable")
                    : unlocked && !picked && !affordable
                      ? t("ships.skills.noPoints", { n: skillCost(skill.tier) })
                      : skillHint(skill)
                }
                data-hint-tags={tags.length > 0 ? JSON.stringify(tags) : undefined}
              >
                <span class="skill-tile-v__icon">
                  <AssetImage
                    class="skill-tile-v__icon-img"
                    src={skillIconUrl(skill.code, cls.value)}
                    alt={name}
                    fallback={<span>{name.charAt(0)}</span>}
                  />
                </span>
              </button>
              {/* Sibling of the button (inside the clip host) so the
                  active/banned filters never wash the ribbons out. */}
              {enhanced || rec ? (
                <span class="skill-tile-v__ribbon-host">
                  {enhanced ? (
                    <span class="skill-tile-v__ribbon skill-tile-v__ribbon--epic" />
                  ) : null}
                  {rec ? <span class="skill-tile-v__ribbon skill-tile-v__ribbon--rec" /> : null}
                </span>
              ) : null}
              {banned ? (
                <span class="skill-tile-v__ban">
                  <Ban size={18} />
                </span>
              ) : null}
              <span class="skill-tile-v__name">{name}</span>
            </div>,
          );
        }
        return (
          <div class={["skill-tier-v", unlocked ? "" : "skill-tier-v--locked"]} key={tier}>
            <div class="skill-tier-v__label">
              <span>{t("ships.skills.tier", { n: tier })}</span>
              {!unlocked ? (
                <span class="skill-tier-v__lock" data-hint={t("ships.skills.locked", { n: need })}>
                  <Lock size={10} />
                </span>
              ) : null}
            </div>
            {/* Fixed column template per class — auto-fill let short rows
                drift out of alignment with the tier above. The ROW is hikari's
                HkScrollContainer (theme.scss scroll policy): it keeps its
                flex seat beside the tier label, the fixed 56px plate grid
                lives inside its viewport, and a phone-width sheet pans the
                plates in place under the overlay track instead of clipping
                the grid's right edge. */}
            <HkScrollContainer class="skill-tier-v__row" axis="horizontal">
              <div
                class="skill-tier-v__plates"
                style={{ gridTemplateColumns: `repeat(${columns}, 56px)` }}
              >
                {cells}
              </div>
            </HkScrollContainer>
            {tierGaps.value.has(tier) ? (
              <span class="skill-tier-v__warn">
                <AlertTriangle size={12} />
                {t("ships.skills.tierEmptyWarning")}
              </span>
            ) : null}
          </div>
        );
      });
      return legend ? [legend, ...tierRows] : tierRows;
    }

    function renderCommanders() {
      const selected = selectedCommander.value;
      const list = shipCommanders.value;
      return (
        <div class="planner-v__captains">
          <p class="planner-v__note">{t("ships.skills.commanderInfoNote")}</p>
          {list.length === 0 ? (
            <p class="planner-v__empty">{t("ships.skills.noCommandersForNation")}</p>
          ) : (
            <div class="planner-v__cmd-grid">
              {list.map((cmd) => {
                const active = props.build.commander === cmd.name;
                const legendary = cmd.talents.length > 0;
                return (
                  <button
                    type="button"
                    class={["planner-v__cmd", active ? "planner-v__cmd--active" : ""]}
                    key={cmd.name}
                    onClick={() => toggleCommander(cmd.name)}
                  >
                    <span class="planner-v__cmd-portrait">
                      <AssetImage
                        class="planner-v__cmd-img"
                        src={commanderIconUrl(cmd.portrait)}
                        alt={commanderDisplayName(cmd)}
                        fallback={<span>{commanderDisplayName(cmd).charAt(0)}</span>}
                      />
                    </span>
                    <span
                      class={[
                        "planner-v__cmd-rank",
                        legendary ? "planner-v__cmd-rank--legendary" : "",
                      ]}
                    >
                      {legendary ? t("ships.skills.legendaryCmd") : t("ships.skills.eliteCmd")}
                    </span>
                    <span class="planner-v__cmd-name">{commanderDisplayName(cmd)}</span>
                    <span class="planner-v__cmd-nation">{cmd.nations.join(" / ").replace(/_/g, " ")}</span>
                  </button>
                );
              })}
            </div>
          )}
          {list.length > 0 ? <p class="planner-v__note">{t("ships.skills.commanderLegend")}</p> : null}
          {selected ? (
            <div class="planner-v__talents">
              {selected.talents.map((talent, ti) => (
                <div class="planner-v__talent" key={talent.activatorType + ti}>
                  <div class="planner-v__talent-head">
                    <span class="planner-v__talent-trigger">
                      {/* Lesta talents trigger on achievements with no
                          activator enum — render the plain label instead
                          of a dangling "· ". */}
                      {talent.activatorType
                        ? `${t("ships.skills.talentTrigger")} · ${activatorLabel(talent.activatorType)}`
                        : t("ships.skills.talentTrigger")}
                    </span>
                    {talent.maxTriggerNum > 0 ? (
                      <span class="planner-v__talent-max">
                        {t("ships.skills.talentMax", { n: talent.maxTriggerNum })}
                      </span>
                    ) : null}
                  </div>
                  {talentRows(talent).map((row) => (
                    <div class="planner-v__talent-row" key={row.level}>
                      <span class="planner-v__talent-level">{row.level}</span>
                      {row.kv.map(([k, v]) => (
                        <span class="planner-v__talent-kv" key={k}>
                          {talentEffectLabel(k)} {fmtTalentValue(k, v)}
                        </span>
                      ))}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      );
    }

    function renderFlags() {
      const signals = realmSignals.value;
      // Lesta catalogs carry a family grouping (6 stems × 4 tiers): one
      // stack per family, tiers ascending, each tile tier-badged. WG
      // entries carry no group/tier and keep the flat grid as-is.
      const grouped = signals.length > 0 && signals.every((s) => s.group != null);
      const familyStacks = grouped
        ? (() => {
            const fams = new Map<string, SignalEntry[]>();
            for (const sig of signals) {
              const list = fams.get(sig.group!);
              if (list) list.push(sig);
              else fams.set(sig.group!, [sig]);
            }
            return [...fams.entries()].map(([stem, list]) => ({
              stem,
              list: list.slice().sort((a, b) => (a.tier ?? 0) - (b.tier ?? 0)),
            }));
          })()
        : [];
      const tile = (sig: SignalEntry) => {
        const active = props.build.signals.includes(sig.index);
        const name = signalName(sig);
        return (
          <button
            type="button"
            class={["planner-v__flag", active ? "planner-v__flag--active" : ""]}
            key={sig.index}
            onClick={() => toggleSignal(sig.index)}
            onMouseenter={(e) => showCardTip({ kind: "flag", sig, el: e.currentTarget as HTMLElement })}
            onMouseleave={hideCardTipSoon}
            onFocus={(e) => showCardTip({ kind: "flag", sig, el: e.currentTarget as HTMLElement })}
            onBlur={hideCardTipSoon}
          >
            {sig.tier != null ? (
              <span class="planner-v__flag-tier">{t(`ships.flags.tier${sig.tier}`)}</span>
            ) : null}
            <span class="planner-v__flag-icon">
              <AssetImage
                class="planner-v__flag-img"
                src={signalIconUrl(sig.name)}
                alt={name}
                fallback={<span>{name.charAt(0)}</span>}
              />
            </span>
            <span class="planner-v__flag-name">{name}</span>
          </button>
        );
      };
      return (
        <div class={grouped ? "planner-v__flags planner-v__flags--grouped" : "planner-v__flags"}>
          {grouped
            ? familyStacks.map(({ stem, list }) => (
                <div class="planner-v__flag-family" key={stem}>
                  {list.map(tile)}
                </div>
              ))
            : signals.map(tile)}
        </div>
      );
    }

    /** The shared rich hover card — one HkPopover serving BOTH the flags'
     *  and the modernizations' hover tiles (the tip state is discriminated
     *  by kind). The panel teleports to the overlay root — the ship-detail
     *  modal content carries a transform that would re-anchor a plain fixed
     *  card and its overflow:hidden would clip it away entirely — and
     *  HkPopover owns placement, flip, the zoom-space math and reduced
     *  motion. The card is enterable: the grace timer keeps it up while the
     *  pointer travels in. Modernization cards add the Research-Bureau
     *  purchase row behind a divider (the RB price is a game constant —
     *  see upgradeEffects.ts). */
    function renderTipCard() {
      const tip = cardTip.value;
      return (
        <HkPopover
          class="flag-card-panel"
          glass={false}
          padding="md"
          title={tip ? (tip.kind === "flag" ? signalName(tip.sig) : dataText(tip.mod.names, tip.mod.name)) : ""}
          modelValue={tip != null}
          onUpdate:modelValue={(v: boolean) => {
            if (!v) hideCardTip();
          }}
          anchorRef={tip?.el ?? null}
          placement="bottom"
          offset={6}
          backdrop={false}
          closeOnBackdrop={false}
          onMouseenter={cancelCardTipClose}
          onMouseleave={hideCardTipSoon}
        >
          {tip ? (
            tip.kind === "flag" ? (
              <div class="flag-card">
                <div class="flag-card__name">{signalName(tip.sig)}</div>
                <div class="flag-card__flavor">{dataText(tip.sig.desc, "")}</div>
                <div class="flag-card__effects">
                  {flagEffects(tip.sig).map((e) => (
                    <div class="flag-card__effect" key={e.key}>
                      <span class="flag-card__effect-label">{e.label}</span>
                      <span
                        class={[
                          "flag-card__effect-value",
                          e.good ? "flag-card__effect-value--good" : "flag-card__effect-value--bad",
                        ]}
                      >
                        {e.text}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div class="flag-card">
                <div class="flag-card__name">{dataText(tip.mod.names, tip.mod.name)}</div>
                {(() => {
                  const flavor = dataText(tip.mod.desc, "").trim();
                  return flavor ? <div class="flag-card__flavor">{flavor}</div> : null;
                })()}
                <div class="flag-card__effects">
                  {upgradeEffectRows(tip.mod.modifiers, props.ship.type, hasMsg).map((e) => (
                    <div class="flag-card__effect" key={e.key}>
                      <span class="flag-card__effect-label">{e.labelKey ? t(e.labelKey) : e.key}</span>
                      <span
                        class={[
                          "flag-card__effect-value",
                          e.good ? "flag-card__effect-value--good" : "flag-card__effect-value--bad",
                        ]}
                      >
                        {e.text}
                      </span>
                    </div>
                  ))}
                </div>
                {isResearchBureauUpgrade(tip.mod) ? (
                  <>
                    <div class="flag-card__divider" />
                    <div class="flag-card__rb">
                      <span class="flag-card__rb-label">{t("ships.upgrades.rbSource")}</span>
                      <span class="flag-card__rb-value">
                        {RB_UNIQUE_UPGRADE_RP.toLocaleString()} {t("ships.upgrades.rbPoints")}
                      </span>
                    </div>
                  </>
                ) : null}
              </div>
            )
          ) : null}
        </HkPopover>
      );
    }

    function renderUpgrades() {
      return (
        <div class="planner-v__slots">
          {shipSlots.value.map((slot) => {
            const mods = upgradesForSlot(slot);
            return (
              <div class="planner-v__slot" key={slot}>
                <div class="planner-v__slot-title">
                  {t("ships.skills.slot", { n: slot + 1 })}
                  {props.build.upgrades[slot] ? (
                    <>
                      {/* Read back what is mounted, so the header never reads
                          as a bare state; the trailing control UNMOUNTS it. */}
                      <span class="planner-v__slot-mounted">
                        {modLabel(props.build.upgrades[slot])}
                      </span>
                      <button
                        type="button"
                        class="planner-v__slot-clear"
                        onClick={() => toggleUpgrade(slot, props.build.upgrades[slot])}
                      >
                        <X size={10} /> {t("ships.skills.slotClear")}
                      </button>
                    </>
                  ) : null}
                </div>
                <div class="planner-v__slot-grid">
                  {mods.length === 0 ? (
                    <p class="planner-v__slot-empty">{t("ships.skills.slotEmpty")}</p>
                  ) : (
                    mods.map((mod) => {
                      const active = props.build.upgrades[slot] === mod.name;
                      const unique = mod.tags?.includes("unique") ?? false;
                      const name = dataText(mod.names, mod.name);
                      return (
                        <button
                          type="button"
                          class={[
                            "planner-v__mod",
                            active ? "planner-v__mod--active" : "",
                            unique ? "planner-v__mod--unique" : "",
                          ]}
                          key={mod.name}
                          onClick={() => toggleUpgrade(slot, mod.name)}
                          onMouseenter={(e) => showCardTip({ kind: "mod", mod, el: e.currentTarget as HTMLElement })}
                          onMouseleave={hideCardTipSoon}
                          onFocus={(e) => showCardTip({ kind: "mod", mod, el: e.currentTarget as HTMLElement })}
                          onBlur={hideCardTipSoon}
                        >
                          <span class="planner-v__mod-icon">
                            <AssetImage
                              class="planner-v__mod-img"
                              src={modernizationIconUrl(mod.name)}
                              alt={name}
                              fallback={<span>{name.charAt(0)}</span>}
                            />
                          </span>
                          <span class="planner-v__mod-name">{name}</span>
                          {isResearchBureauUpgrade(mod) ? (
                            <span class="planner-v__mod-unique">{t("ships.skills.uniqueMod")}</span>
                          ) : null}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      );
    }

    /** The selected build's shopping list with per-item credit prices. */
    const costRows = computed(() =>
      Object.entries(props.build.upgrades).map(([slot, name]) => {
        return {
          slot,
          name,
          label: modLabel(name),
          price: priceOf(prices.value, name),
        };
      }),
    );
    const upgradesCredits = computed(() =>
      costRows.value.reduce((sum, r) => sum + (r.price ?? 0), 0),
    );
    const totalCredits = computed(
      () => upgradesCredits.value + retrainCredits(usedPoints.value),
    );

    function renderCosts() {
      const fmt = (n: number) => n.toLocaleString();
      const cr = t("ships.skills.costCredits");
      return (
        <div class="planner-v__costs">
          <div class="planner-v__cost-total">
            <span class="planner-v__cost-total-label">{t("ships.skills.costTotal")}</span>
            <span class="planner-v__cost-total-value">
              {fmt(totalCredits.value)} <em>{cr}</em>
            </span>
          </div>

          <h4 class="planner-v__cost-head">{t("ships.skills.costUpgrades")}</h4>
          {costRows.value.length === 0 ? (
            <p class="planner-v__cost-empty">{t("ships.skills.costNone")}</p>
          ) : (
            <div class="planner-v__cost-rows">
              {costRows.value.map((r) => (
                <div class="planner-v__cost-row" key={`${r.slot}_${r.name}`}>
                  <span class="planner-v__cost-slot">
                    {t("ships.skills.slot", { n: Number(r.slot) + 1 })}
                  </span>
                  <span class="planner-v__cost-name">{r.label}</span>
                  <span class="planner-v__cost-price">
                    {r.price != null ? (
                      <>
                        {fmt(r.price)} <em>{cr}</em>
                      </>
                    ) : (
                      <em>{t("ships.skills.costNoPrice")}</em>
                    )}
                  </span>
                </div>
              ))}
              <div class="planner-v__cost-row planner-v__cost-row--sum">
                <span />
                <span class="planner-v__cost-name">{t("ships.skills.costUpgradesSum")}</span>
                <span class="planner-v__cost-price">
                  {fmt(upgradesCredits.value)} <em>{cr}</em>
                </span>
              </div>
            </div>
          )}

          <h4 class="planner-v__cost-head">{t("ships.skills.costCaptain")}</h4>
          <div class="planner-v__cost-rows">
            <div class="planner-v__cost-row">
              <span class="planner-v__cost-slot">{t("ships.skills.costSkillPoints")}</span>
              <span class="planner-v__cost-name">
                {usedPoints.value} {t("ships.skills.costPoints")}
              </span>
              <span class="planner-v__cost-price">
                {fmt(cxpForPoints(usedPoints.value))} {t("ships.skills.costCxP")}
              </span>
            </div>
            <div class="planner-v__cost-row" data-hint={t("ships.skills.costRetrainHint")}>
              <span class="planner-v__cost-slot">{t("ships.skills.costRetrain")}</span>
              <span class="planner-v__cost-name">{usedPoints.value} × 100,000</span>
              <span class="planner-v__cost-price">
                {fmt(retrainCredits(usedPoints.value))} <em>{cr}</em>
              </span>
            </div>
          </div>

          <h4 class="planner-v__cost-head">{t("ships.skills.costFlags")}</h4>
          <div class="planner-v__cost-rows">
            <div class="planner-v__cost-row">
              <span class="planner-v__cost-slot">{props.build.signals.length}</span>
              <span class="planner-v__cost-name">{t("ships.skills.costFlagsNote")}</span>
              <span class="planner-v__cost-price">—</span>
            </div>
          </div>

          {pricesError.value ? (
            <p class="planner-v__cost-note">{t("ships.skills.costNoPrices")}</p>
          ) : null}
        </div>
      );
    }

    /** The row's UNPICKED default mount: the LAST column's first cell —
     *  the fully-researched config the WG default_profile numbers already
     *  describe (a null-safe read for degenerate single-cell chains). */
    function defaultModuleOf(row: UpgradeRow): UpgradeCell | null {
      return row.columns[row.columns.length - 1]?.[0] ?? null;
    }
    /** Effective selection of one slot row: the build's stored pick while
     *  that name still exists among the row's cells, else the default.
     *  A stale realm-switched name (cleared by the realm prune, defensive
     *  for builds arriving from persistence) degrades to the default
     *  silently — the panel never highlights a missing module. */
    function selectedModuleOf(row: UpgradeRow): UpgradeCell | null {
      const wanted = props.build.modules?.[row.role];
      if (wanted) {
        const hit = row.cells.find((cell) => cell.step.name === wanted);
        if (hit) return hit;
      }
      return defaultModuleOf(row);
    }
    /** Mount a module on the row's slot: the selection rides the build's
     *  modules map (role-keyed), and the 综合属性 panel recomputes off the
     *  same build object via its recomputeStats feed. */
    function selectModule(row: UpgradeRow, cell: UpgradeCell): void {
      setBuild({ modules: { ...props.build.modules, [row.role]: cell.step.name } });
    }

    function renderPartsCell(cell: UpgradeCell, row: UpgradeRow, geo: PartsRowGeometry) {
      const hullStock = row.role === "hull" && cell.column === 0;
      const credits = partsNumber(cell.step.credits);
      const creditHint =
        cell.step.credits == null
          ? t("ships.parts.creditsHint")
          : credits + " " + t("ships.skills.costCredits");
      // The glyph names the equipment KIND; the column letter rides the
      // corner chip (parallel variants of one column share it).
      const RoleIcon = PARTS_ROLE_ICONS[row.role] ?? Wrench;
      // Selection cursor: the mounted module of this row wears the primary
      // ring; every other tile stays a plain pressable option.
      const selected = selectedModuleOf(row)?.step.name === cell.step.name;
      return (
        <div
          class="planner-v__parts-cell"
          key={cell.step.name}
          data-module={cell.step.name}
          data-xp={cell.step.xp == null ? "" : String(cell.step.xp)}
          data-credits={cell.step.credits == null ? "" : String(cell.step.credits)}
          style={{
            left: geo.cellX(cell) + "px",
            top: geo.cellY(cell) + "px",
            width: PARTS_TILE + "px",
          }}
        >
          {/* A real <button> (not the wave-1 div): the tile IS the pick
              control for its slot, so keyboard/AT users get it for free.
              The wave-1 plate look is preserved by the SCSS button reset;
              the glyph/letter/caption stack below is untouched. */}
          <button
            type="button"
            class={["planner-v__parts-tile", selected ? "planner-v__parts-tile--active" : ""]}
            aria-pressed={selected}
            data-hint-card={partsModuleCard(cell, row)}
            data-hint-pos="top"
            onClick={() => selectModule(row, cell)}
          >
            <span class="planner-v__parts-letter">{cell.variant}</span>
            {/* h() not JSX: a Component-typed value is not a JSX element type. */}
            {h(RoleIcon, { size: 20, class: "planner-v__parts-icon" })}
            <span class="planner-v__parts-role">
              {hullStock ? t("ships.parts.stockHull") : partsRoleLabel(row.role)}
            </span>
          </button>
          {/* Researched tiles carry a two-line credits stack: the muted
              label names the currency, the number below it stays the bare
              value (an em dash while a realm's price catalog is missing). */}
          {cell.column > 0 ? (
            <span class="planner-v__parts-credits" data-hint={creditHint}>
              <span class="planner-v__parts-credits-label">
                {t("ships.parts.creditsNeeded")}
              </span>
              <span class="planner-v__parts-credits-value">{credits}</span>
            </span>
          ) : null}
        </div>
      );
    }

    /** Previous/next-tier mini card: nation flag + name + tier badge; a
     *  click asks the host to close this detail and open that ship. Next-tier
     *  cards additionally show the ship's port price below when the bundle
     *  knows it — a real number only, never a dash (an unknown price simply
     *  omits the line, e.g. every Lesta snapshot before its own capture). */
    function renderPartsShip(shipId: number, withPrice = false) {
      const tier = partsShipTier(shipId);
      const nation = partsShipNation(shipId);
      const card = (
        <button
          type="button"
          class="planner-v__parts-ship"
          onClick={() => emit("openShip", shipId)}
          data-hint-card={partsShipCard(shipId)}
          data-hint-pos="top"
        >
          {nation ? <NationFlag nation={nation} variant="flag" size="sm" /> : null}
          <span class="planner-v__parts-ship-name">{partsShipName(shipId)}</span>
          {tier != null ? (
            <span class="planner-v__parts-ship-tier">{tierToRoman(tier)}</span>
          ) : null}
        </button>
      );
      if (!withPrice) return card;
      const credits = researchOf(shipId, realm.value)?.credits;
      if (typeof credits !== "number" || credits <= 0) return card;
      return (
        <div class="planner-v__parts-ship-buy">
          {card}
          <span
            class="planner-v__parts-ship-price"
            data-hint={t("ships.parts.buyShipCreditsHint")}
          >
            <span class="planner-v__parts-credits-label">
              {t("ships.parts.creditsNeeded")}
            </span>
            <span class="planner-v__parts-credits-value">{partsNumber(credits)}</span>
          </span>
        </div>
      );
    }

    function renderPartsRow(row: UpgradeRow, rowIndex: number, panelModel: UpgradePanel) {
      const geo = partsRowGeometry(row);
      const stockCell = row.columns[0]?.[0] ?? null;
      const lastColumn = row.columns[row.columns.length - 1] ?? [];
      const anchorCell = lastColumn.find((cell) => cell.nextShips.length > 0) ?? lastColumn[0];
      // Only the FIRST row carries the previous-tier card on its left.
      const previous = rowIndex === 0 ? previousShip.value : null;
      const cardsH = row.nextShips.length * 36;
      const anchorY = anchorCell ? geo.cellY(anchorCell) + PARTS_TILE / 2 : 0;
      const stockY = stockCell ? geo.cellY(stockCell) + PARTS_TILE / 2 : 0;
      // Which of this row's next-tier cards carry a known port price: the
      // price paints below its card OUT of flow (see the price styles), so
      // a priced row reserves extra room under the stack, and a priced
      // card with another card under it widens the stack gap so its hang
      // clears that card. The predicate mirrors the render below exactly:
      // a card with no known price simply renders without one.
      const priced = (shipId: number): boolean => {
        const credits = researchOf(shipId, realm.value)?.credits;
        return typeof credits === "number" && credits > 0;
      };
      const anyPriced = row.nextShips.some((link) => priced(link.shipId));
      const pricedAboveCard = row.nextShips.some(
        (link, index) => index < row.nextShips.length - 1 && priced(link.shipId),
      );
      const rowH = Math.max(
        geo.trackH,
        row.nextShips.length > 0 ? anchorY + cardsH / 2 + (anyPriced ? 30 : 6) : 0,
        previous ? stockY + 18 : 0,
      );
      return (
        <div
          class="planner-v__parts-row"
          key={row.ucType}
          data-role={row.role}
          style={{ minHeight: rowH + "px" }}
        >
          <div class="planner-v__parts-gutter">
            {previous ? (
              <div class="planner-v__parts-prev" style={{ top: stockY + "px" }}>
                {renderPartsShip(previous.shipId)}
                <span
                  class="planner-v__parts-link planner-v__parts-link--prev"
                  data-hint-card={partsPrevLineCard(previous.shipId, panelModel.researchXp)}
                  data-hint-pos="top"
                />
              </div>
            ) : null}
          </div>

          <div
            class="planner-v__parts-track"
            style={{ width: geo.trackW + "px", height: geo.trackH + "px" }}
          >
            <svg class="planner-v__parts-edges" width={geo.trackW} height={geo.trackH}>
              {geo.edges.map((edge) => (
                <g key={edge.key}>
                  <path class="planner-v__parts-edge" d={edge.d} />
                  <path
                    class="planner-v__parts-edge-hit"
                    d={edge.d}
                    data-hint={partsEdgeHint(edge.xp)}
                    data-hint-pos="top"
                  />
                </g>
              ))}
            </svg>
            {row.cells.map((cell) => renderPartsCell(cell, row, geo))}
          </div>

          {row.nextShips.length > 0 ? (
            <div class="planner-v__parts-next" style={{ minHeight: rowH + "px" }}>
              <span
                class="planner-v__parts-link planner-v__parts-link--next"
                style={{ top: anchorY + "px" }}
                data-hint-card={partsNextLineCard(row.nextShips)}
                data-hint-pos="top"
              />
              <div
                class={[
                  "planner-v__parts-next-cards",
                  pricedAboveCard ? "planner-v__parts-next-cards--priced-stack" : "",
                ]}
                style={{ top: anchorY + "px" }}
              >
                {row.nextShips.map((link) => renderPartsShip(link.shipId, true))}
              </div>
            </div>
          ) : null}
        </div>
      );
    }

    /** Horizontal equipment research chain: one row per ucType slot, stock
     *  -> top left to right, credits under researched modules, XP on the
     *  connectors, next-tier cards after a row's last module and the
     *  previous-tier card on the first row's left. Every tile is a real
     *  button: exactly one module per slot mounts (the fully-researched
     *  top config by default) and the 综合属性 panel recomputes off the
     *  shared build object. */
    function renderParts() {
      const panelModel = upgradePanel.value;
      if (!panelModel) {
        return <p class="planner-v__empty">{t("ships.parts.empty")}</p>;
      }
      return (
        <div class="planner-v__parts">
          <p class="planner-v__note">{t("ships.parts.intro")}</p>
          {/* The equipment chain is wider than the pane at every breakpoint:
              hikari's HkScrollContainer owns the horizontal pan (theme.scss
              scroll policy); the row stack and its rhythm sit inside the
              viewport, the root keeps the framed surface. */}
          <HkScrollContainer class="planner-v__parts-body" axis="horizontal">
            <div class="planner-v__parts-rows">
              {panelModel.rows.map((row, index) => renderPartsRow(row, index, panelModel))}
            </div>
          </HkScrollContainer>
          <p class="planner-v__note planner-v__parts-placeholder">
            {t("ships.parts.placeholderNote")}
          </p>
        </div>
      );
    }

    function renderSection() {
      switch (section.value) {
        case "parts":
          return renderParts();
        case "captains":
          return renderCommanders();
        case "flags":
          return renderFlags();
        case "upgrades":
          return renderUpgrades();
        case "costs":
          return renderCosts();
        default:
          return renderSkills();
      }
    }

    return () => {
      const b = props.build;
      const hpPct = Math.round(b.healthPct * 100);
      return (
        <div class="planner-v">
          {/* ── Top bar: point counter + reset ── */}
          <div class="planner-v__bar">
            <span
              class={["planner-v__points", remaining.value < 0 ? "planner-v__points--over" : ""]}
            >
              {t("ships.skills.pointsUsed", { used: usedPoints.value, max: SKILL_BUDGET })}
            </span>
            <span class="planner-v__remaining">
              {remaining.value >= 0
                ? t("ships.skills.remaining", { n: remaining.value })
                : t("ships.skills.overBudget")}
            </span>
            {/* WG / Lesta server implementation — the SAME store state the
                tech tree and encyclopedia consume (ShipsView's switcher);
                skills, commanders and signals follow it from here too. */}
            <div class="planner-v__realm" data-hint={t("ships.skills.realmHint")}>
              <span class="planner-v__realm-label">{t("ships.skills.realm")}</span>
              <HkTabs
                variant="segmented"
                modelValue={shipsUi.treeRealm}
                onUpdate:modelValue={(v: string) => shipsUi.setTreeRealm(v as ShipsTreeRealm)}
                tabs={[
                  { key: "wg", label: "WG" },
                  { key: "lesta", label: "Lesta" },
                ]}
              />
            </div>
            <HkButton
              variant="ghost"
              size="sm"
              onClick={() =>
                setBuild({ skills: {}, signals: [], upgrades: {}, commander: null })
              }
            >
              <RotateCcw size={12} /> {t("ships.skills.reset")}
            </HkButton>
          </div>

          <div class="planner-v__body">
            {/* ── Left rail: section switcher ── */}
            <nav class="planner-v__rail">
              {RAIL.map((item) => (
                <button
                  type="button"
                  class={["planner-v__rail-btn", section.value === item.key ? "planner-v__rail-btn--active" : ""]}
                  key={item.key}
                  onClick={() => (section.value = item.key)}
                >
                  {item.icon ? (
                    <AssetImage
                      class="planner-v__rail-icon"
                      src={item.icon}
                      alt={t(`ships.skills.${item.labelKey}`)}
                      fallback={<span>{t(`ships.skills.${item.labelKey}`).charAt(0)}</span>}
                    />
                  ) : (
                    <span class="planner-v__rail-icon planner-v__rail-icon--glyph">
                      {h(item.glyph ?? Coins, { size: 18 })}
                    </span>
                  )}
                  <span class="planner-v__rail-label">{t(`ships.skills.${item.labelKey}`)}</span>
                </button>
              ))}
            </nav>

            {/* ── Center: active section ── */}
            <div class="planner-v__center">{renderSection()}</div>
            {/* Shared flags/upgrades hover card — teleports to the overlay
                root, so its DOM position here is irrelevant to placement. */}
            {renderTipCard()}

            {/* ── Right: combined stats + HP slider ── */}
            <aside class="planner-v__stats">
              <h4 class="planner-v__stats-title">{t("ships.skills.statsTitle")}</h4>
              <div class="planner-v__hp">
                <label class="planner-v__hp-label">
                  {t("ships.skills.health")}:
                  <strong>{hpPct}%</strong>
                </label>
                <HkSlider
                  min={1}
                  max={100}
                  step={1}
                  modelValue={hpPct}
                  onUpdate:modelValue={(v: number) => setBuild({ healthPct: v / 100 })}
                  ariaLabel={t("ships.skills.health")}
                />
              </div>
              <DataObserver ship={props.ship} build={b} gameparams={props.gameparams} realm={realm.value} />
            </aside>
          </div>
        </div>
      );
    };
  },
});

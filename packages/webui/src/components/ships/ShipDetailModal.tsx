import { computed, defineComponent, ref, Transition, watch } from "vue";
import { useRouter } from "vue-router";
import { Sparkles, Shield, Crosshair, Target, Plane, Gauge, Eye, LifeBuoy, HelpCircle, Radar, BatteryCharging } from "@lucide/vue";

import { HAlert, HkButton, HkMasonry, HkModal, HkPopupSelect, HkScrollContainer, HkTabs, useToast } from "@celestia-island/hikari";

import NationFlag from "@/components/base/NationFlag";
import ErrorCard from "@/components/base/ErrorCard";
import AppTag from "@/components/base/AppTag";
import GamePathSetupModal from "@/components/gamedetect/GamePathSetupModal";
import { useAccountStore } from "@/stores/account";
import { useEncyclopediaStore } from "@/stores/encyclopedia";
import { useLoadingTasksStore } from "@/stores/loadingTasks";
import { useShipStatsStore } from "@/stores/shipStats";
import { useRankedStore } from "@/stores/ranked";
import { useTrendsStore } from "@/stores/trends";
import { useUpdaterStore } from "@/stores/updater";
import { useShipsUiStore, type ShipsTreeRealm } from "@/stores/shipsUi";
import { branchFromPlayerRealm } from "@/utils/realms";
import { api, type ShipInfo } from "@/api";
import { useLanguage } from "@/i18n/useLanguage";
import { nationNameFromDb } from "@/features/holographic/modelLoader";
import { t } from "@/i18n";
import { isMobileApp } from "@/utils/platform";
import { winrateColor } from "@/utils/winrate";
import { buildShipSpecs, hasSwitchableMainBattery, type SpecGroup, type SpecRow } from "./shipSpecs";
import {
  buildShipVariantOptions,
  defaultVariantOf,
  selectedVariantOf,
  variantStageOf,
  type ShipVariantOption,
  type VariantGroup,
} from "./shipVariantSpecs";
import { aircraftNoticeSwitchKey, buildPlaneSpecs } from "./shipPlaneSpecs";
import { buildConsumableSlots, consumableHintCard, type ConsumableSlotGroup } from "./consumables";
import BuildPlanner from "./BuildPlanner";
import ShipMyStatsPanel from "./ShipMyStatsPanel";
import ServerTrendPanel from "./ServerTrendPanel";
import { emptyBuild, type PlannerBuild } from "./modifierPipeline";
import { resolveShipParts } from "./shipParts";
import ShipStage, { type FocusZone, type ArmorZone } from "./ShipStage";
import WeaponBar from "./WeaponBar";
import { shipRarity, RARITY_VARIANT } from "@/utils/shipRarity";
import { authoritativeEvent } from "@/utils/shipEventData";
import { eventLabel, eventTooltip } from "@/utils/shipEvents";
import { shipTypeBadgeShort } from "@/features/replay/shipLiveStats";
import { tierToRoman } from "@wowsp/holo";
import {
  buildPlaneOptionsFromSeed,
  buildPlaneOptionsFromSlice,
  squadronSeed,
  type PlaneModelOption,
} from "./shipSquadrons";
import "./ShipDetailModal.scss";

/**
 * Ship detail modal with tabs:
 *  - Specs: WG default_profile fields (HP / artillery / mobility / etc.)
 *  - My Stats: per-player per-ship stats + recent windows + trend line
 *  - Server Trend: wows-numbers server-wide averages + community trend
 *  - Captain Skills: skill planner + data observer (replaces 2D/3D preview)
 *
 * Open contexts differ: the encyclopedia opens on "specs" with the
 * holographic stage visible; water-table panels (`source: "water"`) open on
 * "my stats" with the stage collapsed (one click brings it back). The
 * accountId/realm props pin whose per-ship stats "My Stats" shows — the
 * lookup view passes the searched player, otherwise the bound account.
 */
export default defineComponent({
  name: "ShipDetailModal",
  props: {
    ship: { type: Object as () => ShipInfo | null, default: null },
    gameRoot: { type: String, default: "" },
    /** Where the modal was opened from — decides the default tab and whether
     *  the holographic stage starts expanded or collapsed. */
    source: {
      type: String as () => "encyclopedia" | "water",
      default: "encyclopedia",
    },
    /** Player whose per-ship stats the "My Stats" tab shows. Falls back to
     *  the bound account when omitted (encyclopedia context). */
    accountId: { type: Number as () => number | null, default: null },
    realm: { type: String as () => string | null, default: null },
    /** Which client's GameParams slice the specs render — the WG and
     *  Lesta clients share most ship ids while their data has diverged,
     *  so the hot bundle resolves a shared id per realm. Hosts with a
     *  branch context pass it (the ships view's WG/Lesta toggle);
     *  otherwise a Lesta-operated "ru" player realm implies Lesta and
     *  anything else follows the branch-realm toggle's stored value. */
    branchRealm: { type: String as () => ShipsTreeRealm | null, default: null },
  },
  emits: {
    close: () => true,
    /** The equipment chain asked for another ship — ShipsView closes this
     *  detail and reopens on the requested ship. */
    openShip: (_shipId: number) => true,
  },
  setup(props, { emit }) {
    const accounts = useAccountStore();
    const encyclopedia = useEncyclopediaStore();
    const shipStats = useShipStatsStore();
    const ranked = useRankedStore();
    const trends = useTrendsStore();
    const loadingTasks = useLoadingTasksStore();
    // Portable (便捷版) builds ship no 3D: the stage can never show the
    // airframe picker, so the aircraft hint is suppressed there.
    const updater = useUpdaterStore();
    const toast = useToast();
    const router = useRouter();
  /** Phone recovery jump: close the sheet first (the hikari back guard
   *  rewinds its pushed history entry as a deferred macrotask — a
   *  same-tick router.push races that rewind), then land on the resource
   *  downloads where the data / 3D packs live. */
  function goResources(): void {
    emit("close");
    setTimeout(() => void router.push("/resources"), 350);
  }
    // Phone app build: there is no local game install to point the armor
    // error's recovery action at (the game-path settings section and setup
    // modal are desktop-only surfaces) — the banner's second action routes
    // to the resources view's data-pack download instead (see the banner
    // below).
    const mobileApp = isMobileApp();

    const tab = ref<"specs" | "mystats" | "community" | "skill">("specs");

    /** Holographic stage collapsed (water-table opens hidden; the toggle in
     *  the stage's control row brings it back). */
    const stageHidden = ref(false);

    // ── Build-planner state (skills / commander / flags / upgrades / HP) ──
    const build = ref<PlannerBuild>(emptyBuild());

    // ── Holographic stage ─────────────────────────────────────────────────
    const stageRef = ref<
      | (InstanceType<typeof ShipStage> & { focusZone?: (zone: FocusZone, count?: number) => void })
      | null
    >(null);
    function onWeaponFocus(zone: FocusZone, count?: number) {
      stageRef.value?.focusZone?.(zone, count ?? 1);
    }

    /** Airframe the 3D stage currently shows ("hull" or a baked plane index).
     *  Mirrors the stage's internal selection through `update:modelSelection`;
     *  drives the aircraft-view hint and the spec cards below it. */
    const selectedModel = ref<string>("hull");

    /** View mode the stage is currently in (2D portrait vs 3D hologram).
     *  Mirrors `update:viewMode`; the hint's guidance line depends on it
     *  because the airframe dropdown only renders on the 3D stage. */
    const stageViewMode = ref<"2d" | "3d">("3d");

    // ── Armor tab: lazy GameParams ─────────────────────────────────────────
    const gameparams = ref<unknown>(null);
    const gpLoading = ref(false);
    const gpError = ref<string | null>(null);
    const gpFetched = ref(false);
    const showPathSetup = ref(false);
    /** Which realm's slice this lookup renders. The host's branch wins
     *  (the ships view's WG/Lesta toggle); a Lesta-operated "ru" player
     *  realm (water-table contexts) implies Lesta; anything else follows
     *  the stored branch-realm toggle. See utils/realms — the two clients
     *  share ship ids but their data has diverged. */
    const shipsUi = useShipsUiStore();
    const dataBranch = computed<ShipsTreeRealm>(() => {
      if (props.branchRealm) return props.branchRealm;
      // A known player realm decides (ru IS Lesta's cluster); the
      // encyclopedia hosts pass no realm — they follow the toggle.
      return props.realm ? branchFromPlayerRealm(props.realm) : shipsUi.treeRealm;
    });

    async function loadGameparams() {
      if (gpFetched.value || !props.ship) return;
      gpLoading.value = true;
      gpError.value = null;
      const taskId = loadingTasks.begin(t("ships.detail.gameparamsLoading"));
      // First load per ship unpacks GameParams.data from the install (a few
      // seconds even on release builds) — keep the loading chip up long
      // enough to cover it; the finally block dismisses it on completion.
      const timer = setTimeout(() => loadingTasks.end(taskId), 90_000);
      // Guard the switch-ships-while-loading race: if the user moves to
      // another ship while this fetch is in flight, the watch already reset
      // the state — a late resolve for the OLD ship must not clobber the
      // new ship's gameparams (armor tab, WeaponBar, AA spec rows).
      const requestedId = props.ship.shipId;
      try {
        const gp = await api.getShipGameparams(requestedId, props.gameRoot, dataBranch.value);
        if (props.ship?.shipId === requestedId) gameparams.value = gp;
      } catch (e) {
        const msg = (e as Error).message || String(e);
        if (props.ship?.shipId === requestedId) gpError.value = msg;
        toast.error(`${t("ships.detail.gameparamsErrorTip")}\n${msg}`);
      } finally {
        clearTimeout(timer);
        gpLoading.value = false;
        gpFetched.value = true;
        loadingTasks.end(taskId);
      }
    }

    function retryGameparams() {
      gpFetched.value = false;
      gpError.value = null;
      void loadGameparams();
    }

    // When the game root changes (user picked a path in the setup modal or
    // the process watcher synthesized one), automatically re-run a failed
    // armor load — no extra click needed.
    watch(
      () => props.gameRoot,
      (root, prev) => {
        if (root && prev !== root && gpError.value && !gpLoading.value) {
          retryGameparams();
        }
      },
    );

    // ── My Stats tab: lazy player ship stats + trend ──────────────────────
    const myStatsLoaded = ref(false);

    /** Whose stats the My Stats tab shows: the explicit player context
     *  (water-table opens pass the viewed player) or the bound account. */
    const playerCtx = computed(() => {
      if (props.accountId != null && props.realm) {
        return { accountId: props.accountId, realm: props.realm };
      }
      return accounts.activeAccount
        ? { accountId: accounts.activeAccount.accountId, realm: accounts.activeAccount.realm }
        : null;
    });

    async function loadMyStats() {
      if (myStatsLoaded.value) return;
      const acc = playerCtx.value;
      if (!acc || !props.ship) return;
      myStatsLoaded.value = true;
      void shipStats.load(acc.accountId, acc.realm).catch(() => {});
      void ranked.load(acc.accountId, acc.realm).catch(() => {});
      void trends.loadPlayer(acc.accountId, acc.realm).catch(() => {});
    }

    watch(
      () => props.ship,
      (s) => {
        // Water-table opens land straight on My Stats with the hologram
        // collapsed; encyclopedia opens keep the specs-first full stage.
        // Closing (ship → null) must NOT run this reset: the leave
        // animation is still folding the old content, and re-seating the
        // tab/stage mid-fold blanks what the user is looking at. Every
        // meaningful open re-runs the reset anyway.
        if (!s) return;
        const water = props.source === "water";
        tab.value = water ? "mystats" : "specs";
        stageHidden.value = water;
        gameparams.value = null;
        gpFetched.value = false;
        gpError.value = null;
        myStatsLoaded.value = false;
        build.value = emptyBuild();
        // The stage resets to the hull on a ship switch; mirror it here so
        // the spec cards never linger on the previous ship's airframe.
        selectedModel.value = "hull";
        void loadGameparams();
        void trends.loadCommunity(s.shipId);
        if (water) void loadMyStats();
      },
      { immediate: true },
    );

    function selectTab(name: typeof tab.value) {
      tab.value = name;
      if (name === "mystats") void loadMyStats();
    }

    /** A next/previous-tier card in the 装备选择 panel resolved another
     *  ship: validate the id against the realm-aware encyclopedia list (the
     *  panel only ever links research neighbours of the current branch) and
     *  forward it upward — ShipsView owns the close + reopen. */
    function openShipFromPlanner(shipId: number) {
      if (shipId === props.ship?.shipId) return;
      const known =
        encyclopedia.ships.some((entry) => entry.shipId === shipId) ||
        encyclopedia.byId.has(shipId);
      if (!known) return;
      emit("openShip", shipId);
    }

    const open = computed(() => props.ship !== null);

    // ── Leave-animation snapshot ─────────────────────────────────────────
    // Views null the ship prop on the close edge (the `close` emit), so the
    // live prop goes empty while the modal is still folding out. Render
    // against the last non-null ship so the exit animation frames the real
    // content instead of a blank shell — belt-and-braces on top of hikari's
    // modal content hold (same discipline as shittim-chest's log windows,
    // which never clear their payload on the close arm).
    const heldShip = ref<ShipInfo | null>(null);
    watch(
      () => props.ship,
      (s) => {
        if (s) heldShip.value = s;
      },
      { immediate: true },
    );
    const viewShip = computed(() => props.ship ?? heldShip.value);

    const myShipStats = computed(() => {
      const acc = playerCtx.value;
      const ship = viewShip.value;
      if (!acc || !ship) return null;
      return shipStats.getShip(acc.accountId, acc.realm, ship.shipId);
    });

    /** Player-side numbers feeding the server-trend comparison table. */
    const serverCompare = computed(() => {
      const s = myShipStats.value;
      if (!s || s.battles <= 0) return null;
      return {
        winrate: s.winrate,
        avgDamage: s.avgDamage,
        avgFrags: s.frags / Math.max(1, s.battles),
      };
    });

    const relevantPatches = computed(() => {
      const ship = viewShip.value;
      if (!ship || !trends.playerTrend) return [];
      return trends.playerTrend.patches.filter((p) => p.shipIds.includes(ship.shipId));
    });

    const dp = computed(() => (viewShip.value?.defaultProfile ?? {}) as Record<string, unknown>);

    // ── Armor overlay data (from GameParams, passed to ShipStage) ──────────
    const armorZones = computed<ArmorZone[]>(() => {
      const gp = gameparams.value as Record<string, unknown> | null;
      if (!gp) return [];
      try {
        function num(v: unknown): number | undefined {
          if (v == null) return undefined;
          const n = typeof v === "number" ? v : Number(v);
          return Number.isFinite(n) && n > 0 ? n : undefined;
        }
        function segThickness(seg: unknown): number | undefined {
          if (seg == null) return undefined;
          if (typeof seg === "number") return seg > 0 ? seg : undefined;
          if (typeof seg === "object") {
            const o = seg as Record<string, unknown>;
            return num(o.max) ?? num(o.min) ?? num(o.fore) ?? num(o.aft);
          }
          return undefined;
        }
        // Probe several possible GameParams layouts (varies by unpacker).
        const armor = (gp.ShipArmor ?? gp.Armor ?? gp.HullArmor ?? {}) as Record<string, unknown>;
        const gpHull = resolveShipParts(gp, "stock").hull as Record<string, unknown> | null;
        const citadel = (armor.Citadel ?? gp.Citadel ?? gpHull?.Citadel) as Record<string, unknown> | undefined;
        const zones: ArmorZone[] = [];
        const add = (name: string, mm: number | undefined) => {
          if (mm != null && mm > 0) zones.push({ name, thickness: mm });
        };
        add("citadel", segThickness(citadel)
          ?? segThickness(armor?.MainBelt ?? armor?.Belt)
          ?? segThickness(gp?.mainBelt));
        add("casemate", segThickness(armor?.Casemate ?? armor?.CasemateArmor));
        add("deck", segThickness(armor?.Deck ?? armor?.DeckArmor));
        const extT = segThickness(armor?.Bow ?? armor?.Extremities ?? armor?.Ends);
        add("bow", extT);
        add("stern", extT);
        add("mainBelt", segThickness(armor?.MainBelt ?? armor?.Belt ?? armor?.WaterlineBelt)
          ?? segThickness(gp?.mainBelt));
        // Torpedo belt — reduction % converted to a representative value.
        const tb = (armor?.TorpedoBelt ?? armor?.TorpedoProtection) as Record<string,unknown> | undefined;
        if (tb?.factor != null) add("torpedoBelt", Math.round((1 - Number(tb.factor)) * 100));
        // Fallback: read the flat per-part armour dict (stock hull.armor).
        // Use DISTINCT sorted thicknesses for zone assignment so each
        // zone gets a visibly different colour.
        if (zones.length === 0) {
          const hull = (gpHull ?? {}) as Record<string, unknown>;
          const dict = (hull.armor ?? hull.Armor ?? null) as Record<string, number> | null;
          if (dict) {
            const vals = [...new Set(Object.values(dict).filter((v: number) => v > 0))]
              .sort((a: number, b: number) => b - a);
            if (vals.length > 0) {
              add("citadel", vals[0]);
              if (vals.length > 1) add("mainBelt", vals[1]);
              if (vals.length > 2) add("deck", vals[2]);
              if (vals.length > 3) add("casemate", vals[3]);
              if (vals.length > 4) add("bow", vals[Math.min(4, vals.length - 1)]);
              if (vals.length > 5) add("stern", vals[Math.min(5, vals.length - 1)]);
              if (vals.length > 6) add("torpedoBelt", vals[Math.min(6, vals.length - 1)]);
            }
          }
        }
        return zones;
      } catch {
        return [];
      }
    });

    // ── Waterline from GameParams (optional, falls back to geometry) ──────
    const waterlineDraft = computed<number | null>(() => {
      const gp = gameparams.value as Record<string, unknown> | null;
      if (!gp) return null;
      function num(v: unknown): number | null {
        if (v == null) return null;
        const n = typeof v === "number" ? v : Number(v);
        return Number.isFinite(n) && n > 0 ? n : null;
      }
      const hull = (resolveShipParts(gp, "stock").hull ?? {}) as Record<string, unknown>;
      return num(hull.draft) ?? num(hull.maxDraft) ?? num(hull.Draft) ?? num(hull.MaxDraft) ?? null;
    });

    // ── Baked plane models carried by this ship (carriers & hybrids) ──────
    // The picker + the aircraft-view hint used to wait for the ship's
    // GameParams slice here — on desktop that slice unpacks from the install
    // on first use (a multi-second VFS mount + pickle decode per uncached
    // ship), so both surfaces popped in late on every carrier opened for the
    // first time. While the slice loads, the committed squadron seed
    // (data/ship_squadrons.json, baked by extract_ship_squadrons.py through
    // the same top-level planes scan) answers instead, so both surfaces are
    // there the moment the modal opens; the live slice then re-runs the
    // shared labelling pipeline on fresher data and replaces it. Ships the
    // seed does not cover keep the old slice-driven behaviour.
    //
    // Ships with embarked squadrons embed one top-level entry per squadron,
    // shaped `{ planes: ["PAAB002_Grumman_TBF", …] }` — the entity name's
    // index prefix ("PAAB002") is exactly the baked GLB stem under
    // models/planes/. Several squadrons can field the same airframe, so
    // dedupe by index. (Hybrid battleships like Kearsarge field planes too —
    // data-driven, so they get the picker for free.)
    const planeModels = computed<PlaneModelOption[]>(() => {
      const ship = viewShip.value;
      if (!ship) return [];
      const gp = gameparams.value as Record<string, unknown> | null;
      if (gp) return buildPlaneOptionsFromSlice(gp);
      const seed = squadronSeed(ship.shipId);
      return seed ? buildPlaneOptionsFromSeed(seed) : [];
    });

    /** The staged airframe, or null while the hull is shown. */
    const selectedPlane = computed<PlaneModelOption | null>(
      () => planeModels.value.find((p) => p.index === selectedModel.value) ?? null,
    );

    /** Base-sentence i18n keys for the aircraft hint, chosen by tab. Only the
     *  Specifications tab shows the spec cards the long sentence names; My
     *  Stats / Community keep the 3D stage mounted but render stats panels,
     *  so they use the short "now viewing" copy. The guidance line below is
     *  tab-independent. */
    const aircraftNoticeBaseKeys = computed(() =>
      tab.value === "specs"
        ? {
            hull: "ships.detail.aircraftNotice.hull",
            plane: "ships.detail.aircraftNotice.plane",
          }
        : {
            hull: "ships.detail.aircraftNotice.hullShort",
            plane: "ships.detail.aircraftNotice.planeShort",
          },
    );

    function nationLabel(code: string): string {
      // Follows the 素材翻译 setting (国服 → X-系 names), UI i18n fallback.
      return (
        nationNameFromDb(code, useLanguage().dataLanguage.value) ??
        (t(`ships.nation.${code}`, {}) || code)
      );
    }
    function typeLabel(code: string): string {
      return t(`ships.type.${code}`, {}) || code;
    }

    const rarity = computed(() => {
      const ship = viewShip.value;
      return ship ? shipRarity(ship) : "common";
    });
    // Event ships: the rarity slot shows the event tag ("活动·<official
    // name>") instead of a band label, with the first-appearance as the
    // tooltip.
    const eventId = computed(() => {
      const ship = viewShip.value;
      return ship ? authoritativeEvent(ship.shipId) : null;
    });
    const typeShort = computed(() => {
      const ship = viewShip.value;
      // The CA/CL split reads the SAME realm the panel's numbers render:
      // PRSC990 guns read 220 mm on WG vs 180 mm on Lesta (both over the
      // 155 mm heavy-cruiser boundary, so the badge stays CA on both).
      return ship
        ? shipTypeBadgeShort(ship.type, ship.shipId, dataBranch.value)
        : "?";
    });

    return () => (
      <HkModal
        modelValue={open.value}
        onUpdate:modelValue={(v: boolean) => !v && emit("close")}
        title={viewShip.value ? `${tierToRoman(viewShip.value.tier)} ${useEncyclopediaStore().shipDisplayName(viewShip.value)}` : t("ships.detail.title")}
        width="80vw"
      >
        {!viewShip.value ? null : (
          <div class="ship-detail">
            {/* holographic stage: shown for all tabs except skill (where the
                build planner replaces it). Water-table opens start with the
                stage collapsed — only its control row (3D/2D + visibility
                toggle) remains, everything else is truly unmounted. */}
            {tab.value !== "skill" ? (
              <>
                <ShipStage
                  ref={stageRef}
                  ship={viewShip.value}
                  armorZones={armorZones.value}
                  waterlineDraft={waterlineDraft.value}
                  planeModels={planeModels.value}
                  hidden={stageHidden.value}
                  onUpdate:hidden={(v: boolean) => (stageHidden.value = v)}
                  onUpdate:modelSelection={(v: string) => (selectedModel.value = v)}
                  onUpdate:viewMode={(v: "2d" | "3d") => (stageViewMode.value = v)}
                />
                {!stageHidden.value ? (
                  <WeaponBar gameparams={gameparams.value as Record<string, unknown> | null} onFocus={onWeaponFocus} />
                ) : null}
              </>
            ) : null}

            {/* identity header */}
            <div class="ship-detail__id">
              <AppTag tone="primary">{tierToRoman(viewShip.value.tier)}</AppTag>
              <AppTag tone="primary">{typeLabel(viewShip.value.type)} ({typeShort.value})</AppTag>
              {/* Nation reads as one more identity tag: the flag + label sit
                  inside the same pill chrome as the tier / type chips. */}
              <AppTag tone="primary">
                <NationFlag
                  nation={viewShip.value.nation}
                  label={nationLabel(viewShip.value.nation)}
                  variant="flag"
                  size="sm"
                  aria-hidden="true"
                />
                {nationLabel(viewShip.value.nation)}
              </AppTag>
              {eventId.value ? (
                <AppTag tone="event" data-hint={eventTooltip(eventId.value)}>
                  {eventLabel(eventId.value)}
                </AppTag>
              ) : (
                <AppTag tone={RARITY_VARIANT[rarity.value]}>
                  {t(`ships.rarity.${rarity.value}`)}
                </AppTag>
              )}
            </div>

            {viewShip.value.description ? (
              <p class="ship-detail__desc">{viewShip.value.description}</p>
            ) : null}

            {/* Aircraft-view hint (standard hikari alert): every carrier /
                hybrid says which model the spec cards below describe, plus a
                guidance line naming the control that actually switches it.
                The base sentence is per-tab: only the Specifications tab
                shows the spec cards the long sentence names — My Stats /
                Community render stats panels (the stage stays mounted) and
                use the short "now viewing" copy. The airframe dropdown only
                exists on an EXPANDED 3D stage, so a collapsed stage / 2D
                portrait gets expand / switch-back wording instead. Portable
                builds ship no 3D — there is no aircraft view at all, hence no
                hint; the condition also waits for init()'s is_portable probe
                (portableResolved) so the hint cannot flash before we know
                whether a 3D stage can exist. The Skill tab unmounts the stage
                entirely (no aircraft view, no dropdown), so the hint is gated
                off there too. Ships without embarked squadrons keep the old
                layout. HAlert requires `message`, but the two-line body below
                uses the default slot (which HAlert renders over the prop), so
                it stays empty. */}
            {planeModels.value.length > 0 && updater.portableResolved && !updater.portable && tab.value !== "skill" ? (
              <div class="ship-detail__aircraft-notice">
                <HAlert
                  variant="info"
                  size="sm"
                  title={t("ships.detail.aircraftNotice.title")}
                  message=""
                >
                  <span>
                    {selectedPlane.value
                      ? t(aircraftNoticeBaseKeys.value.plane, { name: selectedPlane.value.label })
                      : t(aircraftNoticeBaseKeys.value.hull)}
                  </span>
                  <span class="ship-detail__aircraft-notice-switch">
                    {t(aircraftNoticeSwitchKey(stageHidden.value, stageViewMode.value))}
                  </span>
                </HAlert>
              </div>
            ) : null}

            {/* Armor-data failure: the standard inline error card (retry
                re-runs the load) plus the SECOND recovery path the card
                cannot seat — the game-path setup modal (desktop app: pick a
                local install) or, on the phone app where no local install
                exists, the resources view's data-pack download. */}
            {gpError.value ? (
              <>
                {/* The card carries the phone's primary recovery — jump to
                    the resource downloads (data pack + 3D pack live there);
                    desktop keeps the game-path setup path. */}
                <ErrorCard
                  error={gpError.value}
                  retry={retryGameparams}
                  actionLabel={mobileApp ? t("ships.detail.gameparamsResourcesAction") : ""}
                  onAction={mobileApp ? goResources : undefined}
                />
                {!mobileApp ? (
                  <div class="ship-detail__gp-recovery">
                    <HkButton size="sm" onClick={() => (showPathSetup.value = true)}>
                      {t("common.gamePath.setAction")}
                    </HkButton>
                  </div>
                ) : null}
              </>
            ) : null}

            {/* tab bar — hikari pill tab strip */}
            <HkTabs
              variant="pill"
              modelValue={tab.value}
              onUpdate:modelValue={(v: string) => selectTab(v as typeof tab.value)}
              tabs={(["specs", "mystats", "community", "skill"] as const).map((name) => ({
                key: name,
                label: t(`ships.detail.tab${name === "specs" ? "Specs" : name === "mystats" ? "MyStats" : name === "community" ? "Community" : "Skill"}`),
              }))}
            />

            {/* tab content */}
            <div class="ship-detail__body">
              <Transition name="s-fade-slide" mode="out-in">
                {tab.value === "specs" ? (
                  <div key="specs"><SpecsPanel profile={dp.value} nation={viewShip.value.nation} gameparams={gameparams.value as Record<string, unknown> | null} plane={selectedPlane.value} /></div>
                ) : tab.value === "mystats" ? (
                <div class="ship-detail__mystats" key="mystats">
                  <ShipMyStatsPanel
                    stats={myShipStats.value}
                    accountId={playerCtx.value?.accountId ?? null}
                    realm={playerCtx.value?.realm ?? null}
                    loading={shipStats.loading}
                  />

                  {/* A single version bucket is no trend — hide the chart
                      until there are at least two versions to compare. */}
                  {trends.playerTrend && trends.playerTrend.buckets.length > 1 ? (
                    <div class="ship-detail__trend">
                      <h4>{t("trend.winrateOverTime")}</h4>
                      <TrendBars
                        buckets={trends.playerTrend.buckets}
                        patches={relevantPatches.value}
                      />
                    </div>
                  ) : null}
                </div>
              ) : tab.value === "community" ? (
                <div class="ship-detail__community" key="community">
                  <ServerTrendPanel shipId={viewShip.value.shipId} compare={serverCompare.value} />
                  {trends.communityTrend?.available &&
                  trends.communityTrend.buckets.length > 1 ? (
                    <div class="ship-detail__trend">
                      <h4>{t("trend.winrateOverTime")}</h4>
                      <TrendBars buckets={trends.communityTrend.buckets} patches={[]} />
                    </div>
                  ) : null}
                </div>
              ) : (
                <div class="ship-detail__skill" key="skill">
                  <BuildPlanner
                    ship={viewShip.value}
                    build={build.value}
                    gameRoot={props.gameRoot}
                    gameparams={gameparams.value as Record<string, unknown> | null}
                    onUpdate:build={(b: PlannerBuild) => (build.value = b)}
                    onOpenShip={(shipId: number) => openShipFromPlanner(shipId)}
                  />
                </div>
              )}
              </Transition>
            </div>
          </div>
        )}

        {/* Nested game-path setup (opened from the armor-error banner) —
            desktop app only: the phone build has no local install to pick,
            and its banner action routes to the resource downloads. */}
        {!mobileApp ? (
          <GamePathSetupModal
            modelValue={showPathSetup.value}
            onUpdate:modelValue={(v: boolean) => (showPathSetup.value = v)}
          />
        ) : null}
      </HkModal>
    );
  },
});

/** Player-friendly specs panel. */
const SpecsPanel = defineComponent({
  name: "SpecsPanel",
  props: {
    profile: { type: Object as () => Record<string, unknown> | null, default: null },
    nation: { type: String, default: undefined },
    /** Raw GameParams entry (lazy-fetched by the modal) — feeds the
     *  per-band AA rows the WG profile cannot provide. */
    gameparams: { type: Object as () => Record<string, unknown> | null, default: null },
    /** Airframe currently staged on the 3D panel (null = the ship hull).
     *  Swaps the spec tree to that airframe's params; the hull view keeps the
     *  ship profile/GameParams path untouched. */
    plane: { type: Object as () => PlaneModelOption | null, default: null },
  },
  setup(props) {
    const toast = useToast();
    /** Alternate-firing mode: the game has ONE mode per turret (not one per
     *  shell type), so every shell section of the main battery shares this
     *  state and its toggle stays in sync. Resets to off whenever the modal
     *  switches ships or the gameparams slice changes. */
    const altFire = ref(false);
    watch(
      () => props.profile,
      () => {
        altFire.value = false;
      },
    );
    watch(
      () => props.gameparams,
      (gp) => {
        if (!gp || !hasSwitchableMainBattery(gp)) altFire.value = false;
      },
    );
    // ── Per-group module variants (规格参数 dropdowns) ────────────────────
    // Each spec group that maps to a ShipUpgradeInfo chain (survivability /
    // artillery / torpedoes / antiAir / concealment) offers a compact
    // HkPopupSelect listing that chain's stock → top options; picking one
    // re-derives the GROUP's rows from the variant's own slice components
    // (see shipSpecs' variants option). The chain END (top module) is the
    // default and renders the WG-profile numbers exactly as before, so the
    // panel only changes when the user explicitly picks a non-default
    // variant. Selections reset with the slice (ship switch / unpack).
    const variantOptions = computed(() => buildShipVariantOptions(props.gameparams));
    const variantSel = ref<Partial<Record<VariantGroup, string>>>({});
    watch(
      () => props.gameparams,
      () => {
        variantSel.value = {};
      },
    );
    /** Non-default selections only (group → chain option); the default
     *  keeps the profile rendering, so nothing else changes here. */
    const selectedVariants = computed(() => {
      const out: Partial<Record<VariantGroup, ShipVariantOption>> = {};
      for (const [group, list] of Object.entries(variantOptions.value)) {
        const opt = selectedVariantOf(list, variantSel.value[group as VariantGroup]);
        if (opt) out[group as VariantGroup] = opt;
      }
      return out;
    });
    const groups = computed(() =>
      props.plane
        ? buildPlaneSpecs(props.plane.index)
        : buildShipSpecs(props.profile, props.nation, props.gameparams, {
            altFire: altFire.value,
            variants: Object.keys(selectedVariants.value).length ? selectedVariants.value : undefined,
          }),
    );
    // Consumable slot groups join the unpacked GameParams (slot layout) with
    // the baked entity dictionary; names follow the 素材翻译 data language.
    // Battle consumables are the hull's slots, not aircraft data — an
    // airframe view hides the card entirely.
    const dataLanguage = useLanguage().dataLanguage;
    const consumables = computed(() =>
      props.plane ? [] : buildConsumableSlots(props.gameparams, dataLanguage.value),
    );
    /** One card stream for the masonry: spec groups in build order, then the
     *  consumables card. HkMasonry packs these by measured height (see the
     *  component contract) — the shortest column receives the next card, so
     *  every column reads as one contiguous stack and an in-place content
     *  change (the alternate-firing toggle) re-packs whole cards instead of
     *  fragmenting them the way the old CSS-multicol layout did. */
    type PanelCard =
      | { key: string; kind: "group"; group: SpecGroup }
      | { key: "consumables"; kind: "consumables" };
    const panelItems = computed<PanelCard[]>(() => {
      const list: PanelCard[] = groups.value.map((g) => ({ key: g.group, kind: "group", group: g }));
      if (consumables.value.length > 0) list.push({ key: "consumables", kind: "consumables" });
      return list;
    });
    const iconFor = (name: string) => {
      switch (name) {
        case "Shield": return Shield;
        case "Crosshair": return Crosshair;
        case "Target": return Target;
        case "Plane": return Plane;
        case "Gauge": return Gauge;
        case "Eye": return Eye;
        case "Radar": return Radar;
        case "BatteryCharging": return BatteryCharging;
        default: return Shield;
      }
    };
    function copy(val: string) {
      navigator.clipboard.writeText(val).then(() => toast.info(t("ships.copied")), () => {});
    }
    return () => {
      if (groups.value.length === 0 && consumables.value.length === 0) {
        // No baked spec data for this airframe — say so instead of showing
        // the hull's "no ship specs" wording.
        return (
          <p class="ship-detail__empty">
            {t(props.plane ? "ships.detail.noPlaneSpecs" : "ships.detail.noSpecs")}
          </p>
        );
      }
      // One label/value row — shared by group-level rows and section rows.
      // The ns argument namespaces the key per section: the same row key
      // (torpDamage) legitimately appears in two torpedo-type sections and
      // Vue needs unique sibling keys inside the one dl.
      const renderRow = (row: SpecRow, ns = "") => (
        <div class="specs-group__row" key={ns + row.key}>
          <dt class="specs-group__label">
            {t(`ships.spec.${row.key}`)}
            {row.hint ? (
              <span class="specs-group__hint" data-hint={t(`ships.spec.${row.hint}`)}>
                <HelpCircle size={11} />
              </span>
            ) : null}
          </dt>
          <dd
            class="specs-group__value"
            data-hint={t("common.clickToCopy")}
            onClick={() => copy(String(row.value))}
          >
            <span class="specs-group__value-text">{row.value}</span>
            {row.delta ? (
              <span
                class={{
                  "specs-group__delta": true,
                  "is-better": row.delta.better,
                  "is-worse": !row.delta.better,
                }}
                data-hint={t("ships.spec.deltaHint")}
              >{row.delta.text}</span>
            ) : null}
          </dd>
        </div>
      );
      const renderGroup = (g: SpecGroup) => {
        const Icon = iconFor(g.icon);
        const sections = g.sections ?? [];
        // The group's module-variant dropdown (hikari's compact select):
        // chain options stock → top, the chain end being the default —
        // picking a non-default re-derives this group's rows (see
        // selectedVariants). Groups whose chain has one entry render no
        // dropdown, and groups without a variant mapping (consumables;
        // mobility, whose engine data has no honest per-variant spec
        // rows) keep the plain header.
        const groupOptions = variantOptions.value[g.group as VariantGroup];
        const variantSelect =
          groupOptions && groupOptions.length >= 2 ? (
            <HkPopupSelect
              class="specs-group__variant"
              size="sm"
              hideLabel
              label={t("ships.spec.variantOptionAria")}
              modelValue={
                variantSel.value[g.group as VariantGroup] ??
                defaultVariantOf(groupOptions)?.name ??
                ""
              }
              onUpdate:modelValue={(v: string) => {
                variantSel.value = { ...variantSel.value, [g.group as VariantGroup]: v };
              }}
              options={groupOptions.map((o: ShipVariantOption) => ({
                value: o.name,
                label: t("ships.parts.role." + o.role) + " " + o.variant,
                // The list row's tag: where this module sits in its stock →
                // top chain (初始 / 进阶 / 完全体 per locale), replacing the
                // raw GameParams entry name — players classify by stage,
                // not by internal module keys.
                description: t("ships.spec.variantStage." + variantStageOf(groupOptions, o)),
              }))}
            />
          ) : null;
        return (
          <section class="specs-group">
            <header class="specs-group__head">
              <Icon size={14} />
              <h5 class="specs-group__title">{t(`ships.spec.group.${g.group}`)}</h5>
              {variantSelect}
            </header>
            <dl class="specs-group__rows">
              {g.rows.map((row) => renderRow(row))}
              {sections.map((sec, i) => (
                <>
                  {/* Sub-groups (shell types, torpedo types) divide with
                      an internal separator line; the first one only
                      needs it when group-level rows sit above it. */}
                  {i > 0 || g.rows.length > 0 ? (
                    <div class="specs-group__divider" aria-hidden="true" />
                  ) : null}
                  <div class="specs-group__section" key={sec.labelKey + (sec.suffix ?? "")}>
                    <div class="specs-group__section-head">
                      <span class="specs-group__section-label">
                        {t(`ships.spec.${sec.labelKey}`)}
                        {sec.suffix ?? ""}
                        {sec.hintKey ? (
                          <span class="specs-group__hint" data-hint={t(`ships.spec.${sec.hintKey}`)}>
                            <HelpCircle size={11} />
                          </span>
                        ) : null}
                      </span>
                      {sec.altFire ? (
                        <label class="specs-alt" data-hint={t("ships.spec.altFireHint")}>
                          <span class="specs-alt__text">{t("ships.spec.altFire")}</span>
                          <input
                            class="specs-alt__input"
                            type="checkbox"
                            checked={altFire.value}
                            aria-label={t("ships.spec.altFireHint")}
                            onChange={(e: Event) => {
                              altFire.value = (e.target as HTMLInputElement).checked;
                            }}
                          />
                          <span class="specs-alt__track" aria-hidden="true">
                            <span class="specs-alt__thumb" />
                          </span>
                        </label>
                      ) : null}
                    </div>
                    {sec.rows.map((row) => renderRow(row, sec.labelKey + ":"))}
                  </div>
                </>
              ))}
            </dl>
          </section>
        );
      };
      return (
        <HkMasonry
          class="specs-panel"
          items={panelItems.value}
          itemKeyOf={(card: unknown) => (card as PanelCard).key}
          columnMinWidth={220}
        >
          {{
            card: ({ item }: { item: PanelCard }) =>
              item.kind === "consumables" ? (
                <ConsumablesCard groups={consumables.value} />
              ) : (
                renderGroup(item.group)
              ),
          }}
        </HkMasonry>
      );
    };
  },
});



/** The specs tab's consumables card: one row per battle slot — the slot's
 *  default key on the left, the mountable consumable(s) as name + count
 *  chips on the right. Same-slot alternatives are wrapped in a rounded
 *  bracket (the key centers on it) to read as "one of these"; every entry
 *  carries a structured hover card (icon, charges, duration/cooldown and
 *  the in-game description). */
const ConsumablesCard = defineComponent({
  name: "ConsumablesCard",
  props: {
    groups: { type: Array as () => ConsumableSlotGroup[], required: true },
  },
  setup(props) {
    return () => (
      <section class="specs-group specs-consum">
        <header class="specs-group__head">
          <LifeBuoy size={14} />
          <h5 class="specs-group__title">{t("ships.spec.group.consumables")}</h5>
        </header>
        <div class="specs-consum__rows">
          {props.groups.map((g) => (
            <div class="specs-consum__group" key={g.slot}>
              <div class="specs-consum__lead">
                {g.key ? (
                  <span
                    class="specs-consum__key"
                    data-hint={t("ships.spec.consumables.slotLabel", { n: g.slot + 1 })}
                  >
                    {g.key}
                  </span>
                ) : null}
                <span
                  class={{ "specs-consum__brace": true, "is-hidden": g.entries.length < 2 }}
                  aria-hidden="true"
                />
              </div>
              <div class="specs-consum__entries">
                {g.entries.map((e) => (
                  <div
                    class="specs-consum__entry"
                    key={`${e.entity}:${e.variant}`}
                    data-hint-card={JSON.stringify(consumableHintCard(e, g))}
                  >
                    <span class={`specs-consum__name is-${e.tone}`}>{e.name}</span>
                    <span class="specs-consum__count">
                      {e.charges < 0
                        ? t("ships.spec.consumables.unlimited")
                        : `× ${e.charges}`}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        <p class="specs-consum__note">{t("ships.spec.consumables.keysHint")}</p>
      </section>
    );
  },
});

const TrendBars = defineComponent({
  name: "TrendBars",
  props: {
    buckets: { type: Array as () => Array<{ version: string; winrateAvg: number; avgDamage: number; snapshotCount: number }>, required: true },
    patches: { type: Array as () => Array<{ version: string; summary: string }>, default: () => [] },
  },
  setup(props) {
    return () => {
      if (props.buckets.length === 0) {
        return <p class="trend-bars__empty">{t("trend.noSnapshots")}</p>;
      }
      const maxWr = Math.max(...props.buckets.map((b) => b.winrateAvg), 60);
      const minWr = Math.min(...props.buckets.map((b) => b.winrateAvg), 40);
      const range = Math.max(maxWr - minWr, 1);
      return (
        /* The chart is an intrinsically horizontal strip (one 30px-min column
           per game version — a long version history runs ~540px), so hikari's
           HkScrollContainer owns the pan and the overlay bar; the row rhythm
           and the slim phone column floor live INSIDE its viewport. */
        <HkScrollContainer class="trend-bars" axis="horizontal">
          <div class="trend-bars__row">
            {props.buckets.map((b) => {
              const heightPct = 20 + (80 * (b.winrateAvg - minWr)) / range;
              const patch = props.patches.find((p) => p.version === b.version);
              return (
                <div class="trend-bars__col">
                  {patch ? (
                    <span class="trend-bars__patch" data-hint={patch.summary}><Sparkles size={12} /></span>
                  ) : null}
                  <div
                    class="trend-bars__bar"
                    style={{
                      height: `${heightPct}%`,
                      background: winrateColor(b.winrateAvg),
                    }}
                    data-hint={`${b.version}: ${b.winrateAvg.toFixed(1)}% WR, ${b.avgDamage.toFixed(0)} avg dmg (${b.snapshotCount} snapshots)`}
                  />
                  <span class="trend-bars__label">{b.version}</span>
                </div>
              );
            })}
          </div>
        </HkScrollContainer>
      );
    };
  },
});

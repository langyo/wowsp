/** Overlay calibration settings section (游戏内显示校准): the in-game
 *  water meter's card leads (view mode / roster attribution / display
 *  content — see OverlaySection), then the screen-scheme picker and the
 *  persistent per-client Tab-anchor calibrations the overlay detector
 *  stores. The scheme picker (top) lists every monitor arrangement the
 *  backend has recorded — each row DRAWS the arrangement as scaled,
 *  numbered rectangles, Windows display-settings style — and mirrors the
 *  ACTIVE scheme one-way (the hardware dictates the layout; the app
 *  cannot switch it): clicking a row only closes the panel, and the
 *  delete affordance refuses the active scheme (the poller would
 *  re-record it within one beat).
 *
 *  One card per REGISTERED client — the client selector's own anatomy
 *  (platform badge, localized name, realm tag, twin-disambiguating path
 *  tail) plus a last-updated stamp. Each card renders one brace group per
 *  screen scheme (modeled on the ship-attribute card's consumables
 *  group): the lead column carries the SHARED header-band top both
 *  battle classes anchor on (a small key chip + the rounded arc spanning
 *  the two rows), while each class row keeps its own LEFT origin as
 *  HkTag chips (left x + width×height + rows + teams + state badges + the
 *  window identity). A class hand-drawn with its own top override shows
 *  its effective top on its row and dims the brace for the group.
 *  Calibration files whose install left the registry keep trailing cards
 *  so existing data stays visible and editable. An entry nobody measured
 *  yet is STILL editable (提前编辑): the submit creates it from the
 *  drawing (see set_calibration_anchor). Editing reopens the shared
 *  manual-locate picker in calibration mode (see ManualLocateOverlay)
 *  against any reference image; the submitted box rescales onto the
 *  STORED entry, so editing never depends on the client currently
 *  running. */
import { computed, defineComponent, nextTick, onMounted, ref, watch, type PropType } from "vue";
import { ChevronDown, SquarePen, Trash2 } from "@lucide/vue";
import {
  HkButton,
  HkSelectPanel,
  HkSettingsGroup,
  HkSettingsHint,
  HkSpinner,
  HkTag,
  useToast,
  PAGE_POLL_INTERVAL_MS,
  useAutoRefresh,
  useStatusMessage,
} from "@celestia-island/hikari";

import {
  api,
  type CalibrationClientInfo,
  type CalibrationEntryInfo,
  type CalibrationSchemeInfo,
  type GameInstallKind,
  type ScreenSchemeInfo,
} from "@/api";
import { currentLocale, t } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { useConfigStore } from "@/stores/config";
import { useManualLocateStore } from "@/stores/manualLocate";
import { useScreenSchemesStore } from "@/stores/screenSchemes";
import { SETTINGS_ANCHOR_CALIBRATION_LIST, useSettingsUiStore } from "@/stores/settingsUi";
import PlatformIcon from "@/components/base/PlatformIcon";
import ErrorCard from "@/components/base/ErrorCard";
import OverlaySection from "@/components/settings/sections/OverlaySection";
import { clientMenuOptions } from "@/utils/installLabel";
import { normalizeGamePath, sameGamePath } from "@/utils/gamePath";
import type { SettingsBodyCtx } from "@/components/settings/useSettingsBody";
import "./OverlayCalibrationSection.scss";

/** Rust's `kind_name` spells kongzhong without the cn- prefix the webui's
 *  kind union uses; every other kind string matches directly, and unknown
 *  kinds fall back to `manual` (the neutral platform badge). */
const KIND_FIX: Record<string, GameInstallKind> = { kongzhong: "cnKongzhong" };
const KNOWN_KINDS: readonly string[] = [
  "wargaming",
  "steam",
  "lesta",
  "cn360",
  "cnKongzhong",
  "manual",
];

function normalizeKind(kind: string): GameInstallKind {
  return (
    KIND_FIX[kind] ??
    (KNOWN_KINDS.includes(kind) ? (kind as GameInstallKind) : "manual")
  );
}

/** Locale-aware relative time (Intl.RelativeTimeFormat — no hand-rolled
 *  unit words per locale), coarse-grained to the most fitting unit. */
function relativeTime(at: number, locale: string): string {
  const diff = at - Date.now();
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (abs < 60_000) return rtf.format(Math.round(diff / 1000), "second");
  if (abs < 3_600_000) return rtf.format(Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(Math.round(diff / 3_600_000), "hour");
  return rtf.format(Math.round(diff / 86_400_000), "day");
}

/** The scheme row's label: monitor count + the primary monitor's
 *  resolution ("{n} displays · 2560×1440" — the count part carries the
 *  locale's plural word order via i18n). */
function schemeLabel(s: ScreenSchemeInfo): string {
  const primary = s.monitors.find((m) => m.primary) ?? s.monitors[0];
  const count = t("settings.screenSchemeCount", { n: s.monitors.length });
  const res = primary
    ? `${primary.right - primary.left}×${primary.bottom - primary.top}`
    : "";
  return res ? `${count} · ${res}` : count;
}

/** The scheme row's DRAWING: every monitor as a scaled rectangle at its
 *  real virtual-desktop position inside the normalized bounding box, each
 *  carrying its 1-based number (Windows primary = 1, the rest sorted by
 *  left then top = 2..n) — the Windows display-settings panel's picture,
 *  display-only. A small purpose-built inline SVG glyph is the right
 *  weight for a ~64px dropdown row: hikari's HkBoard is a world-camera
 *  canvas (5% zoom ladder, pan gestures, anchored dot grid, minimap,
 *  DOM node shells) built for interactive graph scenes — every one of
 *  those affordances is noise in a select row, and a canvas the size of
 *  a menu item would fight the panel's own touch/pointer handling. */
const SchemeGlyph = defineComponent({
  name: "CalibSchemeGlyph",
  props: {
    scheme: { type: Object as PropType<ScreenSchemeInfo>, required: true },
  },
  setup(props) {
    return () => {
      const ms = props.scheme.monitors;
      if (ms.length === 0) return null;
      const minX = Math.min(...ms.map((m) => m.left));
      const minY = Math.min(...ms.map((m) => m.top));
      const maxX = Math.max(...ms.map((m) => m.right));
      const maxY = Math.max(...ms.map((m) => m.bottom));
      const w = Math.max(maxX - minX, 1);
      const h = Math.max(maxY - minY, 1);
      // Windows display-settings numbering: primary = 1, the remaining
      // monitors sorted by left then top = 2..n.
      const ordered = [...ms].sort(
        (a, b) =>
          Number(b.primary) - Number(a.primary) ||
          a.left - b.left ||
          a.top - b.top,
      );
      const numbers = new Map(ordered.map((m, i) => [m, i + 1] as const));
      // Hairline gap between adjacent rects (the drawing must read as
      // separate monitors even for mirrored/same-origin layouts) and a
      // stroke-friendly viewBox margin.
      const gap = Math.min(w, h) * 0.035;
      const pad = Math.max(w, h) * 0.04;
      // The number must fit the SMALLEST monitor's box, not the layout's.
      const fs =
        Math.min(...ms.map((m) => Math.min(m.right - m.left, m.bottom - m.top))) *
        0.42;
      return (
        <svg
          class="calib-sec__glyph"
          viewBox={`${minX - pad} ${minY - pad} ${w + pad * 2} ${h + pad * 2}`}
          aria-hidden="true"
        >
          {ms.map((m, i) => (
            <g key={i}>
              <rect
                class="calib-sec__glyph-rect"
                x={m.left + gap / 2}
                y={m.top + gap / 2}
                width={Math.max(m.right - m.left - gap, 1)}
                height={Math.max(m.bottom - m.top - gap, 1)}
                rx={Math.min(w, h) * 0.06}
              />
              <text
                class="calib-sec__glyph-num"
                x={(m.left + m.right) / 2}
                y={(m.top + m.bottom) / 2}
                font-size={fs}
                dominant-baseline="central"
                text-anchor="middle"
              >
                {numbers.get(m) ?? i + 1}
              </text>
            </g>
          ))}
        </svg>
      );
    };
  },
});

/** The screen-scheme picker: a custom-trigger dropdown over hikari's
 *  HkSelectPanel (the very surface HkSelect opens), because the rows here
 *  are richer than the stock option anatomy can express (a drawn layout
 *  glyph + label + 当前/默认 badges + an inline delete affordance) AND the
 *  selection is ONE-WAY — the model mirrors the hardware's active scheme
 *  and never changes, so a row click must close the panel without
 *  emitting a value; a plain HkSelect could neither close the panel from
 *  slot rows nor keep the value pinned. The trigger borrows HkSelect's
 *  metrics (surface, border, min-height 40px) so the settings row reads
 *  as any other select; rows carry HkSelect's exact option anatomy
 *  (`hk-select-option` + data-select-index / data-checked /
 *  data-highlighted + onPointerenter highlighting) so keyboard
 *  navigation behaves stock. */
const SchemePicker = defineComponent({
  name: "CalibSchemePicker",
  props: {
    schemes: { type: Array as () => ScreenSchemeInfo[], required: true },
  },
  emits: {
    delete: (_fingerprint: string) => true,
  },
  setup(props, { emit }) {
    const open = ref(false);
    /** The keyboard/pointer highlight — the same model HkSelect keeps
     *  over its options; Enter "selects" the highlighted row, which here
     *  (one-way mirror) just closes the panel. */
    const highlightedIndex = ref(-1);
    const triggerRef = ref<HTMLElement>();
    const panelExpose = ref<{ panelEl: () => HTMLElement | null }>();

    /** The picker mirrors the ACTIVE scheme (null before the poller has
     *  ever run). */
    const activeFp = computed(
      () => props.schemes.find((s) => s.active)?.fingerprint ?? "",
    );

    function scrollToHighlighted() {
      const root = panelExpose.value?.panelEl();
      const el = root?.querySelector(
        `[data-select-index="${highlightedIndex.value}"]`,
      );
      el?.scrollIntoView({ block: "nearest" });
    }

    function closeMenu(refocus: boolean) {
      open.value = false;
      highlightedIndex.value = -1;
      if (refocus) void nextTick(() => triggerRef.value?.focus());
    }

    function toggle() {
      if (open.value) closeMenu(false);
      else open.value = true;
    }

    /** The one-way "selection": close only — the hardware dictates the
     *  layout, no value ever moves. */
    function choose() {
      closeMenu(true);
    }

    function onTriggerKeydown(e: KeyboardEvent) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (!open.value) {
          open.value = true;
          highlightedIndex.value = 0;
        } else {
          highlightedIndex.value =
            (highlightedIndex.value + 1) % Math.max(props.schemes.length, 1);
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (!open.value) {
          open.value = true;
        } else {
          highlightedIndex.value =
            (highlightedIndex.value - 1 + Math.max(props.schemes.length, 1)) %
            Math.max(props.schemes.length, 1);
        }
      } else if (e.key === "Escape") {
        // Consume ONLY when it closed something: the trigger sits inside
        // the settings shell, and one press must mean one thing.
        if (open.value) {
          e.preventDefault();
          e.stopPropagation();
        }
        open.value = false;
      }
    }

    function onPanelKeydown(e: KeyboardEvent) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        highlightedIndex.value =
          (highlightedIndex.value + 1) % Math.max(props.schemes.length, 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        highlightedIndex.value =
          (highlightedIndex.value - 1 + Math.max(props.schemes.length, 1)) %
          Math.max(props.schemes.length, 1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        choose();
      }
    }

    function onRowDelete(e: MouseEvent, fingerprint: string, active: boolean) {
      // The delete affordance must never double as a row selection.
      e.stopPropagation();
      if (!active) emit("delete", fingerprint);
    }

    // Opening parks the highlight on the active scheme (HkSelect's own
    // contract) and keeps the highlighted row scrolled into view.
    watch(open, (isOpen) => {
      if (isOpen) {
        highlightedIndex.value = props.schemes.findIndex(
          (s) => s.fingerprint === activeFp.value,
        );
        void nextTick(() => scrollToHighlighted());
      } else {
        highlightedIndex.value = -1;
      }
    });
    watch(highlightedIndex, () => scrollToHighlighted());

    return () => (
      <div class="calib-sec__picker">
        <button
          ref={triggerRef}
          type="button"
          class="calib-sec__scheme-trigger"
          data-state={open.value ? "open" : "closed"}
          aria-haspopup="listbox"
          aria-expanded={open.value}
          onClick={toggle}
          onKeydown={onTriggerKeydown}
        >
          <span class="calib-sec__scheme-value">
            {activeFp.value
              ? schemeLabel(props.schemes.find((s) => s.active)!)
              : t("settings.screenSchemeEmpty")}
          </span>
          <ChevronDown size={16} class="calib-sec__scheme-arrow" />
        </button>
        <HkSelectPanel
          ref={panelExpose}
          open={open.value}
          onUpdate:open={(v: boolean) => {
            if (!v) closeMenu(false);
            else open.value = true;
          }}
          anchorRef={triggerRef.value ?? null}
          title={t("settings.screenSchemes")}
          placement="bottom-start"
          offset={4}
          onKeydown={onPanelKeydown}
        >
          {props.schemes.length === 0 ? (
            <div class="hk-select-option calib-sec__scheme-opt is-empty" data-select-index={0}>
              <span class="calib-sec__scheme-name">
                {t("settings.screenSchemeEmpty")}
              </span>
            </div>
          ) : (
            props.schemes.map((s, i) => {
              const del = t("settings.screenSchemeDelete");
              const hint = s.active
                ? t("settings.screenSchemeDeleteActiveHint")
                : del;
              return (
                // The row anatomy is HkSelect's stock option contract
                // (class + data attributes + pointer highlighting) so the
                // opened panel behaves exactly like a stock select under
                // keyboard and mouse.
                <div
                  key={s.fingerprint}
                  class="hk-select-option calib-sec__scheme-opt"
                  data-highlighted={highlightedIndex.value === i || undefined}
                  data-select-index={i}
                  data-checked={s.fingerprint === activeFp.value || undefined}
                  onClick={() => choose()}
                  onPointerenter={() => {
                    highlightedIndex.value = i;
                  }}
                >
                  <SchemeGlyph scheme={s} />
                  <span class="calib-sec__scheme-name">{schemeLabel(s)}</span>
                  <span class="calib-sec__scheme-badges">
                    {s.active ? (
                      <HkTag variant="primary" size="sm">
                        {t("settings.screenSchemeActive")}
                      </HkTag>
                    ) : null}
                    {s.default ? (
                      <HkTag variant="info" size="sm">
                        {t("settings.screenSchemeDefault")}
                      </HkTag>
                    ) : null}
                  </span>
                  {/* Inline delete affordance: stopPropagation so the
                      click never doubles as a row selection; the ACTIVE
                      scheme's button renders disabled (the poller would
                      re-record it within one beat) with the why on the
                      wrapper's hover tooltip. */}
                  <span
                    class="calib-sec__scheme-del"
                    data-hint={hint}
                    onClick={(e: MouseEvent) => e.stopPropagation()}
                  >
                    <HkButton
                      size="sm"
                      variant="secondary"
                      ariaLabel={hint}
                      disabled={s.active}
                      onClick={(e: MouseEvent) => onRowDelete(e, s.fingerprint, s.active)}
                    >
                      <Trash2 size={13} />
                    </HkButton>
                  </span>
                </div>
              );
            })
          )}
        </HkSelectPanel>
      </div>
    );
  },
});

/** One card: a registered install (whether or not the detector has written
 *  a calibration file for it yet), or a calibration file whose install no
 *  longer sits in the registry (kept so existing data stays visible and
 *  editable). */
interface CalibCard {
  kind: GameInstallKind;
  /** Install root path — the display identity; submits prefer the
   *  calibration file's own stored key (the backend normalizes either
   *  spelling before it hashes the file name). */
  path: string;
  realm?: string | null;
  cal: CalibrationClientInfo | null;
  /** No registered install matches this calibration file. */
  unregistered: boolean;
}

export default defineComponent({
  name: "SettingsOverlayCalibrationSection",
  props: {
    ctx: { type: Object as PropType<SettingsBodyCtx>, required: true },
  },
  setup(props) {
    const manualLocate = useManualLocateStore();
    const configStore = useConfigStore();
    const screenSchemes = useScreenSchemesStore();
    const { uiLocale } = useLanguage();
    const toast = useToast();
    const clients = ref<CalibrationClientInfo[]>([]);
    const loading = ref(false);
    const loaded = ref(false);
    /** The FIRST list-fetch failure, kept until a fetch succeeds — while
     *  set, the card list must not render: install-only cards would read as
     *  "not calibrated" and their pre-edit buttons could create entries over
     *  state the section never managed to show. Deliberately NOT cleared by
     *  a later failure: it gates the RENDER (has this pane ever shown a
     *  list?), and un-gating it because another read failed would put the
     *  blank-but-editable cards back. */
    const loadError = ref<string | null>(null);
    /** Whether the LAST fetch failed — the faithful "last read" signal the
     *  status row speaks from. It is a different question from `loadError`
     *  above: that one says "this pane has never shown a list", this one
     *  says "the numbers on screen are the previous read's". A read that
     *  fails AFTER a good one must set this (the sentinel does not move),
     *  because the pane keeps showing the old list — telling the operator
     *  those numbers are current would be exactly the lie the row exists to
     *  avoid. */
    const lastReadFailed = ref(false);
    const lastReadError = ref<string | null>(null);

    async function refresh() {
      loading.value = true;
      try {
        clients.value = await api.fetchOverlayCalibrationList();
        loaded.value = true;
        loadError.value = null;
        lastReadFailed.value = false;
        lastReadError.value = null;
      } catch (err) {
        const msg = (err as Error).message || String(err);
        if (!loaded.value) loadError.value = msg;
        lastReadFailed.value = true;
        lastReadError.value = msg;
        toast.error(`${t("settings.overlayCalibration")}: ${msg}`);
      } finally {
        loading.value = false;
        postCalibrationStatus();
      }
    }
    onMounted(() => {
      void refresh();
      // The scheme list rides the shared app-wide store (ScreenSchemeToast
      // mounts the event lane); a first-use fetch fills the picker if the
      // app-wide mount has not already.
      void screenSchemes.ensure();
    });
    // A successful calibration submit bumps the picker store's version
    // (the picker layer and this section are otherwise decoupled) — re-read
    // the list so the edited card reflects the write without a manual
    // refresh. The section may not be mounted at submit time; that is
    // fine, the next mount re-reads anyway.
    watch(() => manualLocate.calibrationVersion, () => void refresh());

    /** Keep the calibration list current without the toolbar's refresh
     *  button (the page-chrome ruling retires per-page refresh
     *  affordances): a calibration written by the in-game picker (or by
     *  another window) lands without asking. Gated on THIS section being
     *  the visible pane — the settings shell swaps content, so an ungated
     *  lane would re-read the list from every other settings page. */
    const settingsUi = useSettingsUiStore();
    // A REF, so landing on this section wakes the lane immediately instead
    // of leaving an empty card until the next beat (see hikari's visible
    // option: a plain function is only re-read on the next tick).
    const calibrationVisible = computed(() => settingsUi.section === "overlayCalibration");
    useAutoRefresh(() => refresh(), {
      intervalMs: PAGE_POLL_INTERVAL_MS,
      visible: calibrationVisible,
      loading,
      label: () => t("settings.overlayCalibration"),
    });

    /** …and what the lane last saw, in words, in the bottom-left light's
     *  popover (hikari's status-message channel, 0.55.539).
     *
     *  The light's yellow dot already tracks this lane through hikari's
     *  freshness store — nothing here restates a verdict. What the dot
     *  cannot say is whether the count on screen came from the last read or
     *  from the one before a failure, which is what `lastReadFailed` (above)
     *  records: a failed re-read leaves the previous list in place, so the
     *  row names the count AND says the read that should have replaced it
     *  did not land.
     *
     *  The text is composed when it is POSTED and never after: the channel
     *  renders what it was handed, so a row left standing across a locale
     *  switch would keep speaking the old language — hence the re-post on
     *  every read and on every locale change.
     *
     *  A message never paints the light (hikari's own rule: a failed read
     *  is not a broken link), and nothing here touches `loading` /
     *  `loadError`. */
    const calibrationStatus = useStatusMessage("settings.overlay-calibration");
    function postCalibrationStatus(): void {
      const n = clients.value.length;
      calibrationStatus.set(
        lastReadFailed.value
          ? {
              state: "error",
              text: t("settings.overlayCalibrationStatusStale", {
                n,
                error: lastReadError.value ?? "",
              }),
            }
          : { state: "info", text: t("settings.overlayCalibrationStatus", { n }) },
      );
    }
    postCalibrationStatus();
    // `currentLocale` is a plain function, not a ref: re-post through it so
    // the row speaks the current language after a switch.
    watch(currentLocale, postCalibrationStatus);
    // The read's verdict drives the row (a failed re-read leaves the count
    // unchanged, so a count-keyed watcher would never see it).
    watch([lastReadFailed, lastReadError], postCalibrationStatus);

    /** Registered installs first (the game-path list's own order), then
     *  calibration files whose install is gone (backend's newest-first
     *  order kept). Matching goes through the case/separator-insensitive
     *  compare — the watcher stores a normalized path spelling. */
    const cards = computed<CalibCard[]>(() => {
      const byKey = new Map(
        clients.value.map((c) => [normalizeGamePath(c.clientKey), c] as const),
      );
      const rows: CalibCard[] = configStore.installs.map((i) => ({
        kind: i.kind,
        path: i.path,
        realm: i.realm,
        cal: byKey.get(normalizeGamePath(i.path)) ?? null,
        unregistered: false,
      }));
      for (const c of clients.value) {
        if (!configStore.installs.some((i) => sameGamePath(i.path, c.clientKey))) {
          rows.push({
            kind: normalizeKind(c.kind),
            path: c.clientKey,
            realm: null,
            cal: c,
            unregistered: true,
          });
        }
      }
      return rows;
    });

    /** Card titles through the client-menu labeller — localized kind name
     *  (+ realm), with the shortest distinguishing path tail when two
     *  cards would otherwise read identically (twin installs). */
    const cardLabels = computed(() => {
      const pseudo = cards.value.map((c) => ({
        kind: c.kind,
        path: c.path,
        realm: c.realm ?? undefined,
      }));
      return new Map(
        clientMenuOptions(pseudo).map((o) => [normalizeGamePath(o.value), o.label] as const),
      );
    });

    /** One scheme's delete: the store re-reads the list after the RPC's
     *  own ack (the backend event also refreshes, but the ack is the only
     *  ordering guarantee). */
    async function deleteScheme(fingerprint: string) {
      try {
        await screenSchemes.remove(fingerprint);
      } catch (err) {
        toast.error(
          `${t("settings.screenSchemes")}: ${(err as Error).message || err}`,
        );
      }
    }

    /** One entry's edit button: arm the backend's picker-open flag (no
     *  battle gates here), then raise the shared picker layer in
     *  calibration mode with this client + class as the submit target —
     *  an empty target CREATES its entry from the drawing, so the
     *  install's kind rides along for exactly that case. */
    async function editEntry(c: CalibCard, cls: "pvp" | "pve", scheme: CalibrationSchemeInfo | null) {
      try {
        await api.startCalibrationLocate();
      } catch (err) {
        toast.error(`${t("settings.overlayCalibration")}: ${(err as Error).message || err}`);
        return;
      }
      const e: CalibrationEntryInfo | null = scheme
        ? ((cls === "pvp" ? scheme.pvp : scheme.pve) ?? null)
        : null;
      manualLocate.openPicker({
        mode: "calibration",
        calibration: {
          clientKey: c.cal?.clientKey ?? c.path,
          class: cls,
          kind: c.kind,
          // The entry's stored per-team shape seeds the editor's count
          // control (rosters differ between battles — the stored one may be
          // stale); a not-yet-recorded entry starts from the class's classic
          // placeholder, mirroring the backend's own defaults.
          teamSizes: e
            ? [e.teamSizes[0], e.teamSizes[1]]
            : cls === "pve"
              ? [9, 0]
              : [12, 12],
        },
      });
    }

    /** One entry readout as a TAG — label (muted) + value (mono/tabular)
     *  inside one HkTag chip; the optional tooltip carries the screen
     *  fingerprint etc. */
    function fieldTag(label: string, value: string, title?: string) {
      return (
        <span class="calib-sec__field" data-hint={title}>
          <HkTag size="sm">
            <span class="calib-sec__tag-label">{label}</span>
            <span class="calib-sec__tag-value">{value}</span>
          </HkTag>
        </span>
      );
    }

    /** One battle-class row inside a scheme's brace group — everything
     *  chip-shaped: the battle class, the state badges, and every stored
     *  readout (left origin / band size / rows / teams / window) ride
     *  HkTag chips. A class hand-drawn with its own top override shows
     *  its effective top on its own chip (the shared top stays on the
     *  group's lead column). */
    function classRow(
      c: CalibCard,
      cls: "pvp" | "pve",
      scheme: CalibrationSchemeInfo | null,
    ) {
      const e: CalibrationEntryInfo | null = scheme
        ? ((cls === "pvp" ? scheme.pvp : scheme.pve) ?? null)
        : null;
      const edit = t("settings.overlayCalibrationEdit");
      return (
        <div class="calib-sec__class" key={cls}>
          <HkTag variant={cls === "pvp" ? "primary" : "info"} size="sm">
            {t(
              cls === "pvp"
                ? "settings.overlayCalibrationClassPvp"
                : "settings.overlayCalibrationClassPve",
            )}
          </HkTag>
          {e ? (
            <>
              <span class="calib-sec__badges">
                {e.certified ? (
                  <HkTag variant="success" size="sm">
                    {t("settings.overlayCalibrationCalibrated")}
                  </HkTag>
                ) : null}
                {e.manual ? (
                  <HkTag variant="info" size="sm">
                    {t("settings.overlayCalibrationManual")}
                  </HkTag>
                ) : null}
                {e.suspect ? (
                  <HkTag variant="warning" size="sm">
                    {t("settings.overlayCalibrationSuspect")}
                  </HkTag>
                ) : null}
              </span>
              {/* A manual draw pinned THIS entry's own band top: the
                  override rides its own chip so the group's shared-top
                  lead never lies about it. */}
              {e.topOverride
                ? fieldTag(t("settings.overlayCalibrationFieldTop"), String(e.effectiveTop))
                : null}
              {/* The class's own LEFT origin inside the shared band, then
                  the band's width×height (physical px). */}
              {fieldTag(
                t("settings.overlayCalibrationFieldLeft"),
                `x=${e.rosterRect.x}`,
              )}
              {fieldTag(
                t("settings.overlayCalibrationFieldRect"),
                `${e.rosterRect.width}×${e.rosterRect.height}`,
              )}
              {fieldTag(
                t("settings.overlayCalibrationFieldRows"),
                String(e.rowCenters.length),
              )}
              {fieldTag(
                t("settings.overlayCalibrationFieldTeams"),
                `${e.teamSizes[0]}v${e.teamSizes[1]}`,
              )}
              {/* Window identity the entry was measured at — editing keeps
                  it, so mismatches here explain a remap rather than block
                  one. The monitor fingerprint rides the tooltip (it lives
                  on the scheme now, not the entry). */}
              {fieldTag(
                t("settings.overlayCalibrationFieldWindow"),
                `@${e.gameOrigin[0]},${e.gameOrigin[1]} · ${e.gameSize[0]}×${e.gameSize[1]}`,
                scheme?.screen,
              )}
            </>
          ) : (
            // Never calibrated (or this class never ran): the edit button
            // still creates the entry from a drawing (提前编辑).
            <HkTag variant="warning" size="sm">
              {t("settings.overlayCalibrationNone")}
            </HkTag>
          )}
          {/* Icon-only control — the wrapping span carries the hover
              tooltip (HkButton takes ariaLabel, not title) and pins the
              row's right edge. */}
          <span class="calib-sec__edit" data-hint={edit}>
            <HkButton
              size="sm"
              variant="secondary"
              ariaLabel={edit}
              onClick={() => void editEntry(c, cls, scheme)}
            >
              <SquarePen size={13} />
            </HkButton>
          </span>
        </div>
      );
    }

    /** One screen scheme's brace group (modeled on the ship-attribute
     *  card's consumables group): the lead column carries the SHARED
     *  header-band top (the key chip both classes anchor on) with the
     *  rounded arc spanning the two class rows; the entries column holds
     *  the rows themselves. When a class carries its own top override the
     *  rows no longer share the band — the arc dims (keep the layout,
     *  change the emphasis) and the overriding row shows its own top
     *  chip. `scheme` is null for a card with no recorded block yet (the
     *  lead reads "—" and both rows stay pre-editable). */
    function schemeGroup(c: CalibCard, scheme: CalibrationSchemeInfo | null, idx: number) {
      const pvp = scheme?.pvp ?? null;
      const pve = scheme?.pve ?? null;
      // The arc says "shared" while the two rows actually share the band:
      // any hand-drawn top override breaks it (a one-entry group has no
      // conflict to show, so it stays solid).
      const overriding =
        (pvp?.topOverride ?? false) || (pve?.topOverride ?? false);
      const shared = !(pvp && pve) || !overriding;
      return (
        <div class="calib-sec__group" key={scheme ? `${scheme.screen}:${idx}` : `none:${idx}`}>
          <div class="calib-sec__lead">
            <span
              class={{ "calib-sec__top": true, "is-void": scheme == null }}
              data-hint={t("settings.overlayCalibrationTopSharedHint")}
            >
              {scheme ? scheme.sharedTop : "—"}
            </span>
            <span
              class={{ "calib-sec__brace": true, "is-dim": !shared }}
              aria-hidden="true"
            />
          </div>
          <div class="calib-sec__entries">
            {classRow(c, "pvp", scheme)}
            {classRow(c, "pve", scheme)}
          </div>
        </div>
      );
    }

    return () => (
          <>
          {/* The water meter's own card first (view mode, roster
              attribution, display content) — the calibration list below
              only matters once the overlay is on. */}
          <OverlaySection ctx={props.ctx} />
          {/* in-game overlay anchor calibration — the detector's persistent
              per-client memory of where the Tab table sat, one card per
              registered client (plus orphaned calibration files at the
              end). The screen-scheme picker rides the shared app-wide
              store (stores/screenSchemes — the event lane mounts in
              AppShell); deleting a row drops that scheme's recorded
              layout AND every calibration block recorded under it (the
              backend prunes them, so stale geometry cannot resurrect
              when the layout returns — it re-records fresh). Unreachable
              on the phone app build (no overlay window there — the rail
              filters the section out).
              data-settings-anchor: the live battle panel's locate pill
              glide target (settingsUi.show("overlayCalibration",
              SETTINGS_ANCHOR_CALIBRATION_LIST) slides the pane onto this
              card — the 手动定位 list, not the water-meter toggles above). */}
          <HkSettingsGroup
            title={t("settings.overlayCalibration")}
            data-settings-anchor={SETTINGS_ANCHOR_CALIBRATION_LIST}
          >
            {/* The screen-scheme picker row: the hardware's monitor
                arrangement, drawn. One-way — the picker mirrors the ACTIVE
                scheme and never switches it. */}
            <div class="calib-sec__scheme">
              <span class="calib-sec__scheme-label">{t("settings.screenSchemes")}</span>
              <SchemePicker
                schemes={screenSchemes.schemes}
                onDelete={(fp) => void deleteScheme(fp)}
              />
            </div>
            <HkSettingsHint>{t("settings.screenSchemesDesc")}</HkSettingsHint>
            <HkSettingsHint>{t("settings.overlayCalibrationDesc")}</HkSettingsHint>
            {loading.value && !loaded.value ? (
              <div class="calib-sec__state">
                <HkSpinner size={16} tone="current" />
              </div>
            ) : loadError.value != null ? (
              // Never fetched successfully: show the failure instead of
              // cards (see loadError) — the polling lane re-reads on its
              // next beat, so the card recovers by itself once the backend
              // answers. The section title rides along as the card's
              // headline (it prefixed the old raw hint line).
              <ErrorCard error={loadError.value} title={t("settings.overlayCalibration")} />
            ) : cards.value.length === 0 ? (
              <HkSettingsHint>{t("settings.overlayCalibrationEmpty")}</HkSettingsHint>
            ) : (
              <div class="calib-sec__clients">
                {cards.value.map((c) => {
                  const schemes = c.cal?.schemes.length
                    ? c.cal.schemes
                    : [null];
                  return (
                    <div class="calib-sec__client" key={c.path}>
                      {/* Title row mirrors the client selector: platform
                          badge, localized client name (+ realm tag), the
                          twin-disambiguating tail baked into the label; the
                          full install path rides the title tooltip, and the
                          last-updated stamp sits top-right. */}
                      <div class="calib-sec__head" data-hint={c.path}>
                        <PlatformIcon kind={c.kind} size={22} />
                        <span class="calib-sec__name">
                          {cardLabels.value.get(normalizeGamePath(c.path)) ?? c.path}
                        </span>
                        {c.realm ? (
                          <HkTag variant="default" size="sm">{c.realm.toUpperCase()}</HkTag>
                        ) : null}
                        {c.unregistered ? (
                          <HkTag variant="warning" size="sm">
                            {t("settings.overlayCalibrationUnregistered")}
                          </HkTag>
                        ) : null}
                        {c.cal?.updatedAtMs != null ? (
                          <span class="calib-sec__updated">
                            {t("settings.overlayCalibrationUpdated", {
                              time: relativeTime(c.cal.updatedAtMs, uiLocale.value),
                            })}
                          </span>
                        ) : null}
                      </div>
                      {schemes.map((s, i) => schemeGroup(c, s, i))}
                    </div>
                  );
                })}
              </div>
            )}
          </HkSettingsGroup>

          </>
    );
  },
});

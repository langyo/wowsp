/**
 * PhonePairingEntry — the live view's phone-pairing entry point
 * (user-requested): ONE icon pill mounted in BOTH faces of
 * LiveBattlePanel — the waiting placeholder (before/without a battle)
 * and the head row's action cluster (while a battle runs) — that opens
 * the pairing flow for the build it runs on:
 *
 * - PHONE build: renders NOTHING — the acquisition PairingWizard it
 *   used to deep-link into was retired with the PIN pairing mode
 *   (2026-11-13). The phone's own live handshake stays on its Live
 *   page (the account-routed gateway's challenge on the connect
 *   button), and replay acquisition is the replay page's file picker.
 * - DESKTOP: opens a compact HkModal (docked as a bottom sheet under
 *   768px, though desktop never gets that narrow) that surfaces the
 *   HANDSHAKE ESSENTIALS of today's account-routed gateway push —
 *   NOT the retired relay pairing code: since #1544 the phone
 *   authorizes by ADDRESSING the desktop's session-hub route (the
 *   account identity below) and passing the gateway's own challenge
 *   (Turnstile / password) on its Live page's connect button, so the
 *   desktop side of a successful handshake is exactly "the mobile
 *   service is online on this account". The modal therefore shows the
 *   channel identity, the service toggle (the very segmented control
 *   the settings section renders — one shared composable, so the
 *   captcha-demand path still lands on the sidebar's pinned challenge
 *   card), the publish phase, the linked-phone count, the route entry
 *   and a jump into the full settings section. No PIN is displayed —
 *   the PIN pairing mode is retired end to end.
 */
import { computed, defineComponent, onMounted, ref } from "vue";
import { SlidersHorizontal, Smartphone } from "@lucide/vue";
import {
  HkAlert,
  HkButton,
  HkModal,
  HkSpinner,
  HkTabs,
  HkTag,
} from "@celestia-island/hikari";

import { t, tError } from "@/i18n";
import { isMobileApp } from "@/utils/platform";
import { useSettingsUiStore } from "@/stores/settingsUi";
import { useSettingsGatewayState } from "@/components/settings/useSettingsGatewayState";
import { phaseVoice } from "@/components/settings/sections/PairingSection";
import "./PhonePairingEntry.scss";

/** The publish-phase voice mapped onto HkTag's standard variants (the
 * label logic — phaseVoice — is shared with the settings section; only
 * the primitive differs, so a phase rename lands on both surfaces).
 * 2026-12-12 query-surface direction: the phase pill left AppTag's soft
 * face for the plain component — same four voices, standard anatomy. */
const PHASE_TONE: Record<string, "default" | "primary" | "success" | "warning" | "danger" | "info"> = {
  pending: "warning",
  online: "success",
  error: "danger",
  idle: "default",
};

/** The desktop compact pairing surface (see the file header). Mounted by
 * the entry alone — never exported for other hosts; the settings section
 * stays the full-fat surface. */
const PhonePairingModal = defineComponent({
  name: "PhonePairingModal",
  props: {
    modelValue: { type: Boolean, default: false },
  },
  emits: { "update:modelValue": (_v: boolean) => true },
  setup(props, { emit }) {
    // The VERY state/composable the settings section's toggle runs on:
    // route derivation (shown player), captcha-aware enable/disable, the
    // gateway store's live phases. One shared brain, two surfaces.
    const gw = useSettingsGatewayState();
    const gateway = gw.gateway;
    const settings = useSettingsUiStore();

    // The modal may open long after the publisher's transitions — read
    // the snapshot once (exactly the tray panel's rationale); the store's
    // wowsp://gateway-state listener keeps it live from there.
    onMounted(() => void gateway.refreshPublishStatus());

    const phase = computed(() => phaseVoice(gateway.pubPhase));

    return () => (
      <HkModal
        modelValue={props.modelValue}
        onUpdate:modelValue={(v: boolean) => emit("update:modelValue", v)}
        title={t("replay.live.pairingModalTitle")}
        width="sm"
      >
        <div class="phone-pairing">
          {/* The one-paragraph "how pairing works today" — the same hint
              the settings section leads with. */}
          <p class="phone-pairing__intro">{t("gateway.serviceHint")}</p>

          {/* The channel identity: the account whose battles are pushed —
              the phone must hold the SAME account to land on this route. */}
          {gw.shownPlayer.value && gw.shownPlayer.value.accountId != null ? (
            <div class="phone-pairing__channel">
              <HkTag variant="default" size="sm">
                {gw.shownPlayer.value.realm.toUpperCase()}
              </HkTag>
              <HkTag variant="default" size="sm">
                {gw.shownPlayer.value.nickname}
              </HkTag>
              {/* data-hint rides Vue's attr fallthrough onto the HkTag span
                  (single root, fallthrough intact). */}
              <HkTag
                variant={PHASE_TONE[phase.value.tone] ?? "default"}
                size="sm"
                data-hint={gateway.pubDetail ?? undefined}
              >
                {phase.value.label}
              </HkTag>
              {gateway.pubPhase === "error" && gateway.pubDetail ? (
                <span class="phone-pairing__detail">{tError(gateway.pubDetail)}</span>
              ) : null}
              {gateway.config.enabled && gateway.pubPhase === "online" ? (
                <span class="phone-pairing__subs">
                  {gateway.pubSubscribers > 0
                    ? t("tray.phoneLinked", { n: gateway.pubSubscribers })
                    : t("tray.phoneWaiting")}
                </span>
              ) : null}
            </div>
          ) : (
            <HkAlert variant="warning" size="sm" message={t("gateway.noAccount")} />
          )}

          {/* The service toggle — the segmented control the settings
              section renders, driving the same setEnabled (enable =
              persist + publish on the session-hub route; a captcha demand
              pins the sidebar's challenge card). */}
          <p class="phone-pairing__sub">{t("gateway.serviceToggle")}</p>
          <HkTabs
            block
            variant="segmented"
            modelValue={gateway.config.enabled ? "on" : "off"}
            onUpdate:modelValue={(v: string) => void gw.setEnabled(v === "on")}
            tabs={[
              { key: "off", label: t("gateway.serviceOff") },
              { key: "on", label: t("gateway.serviceOn") },
            ]}
          />
          {gw.toggleBusy.value ? (
            <p class="phone-pairing__busy">
              <HkSpinner size="sm" tone="current" />
            </p>
          ) : null}
          {gateway.config.enabled && gateway.pubPhase === "captcha" ? (
            <p class="phone-pairing__captcha">{t("gateway.captchaPendingHint")}</p>
          ) : null}

          {/* The route entry the phone must reach — the official default,
              or the custom root a self-hosted deployment serves. */}
          <div class="phone-pairing__root">
            <span class="phone-pairing__root-label">{t("gateway.phoneSectionTitle")}</span>
            <code class="phone-pairing__root-value">{gateway.config.root}</code>
          </div>

          <div class="phone-pairing__foot">
            <HkButton
              size="sm"
              variant="ghost"
              onClick={() => {
                emit("update:modelValue", false);
                settings.show("pairing");
              }}
            >
              <SlidersHorizontal size={13} />
              {t("replay.live.pairingModalOpenSettings")}
            </HkButton>
          </div>
        </div>
      </HkModal>
    );
  },
});

export default defineComponent({
  name: "PhonePairingEntry",
  inheritAttrs: false,
  props: {
    /** Labeled face — the waiting placeholder's quiet CTA (icon + text).
     * The default is the head row's icon-only pill; both carry the
     * aria-label and data-hint tooltip. */
    labeled: { type: Boolean, default: false },
  },
  setup(props, { attrs }) {
    // Decided once, on setup — the repo's build-gate convention.
    const phone = isMobileApp();
    const open = ref(false);

    function onClick() {
      open.value = true;
    }

    return () => {
      // Phone build: nothing to open anymore — the acquisition wizard
      // went away with the PIN pairing mode (see the file header).
      if (phone) return null;
      const hint = t("replay.live.pairingEntryHintDesktop");
      return (
        <>
          {/* The standard ghost xs HkButton IS the pill (2026-12-13 user
              direction: clickable affordances in the query surfaces are
              normal-volume buttons — the sm-tag-in-a-bare-button face
              retired with that wave). The click, the accessible name and
              the tooltip ride the button root via fallthrough; the
              ariaLabel PROP carries the hint (an aria-label ATTR would be
              dropped — HkButton re-sets aria-label from its props after
              the attr spread). */}
          <HkButton
            variant="ghost"
            size="xs"
            {...attrs}
            class={["phone-pairing-entry", attrs.class]}
            ariaLabel={hint}
            data-hint={hint}
            onClick={onClick}
          >
            <Smartphone size={13} />
            {props.labeled ? t("replay.live.pairingEntry") : null}
          </HkButton>
          <PhonePairingModal
            modelValue={open.value}
            onUpdate:modelValue={(v: boolean) => (open.value = v)}
          />
        </>
      );
    };
  },
});

/** Match-summary sharing consent (docs/en/designs/match-sharing.md §§1–4).
 *
 *  The shared consent control rendered by the onboarding wizard's sharing
 *  step (`ns="onboarding"`) and by Settings → Cache servers
 *  (`ns="settings"`). It reads and writes the Rust consent record through
 *  `stores/matchSharing` (the only source of truth); localStorage is never
 *  consulted here. The switch reflects `state.enabled` — on ONLY while the
 *  recorded version equals the current one. A failed read shows the error and
 *  a retry action and leaves the switch off. Any explicit user answer (grant,
 *  re-consent, revoke) marks the versioned onboarding item `matchSharing`
 *  configured; an untouched wizard step is marked by the wizard's finish().
 *
 *  The copy states only the contract: what is shared, what never is, when it
 *  is sent, what happens on decline/revoke, and that already-sent summaries
 *  cannot be recalled. */
import { computed, defineComponent, nextTick, onMounted, ref, type PropType } from "vue";
import { HkButton, HkSettingsHint, HkSwitch, useToast } from "@celestia-island/hikari";
import "./MatchSharingConsent.scss";

import { t } from "@/i18n";
import { markConfigured } from "@/stores/onboardingItems";
import { useMatchSharingStore } from "@/stores/matchSharing";

function formatInstant(iso: string | null): string {
  if (!iso) return "";
  const t0 = Date.parse(iso);
  if (!Number.isFinite(t0)) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(t0);
  } catch {
    return iso;
  }
}

export default defineComponent({
  name: "MatchSharingConsent",
  props: {
    /** Which host is rendering — the wizard step or the settings pane.
     *  Both share the same honest copy today; the prop stays on the root
     *  (`data-ns`) so host-specific wording can split later. */
    ns: {
      type: String as PropType<"onboarding" | "settings">,
      default: "settings",
    },
  },
  emits: {
    /** The shell confirmed an explicit consent answer (grant/re-consent/revoke).
     *  Settings parents can refresh their effective gates from it. */
    answered: (_granted: boolean) => true,
  },
  setup(props, { emit, expose }) {
    const store = useMatchSharingStore();
    const toast = useToast();
    const msg = (key: string, params?: Record<string, unknown>) =>
      t(`matchshare.${key}`, params);

    const root = ref<HTMLElement | null>(null);

    /** Bring the consent explanation into view when another switch in the
     *  pane sent the user here (Settings mesh switch, not yet consented). */
    async function focusControl(): Promise<void> {
      await nextTick();
      root.value?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      root.value?.focus?.();
    }

    onMounted(() => {
      // Always re-read the Rust record on mount; never trust a cached/local
      // hint. A failed read is surfaced (error + retry) and enables nothing.
      void store.load();
    });

    /** One explicit answer: grant (or re-grant) the current version, or
     *  revoke. The onboarding item is marked configured only after the shell
     *  confirms the write — a failed write is not an answer. */
    async function answer(grant: boolean): Promise<void> {
      const next = grant ? await store.setConsent() : await store.revoke();
      if (next) {
        markConfigured("matchSharing");
        emit("answered", grant);
      } else if (store.error) {
        toast.error(msg("saveError", { message: store.error }));
      }
    }

    /** Status line for the current confirmed state, with the version shown
     *  when one is on record. */
    const status = computed(() => {
      const s = store.state;
      if (!s) return null;
      if (s.enabled) {
        return { key: "statusGranted", params: { version: s.currentVersion } };
      }
      if (store.isStale && s.consentVersion != null) {
        return {
          key: "statusStale",
          params: { version: s.consentVersion, current: s.currentVersion },
        };
      }
      if (s.consentVersion == null && s.revokedAt) {
        return { key: "statusRevoked", params: {} };
      }
      return { key: "statusDenied", params: {} };
    });

    expose({ focusControl });

    return () => {
      const s = store.state;
      const isStale = store.isStale;
      const busy = store.busy;
      const failed = store.error != null;
      return (
        <section
          ref={root}
          tabindex="-1"
          class="match-sharing-consent"
          data-ns={props.ns}
          data-state={s ? (s.enabled ? "granted" : isStale ? "stale" : "off") : "unknown"}
        >
          <h3 class="match-sharing-consent__title">{msg("title")}</h3>
          <p class="match-sharing-consent__desc">{msg("intro")}</p>

          <div class="match-sharing-consent__details">
            <div class="match-sharing-consent__block">
              <h4 class="match-sharing-consent__subtitle">{msg("sharingTitle")}</h4>
              <ul class="match-sharing-consent__list">
                <li>{msg("shared1")}</li>
                <li>{msg("shared2")}</li>
              </ul>
            </div>
            <div class="match-sharing-consent__block">
              <h4 class="match-sharing-consent__subtitle">{msg("notSharedTitle")}</h4>
              <p class="match-sharing-consent__desc">{msg("notShared")}</p>
            </div>
          </div>
          <p class="match-sharing-consent__desc">{msg("purpose")}</p>
          <p class="match-sharing-consent__desc">{msg("timing")}</p>
          <p class="match-sharing-consent__desc">{msg("decline")}</p>
          <p class="match-sharing-consent__desc">{msg("revoke")}</p>


          {failed && s ? (
            <p class="match-sharing-consent__error" role="alert">
              {msg(store.errorKind === "read" ? "loadError" : "saveError", {
                message: store.error,
              })}
            </p>
          ) : null}
          {failed && s && store.errorKind === "read" ? (
            <div class="match-sharing-consent__actions">
              <HkButton
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void store.load()}
              >
                {msg("retry")}
              </HkButton>
            </div>
          ) : null}

          {/* The one switch. Off until the shell confirms consent at the
              current version; disabled while a read/write is in flight or
              when no state could be read (nothing to consent to). */}
          <div class="stats-prefs match-sharing-consent__toggle">
            <div class="stats-prefs__row">
              <span class="stats-prefs__row-text">
                <span class="stats-prefs__row-label">{msg("toggleLabel")}</span>
                <span class="stats-prefs__row-desc">{msg("toggleHint")}</span>
              </span>
              <HkSwitch
                modelValue={s?.enabled === true}
                disabled={busy || s == null}
                ariaLabel={msg("toggleLabel")}
                onUpdate:modelValue={(value: boolean) => {
                  // Flipping ON while stale re-grants the current version;
                  // flipping OFF revokes.
                  void answer(value);
                }}
              />
            </div>
          </div>

          {busy && !s ? (
            <HkSettingsHint>{msg("loading")}</HkSettingsHint>
          ) : null}
          {!s && failed && !busy ? (
            <HkSettingsHint>{msg("statusUnknown")}</HkSettingsHint>
          ) : null}

          {!s && failed && !busy ? (
            <div class="match-sharing-consent__actions">
              <HkSettingsHint>{msg("loadError", { message: store.error ?? "" })}</HkSettingsHint>
              <HkButton size="sm" variant="secondary" onClick={() => void store.load()}>
                {msg("retry")}
              </HkButton>
            </div>
          ) : null}

          {s && status.value ? (
            <div class="match-sharing-consent__status">
              <HkSettingsHint>
                {t(`matchshare.${status.value.key}`, status.value.params)}
                {s.enabled && s.acceptedAt
                  ? " · " + msg("acceptedAt", { date: formatInstant(s.acceptedAt) })
                  : ""}
              </HkSettingsHint>
              {isStale ? (
                <HkButton
                  size="sm"
                  variant="primary"
                  loading={busy}
                  disabled={busy}
                  onClick={() => void answer(true)}
                >
                  {msg("reconsent")}
                </HkButton>
              ) : null}
            </div>
          ) : null}
        </section>
      );
    };
  },
});

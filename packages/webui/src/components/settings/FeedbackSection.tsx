import { computed, defineComponent, onMounted, ref } from "vue";
import { getVersion } from "@tauri-apps/api/app";
import { Copy, ExternalLink, FolderSearch, History, PackageOpen, ShieldAlert } from "@lucide/vue";

import { HkButton, HkIconButton, HkModal, HkSectionHeader, HkSettingsGroup, HkSettingsHint, HkSpinner, HkSwitch, useToast } from "@celestia-island/hikari";

import { api, type LogsOverview } from "@/api";
import { useAccountStore } from "@/stores/account";
import { usePerfHudStore } from "@/stores/perfHud";
import { t, type Locale } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import { useClipboard } from "@/composables/useClipboard";
import ErrorCard from "@/components/base/ErrorCard";
import { openExternal } from "@/utils/openExternal";
import "./FeedbackSection.scss";

/** One Intl formatter per visited locale (same caching idiom as
 *  ChangelogSection — re-rendering on locale switch is fine, re-parsing
 *  the formatter per row is not). */
const dateTimeFormatters = new Map<Locale, Intl.DateTimeFormat>();

function formatDateTime(locale: Locale, iso?: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  let fmt = dateTimeFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    dateTimeFormatters.set(locale, fmt);
  }
  return fmt.format(date);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // Round at display precision, then bump the unit at the boundary — a
  // 1023.99 KiB file must read "1.0 MB", never "1024 KB".
  let text = value >= 100 || unit === 0 ? Math.round(value) : Number(value.toFixed(1));
  if (text >= 1024 && unit < units.length - 1) {
    text = 1;
    unit += 1;
  }
  return `${text} ${units[unit]}`;
}

/**
 * FeedbackSection — the settings' 问题反馈 pane. Feedback itself lives on
 * the online form (wowsp.langyo.xyz/feedback): this pane surfaces the
 * app's daily-rolling diagnostics log locally (reveal the newest file,
 * copy the tail, export a zip bundle to attach there) and hands off with
 * the local build identity prefilled into the form.
 */
const WEB_FORM_URL = "https://wowsp.langyo.xyz/feedback";

export default defineComponent({
  name: "FeedbackSection",
  setup() {
    const toast = useToast();
    const accounts = useAccountStore();
    const perfHud = usePerfHudStore();
    const lang = useLanguage();
    const { copy } = useClipboard();

    const version = ref("");
    onMounted(async () => {
      // Running build, for the web form's prefilled version field
      // (browser dev keeps "" — the console then shows its configured
      // latest version instead).
      try {
        version.value = await getVersion();
      } catch {
        // Browser dev mode — no Tauri runtime.
      }
    });

    /** The web links' shared prefill query: the local build identity and
     *  the UI locale (so the form — and its privacy note — open in the
     *  language the user already chose in the app), plus the active
     *  account's server + game-ID row. The console prefills its form from
     *  these and keeps the identity across view switches. */
    function webFormQuery(): URLSearchParams {
      const q = new URLSearchParams({
        version: version.value,
        sysinfo: `desktop ${navigator.platform || "unknown"}`,
        channel: "desktop",
        lang: lang.uiLocale.value,
      });
      // The active account prefills the form's server + game-ID row.
      const active = accounts.activeAccount;
      if (active) {
        q.set("server", active.realm);
        q.set("game_id", String(active.accountId));
      }
      return q;
    }

    const webFormUrl = computed(() => `${WEB_FORM_URL}?${webFormQuery().toString()}`);

    const overview = ref<LogsOverview | null>(null);
    // Starts true: mount always kicks a load onMounted, so the first render
    // already shows the spinner instead of flashing the error block.
    const loading = ref(true);
    const error = ref("");
    const revealing = ref(false);
    const copying = ref(false);
    const exporting = ref(false);

    async function refresh() {
      loading.value = true;
      error.value = "";
      try {
        overview.value = await api.logsOverview();
      } catch (e) {
        error.value = (e as Error).message || String(e);
      } finally {
        loading.value = false;
      }
    }

    // Fresh read on every entry: the pane unmounts when its section loses
    // focus (the settings shell renders only the active slot) or when the
    // settings surface closes, so mount IS the reopen event — sizes and
    // file counts drift while the app runs.
    onMounted(() => void refresh());

    const latest = computed(() => overview.value?.latest ?? null);
    const retainedCount = computed(() => (overview.value?.files.length ?? 0) + (latest.value ? 1 : 0));

    async function revealLatest() {
      revealing.value = true;
      try {
        await api.logsRevealLatest();
      } catch (e) {
        toast.error(`${t("settings.feedbackReveal")}\n${(e as Error).message || e}`);
      } finally {
        revealing.value = false;
      }
    }

    async function copyTail() {
      copying.value = true;
      try {
        const tail = await api.logsReadTail();
        await copy(tail);
      } catch (e) {
        toast.error(`${t("settings.feedbackCopyTail")}\n${(e as Error).message || e}`);
      } finally {
        copying.value = false;
      }
    }

    /** The hardware-consent dialog. The full export sweeps the machine's
     *  identifying hardware data (disk / RAM / board serials, every NIC's
     *  MAC, …), so it ONLY runs after this explicit disclosure. The
     *  log-only export is the primary (default) action, the full export
     *  an explicit secondary choice, and Cancel keeps everything local. */
    const exportArmed = ref(false);

    async function exportBundle(includeHardware: boolean) {
      exportArmed.value = false;
      exporting.value = true;
      try {
        const path = await api.logsExportBundle(includeHardware);
        toast.success(`${t("settings.feedbackExported")}\n${path}`);
      } catch (e) {
        toast.error(`${t("settings.feedbackExport")}\n${(e as Error).message || e}`);
      } finally {
        exporting.value = false;
      }
    }

    /** The web form's history view, focused with the SAME identity prefill
     *  as the form link above (?focus=history lands the console on it; the
     *  lookup credential itself is the browser's saved token — the app has
     *  no copy of it). */
    function openHistory() {
      const q = webFormQuery();
      q.set("focus", "history");
      void openExternal(`${WEB_FORM_URL}?${q.toString()}`);
    }

    return () => (
      <>
      <HkSettingsGroup>
        {/* The head row is hikari's HkSectionHeader (level h2 keeps the
            group-title rung; the actions lane carries the refresh). */}
        <HkSectionHeader level="h2" title={t("settings.feedback")}>
          {{
            actions: () => (
              <HkButton
                size="sm"
                loading={loading.value}
                disabled={loading.value}
                onClick={() => void refresh()}
              >
                {t("settings.feedbackRefresh")}
              </HkButton>
            ),
          }}
        </HkSectionHeader>
        <HkSettingsHint>{t("settings.feedbackHint")}</HkSettingsHint>

        {loading.value && !overview.value ? (
          <div class="feedback__state">
            <HkSpinner size="sm" />
            <span class="feedback__state-text">{t("settings.feedbackLoading")}</span>
          </div>
        ) : !overview.value ? (
          /* Logs-overview fetch failure — the standard error card: the
             localized sentence leads, the raw failure rides in the pane. */
          <ErrorCard
            error={error.value}
            description={t("settings.feedbackFailed")}
            retry={() => void refresh()}
          />
        ) : !latest.value ? (
          <p class="feedback__empty">{t("settings.feedbackNoLogs")}</p>
        ) : (
          <>
          {/* A failed refresh keeps the stale card on screen — the error
              card rides above it instead of blanking the pane; the
              header's refresh button is the retry. */}
          {error.value ? (
            <ErrorCard error={error.value} description={t("settings.feedbackFailed")} />
          ) : null}
          <div class="feedback__card">
            <div class="feedback__row">
              <span class="feedback__label">{t("settings.feedbackLatestLog")}</span>
              <span class="feedback__file" data-hint={latest.value.name}>{latest.value.name}</span>
              <span class="feedback__meta">
                {formatBytes(latest.value.sizeBytes)}
                {formatDateTime(lang.uiLocale.value, latest.value.modified)
                  ? ` · ${formatDateTime(lang.uiLocale.value, latest.value.modified)}`
                  : ""}
              </span>
            </div>
            <div class="feedback__row">
              <span class="feedback__label">{t("settings.feedbackLogDir")}</span>
              <span class="feedback__dir" data-hint={overview.value?.dir}>
                {overview.value?.dir}
              </span>
              <HkIconButton
                size={24}
                variant="ghost"
                aria-label={t("common.clickToCopy")}
                onClick={() => void copy(overview.value?.dir ?? "")}
              >
                <Copy size={14} />
              </HkIconButton>
            </div>
            <p class="feedback__note">
              {t("settings.feedbackRetained", {
                count: String(retainedCount.value),
                size: formatBytes(overview.value?.totalBytes ?? 0),
                max: String(overview.value?.retainedMax ?? 0),
              })}
            </p>
          </div>
          </>
        )}

        <div class="feedback__actions">
          <HkButton
            variant="primary"
            size="sm"
            loading={revealing.value}
            disabled={revealing.value || !latest.value}
            onClick={() => void revealLatest()}
          >
            <FolderSearch size={14} />
            {t("settings.feedbackReveal")}
          </HkButton>
          <HkButton
            size="sm"
            loading={copying.value}
            disabled={copying.value || !latest.value}
            onClick={() => void copyTail()}
          >
            {t("settings.feedbackCopyTail")}
          </HkButton>
          <HkButton
            size="sm"
            loading={exporting.value}
            disabled={exporting.value || !latest.value}
            onClick={() => (exportArmed.value = true)}
          >
            <PackageOpen size={14} />
            {t("settings.feedbackExport")}
          </HkButton>
        </div>

        {/* The perf HUD's session-only toggle (stores/perfHud): packaged
            release builds start dark, dev builds start lit, and this flip
            lives only until the app closes — the switch exists because a
            packaged build has neither DevTools nor the old localStorage
            flag to reach the overlay any more. */}
        <div class="feedback__perf">
          <div class="feedback__perf-text">
            <span class="feedback__label">{t("settings.perfHudToggle")}</span>
            <span class="feedback__perf-hint">{t("settings.perfHudHint")}</span>
          </div>
          <HkSwitch
            modelValue={perfHud.enabled}
            onUpdate:modelValue={(v: boolean) => perfHud.setEnabled(v)}
          />
        </div>

        <HkSettingsHint>{t("settings.feedbackOnlineHint")}</HkSettingsHint>
        <div class="feedback__actions">
          <HkButton
            variant="primary"
            size="sm"
            onClick={() => void openExternal(webFormUrl.value)}
          >
            <ExternalLink size={14} />
            {t("settings.feedbackWeb")}
          </HkButton>
          <HkButton size="sm" onClick={openHistory}>
            <History size={14} />
            {t("settings.feedbackHistoryBtn")}
          </HkButton>
          <HkButton size="sm" onClick={() => void openExternal(t("about.links.issues"))}>
            GitHub Issues
          </HkButton>
          <HkButton size="sm" onClick={() => void openExternal(t("about.links.qqGroup"))}>
            {t("settings.feedbackQqGroup")}
          </HkButton>
        </div>

        <HkModal
          modelValue={exportArmed.value}
          onUpdate:modelValue={(v: boolean) => {
            if (!v) exportArmed.value = false;
          }}
          title={t("settings.feedbackHwTitle")}
          width="34rem"
          footerActions={[
            {
              label: t("settings.feedbackHwCancel"),
              variant: "secondary",
              onClick: () => (exportArmed.value = false),
            },
            {
              label: t("settings.feedbackHwExportFull"),
              variant: "secondary",
              disabled: exporting.value,
              onClick: () => void exportBundle(true),
            },
            {
              label: t("settings.feedbackHwExportLogs"),
              variant: "primary",
              loading: exporting.value,
              onClick: () => void exportBundle(false),
            },
          ]}
        >
          <div class="feedback-hw">
            <div class="feedback-hw__lead">
              <span class="feedback-hw__icon">
                <ShieldAlert size={16} />
              </span>
              <p class="feedback-hw__desc">{t("settings.feedbackHwDesc")}</p>
            </div>
            <ul class="feedback-hw__items">
              <li>{t("settings.feedbackHwItemModels")}</li>
              <li>{t("settings.feedbackHwItemSerial")}</li>
              <li>{t("settings.feedbackHwItemVolumes")}</li>
              <li>{t("settings.feedbackHwItemEnv")}</li>
              <li>{t("settings.feedbackHwItemDriver")}</li>
            </ul>
            <p class="feedback-hw__note">{t("settings.feedbackHwPrivacy")}</p>
            <p class="feedback-hw__note">{t("settings.feedbackHwLogsNote")}</p>
            <p class="feedback-hw__uac">{t("settings.feedbackHwUac")}</p>
          </div>
        </HkModal>
      </HkSettingsGroup>
      </>
    );
  },
});

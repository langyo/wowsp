/** The entry-clients window — the merged install tag's click-through:
 *  EVERY configured client in one list, each with its basic info (kind ·
 *  realm, path, the mod tree's total disk usage) and THIS entry's install
 *  state. Answers "installed where?" without leaving the detail pane.
 *
 *  The state column reads the SAME per-client derivation as the detail
 *  head's tag (`entryClientStatuses`): installed / needs-update /
 *  not-applicable / not-installed, so a stale or realm-excluded record
 *  can no longer read as a healthy "已安装" here while the tag above says
 *  待更新 (2026-12-02 isolation audit). The LEFT-SIDEBAR client — the one
 *  the whole pane speaks for — is marked 当前客户端. */
import { computed, defineComponent, ref, watch, type PropType } from "vue";
import { HardDrive, FolderOpen } from "@lucide/vue";
import { HkModal, HkScrollContainer } from "@celestia-island/hikari";

import AppTag from "@/components/base/AppTag";

import { useConfigStore } from "@/stores/config";
import {
  api,
  type ClientUsage,
  type GameInstall,
  type ModInstallRecord,
} from "@/api";
import { formatBytes } from "@/components/settings/useSettingsUpdatesState";
import { sameGamePath } from "@/utils/gamePath";
import { t } from "@/i18n";
import type { EntryClientState } from "@/features/modhub/entryClients";
import { localized } from "./display";
import type { ModHubCtx } from "./useModHub";

interface ClientRow {
  install: GameInstall;
  record: ModInstallRecord | undefined;
  /** The shared per-client state derivation (the detail tag's own). */
  state: EntryClientState;
  /** This row IS the client the left sidebar currently selects. */
  active: boolean;
  usage: ClientUsage | null;
  usageFailed: boolean;
}

export const EntryClientsWindow = defineComponent({
  name: "EntryClientsWindow",
  props: {
    ctx: { type: Object as PropType<ModHubCtx>, required: true },
  },
  setup(props) {
    const config = useConfigStore();
    const usageByPath = ref<Record<string, ClientUsage>>({});
    const failedPaths = ref<Record<string, boolean>>({});
    let fetchEpoch = 0;

    const entry = computed(() => props.ctx.entryClientsWindow.value.entry);
    const open = computed(() => props.ctx.entryClientsWindow.value.open);

    const rows = computed<ClientRow[]>(() => {
      const e = entry.value;
      if (!e) return [];
      // The detail tag's own derivation (one source of truth): a record
      // that is stale or on a realm-excluded client must not render as a
      // healthy install in this window.
      return props.ctx.entryClientStatuses(e).map((s) => ({
        install: s.install,
        record: s.record,
        state: s.state,
        active: sameGamePath(s.install.path, props.ctx.gameRoot.value),
        usage: usageByPath.value[s.install.path] ?? null,
        usageFailed: failedPaths.value[s.install.path] === true,
      }));
    });

    watch(open, (now) => {
      if (!now) return;
      // Stat-only walks per client — parallel, one epoch guard so a quick
      // close/open cannot let a stale pass write over the fresh one.
      const mine = ++fetchEpoch;
      for (const install of config.installs) {
        api.modHubClientUsage(install.path).then(
          (usage) => {
            if (mine !== fetchEpoch) return;
            usageByPath.value = { ...usageByPath.value, [install.path]: usage };
          },
          () => {
            if (mine !== fetchEpoch) return;
            failedPaths.value = { ...failedPaths.value, [install.path]: true };
          },
        );
      }
    });

    return () => {
      const e = entry.value;
      if (!e) return null;
      return (
        <HkModal
          modelValue={open.value}
          onUpdate:modelValue={(v: boolean) => (v ? null : props.ctx.closeEntryClients())}
          title={t("resources.entryClients.title", {
            name: (e && (localized(e).name || e.nameEn)) || "",
          })}
          width="44rem"
        >
          <HkScrollContainer class="entry-clients__scroll">
            <div class="entry-clients">
              {rows.value.map((row) => (
                <div
                  key={row.install.path}
                  class={[
                    "entry-clients__client",
                    row.active && "entry-clients__client--active",
                  ]}
                >
                  <div class="entry-clients__head">
                    <span class="entry-clients__label">
                      {props.ctx.clientLabelOf(row.install)}
                      {row.active && (
                        <AppTag class="entry-clients__current" tone="primary">
                          {t("resources.entryClients.current")}
                        </AppTag>
                      )}
                    </span>
                    {row.state === "installed" ? (
                      <AppTag class="entry-clients__state" tone="success" mono>
                        {t("resources.installedBadge")} ·{" "}
                        {row.record?.version ?? ""}
                      </AppTag>
                    ) : row.state === "needsUpdate" ? (
                      <AppTag class="entry-clients__state" tone="warning" mono>
                        {t("resources.entryClients.stale", {
                          version: row.record?.version ?? "",
                        })}
                      </AppTag>
                    ) : row.state === "unsupported" ? (
                      <AppTag class="entry-clients__state" face="outline">
                        {t("resources.entryClients.unsupported")}
                      </AppTag>
                    ) : (
                      <AppTag class="entry-clients__state" face="outline">
                        {t("resources.entryClients.notInstalled")}
                      </AppTag>
                    )}
                  </div>
                  <div class="entry-clients__meta">
                    <span class="entry-clients__meta-item">
                      <FolderOpen size={12} />
                      <span class="entry-clients__path">{row.install.path}</span>
                    </span>
                    <span class="entry-clients__meta-item">
                      <HardDrive size={12} />
                      {row.usage
                        ? t("resources.entryClients.usage", {
                            size: formatBytes(row.usage.totalBytes),
                            files: row.usage.files,
                          })
                        : row.usageFailed
                          ? t("resources.entryClients.usageFailed")
                          : "…"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </HkScrollContainer>
        </HkModal>
      );
    };
  },
});

/** ResourcesView mounts one window for the view's lifetime. */
export function renderEntryClientsWindow(ctx: ModHubCtx) {
  return <EntryClientsWindow ctx={ctx} />;
}

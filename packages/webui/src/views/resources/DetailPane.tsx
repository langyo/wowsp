/** The Resources view's right-hand detail pane — plain render functions
 *  taking the view context (they render INSIDE ResourcesView's own tree,
 *  so the pane vnodes stay children of the view component). One function
 *  per selection mode; renderPane narrows the union and dispatches. */
import {
  AlertTriangle,
  Ban,
  Boxes,
  CircleCheck,
  Ellipsis,
  ExternalLink,
  FolderOpen,
  FolderSearch,
  ImageIcon,
  Link2,
  ListTree,
  MousePointerClick,
  Puzzle,
  Trash2,
  User,
} from "@lucide/vue";
import {
  HkButton,
  HkExpansionPanel,
  HkIconButton,
  HkImagePreview,
  HkProgressBar,
  HMenu,
  HkScrollContainer,
  HkSpinner,
  HkSwitch,
  HkTable,
  HkTabs,
} from "@celestia-island/hikari";

import type { CatalogEntry, InstalledMod, ForeignModUnit, ModInstallRecord, PackagePlanEntry, TextureAnalysis } from "@/api";
import AppTag from "@/components/base/AppTag";
import ErrorCard from "@/components/base/ErrorCard";
import { KIND_META, catIcon, isCatalogCat } from "@/features/modhub/taxonomy";
import { listedEntries } from "@/features/modhub/catalogListed";
import {
  activeClientStatusOf,
  otherClientInstallsOf,
} from "@/features/modhub/entryClients";
import { installScopePlan } from "@/features/modhub/installScope";
import { applicableRealms, serverScopeOf } from "@/features/modhub/servers";
import type { UnitRelation } from "@/features/modhub/unitRelations";
import AssetPreview from "@/features/modhub/AssetPreview";
import CatalogPreviewMedia from "@/features/modhub/CatalogPreview";
import { installFolderName } from "@/utils/installLabel";
import { openExternal } from "@/utils/openExternal";
import { mediaImageUrl } from "@/utils/media";
import { t } from "@/i18n";
import {
  bigOfKind,
  catalogKb,
  discussionUrl,
  installerLabel,
  kindLabel,
  localized,
  presetDesc,
  presetLabel,
  presetSwitched,
  realmLabel,
  relationSourceLabel,
  tagLabel,
  texLabel,
} from "./display";
import { commonRootDir, splitGameRootFiles } from "./fileTree";
import { renderLayerDetail } from "./LayerStack";
import { isStagedPreviewCat } from "./useModHub";
import type { ResourcesCtx } from "./context";
import type { TextureComponent } from "./types";

/** Compact breakdown of a texture-override tree — category / nation /
 *  species tags, the covered ship units, file-kind counts. Shared by the
 *  installed pane and the install plan card. */
function renderTexAnalysis(a: TextureAnalysis) {
  const tags = [
    ...a.categories.map((c) => ({
      key: `cat-${c}`,
      text: texLabel("cat", c),
      cls: "tex-tag--cat",
    })),
    ...a.nations.map((n) => ({ key: `nat-${n}`, text: texLabel("nation", n), cls: "" })),
    ...a.species.map((s) => ({ key: `spc-${s}`, text: texLabel("species", s), cls: "" })),
    ...a.spaceNames.slice(0, 2).map((s) => ({ key: `space-${s}`, text: s, cls: "" })),
  ];
  const shownShips = a.ships.slice(0, 4);
  const meta = [
    t(a.truncated ? "resources.tex.filesOver" : "resources.tex.files", {
      count: a.fileCount,
    }),
    ...a.fileKinds.slice(0, 4).map((k) => `${k.ext} ${k.count}`),
  ].join(" · ");
  return (
    <div class="tex-analysis">
      {tags.length > 0 && (
        <div class="tex-analysis__tags">
          {tags.map((tag) => (
            <AppTag key={tag.key} tone={tag.cls === "tex-tag--cat" ? "primary" : "default"}>
              {tag.text}
            </AppTag>
          ))}
        </div>
      )}
      {shownShips.length > 0 && (
        <div class="tex-analysis__ships" data-hint={a.ships.join("\n")}>
          {shownShips.map((s) => (
            <AppTag key={s} tone="default" mono>
              {s}
            </AppTag>
          ))}
          {a.ships.length > shownShips.length && (
            <AppTag tone="default" mono>
              {t("resources.tex.moreShips", { count: a.ships.length - shownShips.length })}
            </AppTag>
          )}
        </div>
      )}
      <div class="tex-analysis__meta">{meta}</div>
    </div>
  );
}

/** The detail head's ⋯ menu: open the unit's folder in the OS file
 *  manager, jump to the online thread, open the file-list window. Shared
 *  by the catalog and installed panes; a null action disables its item. */
function renderDetailMenu(
  ctx: ResourcesCtx,
  actions: { reveal: (() => void) | null; onlineUrl: string | null; files: (() => void) | null },
) {
  return (
    <span class="mod-detail__menu" ref={ctx.fileWindow.detailMenuAnchor}>
      <HkIconButton
        size={24}
        variant="ghost"
        data-hint={t("resources.detailMenu")}
        aria-label={t("resources.detailMenu")}
        onClick={() =>
          (ctx.fileWindow.detailMenuOpen.value = !ctx.fileWindow.detailMenuOpen.value)
        }
      >
        <Ellipsis size={15} />
      </HkIconButton>
      <HMenu
        variant="popup"
        title={t("resources.detailMenu")}
        open={ctx.fileWindow.detailMenuOpen.value}
        anchorRef={ctx.fileWindow.detailMenuAnchor.value}
        placement="bottom-end"
        items={[
          {
            key: "open-path",
            label: t("resources.actionOpenPath"),
            icon: FolderOpen,
            disabled: !actions.reveal,
          },
          {
            key: "online",
            label: t("resources.actionOnlinePage"),
            icon: ExternalLink,
            disabled: !actions.onlineUrl,
          },
          {
            key: "files",
            label: t("resources.actionFileList"),
            icon: ListTree,
            disabled: !actions.files,
          },
        ]}
        // HMenu emits the item key as the first argument (hikari: emit("select", item.key, item)).
        onSelect={(key: string | number) => {
          ctx.fileWindow.detailMenuOpen.value = false;
          if (key === "open-path") actions.reveal?.();
          else if (key === "online" && actions.onlineUrl) openExternal(actions.onlineUrl);
          else if (key === "files") actions.files?.();
        }}
        onUpdate:open={(v: boolean) => (ctx.fileWindow.detailMenuOpen.value = v)}
      />
    </span>
  );
}

/** Open the on-disk folder behind a detail pane: an explicit rel path
 *  (installed pane) or the ledger record's common root (catalog pane);
 *  an empty bin version lets the backend resolve the current one. */
function revealUnit(ctx: ResourcesCtx, record: ModInstallRecord | null, relPath: string) {
  void ctx.fileWindow.reveal(
    record?.binVersion ?? "",
    relPath ||
      (record ? commonRootDir(splitGameRootFiles(record.files).resMods) : ""),
  );
}

/** The online catalog pane's staged payload preview: material entries
 *  (skins, UI reskins, voice packs, models) carry no previewable payload
 *  until their packages are staged into the app's preview cache, so this
 *  section gates the SAME AssetPreview facility the layer pane uses behind
 *  an explicit download CTA — idle at the CTA, staging with the shared-bus
 *  progress bar (keyed `preview:<id>`, the file-list window's channel),
 *  ready at the catalog source's gallery/voice list, error at the standard
 *  card with the CTA again. Video entries keep their play-gated standard
 *  clip above; function categories never stage, and bundled /
 *  empty-package entries have nothing to download. */
function renderCatalogStagedPreview(ctx: ResourcesCtx, entry: CatalogEntry) {
  if (!isStagedPreviewCat(entry.category) || entry.bundled || entry.packages.length === 0) {
    return null;
  }
  const staged = ctx.catalogStaged.value.get(entry.id);
  const audio = entry.category === "voice" || entry.category === "audio";
  const progressEntry = ctx.progresses.value.get(`preview:${entry.id}`);
  // The layer pane's section vocabulary labels the block: voice packs
  // speak the audio pair, every other staged category the texture one.
  const titleKey = audio
    ? "resources.layers.audioTitle"
    : "resources.layers.textureTitle";
  const hintKey = audio
    ? "resources.layers.audioHint"
    : "resources.layers.textureHint";
  const cta = (
    <HkButton
      size="sm"
      variant="secondary"
      loading={staged?.state === "staging"}
      data-hint={t("resources.fileListPreviewSize", { kb: catalogKb(entry) })}
      onClick={() => ctx.stageCatalogAssets(entry)}
    >
      {t("resources.previewStageCta")}
    </HkButton>
  );
  return (
    <div class="layer-detail__preview">
      <span class="layer-detail__label">{t(titleKey)}</span>
      <p class="mod-detail__hint">{t(hintKey)}</p>
      {staged?.state === "ready" ? (
        <AssetPreview
          source="catalog"
          catalogModId={entry.id}
          catalogPreset={ctx.activePreset(entry)}
          mode={audio ? "audio" : "image"}
        />
      ) : staged?.state === "error" ? (
        <>
          <ErrorCard error={staged.error ?? null} />
          {cta}
        </>
      ) : (
        <>
          {cta}
          {staged?.state === "staging" && (
            <>
              <p class="mod-detail__hint">{t("resources.fileListBuilding")}</p>
              {/* The staged download rides the SAME progress-bar pattern
                  as the install flow above (the backend emits its counters
                  under the `preview:` key on the shared bus). */}
              {progressEntry && (
                <HkProgressBar
                  value={
                    progressEntry.total > 0
                      ? Math.min(100, (progressEntry.received / progressEntry.total) * 100)
                      : 12
                  }
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

function renderCatalogDetail(ctx: ResourcesCtx, entry: CatalogEntry) {
  const text = localized(entry);
  // Folded style families pair through superseded legacy ids too.
  const record = ctx.recordOfEntry(entry);
  const foreignCopy = ctx.foreignCopyOf(entry);
  const upToDate = !!record && record.version === entry.version;
  const busyState = ctx.busy.value.get(entry.id);
  // The batch pass registers its items as "update" — same busy look.
  const busyInstall = busyState === "install" || busyState === "update";
  const busyUninstall = busyState === "uninstall";
  const progressEntry = ctx.progresses.value.get(entry.id);
  // The install ACTION SCOPE: the footer offers ONE toggle-dependent
  // button by default, and TWO explicit actions (全客户端 / 本客户端) only
  // in the partial state — the entry already on some detected clients but
  // missing (or stale) on others. A lone 安装 loses its meaning there
  // (user report 2026-11-25), so both scopes are spelled out.
  const clientStatuses = ctx.entryClientStatuses(entry);
  const plan = installScopePlan(clientStatuses, ctx.gameRoot.value);
  // The SELECTED client (the left sidebar's active install) — every
  // per-client fact the pane shows speaks for THIS client first. The
  // status row is null when the active root is the running client's
  // fallback folder (not a configured install); the ledger record above
  // still answers for that root.
  const thisClientStatus = activeClientStatusOf(clientStatuses, ctx.gameRoot.value);
  // The selected client's own state: its status row when the root is a
  // configured install, else the ledger record's verdict on that root.
  const thisClientState =
    thisClientStatus?.state ??
    (record ? (upToDate ? "installed" : "needsUpdate") : "notInstalled");
  // Current-version installs on the OTHER clients — an aside under the
  // selected client's state, never a stand-in for it.
  const installedElsewhere = otherClientInstallsOf(clientStatuses, ctx.gameRoot.value);
  // The selected client's install row (the footer's per-client hint).
  const thisClientInstall = thisClientStatus?.install ?? null;
  // The selected client's label: the configured install's kind · realm,
  // or the folder name when the active root is the running client's
  // fallback (it has no install row to name).
  const thisClientLabel = thisClientInstall
    ? ctx.clientLabelOf(thisClientInstall)
    : installFolderName(ctx.gameRoot.value);
  // The scheme the install actions apply (the first scheme is the default).
  const installPreset = entry.presets?.length
    ? ctx.selectedPreset.value || entry.presets[0].id
    : undefined;
  // The preset DRIFT (the selected scheme differs from the installed one)
  // applies to BOTH scopes: the all-clients action writes the same switched
  // scheme, so it shares the warning voice, and the this-client action's
  // label becomes save-&-reinstall instead of the plain scope wording.
  const presetDrifted = presetSwitched(entry, record, ctx.activePreset(entry));
  // The partial-state pair of labels, resolved in the render body: the
  // per-scope button texts are plan output, so a stray re-render cannot
  // desync them from the plan that decided to show the buttons at all.
  const allScopeLabel =
    plan.showAllClients && plan.allLabel !== null ? t(plan.allLabel) : null;
  const thisScopeLabel = plan.showAllClients
    ? busyInstall
      ? t("resources.installingMod")
      : presetDrifted
        ? t("resources.presetApplyReinstall")
        : t(plan.thisLabel)
    : null;
  const url = discussionUrl(entry.discussion);
  const kb = catalogKb(entry);
  const CatIcon = catIcon(entry.category);
  // The scheme on the pane drives BOTH the preview image and the note
  // under the buttons — folded style families carry one screenshot and
  // their variant caveats per scheme, so flipping the button group
  // swaps them; plain entries and note-less schemes fall back to the
  // entry-level media.
  const activeScheme =
    (entry.presets ?? []).find((p) => p.id === ctx.activePreset(entry)) ??
    null;
  const schemeNote = activeScheme ? presetDesc(activeScheme) : "";
  const previewSrc = activeScheme?.preview ?? entry.preview;
  // Server-applicability: ONE tag above the fold — universal folds to
  // 通用, a subset enumerates its realms inside the same tag; the tooltip
  // spells the full list (universal folds to all five).
  const scope = serverScopeOf(entry.servers);
  const realms = applicableRealms(entry.servers);
  return (
    <div class="mod-detail">
      <div class="mod-detail__head">
        <span class="mod-row__tile mod-row__tile--cat mod-row__tile--lg">
          <CatIcon size={24} />
        </span>
        <div class="mod-detail__id">
          <div class="mod-detail__name">{text.name || entry.title || entry.nameEn}</div>
          <div class="mod-detail__en">{entry.nameEn}</div>
        </div>
        {renderDetailMenu(ctx, {
          // Open-path points at the ON-DISK folder of a WoWSP-managed
          // install — grayed out until the entry actually has one.
          reveal: record && ctx.gameRoot.value
            ? () => revealUnit(ctx, record, "")
            : null,
          onlineUrl: url || null,
          files: () => ctx.fileWindow.openForEntry(entry),
        })}
      </div>
      {/* Pane body scroller: hikari's scroll container owns the scrollbar
          (overlay track); the body scrolls inside its viewport. */}
      <HkScrollContainer class="mod-detail__scroll">
        <div class="mod-detail__inner">
        {foreignCopy && (
          <div class="mod-detail__foreign-copy">
            {t("resources.foreignCopy", {
              source: installerLabel(foreignCopy.installer),
            })}
          </div>
        )}
        <div class="mod-detail__badges">
          {isCatalogCat(entry.category) && (
            <AppTag face="outline">{t(`resources.cat.${entry.category}`)}</AppTag>
          )}
          {/* ONE state tag that speaks for the SELECTED client: the left
              sidebar's install decides what it reads. Installed here →
              已安装 · <selected client> (+ the other current clients);
              a stale record here → 待更新 · <selected client>; missing
              here while another client carries it → 本客户端未安装 ·
              已装于 … . The old merged tag read "已安装" off ANY client's
              record, so a mod absent on the selected client still claimed
              to be installed (user report 2026-12-02: the right pane must
              show the left selection's state). Falls back to the plain
              server-applicability tag when nothing is installed anywhere
              or the entry does not apply here. EVERY state opens the
              per-client window, so "installed where?" stays one click
              away. */}
          {(() => {
            const openClients = () => ctx.openEntryClients(entry);
            const installedOn = clientStatuses
              .filter((s) => s.state === "installed")
              .map((s) => s.install);
            if (!ctx.gameRoot.value) {
              // No selected client (no install configured): there is no
              // "here" to speak for — keep the any-client list.
              if (installedOn.length > 0) {
                return (
                  <AppTag
                    interactive
                    tone="success"
                    data-scope={scope}
                    data-hint={t("resources.entryClients.openHint")}
                    onClick={openClients}
                  >
                    {t("resources.installedBadge")} ·{" "}
                    {installedOn.map(ctx.clientLabelOf).join("·")}
                  </AppTag>
                );
              }
            } else if (thisClientState === "installed") {
              // The selected client is current: it leads the list, and the
              // other current clients follow (the tag answers both "is it
              // installed here?" and "where else?").
              const labels = [
                thisClientLabel,
                ...installedElsewhere.map((s) => ctx.clientLabelOf(s.install)),
              ];
              return (
                <AppTag
                  interactive
                  tone="success"
                  data-scope={scope}
                  data-hint={t("resources.entryClients.openHint")}
                  onClick={openClients}
                >
                  {t("resources.installedBadge")} · {labels.join("·")}
                </AppTag>
              );
            } else if (thisClientState === "needsUpdate") {
              return (
                <AppTag
                  interactive
                  tone="warning"
                  data-scope={scope}
                  data-hint={t("resources.entryClients.openHint")}
                  onClick={openClients}
                >
                  {t("resources.entryState.stale", { client: thisClientLabel })}
                </AppTag>
              );
            } else if (
              thisClientState === "notInstalled" &&
              installedElsewhere.length > 0
            ) {
              return (
                <AppTag
                  interactive
                  tone="info"
                  data-scope={scope}
                  data-hint={t("resources.entryClients.openHint")}
                  onClick={openClients}
                >
                  {t("resources.entryState.missingThis")} ·{" "}
                  {t("resources.entryState.installedElsewhere", {
                    clients: installedElsewhere
                      .map((s) => ctx.clientLabelOf(s.install))
                      .join("·"),
                  })}
                </AppTag>
              );
            }
            return (
              <AppTag
                interactive
                tone="info"
                data-scope={scope}
                data-hint={t("resources.servers.scopeHint", {
                  servers: realms.map(realmLabel).join(", "),
                })}
                onClick={openClients}
              >
                {scope === "universal"
                  ? t("resources.servers.universal")
                  : t("resources.servers.list", {
                      servers: realms.map(realmLabel).join("·"),
                    })}
              </AppTag>
            );
          })()}
          {(entry.authors ?? []).map((a) =>
            a.url ? (
              <AppTag
                key={a.name}
                interactive
                data-hint={t("resources.authorPage")}
                onClick={() => openExternal(a.url)}
              >
                <User size={12} />
                {a.name}
                <ExternalLink size={11} />
              </AppTag>
            ) : (
              <AppTag key={a.name} tone="default">
                <User size={12} />
                {a.name}
              </AppTag>
            ),
          )}
          {record && !upToDate && (
            <AppTag tone="primary">
              {t("resources.installedAt", { version: record.version })}
            </AppTag>
          )}
          {(entry.tags ?? []).map((id) => {
            const tag = ctx.tagTable.value.get(id);
            return (
              <AppTag
                key={id}
                tone={tag?.kind === "ip" ? "primary" : id === "ai-generated" ? "event" : "default"}
              >
                {tag ? tagLabel(tag) : id}
              </AppTag>
            );
          })}
        </div>
        {entry.presets && entry.presets.length > 0 && (
          <div class="mod-detail__presets">
            <span class="mod-detail__presets-label">{t("resources.presetLabel")}</span>
            <HkTabs
              variant="segmented"
              block
              modelValue={ctx.activePreset(entry)}
              onUpdate:modelValue={(v: string) => (ctx.selectedPreset.value = v)}
              tabs={(entry.presets ?? []).map((p) => ({
                key: p.id,
                label: presetLabel(p),
              }))}
              renderPanels={false}
            />
            {/* The selected scheme's own caveats (mutual exclusions,
                replay breakage…) — the reason a style family folds into
                buttons instead of separate entries is exactly that each
                variant carries different warnings. */}
            {schemeNote && <p class="mod-detail__preset-note">{schemeNote}</p>}
          </div>
        )}
        {(text.desc || entry.description) && (
          <p class="mod-detail__desc">{text.desc || entry.description}</p>
        )}
        {/* Preview media routes through the media proxy for IMAGES
         *  (proxy-aware client + mirror ladder + disk cache) — the raw
         *  GitHub URL is both outside the CSP's img-src and unreachable for
         *  many CN users when fetched by the webview directly. An entry
         *  declaring a standard `preview_video` gets a play-gated clip
         *  instead (poster = the entry's preview image); entries without
         *  one keep the screenshot preview. Keyed by the scheme so switching
         *  buttons remounts (not smears) the media. */}
        {entry.previewVideo ? (
          <CatalogPreviewMedia
            key={activeScheme?.id ?? "default"}
            videoSrc={entry.previewVideo}
            posterSrc={previewSrc ? mediaImageUrl(previewSrc) : ""}
            alt={text.name || entry.title}
          />
        ) : previewSrc ? (
          <HkImagePreview
            key={activeScheme?.id ?? "default"}
            src={mediaImageUrl(previewSrc)}
            alt={text.name || entry.title}
            objectFit="contain"
          />
        ) : null}
        {/* Staged payload preview for the material categories — the same
            content-then-meta order the layer pane uses: the section joins
            the pane body's scroll flow before the meta row. */}
        {renderCatalogStagedPreview(ctx, entry)}
        <div class="mod-detail__meta">
          <span>{t("resources.gameRange", { game: entry.game })}</span>
          {kb > 0 && (
            <span>{t("resources.pkgCount", { count: entry.packages.length, kb })}</span>
          )}
        </div>
        {/* The package-by-package file listing moved into the ⋯ menu's
            file-list window; the meta row above keeps the summary. */}
        </div>
      </HkScrollContainer>
      <div class="mod-detail__foot">
        {busyInstall && progressEntry && (
          <HkProgressBar
            value={
              progressEntry.total > 0
                ? Math.min(100, (progressEntry.received / progressEntry.total) * 100)
                : 12
            }
          />
        )}
        <div class="mod-detail__foot-row">
          {url && (
            <button
              class="mod-detail__link"
              data-hint={t("resources.openDiscussion")}
              onClick={() => openExternal(url)}
            >
              <ExternalLink size={13} />
              {t("resources.discuss")}
            </button>
          )}
          <div class="mod-detail__actions">
            {record && (
              <button
                class="mod-detail__danger"
                disabled={!!busyState}
                onClick={() => (ctx.confirmTarget.value = entry)}
              >
                {busyUninstall ? <HkSpinner size="xs" tone="current" /> : <Trash2 size={13} />}
                {busyUninstall ? t("resources.uninstalling") : t("resources.uninstall")}
              </button>
            )}
            {/* The install action stays reachable even when the ledger
             * says "installed and current" — the backend rewinds the
             * same-id record and reinstalls over it, so this is also
             * the escape hatch for any residue that badges an entry
             * installed after its files are gone. */}
            {!entry.bundled && plan.showAllClients && plan.allLabel !== null && (
              <>
                {/* PARTIAL state: the entry sits on some detected clients
                 *  but not (or not current) on others, so the two scopes
                 *  are named outright instead of hiding one behind the
                 *  header's 多客户端同步 switch. ALL-CLIENTS finishes the
                 *  rollout: the fan-out skips the clients already on the
                 *  current version (the hint carries the remaining count). */}
                <HkButton
                  size="sm"
                  variant="secondary"
                  class={presetDrifted ? "mod-detail__action-warn" : undefined}
                  data-hint={
                    plan.allLabel === "resources.updateAllClients"
                      ? // Update-only rollout: the hint must talk about the
                        // STALE clients, not "where the mod is missing".
                        t("resources.updateAllClientsHint", {
                          count: plan.stale,
                        })
                      : t("resources.installAllClientsHint", {
                          count: plan.missing + plan.stale,
                        })
                  }
                  disabled={!!busyState || !ctx.gameRoot.value}
                  onClick={() => ctx.installModEverywhere(entry, installPreset)}
                >
                  {allScopeLabel}
                </HkButton>
                {/* THIS CLIENT: the active root alone — a plain install
                 *  when it lacks the entry, an update when its record is
                 *  stale, a reinstall when it is already current (same
                 *  escape-hatch role the single button always had). */}
                <HkButton
                  size="sm"
                  variant="primary"
                  class={presetDrifted ? "mod-detail__action-warn" : undefined}
                  data-hint={
                    thisClientInstall
                      ? t("resources.installThisClientHint", {
                          client: ctx.clientLabelOf(thisClientInstall),
                        })
                      : undefined
                  }
                  disabled={!!busyState || !ctx.gameRoot.value}
                  loading={busyInstall}
                  onClick={() => ctx.installModThisClient(entry, installPreset)}
                >
                  {thisScopeLabel}
                </HkButton>
              </>
            )}
            {!entry.bundled && !plan.showAllClients && (
              <HkButton
                size="sm"
                variant="primary"
                class={presetDrifted ? "mod-detail__action-warn" : undefined}
                disabled={!!busyState || !ctx.gameRoot.value}
                loading={busyInstall}
                onClick={() => ctx.installMod(entry, installPreset)}
              >
                {busyInstall
                  ? t("resources.installingMod")
                  : presetDrifted
                    ? t("resources.presetApplyReinstall")
                    : record
                    ? upToDate
                      ? t("resources.reinstallSame")
                      : t("resources.update")
                      : foreignCopy
                      ? t("resources.reinstall")
                      : t("resources.install")}
              </HkButton>
            )}
            {entry.bundled && (
              <span class="mod-detail__bundled">{t("resources.bundledWithApp")}</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The catalog entry a related row's id resolves to (exact id, else a
 *  folded family's superseded legacy id). */
function relationEntryOf(ctx: ResourcesCtx, catalogId: string): CatalogEntry | null {
  return (
    ctx.catalog.value.find(
      (entry) =>
        entry.id === catalogId || entry.supersedes?.[catalogId] !== undefined,
    ) ?? null
  );
}

/** The source tag's tone for one relation row. */
function relationSourceTone(source: string): "default" | "primary" | "info" {
  if (source === "mod-hub") return "primary";
  if (source === "catalog") return "info";
  return "default";
}

/** One related-mod row of the installed pane's association section. */
function renderRelatedRow(ctx: ResourcesCtx, rel: UnitRelation) {
  const entry = rel.catalogId ? relationEntryOf(ctx, rel.catalogId) : null;
  return (
    <div class="mod-detail__related-row" key={rel.key}>
      <div class="mod-detail__related-main">
        <span class="mod-detail__related-name">
          {rel.name}
          {rel.version && (
            <AppTag class="mod-row__ver" tone="default" mono>
              {rel.version}
            </AppTag>
          )}
        </span>
        <span class="mod-detail__related-badges">
          <AppTag tone={relationSourceTone(rel.source)} face="outline">
            {relationSourceLabel(rel.source)}
          </AppTag>
          {rel.own && <AppTag tone="success">{t("resources.relatedOwn")}</AppTag>}
          {rel.shared && (
            <AppTag tone="default" face="outline">
              {t("resources.relatedShared")}
            </AppTag>
          )}
          {rel.dependency && (
            <AppTag tone="primary" face="outline">
              {t("resources.relatedDependency")}
            </AppTag>
          )}
          {entry && (
            <button
              class="mod-detail__link mod-detail__related-jump"
              onClick={() => ctx.selectCatalog(entry)}
            >
              <Link2 size={12} />
              {t("resources.relatedJump")}
            </button>
          )}
        </span>
        {(rel.files > 0 || rel.totalFiles > 0) && (
          <span class="mod-detail__related-files">
            {rel.files > 0 && (
              <span>{t("resources.relatedFilesHere", { count: rel.files })}</span>
            )}
            {rel.totalFiles > 0 && (
              <span>{t("resources.relatedFilesAll", { count: rel.totalFiles })}</span>
            )}
          </span>
        )}
      </div>
      <div class="mod-detail__related-actions">
        {rel.removable ? (
          <button
            class="mod-detail__danger mod-detail__related-remove"
            data-hint={t("resources.relatedRemoveHint")}
            onClick={() => ctx.requestRelatedRemove(rel)}
          >
            <Trash2 size={12} />
            {t("resources.uninstall")}
          </button>
        ) : (
          <span class="mod-detail__related-hint">
            {t("resources.relatedSharedHint")}
          </span>
        )}
      </div>
    </div>
  );
}

/** The installed pane's association section: every known mod claiming
 *  files in this unit. It rides the pane body's own scroll flow, directly
 *  after the unit's content, so a sparse unit's list starts under the pane
 *  head instead of being pushed to the bottom by a flex-grown empty body.
 *  Expanded by default (`relatedOpen`): its rows are part of the pane body's
 *  single scroll flow, and the header collapses them back on request. */
function renderRelatedSection(ctx: ResourcesCtx, mod: InstalledMod) {
  const relations = ctx.relationsOf(mod);
  const open = ctx.relatedOpen.value;
  return (
    <div class="mod-detail__related">
      {/* The disclosure head is hikari's HkExpansionPanel: aria-expanded,
          the chevron rotation and the collapse motion are the component's —
          the hand-rolled head/`is-open` pair is retired. */}
      <HkExpansionPanel
        modelValue={open}
        onUpdate:modelValue={(v: boolean) => ctx.toggleRelated(v)}
      >
        {{
          title: () => (
            <span class="mod-detail__related-head" data-hint={t("resources.relatedTitle")}>
              <Boxes size={14} />
              <span class="mod-detail__related-title">
                {t("resources.relatedTitle")}
              </span>
              <AppTag tone="primary">
                {t("resources.relatedCount", { count: relations.length })}
              </AppTag>
            </span>
          ),
          default: () => (
            <div class="mod-detail__related-body">
              {relations.length === 0 ? (
                <p class="mod-detail__related-empty">
                  {t("resources.relatedEmpty")}
                </p>
              ) : (
                <>
                  <p class="mod-detail__related-total">
                    {t("resources.relatedTotal", { count: relations.length })}
                  </p>
                  {relations.map((rel) => renderRelatedRow(ctx, rel))}
                </>
              )}
            </div>
          ),
        }}
      </HkExpansionPanel>
    </div>
  );
}

function renderInstalledDetail(ctx: ResourcesCtx, mod: InstalledMod) {
  const meta = KIND_META[mod.kind];
  const Icon = meta.icon;
  const state = ctx.unitBusy.value.get(mod.relPath);
  const paired = ctx.pairedEntryOf(mod);
  // A folded style family's ledger record may sit under a superseded
  // legacy id — pair through the entry, not the raw identity string.
  const record = paired
    ? (ctx.recordOfEntry(paired) ?? null)
    : mod.identity
      ? (ctx.recordOf(mod.identity) ?? null)
      : null;
  return (
    <div class="mod-detail">
      <div class="mod-detail__head">
        <span class={["mod-row__tile", `mod-row__tile--${meta.class}`, "mod-row__tile--lg"]}>
          <Icon size={24} />
        </span>
        <div class="mod-detail__id">
          <div class="mod-detail__name">
            {ctx.unitDisplayName(mod)}
            {mod.version && (
              <AppTag class="mod-row__ver" tone="default" mono>
                {mod.version}
              </AppTag>
            )}
          </div>
          <div class="mod-detail__en">{kindLabel(mod.kind)}</div>
        </div>
        {renderDetailMenu(ctx, {
          reveal: ctx.gameRoot.value
            ? () => revealUnit(ctx, record, mod.relPath)
            : null,
          onlineUrl: paired ? discussionUrl(paired.discussion) : null,
          files: paired || record ? () => ctx.fileWindow.openForUnit(mod) : null,
        })}
      </div>
      <HkScrollContainer class="mod-detail__scroll">
        <div class="mod-detail__inner">
        {(mod.disabled || ctx.isAslainUnit(mod)) && (
          <div class="mod-detail__badges">
            {mod.disabled && (
              <AppTag tone="primary">{t("resources.disabled")}</AppTag>
            )}
            {ctx.isAslainUnit(mod) && (
              <AppTag face="outline">{t("resources.foreignSource.aslain")}</AppTag>
            )}
          </div>
        )}
        {(mod.junkCount ?? 0) > 0 && (
          <div class="mod-detail__junk">
            <AlertTriangle size={14} />
            <span
              class="mod-detail__junk-text"
              data-hint={(mod.junkFiles ?? []).join("\n")}
            >
              {t("resources.junkNotice", { count: mod.junkCount })}
            </span>
            <HkButton
              size="sm"
              variant="secondary"
              loading={ctx.junkCleaning.value === mod.relPath}
              disabled={
                ctx.junkCleaning.value === mod.relPath ||
                !!state ||
                !ctx.gameRoot.value
              }
              onClick={() => void ctx.cleanUnitJunk(mod)}
            >
              {ctx.junkCleaning.value === mod.relPath
                ? t("resources.junkCleaning")
                : t("resources.junkClean")}
            </HkButton>
          </div>
        )}
        {(() => {
          if (!paired) return null;
          return (
            <div class="mod-detail__paired">
              <div class="mod-detail__paired-head">
                <span>{t("resources.pairedHead")}</span>
                <button class="mod-detail__link" onClick={() => ctx.selectCatalog(paired)}>
                  {t("resources.pairedOpen")}
                </button>
              </div>
              <div class="mod-detail__paired-name">
                {localized(paired).name || paired.title || paired.nameEn}
                {ctx.unitDisplayName(mod) !== mod.name && (
                  <span class="mod-detail__paired-raw">{mod.name}</span>
                )}
              </div>
              <p class="mod-detail__paired-note">{ctx.pairedRelationOf(mod, paired)}</p>
            </div>
          );
        })()}
        {mod.contested && (
          <div class="mod-detail__contested">
            <p class="mod-detail__contested-note">
              {t("resources.contestedDetail", {
                files: (mod.contestedFiles ?? []).join(", "),
              })}
            </p>
            {(mod.contestedFiles ?? []).map((f) => (
              <code key={f} class="mod-detail__contested-file">
                {f}
              </code>
            ))}
          </div>
        )}
        {(mod.warnings ?? []).length > 0 && (
          <ul class="plan-card__warnings">
            {(mod.warnings ?? []).map((w, i) => (
              <li key={`${i}-${w}`}>
                <AlertTriangle size={12} /> {w}
              </li>
            ))}
          </ul>
        )}
        {mod.textureAnalysis && renderTexAnalysis(mod.textureAnalysis)}
        {/* The material section: one preview area per unit — texture
            thumbnails above, custom-model meshes (incl. the 3D stage)
            below, from a single asset listing. */}
        {bigOfKind(mod.kind) === "beautify" && (
          <AssetPreview gameRoot={ctx.gameRoot.value} relPath={mod.relPath} mode="texture" />
        )}
        {mod.kind === "voice" && (
          <AssetPreview gameRoot={ctx.gameRoot.value} relPath={mod.relPath} mode="audio" />
        )}
        {mod.kind === "script" && (
          <AssetPreview
            gameRoot={ctx.gameRoot.value}
            relPath={mod.relPath}
            mode="model"
            silentEmpty
          />
        )}
        {mod.detail && <div class="mod-detail__desc">{mod.detail}</div>}
        {/* Unit root paths and full file listings live in the ⋯ menu's
            file-list window now; the hint stays because it explains why
            the enable switch below is missing. */}
        {mod.paths.length === 0 && <p class="mod-detail__hint">{t("resources.manifestOnly")}</p>}
        {renderRelatedSection(ctx, mod)}
        </div>
      </HkScrollContainer>
      <div class="mod-detail__foot">
        <div class="mod-detail__foot-row">
          {mod.paths.length > 0 ? (
            <HkSwitch
              size="sm"
              modelValue={!mod.disabled}
              disabled={!!state}
              onUpdate:modelValue={(v: boolean) => ctx.toggleUnit(mod, v)}
            >
              {mod.disabled ? t("resources.disabled") : t("resources.enabled")}
            </HkSwitch>
          ) : (
            <span class="mod-detail__hint">{t("resources.manifestOnlyShort")}</span>
          )}
          <div class="mod-detail__actions">
            <button
              class="mod-detail__danger"
              disabled={!!state}
              onClick={() => (ctx.unitTarget.value = mod)}
            >
              {state === "uninstall" ? <HkSpinner size="xs" tone="current" /> : <Trash2 size={13} />}
              {state === "uninstall" ? t("resources.uninstalling") : t("resources.uninstall")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function renderForeignDetail(ctx: ResourcesCtx, unit: ForeignModUnit) {
  const paired = unit.identity
    ? listedEntries(ctx.catalog.value).find((e) => e.id === unit.identity)
    : undefined;
  // Aslain rows are anchored in the installed list under their
  // manifest name — resolving that row hands this pane the same
  // toggle / uninstall the installed list has (the backend deletes
  // files AND cuts the manifest row). ModStation trees live outside
  // res_mods and uninstall through their own command.
  const aslainRow =
    unit.installer === "aslain"
      ? ctx.installed.value.find((m) => m.name === unit.name) ?? null
      : null;
  const aslainBusy = aslainRow ? ctx.unitBusy.value.get(ctx.unitKey(aslainRow)) : undefined;
  return (
    <div class="mod-detail">
      <div class="mod-detail__head">
        <span class="mod-row__tile mod-row__tile--cat mod-row__tile--lg">
          <Puzzle size={24} />
        </span>
        <div class="mod-detail__id">
          <div class="mod-detail__name">{unit.name}</div>
          <div class="mod-detail__en">{installerLabel(unit.installer)}</div>
        </div>
      </div>
      <HkScrollContainer class="mod-detail__scroll">
        <div class="mod-detail__inner">
        <div class="mod-detail__badges">
          <AppTag face="outline">
            {t("resources.foreignBadge", { source: installerLabel(unit.installer) })}
          </AppTag>
          {unit.version && (
            <AppTag face="outline" mono>
              v{unit.version}
            </AppTag>
          )}
          {paired && <AppTag tone="success">{t("resources.foreignPaired")}</AppTag>}
        </div>
        <p class="mod-detail__desc">
          {t("resources.foreignManaged", {
            name: unit.name,
            source: installerLabel(unit.installer),
          })}
        </p>
        {paired && (
          <p class="mod-detail__hint">
            {t("resources.foreignPairedHint", { name: localized(paired).name })}
          </p>
        )}
        </div>
      </HkScrollContainer>
      <div class="mod-detail__foot">
        <div class="mod-detail__foot-row">
          {aslainRow && aslainRow.paths.length > 0 ? (
            <HkSwitch
              size="sm"
              modelValue={!aslainRow.disabled}
              disabled={!!aslainBusy}
              onUpdate:modelValue={(v: boolean) => ctx.toggleUnit(aslainRow, v)}
            >
              {aslainRow.disabled ? t("resources.disabled") : t("resources.enabled")}
            </HkSwitch>
          ) : null}
          <div class="mod-detail__actions">
            {aslainRow ? (
              <button
                class="mod-detail__danger"
                disabled={!!aslainBusy}
                onClick={() => (ctx.unitTarget.value = aslainRow)}
              >
                {aslainBusy === "uninstall" ? (
                  <HkSpinner size="xs" tone="current" />
                ) : (
                  <Trash2 size={13} />
                )}
                {aslainBusy === "uninstall"
                  ? t("resources.uninstalling")
                  : t("resources.uninstall")}
              </button>
            ) : (
              <button
                class="mod-detail__danger"
                onClick={() => (ctx.foreignTarget.value = unit)}
              >
                <Trash2 size={13} />
                {t("resources.uninstall")}
              </button>
            )}
            {paired && (
              <HkButton
                size="sm"
                variant="secondary"
                onClick={() => ctx.selectCatalog(paired)}
              >
                {t("resources.foreignOpenPaired")}
              </HkButton>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The material component pane: the covered part at the top, then one
 *  section per pack writing files there — registered pack name (from
 *  the wowsp.toml pairing) when known, the directory name otherwise —
 *  each with its texture previews and a jump to the catalog entry for
 *  replacing. */
function renderComponentDetail(ctx: ResourcesCtx, comp: TextureComponent) {
  return (
    <div class="mod-detail">
      <div class="mod-detail__head">
        <span class="mod-row__tile mod-row__tile--textures mod-row__tile--lg">
          <ImageIcon size={24} />
        </span>
        <div class="mod-detail__id">
          <div class="mod-detail__name">{comp.label}</div>
          <div class="mod-detail__en">
            {t("resources.componentSources", { count: comp.units.length })}
          </div>
        </div>
      </div>
      <HkScrollContainer class="mod-detail__scroll">
        <div class="mod-detail__inner">
        {comp.units.map((unit) => {
          const paired = ctx.pairedEntryOf(unit);
          return (
            <div class="mod-detail__component" key={unit.relPath}>
              <div class="mod-detail__component-head">
                <span class="mod-detail__component-name">
                  {paired
                    ? t("resources.componentFrom", {
                      name: localized(paired).name,
                    })
                    : unit.name}
                </span>
                {paired && (
                  <HkButton
                    size="sm"
                    variant="ghost"
                    onClick={() => ctx.selectCatalog(paired)}
                  >
                    {t("resources.componentReplace")}
                  </HkButton>
                )}
              </div>
              <AssetPreview
                gameRoot={ctx.gameRoot.value}
                relPath={unit.relPath}
                mode="image"
              />
            </div>
          );
        })}
        </div>
      </HkScrollContainer>
    </div>
  );
}

function renderLocalDetail(ctx: ResourcesCtx) {
  return (
    <div class="mod-detail">
      <div class="mod-detail__head">
        <span class="mod-row__tile mod-row__tile--lg">
          <FolderSearch size={24} />
        </span>
        <div class="mod-detail__id">
          <div class="mod-detail__name">{t("resources.installSection")}</div>
          <div class="mod-detail__en">{t("resources.installHint")}</div>
        </div>
      </div>
      <HkScrollContainer class="mod-detail__scroll">
        <div class="mod-detail__inner">
        <div class="resources-installrow">
          {/* Readonly display of the picker's choice (audit H-3): installs
              only accept paths a native folder dialog handed out, so there
              is no free-typed path anymore. */}
          <input
            type="text"
            value={ctx.sourcePath.value}
            readonly
            placeholder={t("resources.pathPlaceholder")}
            spellcheck={false}
          />
          <button
            disabled={ctx.analyzing.value || !ctx.gameRoot.value}
            onClick={ctx.pickAndAnalyze}
          >
            {ctx.analyzing.value ? <HkSpinner size="xs" tone="current" /> : null}
            {ctx.analyzing.value ? t("resources.analyzing") : t("resources.pickFolder")}
          </button>
        </div>
        {ctx.planError.value && (
          <ErrorCard error={ctx.planError.value} />
        )}
        {ctx.report.value && (
          <div class="resources-banner resources-banner--ok">
            {t("resources.installedOk", {
              name: ctx.report.value.name,
              count: ctx.report.value.count,
              version: ctx.report.value.version,
            })}
            {ctx.report.value.mirrored.length > 0 && (
              <ul class="plan-card__warnings resources-report-mirrored">
                {ctx.report.value.mirrored.map((v) => (
                  <li key={v}>
                    <CircleCheck size={12} />{" "}
                    {t("resources.mirroredBins", { version: v })}
                  </li>
                ))}
              </ul>
            )}
            {ctx.report.value.pruned > 0 && (
              <p class="mod-detail__hint">
                {t("resources.prunedPreviewFiles", {
                  count: ctx.report.value.pruned,
                })}
              </p>
            )}
            {ctx.report.value.warnings.length > 0 && (
              <ul class="plan-card__warnings resources-report-warnings">
                {ctx.report.value.warnings.map((w, i) => (
                  <li key={`${i}-${w}`}>
                    <AlertTriangle size={12} /> {w}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {ctx.plan.value && (
          <div class={`plan-card plan-card--${KIND_META[ctx.plan.value.kind].class}`}>
            <div class="plan-card__head">
              {(() => {
                const Icon = KIND_META[ctx.plan.value!.kind].icon;
                return <Icon size={18} />;
              })()}
              <strong>{ctx.plan.value.name}</strong>
              <AppTag tone="accent" face="outline">
                {kindLabel(ctx.plan.value.kind)}
              </AppTag>
              {ctx.plan.value.detail && <span class="plan-card__detail">{ctx.plan.value.detail}</span>}
            </div>
            {ctx.plan.value.textureAnalysis && renderTexAnalysis(ctx.plan.value.textureAnalysis)}
            {/* The install plan's file ledger. copyCells is OFF: these are
                file PATHS, and theme.scss already declares .plan-card__files
                as user-select: text — the library's click-to-copy layer would
                fight the select-the-path gesture the window wants. */}
            {ctx.plan.value.entries.length > 0 && (
              <>
                {/* The visible label. The hand-rolled table's <caption> was
                    seen; HkTable clips its caption to screen readers only, so
                    the visible title lives just above the table. */}
                <div class="plan-card__files-label">{t("resources.planFiles")}</div>
                <HkTable
                  class="plan-card__files"
                  size="sm"
                  copyCells={false}
                  caption={t("resources.planFiles")}
                columns={[
                  // The install plan is a "copy these trees" ledger: the
                  // hand-rolled table drew no header row at all, so the
                  // three columns carry screen-reader names only.
                  { key: "fromRel", title: "", headerLabel: t("resources.planFrom"), copyable: false },
                  { key: "arrow", title: "", copyable: false },
                  { key: "toRel", title: "", headerLabel: t("resources.planTo"), copyable: false },
                ]}
                rows={planLedgerRows(ctx.plan.value.entries)}
                rowKey={PLAN_LEDGER_ROW_KEY}
              >
                {{
                  "cell-fromRel": ({ row }: { row: PackagePlanEntry }) => (
                    <span>{row.fromRel === "." ? "." : `${row.fromRel}/`}</span>
                  ),
                  "cell-arrow": () => <span>→</span>,
                  "cell-toRel": ({ row }: { row: PackagePlanEntry }) => (
                    <span>{row.toRel}/</span>
                  ),
                }}
                </HkTable>
              </>
            )}
            {ctx.plan.value.warnings.length > 0 && (
              <ul class="plan-card__warnings">
                {ctx.plan.value.warnings.map((w) => (
                  <li key={w}>
                    <AlertTriangle size={12} /> {w}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        </div>
      </HkScrollContainer>
      <div class="mod-detail__foot">
        <div class="mod-detail__foot-row">
          <div class="mod-detail__actions">
            <HkButton
              size="sm"
              variant="primary"
              disabled={!ctx.plan.value || ctx.installing.value || !ctx.gameRoot.value}
              loading={ctx.installing.value}
              onClick={ctx.confirmInstall}
            >
              {ctx.installing.value ? t("resources.installing") : t("resources.confirmInstall")}
            </HkButton>
          </div>
        </div>
      </div>
    </div>
  );
}

/** HkTable reads ONE field for the row identity, so the hand-rolled
 *  composite key (fromRel + toRel) is materialized: a package may map one
 *  source subtree to several targets, and the bare source path would then
 *  collide. Module-scope exports so the identity is testable directly — the
 *  production Vue build emits no duplicate-key warning to spy on. The FIELD
 *  is a shared constant the builder mints under and the table reads from, so
 *  the two cannot drift (a `rowKey` pointed elsewhere silently falls back to
 *  the row index, which no rendered markup can show). */
export const PLAN_LEDGER_ROW_KEY = "rowKey";

export function planLedgerRows(entries: PackagePlanEntry[]) {
  return entries.map((e) => ({ ...e, [PLAN_LEDGER_ROW_KEY]: e.fromRel + e.toRel }));
}

export function renderPane(ctx: ResourcesCtx) {
  // A deep link into a delisted mod explains itself BEFORE the empty
  // state — the entry is real, just not openable anymore.
  const gone = ctx.delistedHit.value;
  if (!ctx.selection.value && gone) {
    const text = localized(gone);
    return (
      <div class="mod-detail mod-detail--empty">
        <div class="mod-detail__placeholder">
          <Ban size={30} />
          <strong class="mod-detail__placeholder-title">
            {t("resources.delistedTitle")}
          </strong>
          <p>
            {t("resources.delistedHint", {
              name: text.name || gone.nameEn || gone.title,
            })}
          </p>
        </div>
      </div>
    );
  }
  const sel = ctx.selection.value;
  if (!sel) {
    return (
      <div class="mod-detail mod-detail--empty">
        <div class="mod-detail__placeholder">
          <MousePointerClick size={30} />
          <p>{t("resources.pickHint")}</p>
        </div>
      </div>
    );
  }
  switch (sel.mode) {
    case "catalog":
      return renderCatalogDetail(ctx, sel.entry);
    case "installed":
      return renderInstalledDetail(ctx, sel.mod);
    case "foreign":
      return renderForeignDetail(ctx, sel.unit);
    case "component":
      return renderComponentDetail(ctx, sel.comp);
    case "layer":
      return renderLayerDetail(ctx, sel.packId);
    case "local":
      return renderLocalDetail(ctx);
  }
}

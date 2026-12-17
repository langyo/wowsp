/** The entry-clients window's per-client state column and the selected
 *  client's marker — pinned against the 2026-12-02 isolation audit: the
 *  window must read the SAME derivation as the detail head's tag, so a
 *  stale or realm-excluded record never renders as a healthy install. */
import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { ref } from "vue";

import type { CatalogEntry, GameInstall, ModInstallRecord } from "@/api";
import type { ModHubCtx } from "./useModHub";
import { entryClientStatusesOf } from "@/features/modhub/entryClients";
import { t } from "@/i18n";
import { EntryClientsWindow } from "./EntryClientsWindow";

const mocks = vi.hoisted(() => ({ installs: [] as GameInstall[] }));

vi.mock("@celestia-island/hikari", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = (name: string, cls: string) =>
    defineComponent({
      name,
      props: ["modelValue", "title"],
      setup(_props: unknown, { slots }: { slots: { default?: () => unknown[] } }) {
        return () => h("div", { class: cls }, (slots.default?.() ?? []) as never[]);
      },
    });
  return {
    HkModal: passthrough("HkModal", "hk-modal"),
    HkScrollContainer: passthrough("HkScrollContainer", "hk-scroll"),
    HkTag: defineComponent({
      name: "HkTag",
      inheritAttrs: false,
      setup(
        _props: unknown,
        { slots, attrs }: { slots: { icon?: () => unknown[]; default?: () => unknown[] }; attrs: Record<string, unknown> },
      ) {
        return () =>
          h("span", { ...attrs, class: ["hk-tag", attrs.class] }, [
            slots.icon?.(),
            slots.default?.(),
          ] as never[]);
      },
    }),
  };
});
vi.mock("@/stores/config", () => ({
  useConfigStore: () => ({ installs: mocks.installs }),
}));
vi.mock("@/api", () => ({
  api: {
    modHubClientUsage: vi.fn().mockResolvedValue({ totalBytes: 1, files: 1, units: 1 }),
  },
}));
vi.mock("@/i18n", () => ({ t: vi.fn((key: string) => key) }));
vi.mock("@/components/settings/useSettingsUpdatesState", () => ({
  formatBytes: (n: number) => `${n} B`,
}));
vi.mock("./display", () => ({ localized: () => ({ name: "mod-x" }) }));

const EU: GameInstall = { kind: "steam", realm: "eu", path: "C:/EU" } as GameInstall;
const RU: GameInstall = { kind: "lesta", realm: "ru", path: "C:/RU" } as GameInstall;
const CN: GameInstall = { kind: "cn360", realm: "cn", path: "C:/CN" } as GameInstall;
/** A second applicable client that never installed the entry. */
const EU2: GameInstall = { kind: "manual", realm: "eu", path: "C:/EU2" } as GameInstall;

const entry = {
  id: "mod-x",
  version: "1",
  servers: ["eu", "ru"],
} as CatalogEntry;

/** EU is the selected client with a STALE record, RU is current, CN is
 *  realm-excluded (its record, if any, would be residue). */
function mountWindow() {
  mocks.installs = [EU, RU, CN, EU2];
  const records: Record<string, ModInstallRecord> = {
    "C:/EU": { id: "mod-x", version: "0", gameRoot: "C:/EU" } as ModInstallRecord,
    "C:/RU": { id: "mod-x", version: "1", gameRoot: "C:/RU" } as ModInstallRecord,
  };
  const statuses = entryClientStatusesOf(entry, mocks.installs, (_e, root) => records[root]);
  const ctx = {
    entryClientsWindow: ref({ open: true, entry }),
    gameRoot: ref("C:/EU"),
    clientLabelOf: (i: GameInstall) => `${i.kind}·${i.realm}`,
    entryClientStatuses: () => statuses,
    closeEntryClients: vi.fn(),
  } as unknown as ModHubCtx; /* ts-escape-ok: test double — ctx holding only the slice under test */
  const view = mount(EntryClientsWindow, { props: { ctx } });
  return view;
}

describe("EntryClientsWindow state column", () => {
  it("marks the selected client and derives every row from the shared status", () => {
    const view = mountWindow();
    const rows = view.findAll(".entry-clients__client");
    expect(rows).toHaveLength(4);

    // The left-sidebar client is marked, and its row reads the stale state
    // (not a green "已安装").
    expect(rows[0].classes()).toContain("entry-clients__client--active");
    expect(rows[0].text()).toContain("resources.entryClients.current");
    expect(rows[0].text()).toContain("resources.entryClients.stale");
    expect(rows[0].text()).not.toContain("resources.installedBadge");
    expect(vi.mocked(t)).toHaveBeenCalledWith("resources.entryClients.stale", {
      version: "0",
    });

    // The other current client stays a healthy install, unmarked.
    expect(rows[1].classes()).not.toContain("entry-clients__client--active");
    expect(rows[1].text()).toContain("resources.installedBadge");

    // A realm-excluded client reads "not applicable", never "not installed".
    expect(rows[2].text()).toContain("resources.entryClients.unsupported");
    expect(rows[2].text()).not.toContain("resources.entryClients.notInstalled");

    // An applicable client without a record reads "not installed".
    expect(rows[3].text()).toContain("resources.entryClients.notInstalled");
    expect(rows[3].text()).not.toContain("resources.installedBadge");
  });
});

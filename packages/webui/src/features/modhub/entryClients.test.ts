/** The per-client state derivation the merged install tag and the
 *  clients window share — pinned against the 2026-11-03 report: a
 *  ledger record on a Lesta client the entry no longer applies to
 *  must read UNSUPPORTED (not installed), and a version-drifted
 *  record must read NEEDS UPDATE (not installed). */
import { describe, expect, it } from "vitest";

import type { CatalogEntry, GameInstall, ModInstallRecord } from "@/api";

import {
  activeClientStatusOf,
  entryClientStateOf,
  entryClientStatusesOf,
  otherClientInstallsOf,
} from "./entryClients";

const entry = (servers?: string[], version = "15.9.0.05"): CatalogEntry =>
  ({ id: "battle.cv.consumables", servers, version }) as CatalogEntry;

const install = (kind: GameInstall["kind"], realm: string | null, path: string): GameInstall =>
  ({ kind, realm, path }) as GameInstall;

const record = (version: string, gameRoot?: string): ModInstallRecord =>
  ({ id: "battle.cv.consumables", version, gameRoot }) as ModInstallRecord;

const korabli = install("lesta", "ru", "D:/WoWS_Korabli");
const cn360 = install("cn360", "cn", "D:/World_of_Warships_CN360");
const steam = install("steam", "asia", "D:/SteamLibrary/steamapps/common/World of Warships");

describe("entryClientStateOf", () => {
  it("reads unsupported over everything on an excluded realm", () => {
    // The live report: a record on the RU/Lesta client for an entry
    // whose servers exclude ru — residue, never an install.
    const e = entry(["asia", "cn"]);
    expect(
      entryClientStateOf(e, korabli, record("15.9.0.05", "D:/WoWS_Korabli")),
    ).toBe("unsupported");
    // Even a CURRENT-version record stays unsupported there.
    expect(entryClientStateOf(e, korabli, undefined)).toBe("unsupported");
  });

  it("splits installed / needsUpdate / notInstalled on applicable realms", () => {
    const e = entry(["asia", "cn"]);
    expect(
      entryClientStateOf(e, cn360, record("15.9.0.05", "D:/World_of_Warships_CN360")),
    ).toBe("installed");
    expect(
      entryClientStateOf(e, cn360, record("15.7.0.10", "D:/World_of_Warships_CN360")),
    ).toBe("needsUpdate");
    expect(entryClientStateOf(e, steam, undefined)).toBe("notInstalled");
  });

  it("never filters an unknown-realm client (universal vocabulary)", () => {
    // A steam install whose realm never resolved: ambiguous clients see
    // everything rather than an over-filtered list (servers.ts rule).
    const unknown = install("steam", null, "D:/steam2");
    const e = entry(["ru"]);
    expect(entryClientStateOf(e, unknown, undefined)).toBe("notInstalled");
  });
});

describe("entryClientStatusesOf", () => {
  it("derives every configured client in detection order", () => {
    const e = entry(["asia", "cn"]);
    const installs = [cn360, korabli, steam];
    const records: Record<string, ModInstallRecord> = {
      "D:/World_of_Warships_CN360": record("15.9.0.05"),
      "D:/WoWS_Korabli": record("15.9.0.05"),
    };
    const statuses = entryClientStatusesOf(
      e,
      installs,
      (ent, root) => records[root],
    );
    expect(statuses.map((s) => s.state)).toEqual([
      "installed",
      "unsupported",
      "notInstalled",
    ]);
  });
});

describe("activeClientStatusOf / otherClientInstallsOf", () => {
  const e = entry();
  const statuses = entryClientStatusesOf(e, [cn360, korabli, steam], (_ent, root) =>
    root === "D:/World_of_Warships_CN360" || root === "D:/WoWS_Korabli"
      ? record("15.9.0.05", root)
      : undefined,
  );

  it("resolves the selected client by path identity, not spelling", () => {
    // The left sidebar's selection is the key: any spelling of its root
    // resolves the same status row.
    const hit = activeClientStatusOf(statuses, "d:\\world_of_warships_cn360\\");
    expect(hit?.install).toBe(cn360);
    expect(hit?.state).toBe("installed");
    // A root that is not a configured install (the running client's
    // fallback folder) has no row.
    expect(activeClientStatusOf(statuses, "D:/UNCONFIGURED")).toBeNull();
    expect(activeClientStatusOf(statuses, "")).toBeNull();
  });

  it("lists only the other clients' CURRENT installs", () => {
    const others = otherClientInstallsOf(statuses, cn360.path);
    expect(others.map((s) => s.install)).toEqual([korabli]);
    // The selected root is excluded by path IDENTITY, whatever its spelling.
    expect(
      otherClientInstallsOf(statuses, "d:\\world_of_warships_cn360").map(
        (s) => s.install,
      ),
    ).toEqual([korabli]);
    // A STALE record on another client never joins the aside (only current
    // versions do): CN is current, RU lags a version.
    const staleOther = entryClientStatusesOf(e, [cn360, korabli, steam], (_ent, root) =>
      root === cn360.path
        ? record("15.9.0.05", root)
        : root === korabli.path
          ? record("0.1", root)
          : undefined,
    );
    expect(otherClientInstallsOf(staleOther, cn360.path)).toEqual([]);
    // A record on a realm-excluded client is residue, not a current
    // install: the aside never lists it.
    const ruOnly = entry(["ru"]);
    const unsupported = entryClientStatusesOf(ruOnly, [cn360, korabli], (_ent, root) =>
      root === cn360.path ? record("15.9.0.05", root) : undefined,
    );
    expect(unsupported.map((s) => s.state)).toEqual(["unsupported", "notInstalled"]);
    expect(otherClientInstallsOf(unsupported, korabli.path)).toEqual([]);
    // No selected root: every current install is "elsewhere".
    expect(otherClientInstallsOf(statuses, "").map((s) => s.install)).toEqual([
      cn360,
      korabli,
    ]);
  });
});

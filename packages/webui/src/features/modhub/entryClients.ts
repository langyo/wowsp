/** Per-client install STATE of one catalog entry — the vocabulary the
 *  detail head's state tag and the entry-clients window share (one
 *  derivation, so the pane and its drill-down can never disagree). The flat
 *  tag used to list every root whose ledger record matched, which lied
 *  twice at once (2026-11-03): a record on a client the entry no
 *  longer applies to read as "installed", and a stale record whose
 *  files are long gone read the same as a healthy one. States, first
 *  match wins:
 *
 *  - "unsupported"  — the entry does not apply on this client's realm
 *    (the same rule the fan-out skips by). Wins over everything: a
 *    leftover record under a since-excluded realm is residue, not an
 *    install.
 *  - "needsUpdate"  — a ledger record exists but its version differs
 *    from the entry's current one.
 *  - "installed"    — a record whose version is current.
 *  - "notInstalled" — no record at all. */
import type { CatalogEntry, GameInstall, ModInstallRecord } from "@/api";

import { sameGamePath } from "@/utils/gamePath";

import { appliesToRealm, realmOfInstall } from "./servers";

export type EntryClientState =
  | "installed"
  | "needsUpdate"
  | "notInstalled"
  | "unsupported";

export interface EntryClientStatus {
  install: GameInstall;
  record: ModInstallRecord | undefined;
  state: EntryClientState;
}

export function entryClientStateOf(
  entry: CatalogEntry,
  install: GameInstall,
  record: ModInstallRecord | undefined,
): EntryClientState {
  if (!appliesToRealm(entry, realmOfInstall(install))) {
    return "unsupported";
  }
  if (!record) return "notInstalled";
  return record.version === entry.version ? "installed" : "needsUpdate";
}

/** Per-client statuses over every configured install, in the install
 *  detection order (the merged tag and the clients window share this
 *  derivation so they can never disagree). */
export function entryClientStatusesOf(
  entry: CatalogEntry,
  installs: readonly GameInstall[],
  recordOfEntryOn: (entry: CatalogEntry, root: string) => ModInstallRecord | undefined,
): EntryClientStatus[] {
  return installs.map((install) => {
    const record = recordOfEntryOn(entry, install.path);
    return {
      install,
      record,
      state: entryClientStateOf(entry, install, record),
    };
  });
}

/** The status row of the client the left sidebar currently selects — the
 *  one root every per-client surface speaks for (the detail head's state
 *  tag, the footer's this-client action). Null when the active root is
 *  not a configured install (the running client's fallback folder) or
 *  nothing is selected; callers then fall back to the ledger record they
 *  already resolved on that root. */
export function activeClientStatusOf(
  statuses: readonly EntryClientStatus[],
  activeRoot: string,
): EntryClientStatus | null {
  if (!activeRoot) return null;
  return statuses.find((s) => sameGamePath(s.install.path, activeRoot)) ?? null;
}

/** Current-version installs on the OTHER clients: everything the selected
 *  client is NOT. The detail head appends these as a labelled aside under
 *  the selected client's own state — they never stand in for that state
 *  (an install that exists only on another client must not read as
 *  "installed here", user report 2026-12-02). */
export function otherClientInstallsOf(
  statuses: readonly EntryClientStatus[],
  activeRoot: string,
): EntryClientStatus[] {
  return statuses.filter(
    (s) => s.state === "installed" && !sameGamePath(s.install.path, activeRoot),
  );
}

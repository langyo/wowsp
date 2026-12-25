/** Match-summary sharing consent domain of the WoWSP API client: the
 *  versioned consent record in the Rust app data (`commands/match_sharing.rs`,
 *  docs/en/designs/match-sharing.md §4), mirrored over `match_sharing_get` /
 *  `match_sharing_set_consent`. The record is the source of truth for every
 *  gate — the webui never treats a storage hint as consent. Composed into
 *  `api` by client.ts. */
import { transport } from "@/transport";
import { RPC } from "@/rpc";

/** Mirrors `wowsp_tauri_shared::MatchSharingState`: the recorded version,
 *  accept/revoke instants (RFC3339), the version THIS build asks for and
 *  whether sharing is enabled (consent version equals the current one). */
export interface MatchSharingState {
  consentVersion: number | null;
  acceptedAt: string | null;
  revokedAt: string | null;
  currentVersion: number;
  enabled: boolean;
}

export const matchSharingApi = {
  /** Read the consent state from the shell (never from localStorage). */
  matchSharingGet: () => transport.invoke<MatchSharingState>(RPC.match_sharing_get),
  /** Grant consent for `version` (the current version), or revoke it with
   *  `null`, and return the resulting state. */
  matchSharingSetConsent: (version: number | null) =>
    transport.invoke<MatchSharingState>(RPC.match_sharing_set_consent, { version }),
};

//! Match-summary sharing consent (对局摘要共享) — the versioned opt-in
//! record behind two gates, the stats cache-mesh acceleration and the
//! post-battle summary upload (the Rust side lives in
//! `commands/match_sharing.rs` and `commands/match_summary.rs`).
//!
//! This is a SEPARATE consent from the replay-share contribution one
//! (`contribution.rs`): that one authorizes uploading replay files to the
//! community relay, while this one authorizes routing the app's stats
//! lookups through the cache mesh (community cache nodes answer on the
//! upstream's behalf, so whoever runs a node sees which stats URLs this
//! client looks up) AND uploading one post-battle summary per finished battle
//! (see the design doc for the exact fields). Declining or revoking changes
//! nothing else: lookups go straight to the official upstream chain and no
//! summary is sent.
//!
//! The consent is VERSIONED: a record covers exactly the data practices the
//! user was shown for [`MATCH_SHARING_CURRENT_VERSION`]. Bumping the constant
//! (a new practice, a new recipient) switches every existing record off until
//! the user re-consents — `enabled` compares STRICTLY, so a stale record (an
//! older version) and a future one (written by a newer build, read back after
//! a downgrade) both read as not enabled.

use serde::{Deserialize, Serialize};

/// The consent version THIS build's consent text describes. The single
/// source of truth for "is the recorded consent current": the gate holds
/// only for an exact match with the stored `consentVersion`.
pub const MATCH_SHARING_CURRENT_VERSION: u32 = 1;

/// The webui's view of the consent record (`match_sharing_get` /
/// `match_sharing_set_consent`). Only the first three fields are the user's
/// record; `currentVersion` and `enabled` are derived on every read, so the
/// card can show "a newer consent is available" without a second round-trip.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MatchSharingState {
    /// The version the user last accepted, or `None` while never-consented
    /// or revoked. Stored verbatim — any `u32` the caller sends lands here;
    /// whether it ENABLES anything is the strict comparison in
    /// [`Self::consent_enables`].
    pub consent_version: Option<u32>,
    /// RFC3339 UTC stamp of the most recent acceptance (kept across a
    /// revocation as history), `None` when never consented.
    pub accepted_at: Option<String>,
    /// RFC3339 UTC stamp of the most recent revocation, `None` while the
    /// consent stands (or was never given).
    pub revoked_at: Option<String>,
    /// The version this build wants — always [`MATCH_SHARING_CURRENT_VERSION`].
    pub current_version: u32,
    /// `consentVersion == currentVersion`, STRICTLY: `Some(0)` and `Some(2)`
    /// are records, not consent — only the exact current version enables.
    pub enabled: bool,
}

impl MatchSharingState {
    /// The strict gate, in the one place the wire flag and both Rust gates
    /// (mesh lookups, summary upload) read it: true only for
    /// `Some(MATCH_SHARING_CURRENT_VERSION)`.
    pub fn consent_enables(consent_version: Option<u32>) -> bool {
        consent_version == Some(MATCH_SHARING_CURRENT_VERSION)
    }

    /// The wire state for a persisted consent record (the three stored
    /// fields); `currentVersion` and `enabled` are computed here so a
    /// constant bump can never be masked by a stale file.
    pub fn from_consent(
        consent_version: Option<u32>,
        accepted_at: Option<String>,
        revoked_at: Option<String>,
    ) -> Self {
        Self {
            consent_version,
            accepted_at,
            revoked_at,
            current_version: MATCH_SHARING_CURRENT_VERSION,
            enabled: Self::consent_enables(consent_version),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wire shape the webui card mirrors: camelCase keys, the exact
    /// five-field set (an additive field fails here until the TS mirror
    /// learns it), and a stable serialize → deserialize round-trip.
    #[test]
    fn wire_shape_is_camel_case_with_the_exact_key_set() {
        let state = MatchSharingState::from_consent(
            Some(MATCH_SHARING_CURRENT_VERSION),
            Some("2026-12-24T08:00:00.000Z".into()),
            None,
        );
        let value = serde_json::to_value(&state).expect("serializes");
        assert_eq!(
            value,
            serde_json::json!({
                "consentVersion": MATCH_SHARING_CURRENT_VERSION,
                "acceptedAt": "2026-12-24T08:00:00.000Z",
                "revokedAt": null,
                "currentVersion": MATCH_SHARING_CURRENT_VERSION,
                "enabled": true,
            })
        );
        let back: MatchSharingState = serde_json::from_value(value).expect("parses its own shape");
        assert_eq!(back, state);

        // A never-consented record spells its nulls out — the card renders
        // the "not yet decided" state from them.
        let fresh = MatchSharingState::from_consent(None, None, None);
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::json!({
                "consentVersion": null,
                "acceptedAt": null,
                "revokedAt": null,
                "currentVersion": MATCH_SHARING_CURRENT_VERSION,
                "enabled": false,
            })
        );
    }

    /// The gate is STRICT: only the exact current version enables — never
    /// a missing consent, an older one (0), a newer one (2, or a u32 from a
    /// future build).
    #[test]
    fn enabled_is_strict_about_the_consent_version() {
        assert!(MatchSharingState::consent_enables(Some(
            MATCH_SHARING_CURRENT_VERSION
        )));
        for stale in [None, Some(0), Some(2), Some(u32::MAX)] {
            assert!(
                !MatchSharingState::consent_enables(stale),
                "{stale:?} must not enable the feature"
            );
            let state = MatchSharingState::from_consent(stale, None, None);
            assert!(!state.enabled);
            // The record itself is echoed verbatim — a future version is a
            // fact the card may explain, not something to clamp.
            assert_eq!(state.consent_version, stale);
        }
    }
}

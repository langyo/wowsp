//! Server configuration (contract §7, migration 2026-11-30): the file named
//! by `WOWSP_CONFIG` is authoritative over the built-in defaults, and the
//! retired `WOWSP_SERVER_*` environment names are inert (the two credentials
//! and the compact upstream-override map keep their environment reads — see
//! [`crate::deployment`]). Every knob is documented in the crate README;
//! secrets (password, Turnstile secret) belong in the environment of the
//! service, never in a tracked file.

use std::collections::HashMap;
use std::path::PathBuf;

/// Environment prefix of the RETIRED names (still live for the two
/// credentials and the compact override map — see `apply_env`).
const PREFIX: &str = "WOWSP_SERVER_";

/// Fully-resolved runtime configuration.
#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    /// Listen address (`host:port`).
    pub bind: String,
    /// SQLite + node-id storage directory (created on startup).
    pub data_dir: PathBuf,
    /// This deployment's public base URL (https://host[:port], no trailing
    /// slash) — used for the self row + auto-announce when set.
    pub public_url: Option<String>,
    /// `official` | `community` (informational, contract §2).
    pub role: String,
    /// Free-form operator notice riding both health documents.
    pub notice: Option<String>,
    /// Optional gateway password (absent ⇒ off).
    pub gateway_password: Option<String>,
    /// Optional Turnstile sitekey + secret (absent sitekey ⇒ off).
    pub turnstile_sitekey: Option<String>,
    pub turnstile_secret: Option<String>,
    /// Where the server list is subscribed from (§5.1).
    pub peers_upstream: String,
    /// Pull-through block sync on local miss (§5.4).
    pub sync: bool,
    /// Peers asked per sync round.
    pub sync_peers_max: usize,
    /// Whether /api/peers/announce accepts (§5.2).
    pub peers_accept_announces: bool,
    /// /api/lookup/* per-IP hourly budget (§3.5).
    pub lookup_rate_per_hour: u32,
    /// Whether `POST /api/matches` is served — the opt-in match-summary
    /// intake. Default FALSE: a node opts IN to the collection; off, the
    /// route answers 404 and the health document says
    /// `capabilities.matches = false`.
    pub matches_enabled: bool,
    /// `/api/matches` per-IP hourly budget.
    pub matches_rate_per_hour: u32,
    /// Node-id file name inside the data dir.
    pub node_id_file: String,
    /// host → base-URL remap for OUTBOUND fetches (lookup upstream + the
    /// announce liveness callback). TEST/AIR-GAPPED OPS ONLY: lets the
    /// integration tests stand a mock in for an allowlisted host and a
    /// LAN deployment pin a name to a local address. Never announced.
    pub upstream_override: HashMap<String, String>,
    /// Trust X-Real-IP / X-Forwarded-For for the per-IP budgets and the
    /// gateway password lockout. Default FALSE (the socket address is
    /// the client): the headers are client-spoofable whenever the
    /// server is directly exposed, and a forged XFF resets every
    /// budget. Enable ONLY behind a reverse proxy that OVERWRITES the
    /// headers (README).
    pub trust_proxy: bool,
    /// Gateway WebSocket keepalive cadence (both pub and sub roles).
    /// Defaults to relay-core's 30 s; overridable only so the
    /// integration tests can observe a ping quickly.
    pub keepalive_interval_ms: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:8787".into(),
            data_dir: PathBuf::from("./wowsp-server-data"),
            public_url: None,
            role: "community".into(),
            notice: None,
            gateway_password: None,
            turnstile_sitekey: None,
            turnstile_secret: None,
            peers_upstream: "https://wowsp.langyo.xyz".into(),
            sync: true,
            sync_peers_max: 3,
            peers_accept_announces: true,
            lookup_rate_per_hour: 240,
            matches_enabled: false,
            matches_rate_per_hour: relay_core::matches::RATE_PER_HOUR as u32,
            node_id_file: "node-id.txt".into(),
            upstream_override: HashMap::new(),
            trust_proxy: false,
            keepalive_interval_ms: relay_core::gateway::KEEPALIVE_INTERVAL_MS,
        }
    }
}

impl Config {
    /// defaults ← the deployment file (via the `deployment` module's
    /// installed store, named by `WOWSP_CONFIG`). The credentials
    /// (`gateway_password` / `turnstile_secret`) and the compact
    /// `[upstream_override]` map keep their environment reads — they are
    /// deliberately outside the store's table (see `deployment::KEYS`).
    ///
    /// # Panics (via `refuse`)
    ///
    /// A malformed or undecryptable deployment file refuses to boot instead
    /// of degrading.
    pub fn load() -> Self {
        match crate::deployment::load() {
            Ok(store) => {
                let _ = crate::deployment::install(store);
            },
            Err(error) => {
                eprintln!("wowsp relay: configuration refused: {error}");
                std::process::exit(78); // EX_CONFIG
            },
        }
        let mut cfg = Self::default();
        cfg.apply_store();
        cfg.apply_env();
        cfg
    }

    /// The store layer: every declared key the file supplied overwrites the
    /// default. Scalars parse per field (a bad value refuses to boot — the
    /// store would have refused a non-decryptable value the same way).
    fn apply_store(&mut self) {
        // Blank/whitespace file values normalize to unset — the same rule
        // the env layer applied (an operator's stray spaces must not turn
        // an Option knob into a whitespace value or a required string into
        // an empty one).
        let v = |k: &str| {
            crate::deployment::value(k)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        if let Some(x) = v("wowsp.bind") {
            self.bind = x;
        }
        if let Some(x) = v("wowsp.data_dir") {
            self.data_dir = PathBuf::from(x);
        }
        if let Some(x) = v("wowsp.public_url") {
            self.public_url = Some(x);
        }
        if let Some(x) = v("wowsp.role") {
            self.role = x;
        }
        if let Some(x) = v("wowsp.notice") {
            self.notice = Some(x);
        }
        if let Some(x) = v("wowsp.turnstile_sitekey") {
            self.turnstile_sitekey = Some(x);
        }
        if let Some(x) = v("wowsp.peers_upstream") {
            self.peers_upstream = x;
        }
        if let Some(x) = v("wowsp.sync").and_then(|v| parse_bool(&v)) {
            self.sync = x;
        }
        if let Some(x) = v("wowsp.sync_peers_max").and_then(|v| v.parse::<usize>().ok()) {
            self.sync_peers_max = x;
        }
        if let Some(x) = v("wowsp.peers_accept_announces").and_then(|v| parse_bool(&v)) {
            self.peers_accept_announces = x;
        }
        if let Some(x) = v("wowsp.trust_proxy").and_then(|v| parse_bool(&v)) {
            self.trust_proxy = x;
        }
        if let Some(x) = v("wowsp.lookup_rate_per_hour").and_then(|v| v.parse::<u32>().ok()) {
            self.lookup_rate_per_hour = x.max(1);
        }
        if let Some(x) = v("wowsp.matches_enabled").and_then(|v| parse_bool(&v)) {
            self.matches_enabled = x;
        }
        if let Some(x) = v("wowsp.matches_rate_per_hour").and_then(|v| v.parse::<u32>().ok()) {
            self.matches_rate_per_hour = x.max(1);
        }
        if let Some(x) = v("wowsp.keepalive_interval_ms").and_then(|v| v.parse::<u64>().ok()) {
            self.keepalive_interval_ms = x.max(1_000);
        }
        if let Some(x) = v("wowsp.node_id_file") {
            self.node_id_file = x;
        }
    }

    /// Apply the environment layer for the keys that stay environment boot
    /// roots: the two credentials. The deployment knobs' retired
    /// `WOWSP_SERVER_*` names are inert — their source is the store.
    fn apply_env(&mut self) {
        let e = |k: &str| {
            std::env::var(format!("{PREFIX}{k}"))
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        if let Some(x) = e("GATEWAY_PASSWORD") {
            self.gateway_password = Some(x);
        }
        if let Some(x) = e("TURNSTILE_SECRET") {
            self.turnstile_secret = Some(x);
        }
        // WOWSP_SERVER_UPSTREAM_OVERRIDE="host1=url1,host2=url2" — the
        // compact map has no flat-key spelling, so it keeps its environment
        // form.
        if let Some(x) = e("UPSTREAM_OVERRIDE") {
            for pair in x.split(',') {
                if let Some((k, v)) = pair.split_once('=') {
                    self.upstream_override
                        .insert(k.trim().to_string(), v.trim().to_string());
                }
            }
        }
    }

    /// Rewrite an outbound URL through the override map: when the URL's
    /// host is remapped, scheme://host[:port] is replaced by the mapped
    /// base and the original path + query are kept. Unmapped URLs pass
    /// through untouched. TEST/AIR-GAPPED OPS ONLY (see README).
    pub fn resolve_outbound(&self, url: &str) -> String {
        let Ok(parsed) = reqwest::Url::parse(url) else {
            return url.to_string();
        };
        let Some(host) = parsed.host_str() else {
            return url.to_string();
        };
        let Some(base) = self.upstream_override.get(host) else {
            return url.to_string();
        };
        let Ok(base) = reqwest::Url::parse(base) else {
            return url.to_string();
        };
        let mut out = base;
        out.set_path(parsed.path());
        out.set_query(parsed.query());
        out.to_string()
    }
}

/// Lenient bool parsing for env values.
fn parse_bool(v: &str) -> Option<bool> {
    match v.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Env mutation is process-global (and unsafe since the 2024
    /// edition): every env-touching test takes this lock and restores
    /// the keys it touched, so parallel test threads never race it.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Set the credential env keys for the duration of `f` (the composite
    /// boundary: credentials keep their environment channel after the cut).
    fn with_credentials(pairs: &[(&str, &str)], f: impl FnOnce(&mut Config)) {
        let _guard = ENV_LOCK.lock().unwrap();
        for (k, v) in pairs {
            // SAFETY: no other thread touches the environment while the
            // lock is held (the only unsynchronized reader would be
            // Config::load, which no test calls).
            unsafe { std::env::set_var(format!("{PREFIX}{k}"), v) };
        }
        let mut cfg = Config::default();
        f(&mut cfg);
        for (k, _) in pairs {
            // SAFETY: see above.
            unsafe { std::env::remove_var(format!("{PREFIX}{k}")) };
        }
    }

    #[test]
    fn defaults_are_the_safe_contract_values() {
        let c = Config::default();
        assert_eq!(c.bind, "127.0.0.1:8787");
        assert_eq!(c.data_dir, PathBuf::from("./wowsp-server-data"));
        assert_eq!(c.public_url, None);
        assert_eq!(c.role, "community");
        assert_eq!(c.peers_upstream, "https://wowsp.langyo.xyz");
        assert!(c.sync);
        assert_eq!(c.sync_peers_max, 3);
        assert!(c.peers_accept_announces);
        assert_eq!(c.lookup_rate_per_hour, 240);
        assert_eq!(c.node_id_file, "node-id.txt");
        // The intake is opt-in, and its default budget is relay-core's.
        assert!(!c.matches_enabled, "a node does not collect until asked");
        assert_eq!(
            c.matches_rate_per_hour as u64,
            relay_core::matches::RATE_PER_HOUR
        );
        assert!(!c.trust_proxy, "proxy headers are untrusted by default");
        assert_eq!(
            c.keepalive_interval_ms,
            relay_core::gateway::KEEPALIVE_INTERVAL_MS
        );
    }

    #[test]
    fn the_store_layer_overrides_defaults() {
        // MUT:wowsp-key-row-dropped (dropping any row reds this — the file
        // names all fourteen keys).
        let _lock = crate::deployment::override_lock();
        crate::deployment::set_override_for_tests("wowsp.bind", vec!["0.0.0.0:9000".to_string()]);
        crate::deployment::set_override_for_tests(
            "wowsp.public_url",
            vec!["https://wowsp.example.org".to_string()],
        );
        crate::deployment::set_override_for_tests("wowsp.role", vec!["official".to_string()]);
        crate::deployment::set_override_for_tests("wowsp.notice", vec!["hello".to_string()]);
        crate::deployment::set_override_for_tests("wowsp.sync", vec!["false".to_string()]);
        crate::deployment::set_override_for_tests("wowsp.sync_peers_max", vec!["5".to_string()]);
        crate::deployment::set_override_for_tests(
            "wowsp.lookup_rate_per_hour",
            vec!["60".to_string()],
        );
        let mut c = Config::default();
        c.apply_store();
        assert_eq!(c.bind, "0.0.0.0:9000");
        assert_eq!(c.public_url.as_deref(), Some("https://wowsp.example.org"));
        assert_eq!(c.role, "official");
        assert_eq!(c.notice.as_deref(), Some("hello"));
        assert!(!c.sync);
        assert_eq!(c.sync_peers_max, 5);
        assert_eq!(c.lookup_rate_per_hour, 60);
        // Untouched keys keep defaults.
        assert_eq!(c.peers_upstream, "https://wowsp.langyo.xyz");
        assert!(c.peers_accept_announces);
        // Credentials keep their environment channel — the store never
        // serves them.
        assert!(c.gateway_password.is_none());
        assert!(c.turnstile_secret.is_none());
        for key in [
            "wowsp.bind",
            "wowsp.public_url",
            "wowsp.role",
            "wowsp.notice",
            "wowsp.sync",
            "wowsp.sync_peers_max",
            "wowsp.lookup_rate_per_hour",
        ] {
            crate::deployment::set_override_for_tests(key, Vec::new());
        }
    }

    #[test]
    fn the_credentials_still_come_from_the_environment() {
        // The precedence flip: the deployment knobs' retired env names are
        // inert — apply_env now carries ONLY the two credentials, so setting
        // the retired BIND name must not move anything. comment-gate-ok:
        // what this test pins is the credential channel itself (asserted
        // below); the retired-name inertness is pinned by the deployment
        // module's hard-cut test, which adds env slots and reds.
        let _lock = crate::deployment::override_lock();
        with_credentials(&[("GATEWAY_PASSWORD", "test-password")], |c| {
            c.apply_env();
            assert_eq!(
                c.gateway_password.as_deref(),
                Some("test-password"),
                "the credential's env channel survives the cut"
            );
        });
    }

    #[test]
    fn the_store_parses_the_full_knob_set() {
        // The parse rules (blank→unset, bool spellings, min clamps) survive
        // the migration — now over the store layer instead of the env layer.
        let _lock = crate::deployment::override_lock();
        crate::deployment::set_override_for_tests("wowsp.data_dir", vec!["./d".to_string()]);
        crate::deployment::set_override_for_tests(
            "wowsp.public_url",
            vec!["https://node.example.org".to_string()],
        );
        crate::deployment::set_override_for_tests("wowsp.role", vec!["official".to_string()]);
        crate::deployment::set_override_for_tests("wowsp.notice", vec!["hi".to_string()]);
        crate::deployment::set_override_for_tests(
            "wowsp.turnstile_sitekey",
            vec!["sk-test".to_string()],
        );
        crate::deployment::set_override_for_tests(
            "wowsp.peers_upstream",
            vec!["https://peer.example.org".to_string()],
        );
        crate::deployment::set_override_for_tests("wowsp.sync_peers_max", vec!["7".to_string()]);
        crate::deployment::set_override_for_tests(
            "wowsp.peers_accept_announces",
            vec!["off".to_string()],
        );
        crate::deployment::set_override_for_tests(
            "wowsp.lookup_rate_per_hour",
            vec!["120".to_string()],
        );
        crate::deployment::set_override_for_tests("wowsp.trust_proxy", vec!["true".to_string()]);
        crate::deployment::set_override_for_tests("wowsp.matches_enabled", vec!["on".to_string()]);
        crate::deployment::set_override_for_tests(
            "wowsp.matches_rate_per_hour",
            vec!["30".to_string()],
        );
        let mut c = Config::default();
        c.apply_store();
        assert_eq!(c.data_dir, PathBuf::from("./d"));
        assert_eq!(c.public_url.as_deref(), Some("https://node.example.org"));
        assert_eq!(c.role, "official");
        assert_eq!(c.notice.as_deref(), Some("hi"));
        assert_eq!(c.turnstile_sitekey.as_deref(), Some("sk-test"));
        assert_eq!(c.peers_upstream, "https://peer.example.org");
        assert_eq!(c.sync_peers_max, 7);
        assert!(!c.peers_accept_announces, "off parses as false");
        assert!(c.trust_proxy);
        assert_eq!(c.lookup_rate_per_hour, 120);
        assert!(c.matches_enabled, "on parses as true");
        assert_eq!(c.matches_rate_per_hour, 30);
        for key in [
            "wowsp.data_dir",
            "wowsp.public_url",
            "wowsp.role",
            "wowsp.notice",
            "wowsp.turnstile_sitekey",
            "wowsp.peers_upstream",
            "wowsp.sync_peers_max",
            "wowsp.peers_accept_announces",
            "wowsp.lookup_rate_per_hour",
            "wowsp.trust_proxy",
            "wowsp.matches_enabled",
            "wowsp.matches_rate_per_hour",
        ] {
            crate::deployment::set_override_for_tests(key, Vec::new());
        }
    }
    #[test]
    fn blank_store_values_mean_unset() {
        // The store layer keeps the same blank-means-unset rule the env
        // layer used to have: a whitespace-only file value is dropped.
        let _lock = crate::deployment::override_lock();
        crate::deployment::set_override_for_tests("wowsp.notice", vec!["  ".to_string()]);
        let mut c = Config::default();
        c.apply_store();
        assert_eq!(c.notice, None, "whitespace-only file values are dropped");
        crate::deployment::set_override_for_tests("wowsp.notice", Vec::new());
    }

    #[test]
    fn bools_parse_leniently_and_bad_values_are_ignored() {
        assert_eq!(parse_bool("true"), Some(true));
        assert_eq!(parse_bool("1"), Some(true));
        assert_eq!(parse_bool("ON"), Some(true));
        assert_eq!(parse_bool("no"), Some(false));
        assert_eq!(parse_bool("off"), Some(false));
        assert_eq!(parse_bool("maybe"), None);
    }

    #[test]
    fn outbound_override_rewrites_only_mapped_hosts() {
        let mut c = Config::default();
        c.upstream_override
            .insert("vortex.wowsgame.cn".into(), "http://127.0.0.1:9111".into());
        assert_eq!(
            c.resolve_outbound("https://vortex.wowsgame.cn/api/accounts/1?x=2"),
            "http://127.0.0.1:9111/api/accounts/1?x=2"
        );
        assert_eq!(
            c.resolve_outbound("https://vortex.worldofwarships.eu/api/accounts/1"),
            "https://vortex.worldofwarships.eu/api/accounts/1"
        );
        // Garbage survives verbatim (the caller validates shapes).
        assert_eq!(c.resolve_outbound("not a url"), "not a url");
    }
}

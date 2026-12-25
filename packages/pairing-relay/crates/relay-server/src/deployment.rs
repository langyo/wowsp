//! wowsp relay-server's deployment knobs — listener, identity, content, and
//! rate limits — read from one configuration file.
//!
//! The relay previously layered three sources (defaults ← `wowsp-server.toml`
//! ← `WOWSP_SERVER_*` environment). The family ruling collapses that into
//! kirino-config with the opposite precedence: the file the deployment names
//! via `WOWSP_CONFIG` is the authoritative source, the built-in defaults are
//! the only fallback, and the retired `WOWSP_SERVER_*` environment names are
//! inert.
//!
//! # What stays in the environment
//!
//! Credentials are deliberately NOT in [`KEYS`]: `gateway_password` and
//! `turnstile_secret` keep their environment reads (the composite lookup in
//! `config::Config::load`). The `[upstream_override]` TOML table likewise
//! has no flat-key spelling — its compact `WOWSP_SERVER_UPSTREAM_OVERRIDE`
//! environment form remains the only source, and a config file that still
//! carries the table now fails the unknown-key guard (operators migrate the
//! pairs to that variable; the load error says exactly that).
//!
//! # Test support
//!
//! [`set_override_for_tests`] lets the unit tests inject values without
//! touching the process environment (edition 2024 marks env mutation
//! `unsafe`, and parallel tests would race anyway). The entry stays in the
//! map until the same test clears it in its own Drop; the env locks the
//! suites already hold serialise the tests.

use std::sync::OnceLock;

use kirino_config::{ConfigError, ConfigStore, KeySpec, Schema};

/// The environment variable naming the configuration file (A-class boot root).
pub const CONFIG_ENV: &str = "WOWSP_CONFIG";

/// Every deployment knob this crate reads: the file key and the retired
/// RUNTIME environment name it used to come from.
pub const KEYS: &[(&str, &str)] = &[
    ("wowsp.bind", "WOWSP_SERVER_BIND"),
    ("wowsp.data_dir", "WOWSP_SERVER_DATA_DIR"),
    ("wowsp.public_url", "WOWSP_SERVER_PUBLIC_URL"),
    ("wowsp.role", "WOWSP_SERVER_ROLE"),
    ("wowsp.notice", "WOWSP_SERVER_NOTICE"),
    ("wowsp.turnstile_sitekey", "WOWSP_SERVER_TURNSTILE_SITEKEY"),
    ("wowsp.peers_upstream", "WOWSP_SERVER_PEERS_UPSTREAM"),
    ("wowsp.sync", "WOWSP_SERVER_SYNC"),
    ("wowsp.sync_peers_max", "WOWSP_SERVER_SYNC_PEERS_MAX"),
    (
        "wowsp.peers_accept_announces",
        "WOWSP_SERVER_PEERS_ACCEPT_ANNOUNCES",
    ),
    ("wowsp.trust_proxy", "WOWSP_SERVER_TRUST_PROXY"),
    (
        "wowsp.lookup_rate_per_hour",
        "WOWSP_SERVER_LOOKUP_RATE_PER_HOUR",
    ),
    ("wowsp.matches_enabled", "WOWSP_SERVER_MATCHES_ENABLED"),
    ("wowsp.matches_rate_per_hour", "WOWSP_SERVER_MATCHES_RATE_PER_HOUR"),
    ("wowsp.keepalive_interval_ms", "WOWSP_SERVER_KEEPALIVE_MS"),
    ("wowsp.node_id_file", "WOWSP_SERVER_NODE_ID_FILE"),
];

/// wowsp's declared keys.
///
/// ```
/// # use relay_server::deployment::schema;
/// let schema = schema();
/// assert!(schema.validate().is_ok());
/// ```
#[must_use]
pub fn schema() -> Schema {
    Schema::new(
        // No `.env(..)`: the cut is deliberate — the deployment unit carries
        // `WOWSP_CONFIG` instead of the retired names.
        KEYS.iter().map(|(key, _)| KeySpec::plain(key)).collect(),
    )
}

/// Read the configuration file named by [`CONFIG_ENV`].
///
/// A missing file is not an error (every key falls back to its built-in
/// default); a malformed file, an unknown key, or a value that will not
/// decrypt **is**.
pub fn load() -> Result<ConfigStore, ConfigError> {
    ConfigStore::builder()
        .schema(schema())
        .file_from_env(CONFIG_ENV)
        .load()
}

/// Install the store for the process. Call once, early.
pub fn install(store: ConfigStore) -> Option<ConfigStore> {
    STORE.set(store).err()
}

/// The installed store, if [`install`] ran.
#[must_use]
pub fn store() -> Option<&'static ConfigStore> {
    STORE.get()
}

/// Resolve one key: a test override first (never populated in production),
/// then the installed store.
#[must_use]
pub fn value(key: &str) -> Option<String> {
    if let Some(values) = overrides()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(key)
    {
        return values.first().cloned();
    }
    store()?.plain(key)
}

static STORE: OnceLock<ConfigStore> = OnceLock::new();

static OVERRIDES: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<&'static str, Vec<String>>>,
> = std::sync::OnceLock::new();

fn overrides() -> &'static std::sync::Mutex<std::collections::HashMap<&'static str, Vec<String>>> {
    OVERRIDES.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// The per-binary lock every override-using test must hold across its
/// set → use → clear sequence: two tests' overrides on the same map would
/// otherwise interleave (the map's own mutex serialises single calls, not
/// whole sequences).
pub fn override_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// Test-support overrides, per key. Returns nothing — there is no guard to
/// hold: holding the map's own lock across a test would deadlock the next
/// `set` call in the same test. Overrides stay in the map until the SAME
/// test clears them in its own Drop.
pub fn set_override_for_tests(key: &'static str, values: Vec<String>) {
    let mut map = overrides().lock().unwrap_or_else(|e| e.into_inner());
    if values.is_empty() {
        map.remove(key);
    } else {
        map.insert(key, values);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wowsp-deployment-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    #[test]
    fn the_schema_validates() {
        schema().validate().expect("wowsp's declarations are legal");
    }

    #[test]
    fn keys_are_unique_and_namespaced() {
        let mut seen = std::collections::HashSet::new();
        for (key, _) in KEYS {
            assert!(key.starts_with("wowsp."), "{key} must be namespaced");
            assert!(seen.insert(*key), "{key} declared twice");
        }
    }

    #[test]
    fn credentials_are_not_declared() {
        // The cut's boundary: the two credentials and the compact override
        // map MUST stay outside this table — they keep their environment
        // sources.
        for credential in [
            "WOWSP_SERVER_GATEWAY_PASSWORD",
            "WOWSP_SERVER_TURNSTILE_SECRET",
            "WOWSP_SERVER_UPSTREAM_OVERRIDE",
        ] {
            assert!(
                !KEYS.iter().any(|(k, _)| *k == credential),
                "{credential} stays a boot root"
            );
        }
    }

    #[test]
    fn a_file_supplies_every_declared_key() {
        // Every declared key gets a value here: a row dropped from the table
        // would leave its setting unconfigurable (the load refuses the file
        // as carrying an unknown key) — MUT:wowsp-key-row-dropped reds this.
        let dir = scratch("file");
        let path = dir.join("wowsp-server.toml");
        std::fs::write(
            &path,
            "[wowsp]\n\
             bind = \"0.0.0.0:9000\"\n\
             data_dir = \"/var/lib/wowsp\"\n\
             public_url = \"https://wowsp.example.org\"\n\
             role = \"official\"\n\
             notice = \"hello\"\n\
             turnstile_sitekey = \"site-key\"\n\
             peers_upstream = \"https://upstream.example.org\"\n\
             sync = \"false\"\n\
             sync_peers_max = \"5\"\n\
             peers_accept_announces = \"false\"\n\
             trust_proxy = \"true\"\n\
             lookup_rate_per_hour = \"60\"\n\
             keepalive_interval_ms = \"45000\"\n\
             node_id_file = \"node-id.txt\"\n\
             matches_enabled = \"true\"\n\
             matches_rate_per_hour = \"30\"\n",
        )
        .expect("write");
        let store = ConfigStore::builder()
            .schema(schema())
            .file(&path)
            .load()
            .expect("load");
        for (key, value) in [
            ("wowsp.bind", "0.0.0.0:9000"),
            ("wowsp.data_dir", "/var/lib/wowsp"),
            ("wowsp.public_url", "https://wowsp.example.org"),
            ("wowsp.role", "official"),
            ("wowsp.notice", "hello"),
            ("wowsp.turnstile_sitekey", "site-key"),
            ("wowsp.peers_upstream", "https://upstream.example.org"),
            ("wowsp.sync", "false"),
            ("wowsp.sync_peers_max", "5"),
            ("wowsp.peers_accept_announces", "false"),
            ("wowsp.trust_proxy", "true"),
            ("wowsp.lookup_rate_per_hour", "60"),
            ("wowsp.keepalive_interval_ms", "45000"),
            ("wowsp.node_id_file", "node-id.txt"),
            ("wowsp.matches_enabled", "true"),
            ("wowsp.matches_rate_per_hour", "30"),
        ] {
            assert_eq!(
                store.plain(key).as_deref(),
                Some(value),
                "{key} must resolve from the file"
            );
        }
    }

    #[test]
    fn an_undeclared_key_refuses_the_load() {
        let dir = scratch("unknown");
        let path = dir.join("wowsp-server.toml");
        std::fs::write(&path, "[wowsp]\nbind_ = \"x\"\n").expect("write");
        assert!(
            ConfigStore::builder()
                .schema(schema())
                .file(&path)
                .load()
                .is_err()
        );
    }

    #[test]
    fn the_override_channel_feeds_value() {
        // No store installed: the override path must not depend on one.
        let _lock = override_lock();
        set_override_for_tests("wowsp.bind", vec!["0.0.0.0:9001".to_string()]);
        assert_eq!(
            value("wowsp.bind").as_deref(),
            Some("0.0.0.0:9001"),
            "the override must feed value()"
        );
        set_override_for_tests("wowsp.bind", Vec::new());
        assert!(
            value("wowsp.bind").is_none(),
            "clearing the override returns the store's (empty) answer"
        );
    }

    #[test]
    fn the_hard_cut_is_total_for_declared_keys() {
        // MUT:wowsp-env-slot-restored (adding `.env(env)` for any key reds
        // this). With the file naming nothing, every declared key must be
        // unset — even when its retired environment name is set.
        let dir = scratch("hard-cut");
        let path = dir.join("wowsp-server.toml");
        std::fs::write(&path, "[wowsp]\n").expect("write");
        // SAFETY: this test is the only reader of these two names in the
        // process, and both are removed before it returns.
        unsafe {
            std::env::set_var("WOWSP_SERVER_BIND", "0.0.0.0:9999");
            std::env::set_var("WOWSP_SERVER_SYNC", "false");
        }
        let store = ConfigStore::builder()
            .schema(schema())
            .file(&path)
            .load()
            .expect("load");
        assert!(store.plain("wowsp.bind").is_none());
        assert!(store.plain("wowsp.sync").is_none());
        unsafe {
            std::env::remove_var("WOWSP_SERVER_BIND");
            std::env::remove_var("WOWSP_SERVER_SYNC");
        }
    }
}

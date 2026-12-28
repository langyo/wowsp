//! Global outbound network proxy configuration.
//!
//! Every HTTP request WoWSP makes (WG API stats lookups, ship encyclopedia,
//! model pack downloads, update checks) rides a client built here — the
//! [`HttpPair`] twins or [`build_direct_http_client`] — so the
//! Settings -> Network choice applies globally:
//!
//!   system  follow the OS proxy settings: env vars, then a configured
//!           PAC script (commands/pac.rs), then the WinINET manual proxy
//!   none    connect directly, ignore any proxy
//!   manual  always use one fixed proxy URL (e.g. http://127.0.0.1:7890)
//!
//! PERSISTENCE (see `settings_store` for the shared policy): a flat TOML
//! file `network-config.toml` under the appdata root. `mode` is a real enum
//! now — an invalid value (typo, removed option, hand edit) deserializes to
//! [`ProxyMode::Unknown`] and is sanitized onto the current-version default
//! (`system`), and the corrected value is FORCED back to disk so the fix
//! sticks instead of silently re-applying every boot. Upgrades from the
//! pre-TOML build find their old `network-config.json`, parse it once, and
//! rewrite it as TOML (the legacy file is deleted only after the TOML write
//! succeeded).

use anyhow::anyhow;
use std::path::Path;

use serde::{Deserialize, Serialize};

use wowsp_tauri_shared::CommandResult;

use crate::paths;
use crate::settings_store::{self, SettingsSource};

pub const NETWORK_CONFIG_FILE: &str = "network-config.toml";
/// Pre-TOML persistence of the same settings — read once, then retired.
const LEGACY_NETWORK_CONFIG_FILE: &str = "network-config.json";

/// Header prepended to the canonical file so a user opening it finds the
/// valid values spelled out. Part of the canonical text (the heal-write
/// comparison in [`load_config_from`] includes it), so hand-removed comments
/// come back on the next corrective write — that is fine.
const FILE_HEADER: &str = "# WoWSP network settings. mode = \"system\" | \"none\" | \"manual\".\n\
                           # Invalid values are reset to the defaults by the app.\n";

/// Targets that must never ride ANY proxy: loopback (locally served
/// update artifacts, dev mirrors) and the RFC1918/link-local private
/// ranges (LAN pairing traffic, whose peer is a phone on the same Wi-Fi,
/// never something the user's outbound proxy could reach). Consumed as a
/// reqwest NoProxy list by the fixed-proxy arm and, entry by entry, by
/// the PAC closure in commands/pac.rs.
pub(crate) const PROXY_BYPASS_LIST: &str =
    "localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16";

/// The proxy strategy. Deserialized everywhere a `mode` string arrives (the
/// TOML/JSON file, the `set_network_config` IPC) so a bad value can never
/// fail a load: serde maps anything unrecognized onto `Unknown`, which
/// [`sanitize`] then resolves to the default. `Unknown` is never persisted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyMode {
    System,
    None,
    Manual,
    /// Any unrecognized value (typo, removed future option, hand edit).
    /// Sanitizes to [`ProxyMode::System`] before the config is used or saved.
    #[serde(other)]
    Unknown,
}

/// Proxy mode + optional manual URL. Mirrored by the webui NetworkConfig
/// (camelCase field names — the IPC shape doubles as the TOML key set so
/// there is exactly one spelling to keep in sync).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConfig {
    pub mode: ProxyMode,
    /// Manual proxy URL, only consulted when mode == "manual".
    #[serde(default)]
    pub proxy: Option<String>,
    /// Mirror base for remote resources (ship portraits etc.). Empty →
    /// the official Wargaming CDN. See commands/media.rs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_cdn: Option<String>,
    /// LEGACY single-mirror override, deserialize-only compat: sanitize
    /// folds a non-empty value into the HEAD of [`github_mirrors`] and the
    /// field itself never survives a load or a save. The IPC (and old
    /// on-disk files) still accept it so older writers keep working.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_mirror: Option<String>,
    /// User-configured ghproxy-style mirror prefixes for GitHub downloads
    /// (updates, resource packs, mod catalog), tried in order before the
    /// official route; empty → direct GitHub, with the built-in mirror
    /// ladder as fallback only. See commands/github_mirror.rs.
    #[serde(default)]
    pub github_mirrors: Vec<String>,
    /// User-configured Hugging Face endpoint bases (a mirror or a private
    /// gateway) for the `ai` model channel, tried in saved order before
    /// the official route; empty → the official endpoint (+ built-ins once
    /// the `ai` wave lands). Base URLs only, https enforced. See
    /// docs/en/designs/ai-models.md section 7.
    #[serde(default)]
    pub huggingface_mirrors: Vec<String>,
    /// Whether stats-family lookups ride the cache mesh first (docs/en/
    /// designs/cache-mesh.md §6.1). Default ON — the mesh is the same
    /// trust level as any upstream and a miss falls through to the
    /// existing proxy→direct chain unchanged.
    #[serde(default = "default_stats_cache_enabled")]
    pub stats_cache_enabled: bool,
    /// Ordered, user-managed cache-mesh server roots (§6.1). The official
    /// node by default; tried in order before the autodiscovered
    /// community nodes. Sanitized like the mirror ladders (https-only,
    /// loopback http tolerated, trim, dedupe, cap 8).
    #[serde(default = "default_stats_cache_servers")]
    pub stats_cache_servers: Vec<String>,
    /// Whether community nodes from the official `/api/peers` broadcast
    /// list are used AFTER the user's own list (§6.1). One-click off in
    /// the 缓存服务器 settings pane.
    #[serde(default = "default_stats_peer_autodiscover")]
    pub stats_peer_autodiscover: bool,
}

fn default_stats_cache_enabled() -> bool {
    true
}

fn default_stats_cache_servers() -> Vec<String> {
    vec![wowsp_tauri_shared::OFFICIAL_CACHE_SERVER_URL.to_string()]
}

fn default_stats_peer_autodiscover() -> bool {
    true
}

impl Default for NetworkConfig {
    fn default() -> Self {
        Self {
            mode: ProxyMode::System,
            proxy: None,
            resource_cdn: None,
            github_mirror: None,
            github_mirrors: Vec::new(),
            huggingface_mirrors: Vec::new(),
            stats_cache_enabled: default_stats_cache_enabled(),
            stats_cache_servers: default_stats_cache_servers(),
            stats_peer_autodiscover: default_stats_peer_autodiscover(),
        }
    }
}

/// Trim a free-form URL-ish field; `None` for anything empty. URL fields the
/// app must be able to FETCH from additionally require a scheme — a value
/// without one could never produce a working request, so the field resets to
/// its default (direct WG CDN / mirror ladder).
fn sanitize_url_field(
    value: Option<String>,
    field: &'static str,
    require_scheme: bool,
) -> Option<String> {
    let trimmed = value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    match trimmed {
        Some(v) if require_scheme && !looks_like_url(&v) => {
            tracing::warn!("network config: ignoring invalid {field} {v:?} (no usable URL scheme)");
            None
        },
        other => other,
    }
}

/// Scheme check that deliberately stays shallow: `http://`, `https://` (and
/// `socks5://`/`socks5h://` for the manual proxy, which reqwest supports),
/// matched case-insensitively. Full URL validation belongs to the HTTP
/// stack; this only filters values that can never work.
fn looks_like_url(value: &str) -> bool {
    let Some((scheme, _rest)) = value.split_once("://") else {
        return false;
    };
    matches!(
        scheme.to_ascii_lowercase().as_str(),
        "http" | "https" | "socks5" | "socks5h"
    ) && !value.chars().any(char::is_whitespace)
}

/// Audit wowsp-R1-1 (residual hardening): the `github_mirror` setting
/// fronts the installer download channel. The Ed25519-signed digest
/// verification (#1076/#1079) already prevents a tampered installer
/// from ever spawning; rejecting plaintext `http://` mirrors removes
/// the remaining MITM DoS surface (garbage bytes → digest mismatch →
/// blocked update with confusing errors).
fn looks_like_https_mirror(value: &str) -> bool {
    value.starts_with("https://") && !value.chars().any(char::is_whitespace)
}

/// Max endpoint bases retained per provider — a longer ladder is noise, and
/// the saved file is the user's; extras are dropped with a warning.
const MAX_MIRRORS_PER_PROVIDER: usize = 8;

/// Sanitize one Hugging Face endpoint base: trimmed, https only, no
/// whitespace/query/fragment, all trailing '/' stripped. `None` when the
/// value could never address a hub; the caller logs and drops it.
fn sanitize_endpoint_base(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        tracing::warn!("network config: ignoring empty huggingfaceMirrors entry");
        return None;
    }
    if !trimmed.starts_with("https://") || trimmed.chars().any(char::is_whitespace) {
        tracing::warn!("network config: ignoring non-https huggingfaceMirrors entry {trimmed:?}");
        return None;
    }
    if trimmed.contains('?') || trimmed.contains('#') {
        tracing::warn!(
            "network config: ignoring huggingfaceMirrors entry {trimmed:?} (query/fragment)"
        );
        return None;
    }
    Some(trimmed.to_string())
}

/// Sanitize the cache-mesh server ladder (docs/en/designs/cache-mesh.md
/// §6.1 — "sanitized like the mirror ladders"): the gateway URL policy
/// (commands/gateway/urls.rs) normalizes each root — bare hosts gain
/// `https://`, trailing slashes fold away, https is enforced with the
/// loopback plain-http exception (a LAN node on `http://127.0.0.1:8787`
/// stays legal) — then empties/unusable values drop and the survivors
/// dedupe in saved order, capped at `MAX_MIRRORS_PER_PROVIDER`.
fn sanitize_cache_servers(raw: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut servers: Vec<String> = Vec::new();
    for entry in raw {
        let trimmed = entry.trim();
        // Inner whitespace can never address a host (the same gate
        // looks_like_https_mirror holds the GitHub ladder to).
        if trimmed.chars().any(char::is_whitespace) {
            tracing::warn!("network config: ignoring whitespace statsCacheServers entry {entry:?}");
            continue;
        }
        let root = match super::gateway::urls::normalize_https_root(trimmed) {
            Ok(root) => root,
            Err(e) => {
                tracing::warn!(
                    "network config: ignoring invalid statsCacheServers entry {entry:?} ({e})"
                );
                continue;
            },
        };
        if servers.len() >= MAX_MIRRORS_PER_PROVIDER {
            tracing::warn!(
                "network config: dropping statsCacheServers entry {root:?} \
                 (more than {MAX_MIRRORS_PER_PROVIDER} servers)"
            );
            continue;
        }
        if !servers.iter().any(|s| s.eq_ignore_ascii_case(&root)) {
            servers.push(root);
        }
    }
    servers
}

/// The fallback layer proper: resolve every invalid field onto the
/// current-version default. Runs on EVERY load and before EVERY save, so
/// neither the on-disk file nor the webui can smuggle a broken config past
/// this point.
pub fn sanitize(mut config: NetworkConfig) -> NetworkConfig {
    if config.mode == ProxyMode::Unknown {
        tracing::warn!("network config: unknown proxy mode, resetting to \"system\"");
        config.mode = ProxyMode::System;
    }
    config.proxy = sanitize_url_field(config.proxy, "proxy", true);
    config.resource_cdn = sanitize_url_field(config.resource_cdn, "resourceCdn", true);
    // Audit wowsp-R1-1 carried over to the list form: every mirror fronts
    // the installer download channel — https only (see
    // looks_like_https_mirror). Entries are trimmed, trailing '/' are all
    // stripped (the saved config — and the IPC echo — stays slash-free,
    // exactly like the ladder DTO), and empties / non-https values /
    // duplicates are dropped (with the saved order preserved).
    let mut mirrors: Vec<String> = Vec::with_capacity(config.github_mirrors.len());
    for raw in config.github_mirrors.drain(..) {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            tracing::warn!("network config: ignoring empty githubMirrors entry");
            continue;
        }
        if !looks_like_https_mirror(trimmed) {
            tracing::warn!(
                "network config: ignoring non-https githubMirrors entry {trimmed:?} \
                 (installer channel requires https)"
            );
            continue;
        }
        if !mirrors.iter().any(|m| m == trimmed) {
            mirrors.push(trimmed.to_string());
        }
    }
    // The legacy single-mirror override folds into the HEAD of the list
    // (unless an identical entry is already there) and the field itself
    // never survives sanitize — the list is the only stored form.
    if let Some(legacy) = config.github_mirror.take() {
        let trimmed = legacy.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            tracing::warn!("network config: ignoring empty githubMirror entry");
        } else if !looks_like_https_mirror(trimmed) {
            tracing::warn!(
                "network config: ignoring non-https githubMirror {trimmed:?} \
                 (installer channel requires https)"
            );
        } else if !mirrors.iter().any(|m| m == trimmed) {
            mirrors.insert(0, trimmed.to_string());
        }
    }
    config.github_mirrors = mirrors;
    // Hugging Face endpoint bases: https only, no query/fragment, trailing
    // '/' stripped, capped and deduped in saved order. Unlike the GitHub
    // list this is purely additive configuration — nothing consumes it
    // until the `ai` channel wave lands, but sanitizing it here keeps a
    // hand-edited file from poisoning the later ladder.
    let mut hf_mirrors: Vec<String> = Vec::with_capacity(config.huggingface_mirrors.len());
    for raw in config.huggingface_mirrors.drain(..) {
        let Some(endpoint) = sanitize_endpoint_base(&raw) else {
            continue;
        };
        if hf_mirrors.len() >= MAX_MIRRORS_PER_PROVIDER {
            tracing::warn!(
                "network config: dropping huggingfaceMirrors entry {endpoint:?} \
                 (more than {MAX_MIRRORS_PER_PROVIDER} endpoints)"
            );
            continue;
        }
        if !hf_mirrors.iter().any(|m| m == &endpoint) {
            hf_mirrors.push(endpoint);
        }
    }
    config.huggingface_mirrors = hf_mirrors;
    config.stats_cache_servers = sanitize_cache_servers(config.stats_cache_servers.drain(..));
    // "manual" without a usable URL would silently mean "no proxy at all"
    // — the safest reading of a half-broken manual config is the default.
    if config.mode == ProxyMode::Manual && config.proxy.is_none() {
        tracing::warn!("network config: manual mode without a proxy URL, resetting to \"system\"");
        config.mode = ProxyMode::System;
    }
    config
}

/// The on-disk shape. A dedicated file struct (not the IPC struct) so the
/// TOML writer can skip `None` fields — `toml` cannot serialize a bare null,
/// while the IPC JSON keeps `proxy: null` for the frontend's exact shape.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NetworkConfigTomlFile {
    mode: ProxyMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resource_cdn: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    github_mirrors: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    huggingface_mirrors: Vec<String>,
    stats_cache_enabled: bool,
    // No skip-when-empty here (unlike the mirror lists): the mesh's
    // default ladder is NON-empty, so an emptied list must persist as
    // an explicit empty array — omitting the key would resurrect the
    // official default on the next load and a deliberately mesh-less
    // config could never survive a restart.
    #[serde(default)]
    stats_cache_servers: Vec<String>,
    stats_peer_autodiscover: bool,
}

/// Serialize the canonical file text (header + flat TOML keys).
pub(crate) fn canonical_toml(config: &NetworkConfig) -> anyhow::Result<String> {
    let file = NetworkConfigTomlFile {
        mode: config.mode,
        proxy: config.proxy.clone(),
        resource_cdn: config.resource_cdn.clone(),
        github_mirrors: config.github_mirrors.clone(),
        huggingface_mirrors: config.huggingface_mirrors.clone(),
        stats_cache_enabled: config.stats_cache_enabled,
        stats_cache_servers: config.stats_cache_servers.clone(),
        stats_peer_autodiscover: config.stats_peer_autodiscover,
    };
    let body = toml::to_string(&file).map_err(|e| anyhow!("serialize network config: {e}"))?;
    Ok(format!("{FILE_HEADER}{body}"))
}

/// Load the persisted config; falls back to system-proxy defaults.
pub fn load_config() -> NetworkConfig {
    match paths::ensure_data_dir() {
        Ok(dir) => load_config_from(&dir),
        Err(_) => NetworkConfig::default(),
    }
}

/// Testable core of [`load_config`]: read (TOML first, legacy JSON second),
/// sanitize, and heal-write whenever the disk does not already hold the
/// canonical text — the migration and the invalid-value correction are the
/// same code path by design.
pub(crate) fn load_config_from(dir: &Path) -> NetworkConfig {
    let loaded = settings_store::load_raw(dir, NETWORK_CONFIG_FILE, LEGACY_NETWORK_CONFIG_FILE);
    let Some(raw) = loaded.raw else {
        return NetworkConfig::default();
    };
    // One tolerant parser per source format; a parse failure is just another
    // flavor of "invalid config" and lands on the defaults below.
    let parsed = match loaded.source {
        SettingsSource::Toml => toml::from_str::<NetworkConfig>(&raw).ok(),
        SettingsSource::LegacyJson | SettingsSource::Missing => {
            serde_json::from_str::<NetworkConfig>(&raw).ok()
        },
    };
    let config = sanitize(parsed.unwrap_or_default());
    if let Ok(canonical) = canonical_toml(&config) {
        settings_store::heal(
            dir,
            NETWORK_CONFIG_FILE,
            LEGACY_NETWORK_CONFIG_FILE,
            loaded.source,
            Some(&raw),
            &canonical,
        );
    }
    config
}

/// Config as returned to the webui, with the OS proxy pre-resolved so the
/// frontend can pass it to plugins (e.g. the updater) that accept a proxy URL.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConfigResponse {
    pub mode: ProxyMode,
    pub proxy: Option<String>,
    pub resource_cdn: Option<String>,
    /// The user mirror list (sanitized, saved order).
    pub github_mirrors: Vec<String>,
    /// The Hugging Face endpoint bases (sanitized, saved order).
    pub huggingface_mirrors: Vec<String>,
    /// Whether stats lookups ride the cache mesh first (cache-mesh.md §6.1).
    pub stats_cache_enabled: bool,
    /// The cache-mesh server roots (sanitized, saved order; official
    /// default) — the 缓存服务器 pane's list.
    pub stats_cache_servers: Vec<String>,
    /// Whether autodiscovered community nodes ride after the user's list.
    pub stats_peer_autodiscover: bool,
    /// LEGACY display compat: the list head, `None` when the list is
    /// empty — older webui builds render this single field.
    pub github_mirror: Option<String>,
    pub effective_proxy: Option<String>,
    /// Which channel the decision resolved to ("manual" | "env" |
    /// "registry" | "pac"). A PAC policy has no single proxy URL, so this
    /// provenance is how the settings pane marks it BEFORE the first
    /// probe — the config snapshot is the pane's only data until
    /// 测试连接 runs.
    pub proxy_source: Option<&'static str>,
}

impl From<NetworkConfig> for NetworkConfigResponse {
    fn from(cfg: NetworkConfig) -> Self {
        let effective_proxy = effective_proxy(&cfg);
        let proxy_source = effective_proxy_source(&cfg);
        let github_mirrors = cfg.github_mirrors;
        Self {
            mode: cfg.mode,
            proxy: cfg.proxy,
            resource_cdn: cfg.resource_cdn,
            github_mirror: github_mirrors.first().cloned(),
            github_mirrors,
            huggingface_mirrors: cfg.huggingface_mirrors,
            stats_cache_enabled: cfg.stats_cache_enabled,
            stats_cache_servers: cfg.stats_cache_servers,
            stats_peer_autodiscover: cfg.stats_peer_autodiscover,
            effective_proxy,
            proxy_source,
        }
    }
}

#[tauri::command]
pub fn get_network_config() -> CommandResult<NetworkConfigResponse> {
    let config = load_config();
    // Merely opening the settings pane bootstraps a configured PAC
    // script: a deduplicated background fetch (no await, no client
    // needed) so this very read — and every later client build — sees
    // the loaded engine as early as possible instead of only after the
    // first real request happens to fire.
    if matches!(config.mode, ProxyMode::System | ProxyMode::Unknown)
        && super::pac::is_stale_or_empty()
    {
        super::pac::kick_refresh();
    }
    Ok(config.into())
}

/// Persist the config and return the SANITIZED result actually stored. The
/// return value matters: sanitize may correct the payload (unknown mode,
/// scheme-less URL, manual-without-proxy → system), and the settings UI
/// re-syncs from this response so what the user SEES is what every HTTP
/// client now uses — a silent correction would leave the UI claiming a
/// proxy that is not in effect.
#[tauri::command]
pub fn set_network_config(config: NetworkConfig) -> CommandResult<NetworkConfigResponse> {
    // Sanitize BEFORE persisting: the file only ever holds valid values, so
    // a bogus IPC payload self-corrects instead of poisoning every later
    // load (which would sanitize it anyway — belt and suspenders).
    let config = sanitize(config);
    // Mode only — a manual proxy URL may embed credentials.
    tracing::info!(mode = ?config.mode, "network config saved");
    // ensure_data_dir / store are anyhow errors now — `?` flows verbatim.
    let dir = paths::ensure_data_dir()?;
    let canonical = canonical_toml(&config)?;
    settings_store::store(&dir, NETWORK_CONFIG_FILE, &canonical)?;
    settings_store::retire_legacy_json(&dir, LEGACY_NETWORK_CONFIG_FILE);
    Ok(config.into())
}

/// Which outbound channel a config resolves to. The SINGLE decision
/// http_builder_for / effective_proxy / effective_proxy_source /
/// HttpPair::has_proxy share, so the proxy URL, its provenance label and
/// the actual routing cannot drift apart (they used to be three
/// independent reads of env/registry that could disagree).
#[derive(Debug, Clone, PartialEq, Eq)]
enum ProxyChannel {
    /// No proxy — plain direct connections.
    Direct,
    /// One fixed proxy URL for every request; source labels where it
    /// came from (the manual setting, an env var, the WinINET registry)
    /// for the diagnostics provenance.
    Fixed { url: String, source: &'static str },
    /// The WinINET PAC script is configured AND loaded: routing is
    /// decided per request by FindProxyForURL (no single URL exists),
    /// through the engine in commands/pac.rs.
    Pac,
}

/// What the PAC engine currently knows about the configured script —
/// the injected shape of the precedence core below (tests pin these
/// without touching the registry, the env or the engine).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PacAvailability {
    NotConfigured,
    Loaded,
    Unavailable,
}

/// The system-mode precedence core, dependency-injected for tests: env
/// vars first (tools deliberately override the OS settings), then the PAC
/// script while it is actually Loaded; when a PAC is configured but
/// Unavailable (or not yet attempted) the WinINET manual proxy takes
/// over — the fallback WinINET itself applies — and otherwise direct.
fn system_channel_injected(
    env: Option<String>,
    pac: PacAvailability,
    wininet: Option<String>,
) -> ProxyChannel {
    if let Some(url) = env {
        return ProxyChannel::Fixed { url, source: "env" };
    }
    match pac {
        PacAvailability::Loaded => ProxyChannel::Pac,
        PacAvailability::NotConfigured | PacAvailability::Unavailable => match wininet {
            Some(url) => ProxyChannel::Fixed {
                url,
                source: "registry",
            },
            None => ProxyChannel::Direct,
        },
    }
}

/// The real system-mode read: env vars, the PAC engine's knowledge, the
/// WinINET manual proxy.
fn system_channel() -> ProxyChannel {
    let env = env_proxy();
    let pac = match super::pac::configured_url() {
        None => PacAvailability::NotConfigured,
        Some(url) => match super::pac::engine_status_for(Some(&url)) {
            Some(super::pac::PacStatus::Loaded) => PacAvailability::Loaded,
            _ => PacAvailability::Unavailable,
        },
    };
    let wininet = wininet_proxy();
    system_channel_injected(env, pac, wininet)
}

/// Which channel the config resolves to — everything proxy-shaped
/// routes through this one decision.
fn channel_for(config: &NetworkConfig) -> ProxyChannel {
    match config.mode {
        ProxyMode::None => ProxyChannel::Direct,
        ProxyMode::Manual => {
            match config
                .proxy
                .clone()
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
            {
                Some(url) => ProxyChannel::Fixed {
                    url,
                    source: "manual",
                },
                None => ProxyChannel::Direct,
            }
        },
        // System (and Unknown, if an unsanitized config ever reaches here —
        // the OS proxy is the safest reading of "we don't know").
        ProxyMode::System | ProxyMode::Unknown => system_channel(),
    }
}

/// Resolve the proxy URL the config selects. "none" yields None (direct);
/// "system" consults the OS settings; "manual" uses the pinned URL. A PAC
/// channel has no single URL — routing there is per request — so it
/// reads as None here.
pub fn effective_proxy(config: &NetworkConfig) -> Option<String> {
    match channel_for(config) {
        ProxyChannel::Direct => None,
        ProxyChannel::Fixed { url, .. } => Some(url),
        ProxyChannel::Pac => None,
    }
}

/// Which channel the config resolved to — the diagnostics panel labels
/// the provenance instead of showing a bare URL. "pac" names the PAC
/// engine's per-request routing. None when no proxy is in effect.
pub fn effective_proxy_source(config: &NetworkConfig) -> Option<&'static str> {
    match channel_for(config) {
        ProxyChannel::Direct => None,
        ProxyChannel::Fixed { source, .. } => Some(source),
        ProxyChannel::Pac => Some("pac"),
    }
}

/// The environment-variable half of [`system_proxy`] — the probes must
/// tell "env override" apart from "OS settings" for the diagnostics
/// panel's provenance label.
fn env_proxy() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(v) = std::env::var(key) {
            let v = v.trim().to_string();
            if !v.is_empty() {
                return Some(v);
            }
        }
    }
    None
}

#[cfg(windows)]
fn wininet_proxy() -> Option<String> {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        .ok()?;
    let enabled: u32 = key.get_value("ProxyEnable").ok()?;
    if enabled == 0 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").ok()?;
    // WinINET: "host:port" or per-scheme "http=...;https=...;ftp=...".
    let pick = |scheme: &str| {
        server
            .split(';')
            .find(|s| s.trim_start().starts_with(scheme))
            .and_then(|s| s.split_once('=').map(|x| x.1))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let raw = pick("https=")
        .or_else(|| pick("http="))
        .unwrap_or_else(|| server.trim().to_string());
    if raw.is_empty() {
        return None;
    }
    let url = if raw.contains("://") {
        raw
    } else {
        format!("http://{raw}")
    };
    Some(url)
}

#[cfg(not(windows))]
fn wininet_proxy() -> Option<String> {
    None
}

/// The WinINET picture the diagnostics panel shows. Of the two extra
/// channels WinINET can configure, the PAC script (`AutoConfigURL`) is
/// now FOLLOWED by the downloader while the engine in commands/pac.rs
/// has it loaded (pacUrl/pacStatus expose that state, including the
/// unavailable/degraded case); WPAD auto-detect remains the one channel
/// the Rust stack cannot follow (reqwest has no discovery engine), so a
/// WPAD-only network still reads as "direct" here and the panel must
/// say so instead of silently failing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxyContext {
    pub manual_proxy_enabled: bool,
    pub pac_configured: bool,
    pub auto_detect: bool,
    /// The AutoConfigURL value (None when absent), so the frontend can
    /// show WHERE the PAC script comes from.
    pub pac_url: Option<String>,
    /// "loaded" | "unavailable" for a configured script; null when no
    /// PAC is configured. Unavailable covers fetch/parse/eval failure
    /// AND the configured-but-not-yet-fetched window.
    pub pac_status: Option<&'static str>,
}

/// Read the WinINET proxy context (never fails: an unreadable key reads as
/// "nothing configured", the same degrade-to-default stance the rest of
/// this module takes). The PAC fields come from the pac module's SINGLE
/// AutoConfigURL read site plus a pure status read \u2014 no fetch happens
/// here (network_probe refreshes before it reports).
#[cfg(windows)]
pub fn system_proxy_context() -> SystemProxyContext {
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    let Ok(key) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
    else {
        return SystemProxyContext::default();
    };
    let manual_proxy_enabled: bool = key
        .get_value::<u32, _>("ProxyEnable")
        .map(|v| v != 0)
        .unwrap_or(false);
    let auto_detect: bool = key
        .get_value::<u32, _>("AutoDetect")
        .map(|v| v != 0)
        .unwrap_or(false);
    let pac_url = super::pac::configured_url();
    let pac_configured = pac_url.is_some();
    let pac_status = super::pac::status_string_for(pac_url.as_deref());
    SystemProxyContext {
        manual_proxy_enabled,
        pac_configured,
        auto_detect,
        pac_url,
        pac_status,
    }
}

#[cfg(not(windows))]
pub fn system_proxy_context() -> SystemProxyContext {
    SystemProxyContext::default()
}

/// Review M-5, pure core of the redirect policy above: a hop is allowed
/// when its TARGET scheme is https (or anything non-plain), and plain
/// http only toward a loopback host (dev mirrors). The scheme history is
/// deliberately ignored — an http→http chain is the caller's original
/// choice; the gate exists to stop an https session being bounced onto
/// cleartext.
fn redirect_hop_allowed(url: &reqwest::Url) -> Result<(), &'static str> {
    if url.scheme() != "http" {
        return Ok(());
    }
    let host = url.host_str().unwrap_or("");
    let loopback = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]";
    if loopback {
        Ok(())
    } else {
        Err("redirect refused: plain-http hop off loopback")
    }
}

/// Build a reqwest client builder honoring the persisted network config.
/// All outbound HTTP in the app goes through here so the Settings -> Network
/// choice is truly global. Callers that need a client-level timeout (small
/// JSON lookups) apply it on the returned builder before build(). Connect
/// gets a global ceiling so a dead host can never stall a lookup forever —
/// per-request bodies set their own `.timeout()` where it matters.
pub fn http_client_builder() -> anyhow::Result<reqwest::ClientBuilder> {
    let config = load_config();
    http_builder_for(&config)
}

/// [`http_client_builder`] against an explicit config — the testable core
/// and the builder [`HttpPair::build`] shares so one config load feeds both
/// clients of a pair.
fn http_builder_for(config: &NetworkConfig) -> anyhow::Result<reqwest::ClientBuilder> {
    builder_for_channel(config, &channel_for(config))
}

/// [`http_builder_for`] with the channel resolved once by the caller \u2014
/// HttpPair::build_with reuses one channel decision for both twins so the
/// registry/env reads (and the PAC status) cannot shift between them.
fn builder_for_channel(
    config: &NetworkConfig,
    channel: &ProxyChannel,
) -> anyhow::Result<reqwest::ClientBuilder> {
    let mut builder = reqwest::Client::builder()
        .user_agent("WoWSP/0.1 (https://github.com/langyo/wowsp)")
        .connect_timeout(std::time::Duration::from_secs(15))
        // Audit M-5d + review M-5: follow redirects with a bounded chain
        // (reqwest's default is no redirect handling — an error — which
        // breaks legitimate mirrors), and REFUSE a scheme downgrade: an
        // https origin 302-ing to http strips TLS exactly when the
        // client believed it had it. Plain-http hops stay legal only
        // toward a loopback target (dev mirrors); everything else must
        // stay https (or start plain and stay plain — the policy gates
        // the hop's TARGET scheme, not the chain's history).
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("redirect chain too long");
            }
            match redirect_hop_allowed(attempt.url()) {
                Ok(()) => attempt.follow(),
                Err(reason) => attempt.error(reason),
            }
        }));
    // Android has no SChannel/native-tls, so reqwest builds on rustls there
    // — and reqwest 0.13's rustls support defaults its verifier to
    // rustls-platform-verifier, whose Android backend is JVM Kotlin glue we
    // do not ship. tls_certs_only() switches the verifier to a plain
    // webpki RootCertStore over the bundled Mozilla CA bundle instead (the
    // same trust set the webpki-roots crate compiles in). Desktop keeps its
    // SChannel path untouched.
    #[cfg(target_os = "android")]
    {
        builder = builder.tls_certs_only(android_tls_roots()?);
    }
    match channel {
        ProxyChannel::Fixed { url, .. } => {
            let mut proxy =
                reqwest::Proxy::all(url.clone()).map_err(|e| anyhow!("proxy {url}: {e}"))?;
            // Loopback targets (locally served update artifacts, dev mirrors)
            // must never ride the proxy — several proxies refuse or mangle
            // requests back to the very machine they run on — and neither
            // must the RFC1918/link-local private ranges: they carry LAN
            // pairing traffic, whose peer is a phone on the same Wi-Fi,
            // never something the user's outbound proxy could reach.
            proxy = proxy.no_proxy(reqwest::NoProxy::from_string(PROXY_BYPASS_LIST));
            builder = builder.proxy(proxy);
        },
        // The PAC route: a per-request custom intercept answering
        // FindProxyForURL (see commands/pac.rs — the closure also
        // self-bypasses loopback/private targets, since reqwest's
        // no_proxy list is dead config for custom intercepts).
        ProxyChannel::Pac => {
            builder = builder.proxy(super::pac::pac_proxy()?);
        },
        // System mode with nothing found (and Unknown) keeps reqwest's own
        // system detection on \u2014 the historical fallback \u2014 while an
        // explicit "none" config hard-disables every proxy.
        ProxyChannel::Direct => {
            if config.mode == ProxyMode::None {
                builder = builder.no_proxy();
            }
        },
    }
    // PAC bootstrap: in system mode with a configured script the engine
    // must eventually LOAD, or a PAC-only network silently rides the
    // registry fallback forever. The builder path is sync and fires on
    // every client build, so this only KICKS a deduplicated background
    // refresh when the engine is empty/stale \u2014 requests built meanwhile
    // keep the channel they resolved (typically the registry fallback,
    // matching WinINET's own degraded behavior) until the script lands.
    if matches!(config.mode, ProxyMode::System | ProxyMode::Unknown)
        && super::pac::is_stale_or_empty()
    {
        super::pac::kick_refresh();
    }
    Ok(builder)
}

/// A deliberately direct client: the persisted proxy policy is bypassed
/// entirely (no configured proxy, no system detection). LAN pairing is
/// the canonical caller — a phone on the same Wi-Fi is unreachable
/// through the user's outbound proxy; the private-range no_proxy entries
/// in http_builder_for are belt-and-braces on top of this, not the only
/// guard.
pub fn build_direct_http_client() -> anyhow::Result<reqwest::Client> {
    http_client_builder()?
        .no_proxy()
        .build()
        .map_err(|e| anyhow!("direct http client: {e}"))
}

// ── Connectivity diagnostics (设置 → 网络 → 诊断) ─────────────────────────

/// One probe attempt's ceiling: a diagnostics row must resolve quickly even
/// on a black-holed proxy — the panel is read by a human watching a spinner.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// The two probe targets answer different questions: GitHub is the
/// content family (usually unreachable mainland-directly, proxy-only),
/// and the WG API is the stats family (reachable directly in CN, often
/// degraded itself). Transport success is the measurement — any HTTP
/// status proves the path works; business status is not the probe's
/// business.
const PROBE_ENDPOINTS: [(&str, &str); 2] = [
    ("github", "https://github.com/robots.txt"),
    ("wg-api", "https://api.worldofwarships.asia/"),
];

/// One endpoint × one path result.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkProbeRow {
    /// Catalogue label of the probed endpoint ("github" / "wg-api").
    pub endpoint: String,
    /// Which stack was measured: "proxy" or "direct".
    pub path: String,
    /// True when the request got an HTTP response at all (any status).
    pub ok: bool,
    pub status: Option<u16>,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

/// The whole diagnostics snapshot: the effective policy plus the probe
/// matrix. `system` carries the WinINET picture with the PAC state the
/// downloader now actually follows (pacUrl/pacStatus; WPAD stays the one
/// unsupported channel), and `direct_preferred_hosts` discloses hosts
/// the fallback chain has already handed to the direct path — the
/// "proxy is broken right now, direct works" state, visible without
/// reading logs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkProbeReport {
    pub mode: ProxyMode,
    pub effective_proxy: Option<String>,
    pub proxy_source: Option<String>,
    pub system: SystemProxyContext,
    pub rows: Vec<NetworkProbeRow>,
    pub direct_preferred_hosts: Vec<String>,
}

/// The host a probe URL dials — the input the pacing gate keys on.
/// `None` when the URL does not parse or names no host; the gate treats
/// unknown hosts as a no-op, so those sends proceed unchanged.
fn probe_dial_host(url: &str) -> Option<String> {
    reqwest::Url::parse(url)
        .ok()?
        .host_str()
        .map(str::to_string)
}

/// One probe: GET `url` over `client`, timing the attempt. Never fails —
/// a transport error becomes a failed row with its Display text. Each send
/// passes the pacing gate first ([`pace_before_dial`]): the wg-api endpoint
/// shares the stats family's per-IP WG budget, and this user-clicked probe
/// was the one WG dial still outside the gate. github.com is unpaced (the
/// gate no-ops it), and the reservation waits OUTSIDE the measured window —
/// `elapsed_ms` stays a pure transport figure.
async fn probe_one(
    client: &reqwest::Client,
    endpoint: &str,
    path: &str,
    url: &str,
) -> NetworkProbeRow {
    if let Some(host) = probe_dial_host(url) {
        super::upstream_health::pace_before_dial(&host).await;
    }
    let started = std::time::Instant::now();
    let outcome = client.get(url).timeout(PROBE_TIMEOUT).send().await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(resp) => NetworkProbeRow {
            endpoint: endpoint.to_string(),
            path: path.to_string(),
            ok: true,
            status: Some(resp.status().as_u16()),
            elapsed_ms,
            error: None,
        },
        Err(e) => NetworkProbeRow {
            endpoint: endpoint.to_string(),
            path: path.to_string(),
            ok: false,
            status: None,
            elapsed_ms,
            error: Some(format!("{e}")),
        },
    }
}

/// `#[tauri::command]`: the 网络诊断 panel's one-shot snapshot. Probes
/// every endpoint over every path that is actually in effect (the proxy
/// arm is skipped when no proxy is configured — direct-only is the
/// truth there), runs them sequentially so the two rows per endpoint
/// never fight for the same socket budget, and includes the config
/// provenance + WinINET context so the panel can explain a failure
/// ("PAC unavailable, riding the manual proxy") instead of just
/// rendering red. The PAC engine is refreshed FIRST (awaited, deduped
/// with any background kick) so the channel the probe pair builds with
/// and the reported pacStatus reflect this-boot truth, not stale
/// knowledge.
#[tauri::command]
pub async fn network_probe() -> CommandResult<NetworkProbeReport> {
    super::pac::refresh_if_stale().await;
    let config = load_config();
    let effective = effective_proxy(&config);
    let pair = HttpPair::build(|b| b.timeout(PROBE_TIMEOUT))?;
    let mut rows = Vec::new();
    for (endpoint, url) in PROBE_ENDPOINTS {
        if pair.has_proxy() {
            rows.push(probe_one(pair.proxied(), endpoint, "proxy", url).await);
        }
        rows.push(probe_one(pair.direct(), endpoint, "direct", url).await);
    }
    Ok(NetworkProbeReport {
        mode: config.mode,
        effective_proxy: effective,
        proxy_source: effective_proxy_source(&config).map(str::to_string),
        system: system_proxy_context(),
        rows,
        direct_preferred_hosts: crate::commands::upstream_health::direct_preferred_hosts(),
    })
}

/// A proxy-honoring client plus its always-direct twin — the unit the
/// stats-family transports ride (see
/// `upstream_health::get_with_fallback`): the configured policy drives the
/// primary client exactly as the single client it replaces did, and when a
/// proxy is actually in effect a transport-level failure degrades to one
/// attempt over the direct twin before the request fails for good. With no
/// proxy in effect the twins are equivalent and the pair adds nothing.
/// Clone is cheap (both clients are internally Arc'd) — fan-out sites clone
/// the pair per task exactly like they cloned bare clients before.
#[derive(Clone)]
pub struct HttpPair {
    proxied: reqwest::Client,
    direct: reqwest::Client,
    /// Whether the configured policy actually routes the primary client
    /// through a proxy — the fallback arm only makes sense then.
    has_proxy: bool,
}

impl HttpPair {
    /// Build both clients from one configuration closure and the persisted
    /// network config. The closure applies the family's UA/timeout settings
    /// to each builder; it must stay `Copy` because both twins run through
    /// it.
    pub fn build(
        configure: impl FnOnce(reqwest::ClientBuilder) -> reqwest::ClientBuilder + Copy,
    ) -> anyhow::Result<Self> {
        let config = load_config();
        Self::build_with(&config, configure)
    }

    /// [`build`]'s testable core: an explicit config instead of the
    /// persisted one. The builder is reconstructed per client (reqwest's
    /// `ClientBuilder` is not `Clone`) — a cheap config transform. The
    /// channel is resolved ONCE for both twins so a registry/PAC state
    /// flip between the two builds cannot produce mismatched twins.
    fn build_with(
        config: &NetworkConfig,
        configure: impl FnOnce(reqwest::ClientBuilder) -> reqwest::ClientBuilder + Copy,
    ) -> anyhow::Result<Self> {
        let channel = channel_for(config);
        let proxied = configure(builder_for_channel(config, &channel)?)
            .build()
            .map_err(|e| anyhow!("http client: {e}"))?;
        // no_proxy() both clears the policy proxy the base may carry and
        // disables system-proxy detection — the twin is direct by
        // construction, whatever the environment says.
        let direct = configure(builder_for_channel(config, &channel)?)
            .no_proxy()
            .build()
            .map_err(|e| anyhow!("http client: {e}"))?;
        // A PAC channel DOES proxy (per request, through the engine) —
        // the fallback arm must run so a failing PAC-resolved proxy
        // degrades onto the direct twin like any other proxy would.
        Ok(Self {
            proxied,
            direct,
            has_proxy: channel != ProxyChannel::Direct,
        })
    }

    pub(crate) fn proxied(&self) -> &reqwest::Client {
        &self.proxied
    }

    pub(crate) fn direct(&self) -> &reqwest::Client {
        &self.direct
    }

    pub(crate) fn has_proxy(&self) -> bool {
        self.has_proxy
    }

    /// Hand-built pair for tests (a local stub for the direct twin, a
    /// dead-proxy client for the proxied one).
    #[cfg(test)]
    pub(crate) fn from_clients(
        proxied: reqwest::Client,
        direct: reqwest::Client,
        has_proxy: bool,
    ) -> Self {
        Self {
            proxied,
            direct,
            has_proxy,
        }
    }
}

/// The Mozilla CA root bundle vendored at `res/ca-bundle.pem` (refreshed
/// from https://curl.se/docs/caextract.html). Android-only TLS trust anchor
/// source — see the comment in [http_client_builder].
#[cfg(target_os = "android")]
fn android_tls_roots() -> anyhow::Result<Vec<reqwest::tls::Certificate>> {
    let pem: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/res/ca-bundle.pem"));
    reqwest::tls::Certificate::from_pem_bundle(pem).map_err(|e| anyhow!("bundled CA bundle: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wowsp-test-network-{tag}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The provenance label matches the mode that actually drives the
    /// client — manual reports "manual", none reports nothing, and a
    /// half-manual config (no URL) has no proxy to label.
    #[test]
    fn proxy_source_labels_manual_and_none_modes() {
        let manual = NetworkConfig {
            mode: ProxyMode::Manual,
            proxy: Some("http://127.0.0.1:7890".into()),
            ..NetworkConfig::default()
        };
        assert_eq!(effective_proxy_source(&manual), Some("manual"));

        let none = NetworkConfig {
            mode: ProxyMode::None,
            ..NetworkConfig::default()
        };
        assert_eq!(effective_proxy_source(&none), None);

        let half_manual = NetworkConfig {
            mode: ProxyMode::Manual,
            proxy: None,
            ..NetworkConfig::default()
        };
        assert_eq!(effective_proxy_source(&half_manual), None);
    }

    /// The pair's proxy flag mirrors the config the twins were built from:
    /// the fallback chain arms itself only when a proxy is actually in
    /// effect (a "none"/proxy-less "system" config rides direct only).
    #[test]
    fn pair_reports_proxy_presence_from_the_config() {
        let none = NetworkConfig {
            mode: ProxyMode::None,
            ..NetworkConfig::default()
        };
        let pair = HttpPair::build_with(&none, |b| b).expect("none pair");
        assert!(!pair.has_proxy());

        let manual = NetworkConfig {
            mode: ProxyMode::Manual,
            proxy: Some("http://127.0.0.1:7890".into()),
            ..NetworkConfig::default()
        };
        let pair = HttpPair::build_with(&manual, |b| b).expect("manual pair");
        assert!(pair.has_proxy());
    }

    /// Review M-5: the redirect gate refuses a plain-http hop off
    /// loopback (the https→http downgrade) and keeps loopback + https
    /// hops legal.
    #[test]
    fn redirect_gate_refuses_plain_http_off_loopback() {
        let https = reqwest::Url::parse("https://mirror.example.org/x").unwrap();
        assert!(redirect_hop_allowed(&https).is_ok());
        let http_loopback = reqwest::Url::parse("http://127.0.0.1:8787/x").unwrap();
        assert!(redirect_hop_allowed(&http_loopback).is_ok());
        let http_localhost = reqwest::Url::parse("http://localhost:8787/x").unwrap();
        assert!(redirect_hop_allowed(&http_localhost).is_ok());
        let downgrade = reqwest::Url::parse("http://evil.example.org/x").unwrap();
        assert!(redirect_hop_allowed(&downgrade).is_err());
    }

    /// The probe's pacing seam extracts exactly the gate's key: the wg-api
    /// endpoint yields its bare host (a member of the WG pacing table — the
    /// gate reserves a slot for it), github yields its own (not in the
    /// table — the gate no-ops and the row stays untouched), and an
    /// unparsable URL yields nothing (the send proceeds ungated).
    #[test]
    fn probe_dial_host_extracts_the_pacing_gate_key() {
        assert_eq!(
            probe_dial_host("https://api.worldofwarships.asia/").as_deref(),
            Some("api.worldofwarships.asia")
        );
        assert_eq!(
            probe_dial_host("https://github.com/robots.txt").as_deref(),
            Some("github.com")
        );
        assert_eq!(probe_dial_host("not a url"), None);
    }

    /// Wiring witness for the probe's gate (the m1 guard
    /// `the_chain_passes_its_paced_gate_before_dialing`, one seam over): a
    /// paced host on a scheme reqwest refuses to dial AT ALL (ftp — rejected
    /// synchronously, no DNS, no socket) must still show exactly one pacing
    /// reservation before the send attempt; delete the gate line in
    /// [`probe_one`] and this goes red while every row-shaped test stays
    /// green.
    #[tokio::test]
    async fn the_probe_passes_its_paced_gate_before_dialing() {
        use std::sync::atomic::Ordering;
        // Serialize against the chain witness (upstream_health) — the delta==1
        // assertion reads a process-global counter (see PACED_WITNESS_LOCK).
        let _witness = crate::commands::upstream_health::PACED_WITNESS_LOCK
            .lock()
            .await;
        let paced_before = crate::commands::upstream_health::PACED_SENDS.load(Ordering::SeqCst);
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("client");
        let row = probe_one(&client, "wg-api", "direct", "ftp://clans.wowsgame.cn/").await;
        assert!(!row.ok, "the undialable scheme must return a failed row");
        assert!(row.error.is_some(), "the refusal text must carry");
        assert_eq!(
            crate::commands::upstream_health::PACED_SENDS.load(Ordering::SeqCst) - paced_before,
            1,
            "exactly one pacing reservation before the refused dial"
        );
    }

    /// A legacy JSON config migrates to canonical TOML on load, and the
    /// legacy file is retired only after the TOML write succeeded.
    #[test]
    fn migrates_legacy_json_to_toml() {
        let dir = temp_dir("migrate");
        std::fs::write(
            dir.join(LEGACY_NETWORK_CONFIG_FILE),
            r#"{"mode":"manual","proxy":"http://127.0.0.1:7890"}"#,
        )
        .unwrap();

        let cfg = load_config_from(&dir);
        assert_eq!(cfg.mode, ProxyMode::Manual);
        assert_eq!(cfg.proxy.as_deref(), Some("http://127.0.0.1:7890"));

        let toml_text = std::fs::read_to_string(dir.join(NETWORK_CONFIG_FILE)).unwrap();
        assert!(toml_text.contains("mode = \"manual\""));
        assert!(!dir.join(LEGACY_NETWORK_CONFIG_FILE).exists());

        // Second load: canonical file → no rewrite, same values.
        let again = load_config_from(&dir);
        assert_eq!(again, cfg);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An invalid mode (typo / removed value) heals onto the default AND the
    /// corrected value is forced back to disk — the bad value never survives
    /// a boot.
    #[test]
    fn invalid_mode_is_reset_and_healed() {
        let dir = temp_dir("invalid-mode");
        std::fs::write(
            dir.join(LEGACY_NETWORK_CONFIG_FILE),
            r#"{"mode":"maunal","proxy":"http://127.0.0.1:7890"}"#,
        )
        .unwrap();

        let cfg = load_config_from(&dir);
        assert_eq!(cfg.mode, ProxyMode::System);
        // The valid manual URL is retained (mode is the only thing that was
        // broken) — flipping the mode back to manual later finds it intact.
        assert_eq!(cfg.proxy.as_deref(), Some("http://127.0.0.1:7890"));
        let toml_text = std::fs::read_to_string(dir.join(NETWORK_CONFIG_FILE)).unwrap();
        assert!(toml_text.contains("mode = \"system\""));
        assert!(!toml_text.contains("maunal"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An unknown mode inside the canonical TOML file heals exactly like the
    /// legacy-JSON flavor — reset to the default and forced back to disk.
    #[test]
    fn invalid_mode_in_toml_is_reset_and_healed() {
        let dir = temp_dir("invalid-mode-toml");
        std::fs::write(
            dir.join(NETWORK_CONFIG_FILE),
            "mode = \"maunal\"
",
        )
        .unwrap();
        let cfg = load_config_from(&dir);
        assert_eq!(cfg.mode, ProxyMode::System);
        assert!(
            !std::fs::read_to_string(dir.join(NETWORK_CONFIG_FILE))
                .unwrap()
                .contains("maunal"),
            "the corrected value is forced back to disk"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Garbage TOML → defaults, healed file. A canonical file parses back
    /// unchanged (steady state: no rewrite).
    #[test]
    fn garbage_toml_falls_back_to_defaults() {
        let dir = temp_dir("garbage");
        std::fs::write(dir.join(NETWORK_CONFIG_FILE), "not toml at all [").unwrap();
        let cfg = load_config_from(&dir);
        assert_eq!(cfg, NetworkConfig::default());
        let healed = std::fs::read_to_string(dir.join(NETWORK_CONFIG_FILE)).unwrap();
        assert_eq!(healed, canonical_toml(&NetworkConfig::default()).unwrap());

        // Steady state: loading the just-healed file keeps it byte-identical.
        let before = std::fs::read_to_string(dir.join(NETWORK_CONFIG_FILE)).unwrap();
        let _ = load_config_from(&dir);
        let after = std::fs::read_to_string(dir.join(NETWORK_CONFIG_FILE)).unwrap();
        assert_eq!(before, after);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Field sanitization: whitespace-only URLs drop to None, scheme-less
    /// URLs drop to None, manual-without-proxy resets to system, a
    /// scheme-less CDN does not survive a save, and a mirror entry lands
    /// in the list normalized (trimmed, trailing slash stripped).
    #[test]
    fn sanitize_drops_unusable_urls_and_half_manual() {
        let mut cfg = sanitize(NetworkConfig {
            mode: ProxyMode::Manual,
            proxy: Some("   ".into()),
            resource_cdn: Some("example.com/cdn".into()),
            github_mirrors: vec!["  https://mirror.example/  ".into()],
            ..NetworkConfig::default()
        });
        assert_eq!(cfg.mode, ProxyMode::System, "manual without proxy → system");
        assert_eq!(cfg.resource_cdn, None);
        assert_eq!(cfg.github_mirrors, vec!["https://mirror.example"]);
        assert_eq!(cfg.github_mirror, None, "the legacy field never survives");

        cfg = sanitize(NetworkConfig {
            mode: ProxyMode::Manual,
            proxy: Some("socks5://127.0.0.1:1080".into()),
            ..NetworkConfig::default()
        });
        assert_eq!(cfg.mode, ProxyMode::Manual);
        assert_eq!(cfg.proxy.as_deref(), Some("socks5://127.0.0.1:1080"));
    }

    /// Hugging Face endpoint bases keep only https roots, strip trailing
    /// slashes, dedupe and leave the GitHub list untouched.
    #[test]
    fn sanitize_normalizes_huggingface_mirrors() {
        let cfg = sanitize(NetworkConfig {
            huggingface_mirrors: vec![
                " https://hf-mirror.com/ ".into(),
                "http://insecure.example".into(),
                "https://hf-mirror.com".into(),
                "https://ok.example/path?x=1".into(),
                "https://eight.example".into(),
            ],
            github_mirrors: vec!["https://ghfast.top".into()],
            ..NetworkConfig::default()
        });
        assert_eq!(
            cfg.huggingface_mirrors,
            vec!["https://hf-mirror.com", "https://eight.example"]
        );
        assert_eq!(cfg.github_mirrors, vec!["https://ghfast.top"]);
    }

    /// The Hugging Face endpoint list round-trips through the canonical TOML
    /// file and is omitted when empty (existing files stay byte-identical).
    #[test]
    fn huggingface_mirrors_round_trip_through_toml() {
        let dir = temp_dir("hf-mirrors");
        let cfg = NetworkConfig {
            mode: ProxyMode::None,
            huggingface_mirrors: vec!["https://hf-mirror.com".into()],
            ..NetworkConfig::default()
        };
        std::fs::write(dir.join(NETWORK_CONFIG_FILE), canonical_toml(&cfg).unwrap()).unwrap();
        let loaded = load_config_from(&dir);
        assert_eq!(loaded.huggingface_mirrors, cfg.huggingface_mirrors);
        assert!(
            !canonical_toml(&NetworkConfig::default())
                .unwrap()
                .contains("huggingfaceMirrors"),
            "an empty list never writes the key"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Cache-mesh server roots (cache-mesh.md §6.1): bare hosts gain
    /// https://, trailing slashes fold away, plain http survives ONLY on
    /// loopback (the LAN-node exception), unusable values drop, and the
    /// ladder dedupes (case-insensitively) capped at 8 in saved order.
    #[test]
    fn sanitize_normalizes_stats_cache_servers() {
        let cfg = sanitize(NetworkConfig {
            stats_cache_servers: vec![
                " cache.example.org/ ".into(),
                "http://insecure.example".into(),
                "http://127.0.0.1:8787".into(),
                "https://cache.example.org".into(),
                "not a url".into(),
            ],
            ..NetworkConfig::default()
        });
        assert_eq!(
            cfg.stats_cache_servers,
            vec!["https://cache.example.org", "http://127.0.0.1:8787"]
        );
        // The mesh defaults survive a sanitize that touches nothing else.
        assert!(cfg.stats_cache_enabled);
        assert!(cfg.stats_peer_autodiscover);
    }

    /// The stats-cache ladder caps at 8 roots (saved order, extras drop).
    #[test]
    fn sanitize_caps_stats_cache_servers_at_eight() {
        let cfg = sanitize(NetworkConfig {
            stats_cache_servers: (0..10)
                .map(|i| format!("https://mesh-{i}.example.org"))
                .collect(),
            ..NetworkConfig::default()
        });
        assert_eq!(cfg.stats_cache_servers.len(), 8);
        assert_eq!(cfg.stats_cache_servers[0], "https://mesh-0.example.org");
        assert_eq!(cfg.stats_cache_servers[7], "https://mesh-7.example.org");
    }

    /// Old config files keep parsing: a TOML without the stats-cache keys
    /// lands on the mesh defaults (enabled, official node, autodiscover
    /// on), and the canonical round-trip preserves a customized ladder.
    #[test]
    fn stats_cache_fields_default_and_round_trip() {
        let legacy = toml::from_str::<NetworkConfig>("mode = \"none\"\n").unwrap();
        assert!(legacy.stats_cache_enabled);
        assert_eq!(
            legacy.stats_cache_servers,
            vec![wowsp_tauri_shared::OFFICIAL_CACHE_SERVER_URL]
        );
        assert!(legacy.stats_peer_autodiscover);

        let dir = temp_dir("stats-cache");
        let cfg = NetworkConfig {
            mode: ProxyMode::None,
            stats_cache_enabled: false,
            stats_cache_servers: vec![
                "https://wowsp.langyo.xyz".into(),
                "http://127.0.0.1:8787".into(),
            ],
            stats_peer_autodiscover: false,
            ..NetworkConfig::default()
        };
        std::fs::write(dir.join(NETWORK_CONFIG_FILE), canonical_toml(&cfg).unwrap()).unwrap();
        let loaded = load_config_from(&dir);
        assert!(!loaded.stats_cache_enabled);
        assert_eq!(loaded.stats_cache_servers, cfg.stats_cache_servers);
        assert!(!loaded.stats_peer_autodiscover);

        // An EMPTIED ladder stays empty across a save+load (the mesh-off
        // state is durable — the official default must not resurrect).
        let emptied = NetworkConfig {
            stats_cache_servers: Vec::new(),
            ..cfg
        };
        std::fs::write(
            dir.join(NETWORK_CONFIG_FILE),
            canonical_toml(&emptied).unwrap(),
        )
        .unwrap();
        let reloaded = load_config_from(&dir);
        assert!(
            reloaded.stats_cache_servers.is_empty(),
            "an emptied ladder must survive a reload"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The mode enum round-trips through serde in every direction the app
    /// uses it (IPC JSON, TOML file), with unknowns collapsing to Unknown.
    #[test]
    fn proxy_mode_serde_round_trip() {
        let json = serde_json::from_str::<NetworkConfig>(r#"{"mode":"none"}"#).unwrap();
        assert_eq!(json.mode, ProxyMode::None);
        let bad = serde_json::from_str::<NetworkConfig>(r#"{"mode":"banana"}"#).unwrap();
        assert_eq!(bad.mode, ProxyMode::Unknown);
        let toml_cfg = toml::from_str::<NetworkConfig>("mode = \"manual\"\n").unwrap();
        assert_eq!(toml_cfg.mode, ProxyMode::Manual);
        assert_eq!(
            serde_json::to_value(ProxyMode::Manual).unwrap(),
            serde_json::json!("manual")
        );
    }

    /// The legacy single-mirror override folds into the HEAD of the list
    /// (normalized) and the legacy field itself never survives sanitize.
    /// A legacy value that duplicates a list entry adds nothing.
    #[test]
    fn legacy_github_mirror_folds_into_the_list_head() {
        let cfg = sanitize(NetworkConfig {
            github_mirror: Some("https://old.example".into()),
            github_mirrors: vec![
                "https://first.example/".into(),
                "https://second.example".into(),
            ],
            ..NetworkConfig::default()
        });
        assert_eq!(
            cfg.github_mirrors,
            vec![
                "https://old.example",
                "https://first.example",
                "https://second.example"
            ]
        );
        assert_eq!(cfg.github_mirror, None, "the legacy field is consumed");

        let cfg = sanitize(NetworkConfig {
            github_mirror: Some("https://first.example".into()),
            github_mirrors: vec![
                "https://first.example".into(),
                "https://second.example".into(),
            ],
            ..NetworkConfig::default()
        });
        assert_eq!(
            cfg.github_mirrors,
            vec!["https://first.example", "https://second.example"],
            "an already-present legacy value does not move to the head"
        );
    }

    /// Mirror-list entries: trimmed, trailing '/' all stripped, empties
    /// dropped, non-https dropped, duplicates collapsed (first position
    /// kept).
    #[test]
    fn github_mirrors_entries_are_sanitized() {
        let cfg = sanitize(NetworkConfig {
            github_mirrors: vec![
                "  https://a.example  ".into(),
                "https://a.example".into(),
                "   ".into(),
                "".into(),
                "http://plain.example".into(),
                "notaurl".into(),
                "https://b.example//".into(),
            ],
            ..NetworkConfig::default()
        });
        assert_eq!(
            cfg.github_mirrors,
            vec!["https://a.example", "https://b.example"],
            "trailing slashes are stripped, dupes and non-https dropped"
        );
    }

    /// The IPC keeps accepting the legacy single field: a payload with
    /// ONLY githubMirror deserializes and sanitize folds it into the
    /// list; the camelCase list form round-trips through the same struct.
    #[test]
    fn ipc_accepts_legacy_and_list_mirror_shapes() {
        let cfg: NetworkConfig =
            serde_json::from_str(r#"{"mode":"none","githubMirror":"https://legacy.example"}"#)
                .unwrap();
        assert!(cfg.github_mirrors.is_empty(), "deserialization only");
        let cfg = sanitize(cfg);
        assert_eq!(cfg.github_mirrors, vec!["https://legacy.example"]);
        assert_eq!(cfg.github_mirror, None);

        let cfg: NetworkConfig = serde_json::from_str(
            r#"{"mode":"none","githubMirrors":["https://a.example","https://b.example"]}"#,
        )
        .unwrap();
        assert_eq!(
            cfg.github_mirrors,
            vec!["https://a.example", "https://b.example"]
        );
    }

    /// The IPC response keeps the legacy `githubMirror` display field
    /// populated as the list head (`null` when the list is empty).
    #[test]
    fn response_keeps_the_legacy_display_field() {
        let resp: NetworkConfigResponse = sanitize(NetworkConfig {
            github_mirrors: vec!["https://a.example".into(), "https://b.example".into()],
            ..NetworkConfig::default()
        })
        .into();
        assert_eq!(
            resp.github_mirrors,
            vec!["https://a.example", "https://b.example"]
        );
        assert_eq!(resp.github_mirror.as_deref(), Some("https://a.example"));

        let resp: NetworkConfigResponse = NetworkConfig::default().into();
        assert!(resp.github_mirrors.is_empty());
        assert_eq!(resp.github_mirror, None);
    }

    /// The canonical TOML writes only the list (legacy key never
    /// re-emitted) and round-trips; an empty list omits the key entirely
    /// and reloads as the default.
    #[test]
    fn github_mirrors_round_trip_through_the_toml_file() {
        let cfg = sanitize(NetworkConfig {
            mode: ProxyMode::None,
            github_mirrors: vec!["https://one.example".into(), "https://two.example".into()],
            ..NetworkConfig::default()
        });
        let text = canonical_toml(&cfg).unwrap();
        assert!(text.contains("githubMirrors"), "{text}");
        assert!(text.contains("\"https://one.example\""), "{text}");
        assert!(text.contains("\"https://two.example\""), "{text}");
        assert!(
            !text.contains("githubMirror ="),
            "the legacy key is never written back: {text}"
        );
        let parsed: NetworkConfig = toml::from_str(&text).unwrap();
        assert_eq!(parsed, cfg, "the list round-trips through TOML");

        let empty = sanitize(NetworkConfig {
            mode: ProxyMode::None,
            ..NetworkConfig::default()
        });
        let text = canonical_toml(&empty).unwrap();
        assert!(!text.contains("githubMirror"), "{text}");
        let parsed: NetworkConfig = toml::from_str(&text).unwrap();
        assert_eq!(parsed, empty);
        assert_eq!(parsed.github_mirrors, Vec::<String>::new());
    }

    /// An old on-disk file still carrying the legacy githubMirror key
    /// loads: the value folds to the list head and the heal-write
    /// re-persists the file in the list-only canonical shape.
    #[test]
    fn legacy_toml_file_migrates_to_the_mirror_list() {
        let dir = temp_dir("mirror-migrate");
        std::fs::write(
            dir.join(NETWORK_CONFIG_FILE),
            "mode = \"none\"\ngithubMirror = \"https://old.example\"\n",
        )
        .unwrap();
        let cfg = load_config_from(&dir);
        assert_eq!(cfg.github_mirrors, vec!["https://old.example"]);
        assert_eq!(cfg.github_mirror, None);
        let healed = std::fs::read_to_string(dir.join(NETWORK_CONFIG_FILE)).unwrap();
        assert!(healed.contains("githubMirrors"), "{healed}");
        assert!(
            !healed.contains("githubMirror ="),
            "the legacy key does not survive the heal-write: {healed}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The system-mode precedence table (injected — no registry/env/
    /// engine reads): env beats a loaded PAC, a loaded PAC beats the
    /// registry manual proxy, an unavailable PAC falls back to the
    /// registry proxy (WinINET's own degraded order), and nothing at all
    /// is direct.
    #[test]
    fn system_channel_precedence_table() {
        let env = "http://192.0.2.1:7890".to_string();
        let reg = "http://192.0.2.2:7890".to_string();

        // env always wins — even over a loaded PAC (tools deliberately
        // override the OS settings).
        assert_eq!(
            system_channel_injected(
                Some(env.clone()),
                PacAvailability::Loaded,
                Some(reg.clone())
            ),
            ProxyChannel::Fixed {
                url: env.clone(),
                source: "env"
            }
        );
        assert_eq!(
            system_channel_injected(Some(env.clone()), PacAvailability::Unavailable, None),
            ProxyChannel::Fixed {
                url: env.clone(),
                source: "env"
            }
        );

        // A loaded PAC beats the WinINET manual proxy.
        assert_eq!(
            system_channel_injected(None, PacAvailability::Loaded, Some(reg.clone())),
            ProxyChannel::Pac
        );

        // PAC configured but unavailable (or not yet attempted): the
        // registry manual proxy — WinINET's own fallback — then direct.
        assert_eq!(
            system_channel_injected(None, PacAvailability::Unavailable, Some(reg.clone())),
            ProxyChannel::Fixed {
                url: reg.clone(),
                source: "registry"
            }
        );
        assert_eq!(
            system_channel_injected(None, PacAvailability::Unavailable, None),
            ProxyChannel::Direct
        );

        // Nothing configured: the plain WinINET manual proxy, else direct.
        assert_eq!(
            system_channel_injected(
                None,
                PacAvailability::NotConfigured,
                Some("http://192.0.2.3:7890".to_string()),
            ),
            ProxyChannel::Fixed {
                url: "http://192.0.2.3:7890".to_string(),
                source: "registry",
            }
        );
        assert_eq!(
            system_channel_injected(None, PacAvailability::NotConfigured, None),
            ProxyChannel::Direct
        );
    }

    /// The diagnostics IPC wire shape is contractual (the webui mirrors
    /// the DTO): camelCase keys, pacUrl/pacStatus, null status when no
    /// PAC is configured.
    #[test]
    fn system_proxy_context_wire_shape() {
        let with_pac = SystemProxyContext {
            manual_proxy_enabled: true,
            pac_configured: true,
            auto_detect: false,
            pac_url: Some("http://wpad.example/wpad.dat".to_string()),
            pac_status: Some("loaded"),
        };
        let json = serde_json::to_value(&with_pac).unwrap();
        assert_eq!(json["pacUrl"], "http://wpad.example/wpad.dat");
        assert_eq!(json["pacStatus"], "loaded");
        assert_eq!(json["manualProxyEnabled"], true);
        assert_eq!(json["pacConfigured"], true);
        assert_eq!(json["autoDetect"], false);

        let no_pac = SystemProxyContext::default();
        let json = serde_json::to_value(&no_pac).unwrap();
        assert_eq!(json["pacUrl"], serde_json::Value::Null);
        assert_eq!(json["pacStatus"], serde_json::Value::Null);
        assert_eq!(json["pacConfigured"], false);
    }

    /// Manual/none provenance labels survive the channel rewrite — the
    /// Fixed arm now carries the source instead of recomputing it.
    #[test]
    fn channel_labels_manual_and_none_modes() {
        let manual = NetworkConfig {
            mode: ProxyMode::Manual,
            proxy: Some("socks5://127.0.0.1:1080".into()),
            ..NetworkConfig::default()
        };
        assert_eq!(
            channel_for(&manual),
            ProxyChannel::Fixed {
                url: "socks5://127.0.0.1:1080".to_string(),
                source: "manual",
            }
        );
        assert_eq!(effective_proxy_source(&manual), Some("manual"));

        // A manual URL that sanitize would have dropped resolves direct,
        // and "none" never yields a channel at all.
        let half_manual = NetworkConfig {
            mode: ProxyMode::Manual,
            proxy: None,
            ..NetworkConfig::default()
        };
        assert_eq!(channel_for(&half_manual), ProxyChannel::Direct);
        let none = NetworkConfig {
            mode: ProxyMode::None,
            ..NetworkConfig::default()
        };
        assert_eq!(channel_for(&none), ProxyChannel::Direct);
        assert_eq!(effective_proxy(&none), None);
    }
}

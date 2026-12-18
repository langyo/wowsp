//! `wowsp.mod.toml` — the PACKAGE manifest reader.
//!
//! This is not the ledger: `res_mods/wowsp.toml` (see [`super::manifest`]) is
//! WoWSP's shared record of what is installed. The package manifest travels
//! inside a distributable package — at a zip root, or in the first code block
//! of a Discussions resource post — and declares the mod metadata, the
//! package-to-`res_mods` file map, optional post-install hashes and previews.
//!
//! The schema is documented in `docs/en/designs/mod-hub.md` §1. This module is
//! a reader only: parsing + validation, with no install or ledger side effects.
//!
//! Validation collects EVERY problem with a dotted field path (`mod.id`,
//! `files[0].to`, `hashes["content/foo.dds"]`) instead of stopping at the first
//! one. [`parse_package_manifest`] joins the list into one `anyhow::Error` at
//! the boundary; [`validate_package_manifest`] returns the structured report
//! for callers that want to render per-field diagnostics.
//!
//! `[compat] game` is only checked to be a non-empty string: evaluating a
//! range against a client game version is deliberately out of scope for this
//! reader (M10.1 ships the reader; the compatibility gate is a separate step).
//!
//! File paths follow the mod_hub install-plan policy through
//! [`super::install::check_plan_rel`]: relative only, no drive/stream syntax,
//! no `..` (or `.`) components and no backslashes; this reader additionally
//! rejects empty path segments and Win32-aliasing trailing dots/spaces, which
//! `Path::components`/the filesystem would silently normalize away. A bare
//! `from = "."` (package root) is the only dot spelling accepted, matching
//! the install plan's `allow_dot` for `from`. `[hashes]` follows the design's
//! path → SHA-256 shape: keys are safe relative paths and values are 64
//! lowercase hex characters.

// No production caller yet (M10.1 ships the reader; the install path adopts it
// in M10.2) — keep the public API warning-free until then.
#![cfg_attr(not(test), allow(dead_code))]

use anyhow::{Context, anyhow, bail};

use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use super::install::check_plan_rel;

/// The file name a package manifest must carry at the package root.
pub const PACKAGE_MANIFEST_FILE: &str = "wowsp.mod.toml";

/// Dotted-path label used when a problem belongs to the document itself
/// rather than to one field (TOML syntax errors).
const DOCUMENT_PATH: &str = "<document>";

/// The `[mod]` header — the package's identity and attribution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ModHeader {
    /// Globally unique slug (`sea-haze-skins`).
    pub id: String,
    pub name: String,
    /// Package semver: `MAJOR.MINOR.PATCH`, optionally followed by a
    /// `-prerelease` and/or `+build` suffix.
    pub version: String,
    pub category: PackageCategory,
    pub license: String,
    pub authors: Vec<String>,
}

/// `[mod] category` — the package taxonomy from the design.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PackageCategory {
    Aux,
    Skins,
    Voice,
    Patches,
}

impl PackageCategory {
    /// Every accepted spelling, in design order.
    pub const ALL: [Self; 4] = [Self::Aux, Self::Skins, Self::Voice, Self::Patches];

    /// The lowercase spelling used in the manifest.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Aux => "aux",
            Self::Skins => "skins",
            Self::Voice => "voice",
            Self::Patches => "patches",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|category| category.as_str() == value)
    }
}

/// `[compat]` — the declared game-version range.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Compat {
    /// The raw range string (`>=14.3 <14.6`, or `*` for undeclared).
    /// Kept as written apart from surrounding whitespace; range parsing and
    /// compatibility evaluation are out of scope for this reader.
    pub game: String,
}

/// One `[[files]]` mapping: an in-package path and its `res_mods`-relative
/// destination.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileEntry {
    pub from: String,
    pub to: String,
}

/// `[preview]` — optional content-pack preview assets.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Preview {
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub audio: Vec<String>,
}

/// The parsed and validated package manifest.
///
/// Only [`validate_package_manifest`] / [`parse_package_manifest`] construct
/// this — `Deserialize` is deliberately NOT derived, because a direct serde
/// parse would bypass the semantic checks (paths, hashes, duplicates, …).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PackageManifest {
    /// The `[mod]` header.
    #[serde(rename = "mod")]
    pub header: ModHeader,
    pub compat: Compat,
    pub files: Vec<FileEntry>,
    /// `[hashes]` — `res_mods`-relative path → lowercase SHA-256 hex.
    #[serde(default)]
    pub hashes: BTreeMap<String, String>,
    #[serde(default)]
    pub preview: Preview,
}

/// One validation problem, carrying the dotted field path it belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ManifestIssue {
    /// Dotted path into the document (`mod.id`, `files[0].to`,
    /// `hashes["content/x.dds"]`; `<document>` for a TOML syntax error).
    pub field: String,
    pub message: String,
}

impl ManifestIssue {
    fn new(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ManifestIssue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.field, self.message)
    }
}

/// The full result of reading one manifest document.
#[derive(Debug, Clone, Serialize)]
pub struct ManifestValidation {
    /// The typed manifest; `None` whenever [`Self::issues`] is non-empty.
    pub manifest: Option<PackageManifest>,
    /// Every problem found, in a deterministic order (then sorted by hash key).
    pub issues: Vec<ManifestIssue>,
}

impl ManifestValidation {
    /// Whether the document parsed and validated cleanly.
    pub fn is_ok(&self) -> bool {
        self.issues.is_empty() && self.manifest.is_some()
    }

    /// The anyhow boundary: join every issue into one error message.
    pub fn into_result(self) -> anyhow::Result<PackageManifest> {
        if self.issues.is_empty() {
            if let Some(manifest) = self.manifest {
                return Ok(manifest);
            }
            return Err(anyhow!(
                "invalid wowsp.mod.toml: validation produced no manifest"
            ));
        }
        let details = self
            .issues
            .iter()
            .map(|issue| format!("- {issue}"))
            .collect::<Vec<_>>()
            .join("\n");
        Err(anyhow!(
            "invalid wowsp.mod.toml ({} issue(s)):\n{details}",
            self.issues.len()
        ))
    }
}

/// Parse and validate one `wowsp.mod.toml` document, collecting every problem.
pub fn validate_package_manifest(raw: &str) -> ManifestValidation {
    let mut issues = Vec::new();
    let document = match toml::from_str::<toml::Table>(raw) {
        Ok(document) => document,
        Err(error) => {
            issues.push(ManifestIssue::new(
                DOCUMENT_PATH,
                format!("TOML syntax error: {error}"),
            ));
            return ManifestValidation {
                manifest: None,
                issues,
            };
        },
    };
    let manifest = parse_document(&document, &mut issues);
    ManifestValidation {
        manifest: if issues.is_empty() { manifest } else { None },
        issues,
    }
}

/// Parse and validate one `wowsp.mod.toml` document, joining all issues into
/// one `anyhow::Error`.
pub fn parse_package_manifest(raw: &str) -> anyhow::Result<PackageManifest> {
    validate_package_manifest(raw).into_result()
}

/// Read and validate `wowsp.mod.toml` from a package directory.
pub fn read_package_manifest(package_dir: &Path) -> anyhow::Result<PackageManifest> {
    let path = package_dir.join(PACKAGE_MANIFEST_FILE);
    let raw = fs::read_to_string(&path)
        .with_context(|| format!("read package manifest {}", path.display()))?;
    parse_package_manifest(&raw)
        .with_context(|| format!("validate package manifest {}", path.display()))
}

fn parse_document(
    document: &toml::Table,
    issues: &mut Vec<ManifestIssue>,
) -> Option<PackageManifest> {
    let header = parse_mod_header(document.get("mod"), issues);
    let compat = parse_compat(document.get("compat"), issues);
    let files = parse_files(document.get("files"), issues);
    let hashes = parse_hashes(document.get("hashes"), issues);
    let preview = parse_preview(document.get("preview"), issues);
    if !issues.is_empty() {
        return None;
    }
    Some(PackageManifest {
        header: header?,
        compat: compat?,
        files: files?,
        hashes: hashes?,
        preview: preview?,
    })
}

fn parse_mod_header(
    value: Option<&toml::Value>,
    issues: &mut Vec<ManifestIssue>,
) -> Option<ModHeader> {
    let Some(value) = value else {
        issues.push(ManifestIssue::new("mod", "is required (the [mod] table)"));
        return None;
    };
    let Some(table) = value.as_table() else {
        issues.push(ManifestIssue::new("mod", "must be a table ([mod])"));
        return None;
    };
    let id = required_string(table, "id", "mod.id", issues);
    let name = required_string(table, "name", "mod.name", issues);
    let version = required_string(table, "version", "mod.version", issues).and_then(|version| {
        if is_semverish(&version) {
            Some(version)
        } else {
            issues.push(ManifestIssue::new(
                "mod.version",
                format!(
                    "must be a semver-ish package version (MAJOR.MINOR.PATCH), found {version:?}"
                ),
            ));
            None
        }
    });
    let category =
        required_string(table, "category", "mod.category", issues).and_then(|category| {
            match PackageCategory::parse(&category) {
                Some(category) => Some(category),
                None => {
                    issues.push(ManifestIssue::new(
                        "mod.category",
                        format!("must be one of aux, skins, voice, patches; found {category:?}"),
                    ));
                    None
                },
            }
        });
    let license = required_string(table, "license", "mod.license", issues);
    let authors = required_authors(table, issues);
    match (id, name, version, category, license, authors) {
        (Some(id), Some(name), Some(version), Some(category), Some(license), Some(authors)) => {
            Some(ModHeader {
                id,
                name,
                version,
                category,
                license,
                authors,
            })
        },
        _ => None,
    }
}

fn parse_compat(value: Option<&toml::Value>, issues: &mut Vec<ManifestIssue>) -> Option<Compat> {
    let Some(value) = value else {
        issues.push(ManifestIssue::new(
            "compat",
            "is required (the [compat] table)",
        ));
        return None;
    };
    let Some(table) = value.as_table() else {
        issues.push(ManifestIssue::new("compat", "must be a table ([compat])"));
        return None;
    };
    let game = required_string(table, "game", "compat.game", issues)?;
    Some(Compat { game })
}

fn parse_files(
    value: Option<&toml::Value>,
    issues: &mut Vec<ManifestIssue>,
) -> Option<Vec<FileEntry>> {
    let Some(value) = value else {
        issues.push(ManifestIssue::new(
            "files",
            "is required: at least one [[files]] entry",
        ));
        return None;
    };
    let Some(items) = value.as_array() else {
        issues.push(ManifestIssue::new(
            "files",
            "must be an array of tables ([[files]] entries)",
        ));
        return None;
    };
    if items.is_empty() {
        issues.push(ManifestIssue::new(
            "files",
            "must contain at least one [[files]] entry",
        ));
        return None;
    }
    let mut entries = Vec::with_capacity(items.len());
    let mut targets: BTreeMap<String, usize> = BTreeMap::new();
    let mut ok = true;
    for (index, item) in items.iter().enumerate() {
        let Some(table) = item.as_table() else {
            issues.push(ManifestIssue::new(
                format!("files[{index}]"),
                "must be a table (a [[files]] entry)",
            ));
            ok = false;
            continue;
        };
        let from = required_path(table, "from", &format!("files[{index}].from"), true, issues);
        let to = required_path(table, "to", &format!("files[{index}].to"), false, issues);
        if let Some(target) = &to {
            let key = target.to_lowercase();
            if let Some(previous) = targets.get(&key) {
                issues.push(ManifestIssue::new(
                    format!("files[{index}].to"),
                    format!(
                        "duplicate target path {target:?} (already used by files[{previous}].to)"
                    ),
                ));
                ok = false;
            } else {
                targets.insert(key, index);
            }
        }
        match (from, to) {
            (Some(from), Some(to)) => entries.push(FileEntry { from, to }),
            _ => ok = false,
        }
    }
    ok.then_some(entries)
}

fn parse_hashes(
    value: Option<&toml::Value>,
    issues: &mut Vec<ManifestIssue>,
) -> Option<BTreeMap<String, String>> {
    let Some(value) = value else {
        return Some(BTreeMap::new());
    };
    let Some(table) = value.as_table() else {
        issues.push(ManifestIssue::new(
            "hashes",
            "must be a table of res_mods-relative path = SHA-256 pairs",
        ));
        return None;
    };
    let mut hashes = BTreeMap::new();
    let mut ok = true;
    let mut keys: Vec<&String> = table.keys().collect();
    keys.sort();
    for key in keys {
        let field = format!("hashes[{key:?}]");
        let value = &table[key];
        let mut entry_ok = true;
        if let Err(error) = check_safe_relative_path(key, false) {
            issues.push(ManifestIssue::new(field.clone(), format!("key {error}")));
            entry_ok = false;
        }
        match value.as_str() {
            Some(digest) if is_lowercase_sha256(digest) => {
                hashes.insert(key.clone(), digest.to_string());
            },
            Some(_) => {
                issues.push(ManifestIssue::new(
                    field,
                    "must be 64 lowercase hex characters (SHA-256)",
                ));
                entry_ok = false;
            },
            None => {
                issues.push(ManifestIssue::new(
                    field,
                    "must be a string containing a SHA-256 digest",
                ));
                entry_ok = false;
            },
        }
        if !entry_ok {
            ok = false;
        }
    }
    ok.then_some(hashes)
}

fn parse_preview(value: Option<&toml::Value>, issues: &mut Vec<ManifestIssue>) -> Option<Preview> {
    let Some(value) = value else {
        return Some(Preview::default());
    };
    let Some(table) = value.as_table() else {
        issues.push(ManifestIssue::new("preview", "must be a table ([preview])"));
        return None;
    };
    let images = parse_optional_path_list(table, "images", "preview.images", issues);
    let audio = parse_optional_path_list(table, "audio", "preview.audio", issues);
    match (images, audio) {
        (Some(images), Some(audio)) => Some(Preview { images, audio }),
        _ => None,
    }
}

fn parse_optional_path_list(
    table: &toml::Table,
    key: &str,
    field: &str,
    issues: &mut Vec<ManifestIssue>,
) -> Option<Vec<String>> {
    let Some(value) = table.get(key) else {
        return Some(Vec::new());
    };
    let Some(items) = value.as_array() else {
        issues.push(ManifestIssue::new(
            field,
            format!(
                "must be an array of relative paths, found {}",
                type_name(value)
            ),
        ));
        return None;
    };
    let mut paths = Vec::with_capacity(items.len());
    let mut ok = true;
    for (index, item) in items.iter().enumerate() {
        let item_field = format!("{field}[{index}]");
        let Some(path) = item.as_str() else {
            issues.push(ManifestIssue::new(
                item_field,
                format!("must be a relative path string, found {}", type_name(item)),
            ));
            ok = false;
            continue;
        };
        if let Err(error) = check_safe_relative_path(path, false) {
            issues.push(ManifestIssue::new(item_field, error.to_string()));
            ok = false;
            continue;
        }
        paths.push(path.to_string());
    }
    ok.then_some(paths)
}

fn required_string(
    table: &toml::Table,
    key: &str,
    field: &str,
    issues: &mut Vec<ManifestIssue>,
) -> Option<String> {
    let Some(value) = table.get(key) else {
        issues.push(ManifestIssue::new(field, "is required"));
        return None;
    };
    let Some(text) = value.as_str() else {
        issues.push(ManifestIssue::new(
            field,
            format!("must be a string, found {}", type_name(value)),
        ));
        return None;
    };
    let text = text.trim();
    if text.is_empty() {
        issues.push(ManifestIssue::new(field, "must not be empty"));
        return None;
    }
    Some(text.to_string())
}

fn required_authors(table: &toml::Table, issues: &mut Vec<ManifestIssue>) -> Option<Vec<String>> {
    let Some(value) = table.get("authors") else {
        issues.push(ManifestIssue::new("mod.authors", "is required"));
        return None;
    };
    let Some(items) = value.as_array() else {
        issues.push(ManifestIssue::new(
            "mod.authors",
            format!(
                "must be an array of author strings, found {}",
                type_name(value)
            ),
        ));
        return None;
    };
    if items.is_empty() {
        issues.push(ManifestIssue::new(
            "mod.authors",
            "must list at least one author",
        ));
        return None;
    }
    let mut authors = Vec::with_capacity(items.len());
    let mut ok = true;
    for (index, item) in items.iter().enumerate() {
        let field = format!("mod.authors[{index}]");
        let Some(author) = item.as_str() else {
            issues.push(ManifestIssue::new(
                field,
                format!("must be an author string, found {}", type_name(item)),
            ));
            ok = false;
            continue;
        };
        let author = author.trim();
        if author.is_empty() {
            issues.push(ManifestIssue::new(field, "must not be empty"));
            ok = false;
            continue;
        }
        authors.push(author.to_string());
    }
    ok.then_some(authors)
}

fn required_path(
    table: &toml::Table,
    key: &str,
    field: &str,
    allow_dot: bool,
    issues: &mut Vec<ManifestIssue>,
) -> Option<String> {
    let Some(value) = table.get(key) else {
        issues.push(ManifestIssue::new(field, "is required"));
        return None;
    };
    let Some(path) = value.as_str() else {
        issues.push(ManifestIssue::new(
            field,
            format!("must be a relative path string, found {}", type_name(value)),
        ));
        return None;
    };
    match check_safe_relative_path(path, allow_dot) {
        Ok(()) => Some(path.to_string()),
        Err(error) => {
            issues.push(ManifestIssue::new(field, error.to_string()));
            None
        },
    }
}

/// The mod_hub install-plan path policy plus the empty-segment rule: relative
/// only, no drive/stream syntax, no `.`/`..` components, no backslashes and no
/// empty segments (also no blank or control-character-only paths). `allow_dot`
/// mirrors [`check_plan_rel`]: a package-root `from = "."` is legal, a `to`
/// target and every other path must name a concrete entry.
fn check_safe_relative_path(path: &str, allow_dot: bool) -> anyhow::Result<()> {
    if path.trim().is_empty() {
        bail!("must not be empty");
    }
    if path.chars().any(char::is_control) {
        bail!("must not contain control characters");
    }
    // `allow_dot` accepts exactly the bare package root (`.`), like
    // `check_plan_rel`.
    if allow_dot && path == "." {
        return Ok(());
    }
    // Inspect the RAW `/`-separated segments: `Path::components` normalizes
    // away interior/trailing `.` segments (`gui/./flash`, `gui/flash/.`), so
    // relying on it alone would let those aliases (and `gui/flash`, below)
    // reach the duplicate-target and hash-key comparisons as distinct.
    for segment in path.split('/') {
        if segment.is_empty() {
            bail!("must not contain empty path segments");
        }
        if segment == "." || segment == ".." {
            bail!("must not contain `.` or `..` path components");
        }
        // Win32 strips trailing dots/spaces from a segment, so `flash.` and
        // `flash ` alias `flash` on disk; reject those spellings instead of
        // letting a duplicate target or hash key slip through under a
        // different spelling.
        if segment.ends_with('.') || segment.ends_with(' ') {
            bail!("must not contain path segments with trailing dots or spaces");
        }
    }
    if check_plan_rel(path, "file", false).is_err() {
        bail!(
            "must be a safe relative path (no absolute paths, drive letters, `..` or backslashes)"
        );
    }
    Ok(())
}

/// A package version is semver-ish: three numeric dot-separated components,
/// optionally followed by `-prerelease` and/or `+build` suffixes.
fn is_semverish(version: &str) -> bool {
    let (core, build) = match version.split_once('+') {
        Some((core, build)) => (core, Some(build)),
        None => (version, None),
    };
    if let Some(build) = build {
        if !build.split('.').all(is_semver_identifier) {
            return false;
        }
    }
    let (core, prerelease) = match core.split_once('-') {
        Some((core, prerelease)) => (core, Some(prerelease)),
        None => (core, None),
    };
    if let Some(prerelease) = prerelease {
        if !prerelease.split('.').all(is_semver_identifier) {
            return false;
        }
    }
    let mut parts = core.split('.');
    let (Some(major), Some(minor), Some(patch), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    [major, minor, patch]
        .into_iter()
        .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn is_semver_identifier(part: &str) -> bool {
    !part.is_empty()
        && part
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// SHA-256 digests are compared and written as canonical lowercase hex.
fn is_lowercase_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn type_name(value: &toml::Value) -> &'static str {
    match value {
        toml::Value::String(_) => "a string",
        toml::Value::Integer(_) => "an integer",
        toml::Value::Float(_) => "a float",
        toml::Value::Boolean(_) => "a boolean",
        toml::Value::Datetime(_) => "a datetime",
        toml::Value::Array(_) => "an array",
        toml::Value::Table(_) => "a table",
    }
}

#[cfg(test)]
mod package_manifest_tests {
    use super::*;
    use std::path::PathBuf;

    const FULL: &str = r#"
[mod]
id = "sea-haze-skins"
name = "Sea Haze skin pack"
version = "1.4.0"
category = "skins"
license = "CC0-1.0"
authors = ["@someone", "@someone-else"]

[compat]
game = ">=14.3 <14.6"

[[files]]
from = "gui/flash"
to = "gui/flash"

[[files]]
from = "content/gameplay/us/gun/main/textures"
to = "content/gameplay/us/gun/main/textures"

[hashes]
"content/gameplay/us/gun/main/textures/camouflages.dds" = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

[preview]
images = ["preview/yamato.webp"]
audio = ["preview/sortie.ogg"]
"#;

    const MINIMAL: &str = r#"
[mod]
id = "tiny"
name = "Tiny"
version = "0.1.0"
category = "aux"
license = "MIT"
authors = ["@someone"]

[compat]
game = "*"

[[files]]
from = "gui/flash"
to = "gui/flash"
"#;

    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wowsp_package_manifest_{tag}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fields(issues: &[ManifestIssue]) -> Vec<&str> {
        issues.iter().map(|issue| issue.field.as_str()).collect()
    }

    #[test]
    fn parses_a_full_manifest() {
        let manifest = parse_package_manifest(FULL).unwrap();
        assert_eq!(manifest.header.id, "sea-haze-skins");
        assert_eq!(manifest.header.name, "Sea Haze skin pack");
        assert_eq!(manifest.header.version, "1.4.0");
        assert_eq!(manifest.header.category, PackageCategory::Skins);
        assert_eq!(manifest.header.category.as_str(), "skins");
        assert_eq!(manifest.header.license, "CC0-1.0");
        assert_eq!(manifest.header.authors, ["@someone", "@someone-else"]);
        assert_eq!(manifest.compat.game, ">=14.3 <14.6");
        assert_eq!(manifest.files.len(), 2);
        assert_eq!(manifest.files[0].from, "gui/flash");
        assert_eq!(
            manifest.files[1].to,
            "content/gameplay/us/gun/main/textures"
        );
        assert_eq!(manifest.hashes.len(), 1);
        assert_eq!(
            manifest.hashes["content/gameplay/us/gun/main/textures/camouflages.dds"],
            "a".repeat(64)
        );
        assert_eq!(manifest.preview.images, ["preview/yamato.webp"]);
        assert_eq!(manifest.preview.audio, ["preview/sortie.ogg"]);
    }

    #[test]
    fn parses_a_minimal_manifest_and_defaults_the_optional_sections() {
        let manifest = parse_package_manifest(MINIMAL).unwrap();
        assert_eq!(manifest.header.category, PackageCategory::Aux);
        assert!(manifest.hashes.is_empty());
        assert!(manifest.preview.images.is_empty());
        assert!(manifest.preview.audio.is_empty());
        assert_eq!(manifest.files.len(), 1);
    }

    #[test]
    fn missing_required_fields_are_reported_together() {
        let empty = validate_package_manifest("");
        assert!(empty.manifest.is_none());
        assert_eq!(fields(&empty.issues), ["mod", "compat", "files"]);

        let partial = validate_package_manifest(
            r#"
[mod]
id = "x"
name = "X"

[compat]
game = "*"

[[files]]
from = "a"
to = "b"
"#,
        );
        let got = fields(&partial.issues);
        for field in ["mod.version", "mod.category", "mod.license", "mod.authors"] {
            assert!(got.contains(&field), "missing {field} in {got:?}");
        }
        assert!(partial.manifest.is_none());
    }

    #[test]
    fn category_must_be_one_of_the_four_taxonomy_values() {
        for category in ["aux", "skins", "voice", "patches"] {
            let raw = MINIMAL.replace("category = \"aux\"", &format!("category = \"{category}\""));
            let manifest = parse_package_manifest(&raw).unwrap();
            assert_eq!(manifest.header.category.as_str(), category);
        }
        let bad = MINIMAL.replace("category = \"aux\"", "category = \"battle\"");
        let report = validate_package_manifest(&bad);
        assert!(report.manifest.is_none());
        assert_eq!(fields(&report.issues), ["mod.category"]);
        assert!(
            report.issues[0]
                .message
                .contains("aux, skins, voice, patches")
        );
    }

    #[test]
    fn unsafe_file_paths_are_rejected() {
        let cases = [
            ("../evil", "to"),
            ("/etc/passwd", "to"),
            ("C:/Windows/system32", "to"),
            ("gui//flash", "to"),
            ("gui\\flash", "to"),
            (".", "to"),
            ("..", "from"),
            ("gui/flash/../../x", "from"),
        ];
        for (path, which) in cases {
            let needle = if which == "from" {
                "from = \"gui/flash\""
            } else {
                "to = \"gui/flash\""
            };
            let raw = MINIMAL.replace(needle, &format!("{which} = {path:?}"));
            let report = validate_package_manifest(&raw);
            assert!(
                report.manifest.is_none(),
                "unsafe path {path:?} was accepted"
            );
            let field = format!("files[0].{which}");
            assert!(
                fields(&report.issues).contains(&field.as_str()),
                "{path:?} reported as {:?}",
                fields(&report.issues)
            );
        }
        // The package root is the one legal `.` — `from` only, never `to`.
        let root_from = MINIMAL.replace("from = \"gui/flash\"", "from = \".\"");
        let manifest = parse_package_manifest(&root_from).unwrap();
        assert_eq!(manifest.files[0].from, ".");
        let dot_component = MINIMAL.replace("from = \"gui/flash\"", "from = \"./gui/flash\"");
        assert!(validate_package_manifest(&dot_component).manifest.is_none());
    }

    #[test]
    fn duplicate_target_paths_are_reported_case_insensitively() {
        let raw = r#"
[mod]
id = "tiny"
name = "Tiny"
version = "0.1.0"
category = "aux"
license = "MIT"
authors = ["@someone"]

[compat]
game = "*"

[[files]]
from = "one"
to = "gui/flash"

[[files]]
from = "two"
to = "GUI/Flash"
"#;
        let report = validate_package_manifest(raw);
        assert!(report.manifest.is_none());
        assert_eq!(fields(&report.issues), ["files[1].to"]);
        assert!(report.issues[0].message.contains("files[0].to"));
    }

    #[test]
    fn hashes_are_lowercase_sha256_and_keys_are_safe_paths() {
        let good = "a".repeat(64);
        let bad_values = [
            "A".repeat(64),
            "a".repeat(63),
            "g".repeat(64),
            String::new(),
        ];
        for bad in bad_values {
            let raw = format!("{MINIMAL}\n[hashes]\n\"gui/flash\" = {bad:?}\n");
            let report = validate_package_manifest(&raw);
            assert!(report.manifest.is_none(), "accepted hash {bad:?}");
            assert_eq!(fields(&report.issues), ["hashes[\"gui/flash\"]"]);
        }
        let good_raw = format!("{MINIMAL}\n[hashes]\n\"gui/flash\" = {good:?}\n");
        let manifest = parse_package_manifest(&good_raw).unwrap();
        assert_eq!(manifest.hashes["gui/flash"], good);

        let unsafe_key = format!("{MINIMAL}\n[hashes]\n\"../escape\" = {good:?}\n");
        let report = validate_package_manifest(&unsafe_key);
        assert_eq!(fields(&report.issues), ["hashes[\"../escape\"]"]);
    }

    #[test]
    fn bad_toml_syntax_is_a_document_level_issue() {
        let report = validate_package_manifest("[mod\nid = \"x\"\n");
        assert!(report.manifest.is_none());
        assert_eq!(report.issues.len(), 1);
        assert_eq!(report.issues[0].field, "<document>");
        assert!(report.issues[0].message.contains("TOML syntax error"));
        let err = parse_package_manifest("[mod\nid = \"x\"\n").unwrap_err();
        assert!(format!("{err:#}").contains("invalid wowsp.mod.toml"));
    }

    #[test]
    fn package_version_is_semver_ish() {
        for version in [
            "0.0.1",
            "1.4.0",
            "1.4.0-beta.1",
            "1.4.0+build.5",
            "1.4.0-rc.1+exp.sha.5114f85",
        ] {
            let raw = MINIMAL.replace("version = \"0.1.0\"", &format!("version = \"{version}\""));
            assert!(
                parse_package_manifest(&raw).is_ok(),
                "semver {version} was rejected"
            );
        }
        for version in ["1.4", "v1.4.0", "1.4.0.0", "1.4.x", "", "   "] {
            let raw = MINIMAL.replace("version = \"0.1.0\"", &format!("version = \"{version}\""));
            let report = validate_package_manifest(&raw);
            assert!(
                report.manifest.is_none(),
                "bogus version {version:?} was accepted"
            );
            assert_eq!(fields(&report.issues), ["mod.version"], "{version:?}");
        }
        // Surrounding whitespace is trimmed like every other required string.
        let padded = MINIMAL.replace("version = \"0.1.0\"", "version = \" 1.4.0 \"");
        let report = validate_package_manifest(&padded);
        assert!(report.is_ok());
        assert_eq!(report.manifest.unwrap().header.version, "1.4.0");
    }

    #[test]
    fn compat_game_must_be_a_non_empty_string() {
        for game in ["   ", ""] {
            let raw = MINIMAL.replace("game = \"*\"", &format!("game = \"{game}\""));
            let report = validate_package_manifest(&raw);
            assert_eq!(fields(&report.issues), ["compat.game"]);
        }
        let missing = MINIMAL.replace("game = \"*\"", "");
        assert_eq!(
            fields(&validate_package_manifest(&missing).issues),
            ["compat.game"]
        );
        // Permissive: anything non-blank is kept verbatim for the later
        // compatibility evaluator.
        let raw = MINIMAL.replace("game = \"*\"", "game = \">=14.3 <14.6\"");
        assert_eq!(
            parse_package_manifest(&raw).unwrap().compat.game,
            ">=14.3 <14.6"
        );
    }

    #[test]
    fn authors_must_be_a_non_empty_list_of_non_empty_strings() {
        let no_author = MINIMAL.replace("authors = [\"@someone\"]", "authors = []");
        assert_eq!(
            fields(&validate_package_manifest(&no_author).issues),
            ["mod.authors"]
        );

        let blank = MINIMAL.replace("authors = [\"@someone\"]", "authors = [\"  \"]");
        assert_eq!(
            fields(&validate_package_manifest(&blank).issues),
            ["mod.authors[0]"]
        );

        let scalar = MINIMAL.replace("authors = [\"@someone\"]", "authors = \"@someone\"");
        assert_eq!(
            fields(&validate_package_manifest(&scalar).issues),
            ["mod.authors"]
        );
    }

    #[test]
    fn preview_lists_are_optional_but_paths_are_validated() {
        let unsafe_preview = format!("{MINIMAL}\n[preview]\nimages = [\"../outside.png\"]\n");
        let report = validate_package_manifest(&unsafe_preview);
        assert_eq!(fields(&report.issues), ["preview.images[0]"]);

        let not_array = format!("{MINIMAL}\n[preview]\nimages = \"preview/a.png\"\n");
        let report = validate_package_manifest(&not_array);
        assert_eq!(fields(&report.issues), ["preview.images"]);
    }

    #[test]
    fn reads_a_manifest_from_a_package_directory() {
        let dir = tmp("directory_read");
        std::fs::write(dir.join(PACKAGE_MANIFEST_FILE), MINIMAL).unwrap();
        let manifest = read_package_manifest(&dir).unwrap();
        assert_eq!(manifest.header.id, "tiny");

        let missing = read_package_manifest(&dir.join("nope")).unwrap_err();
        assert!(format!("{missing:#}").contains(PACKAGE_MANIFEST_FILE));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn multiple_problems_are_reported_together() {
        let raw = r#"
[mod]
id = ""
name = ""
version = "nope"
category = "battle"
license = ""
authors = []

[compat]
game = ""

[[files]]
from = ".."
to = "/abs"
"#;
        let report = validate_package_manifest(raw);
        assert!(report.manifest.is_none());
        assert!(report.issues.len() >= 8, "{:?}", report.issues);
        let got = fields(&report.issues);
        for field in [
            "mod.id",
            "mod.name",
            "mod.version",
            "mod.category",
            "mod.license",
            "mod.authors",
            "compat.game",
            "files[0].from",
            "files[0].to",
        ] {
            assert!(got.contains(&field), "missing {field} in {got:?}");
        }
        let error = report.into_result().unwrap_err().to_string();
        assert!(error.contains("mod.version") && error.contains("files[0].from"));
    }

    #[test]
    fn path_aliases_with_dot_segments_or_windows_trailing_marks_are_rejected() {
        // `Path::components` collapses `gui/./flash` and `gui/flash/.` to
        // plain Normals, and Win32 strips a trailing dot/space per segment —
        // all four spellings would silently alias `gui/flash`.
        for path in [
            "gui/./flash",
            "gui/flash/.",
            "gui/flash/",
            "gui/flash.",
            "gui/flash ",
            "gui/flash /",
        ] {
            for which in ["from", "to"] {
                let needle = if which == "from" {
                    "from = \"gui/flash\""
                } else {
                    "to = \"gui/flash\""
                };
                let raw = MINIMAL.replace(needle, &format!("{which} = {path:?}"));
                let report = validate_package_manifest(&raw);
                assert!(
                    report.manifest.is_none(),
                    "alias path {path:?} in {which} was accepted"
                );
                let field = format!("files[0].{which}");
                assert!(
                    fields(&report.issues).contains(&field.as_str()),
                    "{path:?} reported as {:?}",
                    fields(&report.issues)
                );
            }
        }
        let good = "a".repeat(64);
        for field_path in ["gui/./flash", "gui/flash/.", "gui/flash.", "gui/flash "] {
            let raw = format!("{MINIMAL}\n[hashes]\n{field_path:?} = {good:?}\n");
            let report = validate_package_manifest(&raw);
            assert!(
                report.manifest.is_none(),
                "hash alias {field_path:?} accepted"
            );
            assert!(
                report.issues.iter().any(|i| i.field.starts_with("hashes[")),
                "{field_path:?} -> {:?}",
                report.issues
            );
        }
    }

    #[test]
    fn control_characters_in_paths_are_rejected() {
        let raw = MINIMAL.replace("to = \"gui/flash\"", "to = \"gui/fla\\tash\"");
        let report = validate_package_manifest(&raw);
        assert!(report.manifest.is_none());
        assert_eq!(fields(&report.issues), ["files[0].to"]);
        let preview = format!("{MINIMAL}\n[preview]\naudio = [\"preview/a\\t.ogg\"]\n");
        let report = validate_package_manifest(&preview);
        assert_eq!(fields(&report.issues), ["preview.audio[0]"]);
    }

    #[test]
    fn invalid_semver_suffix_identifiers_are_rejected() {
        for version in [
            "1.4.0-",
            "1.4.0+",
            "1.4.0-beta..1",
            "1.4.0-.beta",
            "1.4.0+.",
            "1.4.0+build_meta",
            "1.4.0-beta+exp..1",
            "1.4.0+build+2",
        ] {
            let raw = MINIMAL.replace("version = \"0.1.0\"", &format!("version = \"{version}\""));
            let report = validate_package_manifest(&raw);
            assert!(
                report.manifest.is_none(),
                "bogus semver suffix {version:?} was accepted"
            );
            assert_eq!(fields(&report.issues), ["mod.version"], "{version:?}");
        }
    }

    #[test]
    fn hash_length_is_exactly_64() {
        let good = "a".repeat(64);
        for bad in ["a".repeat(65), format!("0{good}")] {
            let raw = format!("{MINIMAL}\n[hashes]\n\"gui/flash\" = {bad:?}\n");
            let report = validate_package_manifest(&raw);
            assert!(
                report.manifest.is_none(),
                "hash of len {} accepted",
                bad.len()
            );
            assert_eq!(fields(&report.issues), ["hashes[\"gui/flash\"]"]);
        }
    }
    #[test]
    fn wrong_section_types_are_reported_with_their_section_path() {
        // Root-level keys must come before the [mod] table — otherwise they
        // would land inside it instead of replacing the section under test.
        let doc = |root: &str, tail: &str| {
            format!(
                "{root}[mod]\nid = \"x\"\nname = \"X\"\nversion = \"0.1.0\"\ncategory = \"aux\"\nlicense = \"MIT\"\nauthors = [\"@someone\"]\n\n{tail}"
            )
        };
        let compat = "[compat]\ngame = \"*\"\n";
        let files = "[[files]]\nfrom = \"a\"\nto = \"b\"\n";

        // A top-level scalar `mod` is not the `[mod]` table.
        let report = validate_package_manifest(
            "mod = \"nope\"\n[compat]\ngame = \"*\"\n[[files]]\nfrom = \"a\"\nto = \"b\"\n",
        );
        assert_eq!(fields(&report.issues), ["mod"]);
        assert!(report.issues[0].message.contains("must be a table"));

        // `compat` is a scalar, not a table.
        let report = validate_package_manifest(&doc("compat = \"*\"\n\n", files));
        assert_eq!(fields(&report.issues), ["compat"]);
        assert!(report.issues[0].message.contains("must be a table"));

        // `files` is a table, not an array of tables.
        let report = validate_package_manifest(&doc(
            "",
            &format!("{compat}\n[files]\nfrom = \"a\"\nto = \"b\"\n"),
        ));
        assert_eq!(fields(&report.issues), ["files"]);
        assert!(report.issues[0].message.contains("array"));

        // `files` is an array but one entry is not a table.
        let report = validate_package_manifest(&doc(
            "files = [{ from = \"a\", to = \"b\" }, 7]\n\n",
            compat,
        ));
        assert_eq!(fields(&report.issues), ["files[1]"]);

        // `hashes` is an array, not a table.
        let report =
            validate_package_manifest(&doc("hashes = [\"aa\"]\n\n", &format!("{compat}\n{files}")));
        assert_eq!(fields(&report.issues), ["hashes"]);
        assert!(report.issues[0].message.contains("table"));

        // `preview` is an array, not a table.
        let report =
            validate_package_manifest(&doc("preview = [\"x\"]\n\n", &format!("{compat}\n{files}")));
        assert_eq!(fields(&report.issues), ["preview"]);
        assert!(report.issues[0].message.contains("table"));

        // `from` is an integer, not a path string.
        let report = validate_package_manifest(&doc(
            "",
            &format!("{compat}\n[[files]]\nfrom = 7\nto = \"b\"\n"),
        ));
        assert_eq!(fields(&report.issues), ["files[0].from"]);

        // `files` may not be empty.
        let report = validate_package_manifest(&doc("files = []\n\n", compat));
        assert_eq!(fields(&report.issues), ["files"]);

        // `[compat]` and `[[files]]` are both required.
        let report = validate_package_manifest(&doc("", files));
        assert_eq!(fields(&report.issues), ["compat"]);
    }
}

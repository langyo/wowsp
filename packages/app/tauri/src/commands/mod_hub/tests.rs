use anyhow::Result;

use super::super::ingame_plugin;
use super::*;

fn touch(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, b"x").unwrap();
}

#[test]
fn scan_anchors_units_on_installed_mods_manifest() {
    let tmp = std::env::temp_dir().join("wowsp_manifest_scan");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/13187581/res_mods");
    fs::create_dir_all(&rm).unwrap();
    fs::write(
        rm.join("installed_mods.xml"),
        "<?xml version=\"1.0\" ?>\n<data>\n\t<mod installer=\"4.3.1\" name=\"SmokeMarker\" version=\"1.4.0\"/>\n\t<mod installer=\"4.3.1\" name=\"BattleFrame_TorpedoDetection\" version=\"1.0\"/>\n\t<mod installer=\"4.3.1\" name=\"Intuitions\" version=\"1.0.0\"/>\n\t<mod installer=\"4.3.1\" name=\"GhostOnly\" version=\"9.9\"/>\n</data>\n",
    )
    .unwrap();
    // PnF script mod claimed by SmokeMarker through the `Py` convention.
    touch(&rm.join("PnFMods/SmokeMarkerPy/Main.py"));
    fs::write(rm.join("PnFMods/SmokeMarkerPy/Main.py"), "print('no ship')").unwrap();
    // Unbound UI group claimed by the BattleFrame row via shared prefix.
    touch(&rm.join("gui/unbound2/!battleframe/label.xml"));
    // Exact-name PnF skin.
    touch(&rm.join("PnFMods/Intuitions/Main.py"));
    fs::write(
        rm.join("PnFMods/Intuitions/Main.py"),
        "contentSdk.registerShipMod('RSC110')",
    )
    .unwrap();
    touch(&rm.join("PnFModsLoader.py"));
    // Leftover voice bank stays standalone.
    touch(&rm.join("banks/mods/Hoshino/mod.xml"));

    let mods = classify_installed_root(&rm, None);
    let smoke = mods.iter().find(|m| m.name == "SmokeMarker").unwrap();
    assert_eq!(smoke.version.as_deref(), Some("1.4.0"));
    assert_eq!(smoke.kind, ModKind::Script);
    assert!(
        smoke.paths.contains(&"PnFMods/SmokeMarkerPy".to_string()),
        "{:?}",
        smoke.paths
    );
    let bf = mods
        .iter()
        .find(|m| m.name == "BattleFrame_TorpedoDetection")
        .unwrap();
    assert!(
        bf.paths.contains(&"gui/unbound2/!battleframe".to_string()),
        "{:?}",
        bf.paths
    );
    assert!(!bf.paths.contains(&"PnFMods/SmokeMarkerPy".to_string()));
    let intu = mods.iter().find(|m| m.name == "Intuitions").unwrap();
    assert_eq!(intu.kind, ModKind::Skin);
    assert!(intu.paths.contains(&"PnFMods/Intuitions".to_string()));
    // Manifest-only row survives; its key is the unique row name.
    let ghost = mods.iter().find(|m| m.name == "GhostOnly").unwrap();
    assert!(ghost.paths.is_empty());
    assert_eq!(ghost.rel_path, "GhostOnly");
    assert!(!ghost.disabled);
    // Leftover bank keeps heuristic identity, no version.
    let hoshino = mods.iter().find(|m| m.name == "Hoshino").unwrap();
    assert_eq!(hoshino.version, None);
    // The manifest itself is a marker, never a patch unit.
    assert!(!mods.iter().any(|m| m.name == "installed_mods.xml"));

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn toggle_disables_and_reenables_unit_files() {
    let tmp = std::env::temp_dir().join("wowsp_toggle_test");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    touch(&rm.join("PnFMods/SmokeMarkerPy/Main.py"));
    touch(&rm.join("PnFMods/SmokeMarkerPy/data.xml"));
    touch(&rm.join("ime_config.xml"));

    let unit = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.rel_path == "PnFMods/SmokeMarkerPy")
        .unwrap();
    assert!(!unit.disabled);

    // Disable: every file gains `.bak`, the scan reports the unit off.
    let renamed = set_paths_state(&rm, &unit.paths, false).unwrap();
    assert_eq!(renamed, 2);
    assert!(rm.join("PnFMods/SmokeMarkerPy/Main.py.bak").is_file());
    assert!(!rm.join("PnFMods/SmokeMarkerPy/Main.py").exists());
    let unit = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.rel_path == "PnFMods/SmokeMarkerPy")
        .unwrap();
    assert!(unit.disabled, "rescan must recognize the disabled unit");

    // Disabling a single-file patch keeps its name; the path is the twin.
    let ime_before = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.name == "ime_config.xml")
        .unwrap();
    assert!(!ime_before.disabled);
    set_paths_state(&rm, &ime_before.paths, false).unwrap();
    let ime = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.name == "ime_config.xml")
        .unwrap();
    assert!(ime.disabled);
    assert_eq!(ime.paths, vec!["ime_config.xml.bak".to_string()]);

    // Re-enable strips the suffixes again.
    let renamed = set_paths_state(&rm, &unit.paths, true).unwrap();
    assert_eq!(renamed, 2);
    assert!(rm.join("PnFMods/SmokeMarkerPy/Main.py").is_file());
    assert!(!rm.join("PnFMods/SmokeMarkerPy/Main.py.bak").exists());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn uninstall_unit_removes_files_and_syncs_manifest() {
    let tmp = std::env::temp_dir().join("wowsp_unit_uninstall");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let rm = game.join("bin/1/res_mods");
    fs::create_dir_all(&rm).unwrap();
    touch(&rm.join("PnFMods/SmokeMarkerPy/Main.py"));
    // The loader marker sits at the res_mods root — no unit owns it, so
    // uninstalling any unit must leave it alone.
    touch(&rm.join("PnFModsLoader.py"));
    // A disabled twin must go too.
    touch(&rm.join("gui/unbound2/!battleframe/label.xml.bak"));
    fs::write(
        rm.join("installed_mods.xml"),
        "<data>\n\t<mod installer=\"4\" name=\"SmokeMarker\" version=\"1.0\"/>\n\t<mod installer=\"4\" name=\"BattleFrame_TorpedoDetection\" version=\"1.0\"/>\n</data>\n",
    )
    .unwrap();

    let smoke = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.name == "SmokeMarker")
        .unwrap();
    let mut installs: Vec<ModInstallRecord> = Vec::new();
    let report = uninstall_unit_core(game.to_str().unwrap(), &rm, &smoke, &mut installs).unwrap();
    assert_eq!(report.removed_files, 1);
    assert!(!rm.join("PnFMods/SmokeMarkerPy").exists());
    assert!(rm.join("PnFModsLoader.py").is_file());
    // The manifest row is gone, the untouched row survives.
    let manifest = fs::read_to_string(rm.join("installed_mods.xml")).unwrap();
    assert!(!manifest.contains("SmokeMarker"));
    assert!(manifest.contains("BattleFrame_TorpedoDetection"));

    // A manifest-backed unit with disabled files clears both variants.
    let bf = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.name == "BattleFrame_TorpedoDetection")
        .unwrap();
    assert!(bf.disabled);
    let report = uninstall_unit_core(game.to_str().unwrap(), &rm, &bf, &mut installs).unwrap();
    assert_eq!(report.removed_files, 1);
    assert!(!rm.join("gui/unbound2/!battleframe").exists());
    assert!(
        !fs::read_to_string(rm.join("installed_mods.xml"))
            .unwrap()
            .contains("<mod ")
    );

    // A ledger record whose file the unit overwrote: the vanilla
    // snapshot must survive the uninstall — deletion happens first,
    // the restore lands afterwards (not the other way around).
    let restore = tmp.join("restore-cam");
    fs::create_dir_all(&restore).unwrap();
    fs::write(restore.join("camerasConsumer.xml"), b"vanilla").unwrap();
    fs::write(rm.join("camerasConsumer.xml"), b"modded").unwrap();
    installs.push(ModInstallRecord {
        id: "cam".into(),
        name: "Cam".into(),
        version: "1".into(),
        category: "patch".into(),
        source: "local".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: vec!["camerasConsumer.xml".into()],
        restore_dir: Some(restore.to_string_lossy().into_owned()),
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    });
    let cam = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.name == "camerasConsumer.xml")
        .unwrap();
    let report = uninstall_unit_core(game.to_str().unwrap(), &rm, &cam, &mut installs).unwrap();
    assert_eq!(report.restored_files, 1);
    assert_eq!(
        fs::read(rm.join("camerasConsumer.xml")).unwrap(),
        b"vanilla",
        "the vanilla snapshot must outlive the unit deletion"
    );
    assert!(installs.is_empty());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn unit_uninstall_drops_loader_owning_record_not_a_zombie() {
    // Regression (2026-10-12 report): uninstalling a mod's units one by one
    // trimmed the FIRST-installed record — the one whose install had placed
    // the shared loader marker — down to files=["PnFModsLoader.py"]. That
    // zombie record kept the catalog entry badged as installed (hiding its
    // install button) while no unit ever covered the marker, so it could
    // never be reached again. The record must take the FULL uninstall: the
    // marker is exempt from unit coverage and ref-counted by that path.
    let tmp = std::env::temp_dir().join("wowsp_unit_uninstall_loader");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let rm = game.join("bin/1/res_mods");
    let mk_record = || ModInstallRecord {
        id: "smoke".into(),
        name: "Smoke".into(),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: vec![
            "PnFMods/SmokeMarkerPy/Main.py".into(),
            "PnFModsLoader.py".into(),
        ],
        restore_dir: None,
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    };

    // Last PnF content in the tree: the record drops AND the 0-byte
    // placeholder goes with its last referencing record.
    touch(&rm.join("PnFMods/SmokeMarkerPy/Main.py"));
    fs::write(rm.join("PnFModsLoader.py"), b"").unwrap();
    let unit = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.rel_path == "PnFMods/SmokeMarkerPy")
        .unwrap();
    let mut installs = vec![mk_record()];
    uninstall_unit_core(game.to_str().unwrap(), &rm, &unit, &mut installs).unwrap();
    assert!(
        installs.is_empty(),
        "the loader-owning record must not survive as a zombie"
    );
    assert!(!rm.join("PnFModsLoader.py").exists(), "last user gone");

    // Foreign PnF content still living in the tree keeps the shared marker
    // alive even though the record is fully uninstalled.
    touch(&rm.join("PnFMods/SmokeMarkerPy/Main.py"));
    touch(&rm.join("PnFMods/Foreign/Main.py"));
    fs::write(rm.join("PnFModsLoader.py"), b"").unwrap();
    let unit = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.rel_path == "PnFMods/SmokeMarkerPy")
        .unwrap();
    let mut installs = vec![mk_record()];
    uninstall_unit_core(game.to_str().unwrap(), &rm, &unit, &mut installs).unwrap();
    assert!(installs.is_empty());
    assert!(
        rm.join("PnFModsLoader.py").is_file(),
        "foreign PnF content keeps the placeholder marker"
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn scans_mixed_res_mods_layout() {
    let tmp = std::env::temp_dir().join("wowsp_scan_test");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/12668706/res_mods");
    // banks with BOTH case variants (real OTTO pack uses Mods).
    touch(&rm.join("banks/mods/Hoshino/mod.xml"));
    fs::write(
        rm.join("banks/mods/Hoshino/mod.xml"),
        "<AudioModification><Name>Hoshino</Name></AudioModification>",
    )
    .unwrap();
    touch(&rm.join("banks/Mods/OTTO Ver1.0/mod.xml"));
    // PnF skin
    fs::create_dir_all(rm.join("PnFMods/Hina_Moskva")).unwrap();
    fs::write(
        rm.join("PnFMods/Hina_Moskva/Main.py"),
        "API_VERSION = 'API_v1.0'\ncontentSdk.registerShipMod('RSC110_Pr_66_Moskva')",
    )
    .unwrap();
    touch(&rm.join("PnFModsLoader.py"));
    // gui + patch
    touch(&rm.join("gui/ribbons/ribbon_citadel.png"));
    touch(&rm.join("ime_config.xml"));

    let mods = classify_installed_root(&rm, None);
    let voices: Vec<_> = mods.iter().filter(|m| m.kind == ModKind::Voice).collect();
    assert_eq!(voices.len(), 2);
    assert!(
        voices
            .iter()
            .any(|m| m.detail.as_deref() == Some("Hoshino"))
    );
    let skins: Vec<_> = mods.iter().filter(|m| m.kind == ModKind::Skin).collect();
    assert_eq!(skins[0].detail.as_deref(), Some("RSC110_Pr_66_Moskva"));
    assert!(mods.iter().any(|m| m.kind == ModKind::Gui));
    assert!(
        mods.iter()
            .any(|m| m.kind == ModKind::Patch && m.rel_path == "ime_config.xml")
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn ship_unit_name_parses_codes_and_readable_parts() {
    assert_eq!(
        ship_unit_name("JSB039_Yamato_1945_Hull_a"),
        Some(("JSB039".into(), "JSB039 Yamato 1945".into()))
    );
    // Premium prefix is just part of the code; the component word ends
    // the readable name.
    assert_eq!(
        ship_unit_name("PJSB011_Yamato_Hull_a"),
        Some(("PJSB011".into(), "PJSB011 Yamato".into()))
    );
    assert_eq!(
        ship_unit_name("RSC110_Pr_66_Moskva_1948"),
        Some(("RSC110".into(), "RSC110 Pr 66 Moskva 1948".into()))
    );
    // No unit code — nothing to infer a model from.
    assert_eq!(ship_unit_name("default_ao"), None);
    assert_eq!(ship_unit_name("wake_01"), None);
    assert_eq!(ship_unit_name("Gun_barrel"), None);
}

#[test]
fn scan_reports_texture_analysis_for_override_trees() {
    let tmp = std::env::temp_dir().join("wowsp_texanalysis_test");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/12668706/res_mods");
    // content/: one identified ship unit, a gun-class texture without a
    // code, and a nation-wide unlock icon.
    touch(
        &rm.join("content/gameplay/japan/ship/battleship/textures/JSB039_Yamato_1945_Hull_a.dds"),
    );
    touch(&rm.join("content/gameplay/usa/gun/main/textures/default_ao.dds"));
    touch(&rm.join("content/unlocks/germany/texture/camo_icon.dds"));
    touch(&rm.join("particles/smoke_flare.prt"));
    touch(&rm.join("spaces/35_neighbors/env_water.dds"));
    // Loose files dropped directly under gameplay/ or spaces/ must not
    // leak into the nation / map-name collections.
    touch(&rm.join("content/gameplay/ussr_stray.dds"));
    touch(&rm.join("spaces/root_level.dds"));
    // Disabled twin: the `.bak` suffix must not leak into the extension.
    touch(&rm.join("texts/HUD_font_01.dds.bak"));

    let mods = classify_installed_root(&rm, None);
    let find = |name: &str| {
        mods.iter()
            .find(|m| m.kind == ModKind::Textures && m.name == name)
            .unwrap_or_else(|| panic!("{name} unit missing"))
    };

    let content = find("content");
    let a = content.texture_analysis.as_ref().expect("content analyzed");
    assert_eq!(a.categories, ["gameplay", "unlocks"]);
    // `ussr_stray.dds` directly under gameplay/ is a file, not a nation.
    assert_eq!(a.nations, ["germany", "japan", "usa"]);
    assert_eq!(a.species, ["battleship", "gun"]);
    assert_eq!(a.ships, ["JSB039 Yamato 1945"]);
    assert_eq!(a.file_count, 4);
    assert!(!a.truncated);

    let a = find("particles").texture_analysis.as_ref().unwrap();
    assert_eq!(a.categories, ["particles"]);
    assert_eq!(a.file_kinds[0].ext, "prt");

    let a = find("spaces").texture_analysis.as_ref().unwrap();
    assert_eq!(a.categories, ["spaces"]);
    // `root_level.dds` directly under spaces/ is a file, not a map.
    assert_eq!(a.space_names, ["35_neighbors"]);

    let a = find("texts").texture_analysis.as_ref().unwrap();
    assert_eq!(a.file_kinds[0].ext, "dds");

    // Every other kind carries no analysis.
    touch(&rm.join("gui/ribbons/ribbon_citadel.png"));
    let mods = classify_installed_root(&rm, None);
    assert!(
        mods.iter()
            .filter(|m| m.kind != ModKind::Textures)
            .all(|m| m.texture_analysis.is_none())
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn classify_package_reports_texture_analysis() {
    let tmp = std::env::temp_dir().join("wowsp_pkgtex_test");
    let _ = fs::remove_dir_all(&tmp);
    touch(
        &tmp.join("content/gameplay/japan/ship/battleship/textures/JSB039_Yamato_1945_Hull_a.dds"),
    );
    touch(&tmp.join("particles/flak.prt"));

    let plan = classify_package(&tmp).unwrap();
    let tos: Vec<_> = plan.entries.iter().map(|e| e.to_rel.as_str()).collect();
    assert!(tos.contains(&"content"), "{tos:?}");
    assert!(tos.contains(&"particles"), "{tos:?}");
    let a = plan
        .texture_analysis
        .as_ref()
        .expect("override plan analyzed");
    assert_eq!(a.categories, ["gameplay", "particles"]);
    assert_eq!(a.ships, ["JSB039 Yamato 1945"]);

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn classifies_bare_voice_pack_and_wraps_it() {
    let tmp = std::env::temp_dir().join("wowsp_barepack_test");
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    fs::write(
        tmp.join("mod.xml"),
        "<AudioModification><Name>聖園ミカ</Name></AudioModification>",
    )
    .unwrap();
    touch(&tmp.join("01.wem"));

    let plan = classify_package(&tmp).unwrap();
    assert_eq!(plan.kind, ModKind::Voice);
    assert_eq!(plan.name, "聖園ミカ");
    assert_eq!(plan.entries[0].to_rel, "banks/mods/聖園ミカ");
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn classify_reports_missing_pnf_loader_and_ship_ids() {
    let tmp = std::env::temp_dir().join("wowsp_pnfcls_test");
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(tmp.join("PnFMods/Arisu_Venezia")).unwrap();
    fs::write(
        tmp.join("PnFMods/Arisu_Venezia/Main.py"),
        "API_VERSION='API_v1.0'; contentSdk.registerShipMod('ISC110_Venezia')",
    )
    .unwrap();

    let plan = classify_package(&tmp).unwrap();
    assert_eq!(plan.kind, ModKind::Skin);
    assert_eq!(plan.detail.as_deref(), Some("ISC110_Venezia"));
    assert!(plan.warnings.iter().any(|w| w.contains("PnFModsLoader")));
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn classify_peels_single_wrapper_layer() {
    let tmp = std::env::temp_dir().join("wowsp_wrapper_test");
    let _ = fs::remove_dir_all(&tmp);
    // <系列>/<本体>/PnFMods/…+content/… — real 莫斯科日奈换色版 shape.
    fs::create_dir_all(tmp.join("莫斯科日奈/PnFMods/Hina_Moskva")).unwrap();
    fs::write(
        tmp.join("莫斯科日奈/PnFMods/Hina_Moskva/Main.py"),
        "API_VERSION='API_v1.0'\ncontentSdk.registerShipMod('RSC110_Pr_66_Moskva')",
    )
    .unwrap();
    touch(&tmp.join("莫斯科日奈/PnFModsLoader.py"));
    touch(&tmp.join("莫斯科日奈/content/gameplay/russia/textures/a.dds"));

    let plan = classify_package(&tmp).unwrap();
    assert_eq!(plan.kind, ModKind::Skin);
    assert_eq!(plan.detail.as_deref(), Some("RSC110_Pr_66_Moskva"));
    let froms: Vec<_> = plan.entries.iter().map(|e| e.from_rel.as_str()).collect();
    assert!(froms.contains(&"莫斯科日奈/PnFMods"), "{froms:?}");
    assert!(froms.contains(&"莫斯科日奈/content"), "{froms:?}");

    assert!(plan.warnings.iter().any(|w| w.contains("unwrapped")));
    // The wrapper folder itself is never reported as an unrecognized
    // payload root: the check runs after the peel, on the inner layout.
    assert!(
        !plan.warnings.iter().any(|w| w.contains("unrecognized")),
        "{:?}",
        plan.warnings
    );
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn classify_installs_ttaro_schema_and_blueprint_roots() {
    // 2026-11 TTaro runtime diagnosis: the fixed root allowlist silently
    // dropped ModSchemas/ and ForgeBlueprints/, so the installed
    // TTaroModUtils came up with "constants.json missing or invalid" and
    // indexed 0 mods, ModForge with 0 manifests. Both roots install
    // verbatim beside the main payload.
    let tmp = std::env::temp_dir().join("wowsp_ttaro_roots_test");
    let _ = fs::remove_dir_all(&tmp);
    touch(&tmp.join("ModSchemas/Data/constants.json"));
    touch(&tmp.join("ModSchemas/ttaro-x.schema.json"));
    touch(&tmp.join("ForgeBlueprints/TTaroModUtils.xml"));
    touch(&tmp.join("PnFMods/TTaroModUtils/Main.py"));
    touch(&tmp.join("gui/unbound2/x.unbound"));
    touch(&tmp.join("PnFModsLoader.py"));

    let plan = classify_package(&tmp).unwrap();
    // The main payload still derives the kind; the shared data roots are
    // appended after it.
    assert_eq!(plan.kind, ModKind::Skin);
    for root in ["ModSchemas", "ForgeBlueprints"] {
        assert!(
            plan.entries
                .iter()
                .any(|e| e.from_rel == root && e.to_rel == root),
            "missing 1:1 entry for {root}: {:?}",
            plan.entries
        );
    }
    let files = collect_plan_files(&tmp, &plan).unwrap();
    for expected in [
        "ModSchemas/Data/constants.json",
        "ModSchemas/ttaro-x.schema.json",
        "ForgeBlueprints/TTaroModUtils.xml",
    ] {
        assert!(
            files.contains(&expected.to_string()),
            "{expected} must be installed: {files:?}"
        );
    }
    // Recognized roots never trigger the unknown-folder warning.
    assert!(
        !plan.warnings.iter().any(|w| w.contains("unrecognized")),
        "{:?}",
        plan.warnings
    );
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn classify_warns_about_unrecognized_top_level_folders() {
    // A payload root the allowlist is missing must surface instead of being
    // dropped silently — the 2026-11 TTaro crash shape; it still never
    // installs.
    let tmp = std::env::temp_dir().join("wowsp_unknown_root_test");
    let _ = fs::remove_dir_all(&tmp);
    touch(&tmp.join("PnFMods/A/Main.py"));
    touch(&tmp.join("MysteryRoot/data.json"));

    let plan = classify_package(&tmp).unwrap();
    let warning = plan
        .warnings
        .iter()
        .find(|w| w.contains("unrecognized top-level folder"))
        .unwrap_or_else(|| panic!("no unknown-root warning: {:?}", plan.warnings));
    assert!(warning.contains("MysteryRoot"), "{warning}");
    assert!(
        !plan
            .entries
            .iter()
            .any(|e| e.to_rel.contains("MysteryRoot")),
        "unknown roots never install: {:?}",
        plan.entries
    );
    let files = collect_plan_files(&tmp, &plan).unwrap();
    assert!(
        !files.iter().any(|f| f.contains("MysteryRoot")),
        "{files:?}"
    );
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn preview_files_enumerate_real_payloads() {
    // The file-list window shows installed locations of REAL files —
    // plan entries are install targets (folders) and must never leak in
    // as pseudo files (research: "gui" rendered as a lone file leaf).
    let tmp = std::env::temp_dir().join("wowsp_preview_files_test");
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(tmp.join("res_mods/gui/flash")).unwrap();
    fs::write(tmp.join("res_mods/gui/commands.xml"), "<x/>").unwrap();
    fs::write(tmp.join("res_mods/gui/flash/battle.swf"), "x").unwrap();

    let pkg_root = tmp.join("res_mods");
    let plan = classify_package(&pkg_root).unwrap();
    assert_eq!(plan.entries.len(), 1);
    assert_eq!(plan.entries[0].to_rel, "gui");

    let files = collect_plan_files(&pkg_root, &plan).unwrap();
    assert_eq!(
        files,
        vec![
            "gui/commands.xml".to_string(),
            "gui/flash/battle.swf".to_string()
        ],
        "{files:?}"
    );
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn package_layout_peels_res_mods_and_flags_loose_dlls() {
    // Install/preview parity: a game-root-laid-out package classifies from
    // its `res_mods/` folder while its loose root DLLs are game-root drops
    // (the preview lists them as `@game/…`); non-DLL root files are noise.
    let tmp = std::env::temp_dir().join("wowsp_pkg_layout_test");
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(tmp.join("res_mods/gui/flash")).unwrap();
    fs::write(tmp.join("res_mods/gui/x.xml"), "<x/>").unwrap();
    fs::write(tmp.join("gettext_x64r.dll"), "dll").unwrap();
    fs::write(tmp.join("readme.txt"), "note").unwrap();

    let (plan_root, loose) = crate::commands::mod_catalog::package_install_layout(&tmp).unwrap();
    assert_eq!(plan_root, tmp.join("res_mods"));
    assert_eq!(loose, vec!["gettext_x64r.dll".to_string()], "{loose:?}");

    // Direct-layout packages (no res_mods folder) classify at their root
    // and carry no game-root drops.
    let direct = std::env::temp_dir().join("wowsp_pkg_layout_direct");
    let _ = fs::remove_dir_all(&direct);
    fs::create_dir_all(direct.join("gui")).unwrap();
    fs::write(direct.join("gui/x.xml"), "<x/>").unwrap();
    fs::write(direct.join("helper.dll"), "dll").unwrap();
    let (plan_root, loose) = crate::commands::mod_catalog::package_install_layout(&direct).unwrap();
    assert_eq!(plan_root, direct);
    assert!(loose.is_empty(), "{loose:?}");
    fs::remove_dir_all(&tmp).ok();
    fs::remove_dir_all(&direct).ok();
}

#[test]
fn install_maps_single_file_patches() {
    // Real ime_config patch: the plan's entry is a FILE, not a subtree.
    let pkg = std::env::temp_dir().join("wowsp_inst_ime");
    let game = std::env::temp_dir().join("wowsp_inst_ime_game");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&game);
    fs::create_dir_all(&pkg).unwrap();
    touch(&pkg.join("ime_config.xml"));
    fs::create_dir_all(game.join("bin/1")).unwrap();

    let _rr = test_restore_root_in(&game.join("rr"));
    let plan = classify_package(&pkg).unwrap();
    assert_eq!(plan.kind, ModKind::Patch);
    let report = install_plan(
        Path::new(pkg.to_str().unwrap()),
        game.to_str().unwrap(),
        &plan,
    )
    .map(|applied| applied.report)
    .unwrap();
    assert_eq!(report.wrote_files, 1);
    assert!(game.join("bin/1/res_mods/ime_config.xml").is_file());

    fs::remove_dir_all(&pkg).ok();
    fs::remove_dir_all(&game).ok();
}

#[test]
fn install_copies_tree_and_creates_missing_loader() {
    let pkg = std::env::temp_dir().join("wowsp_inst_pkg");
    let game = std::env::temp_dir().join("wowsp_inst_game");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&game);
    fs::create_dir_all(pkg.join("PnFMods/Skin")).unwrap();
    touch(&pkg.join("PnFMods/Skin/Main.py"));
    fs::create_dir_all(game.join("bin/12668706")).unwrap();
    let _rr = test_restore_root_in(&game.join("rr"));

    let plan = classify_package(&pkg).unwrap();
    let report = install_plan(
        Path::new(pkg.to_str().unwrap()),
        game.to_str().unwrap(),
        &plan,
    )
    .map(|applied| applied.report)
    .unwrap();
    assert_eq!(report.wrote_files, 1);
    assert_eq!(report.bin_version, "12668706");
    let rm = game.join("bin/12668706/res_mods");
    assert!(rm.join("PnFMods/Skin/Main.py").is_file());
    assert!(rm.join("PnFModsLoader.py").is_file());

    fs::remove_dir_all(&pkg).ok();
    fs::remove_dir_all(&game).ok();
}

#[test]
fn install_prunes_preview_junk_and_reports_it() {
    // Packs ship promo screenshots next to their payload. The installer
    // skips junk DESTINATIONS instead of writing them (and never creates a
    // junk-only folder), the preview lists exactly what lands, and the report
    // carries the pruned count.
    let pkg = std::env::temp_dir().join("wowsp_junk_install_pkg");
    let game = std::env::temp_dir().join("wowsp_junk_install_game");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&game);
    touch(&pkg.join("PnFMods/Skin/Main.py"));
    touch(&pkg.join("PnFMods/Skin/tex.dds"));
    touch(&pkg.join("PnFMods/Skin/screenshot_1.png"));
    touch(&pkg.join("PnFMods/Skin/screenshots/preview_2.jpg"));
    touch(&pkg.join("gui/screenshots/showcase.webp"));
    touch(&pkg.join("gui/ribbons/ribbon.png"));
    fs::create_dir_all(game.join("bin/1")).unwrap();
    let _rr = test_restore_root_in(&game.join("rr"));

    let plan = classify_package(&pkg).unwrap();
    let files = collect_plan_files(&pkg, &plan).unwrap();
    assert!(
        !files
            .iter()
            .any(|f| f.contains("screenshot") || f.contains("showcase")),
        "preview must not list junk: {files:?}"
    );
    assert!(files.contains(&"PnFMods/Skin/Main.py".to_string()));
    assert!(files.contains(&"gui/ribbons/ribbon.png".to_string()));

    let report = install_plan(&pkg, game.to_str().unwrap(), &plan)
        .map(|applied| applied.report)
        .unwrap();
    assert_eq!(report.wrote_files, 3);
    assert_eq!(report.pruned_files, 3);
    let rm = game.join("bin/1/res_mods");
    assert!(rm.join("PnFMods/Skin/Main.py").is_file());
    assert!(rm.join("PnFMods/Skin/tex.dds").is_file());
    assert!(rm.join("gui/ribbons/ribbon.png").is_file());
    assert!(!rm.join("PnFMods/Skin/screenshot_1.png").exists());
    assert!(!rm.join("gui/screenshots/showcase.webp").exists());
    // Junk-only directories are never created.
    assert!(!rm.join("PnFMods/Skin/screenshots").exists());
    assert!(!rm.join("gui/screenshots").exists());

    fs::remove_dir_all(&pkg).ok();
    fs::remove_dir_all(&game).ok();
}

#[test]
fn scan_surfaces_unit_junk_sample_and_count() {
    let tmp = std::env::temp_dir().join("wowsp_unit_junk_scan");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    touch(&rm.join("PnFMods/Skin/Main.py"));
    touch(&rm.join("PnFMods/Skin/tex.dds"));
    touch(&rm.join("PnFMods/Skin/screenshot_1.png"));
    // The disabled twin of a junk file is still junk; the wire name is live.
    touch(&rm.join("PnFMods/Skin/Preview_2.jpg.bak"));
    for i in 0..15 {
        touch(&rm.join(format!("PnFMods/Skin/screenshots/show_{i:02}.png")));
    }
    let unit = classify_installed_root(&rm, None)
        .into_iter()
        .find(|u| u.rel_path == "PnFMods/Skin")
        .unwrap();
    assert_eq!(unit.junk_count, 17, "every junk file on disk counts");
    assert_eq!(unit.junk_files.len(), 12, "wire sample is capped");
    assert!(
        unit.junk_files
            .iter()
            .all(|f| f.ends_with(".png") || f.ends_with(".jpg")),
        "{:?}",
        unit.junk_files
    );
    assert!(!unit.junk_files.iter().any(|f| f.ends_with(".bak")));
    let mut sorted = unit.junk_files.clone();
    sorted.sort();
    assert_eq!(unit.junk_files, sorted, "sample is sorted");
    assert!(!unit.disabled, "live payload keeps the unit enabled");

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn clean_unit_junk_removes_files_prunes_dirs_and_trims_ledger() {
    let tmp = std::env::temp_dir().join("wowsp_unit_junk_clean");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let rm = game.join("bin/1/res_mods");
    touch(&rm.join("PnFMods/Skin/Main.py"));
    touch(&rm.join("PnFMods/Skin/tex.dds"));
    touch(&rm.join("PnFMods/Skin/screenshot_1.png"));
    touch(&rm.join("PnFMods/Skin/screenshots/preview_2.jpg"));
    touch(&rm.join("PnFMods/Skin/screenshots/preview_2.jpg.bak"));
    // A sibling unit under the shared PnFMods parent must survive pruning.
    touch(&rm.join("PnFMods/Other/Main.py"));
    let unit = classify_installed_root(&rm, None)
        .into_iter()
        .find(|u| u.rel_path == "PnFMods/Skin")
        .unwrap();
    assert_eq!(unit.junk_count, 3);
    let mut installs = vec![ModInstallRecord {
        id: "skin".into(),
        name: "Skin".into(),
        version: "1".into(),
        category: "skin".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: vec![
            "PnFMods/Skin/Main.py".into(),
            "PnFMods/Skin/tex.dds".into(),
            "PnFMods/Skin/screenshot_1.png".into(),
            "PnFMods/Skin/screenshots/preview_2.jpg".into(),
        ],
        restore_dir: None,
        game_root: game.to_string_lossy().into_owned(),
        // Content hashes of deleted paths would keep describing dead bytes.
        hashes: Some(std::collections::HashMap::from([
            ("pnfmods/skin/main.py".to_string(), "aaa".to_string()),
            (
                "pnfmods/skin/screenshot_1.png".to_string(),
                "bbb".to_string(),
            ),
        ])),
        snapshot_hashes: Some(std::collections::HashMap::from([(
            "pnfmods/skin/screenshot_1.png".to_string(),
            "ccc".to_string(),
        )])),
        shared_roots: Vec::new(),
    }];
    // A record whose entire payload was junk is a ghost (nothing on disk would
    // back its "installed" badge) — the clean drops it.
    installs.push(ModInstallRecord {
        id: "junk-only".into(),
        name: "Junk Only".into(),
        version: "1".into(),
        category: "skin".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: vec![
            "PnFMods/Skin/screenshot_1.png".into(),
            "PnFMods/Skin/screenshots/preview_2.jpg".into(),
        ],
        restore_dir: None,
        game_root: game.to_string_lossy().into_owned(),
        hashes: Some(std::collections::HashMap::from([(
            "pnfmods/skin/screenshots/preview_2.jpg".to_string(),
            "ddd".to_string(),
        )])),
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    });
    let report = clean_unit_junk_core(&game.to_string_lossy(), &rm, &unit, &mut installs).unwrap();
    assert_eq!(report.rel_path, "PnFMods/Skin");
    assert_eq!(
        report.removed_files, 3,
        "live names and the .bak twin alike"
    );
    assert!(!rm.join("PnFMods/Skin/screenshot_1.png").exists());
    assert!(
        !rm.join("PnFMods/Skin/screenshots").exists(),
        "emptied dir pruned"
    );
    assert!(rm.join("PnFMods/Skin/Main.py").is_file());
    assert!(rm.join("PnFMods/Skin/tex.dds").is_file());
    assert!(rm.join("PnFMods/Other/Main.py").is_file());
    assert_eq!(
        installs[0].files,
        vec![
            "PnFMods/Skin/Main.py".to_string(),
            "PnFMods/Skin/tex.dds".to_string()
        ],
        "the ledger stops claiming deleted files only"
    );
    // The hash maps dropped their dead entries and kept the live one.
    let hashes = installs[0].hashes.as_ref().unwrap();
    assert_eq!(
        hashes.len(),
        1,
        "hash entries of deleted paths are gone: {hashes:?}"
    );
    assert_eq!(
        hashes.get("pnfmods/skin/main.py").map(String::as_str),
        Some("aaa")
    );
    assert!(installs[0].snapshot_hashes.as_ref().unwrap().is_empty());
    // The fully-junk record left the ledger; the live one stayed.
    assert_eq!(installs.len(), 1, "the ghost record was dropped");
    assert_eq!(installs[0].id, "skin");
    // A second clean finds nothing (and keeps the trimmed record).
    let again = clean_unit_junk_core(&game.to_string_lossy(), &rm, &unit, &mut installs).unwrap();
    assert_eq!(again.removed_files, 0);
    assert_eq!(installs[0].files.len(), 2);

    fs::remove_dir_all(&tmp).ok();
}

/// Pre-release twins hold their own copy of every mirrored file — older
/// installs mirrored junk too — so a junk clean must delete the twin copies
/// with the live bytes, or a Steam build switch resurrects them.
#[test]
fn clean_unit_junk_removes_preload_copies() {
    let game = preload_game_fixture("wowsp_unit_junk_preload");
    let live = game.join("bin/1/res_mods");
    let twin = game.join("bin/2/res_mods");
    touch(&live.join("PnFMods/Skin/Main.py"));
    touch(&live.join("PnFMods/Skin/screenshot_1.png"));
    touch(&live.join("PnFMods/Skin/screenshots/deep/preview.png"));
    touch(&twin.join("PnFMods/Skin/Main.py"));
    touch(&twin.join("PnFMods/Skin/screenshot_1.png"));
    touch(&twin.join("PnFMods/Skin/screenshots/deep/preview.png"));
    let unit = classify_installed_root(&live, None)
        .into_iter()
        .find(|u| u.rel_path == "PnFMods/Skin")
        .unwrap();
    let mut installs: Vec<ModInstallRecord> = Vec::new();
    let report =
        clean_unit_junk_core(&game.to_string_lossy(), &live, &unit, &mut installs).unwrap();
    assert_eq!(report.removed_files, 2);
    assert!(!live.join("PnFMods/Skin/screenshot_1.png").exists());
    assert!(
        !twin.join("PnFMods/Skin/screenshot_1.png").exists(),
        "the twin copy of a cleaned junk file must not survive the build switch"
    );
    assert!(!twin.join("PnFMods/Skin/screenshots").exists());
    assert!(
        twin.join("PnFMods/Skin/Main.py").is_file(),
        "functional twin payload stays"
    );

    fs::remove_dir_all(&game).ok();
}

#[test]
fn zip_files_get_structured_error() {
    // The archive probe sits behind the picker grant (audit H-3) — grant
    // the probed path the way the native pick would, then expect the
    // structured archive error rather than the grant refusal. The grant
    // canonicalizes the path — it must exist on disk.
    let probe = std::env::temp_dir()
        .join("wowsp_zip_probe_test")
        .join("pack.zip");
    std::fs::create_dir_all(probe.parent().unwrap()).unwrap();
    std::fs::write(&probe, b"PK").unwrap();
    let probe_str = probe.to_str().unwrap().to_string();
    let _guard = super::pick_source::grant_test_lock();
    super::pick_source::grant_source_path(&probe_str).unwrap();
    let err = classify_path(&probe_str).unwrap_err();
    assert_eq!(err.to_string(), UNSUPPORTED_ARCHIVE);
    std::fs::remove_dir_all(probe.parent().unwrap()).ok();
}

#[test]
fn classify_refuses_paths_the_session_never_picked() {
    let err = classify_path("C:/not/picked/this/session").unwrap_err();
    assert!(err.to_string().contains("folder picker"));
}

#[test]
fn install_rolls_back_completely_on_failure() {
    // A mid-install failure must leave res_mods exactly as it was: the
    // files already written disappear, overwritten originals come back.
    // A half-copied mod tree is precisely what crashes the client.
    let pkg = std::env::temp_dir().join("wowsp_rb_pkg");
    let game = std::env::temp_dir().join("wowsp_rb_game");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&game);
    fs::create_dir_all(pkg.join("gui/x")).unwrap();
    fs::write(pkg.join("gui/old.png"), b"mod").unwrap();
    fs::write(pkg.join("gui/x/a.png"), b"a").unwrap();
    fs::write(pkg.join("ime_config.xml"), b"<ime/>").unwrap();
    fs::create_dir_all(game.join("bin/1/res_mods/gui")).unwrap();
    fs::write(game.join("bin/1/res_mods/gui/old.png"), b"vanilla").unwrap();
    let _rr = test_restore_root_in(&game.join("rr"));
    // Sabotage: the second plan entry's destination is occupied by a
    // directory, so the final rename fails after `gui/` already copied.
    fs::create_dir_all(game.join("bin/1/res_mods/ime_config.xml")).unwrap();

    let plan = classify_package(&pkg).unwrap();
    let err = match install_plan(&pkg, game.to_str().unwrap(), &plan) {
        Ok(_) => panic!("sabotaged install must fail"),
        Err(e) => e,
    };
    assert!(err.to_string().contains("place"), "{err}");
    let rm = game.join("bin/1/res_mods");
    assert_eq!(fs::read(rm.join("gui/old.png")).unwrap(), b"vanilla");
    assert!(!rm.join("gui/x").exists(), "new files must not survive");
    assert!(rm.join("ime_config.xml").is_dir(), "sabotage intact");
    assert!(!rm.join("ime_config.xml.wowsp-part").exists());

    fs::remove_dir_all(&pkg).ok();
    fs::remove_dir_all(&game).ok();
}

#[test]
fn snapshot_failure_refuses_to_overwrite() {
    // A snapshot that cannot be taken aborts the install — the old
    // best-effort copy silently skipped it (nested snapshot dirs were
    // never created), losing the user's original forever.
    let tmp = std::env::temp_dir().join("wowsp_snap_fail");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("res_mods");
    let rd = tmp.join("restore");
    fs::create_dir_all(rm.join("gui")).unwrap();
    fs::write(rm.join("gui/old.png"), b"original").unwrap();
    // A directory squatting on the snapshot path makes the copy fail.
    fs::create_dir_all(rd.join("gui/old.png")).unwrap();
    let journal = InstallJournal {
        res_mods: rm.clone(),
        game_root: tmp.clone(),
        restore_dir: rd,
        actions: Vec::new(),
        placed: std::collections::HashSet::new(),
        written: Vec::new(),
    };
    let err = journal
        .snapshot(&rm.join("gui/old.png"), Place::ResMods)
        .unwrap_err();
    assert!(err.to_string().contains("refusing to overwrite"), "{err}");
    assert_eq!(fs::read(rm.join("gui/old.png")).unwrap(), b"original");
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn plan_paths_are_validated_before_touching_disk() {
    assert!(check_plan_rel("../evil", "toRel", false).is_err());
    assert!(check_plan_rel("/abs", "toRel", false).is_err());
    assert!(check_plan_rel(".", "toRel", false).is_err());
    assert!(check_plan_rel("C:\\x", "fromRel", true).is_err());
    assert!(check_plan_rel("a/../b", "fromRel", true).is_err());
    assert!(check_plan_rel(".", "fromRel", true).is_ok());
    assert!(check_plan_rel("gui/unbound2", "toRel", false).is_ok());
}

struct OverlappingMods {
    root: PathBuf,
    game: PathBuf,
    res_mods: PathBuf,
    older_restore: PathBuf,
    newer_restore: PathBuf,
    installs: Vec<ModInstallRecord>,
}

impl OverlappingMods {
    fn new() -> Self {
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).unwrap();
        let root = std::env::temp_dir().join(format!("wowsp-overlap-{}", hex::encode(nonce)));
        let game = root.join("game");
        let res_mods = game.join("bin/1/res_mods");
        let older_restore = root.join("restore-older");
        let newer_restore = root.join("restore-newer");
        for dir in [&res_mods, &older_restore, &newer_restore] {
            fs::create_dir_all(dir.join("content")).unwrap();
        }
        fs::write(res_mods.join("content/shared.dds"), b"newer mod").unwrap();
        fs::write(older_restore.join("content/shared.dds"), b"original").unwrap();
        fs::write(newer_restore.join("content/shared.dds"), b"older mod").unwrap();
        let record = |id: &str, restore: &Path| ModInstallRecord {
            id: id.into(),
            name: id.into(),
            version: "1".into(),
            category: "battle".into(),
            source: "mod-hub".into(),
            discussion: None,
            preset: None,
            bin_version: "1".into(),
            installed_at: String::new(),
            files: vec!["content/shared.dds".into()],
            restore_dir: Some(restore.to_string_lossy().into_owned()),
            game_root: game.to_string_lossy().into_owned(),
            hashes: None,
            snapshot_hashes: None,
            shared_roots: Vec::new(),
        };
        let installs = vec![
            record("older", &older_restore),
            record("newer", &newer_restore),
        ];
        Self {
            root,
            game,
            res_mods,
            older_restore,
            newer_restore,
            installs,
        }
    }

    fn content_unit(&self) -> InstalledMod {
        classify_installed_root(&self.res_mods, None)
            .into_iter()
            .find(|u| u.rel_path == "content")
            .unwrap()
    }
}

impl Drop for OverlappingMods {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn uninstall_refuses_an_older_owner_without_touching_files_or_snapshots() {
    let mut fixture = OverlappingMods::new();
    let root = fixture.game.to_string_lossy().into_owned();
    let before = serde_json::to_value(&fixture.installs).unwrap();
    let err =
        mod_catalog::uninstall_from_ledger(&mut fixture.installs, "older", &root).unwrap_err();
    assert!(err.to_string().contains("newer"), "{err}");
    assert_eq!(
        fs::read(fixture.res_mods.join("content/shared.dds")).unwrap(),
        b"newer mod"
    );
    assert_eq!(
        fs::read(fixture.older_restore.join("content/shared.dds")).unwrap(),
        b"original"
    );
    assert_eq!(
        fs::read(fixture.newer_restore.join("content/shared.dds")).unwrap(),
        b"older mod"
    );
    assert_eq!(serde_json::to_value(&fixture.installs).unwrap(), before);

    mod_catalog::uninstall_from_ledger(&mut fixture.installs, "newer", &root).unwrap();
    assert_eq!(
        fs::read(fixture.res_mods.join("content/shared.dds")).unwrap(),
        b"older mod"
    );
    mod_catalog::uninstall_from_ledger(&mut fixture.installs, "older", &root).unwrap();
    assert_eq!(
        fs::read(fixture.res_mods.join("content/shared.dds")).unwrap(),
        b"original"
    );
    assert!(fixture.installs.is_empty());
}

#[test]
fn unit_uninstall_unwinds_overlapping_snapshots_newest_first() {
    let mut fixture = OverlappingMods::new();
    let unit = fixture.content_unit();
    let report = uninstall_unit_core(
        &fixture.game.to_string_lossy(),
        &fixture.res_mods,
        &unit,
        &mut fixture.installs,
    )
    .unwrap();
    assert_eq!(report.restored_files, 2);
    assert_eq!(
        fs::read(fixture.res_mods.join("content/shared.dds")).unwrap(),
        b"original"
    );
    assert!(fixture.installs.is_empty());
    assert!(!fixture.older_restore.exists() && !fixture.newer_restore.exists());
}

#[test]
fn unit_uninstall_preflights_a_partial_owner_that_keeps_a_game_root_payload() {
    let mut fixture = OverlappingMods::new();
    let unit = fixture.content_unit();
    touch(&fixture.res_mods.join("PnFMods/Newer/Main.py"));
    fixture.installs[1]
        .files
        .push("PnFMods/Newer/Main.py".into());
    for record in &mut fixture.installs {
        record.files.push("@game/shared.dll".into());
    }
    fs::write(fixture.game.join("shared.dll"), b"newer dll").unwrap();
    for (restore, bytes) in [
        (&fixture.older_restore, b"original dll".as_slice()),
        (&fixture.newer_restore, b"older dll"),
    ] {
        fs::create_dir_all(restore.join("@game")).unwrap();
        fs::write(restore.join("@game/shared.dll"), bytes).unwrap();
    }
    let before = serde_json::to_value(&fixture.installs).unwrap();
    let err = uninstall_unit_core(
        &fixture.game.to_string_lossy(),
        &fixture.res_mods,
        &unit,
        &mut fixture.installs,
    )
    .unwrap_err();
    assert!(err.to_string().contains("@game/shared.dll"), "{err}");
    assert_eq!(
        fs::read(fixture.res_mods.join("content/shared.dds")).unwrap(),
        b"newer mod"
    );
    assert_eq!(
        fs::read(fixture.game.join("shared.dll")).unwrap(),
        b"newer dll"
    );
    assert!(fixture.res_mods.join("PnFMods/Newer/Main.py").is_file());
    assert_eq!(
        fs::read(fixture.older_restore.join("content/shared.dds")).unwrap(),
        b"original"
    );
    assert_eq!(
        fs::read(fixture.newer_restore.join("content/shared.dds")).unwrap(),
        b"older mod"
    );
    assert_eq!(
        fs::read(fixture.older_restore.join("@game/shared.dll")).unwrap(),
        b"original dll"
    );
    assert_eq!(
        fs::read(fixture.newer_restore.join("@game/shared.dll")).unwrap(),
        b"older dll"
    );
    assert_eq!(serde_json::to_value(&fixture.installs).unwrap(), before);
}

#[test]
fn uninstall_order_scopes_files_by_game_root_and_bin_and_covers_disabled_aliases() {
    let fixture = OverlappingMods::new();
    let root = fixture.game.to_string_lossy().into_owned();
    let mut records = fixture.installs.clone();
    records[1].files = vec!["CONTENT/shared.dds.bak".into()];
    assert!(mod_catalog::validate_uninstall_order(&records, "older", &root).is_err());
    records[1].game_root = fixture
        .root
        .join("other-game")
        .to_string_lossy()
        .into_owned();
    assert!(mod_catalog::validate_uninstall_order(&records, "older", &root).is_ok());
    records[1].game_root = root.clone();
    records[1].bin_version = "2".into();
    assert!(mod_catalog::validate_uninstall_order(&records, "older", &root).is_ok());
    records[0].files.push("@game/shared.dll".into());
    records[1].files.push("@game/shared.dll".into());
    assert!(mod_catalog::validate_uninstall_order(&records, "older", &root).is_err());
    for record in &mut records {
        record.files = vec!["PnFModsLoader.py".into()];
        record.bin_version = "1".into();
    }
    assert!(mod_catalog::validate_uninstall_order(&records, "older", &root).is_ok());
}

#[test]
fn stale_record_uninstall_preserves_newer_owned_preload_mirrors() {
    let mut fixture = OverlappingMods::new();
    for bin in ["2", "3"] {
        fs::create_dir_all(fixture.game.join("bin").join(bin).join("idx")).unwrap();
        let content = fixture.game.join("bin").join(bin).join("res_mods/content");
        fs::create_dir_all(&content).unwrap();
        fs::write(content.join("shared.dds"), b"newer mod").unwrap();
    }
    fs::write(
        fixture.game.join("preferences.xml"),
        "<root><last_server_version>15,8,0,2</last_server_version></root>",
    )
    .unwrap();
    fs::write(fixture.res_mods.join("content/shared.dds"), b"older mod").unwrap();
    fixture.installs[1].bin_version = "2".into();
    let before = serde_json::to_value(&fixture.installs).unwrap();
    let err = mod_catalog::uninstall_from_ledger(
        &mut fixture.installs,
        "older",
        &fixture.game.to_string_lossy(),
    )
    .unwrap_err();
    assert!(err.to_string().contains("newer"), "{err}");
    assert_eq!(
        fs::read(fixture.res_mods.join("content/shared.dds")).unwrap(),
        b"older mod"
    );
    for bin in ["2", "3"] {
        assert_eq!(
            fs::read(
                fixture
                    .game
                    .join("bin")
                    .join(bin)
                    .join("res_mods/content/shared.dds")
            )
            .unwrap(),
            b"newer mod"
        );
    }
    assert_eq!(serde_json::to_value(&fixture.installs).unwrap(), before);
    assert!(fixture.older_restore.is_dir() && fixture.newer_restore.is_dir());
}

#[test]
fn unit_partial_uninstall_refuses_an_uncovered_newer_case_alias_before_deleting() {
    let mut fixture = OverlappingMods::new();
    let unit = fixture.content_unit();
    for (index, name) in [(0, "Older"), (1, "Newer")] {
        let rel = format!("PnFMods/{name}/Main.py");
        touch(&fixture.res_mods.join(&rel));
        fixture.installs[index].files.push(rel);
    }
    fixture.installs[1].files[0] = "CONTENT/shared.dds".into();
    let before = serde_json::to_value(&fixture.installs).unwrap();
    let err = uninstall_unit_core(
        &fixture.game.to_string_lossy(),
        &fixture.res_mods,
        &unit,
        &mut fixture.installs,
    )
    .unwrap_err();
    assert!(err.to_string().contains("newer"), "{err}");
    assert_eq!(
        fs::read(fixture.res_mods.join("content/shared.dds")).unwrap(),
        b"newer mod"
    );
    assert_eq!(
        fs::read(fixture.older_restore.join("content/shared.dds")).unwrap(),
        b"original"
    );
    assert_eq!(
        fs::read(fixture.newer_restore.join("content/shared.dds")).unwrap(),
        b"older mod"
    );
    assert!(fixture.res_mods.join("PnFMods/Older/Main.py").is_file());
    assert!(fixture.res_mods.join("PnFMods/Newer/Main.py").is_file());
    assert_eq!(serde_json::to_value(&fixture.installs).unwrap(), before);
}

#[test]
fn stale_record_uninstall_preserves_live_bin_case_and_disabled_alias_owners() {
    for rel in ["CONTENT/shared.dds", "content/shared.dds.bak"] {
        let mut fixture = OverlappingMods::new();
        let live = fixture.game.join("bin/2/res_mods");
        fs::create_dir_all(fixture.game.join("bin/2/idx")).unwrap();
        fs::create_dir_all(live.join(rel).parent().unwrap()).unwrap();
        fs::write(live.join(rel), b"newer mod").unwrap();
        fs::write(
            fixture.game.join("preferences.xml"),
            "<root><last_server_version>15,8,0,2</last_server_version></root>",
        )
        .unwrap();
        fixture.installs[1].bin_version = "2".into();
        fixture.installs[1].files = vec![rel.into()];
        let newer_record = serde_json::to_value(&fixture.installs[1]).unwrap();
        mod_catalog::uninstall_from_ledger(
            &mut fixture.installs,
            "older",
            &fixture.game.to_string_lossy(),
        )
        .unwrap();
        assert_eq!(fs::read(live.join(rel)).unwrap(), b"newer mod");
        assert_eq!(
            fs::read(fixture.newer_restore.join("content/shared.dds")).unwrap(),
            b"older mod"
        );
        assert_eq!(fixture.installs.len(), 1);
        assert_eq!(
            serde_json::to_value(&fixture.installs[0]).unwrap(),
            newer_record
        );
    }
}

#[test]
fn unit_uninstall_trims_partially_overlapping_record() {
    // Uninstalling the shared `content` group must NOT uninstall another
    // mod that merely shares it: the record keeps its outside files and
    // the covered files' vanilla snapshots come back.
    let tmp = std::env::temp_dir().join("wowsp_trim_unit");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let rm = game.join("bin/1/res_mods");
    fs::create_dir_all(rm.join("content/gameplay")).unwrap();
    fs::write(rm.join("content/gameplay/x.dds"), b"mod").unwrap();
    fs::create_dir_all(rm.join("PnFMods/ModB")).unwrap();
    fs::write(rm.join("PnFMods/ModB/Main.py"), b"print()").unwrap();
    let restore = tmp.join("restore-modb");
    fs::create_dir_all(restore.join("content/gameplay")).unwrap();
    fs::write(restore.join("content/gameplay/x.dds"), b"vanilla").unwrap();

    let unit = classify_installed_root(&rm, None)
        .into_iter()
        .find(|m| m.rel_path == "content")
        .expect("content unit");
    let mut installs = vec![ModInstallRecord {
        id: "modb".into(),
        name: "ModB".into(),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: vec![
            "content/gameplay/x.dds".into(),
            "PnFMods/ModB/Main.py".into(),
        ],
        restore_dir: Some(restore.to_string_lossy().into_owned()),
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    }];
    let report = uninstall_unit_core(game.to_str().unwrap(), &rm, &unit, &mut installs).unwrap();
    assert_eq!(report.restored_files, 1);
    // The covered file returns to its vanilla original…
    assert_eq!(
        fs::read(rm.join("content/gameplay/x.dds")).unwrap(),
        b"vanilla"
    );
    // …the mod's outside files stay…
    assert!(rm.join("PnFMods/ModB/Main.py").is_file());
    // …and the record survives, trimmed to what it still owns.
    assert_eq!(installs.len(), 1);
    assert_eq!(installs[0].files, vec!["PnFMods/ModB/Main.py".to_string()]);
    // Its restore dir no longer carries the restored snapshot.
    assert!(!restore.join("content/gameplay/x.dds").exists());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn half_disable_violation_detects_mods_spanning_the_unit() {
    let mk = |files: &[&str]| ModInstallRecord {
        id: "x".into(),
        name: "X".into(),
        version: String::new(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: files.iter().map(|f| f.to_string()).collect(),
        restore_dir: None,
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    };
    let paths = vec!["content".to_string()];
    // Same tree + files outside it: disabling the unit would half-disable
    // the mod.
    assert!(half_disable_violation(
        &mk(&["content/gameplay/x.dds", "PnFMods/X/Main.py"]),
        &paths
    ));
    // A record living fully inside the unit can be disabled as a whole.
    assert!(!half_disable_violation(
        &mk(&["content/gameplay/x.dds", "content/unlocks/y.dds"]),
        &paths
    ));
    // A record with only outside files is unaffected.
    assert!(!half_disable_violation(&mk(&["PnFMods/X/Main.py"]), &paths));
    // A game-root DLL also counts as "outside" (toggles never touch it).
    assert!(half_disable_violation(
        &mk(&["content/gameplay/x.dds", "@game/gettext_x64r.dll"]),
        &paths
    ));
}

#[test]
fn safe_mode_quarantines_and_restores_res_mods() {
    let tmp = std::env::temp_dir().join("wowsp_safemode");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    touch(&rm.join("PnFMods/Skin/Main.py"));
    let root = tmp.to_string_lossy().into_owned();

    assert!(!safe_mode_active(&root));
    assert!(set_safe_mode_core(&root, true).unwrap());
    // One rename: the whole tree left the load path, nothing deleted.
    assert!(!rm.exists());
    assert!(
        tmp.join("bin/1/res_mods.wowsp-disabled/PnFMods/Skin/Main.py")
            .is_file()
    );
    // Mutations are refused while quarantined.
    let err = ensure_res_mods_active(&root).unwrap_err();
    assert!(err.to_string().contains("safe mode"), "{err}");
    // Re-enabling errors instead of silently merging a second tree.
    let err = set_safe_mode_core(&root, true).unwrap_err();
    assert!(err.to_string().contains("already active"), "{err}");

    assert!(!set_safe_mode_core(&root, false).unwrap());
    assert!(rm.join("PnFMods/Skin/Main.py").is_file());
    assert!(!tmp.join("bin/1/res_mods.wowsp-disabled").exists());
    assert!(ensure_res_mods_active(&root).is_ok());

    // Enabling with no res_mods at all is a clear error, not a fake
    // quarantine.
    let _ = fs::remove_dir_all(&rm);
    let err = set_safe_mode_core(&root, true).unwrap_err();
    assert!(err.to_string().contains("nothing to quarantine"), "{err}");

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn safe_mode_restores_stranded_twins_after_game_update() {
    // Safe mode was ON when the game updated: the quarantine twin now
    // sits in the OLD version dir where the UI's safe-mode state no
    // longer looks. Turning mods back on must recover it.
    let tmp = std::env::temp_dir().join("wowsp_safemode_update");
    let _ = fs::remove_dir_all(&tmp);
    let stranded = tmp.join("bin/1/res_mods.wowsp-disabled");
    touch(&stranded.join("gui/old.png"));
    touch(&tmp.join("bin/2/res_mods/gui/new.png"));
    let root = tmp.to_string_lossy().into_owned();

    // A stranded twin keeps the safe-mode affordance visible — the game
    // is running without those mods even though the current bin alone
    // would report false.
    assert!(
        safe_mode_active(&root),
        "stranded twins keep safe mode visible"
    );
    assert!(!set_safe_mode_core(&root, false).unwrap());
    assert!(tmp.join("bin/1/res_mods/gui/old.png").is_file());
    assert!(!stranded.exists());
    assert!(tmp.join("bin/2/res_mods/gui/new.png").is_file());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn scan_warns_about_same_ship_skin_conflicts() {
    let tmp = std::env::temp_dir().join("wowsp_shipconflict");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    for skin in ["Hina_Moskva", "Alt_Moskva"] {
        fs::create_dir_all(rm.join("PnFMods").join(skin)).unwrap();
        fs::write(
            rm.join("PnFMods").join(skin).join("Main.py"),
            "contentSdk.registerShipMod('RSC110_Pr_66_Moskva')",
        )
        .unwrap();
    }
    fs::create_dir_all(rm.join("PnFMods/Other_Ship")).unwrap();
    fs::write(
        rm.join("PnFMods/Other_Ship/Main.py"),
        "contentSdk.registerShipMod('ISC110_Venezia')",
    )
    .unwrap();

    let mods = classify_installed_root(&rm, None);
    let conflicting: Vec<_> = mods
        .iter()
        .filter(|m| m.kind == ModKind::Skin && m.detail.as_deref() == Some("RSC110_Pr_66_Moskva"))
        .collect();
    assert_eq!(conflicting.len(), 2);
    for m in &conflicting {
        assert_eq!(m.warnings.len(), 1, "{:?}", m.warnings);
        assert!(
            m.warnings[0].contains("RSC110_Pr_66_Moskva"),
            "{:?}",
            m.warnings
        );
    }
    let other = mods.iter().find(|m| m.name == "Other_Ship").unwrap();
    assert!(other.warnings.is_empty());

    // A toggled-off duplicate does not count — exactly one live skin
    // remains, no conflict.
    fs::rename(
        rm.join("PnFMods/Alt_Moskva/Main.py"),
        rm.join("PnFMods/Alt_Moskva/Main.py.bak"),
    )
    .unwrap();
    let mods = classify_installed_root(&rm, None);
    assert!(
        mods.iter()
            .all(|m| m.kind != ModKind::Skin || m.warnings.is_empty()),
        "disabled duplicate must not warn"
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn stale_versions_report_stranded_older_bins() {
    let tmp = std::env::temp_dir().join("wowsp_stale_scan");
    let _ = fs::remove_dir_all(&tmp);
    // Old bin with stranded mods, an EMPTY old bin (ignored), a
    // non-numeric dir (ignored), and the current bin.
    touch(&tmp.join("bin/1/res_mods/PnFMods/Skin/Main.py"));
    touch(&tmp.join("bin/2/res_mods"));
    fs::create_dir_all(tmp.join("bin/notaversion/res_mods")).unwrap();
    touch(&tmp.join("bin/3/res_mods/gui/a.png"));

    let stale = mod_hub_stale_versions(tmp.to_string_lossy().into_owned()).unwrap();
    assert_eq!(stale.len(), 1, "{stale:?}");
    assert_eq!(stale[0].bin_version, "1");
    assert_eq!(stale[0].file_count, 1);
    assert!(stale[0].mods.contains(&"Skin".to_string()));

    fs::remove_dir_all(&tmp).ok();
}

/// A pre-release bin (Steam stages the NEXT version's complete dir before
/// the client switches to it) must never become the migration target: with
/// preferences.xml pinning the build the client actually runs, that
/// build's mods are not stale and nothing above the pin is reported.
#[test]
fn stale_versions_ignore_bins_above_the_preferences_pin() {
    let tmp = std::env::temp_dir().join("wowsp_stale_prerelease");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    // The RUNNING build carries mods; the pre-release sits numerically
    // above it with a full idx payload of its own.
    touch(&game.join("bin/200/idx/.keep"));
    touch(&game.join("bin/200/res_mods/PnFMods/Skin/Main.py"));
    touch(&game.join("bin/300/idx/.keep"));
    fs::write(
        game.join("preferences.xml"),
        "<root><last_server_version> 15,8,0,200 </last_server_version></root>",
    )
    .unwrap();

    let stale = mod_hub_stale_versions(game.to_string_lossy().into_owned()).unwrap();
    assert!(stale.is_empty(), "{stale:?}");

    // Without the pin the pre-release shape returns — the fix must come
    // from the pin, not from bins being ignored wholesale.
    fs::remove_file(game.join("preferences.xml")).unwrap();
    let stale = mod_hub_stale_versions(game.to_string_lossy().into_owned()).unwrap();
    assert_eq!(stale.len(), 1, "{stale:?}");
    assert_eq!(stale[0].bin_version, "200");

    fs::remove_dir_all(&tmp).ok();
}

/// One-click migration whose source never had the loader marker: PnF
/// content arriving in the destination must still end up scannable — the
/// 0-byte marker is recreated there.
#[test]
fn migrate_recreates_missing_loader_marker() {
    let tmp = std::env::temp_dir().join("wowsp_stale_marker");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    touch(&game.join("bin/1/idx/.keep"));
    touch(&game.join("bin/1/res_mods/PnFMods/Mod/Main.py"));
    touch(&game.join("bin/2/idx/.keep"));

    migrate_stale_bin_core(&game.to_string_lossy(), "1").unwrap();
    let cur = game.join("bin/2/res_mods");
    assert!(cur.join("PnFMods/Mod/Main.py").is_file());
    assert_eq!(fs::read(cur.join("PnFModsLoader.py")).unwrap(), b"");

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migrate_moves_stranded_files_and_repoints_ledger() {
    let tmp = std::env::temp_dir().join("wowsp_stale_migrate");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    // Stranded tree: a skin, a gui file, a DISABLED voice bank (twin
    // must carry over), the shared loader marker, and one file the
    // current tree already ships (keep-new conflict).
    touch(&old.join("PnFMods/Skin/Main.py"));
    touch(&old.join("gui/old.png"));
    touch(&old.join("banks/mods/Hoshino/mod.xml.bak"));
    touch(&old.join("PnFModsLoader.py"));
    fs::write(old.join("ime_config.xml"), b"old").unwrap();
    fs::create_dir_all(&cur).unwrap();
    fs::write(cur.join("ime_config.xml"), b"new").unwrap();
    touch(&cur.join("own.png"));

    let mut installs = vec![ModInstallRecord {
        id: "m".into(),
        name: "M".into(),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: vec!["PnFMods/Skin/Main.py".into()],
        restore_dir: None,
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    }];
    let report = migrate_ledgerred(&game, "1", &mut installs).unwrap();
    assert_eq!(report.to_version, "2");
    assert_eq!(report.moved_files, 4, "{report:?}");
    assert_eq!(report.skipped_files, 1);
    // Everything landed in the current bin; conflicts kept the new side.
    assert!(cur.join("PnFMods/Skin/Main.py").is_file());
    assert!(cur.join("gui/old.png").is_file());
    assert!(cur.join("banks/mods/Hoshino/mod.xml.bak").is_file());
    assert!(cur.join("PnFModsLoader.py").is_file());
    assert_eq!(fs::read(cur.join("ime_config.xml")).unwrap(), b"new");
    assert!(cur.join("own.png").is_file());
    // The stranded res_mods is gone entirely.
    assert!(!old.exists());
    // The record now describes the current bin.
    assert_eq!(installs[0].bin_version, "2");

    fs::remove_dir_all(&tmp).ok();
}

/// Drive [`migrate_stale_bin_core`] against an in-memory record list by
/// applying the same bin-version rewrite the command performs on the
/// real ledger.
fn migrate_ledgerred(
    game: &Path,
    from: &str,
    installs: &mut [ModInstallRecord],
) -> Result<MigrateReport> {
    let report = migrate_stale_bin_core(&game.to_string_lossy(), from)?;
    for record in installs.iter_mut() {
        if record.bin_version == from {
            record.bin_version = report.to_version.clone();
        }
    }
    Ok(report)
}

#[test]
fn migrate_keeps_new_on_every_twin_combination() {
    // The four live/twin combinations across the stranded and current
    // trees — only the no-counterpart case may move; a stranded twin
    // landing next to a live file would silently break later toggles.
    let tmp = std::env::temp_dir().join("wowsp_stale_twins");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(old.join("live_conflict")).unwrap();
    fs::create_dir_all(old.join("twin_of_live")).unwrap();
    fs::create_dir_all(cur.join("live_conflict")).unwrap();
    fs::create_dir_all(cur.join("twin_of_live")).unwrap();
    // Stranded live file, current live file → keep-new.
    fs::write(old.join("live_conflict/a.png"), b"old").unwrap();
    fs::write(cur.join("live_conflict/a.png"), b"new").unwrap();
    // Stranded TWIN, current LIVE counterpart → the twin must NOT be
    // transplanted next to the live file.
    fs::write(old.join("twin_of_live/b.png.bak"), b"disabled").unwrap();
    fs::write(cur.join("twin_of_live/b.png"), b"new-live").unwrap();

    let report = migrate_stale_bin_core(&game.to_string_lossy(), "1").unwrap();
    assert_eq!(report.moved_files, 0);
    assert_eq!(report.skipped_files, 2);
    assert_eq!(fs::read(cur.join("live_conflict/a.png")).unwrap(), b"new");
    assert!(!cur.join("twin_of_live/b.png.bak").exists());
    assert_eq!(
        fs::read(cur.join("twin_of_live/b.png")).unwrap(),
        b"new-live"
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migrate_drops_stranded_aslain_manifest() {
    // The old bin's installed_mods.xml is per-install bookkeeping:
    // transplanting it would resurrect ghost rows for conflict-skipped
    // files, so it dies with the stranded directory.
    let tmp = std::env::temp_dir().join("wowsp_stale_manifest");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    fs::create_dir_all(&old).unwrap();
    fs::write(old.join("installed_mods.xml"), b"<data/>").unwrap();
    touch(&old.join("gui/a.png"));
    fs::create_dir_all(game.join("bin/2/res_mods")).unwrap();

    let report = migrate_stale_bin_core(&game.to_string_lossy(), "1").unwrap();
    assert_eq!(report.moved_files, 1);
    assert_eq!(report.skipped_files, 1);
    assert!(game.join("bin/2/res_mods/gui/a.png").is_file());
    assert!(!game.join("bin/2/res_mods/installed_mods.xml").exists());

    fs::remove_dir_all(&tmp).ok();
}

/// The embedded probe payload — the exact bytes `ingame_plugin.rs`
/// includes, so the tests can prove a migration reinstalled the SHIPPED
/// build rather than carrying the stranded copy over.
const EMBEDDED_PROBE_SOURCE: &str = include_str!("../../../../../ingame-plugin/src/Main.py");

#[test]
fn stale_versions_flag_stranded_probe() {
    // A live probe and a .bak-disabled one both count as "the plugin is in
    // this stranded tree" — the prompt then says migration carries it.
    let tmp = std::env::temp_dir().join("wowsp_stale_scan_probe");
    let _ = fs::remove_dir_all(&tmp);
    touch(&tmp.join("bin/1/res_mods/PnFMods/WoWSPProbe/Main.py"));
    touch(&tmp.join("bin/3/res_mods/PnFMods/WoWSPProbe/Main.py.bak"));
    touch(&tmp.join("bin/4/res_mods/gui/a.png"));
    touch(&tmp.join("bin/5/res_mods/gui/b.png"));

    let stale = mod_hub_stale_versions(tmp.to_string_lossy().into_owned()).unwrap();
    assert_eq!(stale.len(), 3, "{stale:?}");
    let by_ver = |v: &str| stale.iter().find(|s| s.bin_version == v).unwrap();
    assert!(by_ver("1").probe_installed);
    assert!(by_ver("3").probe_installed);
    assert!(!by_ver("4").probe_installed);

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migration_reinstalls_stranded_probe_fresh() {
    // A game update strands the in-game probe with the mods. The wizard
    // must carry it as a fresh reinstall of the embedded bytes — never as
    // another row on the review list — and seed the loader marker and
    // wowsp.toml row the plain installer writes.
    let tmp = std::env::temp_dir().join("wowsp_stale_probe_wizard");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(&cur).unwrap();
    fs::create_dir_all(old.join("PnFMods/WoWSPProbe")).unwrap();
    fs::write(
        old.join("PnFMods/WoWSPProbe/Main.py"),
        b"ancient probe build",
    )
    .unwrap();
    fs::write(old.join("PnFMods/WoWSPProbe/telemetry.json"), b"{}").unwrap();
    fs::create_dir_all(old.join("gui/unbound2/mods")).unwrap();
    fs::write(
        old.join("gui/unbound2/mods/WoWSPProbe.unbound"),
        b"junk view",
    )
    .unwrap();
    // A disabled twin of the view (toggled off by whatever unit claimed
    // it) is a probe file like the rest — never offered, never moved.
    fs::write(
        old.join("gui/unbound2/mods/WoWSPProbe.unbound.bak"),
        b"junk view off",
    )
    .unwrap();
    touch(&old.join("gui/skin.png"));

    // The plan offers the ordinary mod file only — the probe's files never
    // reach a bucket.
    let plan = migration_plan_core(&game.to_string_lossy(), "1").unwrap();
    let offered: Vec<String> = plan
        .duplicate
        .iter()
        .chain(&plan.superseded)
        .chain(&plan.decide)
        .map(|f| f.path.clone())
        .collect();
    assert_eq!(offered, vec!["gui/skin.png".to_string()], "{offered:?}");

    let report =
        migration_execute_core(&game.to_string_lossy(), "1", &["gui/skin.png".into()], &[])
            .unwrap();
    assert!(report.probe_reinstalled, "{report:?}");
    assert_eq!(report.moved_files, 1);
    assert!(report.skipped_files >= 3, "{report:?}");
    // Embedded bytes (not the stranded build) landed in the current bin…
    assert_eq!(
        fs::read_to_string(cur.join("PnFMods/WoWSPProbe/Main.py")).unwrap(),
        EMBEDDED_PROBE_SOURCE
    );
    assert!(cur.join("gui/unbound2/mods/WoWSPProbe.unbound").is_file());
    assert!(
        !cur.join("gui/unbound2/mods/WoWSPProbe.unbound.bak")
            .exists()
    );
    // …plus the loader marker and the managed row a plain install seeds.
    assert!(cur.join("PnFModsLoader.py").is_file());
    let toml = fs::read_to_string(cur.join("wowsp.toml")).unwrap();
    assert!(toml.contains("battle.ingame.stats"), "{toml}");
    // The stranded tree — probe files included — is gone.
    assert!(!old.exists());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migration_keeps_a_disabled_probe_disabled() {
    // The stranded probe had been toggled off (only a .bak twin): the
    // reinstall re-applies the user's verdict instead of silently
    // re-enabling the mod — same file state the hub's toggle leaves.
    let tmp = std::env::temp_dir().join("wowsp_stale_probe_disabled");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(&cur).unwrap();
    fs::create_dir_all(old.join("PnFMods/WoWSPProbe")).unwrap();
    fs::write(
        old.join("PnFMods/WoWSPProbe/Main.py.bak"),
        b"ancient probe build",
    )
    .unwrap();

    let report = migration_execute_core(&game.to_string_lossy(), "1", &[], &[]).unwrap();
    assert!(report.probe_reinstalled, "{report:?}");
    assert_eq!(report.moved_files, 0);
    assert!(!cur.join("PnFMods/WoWSPProbe/Main.py").exists());
    assert_eq!(
        fs::read_to_string(cur.join("PnFMods/WoWSPProbe/Main.py.bak")).unwrap(),
        EMBEDDED_PROBE_SOURCE
    );
    // The view file is outside the toggled subtree — it stays live, the
    // same way the hub's unit toggle leaves it.
    assert!(cur.join("gui/unbound2/mods/WoWSPProbe.unbound").is_file());
    let toml = fs::read_to_string(cur.join("wowsp.toml")).unwrap();
    assert!(toml.contains("enabled = false"), "{toml}");
    assert!(!old.exists());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn blind_migration_reinstalls_probe() {
    // The one-button path shares the carry-over: probe files are swept out
    // of the stranded tree and the embedded build lands in the current bin.
    let tmp = std::env::temp_dir().join("wowsp_stale_probe_blind");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(&cur).unwrap();
    fs::create_dir_all(old.join("PnFMods/WoWSPProbe")).unwrap();
    fs::write(
        old.join("PnFMods/WoWSPProbe/Main.py"),
        b"ancient probe build",
    )
    .unwrap();
    touch(&old.join("gui/a.png"));

    let report = migrate_stale_bin_core(&game.to_string_lossy(), "1").unwrap();
    assert!(report.probe_reinstalled, "{report:?}");
    assert_eq!(
        fs::read_to_string(cur.join("PnFMods/WoWSPProbe/Main.py")).unwrap(),
        EMBEDDED_PROBE_SOURCE
    );
    assert!(cur.join("gui/a.png").is_file());
    assert!(!old.exists());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migration_leaves_a_probe_the_current_bin_already_carries_untouched() {
    // The user beat the migration to it: after the update they reinstalled
    // (or re-toggled) the probe in the CURRENT bin while the old bin still
    // lingered. That live verdict outranks the stranded copy's — nothing
    // is written over it, and the report still says the probe is in place.
    let tmp = std::env::temp_dir().join("wowsp_stale_probe_kept");
    let _ = fs::remove_dir_all(&tmp);

    // Live in the current bin, LIVE stranded copy: the user's own build
    // (hand-edited, say) survives byte-for-byte.
    let game = tmp.join("live");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(cur.join("PnFMods/WoWSPProbe")).unwrap();
    fs::write(cur.join("PnFMods/WoWSPProbe/Main.py"), b"user's own build").unwrap();
    fs::create_dir_all(old.join("PnFMods/WoWSPProbe")).unwrap();
    fs::write(
        old.join("PnFMods/WoWSPProbe/Main.py"),
        b"ancient probe build",
    )
    .unwrap();
    let report = migration_execute_core(&game.to_string_lossy(), "1", &[], &[]).unwrap();
    assert!(report.probe_reinstalled, "{report:?}");
    assert_eq!(
        fs::read_to_string(cur.join("PnFMods/WoWSPProbe/Main.py")).unwrap(),
        "user's own build"
    );
    assert!(!old.exists());

    // Disabled in the current bin, LIVE stranded copy: it stays disabled —
    // the migration must not resurrect a live Main.py next to the twin.
    let game = tmp.join("disabled");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(cur.join("PnFMods/WoWSPProbe")).unwrap();
    fs::write(
        cur.join("PnFMods/WoWSPProbe/Main.py.bak"),
        b"user's disabled build",
    )
    .unwrap();
    fs::create_dir_all(old.join("PnFMods/WoWSPProbe")).unwrap();
    fs::write(
        old.join("PnFMods/WoWSPProbe/Main.py"),
        b"ancient probe build",
    )
    .unwrap();
    let report = migration_execute_core(&game.to_string_lossy(), "1", &[], &[]).unwrap();
    assert!(report.probe_reinstalled, "{report:?}");
    assert!(!cur.join("PnFMods/WoWSPProbe/Main.py").exists());
    assert_eq!(
        fs::read_to_string(cur.join("PnFMods/WoWSPProbe/Main.py.bak")).unwrap(),
        "user's disabled build"
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migration_plan_buckets_by_content_and_drops_bookkeeping() {
    // The wizard's plan: identical content on both sides → duplicate,
    // same path with different bytes → superseded (destination wins),
    // stale-only → decide. Per-install bookkeeping never reaches a
    // bucket — it is deleted outright — and planning is read-only.
    let tmp = std::env::temp_dir().join("wowsp_mig_plan");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(old.join("gui")).unwrap();
    fs::create_dir_all(old.join("PnFMods/Mod")).unwrap();
    fs::create_dir_all(old.join("mods")).unwrap();
    fs::create_dir_all(cur.join("gui")).unwrap();
    fs::write(old.join("gui/dup.png"), b"same").unwrap();
    fs::write(cur.join("gui/dup.png"), b"same").unwrap();
    fs::write(old.join("gui/diff.png"), b"old").unwrap();
    fs::write(cur.join("gui/diff.png"), b"new").unwrap();
    touch(&old.join("PnFMods/Mod/Main.py"));
    fs::write(old.join("PnFModsLoader.py"), b"").unwrap();
    fs::write(old.join("installed_mods.xml"), b"<data/>").unwrap();
    fs::write(old.join("mods/installed.json"), b"{}").unwrap();

    let plan = migration_plan_core(&game.to_string_lossy(), "1").unwrap();
    assert_eq!(plan.from_version, "1");
    assert_eq!(plan.to_version, "2");
    let paths = |v: &[PlanFile]| -> Vec<String> { v.iter().map(|f| f.path.clone()).collect() };
    assert_eq!(paths(&plan.duplicate), vec!["gui/dup.png"]);
    assert_eq!(plan.duplicate[0].size, 4);
    assert_eq!(paths(&plan.superseded), vec!["gui/diff.png"]);
    assert_eq!(paths(&plan.decide), vec!["PnFMods/Mod/Main.py"]);

    // Nothing moved, nothing deleted by a plan.
    assert!(old.join("gui/dup.png").is_file());
    assert!(old.join("installed_mods.xml").is_file());
    assert_eq!(fs::read(cur.join("gui/dup.png")).unwrap(), b"same");

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migration_execute_moves_keeps_and_cleans_the_rest() {
    let tmp = std::env::temp_dir().join("wowsp_mig_exec");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(old.join("gui")).unwrap();
    fs::create_dir_all(old.join("PnFMods/Mod")).unwrap();
    fs::create_dir_all(old.join("PnFMods/Strayed")).unwrap();
    fs::create_dir_all(cur.join("gui")).unwrap();
    fs::write(old.join("gui/dup.png"), b"same").unwrap();
    fs::write(cur.join("gui/dup.png"), b"same").unwrap();
    fs::write(old.join("gui/diff.png"), b"old").unwrap();
    fs::write(cur.join("gui/diff.png"), b"new").unwrap();
    // A kept decide file whose destination counterpart appears BETWEEN
    // plan and execute — the fresh copy must win, the stale one die.
    fs::write(old.join("gui/late.png"), b"stale").unwrap();
    // A kept disabled twin next to a live destination file — the same
    // keep-new rule as the blind migration must drop it.
    fs::write(old.join("gui/disabled.png.bak"), b"off").unwrap();
    fs::write(cur.join("gui/disabled.png"), b"on").unwrap();
    touch(&old.join("PnFMods/Mod/Main.py"));
    touch(&old.join("PnFMods/Strayed/Main.py"));
    fs::write(old.join("PnFModsLoader.py"), b"").unwrap();
    fs::write(old.join("installed_mods.xml"), b"<data/>").unwrap();

    let plan = migration_plan_core(&game.to_string_lossy(), "1").unwrap();
    assert!(plan.decide.iter().any(|f| f.path == "gui/late.png"));
    fs::write(cur.join("gui/late.png"), b"fresh").unwrap();

    // The user keeps two of the three decide files and the disabled
    // twin (Strayed is dropped).
    let keep = vec![
        "gui/late.png".to_string(),
        "gui/disabled.png.bak".to_string(),
        "PnFMods/Mod/Main.py".to_string(),
    ];
    let report = migration_execute_core(&game.to_string_lossy(), "1", &keep, &[]).unwrap();
    assert_eq!(report.to_version, "2");
    // Only the unblocked keep actually moved; everything else —
    // duplicate, superseded, the late destination surprise, the twin,
    // the dropped Strayed, the loader marker and the manifest — was
    // cleaned up (skipped).
    assert_eq!(report.moved_files, 1, "{report:?}");
    assert_eq!(report.skipped_files, 7, "{report:?}");
    assert_eq!(fs::read(cur.join("PnFMods/Mod/Main.py")).unwrap(), b"x");
    assert_eq!(fs::read(cur.join("gui/late.png")).unwrap(), b"fresh");
    assert_eq!(fs::read(cur.join("gui/diff.png")).unwrap(), b"new");
    assert!(!cur.join("gui/disabled.png.bak").exists());
    assert!(!cur.join("PnFMods/Strayed").exists());
    // The sweep ate the source marker as bookkeeping, but PnF content now
    // lives in the destination — it gets a fresh 0-byte marker back, or
    // the client would scan nothing after the migration.
    assert_eq!(fs::read(cur.join("PnFModsLoader.py")).unwrap(), b"");
    assert!(!cur.join("installed_mods.xml").exists());
    // The stale tree emptied out entirely — skeleton dirs included.
    assert!(!old.exists());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migration_execute_leaves_ignored_files_in_place() {
    // The wizard's third verdict: "leave alone". Ignored files stay in
    // the stale bin byte-for-byte — neither moved nor cleaned up — so
    // the stale-bin banner keeps counting them, the stale tree survives
    // (its directories must not be pruned away), and bookkeeping still
    // dies even when ignored.
    let tmp = std::env::temp_dir().join("wowsp_mig_ignore");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let old = game.join("bin/1/res_mods");
    let cur = game.join("bin/2/res_mods");
    fs::create_dir_all(old.join("PnFMods/Kept")).unwrap();
    fs::create_dir_all(old.join("PnFMods/Skipped")).unwrap();
    fs::create_dir_all(&cur).unwrap();
    touch(&old.join("PnFMods/Kept/Main.py"));
    fs::write(old.join("PnFMods/Skipped/Main.py"), b"untouched").unwrap();
    fs::write(old.join("installed_mods.xml"), b"<data/>").unwrap();

    // One decide file kept, one ignored; the manifest is ignored too —
    // it must still be deleted (bookkeeping outranks ignore).
    let keep = vec!["PnFMods/Kept/Main.py".to_string()];
    let ignore = vec![
        "PnFMods/Skipped/Main.py".to_string(),
        "installed_mods.xml".to_string(),
    ];
    let report = migration_execute_core(&game.to_string_lossy(), "1", &keep, &ignore).unwrap();
    assert_eq!(report.moved_files, 1, "{report:?}");
    assert_eq!(report.skipped_files, 1, "{report:?}");
    assert_eq!(report.ignored_files, 1, "{report:?}");
    assert_eq!(
        fs::read(old.join("PnFMods/Skipped/Main.py")).unwrap(),
        b"untouched"
    );
    assert!(!old.join("installed_mods.xml").exists());
    assert_eq!(fs::read(cur.join("PnFMods/Kept/Main.py")).unwrap(), b"x");

    // The stale tree survives its ignored residents.
    assert!(old.join("PnFMods/Skipped").is_dir());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn repoint_and_uninstall_respect_install_identity() {
    // Two game installs share the ledger AND the bin version. Migrating
    // or uninstalling through one root must never touch the other's
    // records.
    let tmp = std::env::temp_dir().join("wowsp_identity");
    let _ = fs::remove_dir_all(&tmp);
    let a = tmp.join("gameA");
    let b = tmp.join("gameB");
    touch(&a.join("bin/1/res_mods/PnFMods/A/Main.py"));
    touch(&a.join("bin/2/res_mods/x.xml"));
    touch(&b.join("bin/1/res_mods/gui/b.png"));
    let mk = |root: &Path, bin: &str, files: &[&str]| ModInstallRecord {
        id: "m".into(),
        name: "M".into(),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: bin.into(),
        installed_at: String::new(),
        files: files.iter().map(|f| f.to_string()).collect(),
        restore_dir: None,
        game_root: root.to_string_lossy().into_owned(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    };
    let mut installs = vec![
        mk(&a, "1", &["PnFMods/A/Main.py"]),
        mk(&b, "1", &["gui/b.png"]),
    ];

    // Migrating A's stranded bin re-points only A's record.
    assert!(repoint_records(
        &mut installs,
        "1",
        "2",
        &a.to_string_lossy()
    ));
    assert_eq!(installs[0].bin_version, "2");
    assert_eq!(installs[1].bin_version, "1", "foreign record untouched");

    // Uninstalling "m" through B removes only B's record.
    let mut ledger = crate::commands::mod_catalog::Ledger { installs };
    // A root with no matching record errors instead of touching the
    // other install's record (the rewind precondition must agree).
    assert!(
        crate::commands::mod_catalog::uninstall_from_ledger(
            &mut ledger.installs,
            "m",
            &tmp.join("gameC").to_string_lossy(),
        )
        .is_err()
    );
    let report = crate::commands::mod_catalog::uninstall_from_ledger(
        &mut ledger.installs,
        "m",
        &b.to_string_lossy(),
    )
    .unwrap();
    assert_eq!(report.removed_files, 1);
    assert!(!b.join("bin/1/res_mods/gui/b.png").exists());
    assert_eq!(ledger.installs.len(), 1, "A's record survives");
    assert!(a.join("bin/2/res_mods/x.xml").is_file());

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn migrate_rejects_current_version_and_unknown_bins() {
    let tmp = std::env::temp_dir().join("wowsp_stale_migrate_err");
    let _ = fs::remove_dir_all(&tmp);
    touch(&tmp.join("bin/1/res_mods/x.xml"));
    let root = tmp.to_string_lossy().into_owned();
    let err = migrate_stale_bin_core(&root, "1").unwrap_err();
    assert!(err.to_string().contains("current version"), "{err}");
    // A version newer than (or equal to) the latest is rejected by the
    // numeric guard before any disk lookup.
    let err = migrate_stale_bin_core(&root, "2").unwrap_err();
    assert!(err.to_string().contains("current version"), "{err}");
    let err = migrate_stale_bin_core(&root, "notaversion").unwrap_err();
    assert!(err.to_string().contains("not a numeric"), "{err}");
    // A leading-zero spelling of the current version must be rejected
    // numerically, not just by string equality.
    fs::create_dir_all(tmp.join("bin/01/res_mods/stray")).unwrap();
    fs::write(tmp.join("bin/01/res_mods/stray/x.xml"), b"x").unwrap();
    let err = migrate_stale_bin_core(&root, "01").unwrap_err();
    assert!(err.to_string().contains("current version"), "{err}");
    assert!(tmp.join("bin/01/res_mods/stray/x.xml").is_file());
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn conflict_warnings_flag_overlapping_records() {
    let mk = |id: &str, name: &str, files: &[&str]| ModInstallRecord {
        id: id.into(),
        name: name.into(),
        version: String::new(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: files.iter().map(|f| f.to_string()).collect(),
        restore_dir: None,
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    };
    let installs = [
        mk("a", "ModA", &["gui/a.png", "gui/b.png"]),
        mk("b", "ModB", &["content/x.dds"]),
        mk("stale", "Stale", &["gui/a.png"]),
    ];
    let mut stale = installs[2].clone();
    stale.bin_version = "0".into();
    let list = vec![installs[0].clone(), installs[1].clone(), stale];
    let warnings = conflict_warnings(
        &["gui/a.png".to_string(), "gui/c.png".to_string()],
        &list,
        "self",
        "1",
        "D:/Games/WoWs",
    );
    // Only same-bin, other-id records with actual overlap speak up.
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].contains("ModA"), "{warnings:?}");
    assert!(warnings[0].contains("1 file"), "{warnings:?}");
}

#[test]
fn local_record_describes_local_install() {
    let applied = PlanApply {
        report: InstallReport {
            name: "Mod".into(),
            bin_version: "1".into(),
            wrote_files: 2,
            warnings: Vec::new(),
            conflicts: Vec::new(),
            mirrored_bins: Vec::new(),
            skipped: None,
            skipped_kind: None,
            pruned_files: 0,
        },
        written: vec!["gui/a.png".into(), "ime_config.xml".into()],
        restore_dir: Some(PathBuf::from("R")),
        hashes: None,
        snapshot_hashes: None,
    };
    let plan = PackagePlan {
        kind: ModKind::Gui,
        name: "Mod".into(),
        detail: None,
        entries: Vec::new(),
        warnings: Vec::new(),
        texture_analysis: None,
    };
    let record = local_record(&applied, &plan, "D:/Games/WoWs", "local");
    assert!(record.id.starts_with("local-"), "{}", record.id);
    assert_eq!(record.source, "local");
    assert_eq!(record.category, "local");
    assert_eq!(record.bin_version, "1");
    assert_eq!(record.files, applied.written);
    assert_eq!(record.restore_dir.as_deref(), Some("R"));
    assert_eq!(record.game_root, "D:/Games/WoWs");
}

// ── Real-world sample harness ───────────────────────────────────────────
// Run against a local mod collection (skipped in CI):
//   WOWSP_SAMPLES_DIR="D:\绿色软件\游戏工具\WOWS" cargo test -p wowsp_tauri
//   -- --ignored --nocapture mod_hub_real
//
// `classify` sweep is read-only; the install leg writes only under %TEMP%.

/// Read-only dump of the scan against a real game install — anchors the
/// manifest grouping on what Aslain actually writes (skipped in CI):
///   WOWSP_GAME_ROOT="D:\...\World of Warships" cargo test -p wowsp_tauri
///   -- --ignored --nocapture mod_hub_real_game_scan
#[test]
#[ignore]
fn mod_hub_real_game_scan() {
    let root = std::env::var("WOWSP_GAME_ROOT").expect("set WOWSP_GAME_ROOT");
    let res_mods = scan_root(&root).expect("scan root");
    for m in classify_installed_root(&res_mods, None) {
        println!(
            "{:?} {:?} v={:?} disabled={} paths={:?}",
            m.kind, m.name, m.version, m.disabled, m.paths
        );
    }
}

/// Every top-level entry of the samples dir must classify cleanly: dirs
/// produce a typed plan, archives hit the structured unpack hint.
#[test]
#[ignore]
fn mod_hub_real_samples_classify() {
    let dir = std::env::var("WOWSP_SAMPLES_DIR").expect("set WOWSP_SAMPLES_DIR");
    // The picker grant is the command contract; the samples harness grants
    // each path it probes the way the native dialog would.
    let _grant_guard = super::pick_source::grant_test_lock();
    let mut seen = 0;
    for ent in fs::read_dir(&dir).unwrap().flatten() {
        let path = ent.path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if name == "desktop.ini" {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        // Shortcuts/readmes/etc. are not packages — only archives must
        // classify through the structured unpack hint.
        if path.is_file() && !lower.ends_with(".zip") && !lower.ends_with(".7z") {
            println!("{name}: SKIP (not a package)");
            continue;
        }
        let path_string = path.to_string_lossy().into_owned();
        // Manual harness: a failed grant surfaces through the classify
        // error below, so the Result itself is deliberately dropped.
        let _ = super::pick_source::grant_source_path(&path_string);
        match classify_path(&path_string) {
            Ok(plan) => {
                println!(
                    "{name}: {:?} \"{}\" detail={:?} entries={} warnings={:?}",
                    plan.kind,
                    plan.name,
                    plan.detail,
                    plan.entries.len(),
                    plan.warnings
                );
                assert!(!plan.entries.is_empty(), "{name}: empty plan");
            },
            Err(err) => {
                // Archives must always hit the structured unpack hint.
                // Non-package payloads (SDK/tutorial trees, standalone
                // tools, raw asset dumps, wrapper dirs of zips) fail with
                // "no recognizable structure" by design — log them, don't
                // treat as harness failures.
                if err.to_string() == UNSUPPORTED_ARCHIVE {
                    assert!(lower.ends_with(".zip") || lower.ends_with(".7z"));
                    println!("{name}: ARCHIVE (needs M10.2 unpack)");
                } else {
                    assert!(err.to_string().contains("no recognizable"), "{name}: {err}");
                    println!("{name}: NOT-A-PACKAGE (rejected by design)");
                }
            },
        }
        seen += 1;
    }
    assert!(seen >= 15, "expected the full sample set, got {seen}");
}

/// Install three representative real packs into a throwaway sandbox game
/// and verify the written tree: bare-voice wrapping, banks passthrough and
/// PnF loader-marker creation.
#[test]
#[ignore]
fn mod_hub_real_samples_install_sandbox() {
    let dir = PathBuf::from(std::env::var("WOWSP_SAMPLES_DIR").expect("set WOWSP_SAMPLES_DIR"));
    let game = std::env::temp_dir().join("wowsp_realsample_game");
    let _ = fs::remove_dir_all(&game);
    fs::create_dir_all(game.join("bin/12668706")).unwrap();
    let _rr = test_restore_root_in(&game.join("rr"));

    // 1. ime_config.xml (config-patch, folder layout).
    let ime = find_dir(&dir, "输入法").expect("ime sample");
    let plan = classify_package(&ime).unwrap();
    let report = install_plan(
        Path::new(ime.to_string_lossy().as_ref()),
        &game.to_string_lossy(),
        &plan,
    )
    .map(|applied| applied.report)
    .unwrap();
    assert!(report.wrote_files >= 1);
    assert!(game.join("bin/12668706/res_mods/ime_config.xml").is_file());

    // 2. Miyako_soundmod — standard banks pack.
    let miyako = find_dir(&dir, "Miyako_soundmod").expect("banks sample");
    let plan = classify_package(&miyako).unwrap();
    assert_eq!(plan.kind, ModKind::Voice);
    let report = install_plan(
        Path::new(miyako.to_string_lossy().as_ref()),
        &game.to_string_lossy(),
        &plan,
    )
    .map(|applied| applied.report)
    .unwrap();
    assert!(
        report.wrote_files > 90,
        "banks pack copied {} files",
        report.wrote_files
    );
    assert!(
        game.join("bin/12668706/res_mods/banks/mods/Miyako/mod.xml")
            .is_file()
    );

    // 3. 莫斯科日奈换色版 — PnF skin with its own loader, nested one level.
    let hina = find_dir(&dir, "莫斯科日奈换色版").expect("pnf sample");
    let pnf_root = find_dir_within(&hina, "PnFModsLoader.py")
        .or_else(|| Some(hina.clone()))
        .unwrap();
    let plan = classify_package(&pnf_root).unwrap();
    assert_eq!(plan.kind, ModKind::Skin);
    let report = install_plan(
        Path::new(pnf_root.to_string_lossy().as_ref()),
        &game.to_string_lossy(),
        &plan,
    )
    .map(|applied| applied.report)
    .unwrap();
    assert!(
        report.wrote_files > 100,
        "pnf pack copied {} files",
        report.wrote_files
    );
    assert!(
        game.join("bin/12668706/res_mods/PnFMods/Hina_Moskva/Main.py")
            .is_file()
    );
    assert!(
        game.join("bin/12668706/res_mods/PnFModsLoader.py")
            .is_file()
    );
    assert!(
        game.join("bin/12668706/res_mods/content/gameplay").is_dir(),
        "texture overrides copied alongside"
    );

    fs::remove_dir_all(&game).ok();
}

fn find_dir(root: &Path, needle: &str) -> Option<PathBuf> {
    fs::read_dir(root)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().contains(needle))
                .unwrap_or(false)
        })
}

/// Peel single-wrapper layers until the PNF payload is exposed.
fn find_dir_within(root: &Path, marker: &str) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if dir.join(marker).is_file() {
            return Some(dir);
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            if e.path().is_dir() {
                stack.push(e.path());
            }
        }
    }
    None
}

/// Realistic Aslain-installed layout, end to end: the modpack's manifest
/// rows + its CamelCase PnFMods trees + a voice bank + an orphan gui
/// fragment. Recognition must see EVERY row (foreign section), pair the
/// rows the catalog knows (identity), and the installed-list classification
/// must anchor on the manifest rows (their names, not raw directory names).
/// Modhub review L-4: the ModStation SERVICE directories (its ADS
/// telemetry component and the station's own folder) live in the same
/// `bin/<ver>/mods` tree as real mods — they are not mod units, must
/// never classify, and a stale ledger key recorded by a pre-denylist
/// scan must never resolve them for takeover/uninstall.
#[test]
fn modstation_service_dirs_are_not_foreign_units() {
    let tmp = std::env::temp_dir().join("wowsp_modstation_service_dirs");
    let _ = std::fs::remove_dir_all(&tmp);
    let res_mods = tmp.join("bin/1/res_mods");
    let station_mods = tmp.join("bin/1/mods");
    std::fs::create_dir_all(&res_mods).unwrap();
    for dir in ["ADS", "ModStation", "SomeStationMod"] {
        std::fs::create_dir_all(station_mods.join(dir)).unwrap();
    }
    let foreign = super::foreign::scan_foreign(&res_mods, &station_mods, None);
    let station = &foreign["modstation"];
    assert_eq!(
        station.len(),
        1,
        "only the real mod classifies: {station:?}"
    );
    assert!(
        station.contains_key("somestationmod"),
        "the real mod's slug keys the unit: {station:?}"
    );
    assert!(
        super::foreign::modstation_dir_for_key(&station_mods, "ads").is_none(),
        "a stale ledger key must never resolve the station's service dir"
    );
    assert!(super::foreign::modstation_dir_for_key(&station_mods, "modstation").is_none());
    assert!(super::foreign::modstation_dir_for_key(&station_mods, "somestationmod").is_some());
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn realistic_aslain_layout_recognizes_and_pairs_end_to_end() {
    use wowsp_tauri_shared::{CatalogEntry, CatalogIndex, CatalogPackage};

    let tmp = std::env::temp_dir().join("wowsp_aslain_e2e");
    let _ = std::fs::remove_dir_all(&tmp);
    let res_mods = tmp.join("bin/1/res_mods");
    for dir in [
        "PnFMods/AdjustableMarkers",
        "PnFMods/ShotTimer",
        "PnFMods/TeamPanelTTaro",
        "gui/unbound2/SomeMod",
        "banks/mods/Hoshino",
    ] {
        std::fs::create_dir_all(res_mods.join(dir)).unwrap();
    }
    std::fs::write(res_mods.join("PnFMods/AdjustableMarkers/Main.py"), b"").unwrap();
    std::fs::write(res_mods.join("PnFMods/ShotTimer/Main.py"), b"").unwrap();
    std::fs::write(res_mods.join("PnFMods/TeamPanelTTaro/Main.py"), b"").unwrap();
    std::fs::write(res_mods.join("gui/unbound2/SomeMod/view.xml"), b"<x/>").unwrap();
    std::fs::write(res_mods.join("banks/mods/Hoshino/mod.xml"), b"<voice/>").unwrap();
    std::fs::write(res_mods.join("PnFModsLoader.py"), b"").unwrap();
    // The modpack's own ledger — row names ARE the install directory names
    // (CamelCase), plus a voice pack row with no matching tree here.
    std::fs::write(
        res_mods.join("installed_mods.xml"),
        "<data>\
         <mod name=\"AdjustableMarkers\" version=\"15.7.0\" installer=\"aslain\"/>\
         <mod name=\"ShotTimer\" version=\"15.7.0\" installer=\"aslain\"/>\
         <mod name=\"TeamPanelTTaro\" installer=\"aslain\"/>\
         <mod name=\"HoshinoVoice\" installer=\"aslain\"/>\
         </data>",
    )
    .unwrap();

    let cat = |id: &str, en: &str| CatalogEntry {
        id: id.into(),
        category: "battle".into(),
        discussion: Some(1),
        version: "1".into(),
        game: "*".into(),
        bundled: false,
        delisted: false,
        presets: Vec::new(),
        tags: Vec::new(),
        title: format!("[Mod] {en} {id} 1"),
        name_zh: String::new(),
        name_en: en.into(),
        description: String::new(),
        authors: Vec::new(),
        i18n: std::collections::HashMap::new(),
        aliases: Vec::new(),
        servers: Vec::new(),
        preview: None,
        preview_video: None,
        supersedes: None,
        packages: vec![CatalogPackage {
            url: "https://x/a.zip".into(),
            sha256: String::new(),
            size: 1,
            name: "a.zip".into(),
        }],
    };
    let catalog = CatalogIndex {
        source_version: String::new(),
        game_version: String::new(),
        fetched_at: String::new(),
        source_sha256: String::new(),
        mods: vec![
            cat("battle.marker.adjustable", "Adjustable Markers"),
            cat("battle.timer.shot", "Shot Timer"),
            cat("battle.panel.ttaro", "Team Panels by TTaro"),
        ],
    };

    // ── Recognition: every manifest row lands in [foreign.aslain.*] with
    //    the right pairing (CamelCase dir name normalizes onto the catalog's
    //    spaced display name); the catalog-unknown voice row stays unpaired.
    let foreign = super::foreign::scan_foreign(&res_mods, &tmp.join("bin/1/mods"), Some(&catalog));
    let aslain = &foreign["aslain"];
    assert_eq!(aslain.len(), 4, "every row recognized: {aslain:?}");
    assert_eq!(
        aslain["adjustablemarkers"].identity.as_deref(),
        Some("battle.marker.adjustable")
    );
    assert_eq!(
        aslain["shottimer"].identity.as_deref(),
        Some("battle.timer.shot")
    );
    // "TeamPanelTTaro" vs "Team Panels by TTaro": exact and containment
    // both miss, but the similarity tier (stopword-stripped, 12/15 shared
    // bigrams) pairs them — the whole point of pairing v2.
    assert_eq!(
        aslain["teampanelttaro"].identity.as_deref(),
        Some("battle.panel.ttaro")
    );
    assert_eq!(aslain["hoshinovoice"].identity, None);
    assert!(foreign["modstation"].is_empty());
    assert_eq!(aslain["shottimer"].version.as_deref(), Some("15.7.0"));

    // ── Classification: the installed list anchors on the manifest rows
    //    (row names, file order), trees hang under them; the orphan gui
    //    fragment stays its own (unanchored) group instead of vanishing.
    let units = classify_installed_root(&res_mods, None);
    let names: Vec<&str> = units.iter().map(|u| u.name.as_str()).collect();
    // Final ordering groups by kind then name (the list's stable display
    // order) — the ANCHORING contract is that every manifest row appears
    // under its own row name, not as raw directory groups.
    for row in [
        "AdjustableMarkers",
        "ShotTimer",
        "TeamPanelTTaro",
        "HoshinoVoice",
    ] {
        assert!(names.contains(&row), "row {row} anchored: {names:?}");
    }
    let adjustable = units
        .iter()
        .find(|u| u.name == "AdjustableMarkers")
        .unwrap();
    assert!(
        adjustable
            .paths
            .iter()
            .any(|p| p.starts_with("PnFMods/AdjustableMarkers")),
        "tree anchored under its row: {:?}",
        adjustable.paths
    );
    // The orphan unbound view stays its own Gui group (real layout:
    // unbound2/<Mod>/ directories are the battle-view mod units).
    let orphan = units
        .iter()
        .find(|u| u.paths.iter().any(|p| p.starts_with("gui/unbound2")))
        .expect("orphan gui group kept");
    assert_eq!(orphan.name, "SomeMod");

    std::fs::remove_dir_all(&tmp).ok();
}

// ── pre-release mirror fan-out ─────────────────────────────────────────────

/// A pinned game fixture: `bin/1` live (idx + res_mods), `bin/2` a complete
/// pre-release twin (idx), the preferences.xml pin naming 1.
fn preload_game_fixture(tag: &str) -> PathBuf {
    let game = std::env::temp_dir().join(tag);
    let _ = fs::remove_dir_all(&game);
    fs::create_dir_all(game.join("bin/1/idx")).unwrap();
    fs::create_dir_all(game.join("bin/1/res_mods")).unwrap();
    fs::create_dir_all(game.join("bin/2/idx")).unwrap();
    fs::write(
        game.join("preferences.xml"),
        "<root><last_server_version> 15,8,0,1 </last_server_version></root>",
    )
    .unwrap();
    game
}

/// An install lands in the live bin AND the pre-release twin — same bytes,
/// and PnF content brings the twin its loader marker.
#[test]
fn install_copies_written_files_into_preload_bins() {
    let pkg = std::env::temp_dir().join("wowsp_mirror_pkg");
    let _ = fs::remove_dir_all(&pkg);
    fs::create_dir_all(pkg.join("PnFMods/Skin")).unwrap();
    fs::write(pkg.join("PnFMods/Skin/Main.py"), b"skin").unwrap();
    let game = preload_game_fixture("wowsp_mirror_install");
    let _rr = test_restore_root_in(&game.join("rr"));

    let plan = PackagePlan {
        kind: ModKind::Skin,
        name: "Skin".into(),
        detail: None,
        entries: vec![PackagePlanEntry {
            from_rel: "PnFMods/Skin".into(),
            to_rel: "PnFMods/Skin".into(),
        }],
        warnings: Vec::new(),
        texture_analysis: None,
    };
    let applied = install_plan(&pkg, &game.to_string_lossy(), &plan).unwrap();
    assert!(
        applied
            .written
            .contains(&"PnFMods/Skin/Main.py".to_string())
    );

    let live = game.join("bin/1/res_mods");
    let twin = game.join("bin/2/res_mods");
    assert_eq!(
        fs::read(live.join("PnFMods/Skin/Main.py")).unwrap(),
        b"skin"
    );
    assert_eq!(
        fs::read(twin.join("PnFMods/Skin/Main.py")).unwrap(),
        b"skin",
        "twin must hold the same copy the live bin runs"
    );
    assert_eq!(fs::read(twin.join("PnFModsLoader.py")).unwrap(), b"");
    // The report tells the UI which pre-release builds got the files.
    assert_eq!(applied.report.mirrored_bins, vec!["2".to_string()]);

    // Without a pin "future" is undefined — the mirror set empties and the
    // next install only writes whichever bin the fallback picks.
    fs::remove_file(game.join("preferences.xml")).unwrap();
    assert!(
        super::preload_mirror::preload_res_mods(&game.to_string_lossy()).is_empty(),
        "no pin ⇒ no twins to mirror into"
    );

    fs::remove_dir_all(&pkg).ok();
    fs::remove_dir_all(&game).ok();
}

/// Toggles ride along: a mod disabled before the switch stays disabled in
/// the twin, and the loader marker survives removals (tree-shared).
#[test]
fn toggle_state_mirrors_to_preload_bins() {
    let game = preload_game_fixture("wowsp_mirror_toggle");
    let live = game.join("bin/1/res_mods");
    let twin = game.join("bin/2/res_mods");
    touch(&live.join("PnFMods/Skin/Main.py"));
    touch(&twin.join("PnFMods/Skin/Main.py"));
    touch(&live.join("PnFModsLoader.py"));
    touch(&twin.join("PnFModsLoader.py"));
    let paths = vec!["PnFMods/Skin".to_string()];

    // The real toggle flow: live rename first, then the twin fan-out.
    super::unit_ops::set_paths_state(&live, &paths, false).unwrap();
    super::preload_mirror::mirror_set_state(&game.to_string_lossy(), &paths, false);
    assert!(live.join("PnFMods/Skin/Main.py.bak").is_file());
    assert!(twin.join("PnFMods/Skin/Main.py.bak").is_file());

    super::unit_ops::set_paths_state(&live, &paths, true).unwrap();
    super::preload_mirror::mirror_set_state(&game.to_string_lossy(), &paths, true);
    assert!(live.join("PnFMods/Skin/Main.py").is_file());
    assert!(twin.join("PnFMods/Skin/Main.py").is_file());

    // Removal takes files and twins but never the shared marker.
    super::preload_mirror::mirror_removed(
        &game.to_string_lossy(),
        &["PnFMods/Skin/Main.py".to_string()],
    );
    assert!(!twin.join("PnFMods/Skin/Main.py").exists());
    assert!(twin.join("PnFModsLoader.py").is_file());

    fs::remove_dir_all(&game).ok();
}

/// Unit uninstall cleans the twin copies (and prunes the emptied parents).
#[test]
fn unit_uninstall_removes_preload_copies() {
    let game = preload_game_fixture("wowsp_mirror_unitrm");
    let live = game.join("bin/1/res_mods");
    let twin = game.join("bin/2/res_mods");
    touch(&live.join("PnFMods/Skin/Main.py"));
    touch(&twin.join("PnFMods/Skin/Main.py"));
    let unit = classify_installed_root(&live, None)
        .into_iter()
        .find(|u| u.rel_path == "PnFMods/Skin")
        .expect("unit classified");

    let mut installs = Vec::new();
    uninstall_unit_core(&game.to_string_lossy(), &live, &unit, &mut installs).unwrap();
    assert!(!live.join("PnFMods/Skin").exists());
    assert!(!twin.join("PnFMods/Skin").exists(), "twin copy must go too");

    fs::remove_dir_all(&game).ok();
}

/// (P1 h) Unit uninstall of the shared component tree itself: the
/// per-component `shared.*` record is fully covered by the unit and
/// takes the full uninstall path — dropped from the ledger, its restore
/// skipped where a surviving consumer (the pack's shared_roots edge)
/// keeps the tree claimed, exactly the protected semantics a legacy
/// record with inlined shared files gets today. The DEPENDENT pack
/// record survives: its private files live outside the unit.
#[test]
fn unit_uninstall_of_a_shared_component_tree_is_coherent() {
    let tmp = std::env::temp_dir().join("wowsp_shared_unit_uninstall");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let rm = game.join("bin/1/res_mods");
    fs::create_dir_all(rm.join("PnFMods/TTaroModUtils")).unwrap();
    fs::write(
        rm.join("PnFMods/TTaroModUtils/SchemaScanner.py"),
        b"gen bytes",
    )
    .unwrap();
    touch(&rm.join("PnFMods/TTaroModUtils/Main.py"));
    touch(&rm.join("gui/dependent.png"));
    // The component record's generation layer (the pre-first-install
    // bytes it would restore on a last-consumer uninstall).
    let restore = tmp.join("restore-shared");
    fs::create_dir_all(restore.join("PnFMods/TTaroModUtils")).unwrap();
    fs::write(
        restore.join("PnFMods/TTaroModUtils/SchemaScanner.py"),
        b"vanilla bytes",
    )
    .unwrap();
    let game_root = game.to_string_lossy().into_owned();
    let mut installs = vec![
        ModInstallRecord {
            id: "dependent".into(),
            name: "Dependent".into(),
            version: "1.0".into(),
            category: "battle".into(),
            source: "mod-hub".into(),
            discussion: None,
            preset: None,
            bin_version: "1".into(),
            installed_at: String::new(),
            files: vec!["gui/dependent.png".into()],
            restore_dir: None,
            game_root: game_root.clone(),
            hashes: None,
            snapshot_hashes: None,
            shared_roots: vec!["pnfmods/ttaromodutils/".into()],
        },
        ModInstallRecord {
            id: "shared.pnfmods.ttaromodutils".into(),
            name: "Shared TTaro runtime (TTaroModUtils)".into(),
            version: "1.0".into(),
            category: "shared".into(),
            source: "mod-hub".into(),
            discussion: None,
            preset: None,
            bin_version: "1".into(),
            installed_at: String::new(),
            files: vec![
                "PnFMods/TTaroModUtils/Main.py".into(),
                "PnFMods/TTaroModUtils/SchemaScanner.py".into(),
            ],
            restore_dir: Some(restore.to_string_lossy().into_owned()),
            game_root: game_root.clone(),
            hashes: None,
            snapshot_hashes: None,
            shared_roots: Vec::new(),
        },
    ];

    let unit = classify_installed_root(&rm, None)
        .into_iter()
        .find(|u| u.rel_path == "PnFMods/TTaroModUtils")
        .expect("the component tree classifies as a unit");
    uninstall_unit_core(&game_root, &rm, &unit, &mut installs).unwrap();

    // The component record is gone (its files were unit-covered); the
    // dependent pack record survives with its private file.
    assert!(
        !installs
            .iter()
            .any(|r| r.id == "shared.pnfmods.ttaromodutils")
    );
    let dependent = installs.iter().find(|r| r.id == "dependent").unwrap();
    assert_eq!(dependent.files, vec!["gui/dependent.png".to_string()]);
    assert!(rm.join("gui/dependent.png").is_file());
    // The unit removal took the tree; the surviving consumer keeps the
    // component claimed, so the generation layer is NOT restored over
    // the user's explicit removal (the same protected semantics a
    // legacy inlined dependent gets today).
    assert!(!rm.join("PnFMods/TTaroModUtils/SchemaScanner.py").exists());
    assert!(!rm.join("PnFMods/TTaroModUtils/Main.py").exists());
    fs::remove_dir_all(&tmp).ok();
}

/// Ledger uninstall (mod list / reinstall rewind) mirrors the removal.
#[test]
fn ledger_uninstall_removes_preload_copies() {
    let game = preload_game_fixture("wowsp_mirror_ledgerrm");
    let live = game.join("bin/1/res_mods");
    let twin = game.join("bin/2/res_mods");
    touch(&live.join("gui/mod.png"));
    touch(&twin.join("gui/mod.png"));
    let mut installs = vec![ModInstallRecord {
        id: "m".into(),
        name: "M".into(),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: vec!["gui/mod.png".into()],
        restore_dir: None,
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    }];

    crate::commands::mod_catalog::uninstall_from_ledger(
        &mut installs,
        "m",
        &game.to_string_lossy(),
    )
    .unwrap();
    assert!(installs.is_empty());
    assert!(!live.join("gui/mod.png").exists());
    assert!(!twin.join("gui/mod.png").exists());

    fs::remove_dir_all(&game).ok();
}

/// The one-click migration fans its moved files out to the twin as well,
/// loader marker included.
#[test]
fn migration_moves_files_into_live_and_preload_bins() {
    let game = std::env::temp_dir().join("wowsp_mirror_migrate");
    let _ = fs::remove_dir_all(&game);
    fs::create_dir_all(game.join("bin/1/res_mods/PnFMods/Skin")).unwrap();
    touch(&game.join("bin/1/res_mods/PnFMods/Skin/Main.py"));
    fs::create_dir_all(game.join("bin/2/idx")).unwrap();
    fs::create_dir_all(game.join("bin/2/res_mods")).unwrap();
    fs::create_dir_all(game.join("bin/3/idx")).unwrap();
    fs::write(
        game.join("preferences.xml"),
        "<root><last_server_version> 15,8,0,2 </last_server_version></root>",
    )
    .unwrap();

    migrate_stale_bin_core(&game.to_string_lossy(), "1").unwrap();
    assert!(game.join("bin/2/res_mods/PnFMods/Skin/Main.py").is_file());
    let twin = game.join("bin/3/res_mods");
    assert!(twin.join("PnFMods/Skin/Main.py").is_file());
    assert_eq!(fs::read(twin.join("PnFModsLoader.py")).unwrap(), b"");

    fs::remove_dir_all(&game).ok();
}

/// Live-tree manifest ops sync the twin's wowsp.toml wholesale; a stale
/// bin's op never overwrites what the twins carry.
#[test]
fn live_manifest_ops_sync_to_preload_twins() {
    let game = preload_game_fixture("wowsp_mirror_manifest");
    let live = game.join("bin/1/res_mods");
    let twin = game.join("bin/2/res_mods");
    super::manifest::hub_apply(super::manifest::ManifestOp::UpsertManaged {
        res_mods: live.clone(),
        id: "battle.marker.m".into(),
        entry: super::manifest::ManagedEntry {
            name: "M".into(),
            version: "1".into(),
            category: "battle".into(),
            source: "mod-hub".into(),
            preset: None,
            enabled: true,
            installed_at: "2026-10-06T00:00:00Z".into(),
        },
    });
    assert_eq!(
        fs::read_to_string(twin.join("wowsp.toml")).unwrap(),
        fs::read_to_string(live.join("wowsp.toml")).unwrap(),
        "twin manifest must be a wholesale copy of the live one"
    );

    // A stale bin's op must not leak into the twins.
    fs::create_dir_all(game.join("bin/0/res_mods")).unwrap();
    super::manifest::hub_apply(super::manifest::ManifestOp::UpsertManaged {
        res_mods: game.join("bin/0/res_mods"),
        id: "battle.marker.OLD".into(),
        entry: super::manifest::ManagedEntry {
            name: "Old".into(),
            version: "1".into(),
            category: "battle".into(),
            source: "mod-hub".into(),
            preset: None,
            enabled: true,
            installed_at: "2026-10-06T00:00:00Z".into(),
        },
    });
    let twin_body = fs::read_to_string(twin.join("wowsp.toml")).unwrap();
    assert!(!twin_body.contains("battle.marker.OLD"), "{twin_body}");

    fs::remove_dir_all(&game).ok();
}

/// The wizard path mirrors its kept files into the twin like the blind
/// migration does.
#[test]
fn wizard_migration_mirrors_kept_files_into_preload_bins() {
    let game = std::env::temp_dir().join("wowsp_mirror_wizard");
    let _ = fs::remove_dir_all(&game);
    touch(&game.join("bin/1/res_mods/gui/a.png"));
    fs::create_dir_all(game.join("bin/2/idx")).unwrap();
    fs::create_dir_all(game.join("bin/2/res_mods")).unwrap();
    fs::create_dir_all(game.join("bin/3/idx")).unwrap();
    fs::write(
        game.join("preferences.xml"),
        "<root><last_server_version> 15,8,0,2 </last_server_version></root>",
    )
    .unwrap();

    let plan = migration_plan_core(&game.to_string_lossy(), "1").unwrap();
    assert!(plan.decide.iter().any(|f| f.path == "gui/a.png"));
    let keep = vec!["gui/a.png".to_string()];
    let report = migration_execute_core(&game.to_string_lossy(), "1", &keep, &[]).unwrap();
    assert_eq!(report.moved_files, 1, "{report:?}");
    assert!(game.join("bin/2/res_mods/gui/a.png").is_file());
    assert!(
        game.join("bin/3/res_mods/gui/a.png").is_file(),
        "wizard keeps must reach the twin"
    );

    fs::remove_dir_all(&game).ok();
}

/// After the pin flipped, uninstalling through a STILL-OLD record must also
/// clear the mirrored copies in the bin the client now loads — sparing
/// paths another live-bin record claims.
#[test]
fn stale_record_uninstall_clears_live_bin_copies() {
    let game = std::env::temp_dir().join("wowsp_mirror_stale_recm");
    let _ = fs::remove_dir_all(&game);
    // Old bin (record's home) + the post-flip live bin carrying the
    // mirrored copies.
    touch(&game.join("bin/1/idx/.keep"));
    touch(&game.join("bin/1/res_mods/gui/mod.png"));
    touch(&game.join("bin/2/idx/.keep"));
    touch(&game.join("bin/2/res_mods/gui/mod.png"));
    touch(&game.join("bin/2/res_mods/gui/shared.png"));
    fs::write(
        game.join("preferences.xml"),
        "<root><last_server_version> 15,8,0,2 </last_server_version></root>",
    )
    .unwrap();
    let mk = |id: &str, bin: &str, files: Vec<&str>| ModInstallRecord {
        id: id.into(),
        name: id.into(),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: bin.into(),
        installed_at: String::new(),
        files: files.into_iter().map(Into::into).collect(),
        restore_dir: None,
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    };
    let mut installs = vec![
        mk("m", "1", vec!["gui/mod.png", "gui/shared.png"]),
        mk("n", "2", vec!["gui/shared.png"]),
    ];

    crate::commands::mod_catalog::uninstall_from_ledger(
        &mut installs,
        "m",
        &game.to_string_lossy(),
    )
    .unwrap();
    assert!(!game.join("bin/1/res_mods/gui/mod.png").exists());
    assert!(
        !game.join("bin/2/res_mods/gui/mod.png").exists(),
        "the mirrored copy in the bin the client now loads must go too"
    );
    assert!(
        game.join("bin/2/res_mods/gui/shared.png").is_file(),
        "a path the live-bin record claims is not ours to remove"
    );
    // Record n survives untouched.
    assert_eq!(installs.len(), 1);
    assert_eq!(installs[0].id, "n");

    fs::remove_dir_all(&game).ok();
}

/// The live manifest removing itself (last row gone) takes the twin copies
/// with it — no phantom rows describing files that are no longer there.
#[test]
fn manifest_self_delete_propagates_to_preload_twins() {
    let game = preload_game_fixture("wowsp_mirror_mdel");
    let live = game.join("bin/1/res_mods");
    let twin = game.join("bin/2/res_mods");
    let entry = super::manifest::ManagedEntry {
        name: "M".into(),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        preset: None,
        enabled: true,
        installed_at: "2026-10-06T00:00:00Z".into(),
    };
    super::manifest::hub_apply(super::manifest::ManifestOp::UpsertManaged {
        res_mods: live.clone(),
        id: "battle.marker.solo".into(),
        entry,
    });
    assert!(twin.join("wowsp.toml").is_file());

    super::manifest::hub_apply(super::manifest::ManifestOp::RemoveManaged {
        res_mods: live.clone(),
        id: "battle.marker.solo".into(),
    });
    assert!(
        !live.join("wowsp.toml").exists(),
        "fixture premise: the manifest self-deleted on the live tree"
    );
    assert!(
        !twin.join("wowsp.toml").exists(),
        "the twin copy must not outlive the live manifest"
    );

    fs::remove_dir_all(&game).ok();
}

/// The takeover half of "register & reinstall": installing a catalog
/// entry over an Aslain-installed copy cuts the pack's manifest rows the
/// SCAN pairing assigns to that entry — the reverse stopword direction
/// included — and ONLY those. A sibling row that best-matches a DIFFERENT
/// catalog entry survives, however loosely it clears this entry's tiers.
#[test]
fn register_over_foreign_cuts_only_paired_manifest_rows() {
    use wowsp_tauri_shared::{CatalogEntry, CatalogIndex, CatalogPackage};

    let tmp = std::env::temp_dir().join("wowsp_register_takeover");
    let _ = std::fs::remove_dir_all(&tmp);
    let res_mods = tmp.join("bin/1/res_mods");
    std::fs::create_dir_all(&res_mods).unwrap();
    std::fs::write(
        res_mods.join("installed_mods.xml"),
        "<data>\
         <mod name=\"Team Panels by TTaro\" version=\"1\" installer=\"aslain\"/>\
         <mod name=\"ShotTimer Pro\" version=\"15.7.0\" installer=\"aslain\"/>\
         </data>",
    )
    .unwrap();
    let entry = |id: &str, en: &str| CatalogEntry {
        id: id.into(),
        category: "battle".into(),
        discussion: Some(1),
        version: "1".into(),
        game: "*".into(),
        bundled: false,
        delisted: false,
        presets: Vec::new(),
        tags: Vec::new(),
        title: format!("[Mod] {en} {id} 1"),
        name_zh: String::new(),
        name_en: en.into(),
        description: String::new(),
        authors: Vec::new(),
        i18n: std::collections::HashMap::new(),
        aliases: Vec::new(),
        servers: Vec::new(),
        preview: None,
        preview_video: None,
        supersedes: None,
        packages: vec![CatalogPackage {
            url: "https://x/a.zip".into(),
            sha256: String::new(),
            size: 1,
            name: "a.zip".into(),
        }],
    };
    let catalog = CatalogIndex {
        source_version: String::new(),
        game_version: String::new(),
        fetched_at: String::new(),
        source_sha256: String::new(),
        mods: vec![
            entry("battle.panel.ttaro", "TeamPanelTTaro"),
            entry("battle.timer.pro", "ShotTimer Pro"),
        ],
    };
    assert_eq!(
        remove_manifest_entries_for_entry(&res_mods, &catalog, "battle.panel.ttaro"),
        1
    );
    let left: Vec<String> = super::scan_installed::parse_installed_manifest(&res_mods)
        .into_iter()
        .map(|row| row.name)
        .collect();
    // The TTaro row (paired to the target by similarity) is gone; the
    // ShotTimer Pro row best-matches a DIFFERENT entry and stays.
    assert_eq!(left, vec!["ShotTimer Pro".to_string()], "{left:?}");
    // Idempotent: a second pass (nothing pairs anymore) cuts nothing.
    assert_eq!(
        remove_manifest_entries_for_entry(&res_mods, &catalog, "battle.panel.ttaro"),
        0
    );

    std::fs::remove_dir_all(&tmp).ok();
}

// ── ModAPI loader-marker guard ──────────────────────────────────────────────

/// Loader-status detection + the one-click heal: compiled `Main.pyc`
/// content counts, the heal is idempotent and a no-op without PnF content.
#[test]
fn pnf_loader_status_and_heal_cover_the_silent_death_shape() {
    let game = std::env::temp_dir().join("wowsp_loader_status");
    let _ = fs::remove_dir_all(&game);
    touch(&game.join("bin/1/res_mods/PnFMods/Mod/Main.pyc"));

    let s = mod_hub_pnf_loader_status(game.to_string_lossy().into_owned()).unwrap();
    assert!(
        s.pnf_mods_present,
        "a compiled Main.pyc counts as PnF content"
    );
    assert!(!s.marker_present, "the failure shape: content, no marker");

    touch(&game.join("bin/1/res_mods/PnFModsLoader.py"));
    let s = mod_hub_pnf_loader_status(game.to_string_lossy().into_owned()).unwrap();
    assert!(s.pnf_mods_present && s.marker_present);

    // The heal writes the marker back, exactly once.
    fs::remove_file(game.join("bin/1/res_mods/PnFModsLoader.py")).unwrap();
    let root = game.to_string_lossy().into_owned();
    assert!(super::scan_installed::restore_pnf_loader_marker_core(&root).unwrap());
    assert!(game.join("bin/1/res_mods/PnFModsLoader.py").is_file());
    assert_eq!(
        fs::read(game.join("bin/1/res_mods/PnFModsLoader.py")).unwrap(),
        b"",
        "heal writes the standard 0-byte marker"
    );
    assert!(
        !super::scan_installed::restore_pnf_loader_marker_core(&root).unwrap(),
        "idempotent once the marker exists"
    );

    // Without PnF content the heal stays a no-op.
    fs::remove_file(game.join("bin/1/res_mods/PnFMods/Mod/Main.pyc")).unwrap();
    fs::remove_file(game.join("bin/1/res_mods/PnFModsLoader.py")).unwrap();
    assert!(!super::scan_installed::restore_pnf_loader_marker_core(&root).unwrap());

    fs::remove_dir_all(&game).ok();
}

// ── Loader/runtime health from profile/python.log ───────────────────────────

/// The REAL 2026-10-31 lines from this machine's profile/python.log,
/// verbatim (telemetry suffixes and all): every kind extracts with the
/// right mod and stamp, the signature pair folds onto ONE verdict, and the
/// two loaded-OK shapes land on their own names.
#[test]
fn loader_health_parses_the_real_session_lines() {
    let real = "2026-10-31 15:45:22.465: ERROR: [Script] [ModsAPI] [TTaroModUtils] ERROR constants.json missing or invalid; (, Wargaming.net, 42)
2026-10-31 15:45:34.761: ERROR: [Script] [ModsAPI 2.0] Mod BattleFrame_Torpedoes: signature time is invalid.; (, 49574208729179, 351)
2026-10-31 15:45:34.761: INFO: [Script] [ModsAPI 2.0] Load mod BattleFrame_Torpedoes failed.; (, 49586039348709, 7)
2026-10-31 15:45:34.764: INFO: [Script] [ConsumablesMonitor2, ModsAPI] installed.
2026-10-31 15:45:34.764: INFO: [Script] [ModsAPI 2.0] Loaded user mod: ConsumablesMonitor2Py; (, 49591186137623, 391)
2026-10-31 15:45:34.766: ERROR: [Script] [ThreeDimentionalRadar, ModsAPI] DISABLED -- TTaroModUtils is a required dependency and did not publish 13 of 13 setting(s): distanceOffset, otherTeam.active.color
";
    let report = super::loader_health::parse_loader_health(real);
    assert_eq!(report.lines_scanned, 6);
    assert_eq!(
        report.last_session_at.as_deref(),
        Some("2026-10-31 15:45:34.766"),
        "the newest stamp seen on ANY line wins"
    );
    let v = &report.verdicts;
    assert_eq!(v.len(), 5, "{v:?}");
    // Errors first in the fixed kind order, loaded-OK rows last.
    assert_eq!(
        v.iter().map(|x| x.kind).collect::<Vec<_>>(),
        vec![
            "signatureRefused",
            "frameworkDataMissing",
            "disabledByDependency",
            "loadedOk",
            "loadedOk",
        ]
    );
    assert_eq!(v[0].mod_name.as_deref(), Some("BattleFrame_Torpedoes"));
    assert_eq!(v[0].detail, "signature time is invalid");
    assert_eq!(v[0].at, "2026-10-31 15:45:34.761");
    // The shared framework verdict belongs to no single mod.
    assert_eq!(v[1].mod_name, None);
    assert_eq!(
        v[1].detail,
        "TTaroModUtils: constants.json missing or invalid"
    );
    assert_eq!(v[1].at, "2026-10-31 15:45:22.465");
    assert_eq!(v[2].mod_name.as_deref(), Some("ThreeDimentionalRadar"));
    assert_eq!(
        v[2].detail,
        "TTaroModUtils did not publish 13 of 13 settings"
    );
    // The two load receipts are separate names — one verdict each.
    assert_eq!(
        v[3].mod_name.as_deref(),
        Some("ConsumablesMonitor2"),
        "the old-API receipt names the mod itself"
    );
    assert_eq!(
        v[4].mod_name.as_deref(),
        Some("ConsumablesMonitor2Py"),
        "the ModsAPI 2.0 receipt carries the Py-suffixed name"
    );
    assert_eq!(v[3].detail, "loaded");
}

/// Repeated sessions dedupe per (mod, kind) with the NEWEST line's stamp —
/// the log accumulates sessions, and the install's current state is the
/// latest verdict.
#[test]
fn loader_health_dedupes_per_mod_and_kind_with_newest_stamp() {
    let log = "2026-10-28 16:29:28.561: INFO: [Script] [ModsAPI 2.0] Load mod BuildViewerPy failed.; (, 49586039348709, 7)
2026-10-28 16:29:28.561: INFO: [Script] [RegenMonitor, ModsAPI] installed.
2026-10-29 13:47:49.574: ERROR: [Script] [ThreeDimentionalHydro, ModsAPI] DISABLED -- TTaroModUtils is a required dependency and did not publish 13 of 13 setting(s): distanceOffset
2026-10-31 15:45:34.761: ERROR: [Script] [ModsAPI 2.0] Mod BuildViewerPy: signature time is invalid.; (, 49574208729179, 351)
2026-10-31 15:45:34.766: ERROR: [Script] [ThreeDimentionalHydro, ModsAPI] DISABLED -- TTaroModUtils is a required dependency and did not publish 13 of 13 setting(s): distanceOffset
2026-10-31 15:45:35.001: INFO: [Script] [RegenMonitor, ModsAPI] installed.
";
    let report = super::loader_health::parse_loader_health(log);
    assert_eq!(report.verdicts.len(), 3, "{:?}", report.verdicts);
    let sig = &report.verdicts[0];
    assert_eq!(sig.kind, "signatureRefused");
    assert_eq!(
        sig.at, "2026-10-31 15:45:34.761",
        "the refusal and its load-failed echo fold onto one newest-stamped verdict"
    );
    let disabled = &report.verdicts[1];
    assert_eq!(disabled.kind, "disabledByDependency");
    assert_eq!(
        disabled.at, "2026-10-31 15:45:34.766",
        "the newest session's line wins the stamp"
    );
    let ok = &report.verdicts[2];
    assert_eq!(ok.kind, "loadedOk");
    assert_eq!(ok.at, "2026-10-31 15:45:35.001");
}

/// Cross-kind supersession: a mod that failed earlier in the window and
/// loaded fine LATER is healthy — the stale error row must not pin a red
/// verdict under a last-session title. The shared-framework verdict
/// (mod None) is never superseded.
#[test]
fn loader_health_supersedes_an_error_with_a_later_loaded_ok() {
    let log = concat!(
        "2026-10-28 16:29:28.561: ERROR: [Script] [ModsAPI 2.0] Mod BuildViewerPy: signature time is invalid.; (, 49574208729179, 351)\n",
        "2026-10-31 15:45:35.001: INFO: [Script] [ModsAPI 2.0] Loaded user mod: BuildViewerPy; (, 49591186137623, 391)\n",
        "2026-10-31 15:45:22.465: ERROR: [Script] [ModsAPI] [TTaroModUtils] ERROR constants.json missing or invalid; (, Wargaming.net, 42)\n",
    );
    let report = super::loader_health::parse_loader_health(log);
    // BuildViewerPy's refusal is superseded by its later load; only the
    // framework verdict and the loadedOk row remain.
    assert_eq!(report.verdicts.len(), 2, "{:?}", report.verdicts);
    assert_eq!(report.verdicts[0].kind, "frameworkDataMissing");
    assert_eq!(report.verdicts[1].kind, "loadedOk");
    // The wire shape the webui reads: camelCase modName (the strip's row
    // label keys on it — a mismatch renders every row as the framework).
    let wire = serde_json::to_value(&report.verdicts[0]).unwrap();
    assert!(wire.get("modName").is_some(), "wire: {wire}");
    assert!(wire.get("mod").is_none(), "wire: {wire}");
}

/// Sort: error kinds before loaded-OK, each group newest first; the verdict
/// list caps at 64 (errors survive the cap — they lead the sort).
#[test]
fn loader_health_sorts_errors_first_and_caps_verdicts() {
    let mut log = String::new();
    // Newest-stamped refusal sorts ahead of an older one inside the group.
    log.push_str("2026-10-28 16:00:00.000: ERROR: [Script] [ModsAPI 2.0] Mod OldFailure: signature time is invalid.; (, 1, 1)
");
    log.push_str("2026-10-31 16:00:00.000: ERROR: [Script] [ModsAPI 2.0] Mod NewFailure: signature time is invalid.; (, 1, 1)
");
    for i in 0..70 {
        log.push_str(&format!(
            "2026-10-30 12:00:{i:02}.000: INFO: [Script] [ModNumber{i}, ModsAPI] installed.
"
        ));
    }
    let report = super::loader_health::parse_loader_health(&log);
    assert_eq!(report.verdicts.len(), 64, "the verdict list caps");
    assert_eq!(report.verdicts[0].mod_name.as_deref(), Some("NewFailure"));
    assert_eq!(report.verdicts[1].mod_name.as_deref(), Some("OldFailure"));
    assert_eq!(report.verdicts[2].kind, "loadedOk");
    assert_eq!(report.verdicts[63].kind, "loadedOk");
}

/// Tolerance: garbage, unstamped and mid-file-cut lines are skipped
/// silently; empty input answers an empty report.
#[test]
fn loader_health_skips_malformed_lines_and_empty_input() {
    let junk = "not a log line at all
2026-10-31 15:45:34: ERROR: [Script] no milliseconds — the stamp shape fails
alid.; (, 49586039348709, 7)
2026-10-31 15:45:34.761: ERROR: [Script] [ModsAPI] an unknown error shape; (, 1, 1)
2026-10-31 15:45:34.762: INFO: [Script] [ModsAPI]    [INFO]: mod SomeXml.xml already installed. Pass; (, 2, 2)
";
    let report = super::loader_health::parse_loader_health(junk);
    assert_eq!(report.verdicts.len(), 0, "{:?}", report.verdicts);
    assert_eq!(
        report.last_session_at.as_deref(),
        Some("2026-10-31 15:45:34.762"),
        "stamps are tracked even on lines that produce no verdict"
    );

    let empty = super::loader_health::parse_loader_health("");
    assert_eq!(empty.lines_scanned, 0);
    assert_eq!(empty.verdicts.len(), 0);
    assert_eq!(empty.last_session_at, None);
}

/// Command-level shape: a known root's python.log tail parses into the
/// report, and a root with no log answers an EMPTY report (never an
/// error — a never-launched install must stay quiet).
#[test]
fn loader_health_command_shapes_the_report_for_a_known_root() {
    let game = std::env::temp_dir().join("wowsp_loader_health_cmd");
    let _ = fs::remove_dir_all(&game);
    fs::create_dir_all(game.join("profile")).unwrap();
    fs::write(
        game.join("profile/python.log"),
        "2026-10-31 15:45:34.761: ERROR: [Script] [ModsAPI 2.0] Mod BattleFrame_Torpedoes: signature time is invalid.; (, 49574208729179, 351)
2026-10-31 15:45:34.764: INFO: [Script] [ConsumablesMonitor2, ModsAPI] installed.
",
    )
    .unwrap();
    let root = game.to_string_lossy().into_owned();
    super::test_allow_game_root(&root);

    let report = mod_hub_loader_health(root.clone()).unwrap();
    assert!(
        report
            .log_path
            .replace('\\', "/")
            .ends_with("profile/python.log"),
        "{}",
        report.log_path
    );
    assert_eq!(report.verdicts.len(), 2);
    assert_eq!(report.verdicts[0].kind, "signatureRefused");
    assert_eq!(
        report.last_session_at.as_deref(),
        Some("2026-10-31 15:45:34.764")
    );

    // No log yet — empty report, not an error.
    fs::remove_file(game.join("profile/python.log")).unwrap();
    let empty = mod_hub_loader_health(root).unwrap();
    assert_eq!(empty.verdicts.len(), 0);
    assert_eq!(empty.lines_scanned, 0);
    assert_eq!(empty.last_session_at, None);

    // Unknown roots are refused like every other game_root command.
    let ghost = std::env::temp_dir()
        .join(format!("wowsp-ghost-{}", std::process::id()))
        .to_string_lossy()
        .into_owned();
    assert!(mod_hub_loader_health(ghost).is_err());

    fs::remove_dir_all(&game).ok();
}

/// The wizard migration deletes the source marker as bookkeeping — a REAL
/// (non-empty) foreign loader must transplant its bytes to the destination
/// instead of being downgraded to the bare 0-byte marker.
#[test]
fn wizard_migration_transplants_a_real_loader_marker() {
    let game = std::env::temp_dir().join("wowsp_loader_transplant");
    let _ = fs::remove_dir_all(&game);
    touch(&game.join("bin/1/res_mods/PnFMods/Skin/Main.py"));
    fs::write(
        game.join("bin/1/res_mods/PnFModsLoader.py"),
        b"# real foreign loader",
    )
    .unwrap();
    fs::create_dir_all(game.join("bin/2/idx")).unwrap();
    fs::create_dir_all(game.join("bin/2/res_mods")).unwrap();
    fs::write(
        game.join("preferences.xml"),
        "<root><last_server_version> 15,8,0,2 </last_server_version></root>",
    )
    .unwrap();

    let plan = migration_plan_core(&game.to_string_lossy(), "1").unwrap();
    let keep: Vec<String> = plan.decide.iter().map(|f| f.path.clone()).collect();
    migration_execute_core(&game.to_string_lossy(), "1", &keep, &[]).unwrap();
    assert_eq!(
        fs::read(game.join("bin/2/res_mods/PnFModsLoader.py")).unwrap(),
        b"# real foreign loader",
        "foreign loader bytes must survive the migration"
    );

    fs::remove_dir_all(&game).ok();
}

/// Twin markers transplant the LIVE tree's loader bytes — a foreign loader
/// stays byte-identical across the version switch.
#[test]
fn twin_markers_transplant_live_loader_bytes() {
    let game = preload_game_fixture("wowsp_loader_twin");
    let live = game.join("bin/1/res_mods");
    let twin = game.join("bin/2/res_mods");
    fs::write(live.join("PnFModsLoader.py"), b"# foreign loader").unwrap();
    touch(&twin.join("PnFMods/Mod/Main.py"));

    super::preload_mirror::ensure_loader_markers(&game.to_string_lossy());
    assert_eq!(
        fs::read(twin.join("PnFModsLoader.py")).unwrap(),
        b"# foreign loader"
    );

    fs::remove_dir_all(&game).ok();
}

/// The BLIND migration moves a real marker as a regular file (its filter
/// only eats installed_mods.xml / wowsp.toml) — pin that the bytes arrive
/// undowngraded, independent of the transplant backstop.
#[test]
fn blind_migration_moves_a_real_loader_marker_verbatim() {
    let game = std::env::temp_dir().join("wowsp_loader_blindmove");
    let _ = fs::remove_dir_all(&game);
    touch(&game.join("bin/1/res_mods/PnFMods/Skin/Main.py"));
    fs::write(
        game.join("bin/1/res_mods/PnFModsLoader.py"),
        b"# real foreign loader",
    )
    .unwrap();
    fs::create_dir_all(game.join("bin/2/idx")).unwrap();
    fs::create_dir_all(game.join("bin/2/res_mods")).unwrap();
    fs::write(
        game.join("preferences.xml"),
        "<root><last_server_version> 15,8,0,2 </last_server_version></root>",
    )
    .unwrap();

    migrate_stale_bin_core(&game.to_string_lossy(), "1").unwrap();
    assert_eq!(
        fs::read(game.join("bin/2/res_mods/PnFModsLoader.py")).unwrap(),
        b"# real foreign loader"
    );

    fs::remove_dir_all(&game).ok();
}

/// The installed list pairs units against the online catalog at scan
/// time: manifest rows pair through their row name, and un-manifested
/// Aslain leftovers (directories the modpack writes but never lists in
/// `installed_mods.xml`) pair through the entry's declared aliases — the
/// only bridge for names that share no words with the display name
/// (`ThreeDimentionalHydro` vs "3D Hydro", `TeamHP` vs "Team HP by
/// TTaro", whose containment ratio falls one char short).
#[test]
fn scan_pairs_units_with_catalog_identities() {
    use wowsp_tauri_shared::{CatalogEntry, CatalogIndex, CatalogPackage};
    let tmp = std::env::temp_dir().join("wowsp_identity_scan");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("res_mods");
    fs::create_dir_all(&rm).unwrap();
    fs::write(
        rm.join("installed_mods.xml"),
        "<data><mod name=\"TeamHP\" version=\"1.1.0\" installer=\"4.3.1\"/></data>",
    )
    .unwrap();
    // Un-manifested Aslain leftover: no manifest row mentions it.
    touch(&rm.join("PnFMods/ThreeDimentionalHydro/Main.py"));
    touch(&rm.join("PnFModsLoader.py"));

    let entry = |id: &str, en: &str, aliases: Vec<&str>| CatalogEntry {
        id: id.into(),
        category: "battle".into(),
        discussion: Some(1),
        version: "1".into(),
        game: "*".into(),
        bundled: false,
        delisted: false,
        presets: Vec::new(),
        tags: Vec::new(),
        title: format!("[Mod] {en} {id} 1"),
        name_zh: String::new(),
        name_en: en.into(),
        description: String::new(),
        authors: Vec::new(),
        aliases: aliases.into_iter().map(Into::into).collect(),
        servers: Vec::new(),
        preview: None,
        preview_video: None,
        supersedes: None,
        i18n: std::collections::HashMap::new(),
        packages: vec![CatalogPackage {
            url: "https://x/a.zip".into(),
            sha256: String::new(),
            size: 1,
            name: "a.zip".into(),
        }],
    };
    let catalog = CatalogIndex {
        source_version: String::new(),
        game_version: String::new(),
        fetched_at: String::new(),
        source_sha256: String::new(),
        mods: vec![
            entry("battle.hydro.3d", "3D Hydro", vec!["ThreeDimentionalHydro"]),
            entry(
                "battle.minipanel.team-hp",
                "Team HP by TTaro",
                vec!["TeamHP"],
            ),
        ],
    };
    let mods = classify_installed_root(&rm, Some(&catalog));
    let hydro = mods
        .iter()
        .find(|m| {
            m.paths
                .contains(&"PnFMods/ThreeDimentionalHydro".to_string())
        })
        .expect("leftover dir stays a unit");
    assert_eq!(hydro.identity.as_deref(), Some("battle.hydro.3d"));
    let teamhp = mods.iter().find(|m| m.name == "TeamHP").unwrap();
    assert_eq!(teamhp.identity.as_deref(), Some("battle.minipanel.team-hp"));

    // Without a catalog nothing pairs — the scan stays usable offline.
    let bare = classify_installed_root(&rm, None);
    assert!(bare.iter().all(|m| m.identity.is_none()));

    fs::remove_dir_all(&tmp).ok();
}

/// Audit H-3: the mutating commands' `game_root` comes from the webview, so
/// the backend must refuse roots it cannot vouch for. A fresh temp path is
/// by construction not a detected install, not the persisted active install
/// (`is_game_dir` filter) and not a running client's folder.
#[test]
fn unknown_game_roots_are_refused() {
    let ghost = std::env::temp_dir().join(format!(
        "wowsp-not-an-install-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let ghost = ghost.to_string_lossy().into_owned();
    assert!(
        ensure_known_game_root(&ghost).is_err(),
        "a path the backend never saw must be refused"
    );
    // Spelling drift of the same ghost must not sneak through either.
    let sloppy = format!("{ghost}\\");
    assert!(ensure_known_game_root(&sloppy).is_err());
}

// ── Audit H-3 follow-up: reparse points inside the picked package tree ─────
//
// The picker grant anchors WHICH folder a local install may read (see
// pick_source); these cover the WHAT: a symlink/junction inside that folder
// must abort classify/install instead of letting the copy read a target the
// user never picked (or loop through a junction cycle).

/// Create a symlink for the reparse-point tests. Returns false and states the
/// reason when the host refuses — Windows needs Developer Mode or an elevated
/// process for symlink_*, and a skipped test is honest evidence, not a pass.
fn try_symlink(target: &Path, link: &Path, is_dir: bool) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs as winfs;
        let created = if is_dir {
            winfs::symlink_dir(target, link)
        } else {
            winfs::symlink_file(target, link)
        };
        match created {
            Ok(()) => true,
            Err(e) => {
                eprintln!("skipping reparse-point test: this host cannot create a symlink ({e})");
                false
            },
        }
    }
    #[cfg(unix)]
    {
        let _ = is_dir;
        match std::os::unix::fs::symlink(target, link) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("skipping reparse-point test: this host cannot create a symlink ({e})");
                false
            },
        }
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (target, link, is_dir);
        eprintln!("skipping reparse-point test: unsupported host");
        false
    }
}

#[test]
fn plain_source_entries_pass_the_reparse_guard() {
    let root = std::env::temp_dir().join("wowsp_plain_source_guard");
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(root.join("gui")).unwrap();
    fs::write(root.join("gui/x.xml"), "<x/>").unwrap();
    for path in [root.clone(), root.join("gui"), root.join("gui/x.xml")] {
        assert!(
            super::ensure_plain_source_entry(&path).is_ok(),
            "a plain entry must pass: {}",
            path.display()
        );
    }
    fs::remove_dir_all(&root).ok();
}

#[test]
fn classify_refuses_a_symlinked_source_entry() {
    let pkg = std::env::temp_dir().join("wowsp_reparse_classify");
    let outside = std::env::temp_dir().join("wowsp_reparse_classify_outside");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&outside);
    fs::create_dir_all(pkg.join("gui")).unwrap();
    fs::write(pkg.join("gui/x.xml"), "<x/>").unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.xml"), "<secret/>").unwrap();
    if !try_symlink(&outside.join("secret.xml"), &pkg.join("linked.xml"), false) {
        let _ = fs::remove_dir_all(&pkg);
        let _ = fs::remove_dir_all(&outside);
        return;
    }
    let err = classify_package(&pkg).unwrap_err();
    let msg = err.to_string();
    assert!(msg.contains("reparse point"), "policy named: {msg}");
    assert!(msg.contains("linked.xml"), "entry named: {msg}");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn install_refuses_a_symlinked_directory_inside_the_source_tree() {
    let pkg = std::env::temp_dir().join("wowsp_reparse_install");
    let game = std::env::temp_dir().join("wowsp_reparse_install_game");
    let outside = std::env::temp_dir().join("wowsp_reparse_install_outside");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&game);
    let _ = fs::remove_dir_all(&outside);
    fs::create_dir_all(pkg.join("gui")).unwrap();
    fs::write(pkg.join("gui/x.xml"), "<x/>").unwrap();
    fs::create_dir_all(outside.join("payload")).unwrap();
    fs::write(outside.join("payload/payload.xml"), "<payload/>").unwrap();
    if !try_symlink(&outside, &pkg.join("gui/linked"), true) {
        let _ = fs::remove_dir_all(&pkg);
        let _ = fs::remove_dir_all(&outside);
        return;
    }
    fs::create_dir_all(game.join("bin/12668706")).unwrap();
    let _rr = test_restore_root_in(&game.join("rr"));
    // Top-level layout classification does not descend into gui/, so the
    // plan is fresh; the copy walk is where the link must be refused.
    let plan = classify_package(&pkg).expect("plain top-level layout classifies");
    // `.err().expect(...)`, not `.unwrap_err()`: PlanApply deliberately
    // carries no `Debug` impl, and the refusal path needs no one.
    let err = install_plan(&pkg, game.to_str().unwrap(), &plan)
        .err()
        .expect("install must refuse a reparse-point source entry");
    let msg = err.to_string();
    assert!(msg.contains("reparse point"), "policy named: {msg}");
    assert!(msg.contains("linked"), "entry named: {msg}");
    let rm = game.join("bin/12668706/res_mods");
    assert!(
        !rm.join("gui/x.xml").exists(),
        "the install must roll back every file copied before the refusal"
    );
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&game);
    let _ = fs::remove_dir_all(&outside);
}

// ── Reparse tags: links refuse, cloud placeholders pass ─────────────────────

/// The classifier is the security decision, and it is pure: link tags block,
/// cloud placeholders (OneDrive et al, the 0x9000_xxxx family) pass.
#[test]
fn reparse_tag_classifier_blocks_links_only() {
    for tag in [
        super::IO_REPARSE_TAG_SYMLINK,
        super::IO_REPARSE_TAG_MOUNT_POINT,
        // Name-surrogate variants beyond the two named constants (DASL, LX
        // conjoint, …) block by bit, not by enumeration.
        0xA000_001Du32,
    ] {
        assert!(
            super::reparse_tag_blocks_copy(tag),
            "{tag:#010X} must block"
        );
    }
    for tag in [0x9000_0001u32, 0x9000_0006, 0x9000_001A, 0x9000_0100] {
        assert!(
            !super::reparse_tag_blocks_copy(tag),
            "{tag:#010X} must pass"
        );
    }
    // Dedup entries are metadata, not links: copying the file is fine.
    assert!(!super::reparse_tag_blocks_copy(0x8000_0013));
}

/// The Windows query must answer "plain" for ordinary entries (the attribute
/// bit can age away or be read from a stale find record).
#[cfg(windows)]
#[test]
fn reparse_query_reports_plain_for_ordinary_entries() {
    let file = std::env::temp_dir().join("wowsp_reparse_plain_query");
    let _ = fs::remove_file(&file);
    fs::write(&file, b"x").unwrap();
    assert_eq!(
        super::reparse_points_at_copy(&file).unwrap(),
        super::ReparseVerdict::Plain
    );
    let _ = fs::remove_file(&file);
}

/// The tag query really reads an OS tag: a symlink reports SYMLINK. This
/// exercises the CreateFileW + DeviceIoControl path itself, not just the pure
/// classifier; symlink creation needs the usual privilege (skip otherwise).
#[cfg(windows)]
#[test]
fn reparse_query_reads_a_symlink_tag() {
    let root = std::env::temp_dir().join("wowsp_reparse_tag_query");
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("target.txt"), b"x").unwrap();
    if !try_symlink(&root.join("target.txt"), &root.join("link.txt"), false) {
        let _ = fs::remove_dir_all(&root);
        return;
    }
    assert_eq!(
        super::reparse_points_at_copy(&root.join("link.txt")).unwrap(),
        super::ReparseVerdict::Tag(super::IO_REPARSE_TAG_SYMLINK)
    );
    let _ = fs::remove_dir_all(&root);
}

/// A junction is refused like any other link. std has no stable junction
/// constructor yet (`junction_point` is unstable), and `mklink /J` needs no
/// privilege — unlike symlinks — so the test builds the real reparse point and
/// skips with a stated reason if the linker is unavailable.
#[cfg(windows)]
fn try_junction(target: &Path, link: &Path) -> bool {
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .status();
    match status {
        Ok(status) if status.success() => true,
        Ok(status) => {
            eprintln!("skipping junction test: mklink /J failed ({status})");
            false
        },
        Err(e) => {
            eprintln!("skipping junction test: cannot run mklink ({e})");
            false
        },
    }
}

#[cfg(windows)]
#[test]
fn classify_refuses_a_junction_source_entry() {
    let pkg = std::env::temp_dir().join("wowsp_reparse_junction");
    let outside = std::env::temp_dir().join("wowsp_reparse_junction_outside");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&outside);
    fs::create_dir_all(pkg.join("gui")).unwrap();
    fs::write(pkg.join("gui/x.xml"), "<x/>").unwrap();
    fs::create_dir_all(outside.join("payload")).unwrap();
    fs::write(outside.join("payload/payload.xml"), "<payload/>").unwrap();
    if !try_junction(&outside, &pkg.join("linked")) {
        let _ = fs::remove_dir_all(&pkg);
        let _ = fs::remove_dir_all(&outside);
        return;
    }
    let err = classify_package(&pkg).unwrap_err();
    let msg = err.to_string();
    assert!(msg.contains("reparse point"), "policy named: {msg}");
    assert!(msg.contains("linked"), "entry named: {msg}");
    let _ = fs::remove_dir_all(&pkg);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn safe_mode_restore_sweeps_a_game_recreated_empty_res_mods() {
    // The client rebuilds an EMPTY res_mods on the first launch after the
    // quarantine (observed 2026-10-28). Turning safe mode off must clear
    // that husk and restore the real tree instead of refusing; a live tree
    // carrying files still refuses (merging real trees is the user's call).
    let tmp = std::env::temp_dir().join("wowsp_safemode_husk");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    touch(&rm.join("gui/battle_elements.xml"));
    let root = tmp.to_string_lossy().into_owned();

    assert!(set_safe_mode_core(&root, true).unwrap());
    // The game relaunches and recreates the folder — empty.
    fs::create_dir_all(rm.join("gui")).unwrap();
    // Turning safe mode off sweeps the husk and restores the real tree.
    assert!(!set_safe_mode_core(&root, false).unwrap());
    assert!(rm.join("gui/battle_elements.xml").is_file());
    assert!(!tmp.join("bin/1/res_mods.wowsp-disabled").exists());

    // A live tree with actual files is still a hard conflict.
    assert!(set_safe_mode_core(&root, true).unwrap());
    touch(&rm.join("newfile.txt"));
    let err = set_safe_mode_core(&root, false).unwrap_err();
    assert!(
        err.to_string().contains("move the newer one aside"),
        "{err}"
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn purge_moves_res_mods_aside_and_recreates_it() {
    let tmp = std::env::temp_dir().join("wowsp_purge_core");
    let _ = fs::remove_dir_all(&tmp);
    touch(&tmp.join("bin/1/res_mods/gui/a.xml"));
    touch(&tmp.join("bin/1/res_mods/PnFMods/B/Main.py"));
    let root = tmp.to_string_lossy().into_owned();

    let (backup, live, removed) = purge::purge_res_mods_core(&root).expect("purge");
    assert_eq!(removed, 2, "both files are counted before the move");
    assert!(backup.is_dir(), "the old tree survives as the backup");
    assert!(backup.join("gui/a.xml").is_file());
    assert!(live.is_dir(), "a fresh empty res_mods takes its place");
    assert_eq!(
        fs::read_dir(&live).unwrap().count(),
        0,
        "the new tree starts empty"
    );

    // A second purge never collides with the first backup name.
    touch(&tmp.join("bin/1/res_mods/gui/a.xml"));
    let (backup2, _, removed2) = purge::purge_res_mods_core(&root).expect("second purge");
    assert_ne!(backup, backup2);
    assert_eq!(removed2, 1);
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn adopt_units_respects_the_scope() {
    let tmp = std::env::temp_dir().join("wowsp_purge_adopt");
    let _ = fs::remove_dir_all(&tmp);
    let backup = tmp.join("res_mods.wowsp-purge-1");
    let live = tmp.join("res_mods");
    // One recognizable PnF unit and one plain top-level file.
    touch(&backup.join("PnFMods/SomeSkin/Main.py"));
    fs::write(backup.join("PnFMods/SomeSkin/Main.py"), "print(1)").unwrap();

    // Without adoption, a unit nobody recorded is left in the backup.
    let adopted = purge::adopt_units(&backup, &live, &[], &[], false).unwrap();
    assert!(
        adopted.is_empty(),
        "{:?}",
        adopted.iter().map(|a| &a.name).collect::<Vec<_>>()
    );
    assert!(!live.join("PnFMods/SomeSkin/Main.py").exists());

    // With adoption, the unit is copied back and reported.
    let adopted = purge::adopt_units(&backup, &live, &[], &[], true).unwrap();
    assert_eq!(adopted.len(), 1);
    assert_eq!(adopted[0].name, "SomeSkin");
    assert!(live.join("PnFMods/SomeSkin/Main.py").is_file());
    assert!(!adopted[0].files.is_empty());

    // A unit the catalog reinstall already replaced is never copied over.
    let adopted = purge::adopt_units(&backup, &live, &[], &["SomeSkin".to_string()], true).unwrap();
    assert!(adopted.is_empty(), "catalog names win over adoption");
    fs::remove_dir_all(&tmp).ok();
}

// ── Purge backups: crash-resume markers, list, delete/dismiss, restore ─────

/// A marker unit for the hand-built states below.
fn marker_unit(id: &str) -> purge_backups::PurgePlanUnit {
    purge_backups::PurgePlanUnit {
        id: id.into(),
        name: format!("Mod {id}"),
        preset: Some("dark".into()),
    }
}

#[test]
fn purge_marker_lifecycle_writes_updates_and_removes() {
    let tmp = std::env::temp_dir().join("wowsp_purge_marker");
    let _ = fs::remove_dir_all(&tmp);
    let backup = tmp.join("res_mods.wowsp-purge-1");
    fs::create_dir_all(&backup).unwrap();
    let mut state = purge_backups::PurgeMarkerState {
        mode: "adopt-foreign".into(),
        planned: vec![marker_unit("a"), marker_unit("b")],
        done: Vec::new(),
        known: vec!["Local Skin".into()],
        started_at: "2026-10-31T12:00:00+00:00".into(),
    };
    purge_backups::write_marker(&backup, &state).unwrap();
    assert!(
        purge_backups::marker_exists(&backup),
        "presence = unfinished"
    );
    assert_eq!(purge_backups::read_marker(&backup).unwrap(), state);
    // The on-disk shape is the documented camelCase JSON.
    let raw = fs::read_to_string(backup.join(purge_backups::MARKER_NAME)).unwrap();
    assert!(raw.contains("\"startedAt\""), "{raw}");

    // Progress persistence: one unit completes, the marker refreshes, and
    // the resume frontier (planned minus done) narrows to the rest.
    state.done.push(marker_unit("a"));
    purge_backups::write_marker(&backup, &state).unwrap();
    let reread = purge_backups::read_marker(&backup).unwrap();
    assert_eq!(
        purge_backups::pending_units(&reread),
        vec![marker_unit("b")]
    );

    // Removal: the flow finished — the backup is a plain snapshot again.
    purge_backups::remove_marker(&backup);
    assert!(!purge_backups::marker_exists(&backup));
    assert!(purge_backups::read_marker(&backup).is_err());
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn purge_backups_list_reports_shape_newest_first() {
    let tmp = std::env::temp_dir().join("wowsp_purge_list");
    let _ = fs::remove_dir_all(&tmp);
    let b1 = tmp.join("bin/1/res_mods.wowsp-purge-100");
    let b2 = tmp.join("bin/1/res_mods.wowsp-purge-200");
    let b3 = tmp.join("bin/1/res_mods.wowsp-purge-200-1");
    touch(&b1.join("gui/a.xml"));
    touch(&b2.join("gui/b.xml"));
    touch(&b3.join("gui/c.xml"));
    touch(&b3.join("gui/d.xml"));
    // A same-shaped dir whose stamp does not parse is not a purge backup.
    touch(&tmp.join("bin/1/res_mods.wowsp-purge-abc/x.xml"));
    purge_backups::write_marker(
        &b1,
        &purge_backups::PurgeMarkerState {
            mode: "wowsp-only".into(),
            planned: vec![marker_unit("a")],
            done: Vec::new(),
            known: Vec::new(),
            started_at: "2026-10-31T12:00:00+00:00".into(),
        },
    )
    .unwrap();

    let root = tmp.to_string_lossy().into_owned();
    let list = purge_backups::list_backups(&root).unwrap();
    assert_eq!(
        list.iter().map(|b| b.dir_name.clone()).collect::<Vec<_>>(),
        vec![
            "res_mods.wowsp-purge-200-1",
            "res_mods.wowsp-purge-200",
            "res_mods.wowsp-purge-100",
        ],
        "newest first; the same-second suffix twin was created last"
    );
    let first = &list[0];
    assert_eq!(first.stamp, 200);
    assert_eq!(first.file_count, 2);
    assert!(!first.has_marker);
    assert!(first.marker.is_none());
    let unfinished = &list[2];
    assert_eq!(unfinished.stamp, 100);
    // gui/a.xml plus the marker file itself — the walk counts everything
    // inside the backup dir, marker included.
    assert_eq!(unfinished.file_count, 2);
    assert!(unfinished.has_marker);
    let marker = unfinished.marker.as_ref().unwrap();
    assert_eq!(marker.mode, "wowsp-only");
    assert_eq!(marker.planned, vec![marker_unit("a")]);
    assert_eq!(
        Path::new(&unfinished.path),
        b1.as_path(),
        "the row carries the absolute backup path"
    );
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn purge_backup_delete_refuses_while_unfinished_and_dismiss_clears_it() {
    let tmp = std::env::temp_dir().join("wowsp_purge_delete");
    let _ = fs::remove_dir_all(&tmp);
    let backup = tmp.join("bin/1/res_mods.wowsp-purge-5");
    touch(&backup.join("gui/a.xml"));
    purge_backups::write_marker(
        &backup,
        &purge_backups::PurgeMarkerState {
            mode: "wowsp-only".into(),
            planned: vec![marker_unit("a")],
            done: Vec::new(),
            known: Vec::new(),
            started_at: "2026-10-31T12:00:00+00:00".into(),
        },
    )
    .unwrap();
    let root = tmp.to_string_lossy().into_owned();
    let name = "res_mods.wowsp-purge-5";

    // Delete refuses while the marker is unfinished; the files survive.
    let err = purge_backups::delete_backup(&root, name).unwrap_err();
    assert!(err.to_string().contains("never finished"), "{err}");
    assert!(backup.join("gui/a.xml").is_file());

    // Dismiss removes ONLY the marker: the backup becomes a plain
    // completed snapshot (files kept) and delete is allowed then.
    purge_backups::dismiss_marker(&root, name).unwrap();
    assert!(!purge_backups::marker_exists(&backup));
    assert!(backup.join("gui/a.xml").is_file());
    // A second dismiss has nothing to do.
    assert!(purge_backups::dismiss_marker(&root, name).is_err());
    purge_backups::delete_backup(&root, name).unwrap();
    assert!(!backup.exists());

    // Audit H-3: the resolver never trusts a webview-supplied path shape.
    for bad in ["../res_mods", "bin/1/res_mods.wowsp-purge-5", "res_mods"] {
        assert!(purge_backups::resolve_backup(&root, bad).is_err(), "{bad}");
    }
    assert!(purge_backups::resolve_backup(&root, "res_mods.wowsp-purge-404").is_err());
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn new_purge_refuses_while_a_backup_is_unfinished() {
    let tmp = std::env::temp_dir().join("wowsp_purge_gate");
    let _ = fs::remove_dir_all(&tmp);
    let done_backup = tmp.join("bin/1/res_mods.wowsp-purge-1");
    let unfinished = tmp.join("bin/1/res_mods.wowsp-purge-5");
    touch(&done_backup.join("gui/old.xml"));
    touch(&unfinished.join("gui/new.xml"));
    purge_backups::write_marker(
        &unfinished,
        &purge_backups::PurgeMarkerState {
            mode: "wowsp-only".into(),
            planned: vec![marker_unit("a"), marker_unit("b")],
            done: vec![marker_unit("a")],
            known: Vec::new(),
            started_at: "2026-10-31T12:00:00+00:00".into(),
        },
    )
    .unwrap();
    let root = tmp.to_string_lossy().into_owned();

    assert_eq!(
        purge_backups::any_unfinished(&root).unwrap().as_deref(),
        Some("res_mods.wowsp-purge-5"),
        "the gate names the offender"
    );
    // Resolving it (here: dismiss) reopens the purge gate.
    purge_backups::dismiss_marker(&root, "res_mods.wowsp-purge-5").unwrap();
    assert_eq!(purge_backups::any_unfinished(&root).unwrap(), None);
    fs::remove_dir_all(&tmp).ok();
}

/// A ledger row for the tolerant-resume fixtures below (the shape the
/// verified install path writes for a completed unit).
fn resume_record(id: &str, files: &[&str]) -> ModInstallRecord {
    ModInstallRecord {
        id: id.into(),
        name: format!("Mod {id}"),
        version: String::new(),
        category: "battle".into(),
        source: "mod-hub".into(),
        preset: None,
        discussion: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: files.iter().map(|f| f.to_string()).collect(),
        restore_dir: None,
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    }
}

#[test]
fn purge_resume_pending_units_subtract_done_in_planned_order() {
    // Planned minus done, keyed by id, in planned order — the remainder a
    // resume feeds back through the verified reinstall path.
    let marker = purge_backups::PurgeMarkerState {
        mode: "adopt-foreign".into(),
        planned: vec![marker_unit("a"), marker_unit("b"), marker_unit("c")],
        done: vec![marker_unit("b")],
        known: Vec::new(),
        started_at: String::new(),
    };
    assert_eq!(
        purge_backups::pending_units(&marker),
        vec![marker_unit("a"), marker_unit("c")],
        "the resume re-enters the reinstall path with the remainder"
    );
}

#[test]
fn tolerant_resume_allows_exactly_the_done_units_claimed_files() {
    let tmp = std::env::temp_dir().join("wowsp_tolerant_resume_ok");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    // The incident shape: the loop finished unit a (its row + files), then
    // died — the live tree carries exactly a's claimed files. The done
    // row's '@game/' payload lives outside res_mods and is irrelevant.
    touch(&rm.join("gui/a.xml"));
    touch(&rm.join("PnFModsLoader.py"));
    let marker = purge_backups::PurgeMarkerState {
        mode: "wowsp-only".into(),
        planned: vec![marker_unit("a"), marker_unit("b")],
        done: vec![marker_unit("a")],
        known: Vec::new(),
        started_at: String::new(),
    };
    let installs = vec![
        resume_record("a", &["gui/a.xml", "PnFModsLoader.py", "@game/x.dll"]),
        // A pending unit's pre-purge row must NOT widen the allowed set.
        resume_record("b", &["gui/b.xml"]),
    ];
    let root = tmp.to_string_lossy().into_owned();
    purge_backups::ensure_live_tree_resumeable(&root, "1", &rm, &marker, &installs)
        .expect("the done unit's claimed files are the resumable state");

    // A bin mismatch (game updated between crash and resume) is not the
    // claimed shape: the done rows live in the OLD bin, so nothing covers
    // the live files.
    let err = purge_backups::ensure_live_tree_resumeable(&root, "2", &rm, &marker, &installs)
        .expect_err("rows of another bin never cover the live files");
    assert!(err.to_string().contains("fresh purge"), "{err}");

    // Empty tree always resumes — the crash happened mid-first-download.
    let empty = tmp.join("bin/1/res_mods-empty-husk");
    fs::create_dir_all(empty.join("gui")).unwrap(); // dirs only = no files
    let no_done = purge_backups::PurgeMarkerState {
        mode: "wowsp-only".into(),
        planned: vec![marker_unit("a")],
        done: Vec::new(),
        known: Vec::new(),
        started_at: String::new(),
    };
    purge_backups::ensure_live_tree_resumeable(&root, "1", &empty, &no_done, &installs)
        .expect("an empty tree with done=[] is the mid-first-download crash");
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn tolerant_resume_refuses_unknown_live_files() {
    let tmp = std::env::temp_dir().join("wowsp_tolerant_resume_refuse");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    touch(&rm.join("gui/a.xml"));
    // One stray file next to the done unit's claimed copy.
    touch(&rm.join("gui/stray-half-written.xml"));
    let marker = purge_backups::PurgeMarkerState {
        mode: "wowsp-only".into(),
        planned: vec![marker_unit("a"), marker_unit("b")],
        done: vec![marker_unit("a")],
        known: Vec::new(),
        started_at: String::new(),
    };
    let installs = vec![resume_record("a", &["gui/a.xml"])];
    let root = tmp.to_string_lossy().into_owned();
    let err = purge_backups::ensure_live_tree_resumeable(&root, "1", &rm, &marker, &installs)
        .expect_err("an unclaimed live file is not resumable");
    assert!(err.to_string().contains("fresh purge"), "{err}");

    // done=[] with live files: nothing claims anything — same verdict.
    let no_done = purge_backups::PurgeMarkerState {
        mode: "wowsp-only".into(),
        planned: vec![marker_unit("a")],
        done: Vec::new(),
        known: Vec::new(),
        started_at: String::new(),
    };
    let err = purge_backups::ensure_live_tree_resumeable(&root, "1", &rm, &no_done, &installs)
        .expect_err("done=[] with live files has no provenance");
    assert!(err.to_string().contains("fresh purge"), "{err}");
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn restore_merge_refuses_while_the_marker_is_unfinished() {
    let tmp = std::env::temp_dir().join("wowsp_purge_restore_gate");
    let _ = fs::remove_dir_all(&tmp);
    let backup = tmp.join("bin/1/res_mods.wowsp-purge-100");
    touch(&backup.join("gui/b.xml"));
    purge_backups::write_marker(
        &backup,
        &purge_backups::PurgeMarkerState {
            mode: "wowsp-only".into(),
            planned: vec![marker_unit("a")],
            done: Vec::new(),
            known: Vec::new(),
            started_at: "2026-10-31T12:00:00+00:00".into(),
        },
    )
    .unwrap();
    let root = tmp.to_string_lossy().into_owned();

    // Same policy as delete: resolve the marker first (resume or dismiss).
    let err = purge_backups::restore_backup(&root, "res_mods.wowsp-purge-100").unwrap_err();
    assert!(err.to_string().contains("never finished"), "{err}");
    assert!(backup.is_dir(), "nothing moved under refusal");

    // After the dismiss the merge proceeds (clean merge consumes it).
    purge_backups::dismiss_marker(&root, "res_mods.wowsp-purge-100").unwrap();
    let report = purge_backups::restore_backup(&root, "res_mods.wowsp-purge-100").unwrap();
    assert_eq!(report.merged_files, 1);
    assert!(report.backup_removed);
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn restore_merge_keeps_new_and_lands_backup_only_files() {
    let tmp = std::env::temp_dir().join("wowsp_purge_restore");
    let _ = fs::remove_dir_all(&tmp);
    let backup = tmp.join("bin/1/res_mods.wowsp-purge-100");
    let live = tmp.join("bin/1/res_mods");
    touch(&backup.join("gui/a.xml"));
    fs::write(backup.join("gui/a.xml"), b"old").unwrap();
    touch(&backup.join("gui/b.xml"));
    fs::write(backup.join("gui/b.xml"), b"backup-only").unwrap();
    touch(&backup.join("PnFModsLoader.py"));
    fs::write(backup.join("PnFModsLoader.py"), b"# foreign loader").unwrap();
    touch(&backup.join("installed_mods.xml"));
    touch(&backup.join("PnFMods/Skin/Main.py"));
    fs::write(backup.join("PnFMods/Skin/Main.py"), "print(1)").unwrap();
    fs::create_dir_all(&live).unwrap();
    touch(&live.join("gui/a.xml"));
    fs::write(live.join("gui/a.xml"), b"newer live copy").unwrap();

    let report =
        purge_backups::restore_backup(&tmp.to_string_lossy(), "res_mods.wowsp-purge-100").unwrap();
    // gui/b.xml and PnFMods/Skin/Main.py land; gui/a.xml conflicts.
    assert_eq!(report.merged_files, 2, "{report:?}");
    assert_eq!(report.conflict_files, 1);
    // Skipped = 1 conflict + 2 bookkeeping (installed_mods.xml, marker).
    assert_eq!(report.skipped_files, 3);
    assert!(
        !report.backup_removed,
        "a conflicted merge keeps the backup"
    );
    assert!(backup.is_dir());
    assert_eq!(
        fs::read(live.join("gui/a.xml")).unwrap(),
        b"newer live copy",
        "keep-new: the live copy wins"
    );
    assert_eq!(fs::read(live.join("gui/b.xml")).unwrap(), b"backup-only");
    // Bookkeeping never transplants; the loader marker is re-created from
    // the backup's bytes for the PnF content that landed (migration rule).
    assert!(!live.join("installed_mods.xml").exists());
    assert_eq!(
        fs::read(live.join("PnFModsLoader.py")).unwrap(),
        b"# foreign loader"
    );
    // The kept backup stays whole — copy semantics never eat its files.
    assert!(backup.join("gui/a.xml").is_file());
    assert!(backup.join("gui/b.xml").is_file());
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn restore_merge_clean_deletes_the_backup() {
    let tmp = std::env::temp_dir().join("wowsp_purge_restore_clean");
    let _ = fs::remove_dir_all(&tmp);
    let backup = tmp.join("bin/1/res_mods.wowsp-purge-100");
    let live = tmp.join("bin/1/res_mods");
    touch(&backup.join("gui/b.xml"));
    touch(&backup.join("installed_mods.xml"));
    fs::create_dir_all(&live).unwrap();

    let report =
        purge_backups::restore_backup(&tmp.to_string_lossy(), "res_mods.wowsp-purge-100").unwrap();
    assert_eq!(report.merged_files, 1);
    assert_eq!(report.conflict_files, 0);
    // Only bookkeeping was skipped — not a conflict, so the backup goes.
    assert_eq!(report.skipped_files, 1);
    assert!(report.backup_removed);
    assert!(!backup.exists());
    assert!(live.join("gui/b.xml").is_file());
    assert!(!live.join("installed_mods.xml").exists());
    fs::remove_dir_all(&tmp).ok();
}
// ── Boot re-installer (P5): detection, disarm, contested trees ─────────────

/// A minimal one-entry catalog for the contested/detection fixtures.
fn tiny_catalog(id: &str, name: &str) -> wowsp_tauri_shared::CatalogIndex {
    wowsp_tauri_shared::CatalogIndex {
        source_version: String::new(),
        game_version: String::new(),
        fetched_at: String::new(),
        source_sha256: String::new(),
        mods: vec![wowsp_tauri_shared::CatalogEntry {
            id: id.into(),
            category: "battle".into(),
            discussion: None,
            version: "1".into(),
            game: "*".into(),
            bundled: false,
            delisted: false,
            presets: Vec::new(),
            tags: Vec::new(),
            title: name.into(),
            name_zh: name.into(),
            name_en: name.into(),
            description: String::new(),
            authors: Vec::new(),
            i18n: Default::default(),
            aliases: Vec::new(),
            servers: Vec::new(),
            preview: None,
            preview_video: None,
            supersedes: None,
            packages: vec![wowsp_tauri_shared::CatalogPackage {
                url: "https://x/a.zip".into(),
                sha256: String::new(),
                size: 1,
                name: "a.zip".into(),
            }],
        }],
    }
}

/// A ledger record fixture (the fields the contested overlay reads).
fn ledger_record(id: &str, files: &[&str]) -> ModInstallRecord {
    ModInstallRecord {
        id: id.into(),
        name: format!("Mod {id}"),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: files.iter().map(|f| f.to_string()).collect(),
        restore_dir: None,
        game_root: String::new(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    }
}

#[test]
fn boot_installer_detection_enumerates_descriptors_and_manifest_rows() {
    let tmp = std::env::temp_dir().join("wowsp_boot_detect");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    fs::create_dir_all(&rm).unwrap();
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/Main.py"));
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/mods/Shot Timer.xml"));
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/mods/TeamHP.xml"));
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/mods/ignored.txt"));
    touch(&rm.join("PnFMods/Other/Main.py"));
    fs::write(
        rm.join("installed_mods.xml"),
        "<data><mod name=\"Shot Timer\" version=\"1\"/><mod name=\"TeamHP\"/>\
         <mod name=\"Unrelated\"/></data>",
    )
    .unwrap();

    let info = super::boot_installer::detect_boot_installer(&rm).expect("unit detected");
    assert_eq!(info.unit_rel_path, "PnFMods/ModsInstaller_4_3_1");
    assert_eq!(info.version.as_deref(), Some("4_3_1"));
    assert_eq!(info.descriptors, vec!["Shot Timer", "TeamHP"]);
    assert_eq!(info.manifest_rows, vec!["Shot Timer", "TeamHP"]);

    // No unit dir → None; a sibling PnF mod never reads as the installer.
    fs::remove_dir_all(rm.join("PnFMods/ModsInstaller_4_3_1")).unwrap();
    assert!(super::boot_installer::detect_boot_installer(&rm).is_none());
    let clean = tmp.join("bin/2/res_mods");
    fs::create_dir_all(&clean).unwrap();
    assert!(super::boot_installer::detect_boot_installer(&clean).is_none());
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn disarm_removes_the_unit_and_cuts_descriptor_rows() {
    let tmp = std::env::temp_dir().join("wowsp_boot_disarm");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let rm = game.join("bin/1/res_mods");
    fs::create_dir_all(&rm).unwrap();
    touch(&rm.join("PnFModsLoader.py"));
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/Main.py"));
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/mods/Shot Timer.xml"));
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/mods/TeamHP.xml"));
    touch(&rm.join("PnFMods/Other/Main.py"));
    fs::write(
        rm.join("installed_mods.xml"),
        "<data><mod name=\"Shot Timer\" version=\"1\"/><mod name=\"TeamHP\"/>\
         <mod name=\"Unrelated\"/></data>",
    )
    .unwrap();
    let root = game.to_string_lossy().into_owned();
    super::test_allow_game_root(&root);

    let mut installs: Vec<ModInstallRecord> = Vec::new();
    let report =
        super::boot_installer::disarm_boot_installer_in(&root, &rm, &mut installs).unwrap();
    assert_eq!(report.removed_files, 3, "{report:?}");
    assert_eq!(report.cut_rows, 2, "{report:?}");
    assert!(!rm.join("PnFMods/ModsInstaller_4_3_1").exists());
    // The loader marker, the sibling mod and the unrelated row survive.
    assert!(rm.join("PnFModsLoader.py").is_file());
    assert!(rm.join("PnFMods/Other/Main.py").is_file());
    let manifest = fs::read_to_string(rm.join("installed_mods.xml")).unwrap();
    assert!(!manifest.contains("Shot Timer"));
    assert!(!manifest.contains("TeamHP"));
    assert!(manifest.contains("Unrelated"));

    // A second disarm finds nothing left to remove.
    let err =
        super::boot_installer::disarm_boot_installer_in(&root, &rm, &mut installs).unwrap_err();
    assert!(err.to_string().contains("nothing to disarm"), "{err}");
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn disarm_sweeps_trees_the_ledger_restore_resurrects() {
    let tmp = std::env::temp_dir().join("wowsp_boot_resurrect");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    let rm = game.join("bin/1/res_mods");
    fs::create_dir_all(&rm).unwrap();
    touch(&rm.join("PnFModsLoader.py"));
    // The flagship ordering (round-2 audit): Aslain installed the boot
    // re-installer first, a WoWSP catalog pack then bundled the very same
    // tree and snapshotted Aslain's bytes as its restore layers.
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/Main.py"));
    touch(&rm.join("PnFMods/ModsInstaller_4_3_1/mods/Shot Timer.xml"));
    // A leftover next-version family dir — swept in the same disarm.
    touch(&rm.join("PnFMods/ModsInstaller_4_4_0/Main.py"));
    touch(&rm.join("PnFMods/Other/Main.py"));
    fs::write(
        rm.join("installed_mods.xml"),
        "<data><mod name=\"Shot Timer\" version=\"1\"/><mod name=\"Unrelated\"/></data>",
    )
    .unwrap();
    let restore = tmp.join("restore-pack");
    fs::create_dir_all(restore.join("PnFMods/ModsInstaller_4_3_1/mods")).unwrap();
    fs::write(
        restore.join("PnFMods/ModsInstaller_4_3_1/Main.py"),
        b"# aslain installer",
    )
    .unwrap();
    fs::write(
        restore.join("PnFMods/ModsInstaller_4_3_1/mods/Shot Timer.xml"),
        b"<aslain/>",
    )
    .unwrap();
    let root = game.to_string_lossy().into_owned();
    super::test_allow_game_root(&root);
    // The WoWSP record claiming the unit files — its restore layers ARE
    // Aslain's bytes, so the uninstall's ledger unwind resurrects exactly
    // the tree the removal just deleted.
    let mut installs = vec![ModInstallRecord {
        id: "wowsp-pack".into(),
        name: "WoWSP Pack".into(),
        version: "1".into(),
        category: "battle".into(),
        source: "mod-hub".into(),
        discussion: None,
        preset: None,
        bin_version: "1".into(),
        installed_at: String::new(),
        files: vec![
            "PnFMods/ModsInstaller_4_3_1/Main.py".into(),
            "PnFMods/ModsInstaller_4_3_1/mods/Shot Timer.xml".into(),
        ],
        restore_dir: Some(restore.to_string_lossy().into_owned()),
        game_root: root.clone(),
        hashes: None,
        snapshot_hashes: None,
        shared_roots: Vec::new(),
    }];

    // ONE shot: the sweep must delete what the restore brings back.
    let report =
        super::boot_installer::disarm_boot_installer_in(&root, &rm, &mut installs).unwrap();
    assert!(
        !rm.join("PnFMods/ModsInstaller_4_3_1").exists(),
        "{report:?}"
    );
    assert!(!rm.join("PnFMods/ModsInstaller_4_3_1/Main.py").exists());
    assert!(
        !rm.join("PnFMods/ModsInstaller_4_3_1/mods/Shot Timer.xml")
            .exists()
    );
    assert!(!rm.join("PnFMods/ModsInstaller_4_4_0").exists());
    assert!(rm.join("PnFMods/Other/Main.py").is_file());
    assert!(
        installs.is_empty(),
        "the fully-covered record left with its files"
    );
    let manifest = fs::read_to_string(rm.join("installed_mods.xml")).unwrap();
    assert!(!manifest.contains("Shot Timer"));
    assert!(manifest.contains("Unrelated"));
    // 2 (unit 4_3_1) + 1 (unit 4_4_0) by the uninstalls, +2 resurrected
    // files by the sweep — the counts pin the resurrection actually ran.
    assert_eq!(report.removed_files, 5, "{report:?}");
    assert_eq!(report.cut_rows, 1, "{report:?}");
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn disarm_refuses_unknown_roots_and_safe_mode() {
    let tmp = std::env::temp_dir().join("wowsp_boot_disarm_guards");
    let _ = fs::remove_dir_all(&tmp);
    let game = tmp.join("game");
    touch(&game.join("bin/1/res_mods/PnFMods/ModsInstaller_4_3_1/Main.py"));
    let root = game.to_string_lossy().into_owned();

    // Unknown root — the known-root half of the game-closed guard fires
    // before anything is touched (the running-client half is the same
    // shared ensure_game_closed every mutation uses; a live client cannot
    // be simulated without launching one, which stays forbidden).
    let err = super::boot_installer::disarm_boot_installer_core(&root).unwrap_err();
    assert!(
        err.to_string().contains("unknown game install root"),
        "{err}"
    );
    assert!(
        game.join("bin/1/res_mods/PnFMods/ModsInstaller_4_3_1/Main.py")
            .is_file()
    );

    // Known root but safe mode active — the quarantine refusal fires.
    super::test_allow_game_root(&root);
    fs::create_dir_all(game.join("bin/1/res_mods.wowsp-disabled")).unwrap();
    let err = super::boot_installer::disarm_boot_installer_core(&root).unwrap_err();
    assert!(err.to_string().contains("safe mode is active"), "{err}");
    assert!(
        game.join("bin/1/res_mods/PnFMods/ModsInstaller_4_3_1/Main.py")
            .is_file()
    );
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn contested_marks_partial_overlap_but_not_own_or_full() {
    let tmp = std::env::temp_dir().join("wowsp_contested");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    fs::create_dir_all(&rm).unwrap();
    touch(&rm.join("PnFMods/SomeSkin/Main.py"));
    fs::write(rm.join("PnFMods/SomeSkin/Main.py"), "print(1)").unwrap();
    touch(&rm.join("PnFMods/SomeSkin/extra.xml"));
    touch(&rm.join("PnFMods/Other/Main.py"));
    touch(&rm.join("PnFMods/Other/extra.xml"));
    let catalog = tiny_catalog("battle.skin.some", "SomeSkin");
    let mut units = classify_installed_root(&rm, Some(&catalog));
    assert_eq!(
        units
            .iter()
            .find(|u| u.name == "SomeSkin")
            .unwrap()
            .identity
            .as_deref(),
        Some("battle.skin.some"),
        "fixture must pair before the overlay is meaningful"
    );

    // The unit's OWN record never contests it — even when the record
    // claims only part of the tree.
    let installs = vec![ledger_record(
        "battle.skin.some",
        &["PnFMods/SomeSkin/Main.py"],
    )];
    super::installed_units::mark_contested_units(&rm, &mut units, &installs, &catalog, "1", "g");
    assert!(
        !units
            .iter()
            .find(|u| u.name == "SomeSkin")
            .unwrap()
            .contested
    );

    // ANOTHER record claiming one of the unit's files (partial — the unit
    // keeps a file nobody claims) contests the tree.
    let installs = vec![
        ledger_record("battle.skin.some", &["PnFMods/SomeSkin/Main.py"]),
        ledger_record("other.mod", &["PnFMods/SomeSkin/Main.py"]),
    ];
    super::installed_units::mark_contested_units(&rm, &mut units, &installs, &catalog, "1", "g");
    assert!(
        units
            .iter()
            .find(|u| u.name == "SomeSkin")
            .unwrap()
            .contested
    );

    // FULL coverage by other records is WoWSP's own writing — quiet.
    let installs = vec![ledger_record(
        "other.mod",
        &["PnFMods/SomeSkin/Main.py", "PnFMods/SomeSkin/extra.xml"],
    )];
    super::installed_units::mark_contested_units(&rm, &mut units, &installs, &catalog, "1", "g");
    assert!(
        !units
            .iter()
            .find(|u| u.name == "SomeSkin")
            .unwrap()
            .contested
    );

    // Another install's records never count (different bin version)…
    let installs = vec![ledger_record("other.mod", &["PnFMods/Other/Main.py"])];
    super::installed_units::mark_contested_units(&rm, &mut units, &installs, &catalog, "9", "g");
    assert!(!units.iter().any(|u| u.contested));
    // …while on THIS bin the partial claim (extra.xml stays unclaimed)
    // contests only the tree it touches.
    super::installed_units::mark_contested_units(&rm, &mut units, &installs, &catalog, "1", "g");
    assert!(units.iter().find(|u| u.name == "Other").unwrap().contested);
    assert!(
        !units
            .iter()
            .find(|u| u.name == "SomeSkin")
            .unwrap()
            .contested
    );
    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn adoption_skips_the_boot_re_installer_and_the_manifest() {
    let tmp = std::env::temp_dir().join("wowsp_boot_adopt");
    let _ = fs::remove_dir_all(&tmp);
    let backup = tmp.join("res_mods.wowsp-purge-1");
    let live = tmp.join("res_mods");
    touch(&backup.join("PnFMods/ModsInstaller_4_3_1/Main.py"));
    touch(&backup.join("PnFMods/ModsInstaller_4_3_1/mods/Shot Timer.xml"));
    touch(&backup.join("PnFMods/SomeSkin/Main.py"));
    fs::write(
        backup.join("installed_mods.xml"),
        "<data><mod name=\"Shot Timer\"/><mod name=\"SomeSkin\"/></data>",
    )
    .unwrap();

    // Even the wowsp-only scope (SomeSkin known) must skip the installer.
    let adopted =
        purge::adopt_units(&backup, &live, &["SomeSkin".to_string()], &[], false).unwrap();
    let names: Vec<_> = adopted.iter().map(|a| a.name.clone()).collect();
    assert_eq!(names, vec!["SomeSkin".to_string()]);
    assert_eq!(adopted[0].name, "SomeSkin");
    assert!(live.join("PnFMods/SomeSkin/Main.py").is_file());
    // The boot re-installer never comes back …
    assert!(!live.join("PnFMods/ModsInstaller_4_3_1").exists());
    // … and neither does the foreign manifest (adoption copies candidate
    // paths only; installed_mods.xml is a scan marker — see adopt_units).
    assert!(!live.join("installed_mods.xml").exists());

    // The adopt-foreign scope skips the family just the same (any digit).
    let backup2 = tmp.join("res_mods.wowsp-purge-2");
    touch(&backup2.join("PnFMods/ModsInstaller_4_4_0/Main.py"));
    touch(&backup2.join("PnFMods/SomeSkin/Main.py"));
    let live2 = tmp.join("res_mods2");
    let adopted = purge::adopt_units(&backup2, &live2, &[], &[], true).unwrap();
    let names: Vec<_> = adopted.iter().map(|a| a.name.clone()).collect();
    assert_eq!(names, vec!["SomeSkin".to_string()]);
    assert!(!live2.join("PnFMods/ModsInstaller_4_4_0").exists());
    fs::remove_dir_all(&tmp).ok();
}

/// (2026-11-03) Hash verification + shared-registry carve-out:
/// - a claim whose recorded hash MATCHES the on-disk bytes is
///   verified coexistence — never contested;
/// - a claim whose recorded hash DIFFERS (someone overwrote) IS
///   contested;
/// - claims on shared registries (ForgeBlueprints/**,
///   installed_mods.xml, wowsp.toml) are excluded outright — entries
///   accumulate there by design (the live ModForge report).
#[test]
fn contested_verifies_recorded_hashes_and_skips_shared_registries() {
    use sha2::{Digest, Sha256};
    let tmp = std::env::temp_dir().join("wowsp_contested_hash");
    let _ = fs::remove_dir_all(&tmp);
    let rm = tmp.join("bin/1/res_mods");
    fs::create_dir_all(&rm).unwrap();
    let hex = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
    let verified = b"verified bytes";
    let overwritten = b"overwritten bytes";
    touch(&rm.join("PnFMods/SkinSkin/verified.txt"));
    fs::write(rm.join("PnFMods/SkinSkin/verified.txt"), verified).unwrap();
    touch(&rm.join("PnFMods/SkinSkin/overwritten.txt"));
    fs::write(rm.join("PnFMods/SkinSkin/overwritten.txt"), overwritten).unwrap();
    touch(&rm.join("PnFMods/SkinSkin/Main.py"));
    fs::write(rm.join("PnFMods/SkinSkin/Main.py"), "print(1)").unwrap();
    touch(&rm.join("ForgeBlueprints/Other.xml"));
    fs::write(rm.join("ForgeBlueprints/Other.xml"), b"<mod/>").unwrap();
    let catalog = tiny_catalog("battle.skin.skin", "SkinSkin");
    let mut units = classify_installed_root(&rm, Some(&catalog));
    assert_eq!(
        units
            .iter()
            .find(|u| u.name == "SkinSkin")
            .unwrap()
            .identity
            .as_deref(),
        Some("battle.skin.skin"),
    );

    let mut claimant = ledger_record(
        "other.pack",
        &[
            "PnFMods/SkinSkin/verified.txt",
            "PnFMods/SkinSkin/overwritten.txt",
            "ForgeBlueprints/Other.xml",
        ],
    );
    let mut hashes = std::collections::HashMap::new();
    hashes.insert("pnfmods/skinskin/verified.txt".to_string(), hex(verified));
    // The recorded hash for the overwritten file names DIFFERENT
    // bytes than what is on disk now.
    hashes.insert(
        "pnfmods/skinskin/overwritten.txt".to_string(),
        hex(b"some older bytes"),
    );
    claimant.hashes = Some(hashes);
    let installs = vec![
        claimant,
        ledger_record("other.pack2", &["ForgeBlueprints/Other.xml"]),
    ];
    super::installed_units::mark_contested_units(&rm, &mut units, &installs, &catalog, "1", "g");
    let unit = units.iter().find(|u| u.name == "SkinSkin").unwrap();
    // verified.txt matches its claimant's recorded hash — coexistence.
    assert!(
        !unit
            .contested_files
            .iter()
            .any(|f| f.contains("verified.txt")),
        "{:?}",
        unit.contested_files
    );
    // overwritten.txt matches nothing — the live contest.
    assert!(
        unit.contested_files
            .iter()
            .any(|f| f.contains("overwritten.txt")),
        "{:?}",
        unit.contested_files
    );
    // The shared registry is exempt outright.
    assert!(
        !unit
            .contested_files
            .iter()
            .any(|f| f.contains("ForgeBlueprints")),
        "{:?}",
        unit.contested_files
    );
    assert!(unit.contested, "a real overwrite must still contest");
    // The wire carries the concrete file list for the pane.
    assert_eq!(unit.contested_files.len(), 1);
}

// ── Custom import (自定义导入安装) ─────────────────────────────────────────

/// One throwaway source tree + staging dir for the custom-import tests.
fn custom_import_fixture(name: &str) -> (PathBuf, PathBuf, PathBuf) {
    let tmp = std::env::temp_dir().join(format!("wowsp_custom_import_{name}"));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    (tmp.join("source"), tmp.join("staging"), tmp)
}

#[test]
fn custom_import_webm_is_staged_as_the_1080p_tier() {
    use wowsp_tauri_shared::CustomImportKind;

    let (source, staging, tmp) = custom_import_fixture("webm");
    fs::create_dir_all(&source).unwrap();
    let clip = source.join("My Login.webm");
    fs::write(&clip, b"webm-bytes").unwrap();
    let progress = super::custom_import::Progress::new(None);

    let staged = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Video,
        &clip,
        None,
        None,
        &staging,
    )
    .unwrap();

    // The clip lands at the client's login-video path, bytes untouched.
    let written = staging.join("gui/video/login/main.webm");
    assert_eq!(fs::read(&written).unwrap(), b"webm-bytes");
    assert!(!staging.join("gui/video/login/main_low.webm").exists());
    // The plan the installer receives is the res_mods shape, named after the
    // user-facing clip (the staging folder is a uuid).
    assert_eq!(staged.plan.name, "My Login");
    assert!(
        staged
            .plan
            .entries
            .iter()
            .any(|entry| entry.to_rel == "gui")
    );
    // The 720p tier is a hint, never an error.
    assert!(
        staged
            .plan
            .warnings
            .iter()
            .any(|w| w.contains("main_low.webm")),
        "{:?}",
        staged.plan.warnings
    );

    // A `*_low` clip is the 720p tier instead, and the name drops the suffix.
    let low = source.join("ending_low.webm");
    fs::write(&low, b"low-bytes").unwrap();
    let low_staging = tmp.join("staging-low");
    let staged = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Video,
        &low,
        None,
        None,
        &low_staging,
    )
    .unwrap();
    assert_eq!(
        fs::read(low_staging.join("gui/video/login/main_low.webm")).unwrap(),
        b"low-bytes"
    );
    assert_eq!(staged.plan.name, "ending");

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn custom_import_probe_reports_the_shape_and_the_size() {
    use wowsp_tauri_shared::CustomImportKind;

    let (source, _staging, tmp) = custom_import_fixture("probe");
    fs::create_dir_all(&source).unwrap();
    let clip = source.join("intro.webm");
    fs::write(&clip, vec![0u8; 2048]).unwrap();

    let probe = super::custom_import::probe_custom(CustomImportKind::Video, &clip, None).unwrap();
    assert_eq!(probe.file_name, "intro");
    assert!(probe.is_file);
    assert_eq!(probe.size_bytes, 2048);
    assert_eq!(probe.structure, vec!["gui/video/login/main.webm"]);
    assert!(probe.problems.is_empty(), "{:?}", probe.problems);

    // A missing path is a PROBLEM (a quiet disabled "next"), never an error.
    let gone = super::custom_import::probe_custom(
        CustomImportKind::Video,
        &source.join("nope.webm"),
        None,
    )
    .unwrap();
    assert!(gone.problems.iter().any(|p| p.code == "missing"));
    assert!(gone.size_bytes == 0);

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn custom_import_without_ffmpeg_names_the_exact_command() {
    use wowsp_tauri_shared::CustomImportKind;

    let (source, staging, tmp) = custom_import_fixture("ffmpeg");
    fs::create_dir_all(&source).unwrap();
    let clip = source.join("intro.mp4");
    fs::write(&clip, b"mp4-bytes").unwrap();

    // The probe is deterministic here: the lookup is injected as None.
    let inspected =
        super::custom_import::inspect_custom(CustomImportKind::Video, &clip, None, None).unwrap();
    let problem = inspected
        .problems
        .iter()
        .find(|p| p.code == "missingFfmpeg")
        .expect("a non-webm source without ffmpeg is blocked");
    assert_eq!(problem.detail.as_deref(), Some("mp4"));
    // Both tiers are announced up front.
    assert_eq!(
        inspected.structure,
        vec!["gui/video/login/main.webm", "gui/video/login/main_low.webm"]
    );

    // The staging step refuses with the actionable message: the player cannot
    // load the container, and the exact commands are in the error.
    let progress = super::custom_import::Progress::new(None);
    let err = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Video,
        &clip,
        None,
        None,
        &staging,
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("ffmpeg"), "{err}");
    assert!(err.contains("libvpx-vp9"), "{err}");
    assert!(err.contains("scale=1920:1080:flags=lanczos"), "{err}");
    assert!(err.contains("scale=1280:720:flags=lanczos"), "{err}");
    assert!(err.contains("main_low.webm"), "{err}");
    assert!(err.contains("%LOCALAPPDATA%"), "{err}");

    // The ffmpeg presence flips the verdict: a found binary clears it.
    let inspected = super::custom_import::inspect_custom(
        CustomImportKind::Video,
        &clip,
        None,
        Some(Path::new("C:/tools/ffmpeg.exe")),
    )
    .unwrap();
    assert!(inspected.problems.is_empty(), "{:?}", inspected.problems);

    // An unsupported container is refused by name.
    let avi = source.join("intro.avi");
    fs::write(&avi, b"x").unwrap();
    let inspected =
        super::custom_import::inspect_custom(CustomImportKind::Video, &avi, None, None).unwrap();
    assert!(
        inspected
            .problems
            .iter()
            .any(|p| p.code == "unsupportedVideo" && p.detail.as_deref() == Some("avi")),
        "{:?}",
        inspected.problems
    );

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn custom_import_wraps_a_bare_voice_pack_under_banks_mods() {
    use wowsp_tauri_shared::CustomImportKind;

    let (source, staging, tmp) = custom_import_fixture("voice");
    fs::create_dir_all(&source).unwrap();
    fs::write(
        source.join("mod.xml"),
        "<AudioModification><Name>Hoshino</Name></AudioModification>",
    )
    .unwrap();
    fs::write(source.join("a.wem"), b"wem-a").unwrap();
    let progress = super::custom_import::Progress::new(None);

    // The <Name> label becomes the bank folder when no display name is typed.
    let staged = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Voice,
        &source,
        None,
        None,
        &staging,
    )
    .unwrap();
    assert!(staging.join("banks/mods/Hoshino/mod.xml").is_file());
    assert_eq!(
        fs::read(staging.join("banks/mods/Hoshino/a.wem")).unwrap(),
        b"wem-a"
    );
    assert_eq!(staged.plan.name, "Hoshino");
    assert_eq!(staged.plan.kind, ModKind::Voice);

    // A typed display name owns the bank folder (the spec's rule).
    let named = tmp.join("staging-named");
    let staged = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Voice,
        &source,
        Some("My Bank"),
        None,
        &named,
    )
    .unwrap();
    assert!(named.join("banks/mods/My Bank/mod.xml").is_file());
    assert_eq!(staged.plan.name, "My Bank");

    // A proper banks/mods tree is already compliant: copied as-is.
    let banks = tmp.join("source-banks");
    fs::create_dir_all(banks.join("banks/mods/Hoshino")).unwrap();
    fs::write(banks.join("banks/mods/Hoshino/mod.xml"), "<x/>").unwrap();
    fs::write(banks.join("banks/mods/Hoshino/b.wem"), b"wem-b").unwrap();
    let direct = tmp.join("staging-direct");
    let staged = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Voice,
        &banks,
        None,
        None,
        &direct,
    )
    .unwrap();
    assert!(direct.join("banks/mods/Hoshino/b.wem").is_file());
    assert!(
        staged
            .plan
            .entries
            .iter()
            .any(|entry| entry.to_rel == "banks")
    );

    // Neither layout is refused with the expected structure.
    let junk = tmp.join("source-junk");
    fs::create_dir_all(&junk).unwrap();
    fs::write(junk.join("readme.md"), "hi").unwrap();
    let err = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Voice,
        &junk,
        None,
        None,
        &tmp.join("staging-junk"),
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("banks/mods"), "{err}");

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn custom_import_texture_needs_a_res_mods_shaped_root() {
    use wowsp_tauri_shared::CustomImportKind;

    let (source, staging, tmp) = custom_import_fixture("texture");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("hull.dds"), b"dds").unwrap();
    let progress = super::custom_import::Progress::new(None);

    // A bare pile of .dds files carries no installable root.
    let probe =
        super::custom_import::probe_custom(CustomImportKind::Texture, &source, None).unwrap();
    assert!(
        probe.problems.iter().any(|p| p.code == "textureRoots"),
        "{:?}",
        probe.problems
    );
    assert_eq!(probe.structure, vec!["hull.dds".to_string()]);
    let err = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Texture,
        &source,
        None,
        None,
        &staging,
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("content/"), "{err}");
    assert!(err.contains("gui/"), "{err}");

    // One supported override root makes it installable.
    let shaped = tmp.join("shaped");
    fs::create_dir_all(shaped.join("content/gameplay/japan")).unwrap();
    fs::write(shaped.join("content/gameplay/japan/hull.dds"), b"dds-2").unwrap();
    let shaped_staging = tmp.join("staging-shaped");
    let staged = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Texture,
        &shaped,
        Some("My Textures"),
        None,
        &shaped_staging,
    )
    .unwrap();
    assert_eq!(
        fs::read(shaped_staging.join("content/gameplay/japan/hull.dds")).unwrap(),
        b"dds-2"
    );
    assert_eq!(staged.plan.kind, ModKind::Textures);
    assert_eq!(staged.plan.name, "My Textures");
    assert!(
        staged
            .plan
            .entries
            .iter()
            .any(|entry| entry.to_rel == "content")
    );

    // misc shares the root rule.
    let misc_probe =
        super::custom_import::probe_custom(CustomImportKind::Misc, &source, None).unwrap();
    assert!(misc_probe.problems.iter().any(|p| p.code == "textureRoots"));

    // A single wrapper folder is peeled (an extracted archive's naming layer).
    let wrapped = tmp.join("wrapped");
    fs::create_dir_all(wrapped.join("pack/content/particles")).unwrap();
    fs::write(wrapped.join("pack/content/particles/smoke.dds"), b"d").unwrap();
    let wrapped_staging = tmp.join("staging-wrapped");
    let staged = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Texture,
        &wrapped,
        None,
        None,
        &wrapped_staging,
    )
    .unwrap();
    assert!(
        wrapped_staging
            .join("content/particles/smoke.dds")
            .is_file()
    );
    assert_eq!(staged.plan.name, "pack");

    fs::remove_dir_all(&tmp).ok();
}

#[test]
fn custom_import_refuses_a_folder_for_the_video_kind() {
    use wowsp_tauri_shared::CustomImportKind;

    let (source, staging, tmp) = custom_import_fixture("video-dir");
    fs::create_dir_all(&source).unwrap();
    let probe = super::custom_import::probe_custom(CustomImportKind::Video, &source, None).unwrap();
    assert!(probe.problems.iter().any(|p| p.code == "notFile"));
    let progress = super::custom_import::Progress::new(None);
    let err = super::custom_import::stage_custom_import(
        &progress,
        CustomImportKind::Video,
        &source,
        None,
        None,
        &staging,
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("single video file"), "{err}");
    fs::remove_dir_all(&tmp).ok();
}

// ── probe strand watchdog (automatic new-build probe repair) ────────────────

/// A two-build install with the pin on one of them and the probe stranded
/// in a build of the caller's choosing.
fn strand_fixture(tag: &str, pin_build: &str, probe_build: Option<&str>) -> PathBuf {
    let root = std::env::temp_dir().join(format!("wowsp_probe_strand_{tag}"));
    let _ = fs::remove_dir_all(&root);
    let game = root.join("game");
    for build in ["100", "200"] {
        fs::create_dir_all(game.join(format!("bin/{build}/idx"))).unwrap();
        fs::create_dir_all(game.join(format!("bin/{build}/res_mods"))).unwrap();
    }
    fs::write(
        game.join("preferences.xml"),
        format!(
            "<preferences><last_server_version>15,10,0,{pin_build}</last_server_version></preferences>"
        ),
    )
    .unwrap();
    if let Some(build) = probe_build {
        let probe = game
            .join(format!("bin/{build}/res_mods"))
            .join(format!("PnFMods/{}", ingame_plugin::MOD_DIR));
        fs::create_dir_all(&probe).unwrap();
        fs::write(probe.join(ingame_plugin::MOD_ENTRY), b"probe").unwrap();
    }
    game
}

#[test]
fn assess_detects_stranded_probe_after_build_rotation() {
    let game = strand_fixture("rotated", "200", Some("100"));
    let strand = stale_migration::assess_probe_strand(&game).expect("rotation strand");
    assert_eq!(strand.target_build, 200);
    assert_eq!(strand.from_build, 100);
    assert_eq!(strand.state, stale_migration::StrandedProbe::Live);
    let expected_tail = format!(
        "bin{}200{}res_mods",
        std::path::MAIN_SEPARATOR,
        std::path::MAIN_SEPARATOR
    );
    assert!(strand.target_res_mods.ends_with(&expected_tail));
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn assess_is_quiet_when_the_target_tree_carries_the_probe() {
    // Older carrier AND a live target copy: the target wins, nothing to do.
    let game = strand_fixture("target_live", "200", Some("100"));
    let probe = game
        .join("bin/200/res_mods")
        .join(format!("PnFMods/{}", ingame_plugin::MOD_DIR));
    fs::create_dir_all(&probe).unwrap();
    fs::write(probe.join(ingame_plugin::MOD_ENTRY), b"probe").unwrap();
    assert!(stale_migration::assess_probe_strand(&game).is_none());
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn assess_is_quiet_without_an_older_carrier() {
    let game = strand_fixture("no_carrier", "200", None);
    assert!(stale_migration::assess_probe_strand(&game).is_none());
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn assess_ignores_a_newer_carrier_under_a_pinned_back_baseline() {
    // The client loads bin/100 (never had the probe); a NEWER staged tree
    // carries the probe — preload-mirror territory, not a strand.
    let game = strand_fixture("pin_back", "100", Some("200"));
    assert!(stale_migration::assess_probe_strand(&game).is_none());
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn assess_reports_a_disabled_strand_so_the_verdict_survives() {
    let game = strand_fixture("disabled", "200", Some("100"));
    let dir = game
        .join("bin/100/res_mods")
        .join(format!("PnFMods/{}", ingame_plugin::MOD_DIR));
    fs::rename(dir.join(ingame_plugin::MOD_ENTRY), dir.join("Main.py.bak")).unwrap();
    let strand = stale_migration::assess_probe_strand(&game).expect("disabled strand");
    assert_eq!(strand.state, stale_migration::StrandedProbe::Disabled);
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn repair_reinstalls_the_probe_into_the_rotated_tree_and_records_it() {
    let game = strand_fixture("repair", "200", Some("100"));
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let strand = stale_migration::assess_probe_strand(&game).expect("strand");
    let fixed =
        stale_migration::repair_probe_strand_core(&game.to_string_lossy(), &strand, &ledger)
            .unwrap();
    assert!(fixed);
    let target = game.join("bin/200/res_mods");
    assert!(
        target
            .join(format!(
                "PnFMods/{}/{}",
                ingame_plugin::MOD_DIR,
                ingame_plugin::MOD_ENTRY
            ))
            .is_file()
    );
    assert!(
        target
            .join("gui/unbound2/mods/WoWSPProbe.unbound")
            .is_file()
    );
    assert!(target.join("PnFModsLoader.py").is_file());
    // The repair re-arms the install verdict for the NEXT rotation.
    let record = stale_migration::read_probe_user_action(&ledger, &game.to_string_lossy())
        .expect("ledger record");
    assert_eq!(record.action, stale_migration::ProbeUserAction::Install);
    assert_eq!(record.build, 200);
    assert!(record.auto);
    // And the strand is gone.
    assert!(stale_migration::assess_probe_strand(&game).is_none());
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn repair_restores_a_disabled_strand_disabled() {
    let game = strand_fixture("repair_disabled", "200", Some("100"));
    let old = game
        .join("bin/100/res_mods")
        .join(format!("PnFMods/{}", ingame_plugin::MOD_DIR));
    fs::rename(
        old.join(ingame_plugin::MOD_ENTRY),
        old.join(format!("{}.bak", ingame_plugin::MOD_ENTRY)),
    )
    .unwrap();
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let strand = stale_migration::assess_probe_strand(&game).expect("strand");
    assert!(
        stale_migration::repair_probe_strand_core(&game.to_string_lossy(), &strand, &ledger)
            .unwrap()
    );
    // The target tree carries the probe as a DISABLED twin, never live.
    assert_eq!(
        stale_migration::stranded_probe(&game.join("bin/200/res_mods")),
        stale_migration::StrandedProbe::Disabled
    );
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn probe_action_ledger_roundtrip_and_corruption_tolerated() {
    let dir = std::env::temp_dir().join("wowsp_probe_ledger_roundtrip");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let root = "D:\\Games\\WoWS";
    stale_migration::write_probe_user_action(
        &dir,
        root,
        stale_migration::ProbeUserAction::Install,
        100,
        false,
    )
    .unwrap();
    let record = stale_migration::read_probe_user_action(&dir, root).expect("record");
    assert_eq!(record.action, stale_migration::ProbeUserAction::Install);
    assert_eq!(record.build, 100);
    assert!(!record.auto);
    // The last word wins: an uninstall verdict overwrites the install.
    stale_migration::write_probe_user_action(
        &dir,
        root,
        stale_migration::ProbeUserAction::Uninstall,
        100,
        false,
    )
    .unwrap();
    assert_eq!(
        stale_migration::read_probe_user_action(&dir, root)
            .unwrap()
            .action,
        stale_migration::ProbeUserAction::Uninstall
    );
    // A corrupt ledger reads as absent — the watchdog never blocks on it.
    fs::write(dir.join("probe-repair.json"), b"{not json").unwrap();
    assert!(stale_migration::read_probe_user_action(&dir, root).is_none());
    fs::remove_dir_all(&dir).ok();
}

/// A flexible multi-build install: arbitrary build dirs (all idx-carrying),
/// a pin, and probes placed as (build, live) pairs — the newest-carrier and
/// pin-target semantics need more than the two-build minimum.
fn strand_fixture_multi(
    tag: &str,
    pin_build: &str,
    builds: &[&str],
    probes: &[(&str, bool)],
) -> PathBuf {
    let root = std::env::temp_dir().join(format!("wowsp_probe_strand_{tag}"));
    let _ = fs::remove_dir_all(&root);
    let game = root.join("game");
    for build in builds {
        fs::create_dir_all(game.join(format!("bin/{build}/idx"))).unwrap();
        fs::create_dir_all(game.join(format!("bin/{build}/res_mods"))).unwrap();
    }
    fs::write(
        game.join("preferences.xml"),
        format!(
            "<preferences><last_server_version>15,10,0,{pin_build}</last_server_version></preferences>"
        ),
    )
    .unwrap();
    for (build, live) in probes {
        let dir = game
            .join(format!("bin/{build}/res_mods"))
            .join(format!("PnFMods/{}", ingame_plugin::MOD_DIR));
        fs::create_dir_all(&dir).unwrap();
        let name = if *live {
            ingame_plugin::MOD_ENTRY
        } else {
            "Main.py.bak"
        };
        fs::write(dir.join(name), b"probe").unwrap();
    }
    game
}

#[test]
fn assess_targets_the_pinned_build_even_when_a_newer_tree_is_staged() {
    // Steam-style pre-release: bin/300 is the newest staged tree, but the
    // pin still names 200. The strand target must be the PINNED tree — a
    // newest-tree target would install the probe into a build the client
    // never loads (the exact silent death this feature exists to prevent).
    let game = strand_fixture_multi(
        "pin_target",
        "200",
        &["100", "200", "300"],
        &[("100", true)],
    );
    let strand = stale_migration::assess_probe_strand(&game).expect("strand");
    assert_eq!(strand.target_build, 200);
    assert_eq!(strand.from_build, 100);
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn assess_restores_the_newest_older_verdict_not_the_oldest() {
    // 100 holds a LIVE copy, 150 a DISABLED one (turned off later). The
    // carrier search must take the NEWEST older verdict — restoring 100's
    // live copy would re-enable a mod the user had turned off.
    let game = strand_fixture_multi(
        "newest_verdict",
        "200",
        &["100", "150", "200"],
        &[("100", true), ("150", false)],
    );
    let strand = stale_migration::assess_probe_strand(&game).expect("strand");
    assert_eq!(strand.from_build, 150);
    assert_eq!(strand.state, stale_migration::StrandedProbe::Disabled);
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn probe_action_ledger_preserves_other_installs_entries() {
    let dir = std::env::temp_dir().join("wowsp_probe_ledger_multi");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    stale_migration::write_probe_user_action(
        &dir,
        "D:\\A",
        stale_migration::ProbeUserAction::Uninstall,
        1,
        false,
    )
    .unwrap();
    stale_migration::write_probe_user_action(
        &dir,
        "D:\\B",
        stale_migration::ProbeUserAction::Install,
        2,
        false,
    )
    .unwrap();
    assert_eq!(
        stale_migration::read_probe_user_action(&dir, "D:\\A")
            .unwrap()
            .action,
        stale_migration::ProbeUserAction::Uninstall,
        "writing B must not reset A's verdict"
    );
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn repair_failure_leaves_no_ledger_record() {
    let game = strand_fixture("repair_fail", "200", Some("100"));
    // A FILE at the destination's PnFMods path wedges the reinstall.
    let wedge = game.join("bin/200/res_mods/PnFMods");
    fs::create_dir_all(wedge.parent().unwrap()).unwrap();
    fs::write(&wedge, b"not a dir").unwrap();
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let strand = stale_migration::assess_probe_strand(&game).expect("strand");
    assert!(
        !stale_migration::repair_probe_strand_core(&game.to_string_lossy(), &strand, &ledger)
            .unwrap()
    );
    assert!(stale_migration::read_probe_user_action(&ledger, &game.to_string_lossy()).is_none());
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[tokio::test]
async fn watchdog_pass_skips_a_root_the_user_uninstalled() {
    let game = strand_fixture("watch_skip", "200", Some("100"));
    test_allow_game_root(&game.to_string_lossy());
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    stale_migration::write_probe_user_action(
        &ledger,
        &game.to_string_lossy(),
        stale_migration::ProbeUserAction::Uninstall,
        200,
        false,
    )
    .unwrap();
    let mut cooldowns = std::collections::HashMap::new();
    stale_migration::watch_roots_once(
        &[game.to_string_lossy().into_owned()],
        &ledger,
        &mut cooldowns,
    )
    .await;
    assert!(
        !game
            .join(format!(
                "bin/200/res_mods/PnFMods/{}",
                ingame_plugin::MOD_DIR
            ))
            .is_dir(),
        "the pass must not touch an uninstalled verdict"
    );
    assert!(cooldowns.is_empty());
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[tokio::test]
async fn watchdog_failure_cooldowns_the_root_for_the_next_pass() {
    let game = strand_fixture("watch_cooldown", "200", Some("100"));
    // NOT registered as a known root: the gated repair refuses, and the
    // root must cool down instead of retrying on every tick.
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let mut cooldowns = std::collections::HashMap::new();
    stale_migration::watch_roots_once(
        &[game.to_string_lossy().into_owned()],
        &ledger,
        &mut cooldowns,
    )
    .await;
    let key = super::super::game_detect::install_path_key(&game.to_string_lossy());
    assert!(
        cooldowns.contains_key(&key),
        "a failed repair must cool its root down"
    );
    assert!(
        !game
            .join(format!(
                "bin/200/res_mods/PnFMods/{}",
                ingame_plugin::MOD_DIR
            ))
            .exists()
    );
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[tokio::test]
async fn watchdog_pass_repairs_a_registered_strand_end_to_end() {
    let game = strand_fixture("watch_repair", "200", Some("100"));
    test_allow_game_root(&game.to_string_lossy());
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let mut cooldowns = std::collections::HashMap::new();
    stale_migration::watch_roots_once(
        &[game.to_string_lossy().into_owned()],
        &ledger,
        &mut cooldowns,
    )
    .await;
    assert!(
        game.join(format!(
            "bin/200/res_mods/PnFMods/{}/{}",
            ingame_plugin::MOD_DIR,
            ingame_plugin::MOD_ENTRY
        ))
        .is_file()
    );
    let record = stale_migration::read_probe_user_action(&ledger, &game.to_string_lossy())
        .expect("ledger record");
    assert_eq!(record.action, stale_migration::ProbeUserAction::Install);
    assert!(record.auto);
    assert!(cooldowns.is_empty());
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[tokio::test]
async fn gated_repair_honors_a_ledger_uninstall_verdict() {
    // The verdict is re-read UNDER the gate: a user uninstall that queued
    // ahead of the watchdog removes the live probe and writes its verdict
    // while we wait — the fresh absence plus the stranded older copy must
    // not read as a brand-new strand the repair instantly resurrects.
    let game = strand_fixture("gate_uninstall", "200", Some("100"));
    test_allow_game_root(&game.to_string_lossy());
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    stale_migration::write_probe_user_action(
        &ledger,
        &game.to_string_lossy(),
        stale_migration::ProbeUserAction::Uninstall,
        200,
        false,
    )
    .unwrap();
    let repaired = stale_migration::repair_probe_strand(&game.to_string_lossy(), &ledger)
        .await
        .unwrap();
    assert!(!repaired);
    assert!(
        !game
            .join(format!(
                "bin/200/res_mods/PnFMods/{}/{}",
                ingame_plugin::MOD_DIR,
                ingame_plugin::MOD_ENTRY
            ))
            .exists()
    );
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[tokio::test]
async fn gated_repair_repairs_when_the_verdict_allows() {
    let game = strand_fixture("gate_install", "200", Some("100"));
    test_allow_game_root(&game.to_string_lossy());
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    stale_migration::write_probe_user_action(
        &ledger,
        &game.to_string_lossy(),
        stale_migration::ProbeUserAction::Install,
        200,
        false,
    )
    .unwrap();
    let repaired = stale_migration::repair_probe_strand(&game.to_string_lossy(), &ledger)
        .await
        .unwrap();
    assert!(repaired);
    assert!(
        game.join(format!(
            "bin/200/res_mods/PnFMods/{}/{}",
            ingame_plugin::MOD_DIR,
            ingame_plugin::MOD_ENTRY
        ))
        .is_file()
    );
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn record_probe_user_action_stamps_the_pin_target_build() {
    // Three builds with a STAGED newest tree: the stamp must come from the
    // pin-aware target (200), not the newest dir on disk (300).
    let game = strand_fixture_multi(
        "ledger_stamp",
        "200",
        &["100", "200", "300"],
        &[("100", true)],
    );
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    stale_migration::record_probe_user_action_in(
        &ledger,
        &game.to_string_lossy(),
        stale_migration::ProbeUserAction::Install,
        false,
    );
    let record = stale_migration::read_probe_user_action(&ledger, &game.to_string_lossy())
        .expect("ledger record");
    assert_eq!(record.build, 200);
    assert_eq!(record.action, stale_migration::ProbeUserAction::Install);
    assert!(!record.auto);
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[test]
fn purge_carry_over_reinstalls_and_records_a_user_install() {
    let game = strand_fixture("purge_carry", "200", Some("100"));
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let carried =
        stale_migration::purge_probe_carry_over_core(&game.to_string_lossy(), &ledger).unwrap();
    assert!(carried);
    assert!(
        game.join(format!(
            "bin/200/res_mods/PnFMods/{}/{}",
            ingame_plugin::MOD_DIR,
            ingame_plugin::MOD_ENTRY
        ))
        .is_file()
    );
    // The verdict polarity is the load-bearing bit: a purge that wrote
    // Uninstall here would permanently ban the watchdog from every future
    // rotation — the exact silent death this feature exists to prevent.
    let record = stale_migration::read_probe_user_action(&ledger, &game.to_string_lossy())
        .expect("ledger record");
    assert_eq!(record.action, stale_migration::ProbeUserAction::Install);
    assert_eq!(record.build, 200);
    assert!(
        !record.auto,
        "a purge is a user-driven flow, not the watchdog"
    );
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[tokio::test]
async fn gated_repair_rereads_the_verdict_under_the_gate() {
    // The verdict re-read must sit AFTER the gate acquisition: a user
    // uninstall that runs while the watchdog waits for the gate removes
    // the live probe and writes its Uninstall verdict only once it holds
    // the gate — the loop's pre-read saw nothing, so the gate-side read is
    // the binding one. Holds the gate across the verdict write and asserts
    // the repair walks away: moving the re-read before the gate flips this
    // test into a resurrection.
    let game = strand_fixture("gate_race", "200", Some("100"));
    test_allow_game_root(&game.to_string_lossy());
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let root = game.to_string_lossy().into_owned();
    let holder_ledger = ledger.clone();
    let holder_root = root.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let holder = tokio::spawn(async move {
        let _gate = super::super::mod_catalog::mod_hub_gate().await;
        tx.send(()).unwrap();
        // Keep the gate long enough for the main task to park on it.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        stale_migration::write_probe_user_action(
            &holder_ledger,
            &holder_root,
            stale_migration::ProbeUserAction::Uninstall,
            200,
            false,
        )
        .unwrap();
    });
    rx.await.unwrap();
    let repaired = stale_migration::repair_probe_strand(&root, &ledger)
        .await
        .unwrap();
    holder.await.unwrap();
    assert!(
        !repaired,
        "the gate-side verdict re-read must see the uninstall"
    );
    assert!(
        !game
            .join(format!(
                "bin/200/res_mods/PnFMods/{}/{}",
                ingame_plugin::MOD_DIR,
                ingame_plugin::MOD_ENTRY
            ))
            .exists()
    );
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[tokio::test]
async fn gated_repair_reports_an_error_when_the_strand_persists() {
    // A wedged reinstall returns Ok(false) from the core — the gated layer
    // must convert a STILL-STRANDED tree into Err so the watchdog's
    // cooldown keeps the retry out of a hot loop. Deleting that conversion
    // strands the loop in a warn-per-tick spin on wedged trees.
    let game = strand_fixture("gate_wedge", "200", Some("100"));
    test_allow_game_root(&game.to_string_lossy());
    let wedge = game.join("bin/200/res_mods/PnFMods");
    fs::create_dir_all(wedge.parent().unwrap()).unwrap();
    fs::write(&wedge, b"not a dir").unwrap();
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let result = stale_migration::repair_probe_strand(&game.to_string_lossy(), &ledger).await;
    assert!(
        result.is_err(),
        "a wedged reinstall with a live strand must surface as Err"
    );
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

#[tokio::test]
async fn watchdog_cooldown_survives_a_second_pass() {
    // The cooldown is not just written, it is OBSERVED: the second pass
    // must skip the cooled root — a retry would refresh the timestamp to a
    // later instant, which this assertion forbids.
    let game = strand_fixture("watch_cooldown2", "200", Some("100"));
    // Not registered as a known root: the first pass fails and cools down.
    let ledger = game.parent().unwrap().join("ledger");
    fs::create_dir_all(&ledger).unwrap();
    let mut cooldowns = std::collections::HashMap::new();
    stale_migration::watch_roots_once(
        &[game.to_string_lossy().into_owned()],
        &ledger,
        &mut cooldowns,
    )
    .await;
    let key = super::super::game_detect::install_path_key(&game.to_string_lossy());
    let stamped = *cooldowns.get(&key).expect("cooldown after failure");
    stale_migration::watch_roots_once(
        &[game.to_string_lossy().into_owned()],
        &ledger,
        &mut cooldowns,
    )
    .await;
    assert_eq!(
        cooldowns.get(&key),
        Some(&stamped),
        "a cooled root must be skipped without refreshing the stamp"
    );
    fs::remove_dir_all(game.parent().unwrap()).ok();
}

//! Win-probability feature extraction.
//!
//! Decode a battle replay, walk it on a fixed time grid, and emit one row per
//! (replay, second) carrying the match state a win model needs plus the
//! battle's result label. Everything is side-relative: the model reads both
//! sides symmetrically and the label is the winning side, so the recorder's
//! own team never leaks into the features beyond the label's frame.
//!
//! Only the state that actually moves a battle is emitted: how many ships
//! each side still has, how much health is left, and who holds the capture
//! points. Ships are the whole cast — a killed ship is worth its remaining
//! health AND its hull, which is why both `alive` and `hp` are carried.

use anyhow::{Context, bail};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use wowsp_replay_core::caps::cap_points_of;
use wowsp_replay_core::meta::{
    client_version_for_decode, extract_descriptor_json, packet_stream_after_blocks, roster_from_raw,
};
use wowsp_replay_core::{assemble, decode_replay};

/// Snapshot cadence. 30 s is the same order as a capture flip, and keeps a
/// 20-minute battle to 40 rows — dense enough for a live readout, sparse
/// enough that neighbouring rows are not the same state twice.
const STEP_S: f32 = 30.0;
/// A battle shorter than this teaches nothing (a disconnect at spawn).
const MIN_DURATION_S: f32 = 120.0;

/// One side's aggregate at a snapshot instant.
#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideState {
    /// Ships still in the fight.
    pub alive: u32,
    /// Ships the side started with (the denominator for `alive`).
    pub roster: u32,
    /// Health still afloat, summed over the living ships. A ship that has
    /// not been observed yet contributes its last-known (or starting) value,
    /// so the number never dips because of a visibility gap.
    pub hp: f64,
    /// The side's total starting health (the denominator for `hp`).
    pub hp_max: f64,
    /// Capture points this side holds right now.
    pub caps: u32,
    /// Points this side is currently taking, summed over the contested ones
    /// (each contributes its progress fraction, 0..1).
    pub caps_progress: f64,
}

/// One snapshot: the state at `t` plus the result the whole file carries.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WinprobRow {
    pub replay_id: String,
    pub version: Option<String>,
    pub map: Option<String>,
    pub mode: Option<String>,
    /// Battle second of this snapshot.
    pub t: f32,
    /// The battle's full length in seconds.
    pub duration: f32,
    /// 1 when the recorder's side won, 0 when it lost. Only decidable
    /// battles are exported, so this is never missing.
    pub label: u8,
    /// `commonList[4]`: 1 extermination, 2 base, 8/12/13 points, 3 timeout.
    pub finish: Option<i64>,
    /// The recorder's side — `us` is that side, `them` the other.
    pub us: SideState,
    pub them: SideState,
}

fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let dir = args
        .next()
        .context("usage: winprob-extract <replay-dir> <out.jsonl>")?;
    let out = args
        .next()
        .context("usage: winprob-extract <replay-dir> <out.jsonl>")?;
    let mut paths: Vec<_> = std::fs::read_dir(&dir)
        .with_context(|| format!("reading {dir}"))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.extension().is_some_and(|ext| {
                let e = ext.to_string_lossy();
                e.eq_ignore_ascii_case("wowsreplay") || e.eq_ignore_ascii_case("korablireplay")
            })
        })
        .collect();
    paths.sort();
    let mut w = std::io::BufWriter::new(std::fs::File::create(&out)?);
    let (mut ok, mut skipped, mut rows) = (0u32, 0u32, 0u64);
    for path in &paths {
        match extract(path) {
            Ok(batch) => {
                use std::io::Write as _;
                for row in batch {
                    serde_json::to_writer(&mut w, &row)?;
                    w.write_all(b"\n")?;
                    rows += 1;
                }
                ok += 1;
            },
            Err(e) => {
                eprintln!("[skip] {}: {e:#}", path.display());
                skipped += 1;
            },
        }
    }
    use std::io::Write as _;
    w.flush()?;
    println!("{ok} battles, {skipped} skipped, {rows} rows -> {out}");
    Ok(())
}

/// Every snapshot of one battle. A battle whose result is undecidable or
/// whose decode lacks its roster is refused — it teaches nothing.
fn extract(path: &Path) -> anyhow::Result<Vec<WinprobRow>> {
    let bytes = std::fs::read(path).with_context(|| path.display().to_string())?;
    let replay_id = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let json = extract_descriptor_json(&bytes).context("descriptor")?;
    let raw: serde_json::Value = serde_json::from_str(&json).context("descriptor json")?;
    let lesta = path
        .extension()
        .is_some_and(|e| e.to_string_lossy().eq_ignore_ascii_case("korablireplay"));
    let client_version = client_version_for_decode(raw.get("clientVersionFromExe"));
    let stream = packet_stream_after_blocks(&bytes).context("packet stream")?;
    let mut candidates = HashSet::new();
    for v in roster_from_raw(path, &raw) {
        if v.ship_id > 0 {
            candidates.insert(v.ship_id as u32);
        }
    }
    let decoded =
        decode_replay(stream, &candidates, client_version.as_deref(), lesta).context("decode")?;
    let zone_entity_type = decoded.zone_entity_type;
    let caps = cap_points_of(&decoded);
    let grouped = assemble::group_by_entity(decoded);

    // ── the label ───────────────────────────────────────────────────────
    let results = grouped
        .battle_results
        .as_deref()
        .context("no BattleResults packet")?;
    let duration_json = raw.get("battleDuration").and_then(|v| v.as_i64());
    let outcome = wowsp_tauri_shared::replay_outcome_from_battle_results(results, duration_json)
        .context("undecodable BattleResults")?;
    let label = match outcome.result {
        wowsp_tauri_shared::BattleOutcome::Win => 1u8,
        wowsp_tauri_shared::BattleOutcome::Loss => 0u8,
        _ => bail!("undecidable outcome ({:?})", outcome.result),
    };
    let doc: serde_json::Value = serde_json::from_str(results)?;
    let common = doc.get("commonList").and_then(|c| c.as_array());
    let finish = common.and_then(|c| c.get(4)).and_then(|v| v.as_i64());
    let duration = common
        .and_then(|c| c.get(8))
        .and_then(|v| v.as_i64())
        .map(|s| s as f32)
        .filter(|s| *s > 0.0)
        .or(duration_json.map(|s| s as f32))
        .context("no battle duration")?;
    if duration < MIN_DURATION_S {
        bail!("battle too short ({duration:.0}s)");
    }

    // ── the cast: every ship, its side, its health ──────────────────────
    let mut by_entity: BTreeMap<i32, &wowsp_tauri_shared::EntityTrajectory> = BTreeMap::new();
    for tr in &grouped.trajectories {
        if tr.kind.as_ref().map(|k| k.entity_type) == Some(2) {
            by_entity.insert(tr.entity_id, tr);
        }
    }
    let team_of: HashMap<i32, u8> = grouped
        .arena_players
        .iter()
        .map(|p| (p.entity_id, p.team_id as u8))
        .collect();
    let recorder_side = grouped
        .arena_players
        .iter()
        .find(|p| p.is_self)
        .map(|p| p.team_id as u8)
        .context("no self entry in the arena roster")?;
    // A ship's starting health is its FIRST sampled value: the arena's
    // `max_health` is zero on these builds, and the first property update a
    // recorder sees is the ship at full health (or its first sighting).
    let mut starting_hp: HashMap<i32, f64> = HashMap::new();
    for (entity_id, tr) in &by_entity {
        if let Some(first) = tr.hp_samples.first() {
            starting_hp.insert(*entity_id, f64::from(first.value));
        }
    }
    let mut ships: Vec<(i32, u8)> = Vec::new();
    let (mut roster_us, mut roster_them, mut hp_max_us, mut hp_max_them) =
        (0u32, 0u32, 0.0f64, 0.0f64);
    for (entity_id, team) in &team_of {
        if !by_entity.contains_key(entity_id) {
            continue;
        }
        ships.push((*entity_id, *team));
        let max = starting_hp.get(entity_id).copied().unwrap_or(0.0);
        if *team == recorder_side {
            roster_us += 1;
            hp_max_us += max;
        } else {
            roster_them += 1;
            hp_max_them += max;
        }
    }
    if roster_us == 0 || roster_them == 0 {
        bail!("unjoined roster (us={roster_us} them={roster_them})");
    }

    // ── the capture points ──────────────────────────────────────────────
    // A zone's owner is its `cap_samples` value in the arena's team
    // namespace; its progress is `cap_progress` per mille. Zones the decode
    // found no geometry for still count if they streamed an owner.
    let mut zones: Vec<&wowsp_tauri_shared::EntityTrajectory> = Vec::new();
    for tr in &grouped.trajectories {
        // Only the capture ZONES carry the ownership/progress streams: a
        // ship's property 0 is a different quantity entirely, and reading
        // it as zone ownership used to hand one side 20+"points".
        let is_zone = tr.kind.as_ref().map(|k| k.entity_type) == Some(zone_entity_type);
        if is_zone && (!tr.cap_samples.is_empty() || !tr.cap_progress.is_empty()) {
            zones.push(tr);
        }
    }
    let _ = caps;

    let mode = raw
        .get("matchGroup")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let map = raw
        .get("mapDisplayName")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let version = raw
        .get("clientVersionFromExe")
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    let mut out = Vec::new();
    let mut t = STEP_S;
    while t <= duration {
        let mut us = SideState {
            roster: roster_us,
            hp_max: hp_max_us,
            ..SideState::default()
        };
        let mut them = SideState {
            roster: roster_them,
            hp_max: hp_max_them,
            ..SideState::default()
        };
        for (entity_id, team) in &ships {
            let Some(tr) = by_entity.get(entity_id) else {
                continue;
            };
            let side = if *team == recorder_side {
                &mut us
            } else {
                &mut them
            };
            let dead = tr.death_time.is_some_and(|d| d <= t);
            let hp_at = tr
                .hp_samples
                .iter()
                .take_while(|s| s.time <= t)
                .last()
                .map(|s| f64::from(s.value));
            if !dead {
                side.alive += 1;
                // A ship alive but not yet sampled keeps its starting health
                // — a visibility gap must not read as damage.
                side.hp += hp_at
                    .or_else(|| starting_hp.get(entity_id).copied())
                    .unwrap_or(0.0);
            }
        }
        for tr in &zones {
            // Owner: the last sample at/before t. The wire namespace is the
            // arena's absolute team slot, the same one `team_id` uses.
            let owner = tr
                .cap_samples
                .iter()
                .take_while(|s| s.time <= t)
                .last()
                .map(|s| i64::from(s.value));
            let progress = tr
                .cap_progress
                .iter()
                .take_while(|s| s.time <= t)
                .last()
                .map(|s| f64::from(s.value) / 1000.0)
                .unwrap_or(0.0)
                .clamp(0.0, 1.0);
            let side = match owner {
                Some(o) if o == i64::from(recorder_side) => &mut us,
                Some(o) if o == 0 || o == 1 => &mut them,
                _ => {
                    // Neutral or unknown: progress still matters, and it is
                    // the side that is taking it. Nobody's claim — skip.
                    continue;
                },
            };
            if progress <= 0.0 {
                side.caps += 1;
            } else {
                side.caps_progress += progress;
            }
        }
        out.push(WinprobRow {
            replay_id: replay_id.clone(),
            version: version.clone(),
            map: map.clone(),
            mode: mode.clone(),
            t,
            duration,
            label,
            finish,
            us,
            them,
        });
        t += STEP_S;
    }
    Ok(out)
}

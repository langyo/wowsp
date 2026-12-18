# WoWSP Roadmap

> This file tracks the high-level plan for WoWSP (World of WarShip Panel). It is
> living documentation — update it as work lands on `master`.

## Two operating modes

WoWSP is one binary with two modes, sharing the same frontend shell and a large
chunk of the Rust backend.

### Mode 1 — Standalone review (no game running)

Goal: open a `.wowsreplay` and watch the whole match rendered on a holographic
3D map, without launching World of Warships.

- **Game install detection.** On first launch WoWSP scans the Windows Uninstall
  registry for Wargaming / Lesta / 360 publisher entries (mirroring ApeRadar's
  `ConfigWindow.AutoDetectGamePath`), then also walks Steam library folders for
  `appmanifest_552990.acf` (Steam appid 552990 = World of Warships) — the case
  ApeRadar misses. The detected path is cached under `.wowsp-cache/`.
- **Replay loading.** A `.wowsreplay` starts with an 8-byte magic
  (`{0x12, 0x32, 0x34, 0x11}`), a 4-byte little-endian length, a JSON match
  descriptor block, then an encrypted packet stream. Phase 1 reads the
  descriptor (match type, map, roster, ship ids) — the same dual-format parser
  ApeRadar's `FileUtils.ReadTempArenaInfoFile` already handles. Phase 2 decodes
  the packet stream into per-entity position/heading/time events.
- **Holographic map (three.js).** Each map's geometry is converted to GLB by
  `scripts/model_convert/convert_map.py`; each ship hull is converted by
  `convert_ship.py`. The frontend `features/holographic/` renders the scene and
  scrubs the decoded event timeline. Adding a new map or ship = drop the source
  asset into `scripts/mock/fixtures/` and re-run the converter — no app change.
- **Realm detection.** Parsed from `<game_path>/profile/clientrunner.log`
  (`Selected realm:` line) so any optional Wargaming stat lookup hits the right
  region (ru/eu/na/asia/cn), exactly like ApeRadar's `Server.AutoDetectServer`.

### Mode 2 — In-game overlay (game running)

Goal: while you play, a transparent WoWSP window overlays both teams' rosters,
visible only while `Tab` is held.

- **Mod install.** WoWSP drops a small mod file into the game's `res_mods/` that
  launches the WoWSP executable when the game process starts (and exits it when
  the game exits). The overlay window is created transparent and always-on-top.
- **Live roster.** The game writes `<game_path>/replays/tempArenaInfo.json` the
  moment a battle loads. WoWSP polls that file (same mechanic as ApeRadar) and
  immediately has both teams' player names + ship ids.
- **Tab-triggered re-anchor.** Holding `Tab` is the only time the overlay is
  visible. On each Tab press WoWSP captures the game window, runs a lightweight
  detector to locate the team-list region in the center of the screen, and
  re-positions the rendered roster to sit exactly on top of it. Release Tab and
  the overlay hides again. This keeps CPU cost near zero outside Tab presses.

## Build infrastructure (done in this scaffold)

- [x] Cargo + pnpm workspace mirroring shittim-chest's desktop subset
- [x] Tauri 2 shell with `commands/{game_detect,replay,arena_info,overlay}.rs` skeletons
- [x] Vue 3 (TSX) + UnoCSS + co-located SCSS frontend, Pinia stores, vue-i18n (en + zhs)
- [x] three.js holographic-map skeleton + `useThreeScene` rAF composable
- [x] Python model-conversion scripts (`scripts/model_convert/`) with README
- [x] FastAPI mock backend (`scripts/mock/`) so the frontend can develop without the game
- [x] Playwright e2e harness — 5 test files, 13 `@pytest.mark.ui` test functions (15 collected cases with the two parametrized roster checks) driving the real webui against the FastAPI mock (`scripts/e2e/`, see its README); `ci.yml`'s `e2e` job runs the whole `-m ui` suite with `python -m pytest scripts/e2e -c scripts/pyproject.toml -m ui` — dispatch-only like every workflow under the trigger policy, not on PRs — plus lagrange docs (en + zhs), GitHub CI + community files
- [x] Pure SySL-1.0 license (Synthetic Source License, no BSL/change-date), signed langyo

## Feature milestones

M1–M9 are merged on `master`; M6's in-game auto-launch remains blocked by the
PnFMods sandbox (the shipped loader is real and heartbeats, but cannot launch
WoWSP — see its note below).

- [x] M1 — Real game-detection (registry + Steam + Lesta + 360), cached to AppData
- [x] M2 — Replay header parser (8-byte magic + JSON descriptor) end-to-end
- [x] M3 — Replay packet-stream decoder → per-entity event timeline
- [x] M4 — three.js holographic map renders one full match from a replay
- [x] M5 — Model converters produce GLB for maps + the full ship roster
- [ ] M6 — Mod installer: launches WoWSP with the game, transparent overlay window — **partial**: the transparent overlay window and its Tab-triggered capture are implemented under `packages/app/tauri/src/commands/overlay/`. `mod_install.rs` now installs a real, sandbox-conformant PnFMods mod (`packages/app/mod_templates/WoWSPLoader/Main.py`: `heartbeat.json`/`status.json` file bridge, `[tools."overlay.loader"]` config, legacy `WoWSP.py`/`PnFMods.py` cleanup, pre-release mirroring) instead of the placeholder marker files. It still does **not** launch WoWSP: the PnFMods sandbox exposes no process-launch API (imports are allowlisted, builtins whitelisted, no `subprocess`/`threading`), so the loader reports `launch = "unsupported"` and the auto-launch is blocked on a sandbox-provided hook.
- [x] M7 — `tempArenaInfo.json` polling → live roster in overlay mode
- [x] M8 — Tab-triggered capture + roster re-anchoring
- [x] M9 — Wargaming stat lookup (Vortex / WG Public API) + offline player-stats cache

## Pre-release checklist (initial 1.0.0)

- [x] Consolidated unmerged PRs; closed bot PRs
- [x] Repo references corrected (celestia-island → langyo), updater endpoints + mirrors
- [x] Docs site (lagrange) builds clean for all 9 languages; Pages serves CNAME-less at `langyo.github.io/wowsp/` (site.yml strips `_site/CNAME` by design)
- [x] Official website (vue3 tsx + scss + vite, `packages/website`) + GitHub Pages deploy
- [x] Auto-update: shun resolver with GitHub + mirror endpoints (`[package.metadata.shun.update]` in `packages/app/tauri/Cargo.toml`, `files = ["latest"]`); the release workflow uploads a plain `latest` version-marker file — no signed manifest
- [x] Installer: WebView2 bootstrapper embedded; NSIS three-mode install (local / USB / green)
- [x] GitHub Pages provisioned (`langyo.github.io/wowsp`); website + docs live
- [x] DNS: `wowsp.langyo.xyz` bound to the Cloudflare Worker (site shell + pairing relay); Pages stays the CNAME-less asset mirror at `langyo.github.io/wowsp/` (see `site.yml`)
- [x] First tagged release + model-pack `res-latest` assets

## Post-1.0 milestones

### M10 — Mod Hub (plugin/mod management)

Full design: `docs/en/designs/mod-hub.md` — its milestone table carries the
per-row code evidence. **The hub itself is no longer a plan**: the catalog,
installer, stale-bin migration and layered packs ship in the current 0.6.x
releases, so the rows
below track what is left of the original M10 scope, not the whole thing.
Skin & voice packs are the bulk of the ecosystem and are first-class
citizens; auxiliary mods and official mini-patches (IME fix, fonts) are the
foundation.

- [ ] M10.1 — Mod manifest (`wowsp.mod.toml`: id, version, game-version range, category, file map, SHA-256 hashes, previews) + GitHub Discussions resource-post template + index JSON schema — **partial**: the index JSON schema (see `scripts/mod_index.py`) and the front-matter conventions it parses are live; a package-level `wowsp.mod.toml` reader (`commands/mod_hub/package_manifest.rs`) landed but is not wired into install yet
- [ ] M10.2 — Generic installer: archive drag-in install, Aslain-compatible `res_mods/<version>/` writes, conflict detection, restore points, install records — **partial**: folder install does the Aslain-compatible writes, conflict warnings, pre-overwrite snapshots (`<data>/mods/restore/`) and the ledger record; a `.zip` / `.7z` source is still refused up front ("archive payloads need M10.2 unpack support"), so drag-in install is open
- [ ] M10.3 — Discussions indexer (scheduled Actions workflow → `mod-index.json` on `gh-pages`), shared by the website catalog and the in-app browser — **partial**: `.github/workflows/mod-hub-sync.yml` + `scripts/mod_hub_sync.py` / `scripts/mod_index.py` publish the index as the `mod-index.json` asset of the `mod-hub` release and the in-app catalog consumes it; the website side is missing (the `/mods` page is a marketing page, not a catalog) and the index lives on the release asset, not `gh-pages`
- [ ] M10.4 — Version-migration engine: game-update detection, classified auto-migration / community-confirmed / unverified flow, one-click rollback — **partial**: detection and one-click migrate landed (`mod_hub_stale_versions`, `mod_hub_migrate_stale_bin`, `mod_hub_migration_plan` / `mod_hub_migration_execute`, MigrateWizard, tree version stamp, manual version baseline); the version guard warns rather than blocks, and the classified flow plus one-click rollback are still open
- [ ] M10.5 — Content browser: skin/voice categories with previews & audition, batch install, resumable downloads; CC0-only index — **partial**: categorized browsing, screenshot/clip/payload previews and voice audition are live, as is the one-click update batch over pending installs; multi-select batch install across entries and the CC0-only gate are open; mod-package downloads resume from a content-addressed part across install, preview and stage passes
- [x] M10.6 — Aslain migration assistant: DONE via tiered pairing + register-and-reinstall takeover (install cuts the pack's manifest rows)

> **WebView2 note:** the installers ARE shun-built now (the custom
> installer shell is retired; `packages/installer/shun.toml.template` is
> the whole configuration). The `-webview2` flavor carries the Evergreen
> offline runtime: shun's shell silently installs it on runtime-less
> machines and, failing that, degrades to its egui face with the
> missing-runtime warnings and Microsoft's official download link
> (`[webview2] evergreen-installer`, both knobs default on). The lite
> flavor carries nothing — discovery no-ops, the same egui degrade
> covers it. The app publishes the shipped resource pack into its cache
> root on first launch (`resource_pack.rs`), and silent/unattended runs
> (updater flow) stay fully headless: explicit `--shortcut-*` answers
> honored, `launch-after-install = "always"` puts the app back.

### M11 — Cache mesh (self-hostable server, lookup cache, peer sync)

Full design: `docs/en/designs/cache-mesh.md`. One contract, three
server shapes (Cloudflare Worker, native binary, Vercel edge)
exchanging content-verified cached stats blocks; clients gain a
cache-server setting and a lookup transport hook.

- [x] Contract + `relay-core` policy core (allowlist/TTL/CID tables, canonical request line, envelope `line` verification anchor) (#2063)
- [x] Worker namespaces: lookup/blocks/peers handlers, R2 block store, `LookupRate` DO, edge-cached peers list, `LOOKUP_ENABLED` off-switch (#2067)
- [x] Vercel edge adapter (HTTP-only TS subset, Upstash KV + memory fallback) (#2065)
- [x] native server + client pane (`relay-server` crate #2068; 缓存服务器 settings pane and lookup transport hook #2074)

## Release notes history

### M4 state / known gaps

- Bottom-right minimap draws the game's own minimap art (water+land composite
  from `scripts/model_convert/extract_minimaps.py`) with ship dots projected
  via the map's *minimap* world bounds (`minimaps.json`, `(chunks-4)*100` —
  the terrain GLB rect is 2 chunks wider per side than the minimap art).
- Terrain GLBs keep real seabed depth (`wowsunpack export-map
  --keep-submerged` no longer clamps to sea level), so the contour shader's
  bathymetric bands render; a deep-sea floor plane hides the terrain edge.
- Entity z is mirrored into three.js space (`z' = -z`, yaw → `PI - yaw`) to
  match the GLBs' right-handed export; verified against terrain heights.
- Entity -> roster join: the EntityCreate state blob embeds the ship's
  GameParams id, so `read_replay_positions` scans it against the descriptor
  roster shipIds (`EntityKind.shipId`). The packet-level `vehicleId` field is
  a per-version constant (7770/10513) and useless for joins. Duplicate
  shipIds (mirror picks, bots) are broken by spawn-side centroids in the
  frontend. Team roles and ship models resolve for every player; a
  pathological 3+-way same-ship mirror may still swap player *names* within
  the same team, never team colors.
- The recorder's own ship emits no Position (0x0a) packets; its transform
  arrives on the PlayerPosition packet instead (0x2c on current clients,
  0x2b on older ones — Monstrofil `replays_unpack` `PlayerPosition.py`). The
  decoder merges both packet ids into the entity's trajectory, so the white
  self marker/label renders like any other ship.
- Ship HP is the EntityProperty `health` field, encoded as an f32 in a 4-byte
  value (index 28 on 14.5, 29 on 0.11.x — drifting per version). The int
  properties at 20/21 look HP-ish by magnitude but are noise (they alternate
  every tick and jump +86% in one step). `detect_hp_property` scores every
  index under both int and float interpretations — plausible range, first
  sample >= 0.8 * entity max (streams open with a full-health sync), no
  single-step increase above 35% of max — and rounds float HP to u32 for the
  wire. Labels show a role-tinted HP bar plus current/max HP (absolute, no
  delta); maxHp is the entity's own stream peak (battle-accurate incl.
  event-mode scaling), never the encyclopedia's stock hull value.
- Complete offline ship-name DB: `webui/src/data/ship_names.json` (1202
  ships) baked from GameParams (id/index/level/species/nation) +
  `res/texts/<lang>/LC_MESSAGES/global.mo` (IDS_<index> -> localized name)
  by `scripts/model_convert/extract_ship_names.py`, covering all 9 WG
  languages incl. event/clone ships the WG encyclopedia misses. Labels and
  the Tab roster resolve names through encyclopedia -> offline DB -> model
  DB; tier/type icons also come from the offline DB when the encyclopedia
  lacks the ship.
- Active battle area: camera fit and the minimap use ship + capture-zone
  bounds (planes/torpedoes ignored — they roam past the border). When the
  active area covers under 70% of the map (brawls/events with a restricted
  border, e.g. a 1v1 fighting inside a 600x600 area), the minimap crops the
  game art to that region and re-projects dots instead of showing the whole
  map with dots compressed in a corner.
- Aircraft/squadrons (entityType 4) position via the 0x2a packet (same
  32-byte layout as PlayerPosition); rendered as a lightweight THREE.Points
  cloud on the map and cyan dots + patrol polylines on the zoomed minimap.
  NOTE: on current clients entityType 4 is SmokeScreen, not aircraft — see
  the smoke entry below; squadrons arrive as avatar methods instead
  (receive_addSquadron / receive_updateSquadron), not yet rendered.
- Sink detection: the EntityDestroy (0x06) packet is absent on modern
  clients; death_time is inferred from the float HP stream reaching 0.
  Sunk ships vanish from the 3D scene (grey dot remains on the minimap), a
  kill feed shows "+1" per sink, and the scoreboard estimates score as
  kills + held cap points (WoWS doesn't stream score packets into replays).
- Capture zones: ownership (capSamples prop 0: 0=neutral, 1=ally, 2=enemy)
  drives the A/B/C letters in the top bar; the 40s capture window before
  each ownership change is approximated as "capturing" with a live countdown
  under the letter (replays only log ownership changes, not tick progress).
- Top scoreboard: score + alive counts per team, cap letters with capture
  countdowns, and elapsed/remaining/total time (click to cycle).
- First-person follow: clicking a ship label selects it (dashed outline);
  the camera then tracks the ship from behind along its heading. Click the
  empty scene to release.
- Zoomed minimap: clicking the minimap opens a full-map overlay with per-ship
  trails (toggleable), class glyphs, sunk grey dots, and aircraft patrol
  paths.
- Ship labels: semi-transparent background, anti-overlap stacking, clickable,
  and HP shows encyclopedia hull health for ships without an HP stream.
- Sea presentation: dark sea surface (translucent) over a near-black seabed
  floor so the water no longer reads bright blue; camera max distance raised
  so the whole map fits when zoomed out.
- Battle effects from the entity-method stream (0x08, decoded with the
  per-entity-type method tables): shell impacts (`receiveExplosions` on the
  avatar) render as expanding splash rings + impact flash; reconstructed
  shell flights draw a ballistic arc from the nearest ship that was aimed at
  the impact (muzzle velocity ~800 m/s estimate); torpedo launches
  (`shootTorpedo`) render as straight capsules with wakes (~33 m/s); smoke
  screens (entityType 4 = SmokeScreen) render as translucent grey cylinders
  at their expanding points (~90s life). Squadrons are not yet rendered
  (avatar receive_addSquadron / receive_updateSquadron carry their state).
- Not renderable from replay data (documented limitation): individual shells
  are never recorded as entities in replays (the client simulates them
  locally — even the in-game spectator sees no shells, only impacts), and
  storm/thunder cells have no streamed source. Both are approximated as
  above (arcs inferred from impact + launch aim) or skipped (storms).
- 3D trajectory lines removed; ship movement is readable via the zoomed
  minimap trails instead.
- Map-version drift: terrain GLBs and minimap art are baked from the current
  client, so replays from before a map rework (e.g. 2022 "North" vs 14.5)
  show tracks crossing islands. The mock fixture therefore uses a
  current-version replay. Not fixable without per-version terrain bakes.
- Capture zones (A/B/C rings + scorebar cap status) are missing on replays
  that carry no InteractiveZone (type 14) EntityCreate — e.g. the 0.11.0
  ranked fixture. Their zones live in the BattleLogic state blob / per-version
  entity defs, or in static scenario GameParams (scenarioConfigId).
- Dock maps Dock_Kure / Dock_Fjords fail the batch map bake (non-battle maps).

Each milestone was a focused PR; all of them now live on `master` (the `dev` branch is retired — see the branch rules in AGENTS.md).

## Known CI gaps

- ~~cargo-deny steps are disabled~~ Resolved (2026-09-02): the CI `deny` job
  installs the native cargo-deny binary via taiki-e/install-action instead of
  the dockerized action, which sidesteps both the rust-toolchain.toml
  (stable-musl) fetch failure and the action's deny.toml validator. pnpm
  audit still covers the npm side.
- ~~Rust steps never ran~~ Resolved (2026-09-02): the old single-job CI gated
  fmt/clippy/check/test on `runner.os == 'Windows'` while only ever running
  on ubuntu-latest; they now live in a dedicated `rust` job on
  windows-latest (windows-future 0.2.1 does not compile on Linux).

# Architecture

> **Version**: 0.6.13 — M1–M9 complete.

## Scope

WoWSP is a Cargo + pnpm monorepo: a Tauri 2 desktop shell (Rust) plus a Vue 3
frontend, with Python tooling for model conversion, a FastAPI mock backend, and
a lagrange documentation site.

| Component | Tech | Role | Status |
| --- | --- | --- | --- |
| **tauri** | Rust + Tauri 2 | Desktop shell: game detection, replay parsing, overlay capture | 🟢 Implemented |
| **tauri_shared** | Rust | Shared DTOs across the IPC boundary | 🟢 Implemented |
| **webui** | Vue 3 + Vite (TSX) | Frontend: replay review, holographic map, overlay roster | 🟢 Implemented |
| **mock** | Python + FastAPI | Mock backend for browser/e2e development | 🟢 Implemented |
| **model_convert** | Python | Ship/map native assets → GLB for three.js | 🟢 Implemented |
| **docs** | lagrange | Multilingual documentation site | 🟢 9 languages |

## Architecture diagram

```mermaid
flowchart TB
    subgraph desktop["WoWSP desktop (Tauri 2)"]
        webui["webui\nVue 3 + three.js"]
        shell["tauri shell\n(Rust)"]
        shell --> Detect["commands/game_detect.rs\nregistry + Steam"]
        shell --> Replay["commands/replay/\n.wowsreplay header + JSON"]
        shell --> Arena["commands/arena_info.rs\ntempArenaInfo.json poll"]
        shell --> Overlay["commands/overlay/\ncapture + window control"]
    end

    subgraph game["World of Warships"]
        Replays["replays/*.wowsreplay"]
        TempArena["replays/tempArenaInfo.json"]
        ClientLog["profile/clientrunner.log"]
    end

    webui <-->|"invoke(cmd, args)"| shell
    Replay --> Replays
    Arena --> TempArena
    Detect --> ClientLog

    subgraph convert["scripts/model_convert (offline)"]
        ShipConv["convert_ship.py"]
        MapConv["convert_map.py"]
        GLB[("GLB assets\nfor three.js")]
        ShipConv --> GLB
        MapConv --> GLB
        GLB -.->|"loaded at runtime"| webui
    end
```

## IPC contract

The webui reaches Rust only through the commands registered in
`packages/app/tauri/src/lib.rs` — the `tauri::generate_handler!` list; the
desktop `src/main.rs` is a thin wrapper around that lib bootstrap (the Android
entry point shares it). The command names live in
`packages/webui/src/rpc.ts`; the DTOs live in
`packages/app/tauri_shared/src/lib.rs`. The mock backend mirrors the same
command surface over HTTP under `/api/<cmd>` so the webui code path is identical
between desktop and browser.

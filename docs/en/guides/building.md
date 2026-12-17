# Building and Development Guide

> **Audience**: Contributors setting up a local WoWSP development environment.

## Prerequisites

| Tool | Minimum Version | Notes |
| --- | --- | --- |
| Rust | 1.85+ | Edition 2024; install via <https://rustup.rs> |
| Node.js | 22+ | Required by `engines` in `package.json`; CI uses 22 |
| pnpm | 11+ | `corepack enable && corepack prepare pnpm@latest --activate` |
| just | latest | `cargo install just` |
| Python | 3.11+ | For tooling + mock backend + model converters |
| Tauri CLI | 2+ | `cargo install tauri-cli` (needed for `cargo tauri dev`) |

Verify everything:

```bash
rustc --version    # >= 1.85
node --version     # >= 22
pnpm --version     # >= 11
just --version
python --version
```

## Clone and Bootstrap

```bash
git clone https://github.com/langyo/wowsp.git
cd wowsp
cp .env.example .env
just init          # cargo fetch + pnpm install + gen shaders + gen icons + fetch-models
```

> `just init` is not lightweight: the final `just fetch-models` step pulls the
> baked GLB model pack (~1.3 GB, cached — skipped on later runs when the local
> tree hash matches the published `res-latest` release).

## Development

```bash
just dev           # native: Vite + Tauri (full desktop shell)
just dev webui     # browser-only Vite (no Tauri commands — calls fail gracefully)
just dev mock      # FastAPI mock backend + Vite (frontend development without the game)
```

The mock backend (`scripts/mock/`) serves the same command surface as the Rust
side over HTTP under `/api`, so the frontend code path is identical between
desktop and browser.

## Quality gates

```bash
just fmt           # format Rust + TS imports
just lint          # fmt-check + clippy + pnpm lint + i18n parity
just check         # cargo check --workspace
just test          # cargo test --workspace (or `just test e2e` for Playwright)
just i18n-check    # validate i18n key parity (link URLs are en-US-only, shared via fallback)
just check-relay   # the standalone pairing-relay workspace: relay-core tests + wasm32 check + the native server's check/tests
```

## Building for release

```bash
just build            # build webui (Vite) + Rust shell (cargo, release by default)
just build package    # cargo tauri build — packaged app bundle, no installer flavors
just build installers # shun three-mode installers (full flavors bundle the model pack, lite fetches it on demand)
```

Frontend assets are emitted to `dist/webui/` and consumed by Tauri via
`frontendDist` in `tauri.conf.json`.

## Building the server

```bash
just build-server  # release-build the native wowsp-server (packages/pairing-relay, axum + SQLite)
just run-server    # run it locally (binds 127.0.0.1:8787 by default; see crates/relay-server/README.md)
```

The Cloudflare Worker builds via `npx wrangler deploy` from
`packages/pairing-relay` (the Deploy Site workflow does it on merges); the
Vercel adapter deploys from `packages/relay-vercel`. All three shapes are
covered in `guides/self-host-gateway.md`.

## Building for Android

The Android edition builds from source on a machine with the toolchain
below. `ci.yml` carries an `android` cargo-check lane (manual dispatch,
like every job in that workflow), and `release.yml` builds the slim
APK for every `v*` release, signing and attaching it only when the
`ANDROID_KEYSTORE_*` signing identity is configured (otherwise a
debug-flavored APK stays a workflow artifact) — see "CI and releases" at the
end of this section.

**Prerequisites**

- JDK 17 (the justfile defaults to a local Corretto 17; override with
  `JAVA_HOME`), Android SDK with platform 36 (`ANDROID_HOME`), and NDK
  **29.0.13846066** — the build the justfile pins and the one CI installs.
  tauri-cli 2.12+ honors `NDK_HOME` (2.11 always picked the newest NDK
  under `$ANDROID_HOME/ndk`), so the pin is what actually builds even when
  a newer NDK sits beside it; override `NDK_HOME` to build with another
  one, and stay on 29.x — 26.1's old-style clang `.cmd` wrappers break
  the cdylib link. `ANDROID_HOME`, `NDK_HOME` and `JAVA_HOME` are read
  from the environment when set (`env_var_or_default` in the justfile),
  so CI and other workstations only export the vars — no file edits.
- Rust target `aarch64-linux-android` (`rustup target add …`); the
  canonical build is single-ABI arm64-v8a.
- The checkout may live anywhere, but the **cargo target directory must be
  ASCII-only**: the NDK linker receives target paths as raw bytes and
  fails on non-ASCII (the classic `D:\源代码\…` GBK break, "cannot find
  version script"). The build exports `CARGO_TARGET_DIR` from
  `scripts/android_cargo_target.py` automatically (override with
  `WOWSP_ANDROID_CARGO_TARGET`), and `gradle.properties` sets
  `android.overridePathCheck=true` for the AGP side.

**Build**

```bash
just check-android                  # cargo check for the android target (fast sanity)
just build android-apk              # slim: portraits + pnpm webui + cargo tauri android build --apk --target aarch64
just build android-apk-release    # the signed release flavor (see Signing below)
```

The APK lands in `packages/app/tauri/gen/android/app/build/outputs/apk/`.
Debug builds sign with the local debug keystore automatically.

**Slow dependency downloads (mainland China)**

Gradle pulls buildscript, plugin and library artifacts from Maven Central
and Google, which can be slow or time out at the TLS handshake from mainland
China. The Android recipes install an init script
(`gen/android/mirrors.init.gradle.kts`, via `scripts/android_gradle_mirror.py`)
into `<GRADLE_USER_HOME>/init.d/` that points every upstream repository at
its Aliyun mirror IN PLACE, so the `gradlew` that `cargo tauri android build`
shells out to picks it up with no extra flags. `just build android-mirror`
reports the state, `just build android-mirror uninstall` removes it, and
`WOWSP_GRADLE_MIRROR=0` disables it for one build. CI never installs it
(GitHub runners sit next to the upstreams).

**Signing the release APK**

`gen/android/app/build.gradle.kts` reads the release identity from
`gen/android/key.properties` — a gitignored file with the standard Android
Studio keys:

```properties
storeFile=/absolute/path/to/wowsp-release.jks
storePassword=<your-password>
keyAlias=wowsp
keyPassword=<your-password>
```

The `WOWSP_KEYSTORE_PATH` / `WOWSP_KEYSTORE_PASSWORD` / `WOWSP_KEY_ALIAS` /
`WOWSP_KEY_PASSWORD` environment variables override each key, which is how
CI injects the identity from repository secrets without ever writing the
file. When all four values resolve — from either source — the release build
(release is the default; there is no `--release` flag) produces a signed APK; when neither source is complete, the release
buildType keeps no signing config, gradle emits an **unsigned** APK and the
build log says so loudly — never a "release" silently signed with the
debug key. `key.properties` and every `*.jks` / `*.keystore` under
`gen/android` are gitignored, so neither the passwords nor the keystore
ever enter the tree (AGENTS.md §7). Generate a keystore with `keytool`
from the JDK and point `storeFile` at it:

```bash
keytool -genkeypair -v -keystore wowsp-release.jks -alias wowsp -keyalg RSA -keysize 4096 -validity 10000
```

**CI and releases**

- `ci.yml` → the `android` job (manual `workflow_dispatch`) installs the
  pinned NDK on a Windows runner and runs the same `cargo check` as
  `just check-android`. It is a hard gate: a red check fails the job.
- `release.yml` → the `android-apk` job runs on every `v*` tag, builds the
  slim arm64-v8a APK and attaches `WoWSP_<version>_arm64-v8a.apk` to the
  release. The signing identity comes from the `ANDROID_KEYSTORE_BASE64`,
  `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and
  `ANDROID_KEY_PASSWORD` repository secrets (the keystore is decoded to a
  runner temp file and handed to gradle as the `WOWSP_KEYSTORE_*`
  variables). With any of them missing the job still builds a
  debug-flavored APK and keeps it as a workflow artifact with a warning —
  it never publishes a debug-cert APK to the release. The job sits beside
  the Windows publish chain (nothing `needs` it), so a failing or slow
  Android build never delays the Windows installers.

**The shared mobile facility**

`celestia-devtools mobile doctor` audits the whole surface (JDK/SDK/NDK,
the NDK newest-wins trap, ASCII compliance of every path involved), and
`celestia-devtools mobile build wowsp-android` wraps the same justfile
flow with that audit plus a pinned ASCII target dir. When the facility
drives a build it exports `WOWSP_ANDROID_CARGO_TARGET`, so this repo's
own resolver and the shared one converge on the same directory by
construction; standalone `just`/Android Studio builds keep using the
resolver below (the two implementations are deliberately lockstep).

## Common issues

- **`icons/icon.ico` not found** — run `just gen icons` (regenerates from
  `docs/logo.webp` via `cargo tauri icon`).
- **`frontendDist` path doesn't exist** — run `just build webui` first, or
  `just dev` for the dev server.
- **No replays found** — set `WOWSP_GAME_PATH` in `.env` to your World of
  Warships install, or pass `dir=` explicitly.

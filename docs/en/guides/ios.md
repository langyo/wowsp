# iOS (Tauri 2) — port preparation

> **Status: preparation only — nothing here has been built or run on iOS.**
> The maintainers develop on Windows and no macOS machine is in the regular
> loop, so this page records what landed in the repository to make a Tauri 2
> iOS build *possible*, how to drive that build, and the port checklist the
> first person with a Mac has to work through. Treat every claim about device
> behavior as unverified until that checklist is done.

## Prerequisites

iOS is the one target this project cannot build on its own hardware:

| Tool | Notes |
| --- | --- |
| macOS (current enough for the Xcode below) | Xcode and the iOS SDKs only run on macOS; a Windows or Linux machine cannot produce an iOS build at all. |
| Full Xcode (not just the Command Line Tools) | `xcodebuild`, the iOS SDK, simulators and the signing/export toolchain; `cargo tauri ios init` generates an Xcode project. |
| CocoaPods | The generated `gen/apple` workspace integrates Tauri's Swift/ObjC runtime through CocoaPods. |
| Apple Developer Program | A free account can run on a personal device for 7 days at a time; TestFlight and App Store distribution need the paid program. |
| Rust targets | `rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios` — devices (`aarch64-apple-ios`), Apple-Silicon simulators (`aarch64-apple-ios-sim`), Intel simulators (`x86_64-apple-ios`). |
| `cargo install tauri-cli` | `cargo tauri ios …` drives Xcode under the hood. |
| Repo toolchain | Node 22+, pnpm 11+, Python 3.11+ as in [building.md](./building.md). |

## What landed in the repository

Three pieces, all inert on every other target:

1. **A TLS arm for iOS in `packages/app/tauri/Cargo.toml`.** The desktop
   dependency table is `cfg(not(any(target_os = "android", target_os = "ios")))`
   and already excluded iOS, but nothing replaced `reqwest` there — an iOS
   build had *no* HTTP client and failed to compile. The new
   `[target.'cfg(target_os = "ios")'.dependencies]` table mirrors the Android arm
   feature for feature: `reqwest` with `rustls-no-provider` (ring as the crypto
   provider — no aws-lc-rs, so no NASM/CMake toolchain) plus `http`. Desktop
   keeps its SChannel `native-tls` build untouched.
2. **The startup ring install widened in `packages/app/tauri/src/lib.rs`.**
   `rustls-no-provider` compiles no default crypto provider, so `run()` installs
   ring as the process default before the first HTTPS client is built. The
   block was `cfg(target_os = "android")`; it is now
   `cfg(any(target_os = "android", target_os = "ios"))`. The gateway's `wss://`
   client installs the same provider lazily (`commands/gateway/ws.rs`), so both
   phone targets converge on ring.
3. **`packages/app/tauri/tauri.ios.conf.json`.** The platform overlay that
   `cargo tauri ios` merges over `tauri.conf.json`, modeled key for key on
   `tauri.android.conf.json`: the single `main` window only (no `tray-panel`
   window — no system tray on a phone), `visible: true`, `decorations: false`,
   and the asset-protocol scope extended with `$CACHE/**` so the downloaded
   resource pack is served over the asset protocol exactly like on Android.
   Keeping the same shape means `cargo tauri ios init` later only has to add
   `gen/apple`.

## The commands

On a Mac, from `packages/app/tauri`:

```bash
cargo tauri ios init --ci   # generates gen/apple (Xcode project + CocoaPods); --ci skips the prompts
cargo tauri ios dev         # debug build onto a simulator or a plugged-in device
cargo tauri ios build       # release build (see the flags below)
```

- `ios init` prompts for the Apple **team ID** used for signing and writes
  `gen/apple/` — which is **gitignored** in this repository (unlike
  `gen/android/`, whose `MainActivity.kt` and `build.gradle.kts` carry
  hand-maintained shell logic): no Mac is in the regular loop, so the
  sideload workflow regenerates it on every run. Signing material is never
  tracked either way. It wants an iOS icon set — `packages/app/tauri/icons/ios/`
  already exists from `cargo tauri icon`.
- The `ios` subcommand is **registered only on a macOS host** (tauri-cli
  cfg-gates it), so `cargo tauri ios …` on Windows or Linux reports
  `unrecognized subcommand` — that is expected, not a broken install.
- `ios dev` selects the destination with `--target`: `aarch64-apple-ios-sim`
  for an Apple-Silicon simulator, `aarch64-apple-ios` for a device.
- `ios build` produces an archive/`.ipa` through Xcode; `--export-method`
  selects the provisioning flavor (`app-store-connect` for TestFlight/App
  Store, `ad-hoc` or `development` for direct distribution) and `--open` hands
  the generated project to Xcode for an Organizer archive/upload instead. Run
  `cargo tauri ios build --help` for the current flag set — the CLI evolves
  faster than this page.
- Before any of that, `pnpm build` (Tauri's `beforeBuildCommand` runs it) must
  have produced `dist/webui`, which `tauri::generate_context!()` embeds.

## The Windows-developer reality

A Windows machine **cannot build iOS at all** — not by cross-compiling, not
with a VM: the iOS toolchain is macOS-only. The realistic routes are:

- **GitHub Actions `macos` runners — the sideload lane that exists today.**
  `.github/workflows/ios-sideload.yml` (manual `workflow_dispatch`, optional
  `ref` input) installs tauri-cli 2.13.0, runs `cargo tauri ios init --ci`,
  and builds an **unsigned** IPA with
  `cargo tauri ios build --target aarch64 --no-sign --export-method debugging`.
  `--no-sign` and `--archive-only` landed upstream in tauri-cli #15061
  (merged 2026-04-30) and are in 2.13.0. The IPA is a **workflow artifact**
  (30-day retention), never a release asset: it has not been verified on a
  device. `macos-latest` runners are Apple-Silicon, so the device target
  compiles natively; CocoaPods ships on the image.
- **Sideload tools** (AltStore / Sideloadly / JITStreamer) take that unsigned
  IPA and re-sign it with the user's own Apple ID — a free account gives a
  7-day certificate, a paid one a year. TrollStore installs it as-is on the
  iOS versions it supports. Re-signing rewrites the entitlements: nothing this
  app needs is entitlement-gated (no push, no associated domains, no keychain
  groups), so a plain re-sign is expected to work — UNVERIFIED on device.
  A TestFlight / App Store build (signed from secrets) is a separate lane
  that does not exist yet; the `just` recipes have no `ios` counterpart.
- **A maintainer with a Mac** running the commands above by hand. Simplest,
  and the only practical way to iterate on the port checklist.

Either way, the first builds will surface compile errors nobody on Windows
can see. Budget for that.

## TLS and ONNX gating

The Android recipes pass no cargo features, so the defaults (`custom-protocol`
+ `ai`) apply and `ort` links its prebuilt ONNX Runtime for
`aarch64-linux-android`. For iOS, start the same way and fall back if the link
step fails:

| Selection | Command | Effect |
| --- | --- | --- |
| Defaults (first try) | `cargo tauri ios build …` | `ai` on: `ort` links ONNX Runtime (`ort-sys` ships `aarch64-apple-ios` prebuilts). The DirectML probe reports unavailable — DirectML is Windows-only — and inference runs on the CPU/CoreML execution provider. |
| Without the runtime | `cargo tauri ios build … -- --no-default-features --features custom-protocol` | Drops `ort` entirely (`ai` is the only feature that links it); `get_runtime_capabilities` reports `aiInference: false`, exactly like the portable desktop flavor. Arguments after `--` go straight to cargo. |

Do **not** pass `--features portable`: that flavor bakes data-next-to-the-exe
mode in and carries desktop-only behavior of its own; on a phone its
`paths.rs` arm is `cfg(desktop)` and stays inert, so it buys nothing.

On the TLS side the stack is rustls + ring (above); the one remaining
Android-only TLS site is on the checklist.

## Port checklist — Android-only `cfg` sites

These sites gate on `target_os = "android"` where the real predicate is "this
is a phone", i.e. `cfg(mobile)` — the predicate Tauri's build script defines
for Android **and** iOS. They were deliberately **not** widened in this
change: nobody can compile for iOS from the Windows dev machines, so a blind
widening would be unverifiable. The first iOS session should work through
them in order:

| # | Site | What it gates today | Why it matters on iOS | Suggested predicate |
| --- | --- | --- | --- | --- |
| 1 | `packages/app/tauri/src/paths.rs:106` | `data_dir()`: Android → Tauri `app_data_dir()` (`<pkg>/files`, no `WoWSP` segment); otherwise (line 116) `dirs_next::data_dir()` + `WoWSP`. | On iOS the `not(android)` arm runs and `dirs-next` resolves the app **Documents** directory (iCloud-backed, visible in Files) with a stray `WoWSP` folder — the wrong place for app data. | `cfg(mobile)` / `cfg(not(mobile))` |
| 2 | `packages/app/tauri/src/paths.rs:131` | `cache_dir()`: Android → Tauri `app_cache_dir()`; otherwise (line 141) `dirs_next::cache_dir()` + `WoWSP`. | Same class of bug: iOS should use the purgeable app cache dir. | `cfg(mobile)` / `cfg(not(mobile))` |
| 3 | `packages/app/tauri/src/paths.rs:36` | `use tauri::Manager;` — the import the resolver paths need. | Follows #1/#2: becomes unused (a warning, and clippy runs with `-D warnings`) or needed depending on the widening. | same as #1/#2 |
| 4 | `packages/app/tauri/src/commands/network.rs:829` | `builder = builder.tls_certs_only(android_tls_roots())` — pins the rustls trust store to the bundled Mozilla roots (`res/ca-bundle.pem`) instead of reqwest's `rustls-platform-verifier` default. | The pin does not apply on iOS, so the client uses the platform verifier. Unlike Android (whose backend is JVM glue the app does not ship), the Apple backend is native Security.framework and may be the *better* trust source — decide on a Mac with a real HTTPS call, then widen this site or document the difference. | `cfg(mobile)` if widening |
| 5 | `packages/app/tauri/src/commands/network.rs:1096` | `fn android_tls_roots()` — the bundled-roots loader. | Compiled only when #4 is widened; rename to `mobile_tls_roots` at that point. | same as #4 |

Already correct for iOS without changes: the `lib.rs` ring install (widened
here), the `mobile_unsupported` markers, every `cfg(desktop)` gate (tray,
overlay window, single-instance, gateway publisher), the desktop-only
dependency table (which excludes both phone OSes), the gateway `wss://`
client's lazy ring install, and the webui's `isMobileApp()` — its UA regex
already matches `iPhone|iPad|iPod` (see the comment in `platform.ts` for the
iPadOS caveat).

## Known WKWebView risks for the three.js map

The iOS shell renders in **WKWebView**, not Chromium. The holographic map
(`packages/webui/src/features/holographic/useThreeScene.ts`) is plain WebGL;
expect these failure modes and reuse what the Android edition already does —
both mitigations live in the webui and apply on iOS unconditionally:

- **Memory limit → process termination → white screen.** iOS kills a
  foreground app's web content process when its memory passes the per-device
  limit (a few hundred MB on older iPhones). A three.js scene with a 3×
  device-pixel-ratio backing store is the classic trigger; when the content
  process dies, WKWebView shows a blank white page while the Rust side keeps
  running. The mitigation is the **DPR clamp** already in place:
  `useThreeScene.ts` caps `setPixelRatio` at
  `Math.min(devicePixelRatio × dpiZoom, 2)` (lines 121 and 155) and disables
  MSAA above an initial ratio of 1.25; the 2-D minimap painter clamps at 3
  (`minimapPainter.ts`). Verify on a low-memory device that the clamp holds
  after the GLB models load; a stricter cap keyed on `isMobileApp()` is the
  next lever.
- **Background rendering.** iOS suspends a backgrounded app, but a
  `requestAnimationFrame` loop that keeps scheduling frames burns battery and
  memory while it can. The **render-loop pause on hidden** already in place
  (`useThreeScene.ts` lines 273–303: `visibilitychange` → `stopLoop()` /
  `startLoop()`) is the Android phone degradation and is exactly what iOS
  needs; verify WKWebView fires `visibilitychange` when the app is backgrounded.
- **WebAssembly under CSP.** The meshopt GLB decoder instantiates WASM, and
  `tauri.conf.json`'s CSP allows it through the CSP3 keyword
  `'wasm-unsafe-eval'` (two unit tests at the bottom of `src/lib.rs` pin the
  keyword for WebView2). Check that the shipped WKWebView honors it; if it
  does not, the 3D models die exactly as they did on WebView2 in the
  2026-10-21 incident.
- **`env(safe-area-inset-*)`.** The webui's SCSS pads by these on phones; on a
  notched iPhone WKWebView reports them only with `viewport-fit=cover` in the
  viewport meta. Confirm the phone shell's top bar (hamburger/gear) sits
  below the status bar and the Dynamic Island — the class of issue
  `MainActivity.kt` fixes with WindowInsets on Android.
- **Clipboard and secure context.** The manual-locate paste button reads
  `navigator.clipboard`, which WKWebView only exposes in a secure context.
  Tauri's custom protocol origin is one, but it is worth a check on device.

## Signing via secrets (CI route)

Nothing signing-related is ever committed (AGENTS.md section 7). A CI
workflow would carry, as encrypted secrets:

- `APPLE_TEAM_ID` — the team identifier `ios init` asks for;
- an app-store **distribution certificate** as `BUILD_CERTIFICATE_BASE64`
  (the `.p12`, base64-encoded) plus `P12_PASSWORD`;
- the TestFlight **provisioning profile** as `BUILD_PROVISION_PROFILE_BASE64`
  (a `.mobileprovision`) when exporting with `app-store-connect`.

The job builds a temporary keychain, imports the `.p12`, installs the
profile, and runs `cargo tauri ios build --target aarch64-apple-ios
--export-method app-store-connect` with an export-options plist naming the
team; the resulting `.ipa` goes up through `xcrun altool --upload-app`,
Transporter or Xcode Organizer (verify which upload tool Apple currently
recommends). Device-run `development` builds can use Xcode's automatic signing
on a logged-in Mac instead. Treat this section as the design, not a tested
recipe.

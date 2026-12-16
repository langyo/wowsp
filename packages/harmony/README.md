# WoWSP HarmonyOS shell (ArkWeb) — UNTESTED SKELETON

> **Status: untested skeleton, generated 2026-12-15.** No HarmonyOS device,
> emulator or DevEco Studio run has validated anything in this directory.
> Every text file carries the same header comment (the strict-JSON resource
> files and the two placeholder PNGs cannot — see the file table below). The
> long-form guide is [`docs/en/guides/harmonyos.md`](../../docs/en/guides/harmonyos.md).

## What this is

A DevEco Studio project skeleton for HarmonyOS NEXT whose single page
(`entry/src/main/ets/pages/Index.ets`) hosts an ArkWeb `Web` component that
loads the **same webui production build** the Tauri shells embed
(`dist/webui`, the output of `pnpm build`) from the HAP's rawfile assets.
There is no Rust and no Tauri IPC in this target: it is the webui in its
**browser mode** inside a native full-screen shell, with the Android shell's
back bridge, system-bar safe-area padding and keyboard avoidance
(`gen/android/.../MainActivity.kt`) re-expressed in ArkTS.

Why an ArkWeb shell rather than a Tauri port (short version — the guide has
the full reasoning): the community `feat/open-harmony` branches of Tauri
are frozen on a v2.11.5 baseline (as surveyed 2026-12-15) with no mainline
timeline, while DevEco Studio runs on Windows — the one mobile target this
project can build on its own development machines.

## Layout

| Path | Role |
| --- | --- |
| `build-profile.json5` | Root hvigor profile (product `default`, API 5.0.0(12), `signingConfigs` empty — DevEco fills it locally). |
| `oh-package.json5`, `hvigorfile.ts`, `hvigor/hvigor-config.json5` | DevEco vendor scaffold (ohpm manifest + hvigor build entry/config). No runtime dependencies. |
| `AppScope/app.json5` | App identity: `bundleName` `com.langyo.wowsp` (the Tauri identifier), placeholder version, icon + label resources. |
| `AppScope/resources/base/element/string.json` | App label (`app_name`). Strict JSON — no header comment possible. |
| `AppScope/resources/base/media/app_icon.png` | **Placeholder** icon (solid dark rounded square) so DevEco sync passes; replace with the real logo before any store submission. Binary — no header comment possible. |
| `entry/build-profile.json5`, `entry/hvigorfile.ts`, `entry/oh-package.json5` | Entry module scaffold (Stage model). |
| `entry/src/main/module.json5` | Module config: `EntryAbility`, `pages/Index`, `ohos.permission.INTERNET` (the browser-mode webui calls the Wargaming API / GitHub / cache-mesh nodes directly). |
| `entry/src/main/ets/entryability/EntryAbility.ets` | `onWindowStageCreate`: `setWindowLayoutFullScreen(true)`, reads `TYPE_SYSTEM` / `TYPE_NAVIGATION_INDICATOR` / `TYPE_KEYBOARD` avoid areas, publishes them (vp) to `AppStorage`, re-reads on `avoidAreaChange`. |
| `entry/src/main/ets/pages/Index.ets` | The Web page: `javaScriptAccess(true)`, `domStorageAccess(true)`, `mixedMode(MixedMode.None)`, `onPageBegin/End`, `onConsole`, `onErrorReceive`, the `onInterceptRequest` rawfile server, the safe-area padding, and `onBackPress`. |
| `entry/src/main/resources/base/{element,profile,media}/*` | Module strings, start-window color, `main_pages.json`, **placeholder** `startIcon.png`. Strict JSON / binary — no header comment possible. |
| `entry/src/main/resources/rawfile/webui/` | The mirrored webui build (gitignored except `.gitkeep` + `README.md`). |
| `sync_webui.py` | Mirrors `../../dist/webui/**` into the rawfile dir (exact mirror, stale files removed, root placeholders preserved). `--dry-run` lists. |
| `.gitignore` | Ignores the mirrored build, DevEco/hvigor local state and build output, and signing material (`*.p12`, `*.cer`, `*.p7b`, `*.csr`, `*.pem`). |

## How the webui is served (read this before touching `Index.ets`)

`$rawfile('webui/index.html')` / `resource://rawfile/...` would NOT work for this
build, for two compounding reasons:

1. **Null origin.** Pages on the `resource://` scheme carry a null origin and
   the ArkWeb kernel blocks cross-origin sub-resource loads under the
   `file`/`resource` schemes — the official *Resolving Cross-Origin Resource
   Access* guide documents exactly this failure (the DevTools console shows a
   CORS policy error for the first `<script>`).
2. **Origin-rooted URLs.** `packages/webui/vite.config.ts` sets `base: '/'`, so
   the build emits absolute `/assets/...` references, and the router runs in
   history mode (`createWebHistory`). Both need a real origin with a root.

So the shell follows the guide's method 1: the Web component loads the
**virtual origin** `https://wowsp.local/index.html` and `onInterceptRequest`
answers every request under that origin from rawfile:

- `/` and extension-less paths (vue-router routes such as `/playtime`) serve
  `webui/index.html` — the history-mode fallback;
- existing files are served with a MIME type from their extension;
- missing files answer 404; `..` segments answer 403 (the interceptor is the
  only guard between the page and the rest of the rawfile tree);
- **every other URL returns `null`** and loads in the original (network) mode —
  the webui's API calls never touch the interceptor. Nothing under the
  virtual origin reaches the network; `.local` is reserved for mDNS (RFC 6762)
  and is never resolved.

`https://` also makes the page a secure context, which `resource://` would not
(clipboard API, `crypto.subtle`, ...).

## The platform gate — "browser-mode phone layout" today

The webui picks its transport in `packages/webui/src/transport/index.ts`:
`isNative() ? new TauriTransport() : new WebTransport()`. `isNative()` is
`'__TAURI_INTERNALS__' in window`, and `isMobileApp()`
(`packages/webui/src/utils/platform.ts`) additionally requires a phone user
agent (`Android|iPhone|iPad|iPod`). An ArkWeb shell has **no Tauri IPC**, so in
this shell:

- `isNative()` and `isMobileApp()` are **false** — the app runs the
  `WebTransport` browser path (the mock/`__WOWSP_NO_BACKEND__` surface; Tauri
  commands do not exist), and the **phone-APP feature gates do not apply**: the
  mobile-hidden settings sections, the `/playtime` route fold, the wallpaper and
  cache-report gates keyed on `isMobileApp()` all behave as on desktop;
- the **phone-layout breakpoint still applies**: the viewport is under 768 CSS
  px, so `isPhoneLayout()` and hikari's `useBreakpoint().isMobile` render the
  drawer / bottom-sheet layout.

That combination is what "browser-mode phone layout" means: phone layout,
desktop feature set, browser-mode transport. Some desktop-only UI will render
and then fail gracefully when invoked. `?mobileApp=1` (the dev override in
`platform.ts`) forces the phone-APP gates on for a visual check, but it is a URL
flag, not a shell signal.

**Follow-up (not in this PR; `platform.ts` is out of scope):** have the shell
announce itself so a future `isMobileShell()` can gate desktop-only features —
either a `window.__WOWSP_MOBILE_SHELL__` marker injected before page scripts
run (`javaScriptProxy` or `runJavaScriptOnDocumentStart`), or a UA token via
`WebviewController.setCustomUserAgent`. The marker is preferred: the Web
component reference documents that a custom UA set at first load can make
`accessBackward()` report `false` despite history entries — which would break
the back bridge.

## Build

Prerequisites: DevEco Studio 5.0.x (Windows is fine), a HarmonyOS NEXT device or
emulator with USB debugging, `hdc` (bundled with DevEco), and the repo toolchain
for the webui build (`pnpm build`).

```bash
pnpm build                             # -> dist/webui (the production build)
python packages/harmony/sync_webui.py  # -> entry/src/main/resources/rawfile/webui
```

Then in DevEco Studio: **File → Open** → `packages/harmony`, let it sync the
project (if the IDE flags the `5.0.0(12)` SDK strings or the hvigor model
version, accept its migration assistant — this skeleton has never been through
a sync), attach a signing config under **File → Project Structure → Signing
Configs** (automatic signing with a Huawei account is enough for a debug HAP),
then **Build → Build Hap(s)/APP(s) → Build Hap(s)**. The HAP lands under
`entry/build/default/outputs/default/`: with signing attached you get both
`entry-default-signed.hap` and `entry-default-unsigned.hap`; with the tracked
empty `signingConfigs` only the unsigned build exists — and **`hdc install`
refuses an unsigned HAP** (bundle manager error 9568320 `no signature file`).
Install the signed one with `hdc install <hap>` or run directly from the IDE.

The IDE is not required: the **Command Line Tools** package (Download Center)
bundles hvigor, ohpm, `hdc` and the SDK, and runs on Windows. With
`DEVECO_SDK_HOME=<CLT>/command-line-tools/sdk` on the environment and
`<CLT>/command-line-tools/bin` on `PATH`:

```bash
ohpm install --all                                  # project root and entry/
hvigorw assembleHap --mode module -p product=default -p buildMode=release --no-daemon
```

See `docs/en/guides/harmonyos.md` for the full route, the install and
`chrome://inspect` commands.

Set `WEB_DEBUGGING = true` at the top of `Index.ets` while developing to
inspect the page with `chrome://inspect` over `hdc`. Everything the page logs
is mirrored into HiLog under the `WoWSPShell` tag.

## Signing

HarmonyOS requires every HAP to be signed — debug builds included. The
material comes from **AppGallery Connect** (AGC): a certificate (`.cer`) and a
keystore (`.p12`, with its password) from *Users and Permissions → Certificates*,
and a provisioning profile (`.p7b`) from the app's *HarmonyOS APP* record whose
`bundleName` must equal the one in `AppScope/app.json5` (`com.langyo.wowsp`).
DevEco's *automatic signing* does all of this for debug builds after a Huawei
account login and writes the material under `~/.ohos/config`. A debug profile
is bound to device **UDIDs** (`hdc shell bm get --udid`; only those devices can
install), allows up to 100 devices, and is valid for a year (verified
developers) or 14 days (unverified). The `signingConfigs[].material` passwords
must be the CIPHERTEXT DevEco writes — a hand-written plaintext is rejected
(hvigor 00303116 / 00303117) — so a CI lane signs the `-unsigned.hap`
afterwards with the bundled `hap-sign-tool.jar` instead. Like the Android
keystore, **none of it is ever committed**:
`.gitignore` here drops `*.p12` / `*.cer` / `*.p7b` / `*.csr` / `*.pem`, and the
machine-local paths DevEco writes into `build-profile.json5` must stay out of
commits too (AGENTS.md section 7).

## Not wired yet

- **Version stamping.** `AppScope/app.json5` carries placeholder
  `versionCode`/`versionName`; nothing propagates the root `package.json`
  version into them yet (`scripts/sync_versions.py` has seven slots, this would
  be an eighth).
- **justfile recipe / CI lane.** The sync step is a plain Python call; no
  `just` recipe and no workflow builds the HAP yet. The route is documented
  and proven to exist (Command Line Tools + `hvigorw assembleHap` on Windows,
  then `hap-sign-tool.jar sign-app` with AGC material from secrets) — what is
  unverified is running it on a `windows-latest` runner and the signing with
  real material.
- **Real icons.** Both PNGs are generated placeholders.
- **On-device validation.** Everything above is untested: the interceptor, the
  avoid-area math, the back bridge, ArkWeb's WebGL behavior with the three.js
  map, and memory under the holographic scene.
- **The `isMobileShell()` marker** described in the platform-gate section.

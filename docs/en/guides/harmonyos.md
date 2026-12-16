# HarmonyOS NEXT (ArkWeb shell) — untested skeleton

> **Status: untested skeleton, generated 2026-12-15.** No HarmonyOS device,
> emulator or DevEco Studio run has validated any of this. The project files
> live in [`packages/harmony/`](../../packages/harmony/) and carry the same
> header; the project-local manual is
> [`packages/harmony/README.md`](../../packages/harmony/README.md). This page
> is the long-form reasoning plus the build and signing guide.

## Why an ArkWeb shell, not a Tauri port

- **The Tauri route is frozen upstream.** OpenHarmony support for Tauri lives
  in community `feat/open-harmony` branches of `tauri`, `wry` and `tao` (plus
  `cargo-mobile2`'s `feat/ohos`), pinned to the v2.11.5 baseline — the
  released crates have zero OHOS support, and the OpenHarmony cross-platform
  SIG's own November 2026 assessment records that no maintainer has advanced
  those branches since the end of July 2026, with no mainline timeline
  ([openharmony dev list](https://lists.openatom.io/hyperkitty/list/dev@openharmony.io/thread/BPBZLAJDQHTEUGYJK32ULJHXT54R3RTX/),
  [Eclipse newsletter, April 2026](https://newsroom.eclipse.org/eclipse-newsletter/2026/april/bridging-ecosystem-divide-bringing-ionic-and-tauri-openharmony)).
  Building a product on them means forking three crates and owning the port.
- **ArkWeb is a Chromium kernel.** The `Web` component renders with the
  Chromium-based ArkWeb engine — WebGL 2.0, WebAssembly, modern JavaScript —
  so the three.js holographic map, the meshopt decoder and the rest of the
  webui should run as they do in a desktop Chromium. (The kernel version
  follows the HarmonyOS release; verify on the target device.)
- **The webui already has a browser mode.** Without `__TAURI_INTERNALS__` the
  app runs `WebTransport` — the same path as `just dev webui` — so a shell that
  only needs to *display* the webui needs no Rust at all.
- **DevEco Studio runs on Windows.** It is the one mobile target this project
  can build on its own development machines: iOS needs a Mac, Android needs
  the NDK cross-toolchain. A HAP can be produced, signed and installed from a
  Windows PC.

The trade-off is explicit: no Tauri IPC means no Rust commands — the shell is
a browser-mode phone layout today (see the platform-gate caveat below).

## Build

Two routes; both need the webui built first (`pnpm build` → `dist/webui`).

### Command line (Windows is fine, no IDE needed)

The **Command Line Tools** package from the [Download Center]
(https://developer.huawei.com/consumer/cn/download/) bundles hvigor, ohpm,
`hdc` and the SDK — "HarmonyOS SDK 已嵌入命令行工具中，无需额外下载配置".
JDK 21 is required for Command Line Tools ≥ 26.0.0 (JDK 17 below). Set:

```bash
# <CLT> = the extracted command-line-tools directory
export PATH="$CLT/command-line-tools/bin:$PATH"      # hvigorw, ohpm
export DEVECO_SDK_HOME="$CLT/command-line-tools/sdk" # the only SDK variable the docs name
export HDC_HOME="$CLT/command-line-tools/sdk/default/openharmony/toolchains"
export JAVA_HOME=<jdk>
```

Then, from `packages/harmony` ([搭建流水线]
(https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/ide-command-line-building-app),
[hvigorw](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/ide-hvigor-commandline)):

```bash
python packages/harmony/sync_webui.py        # mirror dist/webui into rawfile/webui (exact; --dry-run lists)
ohpm install --all                            # in the project root and in entry/
hvigorw clean --no-daemon
hvigorw assembleHap --mode module -p product=default -p buildMode=release --no-daemon
```

`buildMode` defaults to debug for Hap/Hsp/Har and release for App; the
output lands in `packages/harmony/entry/build/default/outputs/default/`.
With signing configured you get BOTH `entry-default-signed.hap` and
`entry-default-unsigned.hap`; with `signingConfigs` empty (the tracked
state) only the unsigned build exists — which `hdc install` refuses (below).

### DevEco Studio

1. Mirror the webui as above.
2. Open `packages/harmony` (**File → Open**) and let it sync. The skeleton
   has never been through a sync: accept the migration assistant if it flags
   the `5.0.0(12)` SDK strings or the hvigor model version.
3. Attach signing under **File → Project Structure → Signing Configs** (tick
   *Automatically generate signature*, sign in with a Huawei account; the
   device must be connected).
4. **Build → Build Hap(s)/APP(s) → Build Hap(s)**, or press Run.

`WEB_DEBUGGING = true` at the top of `Index.ets` enables DevTools inspection
(`chrome://inspect` over `hdc`); page console output is mirrored into HiLog
under the `WoWSPShell` tag.

### Install and inspect

```bash
hdc list targets                                   # connect key
hdc shell bm get --udid                            # the UDID a debug profile binds
hdc install entry/build/default/outputs/default/entry-default-signed.hap
hdc shell aa start -a EntryAbility -b com.langyo.wowsp
```

DevTools over USB ([hdc](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/hdc),
[DevTools guide](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-debugging-with-devtools)):

```bash
hdc shell "cat /proc/net/unix | grep devtools"     # find the socket's <pid>
hdc fport tcp:9222 localabstract:webview_devtools_remote_<pid>
```

then open `chrome://inspect/#devices`, configure `localhost:9222`. The
`<pid>` changes on every app restart, so redo the forward after one.

## Signing

**An unsigned HAP cannot be installed** — not even by `hdc install`: the
bundle manager rejects it with error 9568320 `no signature file`, and the
pipeline doc states it outright ("推送的HAP必须是携带签名信息的"). Sideload
or store, every build is signed.

The material comes from **AppGallery Connect**: a debug certificate (`.cer`),
a keystore (`.p12`) and a debug provisioning profile (`.p7b`) whose
`bundleName` equals the one in `AppScope/app.json5` (`com.langyo.wowsp`, the
Tauri identifier). DevEco's automatic signing produces all of it for debug
builds after a Huawei account login and writes it under
`~/.ohos/config`. Debug-profile facts that shape a sideload
([申请调试证书](https://developer.huawei.com/consumer/cn/doc/app/agc-help-debug-cert-0000002283256797),
[申请调试Profile](https://developer.huawei.com/consumer/cn/doc/app/agc-help-debug-profile-0000002248181278),
[注册调试设备](https://developer.huawei.com/consumer/cn/doc/app/agc-help-add-device-0000001946142249)):

- the profile lists device **UDIDs**; only those devices can install,
  `hdc shell bm get --udid` reads one (error 9568423 otherwise);
- up to 100 devices per profile, 100 device registrations per account per
  year, at most 3 debug certificates per account;
- validity is 1 year for verified developers, 14 days unverified.

`build-profile.json5`'s `signingConfigs[].material` wants `storePassword` and
`keyPassword` as **ciphertext written by DevEco** — a hand-written plaintext
is rejected (hvigor errors 00303116 / 00303117), so that block is never
hand-edited. Before DevEco 26.0.1 it lands in the tracked
`build-profile.json5` (keep that diff out of commits); from 26.0.1 in
`.sign/sign-config.json5` (gitignored). A CI lane that cannot drive the IDE
signs the `-unsigned.hap` afterwards instead, with the bundled
`hap-sign-tool.jar` ([手动签名]
(https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/ide-signing-manual)):

```bash
java -jar hap-sign-tool.jar sign-app -keyAlias <alias> -signAlg SHA256withECDSA \
  -mode localSign -appCertFile debug.cer -profileFile debug.p7b \
  -inFile entry-default-unsigned.hap -outFile entry-default-signed.hap \
  -keystoreFile debug.p12 -keyPwd <pw> -keystorePwd <pw>
```

Like the Android keystore, **none of this is ever committed** (AGENTS.md
section 7): `packages/harmony/.gitignore` drops `*.p12`, `*.cer`, `*.p7b`,
`*.csr`, `*.pem` and `.sign/`, and the machine-local paths DevEco writes into
`build-profile.json5` must stay out of commits too.

## How the page is loaded

The build is served through `onInterceptRequest` under a **virtual HTTPS
origin** (`https://wowsp.local/`), not through `$rawfile()` or
`resource://rawfile/`. Two compounding reasons, both documented in the
README: pages on the `resource://` scheme carry a null origin and ArkWeb
blocks cross-origin sub-resource loads under the `file`/`resource` schemes
(the official *Resolving Cross-Origin Resource Access* guide — method 1 is
exactly this virtual-origin pattern); and the webui build itself needs an
origin root, since Vite emits absolute `/assets/...` URLs (`base: '/'`) and
vue-router runs in history mode. Extension-less paths get `index.html` (the
history-mode fallback); any URL outside the virtual origin returns `null` and
loads from the network, which is why `module.json5` declares
`ohos.permission.INTERNET`.

## The platform gate — browser-mode phone layout

The webui picks its transport in `packages/webui/src/transport/index.ts`:
`isNative() ? new TauriTransport() : new WebTransport()`. `isNative()` is
`'__TAURI_INTERNALS__' in window`, and `isMobileApp()`
(`packages/webui/src/utils/platform.ts`) additionally requires a phone user
agent (`Android|iPhone|iPad|iPod`). An ArkWeb shell has **no Tauri IPC**, so in
this shell:

- `isNative()` and `isMobileApp()` are **false**. The app runs the
  `WebTransport` browser path (the mock / `__WOWSP_NO_BACKEND__` surface —
  Tauri commands do not exist), and the **phone-APP feature gates do not
  apply**: the mobile-hidden settings sections (`stores/settingsUi.ts`), the
  `/playtime` route fold (`router/index.ts`), the wallpaper gate
  (`theme/useWallpaper.ts`), the cache-report gate (`stores/cache.ts`) and the
  encyclopedia load deadline all behave as on desktop.
- The **phone-layout breakpoint still applies**: the viewport is under 768 CSS
  px, so `isPhoneLayout()` and hikari's `useBreakpoint().isMobile` render the
  drawer / bottom-sheet layout.

That combination is what *browser-mode phone layout* means: phone layout,
desktop feature set, browser-mode transport. Some desktop-only UI renders and
then fails gracefully when invoked. (`?mobileApp=1`, the dev override in
`platform.ts`, forces the phone-APP gates on for a visual check — it is a URL
flag, not a shell signal.)

**Follow-up (not done — `platform.ts` was out of scope):** have the shell
announce itself so a future `isMobileShell()` can gate desktop-only features,
either by injecting a `window.__WOWSP_MOBILE_SHELL__` marker before page
scripts run (`javaScriptProxy` or `runJavaScriptOnDocumentStart`) or by a UA
token through `WebviewController.setCustomUserAgent`. The marker is preferred:
the Web component reference documents that a custom UA set at first load can
make `accessBackward()` report `false` despite history entries, which would
break the back bridge.

## What the shell mirrors from MainActivity.kt

- **Safe area.** `setWindowLayoutFullScreen(true)` in `onWindowStageCreate`,
  then the `TYPE_SYSTEM` / `TYPE_NAVIGATION_INDICATOR` avoid areas (plus the
  keyboard's `TYPE_KEYBOARD`) are read, converted with `px2vp` and published to
  `AppStorage`; `Index.ets` pads the `Web` component with them and re-reads on
  every `avoidAreaChange`. Same reasoning as the Android shell: the page's
  `env(safe-area-inset-*)` padding is not trusted for bar-only screens.
- **Keyboard.** The bottom padding is `max(indicator, keyboard)` — not the
  sum, because while the keyboard is up its inset already covers the indicator
  strip (the dead-band bug the Kotlin side documents).
- **Back bridge.** `onBackPress()` → `accessBackward()` → `backward()`, else
  hand the exit to the system (the equivalent of `finish()`). Hikari's back
  guards are real history entries, so a webview backward closes the topmost
  sheet/drawer exactly like the Kotlin path.
- **Dark backing.** The exposed strips use the shell color `#161B26`, and the
  system bars are matched to it.

## Risks to validate on a device

- **Memory and WebGL.** ArkWeb is Chromium, so the three.js map *should* run,
  but phone memory limits kill web processes the same way Android's WebView
  does. The webui's existing phone degradations apply unconditionally — the
  DPR clamp (`useThreeScene.ts`, `setPixelRatio ≤ 2`) and the render-loop
  pause on `visibilitychange` — yet they have never been observed under
  ArkWeb.
- **The interceptor.** MIME types, the history-mode fallback and the 404 path
  are untested; a wrong MIME on a `.js` chunk shows up as a blank page with a
  console error (visible in HiLog / `chrome://inspect`).
- **Avoid-area math.** Rotation, the gesture-indicator toggle and the
  keyboard each change the published values; none of it has run outside this
  text.
- **Version stamping.** `AppScope/app.json5` carries placeholder
  `versionCode`/`versionName`; nothing propagates the root `package.json`
  version yet.
- **No `just` recipe and no CI lane.** The sync step is a plain Python call;
  a Windows-runner HAP lane is feasible (DevEco ships a command-line `hvigorw`)
  but unproven.
- **Icons.** Both PNGs are generated placeholders.

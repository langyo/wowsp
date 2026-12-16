# iOS（Tauri 2）移植准备

> **状态：仅为准备工作——没有任何内容在 iOS 上构建或运行过。**
> 维护者在 Windows 上开发，日常流程中没有 macOS 机器，因此本页记录的是
> 仓库里为让 Tauri 2 的 iOS 构建*成为可能*而落地的改动、如何驱动那次构建，
> 以及第一位拿到 Mac 的人需要逐项完成的移植检查清单。在清单完成之前，
> 请把本文关于设备行为的每一条描述都视为未经证实。

## 前置条件

iOS 是本项目唯一无法在自己的硬件上构建的目标：

| 工具 | 说明 |
| --- | --- |
| macOS（版本需满足下方 Xcode 的要求） | Xcode 与 iOS SDK 只能在 macOS 上运行；Windows 或 Linux 机器根本无法产出 iOS 构建。 |
| 完整的 Xcode（不只是 Command Line Tools） | `xcodebuild`、iOS SDK、模拟器以及签名/导出工具链；`cargo tauri ios init` 会生成一个 Xcode 工程。 |
| CocoaPods | 生成的 `gen/apple` 工作区通过 CocoaPods 集成 Tauri 的 Swift/ObjC 运行时。 |
| Apple Developer Program | 免费账号可在个人设备上运行，但描述文件每 7 天过期；TestFlight 与 App Store 分发需要付费开发者计划。 |
| Rust 目标 | `rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios`——真机（`aarch64-apple-ios`）、Apple Silicon 模拟器（`aarch64-apple-ios-sim`）、Intel 模拟器（`x86_64-apple-ios`）。 |
| `cargo install tauri-cli` | `cargo tauri ios …` 在底层驱动 Xcode。 |
| 仓库工具链 | Node 22+、pnpm 11+、Python 3.11+，见[构建指南](./building.md)。 |

## 仓库里落地了什么

三项改动，对其他所有目标都保持惰性（不产生任何影响）：

1. **`packages/app/tauri/Cargo.toml` 新增 iOS 的 TLS 分支。** 桌面端的依赖表是
   `cfg(not(any(target_os = "android", target_os = "ios")))`，本来就已把 iOS 排除在外，
   却没有任何地方为 iOS 补上 `reqwest`——iOS 构建根本没有 HTTP 客户端，无法编译。
   新增的 `[target.'cfg(target_os = "ios")'.dependencies]` 表逐项照搬 Android 分支：
   `reqwest` 启用 `rustls-no-provider`（以 ring 作为加密提供者——不用 aws-lc-rs，
   因此不需要 NASM/CMake 工具链），外加 `http`。桌面端继续原样使用 SChannel 的
   `native-tls` 构建。
2. **`packages/app/tauri/src/lib.rs` 中启动期的 ring 安装已放宽。**
   `rustls-no-provider` 不会编译任何默认加密提供者，所以 `run()` 会在第一个 HTTPS
   客户端构建之前把 ring 安装为进程默认提供者。该代码块原本是
   `cfg(target_os = "android")`，现在是
   `cfg(any(target_os = "android", target_os = "ios"))`。网关的 `wss://` 客户端也会
   惰性安装同一提供者（`commands/gateway/ws.rs`），因此两个手机目标都汇合到 ring。
3. **`packages/app/tauri/tauri.ios.conf.json`。** 这是 `cargo tauri ios` 合并到
   `tauri.conf.json` 之上的平台覆盖配置，逐键仿照 `tauri.android.conf.json`：只保留唯一的
   `main` 窗口（没有 `tray-panel` 窗口——手机上没有系统托盘），`visible: true`、
   `decorations: false`，并把资源协议的作用域扩展了 `$CACHE/**`，让下载的资源包
   像 Android 一样通过资源协议提供服务。保持相同的结构，意味着日后的
   `cargo tauri ios init` 只需新增 `gen/apple`。

## 相关命令

在 Mac 上、于 `packages/app/tauri` 目录中执行：

```bash
cargo tauri ios init --ci   # 生成 gen/apple（Xcode 工程 + CocoaPods）；--ci 跳过交互提问
cargo tauri ios dev         # 调试构建，运行到模拟器或已连接的真机
cargo tauri ios build       # 发布构建（见下文参数）
```

- `ios init` 会询问用于签名的 Apple **Team ID**，并写出 `gen/apple/`——在本仓库里
  它**被 gitignore**（与 `gen/android/` 不同：后者的 `MainActivity.kt` 与
  `build.gradle.kts` 承载手工维护的壳层逻辑）。团队里没有常备的 Mac，所以侧载
  工作流每次都重新生成它。签名材料无论如何都不纳入版本控制。它需要一套 iOS
  图标——`packages/app/tauri/icons/ios/` 已由 `cargo tauri icon` 生成。
- `ios` 子命令**只在 macOS 主机上注册**（tauri-cli 用 cfg 把它门控），所以在
  Windows 或 Linux 上运行 `cargo tauri ios …` 会报 `unrecognized subcommand`
  ——这是预期行为，不是安装坏了。
- `ios dev` 通过 `--target` 选择目标：Apple Silicon 模拟器用 `aarch64-apple-ios-sim`，
  真机用 `aarch64-apple-ios`。
- `ios build` 通过 Xcode 产出归档/`.ipa`；`--export-method` 选择描述文件的类型
  （TestFlight/App Store 用 `app-store-connect`，直接分发用 `ad-hoc` 或
  `development`），`--open` 则把生成的工程交给 Xcode，改走 Organizer 归档/上传。
  具体参数以 `cargo tauri ios build --help` 为准——CLI 的变化比本页快。
- 在此之前，`pnpm build`（Tauri 的 `beforeBuildCommand` 会运行它）必须已经产出
  `dist/webui`，`tauri::generate_context!()` 会把它嵌入二进制。

## Windows 开发者的现实

Windows 机器**完全无法构建 iOS**——交叉编译不行，虚拟机也不行：iOS 工具链只在
macOS 上存在。现实可行的路线有两条：

- **GitHub Actions 的 `macos` 运行器——目前已有的侧载通道。**
  `.github/workflows/ios-sideload.yml`（手动 `workflow_dispatch`，可选 `ref` 输入）
  安装 tauri-cli 2.13.0，运行 `cargo tauri ios init --ci`，再用
  `cargo tauri ios build --target aarch64 --no-sign --export-method debugging`
  构建一个**未签名**的 IPA。`--no-sign` 与 `--archive-only` 来自 tauri-cli 的
  上游 PR #15061（2026-04-30 合并），已包含在 2.13.0 中。该 IPA 是**工作流产物**
  （保留 30 天），绝不是 release 资产：它尚未在真机上验证过。`macos-latest`
  运行器是 Apple Silicon，真机目标可原生编译；CocoaPods 随镜像自带。
- **侧载工具**（AltStore / Sideloadly / JITStreamer）接收这个未签名 IPA，并用用户
  自己的 Apple ID 重签名——免费账号的证书 7 天过期，付费账号一年。TrollStore 在其
  支持的 iOS 版本上可直接安装。重签名会改写 entitlements：本应用不需要任何依赖
  entitlement 的能力（无推送、无 associated domains、无 keychain groups），所以
  普通重签名预期能用——**未经真机验证**。TestFlight / App Store 构建（用 secrets
  签名）是另一条尚不存在的通道；`just` 的配方也没有 `ios` 对应项。
- **由拥有 Mac 的维护者**手动执行上面的命令。这是最简单的方式，也是快速推进移植
  检查清单的唯一可行途径。

无论走哪条路，最初几次构建都会暴露 Windows 上谁都看不见的编译错误，请为此留出
时间。

## TLS 与 ONNX 的功能开关

Android 的构建配方不传任何 cargo feature，因此默认值（`custom-protocol` + `ai`）
生效，`ort` 为 `aarch64-linux-android` 链接其预编译的 ONNX Runtime。iOS 也从同样
的方式开始，若链接步骤失败再回退：

| 选择 | 命令 | 效果 |
| --- | --- | --- |
| 默认（首选尝试） | `cargo tauri ios build …` | `ai` 开启：`ort` 链接 ONNX Runtime（`ort-sys` 提供 `aarch64-apple-ios` 预编译包）。DirectML 探测报告不可用——DirectML 仅限 Windows——推理跑在 CPU/CoreML 执行提供者上。 |
| 不带运行时 | `cargo tauri ios build … -- --no-default-features --features custom-protocol` | 完全去掉 `ort`（`ai` 是唯一链接它的 feature）；`get_runtime_capabilities` 报告 `aiInference: false`，与桌面的便携版完全一致。`--` 之后的参数直接传给 cargo。 |

**不要**传 `--features portable`：该版本会把“数据放在 exe 旁边”的模式编译进去，
并且自带一套仅桌面有意义的行为；在手机上它在 `paths.rs` 里的分支是 `cfg(desktop)`，
始终惰性，所以什么也换不来。

TLS 这一侧的技术栈是 rustls + ring（见上文）；唯一残留的 Android 专属 TLS 代码点
已列入检查清单。

## 移植检查清单——仅限 Android 的 `cfg` 代码点

下面这些代码点以 `target_os = "android"` 为条件，而真正的谓词其实是“这是一部手机”，
也就是 `cfg(mobile)`——Tauri 的构建脚本会为 Android **和** iOS 同时定义它。本次改动
**刻意没有**放宽它们：Windows 开发机上没人能为 iOS 编译，盲目放宽无法验证。第一次
iOS 构建会话应按顺序逐项处理：

| # | 位置 | 目前把关的内容 | 对 iOS 的影响 | 建议谓词 |
| --- | --- | --- | --- | --- |
| 1 | `packages/app/tauri/src/paths.rs:106` | `data_dir()`：Android → Tauri 的 `app_data_dir()`（`<pkg>/files`，不追加 `WoWSP` 段）；其他平台（第 116 行）→ `dirs_next::data_dir()` + `WoWSP`。 | iOS 上会走 `not(android)` 分支，`dirs-next` 解析到的是应用的 **Documents** 目录（iCloud 同步、在“文件”中可见），还会多出一个 `WoWSP` 文件夹——这不是放应用数据的地方。 | `cfg(mobile)` / `cfg(not(mobile))` |
| 2 | `packages/app/tauri/src/paths.rs:131` | `cache_dir()`：Android → Tauri 的 `app_cache_dir()`；其他平台（第 141 行）→ `dirs_next::cache_dir()` + `WoWSP`。 | 同类问题：iOS 应使用可被系统清理的应用缓存目录。 | `cfg(mobile)` / `cfg(not(mobile))` |
| 3 | `packages/app/tauri/src/paths.rs:36` | `use tauri::Manager;`——解析器路径所需的导入。 | 随 #1/#2 而定：放宽后要么变成未使用（产生警告，而 clippy 以 `-D warnings` 运行），要么仍然需要。 | 与 #1/#2 相同 |
| 4 | `packages/app/tauri/src/commands/network.rs:829` | `builder = builder.tls_certs_only(android_tls_roots())`——把 rustls 的信任库固定为内置的 Mozilla 根证书（`res/ca-bundle.pem`），而不是 reqwest 默认的 `rustls-platform-verifier`。 | 该固定在 iOS 上不生效，客户端会使用平台验证器。与 Android（其验证器后端是应用并未携带的 JVM 胶水层）不同，Apple 平台的后端是原生 Security.framework，可能是*更好*的信任来源——请在 Mac 上用真实的 HTTPS 调用做出决定，然后要么放宽此代码点，要么把差异记录下来。 | 若放宽则用 `cfg(mobile)` |
| 5 | `packages/app/tauri/src/commands/network.rs:1096` | `fn android_tls_roots()`——内置根证书的加载函数。 | 只有放宽 #4 时才会参与编译；届时请重命名为 `mobile_tls_roots`。 | 与 #4 相同 |

以下内容无需改动即已对 iOS 正确：`lib.rs` 的 ring 安装（本次已放宽）、
`mobile_unsupported` 标记、所有 `cfg(desktop)` 关卡（托盘、覆盖层窗口、单实例、
网关发布端）、仅桌面端的依赖表（它已排除两个手机系统）、网关 `wss://` 客户端的
惰性 ring 安装，以及 webui 的 `isMobileApp()`——它的 UA 正则本来就匹配
`iPhone|iPad|iPod`（iPadOS 的注意事项见 `platform.ts` 中的注释）。

## WKWebView 上 three.js 地图的已知风险

iOS 外壳渲染在 **WKWebView** 而非 Chromium 中。全息地图
（`packages/webui/src/features/holographic/useThreeScene.ts`）是纯粹的 WebGL；
请预期以下故障模式，并复用 Android 版已经在做的事——两项缓解都位于 webui 中，
在 iOS 上无条件生效：

- **内存上限 → 进程被杀 → 白屏。** 当前台应用的网页内容进程内存超过单机上限
  （老款 iPhone 上只有几百 MB）时，iOS 会将其终止。以 3 倍设备像素比作为后备缓冲
  的 three.js 场景是典型的触发者；内容进程死亡后，WKWebView 显示一页空白，而 Rust
  侧仍在运行。缓解措施是已经就位的 **DPR 钳制**：`useThreeScene.ts` 把
  `setPixelRatio` 限制在 `Math.min(devicePixelRatio × dpiZoom, 2)`（第 121、155 行），
  并在初始像素比高于 1.25 时关闭 MSAA；2D 小地图绘制器的钳制值为 3
  （`minimapPainter.ts`）。请在低内存设备上验证 GLB 模型加载后钳制依然成立；下一步
  的手段是以 `isMobileApp()` 为条件做更严格的钳制。
- **后台渲染。** iOS 会挂起进入后台的应用，但一个持续调度帧的 `requestAnimationFrame`
  循环会在可行时白白消耗电量与内存。已经就位的**隐藏时暂停渲染循环**
  （`useThreeScene.ts` 第 273–303 行：`visibilitychange` → `stopLoop()` / `startLoop()`）
  正是 Android 手机版的降级策略，也正是 iOS 需要的；请验证应用进入后台时 WKWebView
  会触发 `visibilitychange`。
- **CSP 下的 WebAssembly。** meshopt 的 GLB 解码器会实例化 WASM，而 `tauri.conf.json`
  的 CSP 通过 CSP3 关键字 `'wasm-unsafe-eval'` 放行它（`src/lib.rs` 底部的两个单元
  测试为 WebView2 固定了该关键字）。请检查实际的 WKWebView 是否遵循它；若不遵循，
  3D 模型会像 2026-10-21 事故中在 WebView2 上那样全部失效。
- **`env(safe-area-inset-*)`。** webui 的 SCSS 在手机上靠这些值留白；在刘海屏 iPhone 上
  WKWebView 只有在 viewport meta 含 `viewport-fit=cover` 时才会报告它们。请确认手机
  外壳的顶栏（汉堡菜单/齿轮）位于状态栏与灵动岛下方——这正是 `MainActivity.kt` 在
  Android 上用 WindowInsets 修复的同类问题。
- **剪贴板与安全上下文。** 手动定位的粘贴按钮读取 `navigator.clipboard`，
  WKWebView 只在安全上下文中暴露它。Tauri 的自定义协议源是安全上下文，但值得在
  真机上确认一次。

## 通过 secrets 签名（CI 路线）

与签名有关的内容永远不提交到仓库（AGENTS.md 第 7 节）。CI 工作流会以加密 secrets
的形式携带：

- `APPLE_TEAM_ID`——`ios init` 询问的团队标识符；
- App Store **分发证书**，即 `BUILD_CERTIFICATE_BASE64`（`.p12`，base64 编码）加
  `P12_PASSWORD`；
- 通过 `app-store-connect` 导出时所需的 TestFlight **描述文件**
  `BUILD_PROVISION_PROFILE_BASE64`（`.mobileprovision`）。

任务会创建临时钥匙串、导入 `.p12`、安装描述文件，然后带着指明团队的导出选项 plist
运行 `cargo tauri ios build --target aarch64-apple-ios --export-method
app-store-connect`；产出的 `.ipa` 通过 `xcrun altool --upload-app`、Transporter 或
Xcode Organizer 上传（请核实 Apple 当前推荐的上传工具）。真机运行的 `development`
构建可以改用已登录 Mac 上 Xcode 的自动签名。请把本节视为设计，而不是经过验证的
配方。

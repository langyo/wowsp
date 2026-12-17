# 构建与开发指南

> **读者**：搭建本地 WoWSP 开发环境的贡献者。

## 前置依赖

| 工具 | 最低版本 | 说明 |
| --- | --- | --- |
| Rust | 1.85+ | 需要 Edition 2024；通过 <https://rustup.rs> 安装 |
| Node.js | 22+ | 根目录 `package.json` 的 `engines` 要求；CI 使用 22 |
| pnpm | 11+ | `corepack enable && corepack prepare pnpm@latest --activate` |
| just | 最新 | 命令运行器；`cargo install just` |
| Python | 3.11+ | 工具脚本 + mock 后端 + 模型转换 |
| Tauri CLI | 2+ | `cargo install tauri-cli`（`cargo tauri dev` 需要） |

## 克隆与引导

```bash
git clone https://github.com/langyo/wowsp.git
cd wowsp
cp .env.example .env
just init          # cargo fetch + pnpm install + 生成 shaders + 生成 icons + fetch-models
```

> `just init` 并不轻量：最后的 `just fetch-models` 步骤会拉取烘焙好的 GLB
> 模型包（约 1.3 GB，有缓存——本地树哈希与已发布的 `res-latest` release
> 一致时跳过下载）。

## 开发

```bash
just dev           # 原生：Vite + Tauri（完整桌面壳）
just dev webui     # 仅浏览器 Vite（无 Tauri 命令——调用会优雅失败）
just dev mock      # FastAPI mock 后端 + Vite（脱离游戏开发前端）
```

mock 后端（`scripts/mock/`）在 `/api` 下以 HTTP 提供与 Rust 侧相同的命令接口，因此桌面与浏览器的前端代码路径完全一致。

## 质量检查

```bash
just fmt           # 格式化 Rust + TS import 分组
just lint          # fmt-check + clippy + pnpm lint + i18n 一致性
just check         # cargo check --workspace
just test          # cargo test --workspace（或 `just test e2e` 跑 Playwright）
just i18n-check    # 校验各语言的 i18n key 一致性（链接 URL 仅 en-US 一份，全语言共享）
just check-relay   # 独立的 pairing-relay 工作区：relay-core 测试 + wasm32 检查 + 原生服务端的 check/test
```

## 发布构建

```bash
just build            # 构建 webui（Vite）+ Rust 壳（cargo，默认 release）
just build package    # cargo tauri build——打包应用本体，不含安装器变体
just build installers # shun 三模式安装器（full 变体内置模型包，lite 按需下载）
```

前端产物输出到 `dist/webui/`，由 Tauri 通过 `tauri.conf.json` 的 `frontendDist` 消费。

## 构建服务端

```bash
just build-server  # release 构建原生 wowsp-server（packages/pairing-relay，axum + SQLite）
just run-server    # 本地运行（默认绑 127.0.0.1:8787；见 crates/relay-server/README.md）
```

Cloudflare Worker 在 `packages/pairing-relay` 里通过 `npx wrangler
deploy` 构建（Deploy Site 工作流在合并时自动做）；Vercel 适配器从
`packages/relay-vercel` 部署。三种形态都写在
`guides/self-host-gateway.md`。

## 构建 Android 版

Android 版在装有下述工具链的机器上从源码构建。`ci.yml` 有一条 `android`
cargo-check 通道（与该工作流的其他作业一样仅手动触发），`release.yml` 则会
为每个 `v*` release 构建精简版 APK，仅在配置了 `ANDROID_KEYSTORE_*` 签名身份时
才签名并挂到 release 上（否则只留一份 debug 版 APK 作为工作流产物）——见本节末尾的
「CI 与发布」。

**前置依赖**

- JDK 17（justfile 默认指向本地的 Corretto 17，可用 `JAVA_HOME` 覆盖）、带
  platform 36 的 Android SDK（`ANDROID_HOME`），以及 NDK **29.0.13846066**——
  justfile 锁定的版本，也是 CI 安装的版本。tauri-cli 2.12+ 遵循 `NDK_HOME`
  （2.11 总是选 `$ANDROID_HOME/ndk` 下最新的 NDK），所以即便旁边还装着更新的
  NDK，真正参与构建的也是这个锁定版本；想换版本就覆盖 `NDK_HOME`，但请留在
  29.x——26.1 的旧式 clang `.cmd` 包装器会把 cdylib 链接搞坏。`ANDROID_HOME`、
  `NDK_HOME`、`JAVA_HOME` 在环境里设了就会被读取（justfile 里的
  `env_var_or_default`），CI 和其他工作站只需导出这几个变量，无需改任何文件。
- Rust target `aarch64-linux-android`（`rustup target add …`）；标准构建是
  单 ABI 的 arm64-v8a。
- 检出目录可以放在任何位置，但 **cargo target 目录必须是纯 ASCII**：NDK
  链接器把目标路径当作原始字节接收，遇到非 ASCII 就会失败（经典的
  `D:\源代码\…` GBK 问题，"cannot find version script"）。构建会自动从
  `scripts/android_cargo_target.py` 导出 `CARGO_TARGET_DIR`（可用
  `WOWSP_ANDROID_CARGO_TARGET` 覆盖），`gradle.properties` 则为 AGP 侧设置了
  `android.overridePathCheck=true`。

**构建**

```bash
just check-android                  # 针对 android target 的 cargo check（快速自检）
just build android-apk              # 精简版：船图 + pnpm webui + cargo tauri android build --apk --target aarch64
just build android-apk-release    # 签名的 release 变体（见下文「签名」）
```

**依赖下载慢（中国大陆）**

Gradle 从 Maven Central 与 Google 拉取构建脚本、插件与库构件，在中国大陆
可能很慢或在 TLS 握手处超时。Android 构建配方会把一个 init 脚本
（`gen/android/mirrors.init.gradle.kts`，经 `scripts/android_gradle_mirror.py`）
装进 `<GRADLE_USER_HOME>/init.d/`，把每个上游仓库**原地**指向其阿里云镜像，
因此 `cargo tauri android build` 内部调用的 `gradlew` 无需额外参数即可生效。
`just build android-mirror` 查看状态，`just build android-mirror uninstall` 卸载，
`WOWSP_GRADLE_MIRROR=0` 可对单次构建禁用。CI 从不安装它（GitHub 运行器就在
上游旁边）。

APK 输出在 `packages/app/tauri/gen/android/app/build/outputs/apk/`。
Debug 构建会自动用本地 debug keystore 签名。

**签名 release APK**

`gen/android/app/build.gradle.kts` 从 `gen/android/key.properties` 读取发布
身份——这是一个被 gitignore 的文件，使用 Android Studio 的标准键：

```properties
storeFile=/absolute/path/to/wowsp-release.jks
storePassword=<your-password>
keyAlias=wowsp
keyPassword=<your-password>
```

`WOWSP_KEYSTORE_PATH` / `WOWSP_KEYSTORE_PASSWORD` / `WOWSP_KEY_ALIAS` /
`WOWSP_KEY_PASSWORD` 这四个环境变量会逐项覆盖上面的键，CI 正是这样从仓库
secrets 注入身份而无需写文件。只要四个值从任一来源凑齐，release 构建
（release 是默认档，没有 `--release` 标志）就会产出签名的 APK；两个来源都不完整时，release buildType 不挂任何 signing config，
gradle 产出**未签名**的 APK 并在构建日志里大声说明——绝不会悄悄用 debug key
签出一个 "release"。`key.properties` 以及 `gen/android` 下所有 `*.jks` /
`*.keystore` 都被 gitignore，密码和 keystore 都不会进入仓库（AGENTS.md §7）。
用 JDK 自带的 `keytool` 生成一个 keystore，再把 `storeFile` 指向它：

```bash
keytool -genkeypair -v -keystore wowsp-release.jks -alias wowsp -keyalg RSA -keysize 4096 -validity 10000
```

**CI 与发布**

- `ci.yml` → `android` 作业（手动 `workflow_dispatch`）在 Windows runner 上
  安装锁定的 NDK，跑与 `just check-android` 相同的 `cargo check`。这是硬门禁：
  check 失败即作业失败。
- `release.yml` → `android-apk` 作业在每个 `v*` 标签上运行，构建精简版
  arm64-v8a APK 并把 `WoWSP_<version>_arm64-v8a.apk` 挂到 release 上。签名身份
  来自仓库 secrets `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、
  `ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`（keystore 解码到 runner 的临时
  文件，再以 `WOWSP_KEYSTORE_*` 变量交给 gradle）。缺了任何一个，作业仍会
  构建一个 debug 风味的 APK，带警告保存为 workflow artifact——绝不把 debug
  证书的 APK 发到 release 上。该作业与 Windows 发布链并行（没有任何作业
  `needs` 它），所以 Android 构建失败或缓慢都不会拖慢 Windows 安装器。

**共享的 mobile facility**

`celestia-devtools mobile doctor` 会审计整条链路（JDK/SDK/NDK、NDK「谁新谁赢」
的陷阱、所有相关路径的 ASCII 合规性），`celestia-devtools mobile build
wowsp-android` 则用这套审计加上一个锁定的 ASCII target 目录包起同一条
justfile 流程。facility 驱动构建时会导出 `WOWSP_ANDROID_CARGO_TARGET`，于是本
仓库自己的解析器和共享的那一个按构造落在同一个目录上；独立的 `just` / Android
Studio 构建继续用下文的解析器（两套实现刻意保持一致）。

## 常见问题

- **`icons/icon.ico` not found** —— 跑 `just gen icons`（从 `docs/logo.webp` 经 `cargo tauri icon` 重新生成）。
- **`frontendDist` 路径不存在** —— 先 `just build webui`，或开发时用 `just dev`。
- **找不到录像** —— 在 `.env` 里把 `WOWSP_GAME_PATH` 设为你的战舰世界安装路径，或显式传 `dir=`。

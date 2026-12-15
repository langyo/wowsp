# HarmonyOS NEXT（ArkWeb 外壳）——未经测试的骨架

> **状态：未经测试的骨架，生成于 2026-12-15。** 没有任何 HarmonyOS 设备、模拟器或
> DevEco Studio 运行验证过其中的任何内容。工程文件位于
> [`packages/harmony/`](../../packages/harmony/)，带有同样的头部注释；工程内的操作
> 手册是 [`packages/harmony/README.md`](../../packages/harmony/README.md)。本页是
> 完整的来龙去脉，以及构建与签名指南。

## 为什么选 ArkWeb 外壳而不是移植 Tauri

- **Tauri 路线在上游已冻结。** Tauri 对 OpenHarmony 的支持存在于 `tauri`、`wry`、`tao`
  （以及 `cargo-mobile2` 的 `feat/ohos`）的社区 `feat/open-harmony` 分支，固定在
  v2.11.5 基线上——已发布的 crate 对 OHOS 毫无支持，而 OpenHarmony 跨平台 SIG 自己在
  2026 年 11 月的评估中记录：自 2026 年 7 月底以来没有任何维护者推进过这些分支，
  也没有合入主线的时间表
  （[openharmony 开发邮件列表](https://lists.openatom.io/hyperkitty/list/dev@openharmony.io/thread/BPBZLAJDQHTEUGYJK32ULJHXT54R3RTX/)、
  [Eclipse Newsletter 2026 年 4 月](https://newsroom.eclipse.org/eclipse-newsletter/2026/april/bridging-ecosystem-divide-bringing-ionic-and-tauri-openharmony)）。
  在其上做产品，意味着分叉三个 crate 并自己承担移植。
- **ArkWeb 是 Chromium 内核。** `Web` 组件使用基于 Chromium 的 ArkWeb 引擎渲染——
  WebGL 2.0、WebAssembly、现代 JavaScript——因此 three.js 全息地图、meshopt 解码器
  以及 webui 的其余部分应当与在桌面 Chromium 中一样运行。（内核版本随 HarmonyOS
  发行版而定；请在目标设备上验证。）
- **webui 本来就有浏览器模式。** 没有 `__TAURI_INTERNALS__` 时，应用运行的是
  `WebTransport`——与 `just dev webui` 相同的路径——所以一个只需要*展示* webui 的
  外壳完全不需要 Rust。
- **DevEco Studio 可以在 Windows 上运行。** 它是本项目在自己的开发机上唯一能构建的
  手机目标：iOS 需要 Mac，Android 需要 NDK 交叉工具链。在 Windows PC 上就能产出、
  签名并安装 HAP。

代价是明确的：没有 Tauri IPC，也就没有 Rust 命令——这个外壳今天是一个“浏览器模式的
手机布局”（见下文的平台判定说明）。

## 构建

前置条件：DevEco Studio 5.0.x（Windows 即可）、一台 HarmonyOS NEXT 设备或模拟器、
`hdc`（随 DevEco 附带），以及构建 webui 所需的仓库工具链（`pnpm build`）。

1. 构建 webui：`pnpm build` → `dist/webui`。
2. 把它镜像进外壳：`python packages/harmony/sync_webui.py` →
   `packages/harmony/entry/src/main/resources/rawfile/webui/`（精确镜像；过期的哈希
   分块会被删除；`--dry-run` 只列出而不复制）。
3. 在 DevEco Studio 中打开 `packages/harmony`（**File → Open**）并等待同步。该骨架从未
   经历过同步：若 IDE 就 `5.0.0(12)` 的 SDK 字符串或 hvigor 模型版本弹出迁移助手，
   请接受。
4. 在 **File → Project Structure → Signing Configs** 中附加签名（登录华为账号后的自动
   签名足以生成调试 HAP）。
5. **Build → Build Hap(s)/APP(s) → Build Hap(s)**。HAP 产出在
   `packages/harmony/entry/build/default/outputs/default/`（`entry-default-signed.hap`）；
   用 `hdc install <hap>` 安装，或直接点 Run。

把 `Index.ets` 顶部的 `WEB_DEBUGGING` 设为 `true` 可启用 DevTools 检查（通过 `hdc` 连
`chrome://inspect`）；页面的控制台输出会镜像到 HiLog 中 `WoWSPShell` 标签下。

## 签名

HarmonyOS 要求每个 HAP 都经过签名，调试构建也不例外。材料来自 **AppGallery Connect**：
在“用户与访问 → 证书管理”中申请证书（`.cer`）与密钥库（`.p12` 及其密码），再从应用
记录申请调试/发布 Profile（`.p7b`），其 `bundleName` 必须与 `AppScope/app.json5` 中的
一致（`com.langyo.wowsp`，即 Tauri 的标识符）。登录华为账号后，DevEco 的自动签名可以
为调试构建完成全部步骤。与 Android 密钥库一样，**这些材料永远不提交到仓库**
（AGENTS.md 第 7 节）：`packages/harmony/.gitignore` 已忽略 `*.p12`、`*.cer`、`*.p7b`、
`*.csr` 与 `*.pem`，而 DevEco 写进 `build-profile.json5` 的本机路径也必须排除在提交
之外。

## 页面是如何加载的

构建产物通过 `onInterceptRequest` 在一个**虚拟 HTTPS 源**（`https://wowsp.local/`）下
提供服务，而不是通过 `$rawfile()` 或 `resource://rawfile/`。原因有两个、且相互叠加，
README 中均有记录：`resource://` 协议下的页面源为 null，而 ArkWeb 内核禁止 `file`/
`resource` 协议下的跨源子资源加载（官方的*解决跨域资源访问*指南——其方法 1 正是这种
虚拟源模式）；而 webui 的构建产物本身需要一个带根的源，因为 Vite 输出的是绝对的
`/assets/...` URL（`base: '/'`），vue-router 又运行在 history 模式。无扩展名的路径返回
`index.html`（history 模式的回退）；虚拟源之外的任何 URL 都返回 `null` 并走网络加载，
这也是 `module.json5` 声明 `ohos.permission.INTERNET` 的原因。

## 平台判定——浏览器模式的手机布局

webui 在 `packages/webui/src/transport/index.ts` 中选择传输层：
`isNative() ? new TauriTransport() : new WebTransport()`。`isNative()` 判断的是
`'__TAURI_INTERNALS__' in window`，而 `isMobileApp()`
（`packages/webui/src/utils/platform.ts`）还额外要求手机 UA
（`Android|iPhone|iPad|iPod`）。ArkWeb 外壳**没有 Tauri IPC**，因此在这个外壳里：

- `isNative()` 与 `isMobileApp()` 均为 **false**。应用运行 `WebTransport` 的浏览器路径
  （mock / `__WOWSP_NO_BACKEND__` 那套表面——Tauri 命令并不存在），**手机 APP 的功能
  关卡不会生效**：手机端隐藏的设置分区（`stores/settingsUi.ts`）、`/playtime` 路由
  折叠（`router/index.ts`）、壁纸开关（`theme/useWallpaper.ts`）、缓存上报开关
  （`stores/cache.ts`）以及图鉴的加载超时，行为都与桌面端一致。
- **手机布局断点依然生效**：视口宽度小于 768 CSS 像素，因此 `isPhoneLayout()` 与
  hikari 的 `useBreakpoint().isMobile` 会渲染抽屉/底部弹层式的布局。

这一组合就是*浏览器模式的手机布局*的含义：手机布局、桌面功能集、浏览器模式传输层。
部分仅桌面可用的界面会渲染出来，调用时再优雅失败。（`platform.ts` 中的开发用覆盖
开关 `?mobileApp=1` 可以强制打开手机 APP 的功能关卡做视觉检查——它是 URL 参数，
不是来自外壳的信号。）

**后续事项（未做——`platform.ts` 不在本次范围内）：** 让外壳表明自己的身份，以便将来
的 `isMobileShell()` 能把关仅桌面可用的功能：要么在页面脚本运行前注入
`window.__WOWSP_MOBILE_SHELL__` 标记（通过 `javaScriptProxy` 或
`runJavaScriptOnDocumentStart`），要么通过 `WebviewController.setCustomUserAgent` 加入
UA 标记。推荐前者：Web 组件参考文档指出，首次加载时设置自定义 UA 可能让
`accessBackward()` 在存在历史记录时仍返回 `false`，那会破坏返回桥接。

## 外壳从 MainActivity.kt 镜像了什么

- **安全区。** 在 `onWindowStageCreate` 中调用 `setWindowLayoutFullScreen(true)`，
  随后读取 `TYPE_SYSTEM` / `TYPE_NAVIGATION_INDICATOR` 避让区（以及键盘的
  `TYPE_KEYBOARD`），用 `px2vp` 换算后发布到 `AppStorage`；`Index.ets` 用这些值给 `Web`
  组件留白，并在每次 `avoidAreaChange` 时重新读取。与 Android 外壳的理由相同：对于
  只有系统栏（无刘海）的屏幕，不信任页面的 `env(safe-area-inset-*)` 留白。
- **键盘。** 底部留白取 `max(指示条, 键盘)`——而不是求和，因为键盘弹出时它的避让区
  已经覆盖了指示条所在的区域（Kotlin 侧注释记录过的“死区”缺陷）。
- **返回桥接。** `onBackPress()` → `accessBackward()` → `backward()`，否则把退出交给
  系统（等价于 `finish()`）。hikari 的返回守卫是真实的历史记录条目，因此 WebView 的
  后退会像 Kotlin 路径一样关闭最上层的弹层/抽屉。
- **深色底色。** 露出的边条使用外壳色 `#161B26`，系统栏的颜色与之匹配。

## 需要在真机上验证的风险

- **内存与 WebGL。** ArkWeb 是 Chromium，所以 three.js 地图*应该*能跑，但手机的内存
  上限同样会像 Android WebView 那样杀掉网页进程。webui 现有的手机降级无条件生效——
  DPR 钳制（`useThreeScene.ts`，`setPixelRatio ≤ 2`）与 `visibilitychange` 时的渲染循环
  暂停——但它们从未在 ArkWeb 下被观察到。
- **拦截器。** MIME 类型、history 模式回退与 404 路径均未测试；某个 `.js` 分块的
  MIME 错误会表现为白屏加一条控制台错误（可在 HiLog / `chrome://inspect` 中看到）。
- **避让区计算。** 旋转、手势指示条开关和键盘都会改变发布的值；这些代码还从未在
  本文之外运行过。
- **版本号注入。** `AppScope/app.json5` 里的 `versionCode`/`versionName` 是占位符，
  目前没有任何环节把根 `package.json` 的版本同步过来。
- **没有 `just` 配方，也没有 CI 通道。** 同步步骤只是一次普通的 Python 调用；Windows
  运行器上的 HAP 构建通道是可行的（DevEco 附带命令行 `hvigorw`），但未经证实。
- **图标。** 两张 PNG 都是生成的占位图。

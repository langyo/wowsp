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

两条路线；都要求先构建 webui（`pnpm build` → `dist/webui`）。

### 命令行（Windows 即可，无需 IDE）

从[下载中心](https://developer.huawei.com/consumer/cn/download/)获取 **Command Line Tools**，
它自带 hvigor、ohpm、`hdc` 与 SDK——“HarmonyOS SDK 已嵌入命令行工具中，无需额外下载配置”。
Command Line Tools ≥ 26.0.0 需要 JDK 21（更低版本为 JDK 17）。设置：

```bash
# <CLT> = 解压后的 command-line-tools 目录
export PATH="$CLT/command-line-tools/bin:$PATH"      # hvigorw、ohpm
export DEVECO_SDK_HOME="$CLT/command-line-tools/sdk" # 文档中唯一的 SDK 变量
export HDC_HOME="$CLT/command-line-tools/sdk/default/openharmony/toolchains"
export JAVA_HOME=<jdk>
```

然后在 `packages/harmony` 下执行（[搭建流水线]
(https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/ide-command-line-building-app)、
[hvigorw](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/ide-hvigor-commandline)）：

```bash
python packages/harmony/sync_webui.py        # 把 dist/webui 镜像到 rawfile/webui（精确；--dry-run 只列出）
ohpm install --all                            # 在工程根目录与 entry/ 下各执行一次
hvigorw clean --no-daemon
hvigorw assembleHap --mode module -p product=default -p buildMode=release --no-daemon
```

Hap/Hsp/Har 的 `buildMode` 默认为 debug，App 默认为 release；产出在
`packages/harmony/entry/build/default/outputs/default/`。配置了签名时会同时得到
`entry-default-signed.hap` 与 `entry-default-unsigned.hap`；`signingConfigs` 为空时
（仓库中的状态）只有未签名构建——而 `hdc install` 会拒绝它（见下文）。

### DevEco Studio

1. 同上镜像 webui。
2. 打开 `packages/harmony`（**File → Open**）并等待同步。该骨架从未经历过同步：若 IDE 就
   `5.0.0(12)` 的 SDK 字符串或 hvigor 模型版本弹出迁移助手，请接受。
3. 在 **File → Project Structure → Signing Configs** 中附加签名（勾选*自动生成签名*，
   登录华为账号；设备须已连接）。
4. **Build → Build Hap(s)/APP(s) → Build Hap(s)**，或直接点 Run。

把 `Index.ets` 顶部的 `WEB_DEBUGGING` 设为 `true` 可启用 DevTools 检查（通过 `hdc` 连
`chrome://inspect`）；页面的控制台输出会镜像到 HiLog 中 `WoWSPShell` 标签下。

### 安装与检查

```bash
hdc list targets                                   # 连接键
hdc shell bm get --udid                            # 调试 Profile 绑定的 UDID
hdc install entry/build/default/outputs/default/entry-default-signed.hap
hdc shell aa start -a EntryAbility -b com.langyo.wowsp
```

USB 调试 DevTools（[hdc](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/hdc)、
[DevTools 指南](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-debugging-with-devtools)）：

```bash
hdc shell "cat /proc/net/unix | grep devtools"     # 找到 socket 的 <pid>
hdc fport tcp:9222 localabstract:webview_devtools_remote_<pid>
```

然后打开 `chrome://inspect/#devices`，配置 `localhost:9222`。应用每次重启 `<pid>` 都会
变化，重启后需重新转发。

## 签名

**未签名的 HAP 无法安装**——`hdc install` 也不行：包管理器以错误 9568320
`no signature file` 拒绝，流水线文档也直言“推送的HAP必须是携带签名信息的”。无论是
侧载还是上架，每个构建都必须签名。

材料来自 **AppGallery Connect**：调试证书（`.cer`）、密钥库（`.p12`）与调试 Profile
（`.p7b`），其 `bundleName` 须与 `AppScope/app.json5` 一致（`com.langyo.wowsp`，即 Tauri
的标识符）。登录华为账号后 DevEco 的自动签名可为调试构建生成全部材料，写在
`~/.ohos/config` 下。影响侧载的调试 Profile 规则
（[申请调试证书](https://developer.huawei.com/consumer/cn/doc/app/agc-help-debug-cert-0000002283256797)、
[申请调试Profile](https://developer.huawei.com/consumer/cn/doc/app/agc-help-debug-profile-0000002248181278)、
[注册调试设备](https://developer.huawei.com/consumer/cn/doc/app/agc-help-add-device-0000001946142249)）：

- Profile 列出设备 **UDID**；只有这些设备能安装，`hdc shell bm get --udid` 读取（否则
  报 9568423）；
- 每个 Profile 最多 100 台设备，每个账号每年 100 次设备注册，每账号最多 3 个调试证书；
- 已认证开发者有效期 1 年，未认证 14 天。

`build-profile.json5` 的 `signingConfigs[].material` 中 `storePassword` 与 `keyPassword`
必须是 **DevEco 写入的密文**——手写明文会被拒绝（hvigor 错误 00303116 / 00303117），
因此该块从不手工编辑。DevEco 26.0.1 之前它写在受跟踪的 `build-profile.json5` 里（该
diff 须排除在提交外）；26.0.1 起写在 `.sign/sign-config.json5`（已 gitignore）。无法驱动
IDE 的 CI 通道改为事后给 `-unsigned.hap` 签名，用自带的 `hap-sign-tool.jar`
（[手动签名](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/ide-signing-manual)）：

```bash
java -jar hap-sign-tool.jar sign-app -keyAlias <alias> -signAlg SHA256withECDSA \
  -mode localSign -appCertFile debug.cer -profileFile debug.p7b \
  -inFile entry-default-unsigned.hap -outFile entry-default-signed.hap \
  -keystoreFile debug.p12 -keyPwd <pw> -keystorePwd <pw>
```

与 Android 密钥库一样，**这些材料永远不提交到仓库**（AGENTS.md 第 7 节）：
`packages/harmony/.gitignore` 已忽略 `*.p12`、`*.cer`、`*.p7b`、`*.csr`、`*.pem` 与
`.sign/`，而 DevEco 写进 `build-profile.json5` 的本机路径也必须排除在提交之外。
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

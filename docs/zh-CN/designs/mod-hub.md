# Mod Hub —— 插件管理设计

> **状态**：已落地——应用内的 Mod Hub（目录浏览器、安装器、跨版本迁移、分层
> 资源包）已包含在当前的 0.6.x 版本中，上游同步自动化也已按计划运行。本文保留的是当初
> 写下的差距分析、目标架构与落地拆解；文末的里程碑表记录了实际落地情况。最大的
> 两块未完成项是压缩包直接安装通道与分级兼容性迁移流程。

## 背景与目标

战舰世界的插件生态长期由整合包（Aslain、ModStation）主导。它们的共同问题：

- **整合包粒度太粗**：动辄数百个条目一次勾选，装完不知道自己装了什么；
- **版本更新即翻车**：游戏一升级，`res_mods/` 目录结构变化，插件需要手工搬运、逐个人工确认；
- **内容分发靠网盘**：皮肤、语音包这类"大头"内容散落在贴吧、网盘与 Discord，无哈希、无版本声明、无兼容性元数据。

WoWSP 已经踩进了这个领域——M6 的 Mod 安装器会往 `res_mods/` 写入悬浮面板加载器模组（文件桥心跳；PnFMods 沙箱无法拉起应用，见 3.3）。Mod Hub 的目标是把这件事做全：

1. **兼容 Aslain 的布局约定**：写入 `res_mods/<游戏版本>/`，与 Aslain/ModStation 共存不打架；
2. **以 GitHub Discussions 为发布与分发渠道**：作者发资源帖（模板化），索引器聚合为目录，官网与应用内共用；
3. **官方小补丁随安装器附带**：IME 输入修复、字体修正等第一类补丁由 WoWSP 直接托管分发；
4. **内容包是大头**：皮肤涂装与语音包的浏览、预览、批量安装是一等公民；
5. **版本更新自动迁移**：游戏升级后自动迁移可用插件、标记待确认项、支持一键回滚。

## 现状盘点（已具备）

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| 游戏安装检测 | `game_detect.rs` | 注册表 + Steam + Lesta + 360，得到 `<game_path>` |
| 游戏版本读取 | `game_detect.rs` | 从 `bin/<ver>/` 或 `version.xml` 得到当前版本号 |
| Mod 写入 | `mod_install.rs`（M6） | 向 `res_mods/<ver>/` 写入内置 PnFMods 悬浮面板加载器（`PnFMods/WoWSPLoader/Main.py`）与共享 `PnFModsLoader.py` 标记；仅文件桥心跳，见 3.3 |
| 自动更新 | tauri-updater | WoWSP 自身的更新通道 |

## 差距分析（还缺什么）

| # | 缺口 | 影响 | 优先级 |
| --- | --- | --- | --- |
| G1 | **没有插件清单（manifest）格式** | 无法表达"这个包支持哪些游戏版本、包含哪些文件、装到哪"，一切自动化的前提 | P0 |
| G2 | **没有包来源协议** | 压缩包结构、Discussions 资源帖模板、附件与哈希的约定都未定义 | P0 |
| G3 | **安装器只管自家加载器** | 不支持通用插件包的解包、文件映射、冲突检测与还原点 | P0 |
| G4 | **无版本迁移与兼容性确认** | 游戏更新后插件目录漂移，用户手工收拾残局 | P1 |
| G5 | **无 Discussions 索引器** | 无法把资源帖聚合成可浏览的目录 | P1 |
| G6 | **无内容浏览器** | 皮肤/语音需要分类、预览（图/试听）、批量操作、断点续传 | P1 |
| G7 | **无 Aslain 迁移助手** | 存量用户从 Aslain 搬配置需要手工对照 | P2 |
| G8 | **无插件沙箱与权限模型** | 含脚本（PnFMods）的包需要明确的用户授权与来源校验 | P2 |

## 设计

### 1. 插件清单 manifest（`wowsp.mod.toml`）

每个插件包（zip 根目录或 Discussions 资源帖的首个代码块）携带一个 TOML 清单：

```toml
[mod]
id = "sea-haze-skins"            # 全局唯一 slug
name = "海雾涂装包"
version = "1.4.0"                # 包自身版本（semver）
category = "skins"               # aux | skins | voice | patches
license = "CC0-1.0"
authors = ["@someone"]

[compat]
game = ">=14.3 <14.6"            # 显式声明的游戏版本区间
# 或者：game = "*" + 人工确认标记，见“版本迁移”

[[files]]                        # 包内路径 → res_mods 相对路径
from = "gui/flash"
to = "gui/flash"
[[files]]
from = "content/gameplay/us/gun/main/textures"
to = "content/gameplay/us/gun/main/textures"

[hashes]                         # 关键文件 SHA-256（装后校验）
"content/gameplay/us/gun/main/textures/camouflages.dds" = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

[preview]                        # 内容包专属：预览图/试听
images = ["preview/yamato.webp"]
audio = ["preview/sortie.ogg"]
```

要点：

- **`game` 区间是兼容性的唯一权威来源**。`*` 表示"未声明"，安装与迁移时一律标为"待确认"；
- `files` 的 `to` 永远相对 `res_mods/<游戏版本>/`——与 Aslain 写出的目录形态一致，因此双方安装的插件可以共存、互见（WoWSP 能识别并接管 Aslain 已装条目的搬迁）；
- 清单即真相：迁移、卸载、回滚都只依赖清单 + 安装记录，不需要包本身在场。

**读取校验（M10.1）**：`commands/mod_hub/package_manifest.rs` 可将清单字符串或包目录
解析为强类型结构，并逐条收集所有问题及其字段路径（如 `files[1].to`），而不是遇到第一个
就停止。`[mod]` 要求 `id`（小写 slug：ASCII 字母/数字与 `-`/`_`，以字母或数字开头）、`name`
非空、`version` 为类 semver 版本（不允许前导零）、`category` 取四类之一、`license` 非空且
`authors[]` 非空；`[compat] game` 必须为 `*` 或版本比较器合取（如 `>=14.3 <14.6`；运算符
`>=`、`<=`、`>`、`<`、`==`，版本为 2–4 段数字；与游戏版本
求值不在本读取器范围内）；`[[files]]` 至少一条，`from`/`to` 遵循 mod_hub 的安全相对路径策略
（拒绝绝对路径、盘符、`..`/`.` 组件、空段、反斜杠与控制字符；仅 `from = "."` 表示包根；
拒绝以点或空格结尾的段与非法 Win32 字符，拒绝 Windows 保留设备名；目标路径不得重复，大小写
不敏感）、`[hashes]` 的键为安全相对路径（同样大小写不敏感去重）且必须命中某个 `[[files]]`
目标或其子路径，值为 64 位小写十六进制 SHA-256；未知键按表报告。`[preview]` 的
`images`/`audio` 可省略，但列出的路径同样校验。

### 2. 三种安装来源

| 来源 | 形态 | 处理 |
| --- | --- | --- |
| **压缩包** | 拖入 `.zip/.7z`（含 `wowsp.mod.toml`） | 本地解包 → 校验清单 → 安装 |
| **GitHub Discussions 资源帖** | 模板化帖子（front-matter + 附件链接） | 索引器抓帖 → 生成索引 → 应用内一键安装 |
| **官方附带补丁** | 随 WoWSP 安装器内置（IME 修复、字体修正） | 离线可装，永远签名可信 |

Discussions 资源帖模板（节选）：

    ---
    wowsp-mod: sea-haze-skins
    version: 1.4.0
    game: ">=14.3 <14.6"
    category: skins
    author: Someone
    author_url: https://github.com/someone
    aliases: SMO_HazeSkins, SeaHazeSkinsPy
    preview_video: https://github.com/langyo/wowsp/releases/download/preview-media/sea-haze.mp4
    license: CC0-1.0
    ---
    正文（Markdown，含预览图）……
    附件：sea-haze-skins-1.4.0.zip（SHA-256: …）

`aliases`（可选，逗号分隔）登记该条目在外部安装器名下的一切名字——
Aslain 整合包的清单行 ID 与落盘目录名。索引器将其采集进
`mod-index.json`，应用侧配对按精确身份处理：`TeamHP` 这类与展示名
（"Team HP by TTaro"）毫不相干的原始目录名，也能解析到正确条目。

`servers`（可选，逗号分隔）声明插件适用于哪些游戏服，取值为规范大区码——
`ru` / `eu` / `na` / `asia` / `cn`（应用的 `REALMS`）。缺省、留空或五码齐全
均表示通用（所有大区适用）。作用域只是条目级元数据——国服专用的「船名
反和谐」声明 `servers: cn`；真实/罗马音舰名包与东亚字库补充（面向非中文
端）声明 `servers: ru, eu, na, asia`。应用按侧栏所选客户端的大区过滤插件
列表——不适用的条目根本不会出现——并为受限条目渲染一个压缩的适用范围
角标。转载插件的整理表在 `MOD_SERVERS`（`scripts/mod_hub_publish.py`）。

`author`（可选）是插件作者的显示名，`author_url`（可选）是作者官方
页面。作者署名只活在这两行里——各语言的展示名一律不携带署名（是
"Team Panels"，不是 "Team Panels by AutoSpy"）：索引器把这对字段
复制进 `mod-index.json`，目录页将其渲染为作者标签，链接经核实后可
点击跳转。两行的数据源是 `scripts/mod_hub_authors.json` 登记表。

#### 标准预览视频（`preview_video`）

线程可用可选的 `preview_video:` front-matter 行指向一个短视频预览。该视频是
目录详情页的点击播放预览（缺省时详情页沿用截图），因此必须小而适合网页播放：
**MP4 容器中的 AV1**（可退回 H.264），720p，8–20 秒，不超过 3 MB，
`faststart`（moov 前置），可选 AAC 音轨。视频放在本仓库的 release 下载树
（`…/releases/download/preview-media/<slug>.mp4`），或使用 GitHub 用户附件 /
raw 链接。索引器只保留 https 且托管于上述 GitHub 主机的链接，并以
`preview_video` 写入版本载荷；应用用 hikari 播放器在点击播放按钮后加载。

播放门面只在封面上保留播放按钮（无封面时渲染深色底 + 单独一个按钮——媒体
下方的格式行已写明标准），播放器卡片沿用与已安装 / 分层详情页一致的
asset-preview 样式。

#### 载荷预览（目录条目暂存）

`skin`、`ui`、`voice`、`audio`、`model` 类目的条目还会在详情页预览真实载荷，
复用与已安装 / 分层详情页相同的 AssetPreview 设施——不再另起炉灶。暂存是
显式的：面板给出带体积的下载按钮，压缩包走与安装一致的镜像阶梯 + 内容寻址
缓存（进度走 `preview:<id>` 总线），随后按安装自身的先包优先合并（重复目标
保留首个包的副本，差异副本丢弃并记录，跳过无用文件）提取到每条目缓存目录
`<cache>/mod-preview/<id>/merged`，并以标记文件（id + 版本 + 方案 + 包哈希）
作为键——再次访问直接列出，新版本或新方案重新暂存；至多保留最新的 6 个
条目加上刚暂存的一个。已下架的条目继续读取已暂存的本地缓存（本地缓存
语义），直到被清理。`mod_catalog_list_assets` / `mod_catalog_read_asset` 由此提供
贴图画廊与语音试听列表（带场景标题的 `.wem` 行，经共享音频播放器）——分类、
缩略图与转码都与已安装单元一致。视频类目只保留标准预览片段（为预览线程已有
的片段而暂存 50 MB+ 的包并不划算），功能类目从不暂存。

整条流水线已脚本化：`python scripts/mod_hub_preview_video.py encode --source <视频> --slug <slug>` 会跳过片头黑屏、完成编码并校验 3 MB / 20 秒预算；`publish --file <片段> --slug <slug> --discussion <编号>` 上传为 `preview-<slug>.mp4`，并幂等地改写线程 front-matter 与预览条目（`--dry-run` 只打印改写结果）。脚本按 `--ffmpeg` → `FFMPEG` 环境变量 → `PATH` 的顺序查找 ffmpeg，找不到时会自动安装 pip 包 `imageio-ffmpeg`（其 wheel 自带 ffmpeg）。release 下载树上任意 tag 均可——现有资产沿用 `mod-hub` tag。应用自身不捆绑 ffmpeg：预览由 Tauri webview 直接播放，只有生成片段或导入非 WebM 视频时才需要外部二进制。

用 Discussions 而不是 Releases 的原因：评论区就是用户反馈与兼容性回报（"14.6 实测可用"会被索引器吸收为兼容性信号），Watch/通知即订阅，零后端成本。

#### 安装时方案（`wowsp:presets`）

内置多种预置配置（例如标记的配色、面板的位置）的插件，以命名「方案」声明它们，而不是拆成 `-v1`/`-v2` 条目——插件滚动更新，版本号不承载变体。线程携带一个隐藏标签块与带方案标注的下载行：

    <!--
    wowsp:presets
    sasagcy: Sasagcy 配色 | Sasagcy palette
    classic: 经典配色 | Classic palette
    wowsp:presets
    -->

    - [`smi-sasagcy.zip`](url) — 1 KB · SHA-256 `…` · preset `sasagcy`
    - [`smi-classic.zip`](url) — 1 KB · SHA-256 `…` · preset `classic`

规则：每方案一行标签 `id: <中文> | <英文>`（id 限 `[a-z0-9-]`，声明顺序即目录顺序）；方案下载行是普通下载行加尾部 `· preset `id``；全部下载行都带方案标注的线程，其顶层包列表回填为第一个（默认）方案，保证旧版本应用仍能安装合理内容。应用在详情面板渲染分段方案选择器，安装时下载所选方案的包；没有包的标签会被索引器丢弃。

#### 款式族折叠与 `supersedes`

同一 HUD 元素的历史"一式一条目"（六款侧边面板、三款迷你面板、五款红绿灯动向指示）在目录里读作重复行。两个索引构建器（`scripts/mod_hub_publish.py` 的 `build_index` 与 `scripts/mod_index.py` 的 `index_discussions`）在最新版本解析之后统一执行 `scripts/mod_hub_families.py` 的 `fold_families`：族内成员折叠成一个带方案的条目，Discussions 线程保持一式一线程不变，只有发布的 `mod-index.json` 合并。折叠条目额外携带：

- **方案级媒体**：每个方案可带 `preview`（该款式的截图）与 `desc_zh` / `desc_en`（该款式的注意事项——互斥警告、毁回放等）。详情面板的预览图与款式说明随分段按钮组的选择动态切换，无方案级媒体时回落到条目级。
- **`supersedes`（条目级）**：旧"一式一条目"id → 方案 id 的映射。台账配对把它当作"本条目以该方案安装"处理（已装记录、角灯、方案落位、漂移检测、卸载与深链全部沿用）；安装任一方案时安装器先回卷族内所有旧 id 的记录——款式族互斥，装新款即替换旧款。

折叠配置（族的成员、方案 id 与双语标签）维护在 `mod_hub_families.py` 的 `FAMILIES` 表；族简介与各款式描述复用 `scripts/mod_hub_desc_i18n.json`。`drop_missing_assets` 资产门同样清扫方案级包列表，发布自检（两个脚本的 `selftest`）覆盖折叠与门扫。

### 3. 安装器

写入路径严格遵循 Aslain 约定：

```
<game>/res_mods/<game_version>/<files.to…>
```

流程：`解包 → 清单校验 → 哈希校验 → 冲突检测（同路径已装条目）→ 生成还原点 → 原子写入 → 登记安装记录`。

- **还原点**：安装前把将被覆盖的路径快照到 `%AppData%/wowsp/mods/restore/<ts>-<名称>/`；快照是强制的——失败则中止安装，绝不覆盖一个无法还原的原件（嵌套快照目录会被创建；旧的尽力而为复制会静默跳过它们）；
- **原子写入与回滚**：每个文件经 `<目标>.wowsp-part` → 改名落盘，全部动作进 journal；任一步失败即整体回卷（还原快照、删除新文件、修剪空目录），半拷贝的模组树永远不会抵达游戏客户端；
- **安装记录**：`%AppData%/wowsp/mods/installed.json` 记录每个插件的清单、来源、安装时间、写入文件清单——卸载与迁移都靠它。本地文件夹安装同样入账（source `local`），卸载时可还原其覆盖的原件；重装同一插件（目录安装按 id、本地安装按计划名）先回卷旧记录——快照永远指向原版文件，新版本删掉的文件也不会残留；
- **游戏守卫**：所有变更命令（目录/本地安装、卸载、单元启停、overlay 桩）在游戏客户端进程存活期间一律拒绝执行，与 Aslain 安装器的告警同理——运行中写入会撕裂半加载的模组；
- **冲突策略**：同一路径后装覆盖前装，但在 UI 明确提示"将覆盖 X 插件的 N 个文件"。
- **共享组件树**：每个 Aslain 依赖包都会克隆的运行时组件（TTaroModUtils、ModForge、`ModsInstaller_4_3_1`、ttaro 的 GUI/配置树及其 unbound 片段、各语言的 `ttaro-mod-config.mo` 文案、`@game` 的 gettext DLL）归属于组件本身而非任何一个包——与 Aslain 的 `<Implicit>` 共享运行时布局一致。它们绝不阻塞卸载：同一组件还有其他消费者时，树保留在当前字节上（后装覆盖且留存），离场记录的快照层随之丢弃；最后一个消费者的卸载才移除该树并还原其快照。私有文件的新占有者拒卸语义保持不变。

  记录模型与这一归属对齐：安装时，组件的写入文件归属到一个 UPSERT 的 `shared.<根-slug>` 台账记录（如 `PnFMods/TTaroModUtils/…` → `shared.pnfmods.ttaromodutils`），而不再克隆进每个依赖包的文件清单。最新一次安装定义组件的“代”（generation）——文件整体替换，每个内容代恰好保留一份快照层（该代安装时的捕获，绝非每包一份）：依赖包重装相同字节时只新增自己的包记录、不捕获任何新层；字节不同时则把旧代字节捕获为新层，并触发混版本分歧告警。包记录只保留私有文件外加一条 `shared_roots` 依赖边；依赖方永远靠计算得出、从不落库：依赖边并上旧台账内联的共享文件路径（不做迁移——旧记录的一切既有行为不变）。组件的生存期绑定在该消费者集合上：最后一个消费者离场（目录卸载、单元卸载或旧式记录离场皆同）时，`shared.*` 记录随之移除、删除其文件并还原其代快照层（某一代组件文件集缩小时，被缩掉的文件不属于任何记录——这是根粒度策略的自然结果：此类残留会一直跟随组件树，直到树本身移除）。对账（reconcile）对 `shared.*` 记录一视同仁——文件在盘即存活；webui 任何用户可见的已装列表都不展示它们（不匹配任何目录 id，记录驱动的多客户端同步行亦将其过滤）。

#### 3.1 已安装插件的管理

已安装列表以 **Aslain 的 `bin/<build>/res_mods/installed_mods.xml`**（`<mod name version installer/>` 平铺行）为锚：文件系统分组（`banks/<bank>`、`PnFMods/<dir>`、`gui/unbound2/<mod>`、`gui/<child>`、顶层 `*.xml` 补丁、其余顶层目录）按"归一化名称相似度"（精确 > 包含 > 公共前缀）挂到清单行上，App 展示的是安装器真正装过的插件，而不是裸目录。找不到对应文件的清单行仍以"仅清单记录"形式列出；没有被任何清单行认领的分组保留启发式身份。

贴图覆盖类单元（`content/`、`particles/`、`spaces/` 等兜底分组，含被清单行认领后的合并单元）附带一份**结构化内容分析**（`textureAnalysis` 字段，有界遍历 ≤2 万文件）：按路径签名归类（`content/gameplay/<国家>/<舰种>/…` 舰船与部件贴图、`content/unlocks/…` 涂装图标、`spaces/<地图>/…` 场景、粒子/文本/系统资源），并从贴图文件名解析出覆盖的模型单元（`JSB039_Yamato_1945_Hull_a.dds` → `JSB039 Yamato 1945`；首位段为 2–6 个大写字母 + 2–4 位数字的单元码，可读名截到 Hull/Gun 等部件词为止）。国家/舰种/类别均为语言无关代码，由前端按 locale 本地化展示；本地文件夹安装的预检计划复用同一分析器，`particles`/`spaces` 等贴图根目录在包布局识别中同样被认作覆盖签名。

每个插件单元支持两种操作：

- **临时停用** —— 单元内每个文件改名为 `*.bak`；重新启用则去掉后缀。扫描器能识别 `.bak` 文件（`mod.xml.bak`、`Main.py.bak`、`x.xml.bak`），停用的单元仍然可见、可再启用。目录名永不改动——游戏不再加载这些文件，PnF 加载器也找不到可导入的 `Main.py`。停用一个共享兜底分组（整个 `content/`、散落 gui 文件）而该分组同时承载着台账在册、文件却分布在他处的模组时会被拒绝：PnF 载荷的贴图或 unbound 片段一旦消失就是加载期崩溃，切换会改指到那个模组自己的条目。
- **卸载** —— 删除整个单元（含 `.bak` 孪生），向上修剪清空的父目录（不超过 `res_mods`），并同步删除该单元在 `installed_mods.xml` 里的清单行（原子重写）。被单元**完整**覆盖的台账记录走完整卸载——还原快照并删除记录；同时拥有单元之外文件（共享该目录树的另一个模组）的记录则被裁剪：只移除其被覆盖的文件及对应快照，卸载一个插件绝不顺手卸掉邻居。台账卸载同样清理记录文件的 `.bak` 孪生，停用中的模组不会变成幽灵残留。

**已知模组关联**。磁盘上的一个单元并不等于一个模组：多个已知模组会认领同一棵树里的文件。共享运行时组件（`PnFMods/TTaroModUtils`、`gui/ttaro`、各语言的 `ttaro-mod-config.mo` 文案、`@game` 的 gettext DLL、`PnFModsLoader.py` 标记）会被每个依赖包写入，而 `content/`、`gui/` 这类兜底覆盖树更是多个包的公共落点。因此已安装列表会为存在关联的每一行标注与该单元**关联的已知模组数量**——由 webui 用本地已持有的数据计算：写入文件清单落在该单元路径下的台账记录、该单元承载的共享组件的消费者集合（`shared_roots` 依赖边指向它的包记录），以及该单元自身身份配上的外来（Aslain）/目录配对。点开一行后，详情面板正文末尾会显示默认展开的「关联模组」区块（单元本身没有别的内容时，它直接排在面板标题下方，正文不再撑出一段空白把它推到底部）：每个关联模组列出自己的角色（本体 / 共享组件 / 依赖方）、在本单元认领的文件数与全量文件数，并在存在目录条目时提供跳转。受管行提供完整卸载——与目录卸载同一条台账回卷：该模组在 `res_mods` 任意位置的全部文件（含其他目录树里的残余及其 `.bak` 孪生）一并移除，被覆盖的原件得以还原，最后一个消费者离场的共享组件随之清理。Aslain / 清单行走单元卸载（同时剪掉 `installed_mods.xml` 里的清单行）；共享组件的**所有者**行本身不提供直接卸载：组件的生存期属于它的消费者。

**无用文件清理（预览图与截图）**。来自 Aslain 的包以及若干作者的载荷会夹带非游戏载荷的宣传物料——截图、预览文件夹、`desktop.ini`/`Thumbs.db` 之类的资源管理器噪音；它们过去会真的落进 `res_mods`，污染模组目录。现在由唯一谓词 `junk::is_junk_rel` 判定：图片扩展名（`png/jpg/jpeg/gif/bmp/webp/tif/tiff`）且文件名或任一路径段带有 screenshot / preview / showcase / thumbnail（中英文）标记，外加资源管理器元数据文件。安装器在创建目录之前就跳过这些**目标路径**——只装截图不会留下空文件夹，计划里的文件清单预览也与实际写入一致——并把跳过数量（`prunedFiles`）随报告返回，让 UI 能提示该包未在游戏目录留下宣传物料。功能资源（HUD 美术、场景与玩法贴图、`.dds` 载荷、`PnFMods` 脚本）永远不会被误判。已经污染过的旧安装可以显式清理：扫描会为每个单元附上无用文件足迹（`junkCount` 与最多 12 条的 `junkFiles` 样本），详情面板据此显示提示与清理操作，`mod_hub_clean_unit_junk`（与所有 `res_mods` 变更同等门禁）删除这些文件及其 `.bak` 孪生、向上修剪空目录，并从台账记录的文件清单里剔除这些路径，避免之后的卸载再追逐幽灵。

**安全模式**把当前整个 `res_mods` 以一次原子改名隔离（`res_mods` → `res_mods.wowsp-disabled`）——WG "安全模式"的支持套路：不删除任何文件让游戏绕过 res_mods 里的全部模组运行，是"到底是模组还是游戏本身"最快的二分法（个别文字模组会把 DLL 放在游戏根目录，那类文件不属于 res_mods、不受隔离影响）。一键即可完整还原到隔离前状态——包括游戏更新发生在安全模式期间、滞留在旧版本目录里的隔离树。安全模式期间所有变更命令（安装/卸载/启停/迁移/overlay）一律拒绝执行——写入会落进新建的 `res_mods` 并与隔离树漂移。

**单元警告**：扫描会标记两个已安装皮肤覆盖同一 `registerShipMod` 舰船 ID 的情况——只有一方能生效，两个单元都会在详情面板携带警告。

**台账对账**随已安装扫描运行：文件已全部不在盘上的记录（手工清理、bin 目录丢失——`.bak` 孪生与安全模式隔离树仍算存活）会被剔除，"已安装"角标保持真实。记录携带所属游戏安装（`gameRoot`），对账绝不波及其他安装的记录。不再被任何记录引用的快照目录在 24 小时宽限期后才会被垃圾回收，刚失败安装的快照得以留存待重试。

**按客户端区分安装范围**。检测到多个客户端时，目录条目的底部按钮会写明本次
操作的范围，而不是让它随「多客户端同步」开关隐含变化：只要部分适用客户端
已带有该条目（当前版本或旧版本）、而另一部分仍缺失，单独一个安装按钮
就会拆成**全客户端安装**（只向仍缺当前版本的适用客户端分发，已是最新的客户端
跳过）与**本客户端安装 / 升级 / 重新安装**（只作用于当前选中的客户端，与同步
开关无关）。全部适用客户端都已是当前版本时，底部仍只保留一个重新安装按钮，
其分发行为继续跟随同步开关——显式按钮永远不改变普通按钮的语义。

**详情抬头只替所选客户端说话。** 条目徽章旁的状态标签按**左侧栏选中的客户端**
判定：本客户端已装当前版本时读作「已安装 · <本客户端>」，其余已装客户端排在
其后；本客户端的记录过期时读作待更新；本客户端未装而其它客户端已装时读作
「本客户端未安装 · 已装于 …」，不再借其它客户端的记录声称已安装。标签背后的
客户端窗口仍可查看全部客户端的安装情况：窗口行与标签共用同一套四态（已安装 /
待更新 / 不适用 / 未安装），并标出当前客户端。两个刻意的回退让标签保持诚实：
未选中任何客户端时列出实际装有的客户端（没有「本客户端」可言）；条目不适用于
所选客户端的大区时保留服务器适用范围文案（窗口仍能看到其它客户端的安装）。
早于按客户端打标（`gameRoot`）的台账记录仍会匹配所有根目录——这类旧记录在
重装前可能在多个客户端上读作已安装。

所有变更操作（目录安装/卸载、单元启停/卸载、overlay 桩的安装/卸载）经同一把异步闸串行化：并发的目录安装可以同时下载，但台账写入与文件改名不会交错。

#### 3.2 共享清单（`res_mods/wowsp.toml`）

在所管理的模组旁边，WoWSP 会维护 `bin/<version>/res_mods/wowsp.toml`
（schema 1）——它是应用侧账本（`%AppData%` 的 installed.json）的共享对半：工具插件从
中读取自己的配置，检视游戏目录的人也能看到 WoWSP 装了什么、用的哪个方案。每次安装、
卸载、单元启停都会重写该文件；`[tools.*]` 表归各工具所有，重写时原样保留（手改安全）。

    version = 1

    [managed."battle.marker.traffic-v4"]
    name = "Ship Movement Indicator"
    version = "15.7.0.10"
    category = "battle"          # 目录分类；本地安装为 "local"
    source = "mod-hub"           # mod-hub | local | bundled
    preset = "sasagcy"           # 安装所选方案（见 wowsp:presets）
    enabled = true               # 与 `.bak` 启停保持同步
    installed_at = "2026-10-05T00:00:00+00:00"

    [tools."battle.ingame.stats"]
    panel_fade_ticks = 3         # 工具自定义键——WoWSP 只补默认值，
    journal_limit = 300          # 已有键永不覆盖

契约：`version` 是 schema 闸门（读到更新版本的构建不会改写该文件）；无法解析的文件被
隔离为 `wowsp.toml.invalid` 并从零重建；清空的清单会自我删除。旧 bin 迁移从不搬运该
文件——其中幸存的内容（启停状态、工具配置）合并进当前 bin 的清单。首个消费方是内置
的游戏内战绩插件：从自己的 `[tools]` 表读取 `panel_fade_ticks` 与 `journal_limit`，
缺省回退为上述默认值。

进程内该文件只有**一份读写上下文**：所有变更以 `ManifestOp` 经 mpsc 管道递给专职写
线程并等待回执，读取解析原子快照（tmp+rename）——多读一写，不存在可能漂移的平行副本。
三个节：

- `[managed.*]`——WoWSP 安装并拥有的单元（每次安装/卸载/启停/对账/迁移时重写）；
- `[tools.*]`——工具插件配置（归工具所有；WoWSP 只补缺失的默认值，永不覆盖已有键）；
- `[foreign.<installer>.<key>]`——**外来安装器**所装单元的识别：`aslain` 行来自整合包
  自己的 `installed_mods.xml` 台账，`modstation` 单元来自 WG 官方 ModStation 的
  `bin/<version>/mods/` 目录树（每次游戏更新被清空，因此靠重扫而非记忆）。每行携带尽力
  配对的 `identity`（名称对应的目录 id），各界面都可从这一份文件读取配对结论而非各自
  重新推导。已安装列表每次扫描都会刷新这些行。配对是分层的（名字精确 > 包含 > 字符
  二元组相似度，两侧都先剥掉停用词），因此整合包的驼峰命名也能对上目录的散文式命名。
  WoWSP 默认只描述外来单元，按用户明确操作才接手管理：外来单元面板提供禁用/卸载
  （Aslain 行走与本地单元相同的启停/卸载通道，并同步删除整合包清单行；ModStation
  目录树走专用的整目录卸载）；在配对的目录条目上重装即「注册」——切掉该条目的
  清单行、快照原文件，单元从此归 WoWSP 台账管理。

#### 3.3 内置悬浮面板加载器模组（M6）

悬浮面板窗口本身属于桌面端（Tab 触发截取，见 `commands/overlay/`），因此游戏内一侧只需
证明游戏正在运行并公布用户想要的模式。**桌面端尚未接入读取该加载器文件的消费者**——
本节记录的是未来集成使用的桥接契约，不是已接线功能。`mod_install.rs` 安装一个真实的 PnFMods 模组：
`res_mods/PnFMods/WoWSPLoader/Main.py`（源文件为
`packages/app/mod_templates/WoWSPLoader/Main.py`）；树中缺少共享的 0 字节
`PnFModsLoader.py` 标记时会补上。卸载只移除该模组目录，并在没有其他 PnF 模组依赖时
移除自家 0 字节标记（外来整合包创建的标记永不覆盖）。旧版占位布局（`res_mods/WoWSP.py`
与 `res_mods/PnFMods.py`）会在安装/卸载时清理，但仅当文件与本应用发布过的占位字节完全一致
（SHA-256 校验）——同一路径上的外来加载器条目（哪怕开头相同）不动。预发布双胞胎版本同样
收到模组条目，并在各自的树内用相同的 SHA-256 校验清理旧文件；双胞胎已有的
`PnFModsLoader.py` 标记永不覆盖（仅补缺失的）。

加载器的全部能力刻意只有文件桥：

| 文件 | 内容 |
| --- | --- |
| `heartbeat.json` | `{v, t, phase, overlay, launch}`——`t` 为毫秒时间戳，`phase` 为 `port` 或 `battle`，`launch` 恒为 `"unsupported"`；加载时立刻写，之后每个 tick 重写 |
| `status.json` | `{v, api, launch, reason, overlay, heartbeat_seconds}`——持久的能力声明；判定变化时写入（写失败会在下一 tick 重试） |
| `../../wowsp.toml` | 每个 tick 读取 `[tools."overlay.loader"]` 表：`enabled` 决定 `overlay`（1/0），`heartbeat_seconds` 决定港内 tick 间隔（钳制 1–30 秒）；`launch` 是安装器的能力记录，加载器不读取。WoWSP 只补默认值，不覆盖手工修改 |

它**无法**拉起 WoWSP。PnFMods 沙箱没有进程启动 API：导入白名单（本模组仅用
`import time`），内置函数亦为白名单（Lesta 上连 `globals`/`eval`/`int`/`str`/异常类都不在），
`subprocess`/`threading` 也不存在。加载器在两份桥文件和日志行里如实写明这一点，而不伪装
启动器。因此 M6 的自动拉起仍被阻塞在沙箱提供的钩子（或游戏外的启动器）上；在此之前由用户
正常启动 WoWSP。

`scripts/check_overlay_loader.py`（CI 步骤「Overlay loader sandbox conformance」；
`just check-overlay-loader`）用与游戏内探针相同的残缺内置函数集执行发布文件，驱动
加载 → tick → 战斗 → 退出，校验两份桥文件、配置读取、回调重新调度节奏与导入白名单。
`cargo test -p wowsp_tauri mod_install` 覆盖安装/卸载、按字节精确匹配的旧布局清理、共享
标记规则与预发布双胞胎夹具。

### 4. 版本迁移与兼容性确认

**已落地（检测 + 一键迁移）**：扫描会报告所有仍含文件的旧 `bin/<版本>/res_mods`（`mod_hub_stale_versions`），资源页顶部给出告警横幅；`mod_hub_migrate_stale_bin` 把滞留文件移入当前版本的 `res_mods`（同卷逐文件改名；冲突**保留新装**——当前树已有活动文件或禁用孪生时滞留副本即被丢弃，滞留孪生在其活动副本存在时同样丢弃，绝不覆盖任何现有文件；当前树缺少活动文件时禁用孪生随迁；滞留的 Aslain `installed_mods.xml` 随旧目录消亡、不移植幽灵清单行；迁移完清空旧目录，并把台账记录的 `bin_version` 重定向到当前版本；受 mod-hub 闸与游戏运行守卫保护）。

**已落地（探针滞留看门狗）**：捆绑游戏内探针的滞留副本不再等横幅点击。应用启动时派生的看门狗每 5 秒重扫全部检测到的安装；当客户端实际加载的构建（pin 感知目标）缺探针、而某个更旧构建仍带有探针时，在 mod-hub 闸保护下、游戏关闭且安全模式关闭的前提下把探针重装进当前树——禁用态滞留副本恢复为禁用，且搬运源必须严格早于目标，预发布暂存树绝不会移植到回退 pin 的树上。每安装一份意向账本（应用数据目录下的 `probe-repair.json`）记录用户对探针的最后态度：手动安装/卸载、Mod Hub 对捆绑探针的单元卸载、迁移搬运都会写入，`uninstall` 裁决在用户再次安装之前跨每一次轮换持续生效（迁移搬运会写入 `install`，恢复探针即重新武装看门狗而非封禁它）。

**已落地（陈旧 gui 覆盖可见性）**：客户端按**整文件遮蔽**读取自己的 `gui/`
粘合文件（`uss_settings.xml`、`fontconfig_scaleform.xml`、
`battle_elements.xml`）——任何插件把它复制进 `res_mods` 就整体顶替了客户端
的原件，因为引擎从不合并 XML。客户端更新退役或改名这些覆盖所加载的资源后，
陈旧副本仍会去要那个已不存在的目标，于是某个 UI 场景悄悄缺一块（现场反馈：
港口兵工厂活动页只有部分内容显示；该客户端的组合是探针 + 两个 Aslain 插件，
**探针本身无关**，陈旧覆盖才是）。`commands/mod_integrity.rs` 现在直接读加载
指令（`<swffile>` / `<xmlfile>` 元素体、`<fontconfig>` 内的 `<path>`，以及
`element url=` 与 `url source=` 属性）并覆盖 `.swf`/`.xml`/`.ttf`/`.unbound`：某个指令指向的资源
在插件树和客户端索引里都不存在时，就成为 `dangling_ref` 发现项——复用已有的
启动前提示卡（原先只覆盖损坏 SWF 这类），处理方式仍是「停用或更新对应单元」。
`.unbound` 片段现在也算粘合文件（崩溃分析器的引用扫描早已读它）。刻意保守：
只认**指令位置**（正文提及、`<format>` 模板、绝对路径一律不算），且不自动阻断
也不自动删除——正当换肤插件本就会有意替换客户端资源。

**已落地（批处理的两道闸：版本 + 包能力）**：目录条目发布其负载所针对的游戏版本区间，
每个客户端自身的 `preferences.xml` 固定值记录它实际运行的版本
（`commands/mod_catalog/version_guard.rs`）。两道**互相独立**的闸都走
`InstallReport.skipped`（`skipped_kind` 标明是哪一道），由调用方按需开启：

- **版本闸**——只有 mod hub 的安装**扇出**（用户为当前客户端装了插件、再镜像到其余
  客户端）开启：一次**确信**的区间不匹配会在写下第一个字节之前跳过该客户端。它刻意
  不用于逐客户端更新批处理与对账计划——那两条路径更新的是各客户端自己的台账副本，
  落后一个版本的 WG 客户端（如目录面向 15.10、CN 还在 15.9）必须照常更新。
- **包能力闸**——侧边栏的一键更新批处理与对账/同步全部计划，对**非当前激活**的目标
  开启。包本身完好、但其粘合文件加载的字体资源目标客户端并不索引（整文件
  `gui/fontconfig_scaleform.xml` 覆盖撞上自带另一套字体家族的异源客户端）时，返回
  安静的规则跳过，不写入任何文件；包没问题，是客户端装不了。该类别刻意收窄到
  `.ttf` 引用：无效 SWF 或缺失的 `.swf`/`.xml`/`.unbound` 加载属于最初的包缺陷崩溃
  类别，任何目标都保持硬拒绝，坏包绝不会被静默跳过。完整条目仍写入 WARN 日志（包
  依旧可上报），且能力跳过以 localStorage **持久记忆**（跨重启生效——仅会话记忆会让
  同一个装不上的更新每次启动都重新出现在徽标里，用户报告 2026-11-20）、以目录包版本
  为作用域，徽标不再反复提供只能再次被跳过的更新，直到包版本变化或用户显式重试
  （客户端自身更新并不会解除该记忆）。前端所有跳过路径都会入账记忆——一键更新批处理、
  mod hub 安装扇出、对账计划（对账的跳过不落台账，本就无可入账）——包版本推进或记录
  离开台账时，失配的记忆行随每次新鲜度评估自动清理。

**当前激活的安装**始终保留硬拒绝——该客户端是用户自己选的，完整性闸的「拒绝安装」
就是给他的答复。未选中任何激活安装时没有可优待的客户端，批处理的所有目标同样保留
硬拒绝。现场沿革：2026-11-20 的报告（Lesta 客户端上的 Info Panel 包）把这句
拒绝当成整批「更新失败」抛了出来；批处理与同步全部计划现在对非激活目标改用能力跳过。

**已落地（树版本戳 + 陈旧信号）**：`wowsp.toml` 带 `[tree] game_version` 戳
——记录这棵 `res_mods` 最后是为哪个客户端版本写入的——每次目录安装都用客户端
自身的 `preferences.xml` 固定值盖上（`mod_hub::manifest::stamp_tree_for_game`）。
这是台账事后无法补出的一项事实：记录知道插件**何时**装上，不知道它是**为哪个**
客户端装的。`mod_hub_tree_version` 把它与当前固定值比较，返回
`{treeGameVersion, gameVersion, stale, riskyPaths}`；判定为陈旧时
`riskyPaths` 列出「陈旧即致命」的文件——松散的 `gui/<file>` 粘合覆盖，以及
`gui/fonts/**`——资源页据此弹出告警横幅，写明两个版本号与文件数。两条刻意的
边界：**没有版本戳的树不会被判为陈旧**（在字段存在之前写入的树，不该因为少一个
字段就算过期），并且不删除、不停用、不阻断——正当换肤本就会有意替换客户端资源，
横幅只说明该从已安装列表里停用哪些文件。

**已落地（版本基准 + 戳随客户端走）**：模组管理的插件树默认跟随客户端
（`preferences.xml` 固定值优先），另提供每台安装各自记忆的**手动版本基准**
（`mod-baseline.toml`，模组管理 ⋯ 菜单）：`latest` 把插件树强制指向磁盘上
最新的 `bin/`（预发布期提前适配下一版本），数值则钉住指定 bin，缺省即自动。
切换基准会把现有插件树**搬**到目标树（只补缺——绝不覆盖、绝不删除），台账
改指、清单合并、加载标记随行、预发布镜像同步；源树原样保留（客户端可能仍
在加载它）。强制指前时，客户端仍在加载的旧 bin 不会被误报为残留。

戳的自动适配：探测到「自动跟随 + 插件树就是客户端加载的树 + 戳严格早于固定
值」时，检测直接把戳盖成固定值——预发布镜像与迁移把文件带了过来，信号不该
再纠缠它自己已完成交接（2026-12-07 现场：15.11 客户端永远挂着「按 15.10
安装」）。从不向下盖章（更新的戳意味着树被写到客户端前面——保持原样），
空戳不发明（#1927 的不认定规则）。`latest` 基准在客户端真正切换后与自动
合流，同样盖章；数值钉住的基准则永不参与——那是用户对「服务哪个客户端」的
明确裁定。安全模式隔离的是模组管理面的基准树：强制指前时客户端在切换前
仍按旧树加载，横幅文案以「客户端切换后生效」为准；数值钉回时，介于基准与
客户端之间的散落 bin 不进残留清单（回到自动即自愈）。

**规划中（按兼容性分级的迁移向导）**：游戏更新（检测到 `bin/` 出现新版本目录）后自动进入迁移向导：

1. **扫描**：读取旧版 `res_mods/<旧版本>/` 与安装记录；
2. **分级**：
   - 新版本的 `game` 区间命中 → **自动迁移**（复制到新版本目录）；
   - 区间未命中但有 Discussions 回报告知可用 → **标记"社区确认"**，一键采用；
   - 区间未命中且无信号 → **待确认**，用户逐项决定（尝试启用 / 暂时搁置 / 等待更新）；
   - 已知冲突（作者声明弃用、索引标记 broken）→ **建议移除**；
3. **回滚**：迁移产生新还原点，一键回到迁移前状态。

### 5. 内容浏览器（大头）

皮肤涂装与语音包占内容量的 90%+，因此浏览器为它们优化：

- **分类轴**：舰船 / 系列 / 角色 / 语种；皮肤有预览图轮播，语音包可试听；
- **批量操作**：多选安装、依赖自动补齐（语音包依赖的soundbanks 基础包自动带上）；
- **下载**：模组包同样分块断点续传（语音包常见 100MB+；中断的安装、预览或暂存下一次从内容寻址的 `<cache>/mods/pkg/<sha256>.zip.part` 继续，重新发布的包会换用新的 part 文件），并发限速，装完强制 SHA-256 校验——校验通过才改名进入缓存，不匹配则丢弃不可信字节；
- **CC0 优先**：索引只收录声明 CC0（或兼容自由许可）的资源，安装页显著标注许可。

### 6. Discussions 索引器

一个 GitHub Actions 定时工作流（也可手动触发）：

1. GraphQL 拉取带 `wowsp-mod` front-matter 的资源帖；
2. 解析 front-matter + 附件链接 + 评论区的版本回报信号；
3. 产出 `mod-index.json`（按分类聚合，含最新版本、哈希、兼容性信号），由 `scripts/mod_hub_sync.py` 发布为 `mod-hub` release 的同名资产；
4. 官网 `/mods` 目录页与应用内浏览器共用这份 JSON——**无自建后端**。

### 7. 上游自动同步

Mod Hub 现有的 142 个工具类条目来自 Aslain's WoWs Modpack 的一次离线批量搬运
（`scripts/mod_hub_publish.py`，维护者手动按需执行）。上游从不静止：以
`ContentVersion`（如 `v.15.9.0 #05`）持续滚动更新，公开目录只保留当前版本（旧版本
Configuration 404）——搬运来的快照每次上游更新都会过时。上游 zip 文件名内嵌内容
md5 的前 8 位十六进制，等于自带内容指纹（204 个绝对 URL 的 `.7z` 条目例外，无指纹）。

`.github/workflows/mod-hub-sync.yml`（每 6 小时 `schedule` + `workflow_dispatch`
手动触发，`concurrency` 串行）调用 `scripts/mod_hub_sync.py`（流水线子命令
`detect` / `apply` / `index-only` 与离线 `selftest`；`render-summary`
负责把已保存的报告重新渲染）：

| 子命令 | 行为 |
| --- | --- |
| `detect` | 只读 diff 上游 + 报告 |
| `apply` | 真实同步；`--dry-run` / `--include-new` / `--no-gc` |
| `index-only` | 仅重建并重发 index |
| `selftest` | 离线自检 |

#### 无状态对账

不持久化任何上游快照。包改用内容寻址命名——`pkg-<md5 8>.zip` / `pkg7-<sha256 12>.zip`
（跨条目相同内容自动去重）——因此**已发布的 Discussion 帖正文本身就是同步状态**
（下载行里的资产名 + sha256）：每次运行拿上游 Configuration 与活帖做 diff，只处理
差量。首次迁移会把旧 `<slug>-partN.zip` 命名一次性全面翻新。

#### 版本语义

只有包内容真正变化的条目才升 `version`（webui 的 `pluginUpdates` store 以字符串相等
判断更新提示，内容未变绝不能升号）。游戏兼容区间（`game` front-matter）每次都刷新——
由上游 `root.xml` 的 `Cache.Version` 派生出形如 `>=15.9 <15.10` 的区间——不升
`version`，也就不触发全量更新提示。游戏小版本升级自动跟进（维护者已拍板），不做人工闸。

#### 资源卫生（预览图与截图）

重新托管的包在打包上传之前会先剥掉非功能的宣传物料：`scripts/mod_package_hygiene.py`
是 App 安装侧过滤（`commands/mod_hub/junk.rs`，两份谓词的真值表一致）的**发布侧孪生**。
垃圾 = 资源管理器/系统元数据文件（`desktop.ini`、`Thumbs.db` 等），或文件名/任一路径段
带 screenshot / preview / showcase / thumbnail（中英文）标记的图片；`.dds` 与正常命名的
功能资源永不命中。不带垃圾的包保持原始字节（内容地址与帖子下载行因此原样不动），
干净资产零抖动。两个入口都会执行该过滤：手动发布器的 `download` 阶段与同步引擎的
`download_record_packages`。

该过滤在两个入口的**下载阶段**执行，因此每个新摄入的包版本在对外服务前就已干净。
现有重新托管目录已做过端到端核验（全部 170 个唯一资产扫描：604 个图片成员全部是
`res_mods/gui` 下的功能性 HUD 美术，零预览图/截图成员）——用户在磁盘上看到的宣传
物料来自第三方安装器自己的目录树，而不是 hub 的包；App 的安装侧跳过与按单元清理
命令（`mod_hub_clean_unit_junk`）在那里构成第二道防线。

#### 两阶段下架

上游条目消失 / 被禁用 / 移出同步范围时：

1. **标记 stale**：帖子正文加入隐藏的 `wowsp:sync-stale` 注释块（`reason` / `since` /
   `content_version`）与可见的双语警示（"同步来源已关闭，待人工复核后下架"）；条目仍可安装；
2. **下架（人工）**：关闭该 Discussion 即彻底下架——爬虫据 `closed` 判定 delisted。
   24 小时宽限后，未被任何帖子引用的 release 资产被 GC（单次上限 150 个；引用集过小则
   跳过本次）。运行报告（步骤摘要）会列出全部待复核条目。

上游恢复后，下次同步自动摘除 stale 标记。

#### 新条目提案制

未登记 `SLUG_MAP` 的新 Aslain 条目绝不自动发布：只出现在报告的 `pending`
清单里。维护者补 `scripts/mod_hub_slugs.py`（可选补 `mod_hub_authors.json` /
`mod_hub_desc_i18n.json` / `mod_hub_families.py`）后，用 `workflow_dispatch`
（`mode=apply`，`include_new=true`）发布。

#### 信任链与 relay 加固

`mod-index.json` 仍是 `mod-hub` release 的资产。本设施同步启用 relay 的 mod-hub 签名
digest 通道：index 字节一有变化，工作流就用 `WOWSP_DIGEST_SIGNING_KEY` 签发
`packages/pairing-relay/digests/mod-hub/` 文档：

    scripts/publish_digests.py --channel mod-hub --tag mod-hub \
        --assets mod-index.json=<sha256> --latest --require-signed

同一 PR 在 `wrangler.toml` 补上 `!/api/digests/mod-hub` 两条 negation 与
`DIGEST_PUBLISHED_CHANNELS` 扩展。首份 digest 文档必须与 negation 同批部署——否则该
路径会落到 SPA 200 而不是 gated 404。PR 自动 squash merge 并触发 site 部署，随后验证
`https://wowsp.langyo.xyz/api/digests/mod-hub`。细节对齐 `release.yml` 的 app digest
job 模式。

#### 安全闸

- 每个下载包做 zip magic / 解压 / repack 校验；
- 每个下载包都做**内容**层面的包集合审计：载荷只有原始 OlliN
  `ShipIdentity.unbound` 模板（`res_mods/gui/unbound2/!shipidentity/`）的包会被剔除
  ——Aslain 在安装时才解析模板里的 `*_INSTALLED` 组件开关，WoWSP 直接分发未解析模板
  会让新联动船的港口船名变空白（#1634）；模板混入功能载荷的包拒绝发布（须由维护者拆分）；
- 同一条目的两个包写同一目标路径且字节不同时发布并告警，不再让安装顺序决定谁覆盖谁
  （安装合并固定保留第一个包的副本并在报告中说明冲突；字节相同的重复目标静默放行，作为共享运行时去重）；
  已发布条目里的历史重复目标只上报，由维护者在上游另行消解；
- 资产上传按 digest 幂等（相同 sha → 跳过）；
- index 资产存在性闸：缺失超过 25% 拒绝上传 index（delisted / stale 条目豁免）；
- 发布后回读校验已发布的 index；
- 失败时回滚到上一份 index，并开告警 issue；
- 讨论区批量更新限速 ≥1 秒/次。
- 共享运行时包（Aslain 的 `<Implicit>` 块——TTaroModUtils、ModForge 蓝图引擎）
  会并进每个 `RequiresAny` 依赖条目的包列表，安装即自包含；多个插件共享同一份，
  帖子里有说明（Aslain 下卸载某个插件后同类插件可能失效，重装任意一个即可恢复；
  WoWSP 则按安装器的共享组件策略在仍有消费者时保留共享树，自家卸载不会波及同类）。包级
  `Requires`/`RequiresAny` 是 Aslain 的条件变体选择器（按你勾选的其他插件
  安装对应分包）；WoWSP 与过去一样发布条目的全部分包，因此刻意不建模。
  `UnpackTo`/`Preserve` 同样无需建模：安装器已会把 zip 根目录的原生库
  （`gettext_x64r.dll` 这一类）作为 `@game/...` 落点搬进游戏根目录。

#### 按条目同步策略

`scripts/mod_hub_sync_policies.json` 把目录 slug 映射到每次同步都会遵守的
策略：`"auto"`（默认——完整同步）、`"manual"`（条目保持选中，但上游变更被
扣下不发布、仅在报告中列出，直到策略改回 auto）、`"skip"`（从目录移除；被
跳过条目的帖子永远不会被标记失效）。缺省即 auto——不改登记表就什么都不变。

#### 报告

每次运行产出 `sync-report.json`（随运行落盘）并渲染进步骤摘要——这是唯一的报告渠道。
旧有固定标题的跟踪 issue「[mod-hub-sync] Upstream sync report」已于 2026-11 移除：
本仓库的工作以 gitmoji 标题的 squash PR 宣告（AGENTS.md §1），同步唯一的仓库内产出
（relay digest 文档）本来就走这条路；不改动仓库的报告只是运行元数据，不该变成公告。
`apply` 失败时仍会另开告警 issue——无人值守排程下可行动的事故信号（`issue` 子命令
去重到唯一的开放告警 issue），也是本自动化会发的唯一 issue。

#### 运行手册

- 手动触发：Actions 页 `workflow_dispatch`，或
  `gh workflow run mod-hub-sync.yml -f mode=apply`；
- 新条目策展：补 slug 登记表（见上），然后以 `include_new=true` 跑 apply；
- stale 复核：关闭 Discussion 即下架；上游恢复则下次同步自动摘除标记；
- 内容闸迁移：改动包内容闸后跑一次 `apply --reaudit`——它会强制下载并审计同步范围内的
  每个条目（含差异判为 unchanged 的条目）；日常运行保持增量，只审计包确实变化的条目。

#### 合规姿态

维持"重托管 + 署名 + 来源链接 + 通知下架"的现状（`license: Unspecified (upstream)`）。
自动化不改变该姿态，但会放大规模；后续按作者 / 许可登记表逐条调整同步策略（登记表
本身设计为后续项）。

## 里程碑拆解（M10）

| 子项 | 内容 | 依赖 | 状态 |
| --- | --- | --- | --- |
| M10.1 清单与仓库约定 | manifest schema、包结构、Discussions 帖子模板、索引 JSON schema | — | **部分落地**——索引 JSON schema（`scripts/mod_index.py` 的 `{"schema": 1, "mods": …}`）及其解析的 front-matter 约定（`wowsp-mod`、`wowsp:i18n`、`wowsp:presets`、`aliases`、`servers`）已在使用；包级的 `wowsp.mod.toml` 读取器已落地（`commands/mod_hub/package_manifest.rs`：强类型解析 + 校验报告），但尚未接入安装流程（磁盘上的 `res_mods/wowsp.toml` 是另一个文件——受管单元谱系的共享清单） |
| M10.2 安装器 | 通用包解包/写入/冲突/还原点/安装记录 | M10.1 | **部分落地**——文件夹安装是真实通道：`classify_package` → 计划 → 日志 → `<data>/mods/restore/` 下的覆盖前快照 → 原子写入 → 安装记录，并带冲突告警与游戏运行中守卫。压缩包直接安装仍未实现：`.zip` / `.7z` 源会被直接拒绝并提示「archive payloads need M10.2 unpack support — extract it to a folder first」（`commands/mod_hub/classify.rs`） |
| M10.3 索引器 | Actions 工作流产出 `mod-index.json`，官网目录页 | M10.1 | **部分落地**——索引器已落地：`.github/workflows/mod-hub-sync.yml`（定时 + `workflow_dispatch`）驱动 `scripts/mod_hub_sync.py` / `scripts/mod_index.py`，索引作为 `mod-hub` 发布页的 `mod-index.json` 资产发布，由应用内目录消费。尚未落地的是官网一侧：`packages/website/src/views/ModsView.tsx` 只是介绍页、不读取索引，可浏览的 `/mods` 目录页还没做 |
| M10.4 迁移引擎 | 版本漂移检测、分级迁移、回滚、兼容性确认 UI | M10.2 | **部分落地**——检测与一键迁移已落地（`mod_hub_stale_versions`、`mod_hub_migrate_stale_bin`、`mod_hub_migration_plan` / `mod_hub_migration_execute`、MigrateWizard、树版本戳与手动版本基线）；版本守卫只告警不拦截。「版本迁移与兼容性确认」一节里的 auto-migrate / community-confirmed / unverified 分级流程与一键回滚仍是计划形态 |
| M10.5 内容浏览器 | 分类浏览、预览试听、批量安装、断点续传 | M10.3 | **部分落地**——分类浏览、预览（截图、标准预览短片、暂存载荷预览、语音试听）、预设选择、按客户端安装范围以及针对待安装项的一键更新批处理均已上线。跨条目多选批量安装与 CC0 限定索引门禁仍未做；模组包下载已从内容寻址的 part 文件跨安装、预览与暂存续传 |
| M10.6 Aslain 迁移助手 | 识别 Aslain 已装条目并纳入安装记录——已通过分层配对 + 注册重装接管落地（安装时切掉整合包清单行） | M10.2 | **已落地** |

## 安全与合规

- 只索引声明自由许可（CC0 优先）的资源；版权内容（如官方联动语音）不收录——这是公布的立场，尚未成为强制门禁（见 M10.5）；
- 所有包强制 SHA-256 校验；含可执行脚本（PnFMods）的包安装前需显式授权并在 UI 标红；
- 官方附带补丁（IME 修复等）随 WoWSP 安装器签名分发。

## 美化定制分层（有序资源包）

游戏客户端只读取唯一的覆盖树 `bin/<build>/res_mods`，整文件遮蔽、没有优先级，
分层因此由应用负责生成，而不是游戏本身。每个纯资源包在安装时也会复制一份到层存储
（`<app-data>/mods/layers/<packId>/<version>/`，含 `files/` 与
`layer.json`），`layer-stack.json` 则为每份游戏安装保存一条有序栈：
索引 0 是最顶层，优先级最高。

- **零代码栈**：含代码的包（PnFMods、`ModSchemas` / `ForgeBlueprints`、
  `gui/unbound2`）不是层——栈只替换视觉与音频，这正是 WG 模组政策允许的
  范围。
- **顺序**：初始栈为安装顺序的倒序（最新在最上），存量安装的行为因此与过去
  完全一致——后装的覆盖前装的。
- **渲染**：逐路径取启用的最高层。写入以临时文件 + 改名原子落盘，覆盖前先
  快照，失败即回滚。由旧记录、外来安装器或功能记录占用的路径永不覆盖，
  上报为受阻（blocked）。不再被任何层提供的路径只有在字节仍等于某层的存储副本时才
  删除，因此外来文件与已还原的快照得以留存；预发布的 `bin` 孪生目录一并
  镜像。
- **层类别**：`override` 为整文件覆盖；`additive` 用于语音包（每个
  `banks/mods` 目录一个槽位，在游戏内选择）；`registered` 是 PnF 式独占
  槽位，暂时保留。槽位冲突会在 UI 中提示。
- **生命周期**：安装把包追加到顶部并保持已渲染；排序与启停只把栈标记为脏。
  只有显式渲染才会应用它，且客户端运行时拒绝执行。卸载移除该层并把栈标记为脏，
  下次渲染由下层接管；游戏更新（出现新的 `bin/<build>`）从存储重新渲染，
  而不是搬运文件。
- **UI**：「材质」与「语音」两个大类合并为「美化定制」，已安装列表则变为可拖拽
  的分层泳道（hikari `HkDraggableList`，顶部即最高优先级）。详情面板显示
  优先级位次、被覆盖（`covered_by`）与被遮蔽（`shadowed`）数量、槽位、按类别
  渲染的层内预览（见「层内预览」）与操作（置顶 / 上移 / 下移 / 置底 / 停用 /
  卸载 / 更新），另附一份渲染报告，列出受阻与冲突的路径。

### 视频包

视频包替换客户端的登录 / 开场视频：`gui/video/login/main.webm`（1080p）
与 `main_low.webm`（720p），VP9 + Vorbis、25 fps，资源包可只带其中一档。
原版文件仍在客户端的 pkg 虚拟文件系统（VFS）里，`res_mods` 按路径将其
遮蔽——无需写入 `idx`/VFS；删除资源包的文件即可恢复原版视频。层详情页
从层存储列出该包的视频（见「层内预览」；未纳入分层存储的旧式层仍回退到已
渲染目录）并内嵌播放：存储路径经
`mod_hub_layer_asset_file_path` 解析为绝对路径并授权给 Tauri 的资源协议，
视频字节直接流向播放器，不经过 IPC。同一时间只播放一个主档（hikari 播放器）：
优先 `main.webm`，其次第一个不含 `_low` 的文件，再次按名称第一个；
其余画质只以「文件名 + 大小」紧凑文字行列出，不再渲染第二个播放器。

### 层内预览

层详情面板预览受管资源包时**直接读取层存储，而不是已渲染的游戏目录**——
即使层栈尚未渲染或该层已停用，也能看到包里有什么。三个面向层存储的命令
与已安装单元的预览命令一一对应：`mod_hub_layer_list_assets` 列出载荷（分类
规则与 `mod.xml` 语音场景元数据与 `mod_hub_list_assets` 一致），
`mod_hub_layer_read_asset` 返回单张解码后的缩略图或音频载荷，
`mod_hub_layer_asset_file_path` 把视频解析为绝对路径交给资源协议（层存储位于
`%APPDATA%`，落在静态白名单之外，因此按请求逐个授权文件）。三条命令都以
该层的存储清单为前提，猜测的包 id / 版本读不到任意目录。面板按层的类别选择
区块：视频包沿用登录视频区块与「单一主档」播放规则；语音 / 音频包列出带场景
标题的行，经共享音频播放器试听；其余材质包渲染它所携带图片的懒加载缩略图
阵列。层存储载荷不展开 3D `.geometry` 网格——模型舞台仍只属于已安装单元预览；
未纳入分层存储的旧式层继续使用已渲染目录的视频回退，直到重装进存储化层栈。

## 自定义导入安装（Custom import）

模组管理 · 美化定制的本地入口为 **自定义导入安装**：面向用户在目录之外自制或
下载的素材（开场视频、语音包、材质贴图等）的三步向导。向导不要求用户先备好合
规的插件包目录，而是**自己组装**出合规的 `res_mods` 形状，再走既有的本地安装
管线（安装日志、覆盖前快照、安装记录、`wowsp.toml` 行、层接管），因此自定义
导入不可能种下平台会拒绝的目录树。

- **第一步 · 装什么**：开场视频 / 语音包 / 材质贴图 / 其他资源，每行写明该类
  型的「要求」（见下表）。完整的插件包（PnFMods、脚本等）仍走普通目录安装，
  该步骤底部留有入口。
- **第二步 · 选资源**：视频类型打开系统单文件选择器（`.webm` / `.mp4` /
  `.mov` / `.mkv`），其余类型复用目录选择器。选中的路径同时登记为本次会话
  的授权源；后端只读**探测**返回文件名、大小、将要写入的 res_mods 结构，以及
  全部阻断原因（后端只给语言中立的 code，前端本地化）。仍有问题时「下一步」保
  持禁用。可选的显示名称用于命名安装记录与接管的层——裸语音包也用它作为 bank
  目录名。
- **第三步 · 合规化并注册**：素材先在 `<app-data>/mods/import-staging/<uuid>/`
  组装（无论成功失败都会清理），再由与目录导入相同的分类器分类，走本地安装管
  线写入，最后被美化层栈接管。该步骤显示由 `wowsp://custom-import-progress`
  （`{stage, percent}`）驱动的进度条；成功后展示「已注册为层：<名称>」，并把
  新层在泳道中选中。

各类型的合规规则（`mod_hub_import_custom`）：

| 类型 | 接受的源 | 写入结果 |
| --- | --- | --- |
| 开场视频 | 单个 `.webm`（直接复制，上限 200 MB；文件名以 `_low` 结尾即 720p 档）或 `.mp4` / `.mov` / `.mkv`（转码） | `gui/video/login/main.webm`（1080p）与 `main_low.webm`（720p） |
| 语音包 | 含 `banks/mods/<bank>/mod.xml`（附 `.wem`）的目录，或根目录散放的 `mod.xml` + `.wem` | 原样成树，或把散包包装进 `banks/mods/<显示名>/` |
| 材质贴图 | 至少含一个覆盖根：`content/`、`gui/`、`spaces/`、`particles/`、`texts/`、`camouflage/`、`system/` | 原样成树 |
| 其他资源 | 与材质相同的根规则 | 原样成树（`category: local`） |

其余情况一律按「期望的结构」报错拒绝，而不是装一半。指向链接的源条目（符号链
接、目录联接）会被与目录安装相同的禁跟随遍历拒绝；应用自身的数据目录永远不是
合法源。素材外若只套了一层目录（解压包常见），该层会被剥掉，因此选外层目录或
素材目录都能通过。

### ffmpeg 依赖（仅视频）

客户端只加载 VP9 + Vorbis 的 WebM，因此非 WebM 视频需要**外部** ffmpeg——应用
既不内置也不下载它。探测顺序：

1. 应用可执行文件同目录的 `ffmpeg.exe`（便携版通常放这里）；
2. `%LOCALAPPDATA%\WoWSP\tools\ffmpeg.exe`；
3. `PATH`。

找到 ffmpeg 后按两条既定命令转码（25 fps、lanczos 缩放、libvpx-vp9、libvorbis
48 kHz 立体声；进度由 ffmpeg 的 `-progress` 输出解析并通过上述事件上报）：

    ffmpeg -y -i <src> -vf "fps=25,scale=1920:1080:flags=lanczos" -c:v libvpx-vp9 -row-mt 1 -cpu-used 4 -crf 31 -b:v 0 -c:a libvorbis -ar 48000 -ac 2 main.webm
    ffmpeg -y -i <src> -vf "fps=25,scale=1280:720:flags=lanczos" -c:v libvpx-vp9 -row-mt 1 -cpu-used 4 -crf 38 -b:v 0 -c:a libvorbis -ar 48000 -ac 2 main_low.webm

缺少 ffmpeg 时，非 WebM 源在探测阶段即被阻断（无法点「下一步」）；直接调用命令
也会返回同样的说明并附上可复制的完整命令；转码失败则回传 ffmpeg 自身的 stderr
尾部与实际执行的命令。

命令：`mod_hub_pick_custom_file`（单文件选择器 + 授权）、
`mod_hub_probe_custom_import`（只读的第二步结论）、
`mod_hub_import_custom`（组装 + 分类 + 安装 + 接管，返回标准
`InstallReport` 与接管到的层 id）。

## 开放问题

- Lesta 服（俄服）客户端目录结构差异是否需要单独的布局适配；
- 语音包的 soundbanks 依赖是否建模为真正的依赖图（还是简单"同包装"约定）；
- 索引器对评论区"可用"信号的采信阈值（多少个独立回报算社区确认）。

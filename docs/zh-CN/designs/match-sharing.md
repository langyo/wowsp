# 对局摘要共享与同意门控的缓存网格（设计契约）

> 状态：契约（v1）—— 由 `feat/onboarding-consent-items` 这一波实现。
> 范围：「共享对局结束后的摘要 → 使用缓存网格加速」这一可选交换、
> 询问它的版本化起步向导条目、`POST /api/matches` 载荷，以及节点对
> 它的处理。不在范围内：录像共享计划（`commands/contribution/`——
> 另一份同意，上传的是录像文件）、使用量遥测告知
> （[usage-telemetry.md](../license/usage-telemetry.md)）以及模型训练
> （在本同意下摘要永远不会被喂给模型——见第 7 节）。

## 1. 为什么

缓存网格（[cache-mesh.md](cache-mesh.md) 第 6 节）自落地起默认开启：
全新安装会在无人知晓的情况下把每一次战绩查询发给官方节点。维护者的
立场是：加速是玩家知情后接受的**交换**——只有当玩家同意为每一局结束
的对局贡献一份最小摘要时，应用才使用缓存节点。拒绝只会损失速度：
查询会退回到缓存网格出现之前的官方直连链路。

实现它的是两份记录，二者绝不可混淆：

| 记录 | 位置 | 含义 |
| --- | --- | --- |
| `wowsp-onboarding-items`（localStorage） | webui，`stores/onboardingItems.ts` | 玩家**已作答**的可选条目及其作答时的版本 |
| `match-sharing.json`（应用数据目录） | Rust，`commands/match_sharing.rs` | 同意本身：`consentVersion`、`acceptedAt`、`revokedAt` |

Rust 记录是所有门控的唯一事实来源。缓存查询路径
（`commands/upstream_health.rs::stats_cache_lookup_target`）与后台 peer 自动发现读取
`match_sharing::cache_allowed()`；上传器读取其新鲜读盘的对应函数 `upload_allowed()`。
二者仅在
`consentVersion == MATCH_SHARING_CURRENT_VERSION`（当前为 1）时为真。
webui 通过 `match_sharing_get` / `match_sharing_set_consent` 镜像这份记录。
`network-config.toml` 里的 `statsCacheEnabled` 保持原义——玩家对网格的
**偏好**——只有两者同时成立才会使用网格：

    实际使用网格 = statsCacheEnabled 且 同意为当前版本

## 2. 起步向导条目

每一个需要明确作答的可选功能都是一个带版本的起步向导**条目**
（`stores/onboardingItems.ts`，`ONBOARDING_ITEMS`）：

| 条目 | 版本 | 回答的问题 | 未作答时的安全默认 |
| --- | --- | --- | --- |
| `liveWinprob` | 1 | 是否显示实时胜率估算？ | 关 |
| `matchSharing` | 1 | 是否为缓存加速共享对局摘要？ | 关（仅直连查询） |

规则：

- 全新玩家走**完整**向导：原有步骤加上每个条目各一步（估算开关位于
  偏好步骤，共享同意单独一步）。
- 已有玩家（完成标记已存在）在启动时看到**增量**向导，只列出尚未按
  当前版本作答的条目，且只问一次。作答即把该条目标记为已配置。
- 之后在设置里改动同一设置，同样标记为已配置。
- 在登记表里提升条目版本会以同样方式重新询问（存储版本低于当前
  版本）。共享字段清单或用途发生变化时，就提升共享条目的版本。
- 未作答即安全默认。绝不因沉默而开启任何功能。

## 3. 实时胜率（条目 `liveWinprob`）

该估算（提交 eb584069，`features/replay/winProb.ts`）是一个**估算**，
需主动开启，且永远不是指令：一个关于录制者一方的数字，前期读双方
生涯战力，后期读对局状态（存活舰船、剩余血量、占据点）。只有在战绩
偏好里 `liveWinprobEnabled` 打开时，`/live` 面板与按住 Tab 的覆盖层
才显示它；在 webui 通过 `live_winprob_set_enabled` 启用之前，Rust 轮询器
（`commands/live_winprob.rs`）保持静默。没有任何界面会由它推导目标、
集火顺序或任何其他战术指令。

## 4. 同意的语义

- 同意按同意**版本**授予。`match_sharing_set_consent(Some(v))` 记录
  `consentVersion = v` 与 `acceptedAt`；`None` 清除版本并写入
  `revokedAt`。只有当前版本会使任何功能生效。
- 时机：只有在对局结束、录像容器定稿之后才生成摘要。对局进行中不发
  送任何内容。
- 范围：仅玩家对玩家对局（随机、排位、军团战），且由本机已绑定的账号录制。
  人机、行动、训练房、机器人，以及导入的他人对局，永不上报。测试船仅在本地
  舰船表与录像客户端版本（主.次）一致时才被跳过：该表是手动刷新的快照，
  游戏更新后这条排除会先关闭，等待刷新，而不是把每盘含新船的对局全部丢弃；
  同一主.次版本内新增舰船的小补丁无法识别。
- 游戏内必须开启录像——摘要派生自录像容器。没有录像就没有可上报的
  内容。
- 拒绝或撤回绝不关闭任何功能：查询仍经代理 → 直连链路工作，实时
  面板与覆盖层不受影响。

## 5. 载荷契约

每一局结束的对局发送一份 JSON 文档到应用已在使用的 relay 根地址
（`commands/gateway/urls.rs`）：

    POST /api/matches
    content-type: application/json
    user-agent: WoWSP-match-share/1.0
    （正文不超过 64 KiB）

```json
{
  "schema": 1,
  "consentVersion": 1,
  "client": { "appVersion": "0.6.14", "realm": "asia", "clientVersion": "15.10.0" },
  "battle": {
    "contentId": "<录像容器的 sha256，64 位小写十六进制>",
    "startedAt": "2026-12-24T07:51:03Z",
    "map": "01_fault_line",
    "mode": "pvp",
    "durationSecs": 1120,
    "winner": 0,
    "winReason": "captures",
    "score": [1000, 540]
  },
  "teams": [
    {
      "teamId": 0,
      "result": "win",
      "players": [
        {
          "accountId": 2023207669,
          "name": "nickname",
          "shipId": 3765465488,
          "tier": 10,
          "class": "Battleship",
          "career": { "battles": 12000, "wins": 6120, "pr": 1850, "avgDamage": 98000.5 },
          "match": { "damage": 87210, "kills": 1, "xp": 1530, "survived": false }
        }
      ]
    }
  ]
}
```

字段说明：

- 示例中的 `score` 仅为示意；当前客户端实际发送空数组（没有可信的比分来源），两者都合法。
- `contentId` 是幂等键：同一局发送两次（重试、第二台安装）只存储一次。
- `winner` 为 `0` / `1`，平局为 `null`；`winReason` 取
  `captures` / `destruction` / `points` / `time` / `draw` 之一。
- `teams` 恰好携带**两个**阵营——ID 为 `0` 与 `1`，每方名册非空且不超过
  12 人。无法整理成这种形态的对局由客户端跳过，绝不裁剪后发送。
- `career` 是应用解析到的玩家**生涯**摘要（场次、胜场、应用的 PR 与
  场均伤害）；`match` 是**本局**结果（伤害、击杀、裸经验、是否存活）。
  任一无法解析时为 `null`——隐藏战绩得到 `career: null`，绝不猜测。
- `accountId`、`tier`、`class` 与 `xp` 未知时为 `null`。绝不为了
  填空而捏造任何字段。
- `wins` 由缓存中的场次 × 胜率四舍五入得出，`pr` 是应用的整数 PR；缓存没有
  数据时二者都不捏造。

## 6. 服务端

- 路由 `POST /api/matches`（`packages/pairing-relay`，策略位于
  `relay-core/src/matches.rs`）：按上文契约严格校验——
  `400 {"error":"invalid","detail":…}`；正文超过 64 KiB——`413`；
  每 IP 每小时 60 次——`429`。
- 存储按内容寻址且幂等：`matches/<contentId>.json`（Worker：
  `MATCHES_R2` 存储桶；原生服务器：`matches` SQLite 表）。重复的
  `contentId` 返回 `{"ok":true,"dedup":true}` 且不重写。没有绑定/表的
  节点返回 `404`，并在 `/api/health` 中声明
  `capabilities.matches = false`。
- Vercel 边缘适配器不提供该路由。
- 已存储的摘要**没有**读取 API。没有任何途径能让调用者列出某玩家参加
  过的对局。

## 7. 用途限制与永不收集的内容

在本同意下，节点将摘要用于完整性与去重校验、覆盖统计（网格服务于
哪些区服与客户端版本）以及匿名容量统计。用它们训练或评估模型是
**另一种用途**，需要单独的同意条目。

在本文任何同意下都永不收集：录像文件、舰船位置或航迹、瞄准与开火
事件、鱼雷、消耗品与配装细节、聊天、镜头、IP 或设备标识。一局对局的
摘要带有每位玩家的昵称，账号标识仅在可靠可知时填写，因为名册就是对局本身；这些与
游戏结算画面上显示的公开标识相同，不会被转售或共享。

## 8. 撤回与保留

- 撤回（`match_sharing_set_consent(None)` 或设置里的开关）会立即停止
  下一次上传，并把查询切回直连链路。已发送的数据无法收回——同意文案
  如是说明。
- 摘要不携带**上传者**身份（没有安装 ID、令牌或地址），但会点名对局中的
  玩家——包括录制者自己的账号 ID 与昵称——与游戏结算画面显示的内容一致。
  节点除这些公开字段外不在摘要与个人之间保留任何关联，也不提供按其查询的
  接口（第 6 节）；运营者按与录像共享排空相同的模式整体排空这批收集。

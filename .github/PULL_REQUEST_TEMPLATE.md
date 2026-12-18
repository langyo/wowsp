## Summary / 概述
<!-- Brief description of changes / 变更简述 -->


## Verification record / 验证记录
<!-- Every PR body must carry EXACTLY ONE structured `verify:` line in prose
     — the workspace merge gate parses it and refuses a body without one.
     The two shapes below carry a lane label so the comment itself never
     reads as a record: copy the text AFTER the label onto its own line,
     unindented at column 0 (an indented record reads as a code block), and
     fill in your own values / 两个示例前的车道标签使注释本身不成记录，
     使用时把标签之后的内容单独成行并换成自己的数值:

     code: verify: rounds=3 clean=3 S0=0 S1=0 S2=0 S3=0 gates=1 parallel=3 parallel-kinds=123 c3=3 head=<7-64 hex sha>
     docs: verify: doc_lint=0 rounds=1 clean=1 gates=1 s0=0 s1=0 s2=0 s3=0

     Field meanings / 字段含义:
     rounds    reviews run / 跑过的复核轮次
     clean     reviews that left no unfixed S0/S1 and cleared their S2s / 未留 S0/S1 且 S2 已清零的复核次数
     s0-s3     finding counts by severity / 各严重度发现数
     gates     how many times the gates ran / 门禁跑了几次
     doc_lint  doc-lint error count, docs lane / doc-lint 错误数（文档车道）
     c3        legacy streak counter, still accepted / 旧连三计数，门禁仍接受
     lanes     the work kinds a closure covers (e.g. 123 = adv+mut+seam) / 收口覆盖的三类活
     models    provider/model families behind the reviews, joined with |
               (models=a/x|b/y — never a comma, which the gate would read
               as one family; gate-shaped work needs two) / 复核所用模型族（门禁类改动须两家）
     parallel, parallel-kinds  the three-reviewer parallel batch and the kinds
               they covered (1 full-diff, 2 mutation+intent, 3 closing seam)
     head      the SHA the reviews covered, 7-64 hex / 被复核的提交 SHA -->

## Title / 标题格式
<!-- The PR title becomes the squash subject and must follow AGENTS.md §1:
     `<gitmoji> <One English sentence ending with a period.>`
     No `type:` prefixes and no `Topic phrase:` colon shapes.
     Bot PRs (dependabot etc.) are exempt. -->
- [ ] 标题符合 `<gitmoji> <英文一句话.>` / Title follows the gitmoji rule

## Checklist / 自检清单
<!-- Before requesting review / 请求复查前请确认 -->
- [ ] `just lint` passes / 通过
- [ ] `just test unit` passes / 通过
- [ ] i18n keys added for both `en` and `zhs` if adding UI strings / 如有新增 UI 字符串，已同时添加中英文 key
- [ ] No secrets, real credentials, or private IPs in the diff / 无真实凭据与内网 IP（AGENTS.md §7 红线）
- [ ] Version synced from the root package.json if this changes the release version (`python scripts/sync_versions.py`) / 改发布版本则改根 package.json 后运行 `scripts/sync_versions.py` 同步

## Related Issues / 关联 Issue
<!-- e.g. Closes #123 -->

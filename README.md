# 离线培训课件签收审计

社区和乡村服务站可以通过离线文件领取课件。县级资料管理员在同一本台账核对编者报审、独立复核、站点实测清单和停用后的现场处理。实行站点和渠道隔离，某处补报或出现差异时可以继续核验其他站点。课件目录只保留在现场，本工具读文件长度和摘要，不归档课件正文或个人资料。

## 运行

需要 Node.js 22.23.4。项目使用 Node 内置 SQLite、Ed25519 和 SHA-256，可以全程离线运行。课件、名册和归档数据应由本地操作人员保管。

```sh
npm test
npm run build
npm run acceptance
npm run handover:q007
node bin/lesson-receipts.mjs --help
```

验收程序生成临时签名资格和本地合成材料，经命令行走完报审、乱序补报、差异立案、恢复和停用。测试和验收会清理临时台账。`npm run handover:q007` 是换机交割实战脚本，在项目内 `q007-data/` 保留台账与复查报告（该目录不入库）。

## 操作约定

- 用 `init` 登记机构、渠道、站点和签名名册。名册为受信本地配置，包含 `authority`、`channels`、`sites` 和 `keys`。渠道有 `id` 与 `label`，站点另有 `channels`。资格有 `id`、`person`、`role`、`key`、`channels`、`sites`、`starts` 和 `ends`。公钥使用 DER SPKI 标准 Base64，私钥由签署人独立保存。角色为 `editor`、`reviewer`、`station`、`custodian` 和 `supervisor`。站点资格仅覆盖指定一个站点，其余资格可用空站点名单覆盖获准渠道的全部站点。
- 使用 `measure` 从已整理的稳定目录获得 `files` 清单。只收普通文件，路径使用小写字母、数字、点、下划线和连字符，路径中的目录层次以斜线分开。单件上限 16 MiB，整包上限 64 MiB，最多 200 件。
- 用 `submit` 接收签署材料。外层包括 `kind`、`authority`、`key`、`at`、`body` 和 `signature`。签署前去掉签名字段，按 Unicode 码位顺序递归排序对象键（契约中的键都是 ASCII），保留数组顺序，以紧凑 JSON 编码。签名字节使用 UTF-8 前缀 `lesson-receipts:v1` 后接一个换行，再接该 JSON。用 Ed25519 签名并填入标准 Base64。可参看合成样本中的 `signed` 函数。时间输入统一为 UTC 毫秒 ISO 格式，查询结果中的数字时刻为 Unix 毫秒。CLI 提交另有操作人员提供的收录时间，须按已有记录单调前进。重复请求编号只有在原材料完全相同时才可重试。
- 送审件 `proposal` 包含 `release`、`channel`、`version`、`title`、`sites`、`files`、`expires`。以返回的课件 `digest` 审签 `approval`，包含 `release`、`digest`、`starts`。批准人与编者分别签署，覆盖目标范围。渠道版本递增，仅对目标站点生效。已生效的新版本停用或到期时，保持明确的不可用状态。
- 回执 `receipt` 包含 `site`、`channel`、`sequence`、`release`、`state`。安装状态 `installed` 另含实测 `files`，移除状态 `removed` 对应同一现场已观测的安装。单个站点和渠道内从 1 开始计号。跨度在 128 内的后件可以等待原件，回执到达距观察最多 14 天。可以提交一次性 `receipt-file`，由 `items` 携带各自签名的回执，整批原子入库。
- 回执身份按 `(站点, 渠道, 签名设备资格, 本机序号)` 区分。未办理交割的渠道维持全渠道单一序号空间（旧行为不变）；办理交割后旧设备命名空间标记 `retired`、新设备为 `active`，两台设备的本机序号可以相同而互不覆盖，同序号不同原件仍按各自命名空间判 `sequence_conflict`。
- 签收设备换机用签署材料 `handover`（`site`、`channel`、`oldKey`、`newKey`、`reason`），由管辖该站点与渠道的保管员（`custodian`，站点受限资格也可）签名提交，和其他材料一样进入日志、可重放审计。启用新设备前工具硬校验 `newKey` 是受信名册中当前有效、角色为 `station`、且覆盖该站点与渠道的资格（未登记、时间窗外、已撤回或不覆盖本站分别拒绝）；同时核对旧设备确为该渠道现有证据的签署设备。交割记录写明接手锚点：旧设备最后一个 `confirmed` 回执的设备、序号、摘要，以及连续位置 `through/highest`、最近结论、缺号、待核对帧和移交时未结异常；新设备自本机第 1 号开始记录。每个站点渠道只允许一次生效交割，重复办理返回 `handover_exists`，不存在撤销或回滚入口。
- 保管人还可办理 `suspension`（`release`、`reason`）或撤回签名资格 `revocation`（`key`、`reason`）。即时限制现行业务，保留此前可核验事实。站点状态需查看现场证据才能判断；设备交割不替代课件停用或资格撤回，三者分别留痕。
- 交割后只有 `newKey` 的回执推进现行签收（`station` 的状态与 `last`）。`oldKey` 换下后已签署、未送达的有效回执仍可提交，按旧设备命名空间做历史补录：签名、时间窗、顺序和清单核对照常执行并保留真实结论，响应与历史行带 `generation:"backfill"`；它不移动现行状态、不改变当前最近回执，也不能作为异常结案取证。既非旧设备也非新设备的资格在交割后提交回执返回 `device_not_designated`。
- 交割前可用 `query handover`（`site`、`channel`，可另给 `newKey`、`oldKey` 预评）查看新设备资格、旧设备欠债（缺号范围、未核对帧、未结异常）和值班指引：`wait_old_evidence`（继续等待旧证据，到达后只作历史补录）与 `verify_site_courseware`（值班员在现场用 `measure` 实测本站真实课件，由新设备签署后接手复核）。指引的依据只能是本站实测清单与本站签名，`excludedBasis` 明确排除别站完成量和 `fleet` 汇总。
- 负责人用 `case-open`（`case`、`site`、`channel`、`sequence`、`note`，跨设备同号时可加 `device`）登记已确认的差异；立案固定原回执的 `(device, sequence, digest)` 与差异结论， origin 按设备复合去重。用 `case-close`（`case`、`sequence`、`note`，可加 `device`）引用其处理后采得的同站最新、现行合格回执：同一设备空间仍要求恢复序号晚于异常序号；跨交割时新机本机序号从 1 重新计数，改以交割接续链、观察时刻晚于立案和“现行最近回执摘要一致”约束，且取证必须来自当前新设备（旧设备晚到回执返回 `recovery_generation`）。结案记录分别保存 `original`（原回执设备/序号/摘要）与 `closed`（新取证设备/序号/摘要），同号旧材料不可能顶替原异常或被同号新材料误结案。

## 查询与恢复

`query` 接受当前时刻和查询对象，`as-known` 还要求固定已知日志位置。历史报告只使用该位置之前收录的材料。所有 JSON 输入路径都可以用 `-` 从标准输入读取。

| 视图 | 主要输入 | 查询内容 |
| --- | --- | --- |
| `station`、`fleet` | `site` 与 `channel`、或单独的 `channel` | 应收版本、等待、差异、当前设备及当前可用状态 |
| `coverage`、`delivery-history` | 站点和渠道，覆盖查询另需 `start`、`end`；历史可加 `device` 过滤 | 缺号范围、待用回执、跨设备同号的可分页实际签收与原结论 |
| `handover` | 站点和渠道，交割前预评可另给 `newKey`、`oldKey` | 交割记录与接手锚点、新旧设备资格、旧设备欠债、等待/实测两条值班指引 |
| `receipt` | 站点、渠道、序号，可加 `device` | 单条回执（默认当前设备命名空间）；同号多设备时列出全部匹配 |
| `release`、`rollout` | `release`，预查另需 `starts` | 审批状态、目标站点、计划切换影响 |
| `trust` | `key` | 资格状态、涉及站点和近期回执 |
| `withdrawal` | `release` | 各站已确认移除或接续、仍待确认或停用后又安装 |
| `case`、`cases` | 单案需 `case`，待办清单可按站点或渠道筛选 | 已登记偏差及恢复证据 |

`journal` 分页提供操作位置和日志摘要，`audit` 从原始签署证据重放并核对当前状态。物化状态异常时，`rebuild` 基于完整有效的原始日志重建。使用 `export` 保存小型日志前缀（至多 1000 项、8 MiB）。归档核验和导入需另外持有可信位置与链头的 `{position,head}` 检查点，`restore` 只允许向空资料库恢复。校验结果的可信范围取决于初始名册、独立检查点、签名密钥与本地操作授权。

## 换机交割实战（q007）

`npm run handover:q007`（或 `node examples/handover-q007.mjs`，可用 `Q007_DATA_DIR` 指定产物目录）在项目内用真实命令行走完一次签收设备交割，台账固定在 `q007-data/handover.sqlite`，复查结果写入 `q007-data/q007-report.json`。脚本使用一次性合成 Ed25519 资格和本地合成课件，可离线重复运行（每次重建台账）。

剧情与保留事实：

1. 受信名册为 `north/starter` 登记旧设备 `north-old` 与新设备 `north-new` 两个站点资格，另有管辖 north 的保管员 `north-duty` 和对照站 `south`。
2. 课件 `primer-one` 经编者、独立复核批准生效；课件清单来自对 `q007-data/site-courseware` 的 `measure` 实测。
3. 旧设备 #1 实测一致（`confirmed`，接手锚点）；旧设备 #2 实测选了旧版并含目录外文件（`inventory_mismatch`），负责人据此立案 `q007-pack`，运行结束时该异常仍为 `open`。
4. 对照站 `south` 的 #1 同期完成（`fleet` 可见 `ready`），但交割指引明确不以别站完成量为依据。
5. 交割前 `query handover` 确认 `north-new` 当前合格，并给出 `wait_old_evidence` 与 `verify_site_courseware` 两条值班路径。
6. `north-duty` 签名提交 `handover`：工具确认新设备资格后记录锚点与欠债，迁移旧命名空间、启用新命名空间；再次提交交割被拒（`handover_exists`）。`as-known` 分别复查交割前位置（`inventory_mismatch`）与交割位置（新机空序列 `awaiting_current_receipt`）。
7. 新设备从本机 #1 起记，#1、#2 均实测一致；其中 #1、#2 与旧设备同号但摘要、设备、结论各自独立。
8. 旧设备在交割前已签署的 #3（正确复测）在交割后才收录，作为 `backfill` 历史补录，`station` 现行状态仍由新设备 #2 决定（`ready`，`activeDevice=north-new`）。
9. 终态复查：`audit` 11 项全部 `verified`；`delivery-history` 共 5 条（4 confirmed + 1 inventory_mismatch），同号对 `#1`、`#2` 各两台设备；`case q007-pack` 仍开放且 `original` 指向 `north-old/#2` 的差异摘要。

“新设备接下未结异常并分别留痕结案”的正向路径由 `test/handover.test.mjs` 覆盖：用新设备同站最新确认回执结案时，案卷同时保存 `original={device:northkey,sequence:2,digest:<旧差异>}` 与 `closed={device:northnew,sequence:2,proof:<新取证>}`；旧设备晚到回执结案返回 `recovery_generation`，缺号同号材料返回 `no_recovery`。

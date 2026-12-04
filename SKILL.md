---
name: dsh-xxj-design
description: 商品页设计师 Agent 的本地优先工具、状态契约、离线采集缓存、提示词审计与发布前检查 SOP。
version: 0.1.0
allowed-tools: Read, Write, Edit, Glob, Grep, Bash
---

# 商品页设计师：离线采集与工具契约 SOP

## 1. 适用范围与硬边界

本技能承接商品页设计师 Agent 的旧单图工具链、新 1～N 图交互状态机契约、原方案阶段 3 的本地采集缓存与阶段 5 的工具/工作流契约；原阶段 4 的 ComfyUI 与云端增强仅保留授权边界，不在此执行。默认只处理调用方明确提供的离线快照、本地图片和本地数据库，不访问真实淘宝，不启动浏览器，不调用 HTTP、Provider、ComfyUI 或云 API，不安装依赖。

- 采集库独立为 collection-cache.sqlite，不覆盖既有学习库 product-designer.sqlite。
- 商品快照不可变；新内容生成新快照，重复内容只更新商品的 last_seen_at。
- 验证码、登录墙、风控或权限拒绝必须停手：记录 blocked，保留来源与错误，等待人工处理，不自动重试或绕过。
- 工具契约不是生产采集链路。run_generation 必须显式注入 runner；没有 runner 时只返回 blocked。
- 属性、SKU、素材审查与发布前检查保留 needs-human 门禁；本地测试通过不等于人工视觉验收或平台合规通过。
- 旧单图 CLI/工具链保持兼容，生产模式仍要求显式方向选择；新 Agent 模式不要求用户手动选方向。
- 新 Agent 状态机接收 1～N 张真实源图；语义分组由宿主 Agent 理解后提交，状态机只校验完整分区，不能按文件名或颜色相似度冒充自动分组。
- 每商品恰好 3 份真实样张、五维评分/保真门槛、一次性阻断提问、完整商品页交付计划、任务绑定生产运行、逐商品资产与包清单均为库级契约；intake、分组、商品分析、方向样张、交付计划、提问、生产、审查和文件夹交付均已有宿主工具工厂。独立宿主包已在 desktop profile 登记依赖与 bundle，并通过模拟 DSH tools/userQuestions 完成 N=1 真实本机 ComfyUI 端到端任务；运行中的 Electron desktop GUI 尚未热加载，因此不能宣称 GUI 会话内工具发现已完成。

## 2. 入口与数据模型

入口为 src/collection/index.ts 和 src/tools/index.ts。创建 store：

    const store = openCollectionStore({ dataDir: '<data-dir>' })
    // databasePath 默认 <data-dir>/collection-cache.sqlite

13 张业务表（另有 schema_migrations，数据库共 14 张表）：

| 表 | 职责 |
| --- | --- |
| products | 平台商品身份、当前快照指针、首次/最近出现时间与来源 |
| product_snapshots | 内容哈希、标题、价格、销量、原始数据、采集时间与许可说明 |
| main_images / detail_images | 主图/详情图身份、顺序、哈希、本地路径、叙事角色与来源 |
| skus | 平台 SKU 身份、规格、价格与图片 |
| title_features / page_features | 标题与页面结构特征，供离线学习与比较 |
| categories / category_seeds | 类目版本与种子词、价格带、店铺层级、优先级 |
| collection_queue | 去重队列、尝试次数、下次运行时间、冷却与错误 |
| collection_runs | 每次 claim/finish 的运行记录，失败与 blocked 不覆盖 |
| change_events | 标题、价格、销量、主图、详情图、SKU 变更的前后值 |
| research_notes | 人工研究结论及来源引用、类型、时间 |

## 3. 采集与缓存优先流程

1. 用 platform + platformProductId 定位商品。商品 ID 由该稳定身份确定，不由标题决定。
2. 调用 getFreshness 或 collect_taobao，先检查 fresh / stale / missing / blocked。
3. fresh：直接使用缓存，不读图片、不访问网络。
4. stale：允许暂用旧快照，同时按 platform + platformProductId + dateWindow 入队刷新；本技能只记录队列，不执行真实刷新。
5. missing：按 platform + platformProductId + dateWindow 入队 product_refresh；没有 offlineSnapshot 时 collect_taobao 返回 blocked，不因商品尚无内部数据库行而丢失身份。
6. 有调用方提供的离线快照时，用 ingestProductSnapshot 原子写入；快照 capturedAt/collectedAt、sourceUrl、licenseNote 与图片哈希必须如实提供。
7. 内容哈希覆盖标题、价格、销量、主图身份、详情图身份和 SKU。相同哈希不新建快照，也不改写历史 collectedAt。
8. 内容变化时，以不可变快照为单位插入子行，并为变更字段生成 change_events；来源追溯不能只保留商品级 URL。

缓存动作口径：

- fresh → use-cache
- stale → use-stale-and-refresh
- missing → collect
- blocked → stop-for-user

## 4. 队列、重试与冷却

- category_search / seed_refresh 的去重键基于 taskType + categoryId + keyword + priceBand + dateWindow；product_refresh 的去重键基于 taskType + platform + platformProductId + dateWindow。payload 与状态变化不得生成新任务。
- claimNextCollection 在单事务内释放到期的 cooling、选中到期 queued、写入 running 和 collection_runs。
- 允许状态：queued → running；running → succeeded / failed / blocked / cooling；failed / cooling → queued；blocked 与 succeeded 为终态。
- failed 采用指数退避，baseDelayMs 默认 1000、maxDelayMs 默认 3600000；attempt 不得超过 maxAttempts。
- cooling 必须有未来 cooldownUntil；到期后由下一次 claim 自动释放。
- blocked 不自动重排。人工解除后须显式建立新任务或由外部授权流程处理，不能偷偷改回 queued。

## 5. 工具契约

旧单图链保留 13 个命名工具；新 Agent 宿主工具工厂额外提供 11 个工具，不改变旧注册表。

| 工具 | 输入/输出要点 | 副作用 |
| --- | --- | --- |
| analyze_product | 优先 fresh 缓存；否则分析本地 imagePath 并转 ProductFacts | 本地读，可读缓存 |
| plan_assets | ProductFacts + CategoryProfile → AssetSpec[] | 无 |
| build_prompt | 旧三参数返回 StructuredPrompt；高级 PromptBuildInput 返回提示词/审计/校验/生成建议，注入 store 时落库 | 默认无；注入 store 时本地写 |
| read_learning_context | 注入 LearningStore，读取类目/全局规划上下文 | 本地读 |
| select_workflow | 选择 sharp / comfyui；ComfyUI 无显式工作流则 ready=false | 无探测 |
| run_generation | 显式 runner 接收锁定素材、来源图、提示词、输出路径与工作流 | 仅注入副作用 |
| review_output | 调用既有本地图片规则，返回 passed / needs-human / failed | 本地读 |
| build_attribute_candidates | 由事实生成待确认属性候选 | 无 |
| confirm_attributes | 仅按明确决策确认/拒绝，未确认值不得进入发布清单 | 无 |
| classify_skus | 选择 SKU 分类并报告需人工处理问题 | 无 |
| publish_preflight | 汇总属性、SKU、素材、审查、标题与物流 | 无 |
| record_feedback | event 或 style 两种明确 kind，写入注入的 LearningStore | 本地写 |
| collect_taobao | fresh 返回缓存；offlineSnapshot 入库；否则排队并 blocked | 本地写，零网络 |
| intake_agent_images | 1～N 张本地源图，宿主工厂校验允许根目录后验哈希/尺寸并保存签名 revision 0；重复 taskId 返回 exists | 本地写，零网络 |
| group_agent_images | taskId + expectedRevision + 宿主 Agent 显式语义分组；store.load 后校验完整分区并 CAS 保存 | 本地写，零网络 |
| analyze_agent_products | taskId + expectedRevision；宿主注入分析器与类目快照，复验组内证据/敏感声明/SKU 后保存规范化商品分析 | 本地写，零网络 |
| sample_agent_directions | taskId + expectedRevision + productId；仅本机 loopback ComfyUI、单源图组、恰好 3 份真实样张，provenance 必须匹配实际 canonical 请求与输入哈希后 CAS 提交 | 本机 Provider 调用，零云调用 |
| plan_agent_delivery | taskId + expectedRevision + 商品输入；方向选定后冻结动态图片计划、标题候选、卖点、规格、SKU 来源映射与发布检查 | 本地写，零网络 |
| ask_agent_user_once | taskId + expectedRevision + 一次性聚合问题；保存 awaiting-user 与 resumePhase | 本地写，零网络 |
| submit_agent_user_answers | taskId + expectedRevision + answers；校验必答/选项后恢复原阶段，不自动重分析 | 本地写，零网络 |
| start_agent_production | taskId + expectedRevision；仅在所有商品已有通过的真实样张选向后进入 production | 本地写，零网络 |
| complete_agent_production | taskId + expectedRevision；宿主 producer 生成资产，复验后按 revision/状态哈希 CAS 提交生产证据 | 注入的生产副作用 |
| review_agent_assets | taskId + expectedRevision；先复验全部资产，再由宿主 reviewer 判定，模型不能提交 verdict | 本地写，零网络 |
| package_agent_assets | taskId + expectedRevision；生成可直接打开的交付文件夹，复验目录成员/文件类型/资产与来源图字节/contents，先以 mkdir 原子保留目标路径再发布，既有目录只验证采纳、绝不覆盖，并完成任务 | 本地写，零网络 |

select_workflow 不因 ComfyUI 不可用而静默回退；需要回退时必须由上层显式决策并记录。run_generation 无 runner 时返回 blocked，异常返回 failed，不导入或调用真实 Provider。

Agent 状态机 API（`src/agent/interaction.ts`）、intake/分组（`src/agent/intake.ts`）、商品分析（`src/agent/productAnalysis.ts`）与状态存储（`src/agent/taskStateStore.ts`）属于库级契约。宿主工具工厂（`src/tools/agentIntake.ts`、`src/tools/agentAnalysis.ts`）把 storageKey、状态目录、外部单调锚点、允许源图根目录、分析器、类目快照与时钟闭包在宿主侧，模型只能提交图片身份或 taskId/revision/显式分组，不能传入密钥、目录、分析器或时间。工具复验源图/样张/资产真实文件，校验商品事实只引用同组来源、待确认与推断事实不得进入提示词事实锁；提示词 AI 适配器只接收已确认事实，观察值与未确认主色不得进入描述，通用类目也保守拒绝未知敏感材质或工艺宣称；英文材质/工艺按规范化词边界匹配，覆盖 hand-made/hand-crafted 等连字符变体，并避免 golden/silvery 等合法文案被子串误拒。状态与运行绑定任务、分组、规范化分析、类目快照、候选、方向与生产运行；完整状态签名、原子写和跨进程锁防止伪造与回滚。未提供可信宿主存储时不得把测试用内存锚点当作生产持久化。

## 6. 标准执行顺序

1. 读取人工确认的商品来源、平台 ID、图片哈希、许可与时间。
2. 写入或读取离线快照，检查 fresh 与来源完整性。
3. analyze_product 生成事实；保留 uncertainties 与 forbiddenClaims。
4. build_attribute_candidates → confirm_attributes → classify_skus；属性确认与 SKU 分类必须前置于素材规划。
5. read_learning_context 获取只读偏好；plan_assets 使用已确认属性与 SKU 分类规划主图、详情图与白底候选。
6. build_prompt 锁定商品事实与来源图；需要完整提示词工程时使用高级入口并注入 LearningStore 保存审计，场景描述不得写入商品事实锁。
7. select_workflow 确定路由；run_generation 只通过显式 runner 执行，未授权则停手。
8. review_output 本地审查；失败、needs-human 与历史报告均保留。
9. publish_preflight 汇总属性、SKU、素材与审查；未确认属性或 SKU 不得自动发布。
10. 人工确认后 record_feedback；重复反馈由既有学习库幂等处理。
11. 汇总接口结果、数据库路径、队列状态、变更事件、人工门禁和未决风险。

### Agent 模式（库级契约、宿主工具工厂与模拟宿主真实 E2E）

1. `intake_agent_images` 由宿主工厂限制允许源图根目录，复验 1～N 张源图的 ID/路径唯一性、SHA-256 与尺寸，并由已验源图派生任务 ID；相同 taskId 重复提交返回 exists。
2. 宿主 Agent 完成视觉理解后调用 `group_agent_images` 提交 taskId、expectedRevision 与显式分组；工具经 store.load 恢复品牌状态，状态机要求全部分组完整划分源图，保存由外部锚点做 CAS 防回滚。
3. `analyze_agent_products` 调用宿主注入的分析器，返回每个商品组的 ProductFacts 与 CategoryProfile 快照；分析器只读取私有临时快照，结束后复验原文件与私有快照自身，并把事实引用回映射到原始源图。状态机复验商品 ID、组内来源证据、敏感声明、SKU 和规范化事实，拒绝跨组或伪造证据，并把这些分析快照写入签名状态。
4. `sample_agent_directions` 只接受本机 loopback、非批量 ComfyUI Provider，当前多源图组完整表达受限时失败关闭；宿主执行上下文的 AbortSignal 透传至 Provider，已中止任务不会发起下一次生成；恰好 3 份真实样张绑定工作流、实际 canonical requestHash、输入/输出哈希、execution ID 与零云调用证据；每个候选的 directionId、palette、composition、lighting、backgroundGuidance、positiveHint 与可选 negativeHint 进入该样张的结构化提示词并路由到 comfyui-img2img，但不进入商品事实锁，普通三参数 buildStructuredPrompt 与 sceneVariant 旧调用保持不变。文件哈希与尺寸复验后按五维评分和商品保真门槛自动选优，无通过样本则阻断生产；宿主工具强制确定性像素评分元数据（deterministic-pixel-v1，版本 2）并在冷恢复时重算核验；评分器拒绝 alpha 与尺寸不符，按去 alpha 的全分辨率规范 RGB 像素哈希拒绝同像素不同编码或 64×64 缩样后相同的样本，以 rawMetrics 未舍入值计算哈希并精确复核 reviewer issues。文件状态存储使用独立 task-state-locks.sqlite 租约、owner token 与 heartbeat fencing，提交先在 store 事务内复核所有权并写 intent/state/head、COMMIT 释放 writer，再推进锚点，最后在独立 fenced 事务内复核所有权并删除 intent；持久化 FileAgentTaskStateAnchor 提供跨实例、跨进程的单调 revision 高水位锚点，以 SQLite 租约、fencing token 与 heartbeat 实现互斥。生成不持状态锁，提交按 revision 与状态哈希做 CAS，冲突不自动重试。同一 outputDirectory、taskId 与 productId 的方向发布在模块级队列中跨工具实例串行完成生成、CAS、发布、保存与清理，等待期间取消不会执行后续生成。样张先写独立 staging，商品 ID 目录段使用 SHA-256，CAS 后原子发布并复验最终文件；provider 原始输出仅清理 providerOutputRoot 内的 regular file，越界路径不删，快照与本次未提交产物按 committed/not-committed/unknown 三态冷读结果处理。
5. `plan_agent_delivery` 仅在 direction-selection 且尚无计划时执行，按类目角色、平台约束与已确认事实动态规划主图/详情图；标题、卖点、属性、SKU 分类、物流、发布检查和 SKU 源图哈希一并写入签名状态。计划不可变，宿主生产与审查必须使用计划内资产，交付文件夹必须包含 delivery.json 与所引用 SKU 来源图。
6. 需要用户补充的阻断问题通过 `ask_agent_user_once` 一次性聚合；宿主在状态提交前调用 userQuestions，提问失败不会写入 awaiting-user 或消耗 revision。`submit_agent_user_answers` 校验必答、选项与未知答案后恢复原阶段，答案保存不得被误判为已重新分析。
7. `start_agent_production` / `complete_agent_production` 只接受绑定当前任务、源图、分组、商品分析、类目快照与方向的生产上下文；宿主 producer 的长耗时生成不持锁，完成后 CAS 提交；资产先写独立 staging，publishAssets 在 CAS 后发布，discardAssets 清理发布前失败，rollback 仅用于确认未提交的发布后失败，保存结果不确定时先冷读状态；宿主按 taskId 以 tmp + rename 原子保存 pending 发布回执，重启时校验版本与路径边界；rollback 先删资产再持久删除回执，失败保留回执供重试，下一次发布先清理旧回执；保存结果 unknown 时不 commit/rollback，保留回执并报告恢复错误，提交确认通过 commit 关闭回执。`review_agent_assets` 先复验资产再由宿主判定，`package_agent_assets` 仅在审查通过且逐商品资产完整后生成可直接打开的交付文件夹与真实文件树清单；manifest 构建、package-created 与冷恢复均复验目录成员、文件类型、资产/来源图字节和 package-contents.json，发布先以 mkdir 原子保留目标路径，再提交暂存目录；既有目录只验证采纳、绝不覆盖，UTC 时间字段保证跨时区确定性；包清单绑定 packaging 前序 revision/stateHash，发布后保存前崩溃时重试严格复验并幂等采纳既有合法文件夹，非法既有目录保留且不得推进状态。旧 stored ZIP API 仅供旧状态与调用方兼容。
8. 持久化必须使用签名状态、可信外部 revision 锚点、SQLite 租约与原子文件提交；恢复时复验文件、签名、锚点与状态哈希，拒绝回滚、篡改和错密钥。旧文件锁协议与不兼容 SQLite schema 直接拒绝；缺失 SQLite 文件可从 JSON 高水位冷启动，rename 后提交失败可幂等重试。升级前停止旧版本写进程，备份或复制运行目录须在停止写入后完整复制 SQLite 主库、-wal、-shm 与 JSON 状态。v6/v7 旧状态只能通过显式迁移入口升级符合条件的历史任务，普通 load/save 不得静默迁移或补造分析/样张证据。

## 7. 验收清单

- 宿主真实 ComfyUI E2E（2026-12-03，完整交付层前的历史证据）：模拟 DSH tools/userQuestions 下完成 intake → group → analyze → ask → submit → direction sample → production → review → package，最终 revision=9、phase=completed、reviewStatus=passed。三个方向请求与一次生产请求均实际 POST /prompt 并返回 HTTP 200；三张方向样张分别携带 sharp-clean-editorial、warm-editorial、soft-lifestyle 的完整方向语义，两张过门禁并自动选择 direction_candidate_084e6cafe492040b3f36（总分 433.39）。证据目录 D:/dsh工作区/dsh-xxj-design-host/.e2e/2026-12-03T09-10-46-588Z/，e2e-result.json SHA-256=e3c1f650982ff10340a555b6a3aa8bc5f6a06ada919deb8d2e22082e77781c0c，ZIP SHA-256=35ae1e169903f2a716f3435464d8975e4ad1791eaee19c681e5d22e0058a054c。该证据不冒充运行中 Electron GUI 热加载，也不覆盖后续新增的 plan_agent_delivery；完整交付层真实 E2E 需在 ComfyUI 启动后重跑，未完成前不以旧证据替代。
- npm run typecheck 通过；当前全量基线 361/361 测试通过，0 fail / 0 skip；npm run build、宿主 13/13 回归与 git diff --check 通过。完整交付层与目录改造独立终审：代码 GO（P0=0、P1=0、P2=1，仅宿主 Schema 内层指导性不足），测试/证据最终 GO（P0=0、P1=0、P2=0）；固定 13 文件零漂移，新增已发布目录成员篡改后验证器与冷恢复均拒绝的固定回归。真实 ComfyUI E2E 与 GUI 热加载仍未执行。宿主工具 schema 使用对象级 required 数组，缺字段负向回归通过；Cordis apply/dispose 覆盖逆序释放、幂等释放与注册失败清理；宿主生产回归覆盖真实 Provider 生成后 CAS 失配的 staging 清理、发布后 staging 清理失败返回 warning 回执并保留正式资产，rollback 删除失败后保留 pending 回执、宿主重建后从磁盘恢复并在第二次发布前重试清理成功，以及未知/越界回执拒绝删除任意路径。方向工具回归覆盖提交成功后 staging 清理失败仍返回 committed 结果与 warning、冷读确认已提交且旧 revision 重试冲突、unknown 冷读时一次性聚合原始/冷读/staging 清理错误，以及保留最终目录与回执后在重试时完成幂等对账；同任务同商品跨工具实例并发方向发布只允许首轮提交，第二轮按 revision 冲突拒绝且最终目录完整；宿主回归覆盖已提交生产回执重启后只清回执、不删合法资产。旧 ZIP 回归继续覆盖未提交时 unlink 失败与后续冷读失败聚合；交付文件夹回归覆盖默认递归清理无 staging 残留、既有空目录冲突保留原目录、递归清理失败保留目录、并发幂等采纳与符号链接拒绝。
- collection-state 与 tool-contracts 测试通过，覆盖采集库 13 张业务表与 schema_migrations、缓存新鲜度、不可变快照、按任务类型分支的去重身份、变更事件、来源、队列、重试、冷却与验证码终态；package-contract 验证包入口、场景 API 与技能元数据；确定性五维评分器与 FileAgentTaskStateAnchor 测试覆盖评分稳定性/字节绑定、rawMetrics 哈希与展示值篡改拒绝、高分辨率缩样细节去重、contrast/readability 69/70 阈值、冷恢复重算、源图/样张 alpha 与规范像素尺寸拒绝、同可见像素不同编码去重、issues 防伪、同实例跨 taskId 与跨实例/跨进程并发、真实子进程在获取租约前及 rename 后/COMMIT 前死亡恢复、无 owner 锁目录恢复、heartbeat 防止活进程租约被抢、四进程同 revision 冲突只允许一个赢家、SQLite 提交失败后幂等重试、未来 user_version/不兼容表结构拒绝、单调 revision 与损坏记录拒绝。
- 测试使用临时目录和离线 fixture，不依赖真实淘宝或网络。
- 既有实现按兼容迁移扩展；新能力保留可选入口与显式授权边界。
- agent-interaction 覆盖真实源图/样张/资产复验、深冻结、自动选向、多商品流程、一次性提问、生产证据绑定、签名冷恢复、防回滚与跨进程锁，以及旧 owner 不得删除替换 intent、anchor 等待时 writer 已释放、60 秒持续心跳与跨进程竞争压力、锁数据库删除后按当前 schema 重建并冷恢复；file-agent-task-state-anchor 额外验证 BEGIN 与 COMMIT 之间不跨 await；公开评分门禁的 restore 对抗矩阵在重新签名后仍逐字段拒绝 scorer 篡改；agent-intake 与 agent-intake-tools 覆盖真实文件 intake、完整语义分区、宿主闭包保密、允许根目录、幂等与冷恢复；agent-analysis 覆盖商品事实/类目快照绑定、组内证据与敏感声明校验、候选一致性、私有快照防修改后复原、分析器返回后快照自身复验和宿主工具严格输入；prompt-loop 与 provider-pipeline 覆盖适配器输入净化、通用类目与独立词表的中英文敏感宣称拒绝、连字符/下划线变体与 ASCII 词边界回归、Provider 调用前校验门禁和未确认英文材质宣称的 Provider 零调用回归；agent-direction-samples 覆盖真实文件/离线 Provider 样张、provenance 冷恢复、Provider/云调用/远程 origin/多源图拒绝、伪造 requestHash/inputHashes 拒绝、源图与快照篡改、宿主工具严格输入与生成期间 CAS 冲突，以及 provider raw 输出清理、重复像素失败无部分文件、CAS 失败无最终目录或 staging 残留；agent-questions 覆盖一次性聚合、必答/选项/未知答案校验、冷恢复与不自动重分析；agent-e2e 覆盖分组分析→样张选向→交付计划→生产→审查→交付文件夹→completed 冷恢复，以及交付计划门禁、动态图片数量、标题/卖点/规格/SKU 来源与 deliveryHash 打包、错误计划资产 ID 拒绝、交付目录非法成员/符号链接/资产字节拒绝、双并发 no-replace 幂等采纳、既有空目录拒绝覆盖、默认递归清理、发布后保存前崩溃恢复、非法既有目录保留、UTC 时间字段、资产篡改和生产 CAS 冲突；agent-state-migration 覆盖仅限分析前阶段的显式 v6→v8 迁移及符合条件的 v7→v8 迁移、签名/锚点/篡改拒绝、pending intent 与崩溃恢复。库级这些测试不替代 DSH 宿主端到端验收；独立宿主包已在模拟 DSH tools/userQuestions 下完成 N=1 真实本机 ComfyUI 闭环，但运行中的 Electron GUI 尚未热加载。
- 未把 schema/API 存在当作真实采集、真实生成或发布链路完成。
- 向用户报告时区分：静态检查、测试、真实运行、人工视觉验收、业务发布门禁。

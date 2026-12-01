---
name: dsh-xxj-design
description: 本地优先的商品页设计、离线采集缓存、提示词审计与发布前检查 SOP。
version: 0.1.0
allowed-tools: Read, Write, Edit, Glob, Grep, Bash
---

# 商品页设计师：离线采集与工具契约 SOP

## 1. 适用范围与硬边界

本技能承接原方案阶段 3 的本地采集缓存、阶段 5 的工具/工作流契约与学习反馈入口；原阶段 4 的 ComfyUI 与云端增强仅保留授权边界，不在此执行。默认只处理调用方明确提供的离线快照、本地图片和本地数据库，不访问真实淘宝，不启动浏览器，不调用 HTTP、Provider、ComfyUI 或云 API，不安装依赖。

- 采集库独立为 collection-cache.sqlite，不覆盖既有学习库 product-designer.sqlite。
- 商品快照不可变；新内容生成新快照，重复内容只更新商品的 last_seen_at。
- 验证码、登录墙、风控或权限拒绝必须停手：记录 blocked，保留来源与错误，等待人工处理，不自动重试或绕过。
- 工具契约不是生产采集链路。run_generation 必须显式注入 runner；没有 runner 时只返回 blocked。
- 属性、SKU、素材审查与发布前检查保留 needs-human 门禁；本地测试通过不等于人工视觉验收或平台合规通过。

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

13 个命名工具及其边界：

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

select_workflow 不因 ComfyUI 不可用而静默回退；需要回退时必须由上层显式决策并记录。run_generation 无 runner 时返回 blocked，异常返回 failed，不导入或调用真实 Provider。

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

## 7. 验收清单

- npm run typecheck 通过。
- collection-state 与 tool-contracts 测试通过，覆盖采集库 13 张业务表与 schema_migrations、缓存新鲜度、不可变快照、按任务类型分支的去重身份、变更事件、来源、队列、重试、冷却与验证码终态；package-contract 验证包入口、场景 API 与技能元数据。
- 测试使用临时目录和离线 fixture，不依赖真实淘宝或网络。
- 既有实现按兼容迁移扩展；新能力保留可选入口与显式授权边界。
- 未把 schema/API 存在当作真实采集、真实生成或发布链路完成。
- 向用户报告时区分：静态检查、测试、真实运行、人工视觉验收、业务发布门禁。

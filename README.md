# dsh-xxj-design

商品页设计师 Agent 的本地优先核心实现。代码与离线契约层面已完成 Sharp 最小垂直闭环、发布前审查层、本地学习库、ComfyUI Provider 路由，以及按原方案补回的销售策略/方向门禁、结构化提示词 AI 适配与失败修订链、离线采集缓存、批量/云 Provider 契约和场景融合指标：商品图 → 本地事实分析 → 类目发布 Schema → 属性候选确认 → SKU 分类 → 销售策略与方向选择 → 学习偏好读取 → 素材规划 → 结构化提示词/审计 → Provider 生成/回退 → 本地文字后处理 → 本地审查 → 发布前检查 → 交付与学习落库。真实采集、云端生成与发布仍不在当前执行边界内。

## 当前边界

阶段编号沿用技术手册的映射：本文的 3 / 3.1 / 3.2 是执行版编号，分别对应原方案阶段 4 的 ComfyUI 本地链路、真实多类目保真回归与多场景变体验证；原方案阶段 3 的采集缓存和阶段 5 的工具/Skill 契约另行离线补完，不表示真实采集或发布已完成。

- 不调用云端真实图像、视觉或文案 API；ComfyUI 仅允许连接本机 loopback 服务。
- 不自动启动、安装或修改 ComfyUI 服务、节点和模型；只使用用户已运行且已确认的本地服务。
- 不采集淘宝，不自动上传或发布。
- 不修改旧应用 taobao-listing-studio。
- 不执行 git commit。

## 验收分层

- 代码/离线契约：销售策略与方向门禁、提示词 AI 适配/事实校验/失败修订、学习库、离线采集状态机与 CLI、批量编排/云预算契约、ComfyUI 路由与场景融合均已实现并由离线测试覆盖。
- 真实执行：现有证据包括历史 Sharp/ComfyUI 烟测、阶段 3.1 三个固定用例运行和阶段 2 真实 CLI 同库运行；未执行真实淘宝采集、真实云生成或 DSH 宿主内端到端任务。
- 人工验收：阶段 1/3.1 商品保真、阶段 3.2 融合后场景美学和发布合规仍需逐图复核；本地检查通过、run15 历史产物或 needs-human 报告都不能替代人工验收。

## 已实现能力

- 本地 Sharp 商品图分析：尺寸、主色、背景估计、边缘密度与不确定性记录。
- 类目规划：内置包袋、项链等类目路径与属性词典；支持 bag / necklace 英文别名。
- 素材规划：默认生成 main-square、main-portrait、white-background、detail-story 四种角色，输出 1440×1440、1440×1920、800×800。
- 结构化提示词工程：13 字段 Strict Schema 与 Zod 校验；可选 AI 适配器只改写描述字段，事实锁、路由、禁用词和置信度由本地合并校验；无适配器时显式回退 local-rules。失败按 prompt/facts/provider/workflow/needs-human 归因，可生成父链修订并再生成，prompt-audits.json 与 SQLite audit_json 保存完整版本、输入哈希、模型、seed、工作流版本和人工选择。
- SharpProvider：直接使用上传原图进行本地合成，不抠图、不重绘、零 cloudCalls；白底候选只验证纯白画布与尺寸，仍需人工复核平台合规性。
- 本地审查：检查尺寸、文件体积、通道方差与白底四角；白底审查会先物化角区再统计，避免 Sharp stats 忽略 extract 的问题。场景图另评估接触阴影、边缘污染、相对缩放与环境光染色，指标不足保持 needs-human，不用结构通过替代视觉验收。
- 类目发布 Schema：内置项链、包袋等类目的重要属性、商品级/SKU 级作用域、允许值、下线属性、必需素材与物流字段。
- 属性候选确认：本地分析只生成 pending 候选，必须通过 attributeDecisions 明确 confirmed/rejected；拒绝决策也会保留，未确认值不会进入发布清单。
- SKU 分类：先选择 SKU 分类，再校验该分类的必填属性；分类无效或属性缺失会阻断自动发布。
- 发布前审查：汇总重要属性、标题、SKU、素材、审查与物流检查，输出 passed / needs-human / failed；只有 passed 才 canAutoPublish=true。
- 可复现交付：每次运行写出 manifest.json、prompts.json、prompt-audits.json、review.json、publish-preflight.json 与 assets/；needs-human/failed 报告同时归档到 publish-preflight-history/，后续通过报告不会覆盖失败证据。
- 本地学习库：使用 node:sqlite 保存 schema_migrations、prompt_runs、generation_runs、design_preferences、appearance_ledger、direction_choices、style_feedback、learning_events、prompt_audit_versions 与 generation_attempts，共 10 张物理表；迁移只向前，重复事件按稳定 ID 或输入哈希幂等。prompt_runs 通过 migration 4 的 audit_json 保存提示词审计，getPromptRun 可回读；提示词运行与审计版本在同一事务内原子写入，失败尝试分别独立留痕。
- 反馈影响规划：方向选择与风格反馈会更新类目/全局风格偏好；下一次 pipeline 在 planAssets 前读取偏好，并把 preferredStyleDirectionId 写入所有素材。
- 学习可追溯：manifest schemaVersion=5 记录 stylePlanningContext、learning 汇总、providerMode 与 promptAudits；最终 generation 指向最高 revision 的 promptRunId。CLI 可指定数据库目录、关闭学习或提交方向/风格反馈。
- ComfyUI 商品保真工作流：workflows/comfyui/product-fidelity-v1.json 从零创建，不读取、复用或改造旧工作流；标准节点链为 LoadImage → ImageScale(crop disabled) → VAEEncode → KSampler → VAEDecode → SaveImage，使用 realisticVisionV60B1_v51VAE.safetensors，denoise 0.25、20 steps、dpmpp_2m/karras、最大 1MP。
- 可选多场景创意变体：sceneVariants=true 时，非白底素材按角色确定性分配中性影棚、暖亚麻、冷石材与柔和生活场景；本地边缘连通分割或外部 RMBG 蒙版得到商品保护层，ComfyUI 仅重绘背景，商品像素在本地精确回贴并加入接触阴影、环境光染色、边缘融合与缩放校正，headline/subline 仍由 Sharp 后处理。默认关闭，阶段 3.1 保真路径保持不变。
- ComfyProvider：仅接受 loopback baseUrl、单张来源图和非白底角色；执行上传、提交、轮询、下载，保存无字场景图后用 Sharp 本地叠加 headline/subline，cloudCalls 固定为 0。
- RoutedProvider：白底角色固定走 Sharp；comfyui/auto 模式优先 ComfyUI，健康检查或生成失败时按预算回退 Sharp，失败尝试计入 attempts/providerCalls；默认 sharp 模式保持零依赖。
- 编排与 CLI：新增 providerMode、ComfyUI URL/工作流路径、请求/轮询超时与 --no-fallback；批量编排接入 --batch-concurrency 与 --batch-stop-on-error，结果保留输入顺序，失败 attempt 与 usage 落库，停止后未启动项也记失败，任何批量失败均显式拒绝；默认仍为串行，提示词修订或 promptAdapter 路径不进入批量。manifest schemaVersion=5 记录实际 Provider 结果、调用统计和提示词父子审计。requireDirectionChoice 在生成前校验候选来源；销售策略输出标题候选、卖点、受众、价格带与差异化建议，均保留人工确认边界。
- 包与技能契约：package.json 声明 main/types/exports，根入口公开场景规划与画布 API，./tools 与 ./collection 提供独立入口；SKILL.md 含 name、description、version、allowed-tools frontmatter。包可导入不等于 DSH 宿主端到端已实跑。

## 千牛后台只读走查的影响

完整报告见 [淘宝商品发布页只读走查报告（2026-12-01）](docs/qianniu-publish-page-walkthrough-2026-12-01.md)。

- 以类目和属性为起点组织事实，不先写文案再补证据。
- 素材规划覆盖主图、详情长图与白底候选；白底图不冒充已完成平台合规审核。
- 标题、卖点、材质、工艺、尺寸、功能、认证、销量、价格等只能来自已确认事实，不自动补写。
- 当前只做本地生成与审查，不连接千牛登录态，不执行上传、发布或账户变更。

## 命令

    npm install
    npm run typecheck
    npm run build
    npm test
    npm run check

构建后可导入包入口（同时提供 ESM 与类型声明）：

    import { createSceneCanvas, getSceneVariantForRole, buildPrompt } from 'dsh-xxj-design'
    import { build_prompt } from 'dsh-xxj-design/tools'
    import { runOfflineCollectionPipeline } from 'dsh-xxj-design/collection'

默认 `mode=production`：必须先取得用户明确选择的方向，否则在生成前拒绝。先用 `--mode explore` 只产出销售策略与方向候选，不生成素材；从输出目录的 `direction-candidates.json` 取得真实 `candidateId` 后，再用于 production 或 refine。`refine` 还必须提供 `--refine-asset <asset-id>`，且只重生成该资产。下列命令中的 `<candidate-id>` 是占位符，需替换为探索结果里的真实 ID。

仅探索（不调用 Provider、不生成资产）：

    npm run cli -- --image <path> --category bag --out <dir> --mode explore

真实图片生产闭环（需先探索并选择方向）：

    npm run cli -- --image <path> --category bag --out <dir> --direction-choice '{"candidateId":"<candidate-id>","selected":true}' --headline "简约日常" --subline "轻便出行"

精修单个既有资产（仍需方向选择，且只生成指定资产）：

    npm run cli -- --image <path> --category bag --out <dir> --mode refine --refine-asset <asset-id> --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

仅分析：

    npm run cli -- --image <path> --analyze

带发布上下文：

    npm run cli -- --image <path> --category necklace --out <dir> --publish-input publish.json --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

指定本地学习库并记录一次方向选择：

    npm run cli -- --image <path> --category necklace --out <dir> --data-dir <data-dir> --direction-choice '{"candidateId":"<candidate-id>","selected":true,"feedback":"下一次沿用"}'

记录风格反馈（同一 feedback 内容重复提交不会重复计权）：

    npm run cli -- --image <path> --category necklace --out <dir> --data-dir <data-dir> --direction-choice '{"candidateId":"<candidate-id>","selected":true}' --style-feedback '{"assetId":"asset_demo","styleId":"warm-editorial","outcome":"accepted","score":5,"note":"配色与材质匹配"}'

关闭学习库：

    npm run cli -- --image <path> --category necklace --out <dir> --no-learning --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

使用本机 ComfyUI 商品保真工作流（服务需已由用户启动）：

    npm run cli -- --image <path> --category accessory --out <dir> --provider comfyui --comfyui-url http://127.0.0.1:8188 --provider-poll-timeout-ms 240000 --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

自动模式在 ComfyUI 不可用时回退 Sharp：

    npm run cli -- --image <path> --category accessory --out <dir> --provider auto --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

禁止回退并指定工作流：

    npm run cli -- --image <path> --category accessory --out <dir> --provider comfyui --comfyui-workflow workflows/comfyui/product-fidelity-v1.json --no-fallback --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

批量生成（有界并发，结果仍按素材顺序；首个失败后停止领取新任务，未启动项也记失败，最终显式拒绝整批）：

    npm run cli -- --image <path> --category necklace --out <dir> --batch-concurrency 2 --batch-stop-on-error --direction-choice '{"candidateId":"<candidate-id>","selected":true}'

运行固定 product-fidelity-v1 的真实多类目保真回归（ComfyUI 需已由用户启动，禁止静默回退 Sharp）。脚本先执行 ComfyUI health preflight；服务不可用时会在创建输出目录前失败，并明确提示启动本地服务或授权仅启动本地服务：

    npm run fidelity -- --cases fixtures/fidelity-cases.json --out .tmp-fidelity-run --min-cases 3

当前固定用例包含视觉核验后的一对米色蝴蝶结发夹、用户提供的干净单条珍珠手链，以及明确标注为非配件食品原料回退的一整箱青椒；青椒不会被报告成配件。原“金色 C 形手镯”用例的源图经视觉核验实际是发夹，已移除，避免错误源图进入保真证据；新的珍珠手链源图已按 SHA-256 固定为 fixtures/pearl-bracelet-source.jpg。人工复核文件可通过 --review 传入，--review-only 可对既有 manifest 重新评估。可复制 fixtures/fidelity-reviews.example.json 后逐图修改；六项检查分别为商品数量、轮廓、颜色/图案/材质、背景意图、无额外或重复商品、本地文字后处理。模板默认 needs-human，只有六项全为 true、decision=passed 且本地检查全部通过才会判定为 passed。

运行可选阶段 3.2 多场景创意变体烟测（ComfyUI 需已由用户启动，禁止静默回退 Sharp）：

    npm run scene -- --image fixtures/pearl-bracelet-source.jpg --category bracelet --product pearl-bracelet-scene --out .tmp-scene-run --headline "温润珍珠" --subline "日常轻搭配"

脚本先执行 ComfyUI health preflight 与 queue-idle preflight；队列已有 running 或 pending 任务时会在创建输出目录前快速失败，避免旧任务卡死导致回归长时间等待。通过后再用本机已有 RMBG-2.0 为源图生成精确商品蒙版（同一源图在一次运行中只分割一次），生成 4 个场景素材与 1 个 Sharp 白底素材，输出 scene-report.json、scene-report.md 与 scene-contact.jpg。场景画布只让模型重绘商品之外的背景，商品层按真实形状回贴，避免包围盒内残留原背景。阶段 3.2 默认使用本机已有的 SDXL checkpoint juggernautXL_v9_rpd2.safetensors 与 product-scene-variants-v2.json；场景、灯光、构图和正负向条件提示统一为英文，中文只用于本地文字叠加与报告。场景底色按方向预置为明亮高调摄影台/暖亚麻/冷石材/生活柔光，并对过暗生成图执行独立文件亮度分级，避免统一灰底与压抑暗部；暖亚麻与生活柔光即使已经明亮也会执行暖色分级，避免背景偏灰。生活柔光方向显式禁止花瓶、花束、干花、装饰物与额外道具，并降低 denoise，减少 SDXL 道具幻觉。localStatus=passed 只证明路由、场景契约、场景方向数量、白底路径和零云调用；背景创意、商品保护与文字后处理仍需逐图人工视觉复核，visualReview 固定为 needs-human。

离线采集缓存 CLI（只导入显式提供的快照，不访问真实淘宝）：

    npm run collection -- --database .tmp/collection-cache.sqlite --platform taobao --id product-1 --snapshot snapshot-1.json --now 2026-12-01T00:00:00.000Z --ttl-seconds 86400
    npm run collection -- --db .tmp/collection-cache.sqlite --input offline-items.json

--database（别名 --db）为必填 SQLite 路径；--platform 默认 taobao；--id 与 --snapshot 均可重复且按顺序配对；--input 可重复，接受 ID 数组、{platformProductId, snapshot} 对象或完整快照对象；--now 固定新鲜度评估时间；--ttl-seconds 默认 86400。退出码：0 成功，1 参数/存储/条目错误，2 存在 blocked 条目；failed 优先于 blocked 返回 1。

publish.json 示例：

    {
      "title": "示例品牌 银色项链",
      "attributeDecisions": [
        { "key": "brand", "status": "confirmed", "value": "示例品牌" },
        { "key": "material", "status": "confirmed", "value": "银" },
        { "key": "style", "status": "confirmed", "value": "简约" },
        { "key": "color", "status": "confirmed", "value": "银色" },
        { "key": "audience", "status": "confirmed", "value": "女性" }
      ],
      "skuMetadata": [
        { "skuId": "necklace-sku", "name": "银色 42cm", "specs": { "color": "银色", "size": "42cm" }, "imagePath": "source.png" }
      ],
      "skuClassificationDecisions": [
        { "skuId": "necklace-sku", "categoryId": "standard", "attributeValues": { "color": "银色", "size": "42cm" } }
      ],
      "logistics": { "dispatchTime": "24小时内", "dispatchLocation": "浙江杭州", "deliveryMethod": "物流配送" }
    }

属性候选默认 pending；needs-human 表示必须补充或确认，failed 表示存在非法值、分类或审查失败。两者都不会被判定为可自动发布。

## 验收记录

- npm test：189/189 通过，覆盖属性确认、SKU 分类、发布前审查、失败报告归档、本地学习库迁移/幂等/计权/规划复用、提示词 AI 补丁/事实校验/失败归因/父子修订与审计原子落库、build_prompt 工具高级引擎入口、npm 包分发白名单与 prepack 构建、探索/生产/精修三模式与生产/精修默认方向门禁、销售策略、离线采集缓存/快照/新鲜度/队列/冷却/验证码停手、按 platform + platformProductId 区分的商品刷新去重、离线采集 CLI 参数与退出码、批量管线有界并发/输入顺序/失败 usage 审计/stopOnError/显式拒绝、批量与云 Provider 预算契约、ComfyUI 队列预检、ComfyProvider 传输与后处理、RoutedProvider 回退/预算/缓存、保真报告与联系表容错、fixture/人工复核模板契约、阶段 3.2 场景规划/纯英文提示词/SDXL 工作流/蒙版回贴、RMBG 源图蒙版缓存与尺寸/覆盖率校验、原始缓冲区裁剪像素对齐、复杂背景触边伪影分割、四场景明亮底色与摄影台地平线、过暗场景亮度分级、明亮生活场景暖色分级，以及接触阴影/边缘污染/缩放/环境光染色融合回归。ComfyUI 保真与场景回归脚本通过固定首候选模拟显式用户选择，不绕过生产模式方向门禁，也不把该固定选择当作生产默认。
- npm run typecheck：TypeScript 检查通过；npm run build：通过 tsconfig.build.json 产出 dist JS、d.ts 与 source map，exit 0。
- 早期 Sharp CLI 烟测曾使用“包袋/珍珠”命名素材，但后续视觉核验发现源图分别为植物纹样与带文字珍珠海报，不能作为真实类目保真证据。当前有效真实源图回归以 fixtures/fidelity-cases.json 中的 hair-clip、pearl-bracelet、green-pepper-fallback 为准；ComfyUI 多类目实跑需使用用户已启动的本机服务，正式人工复核仍为 needs-human。
- 阶段符合性审计已修正三处偏差：属性/SKU 确认前置于素材规划、候选生成与显式确认拆分为独立步骤、非通过 preflight 报告持久归档；真实 CLI 同目录先写 needs-human、再写 passed，history 仍保留失败证据。
- 阶段 2 真实 CLI 同库烟测：重复 warm-editorial 选择只保留 1 条记录且净权重为 1，新商品全部素材沿用该风格，三次均 review passed、cloudCalls=0。
- 阶段 3 真实 ComfyUI 烟测：使用真实发夹商品图 image-198dc4e8.png，生成 main-square 与 white-background 共 2/2 素材；main-square 的 providerId=comfyui、workflowId=product-fidelity-v1，场景图无字，最终 1440×1440 图由本地 Sharp 叠加中文；white-background 固定 providerId=sharp。attempts/successes/providerCalls=2、cloudCalls=0、reviewPassed=2；白底仍带 white-background-manual-review。
- 阶段 3.1 真实多类目保真回归：3 个固定用例全部完成，ComfyUI 9 次、Sharp 3 次、cloudCalls=0；本地检查 3/3 passed，但未提交人工复核，最终汇总为 0 passed / 0 failed / 3 needs-human。视觉核验确认发夹源图为一对（2 只）、青椒源图为一整箱、珍珠手链为单条，各输出保留对应商品与场景，中文由本地 Sharp 叠加。报告与联系表位于 .tmp-fidelity-run/。
- ComfyUI 本机服务为 0.47.0，RTX 2060 6GB；新工作流仅使用已有标准节点与模型，未安装节点或模型，未读取或复用旧工作流 JSON。
- 阶段 3.2 SDXL v2 真实场景回归（run15）：使用固定珍珠手链源图生成 5 个素材（4 个 ComfyUI 场景 + 1 个 Sharp 白底），观察到 neutral-studio、soft-lifestyle、warm-linen 三个场景方向；localStatus=passed、visualReview=needs-human、attempts/successes/providerCalls=5、cloudCalls=0。四张场景图平均亮度 208.51–215.13；主图为明亮浅灰摄影台并保留地平线，纵向主图为暖米色亚麻，detail-story 为明亮暖中性空背景且无花瓶、花束、干花或其他道具，detail-facts 为明亮中性灰。珍珠数量、轮廓、白色珍珠与金色延长链保持，中文文字正确且不遮挡商品。run11 首次暴露生活场景道具偏差；run15 才将生活场景 denoise 从 0.80 降至 0.65，并加入显式禁装饰物提示和明亮暖色分级。最终联系表与报告位于 .tmp-scene-run-15/。.tmp-fidelity-run 与 .tmp-scene-run-15 均为历史 schemaVersion=4 产物，不作为当前 schemaVersion=5 的 learning/promptAudits 验收证据。run15 仍被用户指出存在贴图感，因此后续已增加接触阴影/AO/色溢/融合代码与离线回归，但尚未重新执行真实 ComfyUI 视觉验收，不能把 run15 当作最终美学验收。

## 目录

    src/core/        核心类型、Schema、ID、哈希与 Result
    src/product/     本地商品图分析
    src/category/    类目路径与属性词典
    src/prompt/      结构化提示词、AI 适配、事实校验、失败归因与父子修订审计
    src/render/      Sharp 原图合成、场景画布/商品保护层与文字层
    src/providers/   Provider 契约、Fake/Sharp/Comfy/Routed、批量与云增强契约、ComfyUI 队列预检
    src/strategy/    销售策略、方向候选、生成前选择门禁与素材规划
    src/collection/  离线采集缓存、快照、新鲜度、队列与冷却状态机
    src/tools/       DSH 工具契约与统一执行入口
    src/evaluation/  离线评估与审计辅助
    workflows/      从零创建的 ComfyUI 商品保真与多场景工作流
    src/review/      本地规则审查
    src/publish/     属性候选、SKU 分类与发布前审查
    src/learning/    SQLite 迁移、幂等学习存储、提示词审计、反馈与规划上下文
    src/agent/       串行/批量编排与交付清单
    scripts/         保真/场景回归与离线采集 CLI
    src/cli.ts       主流程命令行入口
    tests/           Node 原生测试

## 下一步

- 扩展更多真实类目的发布 Schema、允许值与 SKU 分类规则。
- 将 RMBG 商品分割扩展到更多真实类目，并继续保留默认 Sharp 路径不依赖 ComfyUI。
- 在用户明确授权后重新运行真实 ComfyUI 场景回归，逐图确认接触阴影、环境光染色与材质融合，不用本地结构检查替代视觉验收。
- 为采集队列接入真实浏览器通道前，先由用户确认登录、验证码停手、频率与数据保留边界。
- 为云增强配置真实凭证和额度后，再做小预算端到端验收；批量编排已接入 CLI 并由离线测试覆盖，但真实云生成仍未执行。
- 在现有 ComfyUI 商品保真工作流上增加更多真实类目的保真样本与回归基准。
- 为局部重绘和批量场景生成增加独立工作流版本，同时保留当前单源图串行回归基线。
- 扩展更多类目与素材角色，并完善投放尺寸适配。

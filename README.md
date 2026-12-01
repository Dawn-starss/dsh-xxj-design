# dsh-xxj-design

商品页设计师 Agent 的本地优先核心实现。当前已完成 Sharp 最小垂直闭环、发布前审查层与本地学习库：商品图 → 本地事实分析 → 类目发布 Schema → 属性候选确认 → SKU 分类 → 学习偏好读取 → 素材规划 → 原图合成 → 本地审查 → 发布前检查 → 交付与学习落库。

## 当前边界

- 不调用真实图像、视觉或文案 API。
- 不启动 ComfyUI。
- 不采集淘宝，不自动上传或发布。
- 不修改旧应用 taobao-listing-studio。
- 不执行 git commit。

## 已实现能力

- 本地 Sharp 商品图分析：尺寸、主色、背景估计、边缘密度与不确定性记录。
- 类目规划：内置包袋、项链等类目路径与属性词典；支持 bag / necklace 英文别名。
- 素材规划：默认生成 main-square、main-portrait、white-background、detail-story 四种角色，输出 1440×1440、1440×1920、800×800。
- 结构化提示词：锁定上传原图、已确认事实、文字安全区与禁用声明。
- SharpProvider：直接使用上传原图进行本地合成，不抠图、不重绘、零 cloudCalls；白底候选只验证纯白画布与尺寸，仍需人工复核平台合规性。
- 本地审查：检查尺寸、文件体积、通道方差与白底四角；白底审查会先物化角区再统计，避免 Sharp stats 忽略 extract 的问题。
- 类目发布 Schema：内置项链、包袋等类目的重要属性、商品级/SKU 级作用域、允许值、下线属性、必需素材与物流字段。
- 属性候选确认：本地分析只生成 pending 候选，必须通过 attributeDecisions 明确 confirmed/rejected；拒绝决策也会保留，未确认值不会进入发布清单。
- SKU 分类：先选择 SKU 分类，再校验该分类的必填属性；分类无效或属性缺失会阻断自动发布。
- 发布前审查：汇总重要属性、标题、SKU、素材、审查与物流检查，输出 passed / needs-human / failed；只有 passed 才 canAutoPublish=true。
- 可复现交付：每次运行写出 manifest.json、prompts.json、review.json、publish-preflight.json 与 assets/；needs-human/failed 报告同时归档到 publish-preflight-history/，后续通过报告不会覆盖失败证据。
- 本地学习库：使用 node:sqlite 保存 prompt_runs、generation_runs、design_preferences、appearance_ledger、direction_choices、style_feedback 与 learning_events；迁移只向前，重复事件按稳定 ID 或输入哈希幂等。
- 反馈影响规划：方向选择与风格反馈会更新类目/全局风格偏好；下一次 pipeline 在 planAssets 前读取偏好，并把 preferredStyleDirectionId 写入所有素材。
- 学习可追溯：manifest schemaVersion=3 额外记录 stylePlanningContext 与 learning 汇总；CLI 可指定数据库目录、关闭学习或提交方向/风格反馈。

## 千牛后台只读走查的影响

完整报告见 [淘宝商品发布页只读走查报告（2026-12-01）](docs/qianniu-publish-page-walkthrough-2026-12-01.md)。

- 以类目和属性为起点组织事实，不先写文案再补证据。
- 素材规划覆盖主图、详情长图与白底候选；白底图不冒充已完成平台合规审核。
- 标题、卖点、材质、工艺、尺寸、功能、认证、销量、价格等只能来自已确认事实，不自动补写。
- 当前只做本地生成与审查，不连接千牛登录态，不执行上传、发布或账户变更。

## 命令

    npm install
    npm run typecheck
    npm test
    npm run check

真实图片本地闭环：

    npm run cli -- --image <path> --category bag --out <dir> --headline "简约日常" --subline "轻便出行"

仅分析：

    npm run cli -- --image <path> --analyze

带发布上下文：

    npm run cli -- --image <path> --category necklace --out <dir> --publish-input publish.json

指定本地学习库并记录一次方向选择：

    npm run cli -- --image <path> --category necklace --out <dir> --data-dir <data-dir> --direction-choice '{"candidateId":"warm-editorial","selected":true,"feedback":"下一次沿用"}'

记录风格反馈（同一 feedback 内容重复提交不会重复计权）：

    npm run cli -- --image <path> --category necklace --out <dir> --data-dir <data-dir> --style-feedback '{"assetId":"asset_demo","styleId":"warm-editorial","outcome":"accepted","score":5,"note":"配色与材质匹配"}'

关闭学习库：

    npm run cli -- --image <path> --category necklace --out <dir> --no-learning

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

- npm test：35/35 通过，覆盖属性确认、SKU 分类、发布前审查、失败报告归档，以及本地学习库迁移、幂等写入、反馈计权、规划复用和既有生成回归。
- npm run typecheck / npm run build：TypeScript 检查通过。
- 真实 CLI 烟测：棕色手袋原图生成 4/4 素材，review 4/4 passed；完整属性、SKU 与物流上下文得到 publishPreflight=passed、canAutoPublish=true、cloudCalls=0；缺项上下文正确返回 needs-human。
- 真实棕色手袋产品图与珍珠手链详情图各生成 4 张素材，review 4/4 passed，cloudCalls=0、providerCalls=4。
- 白底候选均带 white-background-manual-review 提示，明确未进行商品分割。
- 阶段符合性审计已修正三处偏差：属性/SKU 确认前置于素材规划、候选生成与显式确认拆分为独立步骤、非通过 preflight 报告持久归档。真实 CLI 同目录先跑 needs-human、再跑 passed，当前报告为 passed/canAutoPublish=true，history 仍保留 1 个 needs-human 归档；3/3 素材审查通过、cloudCalls=0。
- 阶段 2 真实 CLI 同库烟测：同一棕色手袋图连续运行两次并提交相同 warm-editorial 方向选择，第三次以新商品身份运行且不再提交选择；三次各 2/2 review passed、cloudCalls=0，SQLite 仅保留 1 条方向选择且 warm-editorial 净权重为 1，第三次规划上下文与 manifest 内全部 styleDirectionId 均沿用 warm-editorial。

## 目录

    src/core/        核心类型、Schema、ID、哈希与 Result
    src/product/     本地商品图分析
    src/category/    类目路径、属性词典与素材规划
    src/prompt/      结构化提示词
    src/render/      Sharp 原图合成与文字层
    src/providers/   Provider 契约、FakeProvider 与 SharpProvider
    src/review/      本地规则审查
    src/publish/     属性候选、SKU 分类与发布前审查
    src/learning/    SQLite 迁移、幂等学习存储、反馈与规划上下文
    src/agent/       串行编排与交付清单
    src/cli.ts       命令行入口
    tests/           Node 原生测试

## 下一步

- 扩展更多真实类目的发布 Schema、允许值与 SKU 分类规则。
- 为有需要的场景增加可选商品分割，但默认仍保持“不抠图、使用上传原图”。
- 增加 ComfyUI Provider 适配层，保持本地 Sharp 作为默认零云端路径。
- 扩展更多类目与素材角色，并完善投放尺寸适配。

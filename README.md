# dsh-xxj-design

商品页设计师 Agent 的本地优先核心实现。当前已完成 Sharp 最小垂直闭环、发布前审查层、本地学习库与 ComfyUI Provider 路由：商品图 → 本地事实分析 → 类目发布 Schema → 属性候选确认 → SKU 分类 → 学习偏好读取 → 素材规划 → Provider 生成/回退 → 本地文字后处理 → 本地审查 → 发布前检查 → 交付与学习落库。

## 当前边界

- 不调用云端真实图像、视觉或文案 API；ComfyUI 仅允许连接本机 loopback 服务。
- 不自动启动、安装或修改 ComfyUI 服务、节点和模型；只使用用户已运行且已确认的本地服务。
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
- 学习可追溯：manifest schemaVersion=4 额外记录 stylePlanningContext、learning 汇总与 providerMode；CLI 可指定数据库目录、关闭学习或提交方向/风格反馈。
- ComfyUI 商品保真工作流：workflows/comfyui/product-fidelity-v1.json 从零创建，不读取、复用或改造旧工作流；标准节点链为 LoadImage → ImageScale(crop disabled) → VAEEncode → KSampler → VAEDecode → SaveImage，使用 realisticVisionV60B1_v51VAE.safetensors，denoise 0.25、20 steps、dpmpp_2m/karras、最大 1MP。
- ComfyProvider：仅接受 loopback baseUrl、单张来源图和非白底角色；执行上传、提交、轮询、下载，保存无字场景图后用 Sharp 本地叠加 headline/subline，cloudCalls 固定为 0。
- RoutedProvider：白底角色固定走 Sharp；comfyui/auto 模式优先 ComfyUI，健康检查或生成失败时按预算回退 Sharp，失败尝试计入 attempts/providerCalls；默认 sharp 模式保持零依赖。
- 编排与 CLI：新增 providerMode、ComfyUI URL/工作流路径、请求/轮询超时与 --no-fallback；manifest schemaVersion=4 记录实际 Provider 结果和调用统计。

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

使用本机 ComfyUI 商品保真工作流（服务需已由用户启动）：

    npm run cli -- --image <path> --category accessory --out <dir> --provider comfyui --comfyui-url http://127.0.0.1:8188 --provider-poll-timeout-ms 240000

自动模式在 ComfyUI 不可用时回退 Sharp：

    npm run cli -- --image <path> --category accessory --out <dir> --provider auto

禁止回退并指定工作流：

    npm run cli -- --image <path> --category accessory --out <dir> --provider comfyui --comfyui-workflow workflows/comfyui/product-fidelity-v1.json --no-fallback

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

- npm test：58/58 通过，覆盖属性确认、SKU 分类、发布前审查、失败报告归档、本地学习库迁移/幂等/计权/规划复用、新 ComfyUI 工作流、ComfyProvider 传输与后处理、RoutedProvider 回退/预算/缓存，以及既有生成回归。
- npm run typecheck / npm run build：TypeScript 检查通过。
- 真实 CLI 烟测（Sharp）：包袋与珍珠类素材均完成本地生成和审查，cloudCalls=0；完整属性、SKU 与物流上下文得到 publishPreflight=passed、canAutoPublish=true，缺项上下文正确返回 needs-human。
- 阶段符合性审计已修正三处偏差：属性/SKU 确认前置于素材规划、候选生成与显式确认拆分为独立步骤、非通过 preflight 报告持久归档；真实 CLI 同目录先写 needs-human、再写 passed，history 仍保留失败证据。
- 阶段 2 真实 CLI 同库烟测：重复 warm-editorial 选择只保留 1 条记录且净权重为 1，新商品全部素材沿用该风格，三次均 review passed、cloudCalls=0。
- 阶段 3 真实 ComfyUI 烟测：使用真实发夹商品图 image-198dc4e8.png，生成 main-square 与 white-background 共 2/2 素材；main-square 的 providerId=comfyui、workflowId=product-fidelity-v1，场景图无字，最终 1440×1440 图由本地 Sharp 叠加中文；white-background 固定 providerId=sharp。attempts/successes/providerCalls=2、cloudCalls=0、reviewPassed=2；白底仍带 white-background-manual-review。
- ComfyUI 本机服务为 0.47.0，RTX 2060 6GB；新工作流仅使用已有标准节点与模型，未安装节点或模型，未读取或复用旧工作流 JSON。

## 目录

    src/core/        核心类型、Schema、ID、哈希与 Result
    src/product/     本地商品图分析
    src/category/    类目路径、属性词典与素材规划
    src/prompt/      结构化提示词
    src/render/      Sharp 原图合成与文字层
    src/providers/   Provider 契约、FakeProvider、SharpProvider、ComfyProvider 与 RoutedProvider
    workflows/      从零创建的 ComfyUI 商品保真工作流
    src/review/      本地规则审查
    src/publish/     属性候选、SKU 分类与发布前审查
    src/learning/    SQLite 迁移、幂等学习存储、反馈与规划上下文
    src/agent/       串行编排与交付清单
    src/cli.ts       命令行入口
    tests/           Node 原生测试

## 下一步

- 扩展更多真实类目的发布 Schema、允许值与 SKU 分类规则。
- 为有需要的场景增加可选商品分割，但默认仍保持“不抠图、使用上传原图”。
- 在现有 ComfyUI 商品保真工作流上增加更多真实类目的保真样本与回归基准。
- 为可选商品分割、局部重绘和批量场景生成增加独立工作流版本，但默认仍保持 Sharp 零依赖路径。
- 扩展更多类目与素材角色，并完善投放尺寸适配。

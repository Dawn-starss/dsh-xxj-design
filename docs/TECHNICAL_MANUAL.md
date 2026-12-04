# 云朵配置台技术手册

> 文档基线：2026-12-04。适用于 A「云朵配置台」当前代码。
> 本文描述实现与契约，不替代运行验收。未实现、未运行、未人工确认的事项均单独标注。

## 1. 项目定位

本项目由两个包组成：

| 包 | 路径 | 职责 |
| --- | --- | --- |
| `dsh-xxj-design` | `D:/dsh工作区/dsh-xxj-design` | 本地优先核心：商品图分析、规划、Provider、状态机、持久化、生产与交付契约 |
| `dsh-xxj-design-host` | `D:/dsh工作区/dsh-xxj-design-host` | DSH 桌面插件宿主：工具注册、GUI/API、凭据代理、上传、执行设置与混合路由 |

产品目标是商品页设计师：接收 1～N 张商品源图，完成语义分组、商品分析、三方向样张与自动选优、完整商品页交付计划、生产、审查及文件夹交付。

默认策略是本地优先。云端能力必须显式授权；ComfyUI 仅允许连接本机 loopback 服务。项目不自动采集淘宝，不自动上传或发布，不修改旧应用 `taobao-listing-studio`，不执行 git commit。

## 2. 当前完成度

### 2.1 已实现

- 1～N 图上传、魔数/尺寸/像素数校验、安全落盘与任务创建。
- 任务列表、任务详情与经鉴权的源媒体读取。
- 设置、模型发现、工作流校验与保存。
- 商品分组、商品分析、阻断问题一次性提问与答案恢复。
- 每商品恰好 3 份真实方向样张、五维确定性评分、保真门槛与自动选优。
- 不可变的完整交付计划：动态主图/详情图、标题候选、卖点、属性、SKU、物流、发布检查与 SKU 源图映射。
- local 与 mixed 生产、配置级云授权、失败暂停或本地回退、逐资产路由证据。
- 资产审查、交付文件夹、目录成员与字节复验、已完成任务冷恢复。
- 文件状态签名、单调 revision 锚点、跨进程 SQLite 租约、CAS 提交与发布回执恢复。

### 2.2 尚未实现或尚未验收

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| cloud-only 执行 | planned | UI 可显示模式，但不得当作已实现生产路径 |
| AI 工作流生成/商品自适应工作流 | planned | 不执行任意节点，不冒充可用 |
| GUI 方向选择写操作 | 未实现 | 当前只读查看方向样张与对比 |
| GUI 审核写操作 | 未实现 | 当前只读查看审核结果 |
| GUI 生产/打包写操作 | 未实现 | 当前 API 无对应写方法 |
| 真实淘宝采集、千牛上传/发布 | 未实现 | 仅保留离线缓存与发布前检查 |
| 真实云生成验收 | 未完成 | mixed 目前通过 mock 云 Provider 与真实持久化回归 |
| 运行中 Electron 插件加载/热加载 | 未验收 | desktop profile 登记不等于运行中加载成功 |
| 完整交付层真实 ComfyUI E2E | 未完成 | 历史 N=1 E2E 早于 `plan_agent_delivery`，不能替代 |

## 3. 架构总览

```text
DSH Electron / 右侧栏设置卡
            │
            ▼
dsh-xxj-design-host/index.js
  ├─ registerHostTools() ───────────────┐
  │    ├─ FileAgentTaskStateAnchor      │
  │    ├─ FileAgentTaskStateStore       │
  │    ├─ intake/group/analyze tools     │
  │    ├─ direction/delivery/questions   │
  │    └─ production/review/package     │
  │                                     │
  └─ registerAgentGui()                  │
       ├─ client/gui-server.js           │
       ├─ gui-service.js                 │
       ├─ gui-task-upload.js             │
       └─ client/*.js + gui.html         │
                                         ▼
                          dsh-xxj-design 库级契约与 Provider
```

宿主工具与 GUI 必须共享同一个 `FileAgentTaskStateStore` 实例。`index.js` 在注册后断言 `gui.taskStore === disposeTools.taskStore`，防止 GUI 与工具读写不同任务库。

## 4. 代码地图

### 4.1 核心包

| 路径 | 主要职责 |
| --- | --- |
| `src/core/` | 核心类型、Schema、稳定 ID、哈希与 Result |
| `src/product/` | 本地商品图分析、尺寸/颜色/背景/边缘与不确定性 |
| `src/category/` | 类目路径、属性词典、发布 Schema 与类目快照 |
| `src/strategy/` | 销售策略、方向候选、素材规划与生成前方向门禁 |
| `src/prompt/` | 结构化提示词、AI 适配、事实校验、失败归因与父子修订审计 |
| `src/render/` | Sharp 合成、场景画布、商品保护层与本地文字层 |
| `src/providers/` | Fake/Sharp/Comfy/Cloud/Routed Provider、批量编排、工作流解析与队列预检 |
| `src/agent/` | 1～N 图 intake、分组、分析、状态机、方向样张、交付、生产与打包 |
| `src/review/` | 本地规则审查 |
| `src/publish/` | 属性候选、SKU 分类与发布前审查 |
| `src/learning/` | SQLite 学习存储、迁移、幂等事件、规划偏好与提示词审计 |
| `src/collection/` | 离线采集缓存、不可变快照、新鲜度、队列与冷却 |
| `src/tools/` | 13 个旧工具与 11 个 Agent 宿主工具工厂 |
| `src/cli.ts` | 旧单图 CLI 主流程 |
| `tests/` | Node 原生测试与真实文件/离线 Provider 回归 |

核心公开入口：

- `dsh-xxj-design`：核心、Provider、商品、类目、策略、提示词、渲染、采集、审查、发布、学习、Agent 与评估。
- `dsh-xxj-design/tools`：旧工具与 Agent 工具工厂。
- `dsh-xxj-design/collection`：离线采集入口。
- `dsh-xxj-design/package.json`：包元数据。

### 4.2 宿主包

| 路径 | 主要职责 |
| --- | --- |
| `index.js` | Cordis 配置、工具/GUI 注册、共享 store 断言、幂等释放 |
| `host.js` | 配置解析、状态存储、工具闭包、Provider 路由、发布回执恢复 |
| `gui-service.js` | GUI API、设置/密钥代理、模型与工作流、任务列表/详情/创建 |
| `gui-task-upload.js` | 有界上传、图片复验、安全目录、原子写入、失败清理 |
| `gui-detail.js` | 任务详情投影与脱敏 |
| `client/gui-server.js` | HTTP 路由、同源校验、WebServer 路由认证选择器、Peer 防御、静态资源与媒体 |
| `client/ui-core.js` | 前端纯状态、能力声明、设置门禁与 reducer |
| `client/app.js` | GUI 引导、事件、异步代次保护与页面切换 |
| `client/create-view.js` | 新建任务向导与上传交互 |
| `client/detail-view.js` | 任务详情渲染 |
| `client/gui.html` | 完整 GUI 页面 |
| `client.js` | DSH 右侧栏 React 设置卡与完整 GUI 入口 |

注意：`client.js` 的旧提示仍写“真实混合路由仍在实现中”，与当前实现不一致。它是冻结 34 文件之外的既有文件；后续修改时必须重新冻结与复审，不能把旧文案当作实现状态。

## 5. 两条执行链路

### 5.1 旧单图链路

保留兼容入口：

`analyze_product → plan_assets → build_prompt → select_workflow → run_generation → review_output → publish_preflight`

生产模式仍要求显式方向选择。探索模式只产出策略与候选，不调用 Provider。精修模式必须指定既有资产与方向。

### 5.2 新 Agent 链路

1. `intake_agent_images`：宿主限制允许根目录，复验图片 ID/路径唯一性、SHA-256、尺寸并保存 revision 0。
2. `group_agent_images`：宿主 Agent 提交显式语义分组；状态机要求完整分区，不能按文件名或颜色相似度冒充自动分组。
3. `analyze_agent_products`：分析器只读私有快照，返回组内证据、商品事实与类目快照；返回后复验原文件和私有快照。
4. `sample_agent_directions`：仅 loopback、非批量 ComfyUI Provider；每商品恰好 3 份真实样张，证据绑定工作流、请求哈希、输入/输出哈希、execution ID 与零云调用；确定性五维评分选优。
5. `plan_agent_delivery`：方向选定后冻结不可变交付计划。
6. `ask_agent_user_once` / `submit_agent_user_answers`：一次性阻断提问与恢复；提交答案不自动重分析。
7. `start_agent_production` / `complete_agent_production`：所有商品选向达标后进入生产；长耗时生成不持状态锁，完成后 CAS 提交。
8. `review_agent_assets`：先复验资产，再由宿主 reviewer 判定；模型不能直接提交 verdict。
9. `package_agent_assets`：审查通过且资产完整后生成交付文件夹，完成任务。

## 6. Agent 状态机

工作阶段：

`intake → analysis → direction-sampling → direction-selection → production → review → packaging → completed`

分支：

- 可进入 `awaiting-user`，由 `resumePhase` 记录恢复点。
- `failed` 可从非终态进入。
- `review-completed` 可进入 `packaging` 或 `failed`。

关键事件：

| 事件 | 允许转换 |
| --- | --- |
| products-grouped | intake → analysis |
| analysis-completed | analysis → direction-sampling |
| direction-samples-reviewed | direction-sampling → direction-sampling 或 direction-selection |
| direction-overridden | direction-sampling / direction-selection 之间 |
| delivery-planned | direction-selection → direction-selection |
| answers-requested | analysis / direction-sampling / direction-selection / review → awaiting-user |
| answers-submitted | awaiting-user → resumePhase |
| production-started | direction-selection → production |
| production-completed | production → review |
| review-completed | review → packaging 或 failed |
| package-created | packaging → completed |
| failed | 非 completed/failed → failed |

状态 Schema 为 strict。核心不变量包括：

- `revision === transitions.length`。
- 初始状态 `previousStateHash = null`，非初始状态必须非空。
- 源图 ID、源图路径、组 ID、商品 ID 唯一。
- 商品组必须精确划分全部源图，且主图属于本组。
- `awaiting-user` 使用 `resumePhase` 判断有效业务阶段。
- 方向、交付、生产、审查与包证据均绑定当前任务状态。

v6/v7 状态只能通过显式迁移入口升级符合条件的分析前任务；普通 load/save 不静默迁移，不补造分析或样张证据。

## 7. 状态存储与防回滚

### 7.1 FileAgentTaskStateStore

- 使用独立 `task-state-locks.sqlite` 租约。
- 租约包含 owner token、PID、heartbeat、fence 与 active 状态。
- 同进程目录队列串行化；跨进程使用 `BEGIN IMMEDIATE`、条件 UPDATE 与有限 busy 重试。
- 提交先复核租约，写 intent/state/head，COMMIT 释放 writer；再推进独立锚点；最后在独立 fenced 事务中删除 intent。
- 同 revision 同哈希保存可幂等重放；冲突不自动重试。
- 心跳写失败、租约被替换或 schema 不兼容时失败关闭。
- 旧 `.lock/owner.json` 文件锁协议直接拒绝。

### 7.2 FileAgentTaskStateAnchor

- JSON 单调记录是可恢复真相。
- SQLite 提供跨实例、跨进程互斥与 fencing。
- 缺失 SQLite 文件可从 JSON 高水位冷启动。
- 未来 `user_version` 或不兼容表结构拒绝打开。
- BEGIN 与 COMMIT 之间不跨 await。
- close/BEGIN 失败路径已有直接故障注入；事务开始后及正常提交路径尚无直接 close 故障注入证据。

### 7.3 备份与升级

升级前停止旧版本写进程。备份或复制运行目录时必须完整复制：

- SQLite 主库；
- `-wal`；
- `-shm`；
- JSON 状态与相关发布回执。

不能只复制单个 SQLite 主库，也不能在运行中直接复制后声称得到一致性快照。

## 8. 方向样张与发布锁

方向样张在独立 staging 中生成，商品 ID 目录段使用 SHA-256。CAS 通过后原子发布最终目录并复验真实文件。

同一 `outputDirectory + taskId + productId` 的发布由模块级队列跨工具实例串行。关键规则：

- abort 只拒绝当前调用方，不等于操作已 settle。
- operation 已开始时，abort 不得提前释放发布锁。
- 锁只能在 operation 最终 fulfill/reject 时释放。
- 未开始 operation 的 abort 可安全跳过并释放等待。
- 第二次同 key 执行必须等待第一次完全 settle，随后通常因 revision 冲突被拒绝。

Provider 原始输出只清理 `providerOutputRoot` 内的 regular file；越界路径不删。冷读结果按 committed / not-committed / unknown 三态处理。

## 9. 生产、回退与执行证据

### 9.1 local

- Provider 固定本机 ComfyUI。
- 每资产 attempts 为单次 `comfyui`。
- `fallbackUsed=false`，`cloudCalls=0`。

### 9.2 mixed

配置级授权要求同时满足：

- mixed 模式；
- `cloudGrant=true`；
- 云功能启用；
- secretRef 与凭据代理可用；
- fetch transport 可用且密钥非空。

每资产优先尝试云 Provider。失败策略：

- `pause`：抛出错误，不静默本地回退。
- `local`：回退本地 ComfyUI，并保留失败云尝试证据。

云 Provider 构造失败也纳入同一策略：local 可逐资产回退；pause 不得发起本地调用。

### 9.3 路由证据

每个资产记录：

- `assetId`；
- `assetHash`；
- `providerId`；
- `attempts`；
- `fallbackUsed`；
- `cloudCalls`；
- 可选 `model`。

校验规则：

- attempts 唯一，首尾 Provider 与路由字段一致。
- 云尝试必须计入至少一次 cloud call。
- 本地回退时 `cloudCalls` 必须包含已失败的云尝试，不能只记录最终本地调用的 0。
- local 模式必须单次本地调用且 `cloudCalls=0`。

真实云生成仍未验收；当前证据来自 mock 云 Provider、真实持久化与真实本地回退路径。

## 10. 交付计划与文件夹

`plan_agent_delivery` 在 direction-selection 阶段冻结：

- 动态主图/详情图角色、数量、尺寸与比例；
- 标题候选与卖点；
- 已确认属性与拒绝决策；
- SKU 分类与规格；
- 物流与发布检查；
- SKU 到上传源图哈希的映射；
- deliveryHash。

生产只能生成计划内资产 ID。最终交付文件夹包含：

- 真实资产文件；
- `delivery.json`；
- `package-contents.json`；
- `sources/` 来源图。

发布规则：

- manifest 构建、完成转换与冷恢复均复验目录成员、文件类型、资产/来源图字节和 contents。
- 先以 `mkdir` 原子保留目标路径，再提交暂存目录。
- 既有目录只验证采纳，绝不覆盖。
- 非法既有目录保留且不得推进状态。
- 时间字段使用 UTC，保证跨时区确定性。
- 旧 stored ZIP API 仅供兼容，新 Agent 流程不再生成 ZIP。

## 11. GUI 与 HTTP 契约

完整 GUI 地址：`/__dsh_xxj_design/gui`。

### 11.1 路由与认证

- 所有路由仍先执行 same-origin 校验；静态 GUI 与静态资源声明 `auth: anonymous`。
- API 与媒体声明 `auth: required`，由 DSH WebServer 先匹配路由并应用认证策略，再经 Connection 认证 Provider 取得 `Peer`；handler 仍保留无 `Peer` 时返回 401 的防御性检查。
- 不再直接调用 Token 浏览器专用的 `connection.browserAuth.isAuthenticated`，以便同一路由契约兼容 Desktop 与其他 Connection 认证 Provider。
- GET 白名单：`capabilities.get`、`settings.get`、`workflows.list`、`tasks.list`。
- 非白名单 GET 返回 405。
- 写操作使用 POST JSON：`{ "method": "...", "input": {...} }`。
- 媒体仅允许 GET。

2026-12-04 运行态核对：实际 Desktop host（PID 15692）所在的 `http://127.0.0.1:49890/__dsh_xxj_design/gui` 已能返回插件静态页，证明旧版本插件路由已被运行中宿主加载；但 API 仍返回旧文案 `A browser-authenticated session is required`，说明本次 Peer 迁移尚未在该进程中生效。`127.0.0.1:49930` 不是插件 GUI 所在 host。当前没有 Electron renderer 的 CDP/inspector 端点，且桌面输入被 DSH 宿主安全边界拒绝，因此不能把隔离浏览器、静态页或旧版本加载当作新代码的 Electron renderer 验收。

### 11.2 当前 API 方法

`capabilities.get`、`settings.get`、`settings.validate`、`settings.save`、`settings.reset`、`secrets.set`、`secrets.clear`、`models.list`、`comfy.health`、`workflows.validate`、`workflows.import`、`workflows.list`、`tasks.list`、`tasks.detail`、`tasks.create`。

没有 GUI 生产、方向选择、审核或打包写 API。不要仅凭工具工厂存在就宣称 GUI 已具备这些写操作。

### 11.3 上传限制

| 限制 | 值 |
| --- | --- |
| 最多图片数 | 12 |
| 单图上限 | 8 MiB |
| 总图片字节 | 32 MiB |
| HTTP body | 48 MiB |
| 单边最大像素 | 8192 |
| 最大像素数 | 40,000,000 |

接受 PNG/JPEG/WebP/GIF（GIF87a/GIF89a）。先校验魔数，再用 sharp metadata 复验。落盘使用安全随机目录、no-replace、身份复验与失败清理。浏览器不能传任意本地路径。

### 11.4 前端异步一致性

- 设置保存使用 expectedRevision。
- 任务选择/详情请求使用代次保护，避免陈旧响应覆盖新状态。
- 能力声明由 `ui-core.js` 表达，但安全门禁必须由服务层/宿主强制执行。
- 未实现能力标 planned/preview，不能只靠隐藏按钮表达。

## 12. 安全与隐私

- 密钥由 DSH credentials 代理保存，不写入设置 JSON、API 响应、日志或插件包。
- GUI 设置只存 secretRef，不存密钥值。
- 上传图片必须经宿主安全目录与核心 intake 复验。
- 媒体先鉴权再路由，并做路径边界检查。
- 包与目录发布使用白名单复验，拒绝符号链接、非法成员与越界路径。
- 清理错误不得吞掉；保留主因并尽可能附 cleanupError。
- 提交状态不确定时先冷读，不盲目 commit/rollback。

## 13. 开发与构建

### 13.1 推荐顺序

在核心目录：

```bash
npm install
npm run typecheck
npm run build
npm test
```

在宿主目录：

```bash
npm install
npm test
```

宿主依赖通过 `file:D:/dsh工作区/dsh-xxj-design` 引用核心；依赖构建产物的测试前先构建核心。

### 13.2 常用命令

```bash
# 核心
npm run typecheck
npm run build
npm test
npm run check
npm run cli -- --help

# 宿主
npm test
node --check host.js
node --check gui-service.js
```

定向测试示例：

```bash
npx tsx --test --test-reporter=spec tests/agent-direction-samples.test.ts
npx tsx --test --test-reporter=spec tests/agent-production-execution.test.ts
node --test --test-reporter=spec tests/mixed-production.test.mjs
node --test --test-reporter=spec tests/gui-service.test.mjs
node --test --test-reporter=spec tests/host-registration.test.mjs
```

## 14. 测试基线与证据分层

### 14.1 当前基线

| 范围 | 结果 |
| --- | --- |
| 核心全量 | 378 tests / 375 pass / 0 fail / 3 skip |
| 宿主全量 | 69 tests / 67 pass / 0 fail / 2 skip |
| 核心 typecheck/build | 通过 |
| 宿主 JS 语法 | 17 个 manifest 内 JS/MJS 文件通过 |
| mixed 独立代码审计（历史） | SCOPED GO，P0=0/P1=0/P2=0，34/34 零漂移 |
| mixed 独立证据审计（历史） | GO，P0=0/P1=0/P2=0，34/34 零漂移 |
| Peer 迁移独立代码审计（文档同步前） | SCOPED GO，P0=0/P1=0/P2=1，36/36 零漂移 |
| Peer 迁移独立证据审计（文档同步前） | GO，P0=0/P1=0/P2=0，36/36 零漂移 |
| 当前文档基线 | 36 文件；本次文档同步后需重冻并独立复审 |

skip 均为 Windows 文件符号链接权限不足，不算通过，也不改变对应用例的未覆盖状态。

Peer 代码审计唯一 P2 是测试/证据缺口，不是已证代码缺陷：真实 DSH WebServer 的 auth selector、默认策略与优先级、Connection Provider 错误语义及 Desktop Peer 来源尚未由真实宿主证明。现有 HTTP 与浏览器夹具注入合成 Peer，不能替代该项真实宿主证据；真实 Electron renderer 也仍未验收。

### 14.2 证据优先级

真实宿主与浏览器 E2E > 真实 HTTP > mock 单测 > 静态检查。

以下结论不可互相替代：

- 代码存在；
- 类型检查通过；
- 离线测试通过；
- 真实 Provider 调用成功；
- 人工视觉验收通过；
- 平台发布合规通过。

### 14.3 历史证据边界

历史 N=1 真实 ComfyUI 宿主 E2E 位于：

`D:/dsh工作区/dsh-xxj-design-host/.e2e/2026-12-03T09-10-46-588Z/`

该证据早于完整交付计划层，且运行在模拟 DSH tools/userQuestions 上下文。它不证明：

- 当前 `plan_agent_delivery` 真实 E2E；
- 运行中 Electron 插件加载；
- GUI 会话内工具发现；
- 真实云生成；
- 淘宝采集或发布。

阶段 3.2 场景融合被用户评价为不通过，不得因代码或测试存在而改记为通过。

## 15. 故障恢复要点

### 15.1 方向发布

- 已提交但 staging 清理失败：返回 committed + warning。
- 未提交：聚合作业原始错误、冷读错误与清理错误。
- unknown：保留最终目录与回执，重试时对账。
- abort 在途：立即拒绝调用方，但继续持有发布锁直到 operation settle。

### 15.2 生产发布

- 发布前失败：discard staging。
- 发布后、保存前失败：冷读状态；仅确认未提交时 rollback。
- 保存结果 unknown：不 commit/rollback，保留 pending 回执并报告恢复错误。
- pending 回执以 taskId 隔离，tmp + rename 原子保存；重启时校验版本与路径边界。
- rollback 先删资产，再删除回执；失败保留回执供重试。

### 15.3 状态恢复

- 签名、锚点、状态哈希必须同时成立。
- 错密钥、回滚、篡改、未知 intent 状态均失败关闭。
- 不自动重试 CAS 冲突。
- 不把内存锚点用于生产持久化。

## 16. 对抗审计机制

### 16.1 权威基线

当前交接与 Peer 迁移切片的权威清单：

`D:/dsh工作区/.handoff-final-baseline-36.txt`

manifest 自身 SHA-256 不写入本文，以避免 manifest 包含本文造成自引用；每次审计前用 `ops_stat` 读取当前 manifest revision，并在审计报告中记录。

该清单固定 36 个代码、测试、包元数据、README 与交接文档。原 mixed 34 文件清单 `D:/dsh工作区/.mixed-final-baseline-34.txt`（SHA-256 `f6d53be203f1436eb132aedbfd266519fa6daa693a483bc54b5ef13144e00830`）仅作为历史基线保留，不用于当前 Peer 迁移代码。

### 16.2 审计流程

1. 明确审计范围、只读/授权回归边界与命令。
2. 核验权威 manifest 自身哈希。
3. 测前逐文件 SHA-256 比对；任何缺失或不匹配即停止。
4. 按白名单串行执行测试，共享资源不得并发构建/测试。
5. 记录命令、退出码、计数、skip 原因、临时产物与副作用。
6. 测后复验全部文件哈希。
7. 输出 P0/P1/P2、GO/NO-GO 与覆盖边界。
8. P0/P1 未清零不得 GO；skip 不算通过；漂移即结论失效。

### 16.3 PowerShell 只读校验示例

```powershell
$root = 'D:\dsh工作区'
$manifest = Join-Path $root '.handoff-final-baseline-36.txt'
$rows = Get-Content -LiteralPath $manifest | ForEach-Object {
  $p = $_ -split '\s+', 2
  [pscustomobject]@{ Path = $p[0]; Expected = $p[1] }
}
$bad = @()
foreach ($row in $rows) {
  $full = Join-Path $root $row.Path
  if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { $bad += $row.Path; continue }
  $actual = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $row.Expected) { $bad += $row.Path }
}
[pscustomobject]@{ Total = $rows.Count; Match = $rows.Count - $bad.Count; Bad = $bad } | ConvertTo-Json -Depth 4
```

## 17. 变更纪律

- 不删除旧入口、稳定 ID、历史字节契约；无证据不删，语义不同不合并。
- 修改任何冻结文件后，旧 GO 立即失效；必须重冻、重跑并独立复审。
- 新功能先补契约与失败关闭测试，再补真实运行证据。
- 不在测试中回填期望值来制造通过。
- 不把 abort 当作资源释放点。
- 不把模拟 Provider 结果当作真实云调用。
- 不把 desktop profile 登记、静态预览或模拟宿主 E2E 当作 Electron 验收。
- 临时文件必须披露路径与清理状态。

## 18. 推荐下一步

1. 在用户明确授权后，重启或重载运行中的 DSH Electron 使 Peer 迁移生效，验证插件工具发现、完整 GUI、认证 API/媒体与真实任务闭环，并记录真实 WebServer auth selector、Connection Provider 与 Desktop Peer 的行为。
2. 启动用户已确认的 ComfyUI，重跑包含完整交付计划的真实宿主 E2E。
3. 如需真实 mixed 验收，先确认云调用授权、预算、隐私与网关，再执行受控真实云生产。
4. 单独切片实现 GUI 方向选择、审核、生产与打包写 API；每片独立冻结与复审。
5. 最后再评估 cloud-only、AI 工作流、真实采集与平台发布，不提前并入当前完成度。

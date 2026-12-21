# Changelog

## 0.4.8 — 2026-12-21

### Fixed
- **`DeepSeek-V4.1-flash-1214` 被误判为纯文本**（上传图片提示「模型不支持图片」）：
  证据表正则 `^deepseek-v4\.1-flash-\d(?:\.\d+)?$` 匹配不了 4 位编号 `1214`，该模型返回
  `inputModalities: ['text']`。现只新增已实测（2026-12-20，红蓝两半 64×64 图，回答「上红下蓝」，
  prompt_tokens 248 vs 纯文本基线 64）的精确编号 `DeepSeek-V4.1-flash-1214`；
  `-2.5-OCR` / `-2.5-ASR` 与未实测编号保持不支持，不用宽泛 `\d+` 放行。
- **目录能力字段被状态归一化丢弃**：`src/state.js` 的 `normalizeModel()` 现保留条目的
  `capabilities` / `inputModalities` / `vision`；`src/service.js` 的 `sync()` 把平台目录下发的
  这些字段带进状态，`supportsImageInput(id, entry)` 优先采用目录能力字段。
- **`configure({ vision })` 不生效**：`src/service.js` 的 `configure()` 现处理 `vision` 补丁
  （`include` / `exclude`，未传的一侧保留当前值），规范化后写入 `state.json`；
  `visionOverrides()` 与 `status().vision` 可读到；`exclude` 优先于 `include`。
- **退出登录发错了 HTTP 方法，永远 405**：设置页的「退出登录」走的是 `call('logout')` 的无 body 分支，
  实际发出的是 **GET**；而 Host 只给 GET 开放 `status` / `diagnose` / `media` / `catalog-check`，
  其余动作一律要求 POST，于是命中 `src/api.js` 的兜底分支返回 405
  「use GET status or POST actions」——界面上是一行红字，`service.logout()` 从头到尾没被调用，
  会话根本没清掉。现改为显式带 body 发 POST，并用回归测试锁住「客户端每个 `call()` 用的方法
  都被 `src/api.js` 接受」这条契约。
- **设置面板把 i18n key 原样显示**：slot 传进来的 `props.t` 属于宿主的默认命名空间，本插件的 key
  在那里查不到，它会原样返回 key（或空串），于是面板上出现 `title`、`desc`、`logout`、`errorTitle`、
  `modelList`、`balanceHint`、`autoSync` 等裸 key（导航标签却是正常中文，因为它走的是另一条
  `locale.bind(NS)` 路径）。现在面板复用与导航标签**同一个**命名空间绑定翻译器，并在 `props.t`
  返回 key / 空串 / 抛错时依次回退到本插件词典 `DICT[当前语言]`，最后才回退 key。新增渲染级
  用例覆盖 `props.t` 缺失、返回裸 key、返回空串、宿主译文可用、无 locale 服务、英文界面六种情形。
- **client bundle 的 ModuleLoader id 不等于 npm 包名**：`window.__ModuleLoader__.load({ id })` 原来写死
  `@orange-pro/dsh-orange-pro`。dsh-client-modules 用 id 去找模块图的 row，对不上就判定"加载了但没注册"，
  再用 fallback URL 把同一个 bundle 执行第二遍，第二次触发 `duplicate factory registration`
  → `web boot: 1 entry did not activate` → 渲染进程起不来。现改为 `chengzipro-dsh-plugin`
  （与 `package.json` 的 `name` 一致），并纳入回归测试。

### Tests
- `test/vision.test.mjs` 新增 5 项（15 → 20）：1214 证据与 OCR/ASR/未实测编号、
  适配器对 1214 的 `listModels` / `resolveModel` 声明、临时目录 `StateStore` 能力字段往返、
  临时 `DSH_HOME` 下 `configure({vision})` 持久化与 `status().vision`、`exclude` 优先于 `include`。
- 上游 PR #2 的 `test/api-method.test.mjs` 保留在 `scripts.test` 首位（12 项）。
- `npm test`：api-method 12 + vision 20 + adapter 63 + media 20 + plugin-smoke 12 = **127 passed, 0 failed, 0 skipped**。

## 0.4.7 — 2026-11-07

### Changed
- **视频画幅不再固化枚举**：`orange_pro_video` 的 `aspect_ratio` 从注册时的 `enum` 快照改为**调用时按实时目录校验**；
  平台新增/调整画幅后无需重载插件，不支持的值自动回落到 16:9 并在 `note` 中说明。
- 时长范围同样改为"以实时目录为准"，工具描述不再写死区间。

## 0.4.6 — 2026-11-07

### Changed
- **媒体工具彻底与模型版本解耦**：工具描述不再枚举注册时的模型快照（避免出现"描述还写着 2.5、
  实际目录已是 2.6/2.7"）；模型在**调用时**从实时目录解析，省略 `model` 用目录默认款。
- 显式传入的模型 id 若已被平台下架，工具**自动回退**到目录默认并在 `note` 中说明，而不是直接报错。
- 两个工具的输出新增 `available_models`，模型可据此换用新版本 id。
- 新增 `GET /orange-pro/api/catalog-check`：逐模型复刻 DSH 构建浏览器目录时的
  `listModels + resolveModelInfo` 校验，用于定位"选择器看不到分组"是 Host 目录构建失败还是客户端缓存。

## 0.4.4 — 2026-11-07

### Changed
- **生图工具不再硬编码模型版本**：`orange_pro_image` 的模型 id 与单价全部读平台目录（当前为
  `gpt-image-2.6-*` 家族），平台整体换版（如 2.5 → 2.6）时插件无需更新。
- 移除 2.5 时代的硬编码兜底清单（image2.5 固定 id、MiniMax 固定 id）；目录为空时工具会明确提示
  先同步目录，避免向模型展示已下架的模型 id。
- 工具描述、`model` 参数说明、README、`docs/MEDIA.md` 全部改为目录驱动口径。

## 0.4.3 — 2026-10-25

### Fixed
- **上下文压缩报错** `this.adapters.get(...)?.adapter.imageRequestPricing is not a function`：
  本插件是鸭子类型适配器（不继承 DSH 内部 `LlmAdapter`），漏实现了基类带默认值的可选成员
  `imageRequestPricing` / `imageRequestTarget`。DSH 在 token 计量（压缩计价）时无保护地调用它们，
  导致「上下文压缩」直接 TypeError。现已补齐两个成员（与基类默认语义一致），并加回归单测。

## 0.4.2 — 2026-10-23

### Changed
- 项目更名为「橙子PRO中转站-DSH插件」；仓库 slug 为 `chengzipro-dsh-plugin`
  （GitHub 仓库名只允许 ASCII，中文名仅用于展示/README/插件管理标题）。
- 介绍补充中转站信息：官网 https://pro.nat6.net；国产模型满精度/满上下文/满缓存；
  DeepSeek V4.1 最新版、2.5 折、缓存率 95%+、官 Key 非号池。
- 插件管理显示名与描述（locale）、package 描述同步更新。

## 0.4.1 — 2026-10-23

### Fixed
- **图片输入（视觉）**：此前把所有模型声明为纯文本，DSH 在附件上传阶段就报
  「模型不支持图片」。现在按模型声明 `inputModalities: ['text','image']`，并把
  `ImageBlock` 转成 OpenAI 兼容的 `image_url` data URI；上游拒绝图片时给出中文可读错误。
- 修复 `deepseek-v4-pro-oc` 被误判为视觉模型（中转会替换成占位文本）。

### Added
- `src/vision.js`：能力判定（目录字段 > `vision.include/exclude` > 实测证据表）、图片引用收集、请求图像尺寸预算。
- `GET /orange-pro/api/status` 增加 `vision.models`。
- `test/vision.test.mjs`（15 项）。
- `docs/VISION.md`。

## 0.4.0 — 2026-10-22

### Added
- Agent 工具 `orange_pro_image`（image2.5 家族，按张计费，确认卡 + 余额预检）。
- Agent 工具 `orange_pro_video`（MiniMax H3）：MiniMax 官方 V2 协议优先
  （`/v2/video_generation`、`content[]`、`mm_file://`、`content.url`），
  探测不到时回退 new-api 原生 `/v1/h3/*`（Idempotency-Key + materials）。
- 媒体模型单独存 `state.json.mediaModels`，不混进模型选择器。
- `GET /orange-pro/api/media` 诊断端点。
- `test/media.test.mjs`（20 项）、`test/plugin-smoke.test.mjs`（12 项）。
- `docs/MEDIA.md`。

## 0.3.x

- 平台协议迁移到橙子PRO 自定义 BFF（JWT + 分组密钥 + SSE）。
- 上下文规格表、倍率/折扣展示、答复规范兼容层、答复语言解析。
- 凭据键两段式护栏与单测；reasoning_content 回传兼容。

## 0.1.0

- 首个可用版本：账号登录、模型目录、OpenAI 兼容 provider route、设置页。

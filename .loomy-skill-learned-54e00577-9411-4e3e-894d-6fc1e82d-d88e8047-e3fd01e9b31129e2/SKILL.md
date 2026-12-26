---
name: infinite-canvas-comfyui2api-h3
description: 处理或排查 Infinite-Canvas-MCP 里 comfyui2api 的 H3 工作流时使用：导入/登记南风 V17 等 H3 工作流并配置入参、加入模型清单与文生开关、接入本机模型文件，核对展开流与南风 V17 的 sigma/采样参数、修改配置字段、判断手动 sigma 是否生效、正确重启引擎保住 ComfyUI 按需拉起配置，排查 H3SLAAttention/TRT 节点报错与提交后几秒内 aborted due to timeout 的失败。
---

# comfyui2api H3 工作流（展开流 / 南风 V17）

## 导入南风 V17 UI 工作流

- UI 格式源文件在 ComfyUI 的 `user/default/workflows/南风V17.json`。引擎实际读取的是仓库目录 `comfyui2api/workflows/custom/`（不是 `~/.comfyui2api/workflows`，那里只是数据副本），新工作流按约定写成同目录下 `<名>.json`（API 图）+ `<名>.json.config.json`（字段 sidecar）。
- 转换 UI→API：取 `NanFengH3MultiReferenceGeneratorV17` 节点，按 `/object_info/NanFengH3MultiReferenceGeneratorV17` 的 required schema 顺序把 `widgets_values` 映射成 inputs；带 `control_after_generate` 的种子在 widgets 里多占一格，映射时跳过对应的 `<control>` 槽；optional schema 的键按顺序接在剩余值上。输出节点补 `nf_output`（`NanFengSaveVideoV3`，`images:["nf_v17",0]`、`audio:["nf_v17",1]`，`video/h264-mp4调色`、24fps、crf 19、yuv420p）。
- 模板里旧机器/旧版本的失效资源路径按本机当前 ComfyUI 实际枚举值替换：`模型`、`文本编码器`、LoRA 路径置 `未选择` 并关 LoRA 总开关，清掉残留的旧 `潜空间续写任务`。
- `.config.json` 的入参：参考图片 1~9（`reference_image_1` 带 `role:"input_image"`）、参考视频/音频 1~3、`prompt`（必填、`isPrompt`）、`duration`、`aspect_ratio`、`megapixels`、`steps`、`sampler`、`scheduler`、`denoise`、`model`、`text_encoder`、`video_vae`、`audio_vae`、`noise_seed`（`randomEnabled:true`）、`std_fps` 绑 `nf_output.frame_rate`、`v81ManualSigma`、`h3FullSigma`；`outputNodes:["nf_output"]`。下拉字段的 `options` 从运行中的 ComfyUI `/object_info` 取，不要手写。
- V17 要能跑通通常需两处兼容补丁：
  - `src/workflows/executor.ts`：把空的可选媒体槽保留为合法值「未选择」的分支原来只认 `NanFengH3MultiReferenceGeneratorV15`，须同时认 `NanFengH3MultiReferenceGeneratorV17`，否则空的图片2~9等必填 COMBO 会被删掉、校验失败。
  - `src/workflows/media-output.ts`：`isWorkflowMediaOutput` 要识别 `NanFengSaveVideo*`（例如放开 `/^NanFengSaveVideo/`）。
  - 补 `executor.test.ts` 用例，`npm run build:node` 重编译。编译后引擎 `/health` 会显示 `stale:true`，用 `comfyui2api/stop-engine.bat` + `start-engine.bat` 重启。
- 重启引擎要保住 ComfyUI 按需拉起配置：这台机器 `COMFYUI2API_LAUNCH_ON_DEMAND`、`COMFYUI2API_LAUNCH_COMFYUI_EXE`/`_ROOT` 等只在 User 环境变量里，普通 shell 起的进程继承不到，任务会立刻报「服务进程中未设置 COMFYUI2API_LAUNCH_COMFYUI_EXE」；也别在随会话关闭的 shell 里起引擎，会连同受管 ComfyUI 子进程一起被收掉。`start-engine.bat` 已改为调 `scripts/serve-local.ps1 -UseUserEnvironment`（独立隐藏窗口、从 User 范围重读这些变量），手工拉起也用这条。重启后核对 `/health` 的 `stale:false` 和 `/api/local-engines` 里 comfyui 的 `configured`/`onDemand`/`phase`。
- 用 `GET /api/workflows` 和 `GET /api/workflows/custom%2F<名>.json` 核对新流已入列、每个字段的 `node`/`input` 都能在 API 图中解析。
- 校验 API 图时直接拿节点 `/object_info` 的 required schema 逐项比对（缺项、BOOLEAN/数值类型、COMBO 值是否在 options 内），比等提交报错更早定位。

## 模型登记与文生入参

- 引擎模型是独立记录，不等于工作流文件。用 `POST http://127.0.0.1:8300/api/models` 创建：给 `name`、`capability:"video"`、`workflows:["custom/南风V17.json"]`、`routing` 的 `text`/`single`/`multi` 都指向该工作流；`params.text` 用于文生场景自动附加字段。
- 只有多参槽位时纯文生跑不起来（`reference_image_1` 必填且节点要求至少一张图）。做法：给 config 增加绑定节点 `文生视频`/`图生视频`/`首尾帧` 的 boolean 字段（如 `mode_t2v`/`mode_i2v`/`mode_fl2v`，默认 false），去掉 `reference_image_1` 的 `required`（保留 role），单图/多图依次落 `reference_image_1/2...`。
- **不要在模型 `params.text` 里设 `mode_t2v:true`**：画布把参考图放在 `fields` 里（不传顶层 `images`），引擎数到顶层参考图 0 张就判成 text 场景、无条件注入 `mode_t2v`，与图片冲突，V17 节点（`h3_generator.py`）会直接报「文生视频模式不能上传图片」。南风V17 的 `params` 保持为空；纯文生需求让画布显式勾 `文生视频模式`，或另建一个绑 `文生视频=true` 工作流副本的文生专用模型（清空 `params` 后无图纯文生会落到节点兜底「请至少拖入一张图片、一个视频或一段音频」）。
- 用 `/v1/videos` 的 `dry_run:true` 验路由落值：画布带图请求不应出现 `mode_t2v:true`、图片落 `reference_image_1/2...`；纯文生须显式带 `mode_t2v`。不占显卡；ComfyUI 没启动时只能验证到 dry_run，要如实说明未实跑。mock 的干跑校验与留痕见 `comfyui2api-mock-run-records` 技能。

## 本机模型文件接入

- 模板引用的模型文件本机没有时，先全盘搜同名 safetensors；与 ComfyUI 模型目录同盘时用硬链接（`os.link`）放进 `ComfyUI/models/diffusion_models/H3/`，下拉即可枚举到且不额外占几十 GB。
- 接入前核对文件大小及首尾各 16MB 的 SHA-256 与现有模型是否一致（`南风H3.safetensors` 与 `minimax_h3_fl2va_int8_convrot.safetensors` 一致，属同模型改名）。
- 改默认模型要同时改三处：API 图里 `nf_v17.inputs.模型`、config 中该字段的 `default`、字段 `options` 里补上并排序；只改一边会出现工作流默认与字段下拉不一致。覆盖项还有 `文本编码器` 等下拉，同理。

## 手动 Sigma 与采样判定

- 判断展开流有没有手动 sigma，不能只看 `H3 展开流.json` 原始 API 图：图里 `nf_sigma_custom` 是 `ManualSigmas { sigmas: "" }`，字面是空的，但运行值由同目录 `.config.json` 的字段默认值补齐。
- `comfyui2api/workflows/custom/H3 展开流.json.config.json` 里字段 `h3FullSigma` 绑定 `node: "nf_sigma_custom", input: "sigmas"`，`default` 就是南风10步序列 `1, 0.988235, 0.972973, 0.952381, 0.923077, 0.878049, 0.8, 0.631579, 0.42, 0.18, 0`，与南风 V17 工作流节点上「H3完整Sigma序列」的值相同（V17 属性 `nfh3_selected_sigma_preset` = 南风10步，对应节点包内置 `NANFENG_10_STEP_SIGMA`）。
- 运行时顺序（`comfyui2api/src/workflows/executor.ts`）：
  - `applyWorkflowFieldDefaults()` 先放入每个字段的 `default`，再合入显式传入的 values（包括 false/0/null 的覆盖），最后在提交前调用 `resolveOptionalManualSigmas()`。
  - `resolveOptionalManualSigmas()`：`sigmas` 有值就保留 `ManualSigmas` 节点，校验至少两个数、必须以 0 结尾并归一化写回；只有文本 trim 后为空时才用 `_meta.fallbackSigmaLink`（指向 `nf_scheduler`）重接下游并删掉该节点，退回 `BasicScheduler` 的 `simple`/`steps`。
- 所以正常走画布/配置提交时，展开流实际用的是手动 10 步 sigma，和南风 V17 一致；只有裸跑原始 `H3 展开流.json`、不注入字段默认值，才会落到 `nf_scheduler`（`simple`, 20 步）而与 V17 不同。回答这类对比问题时先区分「裸 JSON」和「经 comfyui2api 配置提交」两种运行态，别把前者当结论。
- `h3-local-t2va/i2va/fl2va/ref2va.json` 四个本地图里 `H3完整Sigma序列` 也是同一串，`V81一采使用手动Sigma` 为 true。
- 采样步数字段会被手动 sigma 序列覆盖：V17 的「采样步数 20」、`h3-local` 里的「采样步数 8」在开手动 sigma 时实际都按序列的 10 个区间走，不要拿 steps 字段判断实际步数。

## H3 常见失败排障

- 南风 V17 报 `'H3SLAAttention'`：节点里「启用H3 SLA」开着，`nanfeng_prompt_nodes_v17/h3_generator.py` 的 `sla_enabled` 分支会连 `H3SLAAttention`，而本机 ComfyUI 没注册这个节点。把引擎读的 `comfyui2api/workflows/custom/南风V17.json` 里「启用H3 SLA」关掉；「启用TRT视频VAE」开着会报「南风 V17 无法加载 TensorRT 运行库…关闭 TRT 视频 VAE 加速」，也一并关。已 failed 的任务不会因改工作流复活，要重新提交。
- 提交后 4~6 秒就失败报 `The operation was aborted due to timeout`（多见于 `custom/H3 展开流.json`）不是推理超时：提交前要读 ComfyUI 全量 `/object_info`（本机约 19 MB，空闲也要 ~4.4 秒），而 `comfyui2api/src/comfyui/runner-catalog.ts` 的 `loadObjectInfo(..., 2000, ...)` 只给 2 秒、`src/comfyui/prompt-client.ts` 的 `resolveExpandedH3Nodes` 用 `AbortSignal.timeout(2500)` 只给 2.5 秒；ComfyUI 一忙（加载模型/执行）必超时。先查这两处预算和缓存，用单节点 `/object_info/<name>` 很快可作对照。
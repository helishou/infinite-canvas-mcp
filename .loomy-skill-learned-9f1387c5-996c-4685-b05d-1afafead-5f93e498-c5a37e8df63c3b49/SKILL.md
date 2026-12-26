---
name: strata-model-station
description: 在本机 Strata 模型驿站（router :8080、系统托盘、launch profiles）接入或调优新模型（如 Muse Glimmer）、比较 strata 与 basalt 两引擎、排查「载入失败 / 改了参数不生效 / 托盘一直显示未载入」、分析冷启动/切换慢或 basalt pause/wake 保活（占不占显存内存、切回耗时）、排查更新后 `strata update` 读签名 feed 报 404（Control 0.1.94 走代理连接复用串主机）时使用；也用于排查 comfyui2api 本地引擎任务前后 /router/unload、/router/load 自定义交接调用没发出或没回来。包含手调 profile 写法、草稿 GGUF 完整性与 --draft 来源、托盘探测脚本的引擎识别与性能行口径、两引擎冷启动/切换耗时构成、更新命令与 Control 0.1.94 代理 404 热修。
---

# Strata 模型驿站（驿站）接入与排障

## 模型、profile 与 router 的对应

- 模型 id（托盘 / router 用的名字，如 `muse-glimmer-q4-sakura`）不等于 launch profile 名（如 `ud-q4_k_xl-128k`）。对应关系写在 `C:/Users/wxy/Strata/router/model-router.py` 的 `MODELS` 表（engine/profile/port/log/n_ctx 硬编码），profile 本体在 `C:/Users/wxy/AppData/Local/Strata/launch/<profile>.json`，引擎日志是同目录 `<profile>.engine.log`。要改哪个模型的参数，先从 `MODELS` 找到它的 profile。
- 同一份配置几处各记各的：profile 的 `args` / `args_written` / `user_args`、同目录 `<profile>.choices.json`、router 的 `MODELS`。手改 profile 时另外两处不会跟着变，别拿 choices 或 `/v1/models` 判断实际生效的参数；生效参数用控制组件自带的 python（`components/control/current/python/python.exe`，在 `components/control/current` 下）调 `muse_kind.engine_args(cfg, None, announce=False)` 核一遍。

## 手调 launch profile 的写法

- 先备份 profile（`*.json.bak-*`）。手调项同时写进 `args` 和 `user_args`，`args_written` 保持 setup 写的原值不动——`args != args_written` 会被认成手工调过的配置，更新器不会自动覆盖；否则 setup/更新重写 `args` 时手调项会丢。
- `--kv auto` 在 32GB 卡 + ctx 262144 下选的是 fp16（13 层全局 KV 约 3.3 GiB）；要腾显存给草稿就显式写 `--kv nvfp4`（约 0.9 GiB）。
- 引擎静默忽略不认识的参数（如 `--prompt-cache-spread`，日志 `ignoring unknown argument in --serve mode`），别指望它报错。
- 投机解码要显式给 `--draft <draft.gguf>`；没给时 ready 行是 `draft=0`。
- 这类 Muse Glimmer profile 没带 `--mmproj`，带图请求会被引擎 400（`started without --mmproj`）。

## 「载入失败」/改了参数不生效的两种常见原因

- router 的 `ensure_loaded` 只看当前模型是不是目标：`current == target` 直接回 `already loaded`，不重启引擎。所以改完 profile 再点载入跑的还是旧参数。判据：`C:/Users/wxy/Strata/tray/status-cache.json` 里 `last_load.detail == "already loaded"`。应用新参数走 `POST http://127.0.0.1:8080/router/unload`（body `{}`）再 `POST /router/switch {"model": "<模型id>"}`，等引擎日志出新的 ready 行。
- 托盘显示「未载入 / 载入中」而引擎其实在跑：`C:/Users/wxy/Strata/tray/status-probe.ps1` 的 `Get-EngineIds` 按 `Name='strata.exe'` 找引擎进程，而 Strata 引擎按 shape 分名（`strata.exe` / `strata-glimmer.exe` / `strata-vision.exe`），漏掉后 `engineIds` 为空，托盘状态就落回未载入（已改为 `Name LIKE 'strata%.exe'`，备份 `status-probe.ps1.bak-engineids-20261224`）。核对看 `status-cache.json` 的 `engineIds`。

## 托盘性能行（速度 / 草稿接受）

- glimmer 引擎日志格式是 `[strata] done: N tokens in N s (X tok/s)`，没有 basalt 的 `generated in … ms (… tok/s)` 和 `expert cache hit rate` 行；草稿接受率从 `http://127.0.0.1:<internal_port>/metrics` 的 `requests[0]`（`drafts_offered` / `drafts_accepted` / `decode_tok_s`）取，status-probe 已按此补上。
- `/v1/models` 与 `/metrics` 里的 `drafting: off` 读的是 profile 的 `drafting` 配置值，靠 `--draft` 开起来的也显示 off；判断有没有草稿看引擎日志 ready 行的 `draft=1(...)`。
- 改完 `status-probe.ps1` 先用 PowerShell 语法解析校验，再 kill 掉在跑的 `status-probe.ps1` 隐藏 powershell 进程，等下一轮刷新后看 `status-cache.json` 确认生效。

## 调完必做的实测

- 重载后核对引擎日志 ready 行的 `kv_global` / `kv_swa`、`ctx`、`draft=`、`bp_head`、`device bytes`，再发一次真实请求看 `/metrics` 的 `decode_tok_s`、`drafts_accepted/drafts_offered` 和 nvidia-smi 显存 / 空闲利用率。只看配置或 `/v1/models` 不能确认调优生效。

## 草稿 GGUF 的来源与完整性

- 不能复用 Basalt `.basalt` 里的草稿：那是打包进模型文件的 `dflash.*` 张量（NVFP4），basalt 的 `convert.py` 只有正向打包、没有反向导出。strata-glimmer 的 `--draft` 要独立 GGUF：`general.architecture == dflash`、`dflash.block_size == 16`、5 层、`n_embd` 等于目标模型（如 6656）、`head_dim == 128`、`conv_kernel 2`、`conv_groups 16`，带 `selector_*` 表（引擎二进制里的报错串列着这些校验条件）。Muse Glimmer Q4 profile 用的是 `D:\Strata-data\models\muse-q4\dflash-Muse-Glimmer-1.5-30B-Coder393-Assistant-Q4_K_M.gguf`。
- 「文件存在、大小对」不等于完整：分块下载残留 `.chunks.json` 时，文件可能长度齐全但其中一块（如第 174 个 8 MiB 块）全是 0。核对：扫 ≥1 MB 的全零段 + 算 sha256 对 HF 上的 LFS sha256 / ETag；只缺一块时按字节 range 补下载那一块写回原位，数量与 sha256 都对上后再删残留的 `.chunks.json`。

## 冷启动 / 切换耗时构成（2026-12-24 实测；问「为什么慢 / 怎么加快冷启动」先看这里）

- strata glimmer（`muse-glimmer-q4-sakura`）冷启动 20–27s（中位 ~23s）：三份文件共 22.3 GB（主模型 16.9 GB + 草稿 1.53 GB + mmproj 3.85 GB）顺序读约 3.5 GB/s（D: ZHITAI TiPro9000 NVMe，二次读同速说明 Windows 没缓存）→ 约 6.4s 是读取下限；其余约 14s 在引擎内部（CUDA 初始化、上传、selector 转 BF16、KV/bitplane 分配）；router 的 stop→start 空隙 1–3s 也在总时长里。
- basalt `muse-uncensored`（v0.10.0）冷启动约 35s，慢在 python/torch 进程启动（从 start 到引擎日志首行约 21–23s），权重加载本身约 8–9s（16.3 GiB NVFP4，日志 `loaded 16.3GiB 3.4s`）；保活改造时整次 `/router/load`（进程被杀后重起）实测 41.6s。
- strata-glimmer 0.1.93 没有热重载 / sleep / unload，换参数或换模型只能整个进程重启；`--elastic 0|1`、`--kv-init N` 是 KV 按需增长（VMM elastic KV），可省启动时一次性 KV 分配。不要视觉可摘 `--mmproj`（少读 3.85 GB，代价是带图请求 400）。
- basalt 0.10 在 Windows/Linux 都支持 `POST /pause {"unload": true}` 与 `POST /wake {}` / `/load`（权重按需重载）；`/sleep`+`/wake` 那套驱动级挂起是 Linux only。router start 提前填 stop→start 空隙、预读进 standby cache 这两条还只是建议，未做。
- 两引擎当日速度对比（`muse-uncensored` basalt 中位 decode 217 tok/s、草稿接受率中位 43%、2 并发槽、视觉常开；`muse-glimmer-q4-sakura` strata 中位 168 tok/s、接受率 11–25%、1 槽、prefill 长上下文 5 500–6 300 tok/s 略快）：两者还不是同一个 finetune（basalt 是 Uncensored-gptq-NVFP4，strata 是 Coder393-EfficientThink-Uncensored-Q4_K_M），日志里没有质量数据，要比较效果得同一组题面另测。

## basalt pause/wake 保活（router 已实装，2026-12-24 实测）

- 控制路由的返回值：`/pause {"unload": true}` 的 `unload` 回 `unloaded` / `not loaded` / `busy`（busy = 还有请求在排空，等 1s 重试）；pause 期间新推理和 `/load` 都回 503。`/wake {}` 的 `status` 回 `awake` / `not loaded`，409 表示换模型/卸载还在进行（重试）；刚冷启动还没 ready 的新 server 对 `/wake` 回 503，日志出现 `falling back to /load` 属预期。
- 改在 `C:/Users/wxy/Strata/router/model-router.py`（备份 `model-router.py.bak-basalt-keepalive-20261224`，README 同步一条）：`_stop_basalt_instance()` 先调 `basalt_pause()`，成功就只释放显存、保留控制 server；非 200、一直 busy 超过 25s、意外 `unload` 值都回退原来的 `taskkill /F /T`。`ensure_loaded` 发现 `served_model` 不是目标时先 `basalt_wake()`，起不来再走 `basalt_load()`。`ROUTER_BASALT_KEEPALIVE=0/false/no/off` 退回直接查杀。
- pause 期间占用实测：显存全释放（`/router/unload` 后 nvidia-smi 剩约 4.9 GiB 是桌面底噪）；内存只留约 0.47 GB（basalt.exe serve 218 MB + python server 247 MB + launcher 6 MB）——16.3 GiB 权重、KV pool 和视觉 sidecar 都在独立 engine 子进程里，unload 后子进程退出，模型不占内存；代价是 live engine state（会话等）丢弃，与 taskkill 等价。server 仍在 :8082 监听，`/v1/models` 的 status 为 `unloaded`。
- 耗时实测（14:24–14:31 真实切换）：冷启动（进程被杀）41.6s；切到 strata 18.4s / 16.4s；wake 回 basalt 29.2 / 29.0 / 27.3s，省 12–14s（~30%）。省掉的只有 python/torch 启动那 ~21s：wake 重新载入时引擎日志 `image encoder: 1.62 GiB staged in page-locked RAM` 要约 18s（冷启动只 4–5s），权重 ~3s、KV ~4s 照付，这是 basalt wake 路径自身的脾气，router 这边管不到。

## 与 comfyui2api 的显存交接调用（before `/router/unload` / after `/router/load`）

- comfyui2api 的 `local-engines.calls` 配了 before `POST http://127.0.0.1:8080/router/unload`、after `POST http://127.0.0.1:8080/router/load`，在本地引擎（tela / comfyui）任务前后让出、要回显卡。pause/wake 保活与它兼容：after 那次 `POST /router/load {}` 走 wake 路径实测 18.8s。
- 任务成功但 after 没发（router 一直 `current: None`、`local-engines.callsHandoff.state` 不是 `idle`）：先看任务事件 `task_events` 的 `custom_http_call` 是否只有 before 没有 after，再看 router.log 有没有对应的 pause / load 行。已定位的原因不在 pause/wake，而在 comfyui2api 自己：`comfyui2api/src/server/local-engines.ts` 的 `stop()` 有「刚启动不到 60s 的进程不许停」的闸（按 `slot.startedAt` 抛 409 `local_engine_starting`），任务 56s 就成功时 `requestManagedStop('tela')` 被拒，这里只写 console、没人再排 `checkSettlement`，`settlementRequested` 就挂着；若期间 comfyui2api 重启，内存里的 `settlementRequested` / `settledInstances` 清空，pending 的 after 静默丢失，而 `fireAfter` 还没开始所以 DB 里也没有 `local-engines.tela-pending-return` / after-unknown 标记（`runtime_settings` 里 `local-engines.managed-child.<driver>` 还挂着已不在的 pid 可作旁证）。所以短任务（<60s）后 router 没自动回来应优先按这条查，别先怀疑 pause/wake。
- 手动补上该发的 after：`POST http://127.0.0.1:8080/router/load {}`。已提但用户未拍板的修法：在 `requestManagedStop` 捕获 `local_engine_starting` 时按 `60_000 - (Date.now() - slot.startedAt)` 排一次性 `setTimeout(() => checkSettlement(), …)`（dispose 时清掉），改完跑 `custom-calls-ordering` 等测试。

## 更新流程与 Control 0.1.94 代理 404

- 托盘点更新实际执行 `strata update --yes --stop-model --start-again`（日志 `C:/Users/wxy/Strata/tray/update-run.log`、手动跑的 `manual-update-*.log`），状态与历史在 `C:/Users/wxy/AppData/Local/Strata/components/.updates/state.json`（`engine.active`/`previous`、`control.previous`、`history`）。更新前会卸载模型，结束后不会自动载回，需要时手动把模型载起。
- 2026-12-25 实测的回归：Control 0.1.93→0.1.94 已装好并交接，但接着更新引擎读签名 feed 报 `the update server answered 404 for …/strata-feed.json`、exit=6，引擎还停在 0.1.93。根因在 0.1.94 新加的连接复用 `strata_control/netpolicy.py` 的 `_ReuseMixin.do_open`：连接池只拿 `req.host` 当 key，走代理（127.0.0.1:7897）时所有目标的 `req.host` 都是代理地址，给 github.com 建的隧道被拿去请求 release-assets.githubusercontent.com 的资源 → 404/301。判据：`NO_PROXY=*` 直连读 feed 正常、0.1.93 走代理也正常，只有 0.1.94 走代理失败。
- 修法：热修 `C:/Users/wxy/AppData/Local/Strata/components/control/0.1.94/strata_control/netpolicy.py`，池 key 改成 `隧道目标@代理`（备份 `netpolicy.py.bak-20261225-reuse-pool`），再用托盘同一条命令重跑更新，`strata update --check` 能读 feed 即恢复。Control 升版本会覆盖这个热修，同样的 404 再出现先看这份补丁还在不在（同一条坑也记在 `C:/Users/wxy/Strata/router/README.md` 的已知坑）。
- `control/current`、`engine/current` junction 由 router 启动时按 active 版本重指（`model-router.py` 的 `sync_control_link` 等），升完 Control/引擎而 router 还没重启时可能仍指旧版本，需要时手动重指或用重启让它同步。

## 驿站已知的结构性弱点（下次说「优化驿站」时先看）

- 配置三份信息源（profile / choices.json / router MODELS）互不校验；router 不比较 profile 是否变过；托盘探测靠猜引擎 exe 名和猜日志正则，换 shape 或升级引擎（`components/` 换版本）就会失灵；载入前没有权重 + KV + 草稿的显存预算检查，靠人写 `--kv`。改这些之前先确认用户是否已拍板，上一轮的优化方案尚未经用户确认。
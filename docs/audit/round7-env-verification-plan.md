# Round 7 R7-08 — 真实环境验证计划（GPU / IME / 读屏 / Safari / Firefox / 真机）

日期：2026-12-17（Round7）。基线：`origin/main=e0afd83`。

## 0. 当前状态（必须如实使用）

**以下项目在本轮均未执行真实验证，状态 = `not_verified`；不得用 headless Chromium / viewport emulation / CDP composition / DOM 快照替代真实环境并写成 PASS。**

| 项目 | 当前已有 | 真实环境状态 | 缺口/原因 |
|---|---|---|---|
| 真实 GPU | Round6/7 性能脚本为 Edge headless + `--disable-gpu` + SwiftShader，JSON 自报 `rendering:"software"` / `gpu_verified:false` | **not_verified** | 当前无带物理 GPU 的 Windows 桌面会话；`--disable-gpu` 关闭硬件渲染 |
| 中文 IME | `scripts/frontend_jobs_ime_round7.mjs` 用 CDP `Input.imeSetComposition` 产生真实浏览器 composition 事件（headless Edge） | **not_verified**（仅 CDP/events 代理已测） | 无真实系统输入法（Microsoft Pinyin / macOS 拼音）候选窗、按键 229、候选 Enter/Escape 人为操作证据；CDP 合成不能等同真 IME |
| 屏幕阅读器 | DOM ARIA/键盘单元与 E2E（无 AT） | **not_verified** | 无 NVDA / VoiceOver / TalkBack 运行时与朗读输出记录 |
| Safari | Playwright Chromium only | **not_verified** | 无 macOS / 真 Safari 环境；未跑 WebKit |
| Firefox | Playwright Chromium only | **not_verified** | 未安装/未跑 Firefox；无 cross-browser 结果 |
| 真实 Android/iOS 触屏 | 390×844 viewport + mouse/keyboard（headless） | **not_verified** | 无真机/触屏输入；R7-07 已明确 viewport emulation 不是真机通过 |

相关证据：`docs/audit/frontend-perf-round6-*`、`docs/audit/frontend-perf-round7-*`、`docs/audit/frontend-jobs-inp-round7-*`、`docs/audit/frontend-jobs-ime-round7-*.json`（CDP 代理）中环境/limitations 字段；`docs/audit/round7-warnings-disposition.*` 记录了当前验证边界。

## 1. 真实 GPU 验证（Windows 物理 GPU）

**目标**：证明 Job B INP、Runs scroll/INP、内存与滚动帧指标在真实硬件合成路径下成立，而不是 SwiftShader 软件渲染结果。

### 设备/前置

- Windows 10/11 物理机或直通 GPU VM，至少一块真实 GPU（NVIDIA/AMD/Intel），已装厂商驱动；显示器可交互；无 RDP/虚拟显示降级。
- Edge/Chrome 版本、OS build、GPU 型号/驱动版本固定并记录；关闭省电/后台节流；固定 1440×900 与 390×844 的 DPR=1（移动视口仍为 emulation，需另见 §6）。
- 检查：
  - PowerShell `Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,AdapterRAM`；
  - 浏览器 `chrome://gpu` 截图，`Graphics Feature Status` 的 Canvas/WebGL/Compositing 应为 Hardware accelerated；`WebGL` debug renderer 字符串（`WEBGL_debug_renderer_info`）不得是 `SwiftShader`/`llvmpipe`。

### 执行步骤

1. 用 Round7 最终 build + 新 dist 的独立 staging 服务（端口独立）；先跑功能 smoke（`frontend_behavior` 子集/`frontend_jobs_virtual_round5 --skip-real` 等）确认页面可加载。
2. 复制一份性能 harness 到 `data/_testtmp/gpu-harness/`（不修改冻结 scripts），仅把 Playwright launch 改为：
   - `headless: false`（或 `--headless=new` 允许 GPU 时记录实际），**移除 `--disable-gpu`**；
   - 显式 `--use-angle=d3d11` / `--enable-gpu-rasterization` / `--ignore-gpu-blocklist`（按驱动验证）；记录全部 launch args。
3. 同样本量运行（与软件渲染同 counts/n/warmup）：
   - `frontend_jobs_inp_round7.mjs --phase=after --n=20 --warmup=1`（五类交互独立 INP；保留 EventTiming 原始 samples/trace）；
   - `frontend_perf_round7_runs.mjs --phase=after`（desktop/mobile loaded/flow/rapid reverse）；
   - `frontend_runs_inp_round7.mjs --phase=after --runs=20`；
   - `frontend_runs_pipeline_round7.mjs --phase=after --combos=...`（按时间窗口；至少 5000:50/10000:50/25000:50 代表）。
4. 每轮记录：`gpu_verified:true`、GPU renderer 字符串、驱动版本、浏览器版本、dist sha、source head、trace 文件、samples、失败/异常样本全部保留；与软件渲染结果分表，不得混成一个中位数。

### 通过判据

- 环境检查确认硬件合成（renderer 不含 SwiftShader/llvmpipe；`chrome://gpu` 关键项 Hardware accelerated）。
- Round7 既定 INP 判据（Jobs 5 类 median ≤200ms、P95 ≤500ms、LongTask max ≤200ms、每类 n_valid≥20；Runs 同阈值）在真实 GPU 上复测通过；若不通过，如实报告并保留失败样本，不得改阈值/降数据量。
- 未满足以上任一项 → 标 `not_verified`/`FAILED_GPU`，不写 PASS。

**当前状态**：not_verified（无物理 GPU 会话；现有脚本强制 `--disable-gpu`、`rendering:software`）。

## 2. 中文 IME 真实输入法验证

**目标**：在真实系统输入法下验证 R7-01：composition 期间不向父级发应用查询/不误触发 Enter/Escape，compositionend 最终文本只应用一次，普通 Enter/Escape/clear/URL 回填/reset 保持。

### 设备/前置

- Windows + 微软拼音（或 macOS + 简体拼音）中文输入法，候选窗可见；真实键盘人工操作（或可回放的 OS 级输入设备录制）；记录 IME 名称/版本、OS、浏览器。
- 先用 `node scripts/frontend_jobs_ime_round7.mjs --base=<staging> --phase=after ...` 跑 CDP composition 代理作为补充（不是真 IME 结论）。

### 手工步骤（每步记录 network/console/UI 值/截图或录屏）

1. 打开 `/jobs`，聚焦搜索框，切换中文输入法；输入拼音 `zhe`（不选候选）：观察输入框显示拼音，**不得**出现新 `/api/jobs/groups?...keyword=` 请求，列表/URL 不变。
2. 按 Enter 选候选（或 Space 选词）：确认候选被提交，不得提前应用中间态或触发应用层 commit/清空；继续输入第二个词 `xin`，重复观察。
3. 组合态按 Escape 取消候选：只取消输入法候选，**不得清空搜索框**、不得触发 clear/重置。
4. 选定候选后（compositionend）等待 ≥240ms：仅发 1 次最终 keyword 请求；确认中间态没有请求、最终文本只应用一次。
5. compositionend 后普通 Enter：触发一次 commit/搜索（与既有行为一致）；普通 Escape/clear 按钮/外链 URL 回填/reset：保持原语义。
6. 记录 `compositionstart/compositionend` 计数、requests 列表、input/values、URL、截图/录屏；与 `frontend_jobs_ime_round7.mjs` CDP 代理结果并列但分开标注。

### 通过判据

- 以上 1–6 全通过且有真实 IME 录屏/操作记录；不能只用 `setValue()`/CDP `imeSetComposition` 代替。
- 任一不满足 → 记录真实失败与现场；未做 → `not_verified`。

**当前状态**：CDP composition 代理已实现/可跑（见 `frontend-jobs-ime-round7-*`），但**真实系统 IME 未验证**；不得写 IME 真实 PASS。

## 3. 屏幕阅读器（NVDA / VoiceOver / TalkBack）

**目标**：确认虚拟列表与关键流程对辅助技术可理解、可操作，不因虚拟窗口回收丢失关键语义。

### 设备/前置

- Windows + NVDA（最新稳定版，Chrome/Edge）或 macOS + VoiceOver（Safari/Chrome）或 Android + TalkBack；记录 AT/浏览器/OS 版本、语音速率（默认即可）。

### 手工脚本（至少）

1. `/jobs` 首屏：Tab/读屏确认标题、列表角色/label、虚拟行 `aria-posinset/aria-setsize/aria-level` 读出合理；不把 spacer 读成条目。
2. Jobs 滚动/加载更多/筛选/搜索：读屏宣布 loading/结果数量/错误状态；筛选后光标/焦点不丢到 body；详情/编辑 modal：dialog role/aria-modal/aria-label、焦点进入/圈闭、Esc 返回后焦点回触发元素。
3. Runs：日期分组、表格 row 展开/收起可读；详情面板/关闭后焦点归位；虚拟滚动不能造成读屏重复/遗漏关键操作。
4. 表单/JobForm：标签、错误摘要/字段错误可读；确认/离开对话框可操作。
5. 记录：AT 名称/版本、逐步朗读文本（可打字记录/录屏）、问题、截图；由另一人复核。

### 通过判据

- 无阻断问题（关键操作和状态无法朗读/键盘不可达）；发现的问题有严重度/owner；未做 = `not_verified`。

**当前状态**：not_verified（无 AT 运行记录；仅 DOM/ARIA 代码级检查）。

## 4. Safari 与 Firefox 验证

### 设备/前置

- macOS（真实 Safari / Playwright WebKit）与 Windows/macOS Firefox（最新稳定版）；记录版本/OS；禁用扩展/隐私模式异常。

### 步骤

1. 用最终 Round7 build + staging 后端，在 Safari、Firefox 各打开 `/jobs`、`/runs`：
   - Jobs 虚拟滚动（加载更多、搜索中文/英文、状态/排序/重置、滚到底、编辑 modal、target picker、键盘 Tab/Arrow/End/Home、焦点回归）；
   - Runs 虚拟滚动/日期分组/展开详情/搜索/状态/日期重置/键盘/焦点；
   - 关键 overlays：new/edit modal、target picker、run/history detail、SQL editor、delete menu/confirm、DataHealth editor（可照 capture 18 项逐项跑，需适配浏览器启动；当前脚本默认 Edge/Chromium）。
2. 记录：browser/version、console/page errors、失败 overlay/截图、视觉差异；与 Chromium 基线对比，不把 Chromium PASS 当 Safari/Firefox PASS。
3. 若可用 Playwright：在 `data/_testtmp/` 的自建 wrapper 中按项目安装 WebKit/Firefox（`npx playwright install webkit firefox`）并对同一 staging 运行脚本；记录 `navigator.userAgent`/engine，不更改正式 scripts。

### 通过判据

- 核心 Jobs/Runs 流程与关键 overlay 在两种浏览器无阻断错误，截图/行为记录齐全；不支持或未跑 → `not_verified` 并列出缺口。

**当前状态**：not_verified（仅 Chromium headless；当前 CI/脚本默认 Edge/Chromium，无 Safari/Firefox 执行）。

## 5. 真实移动设备触屏（与 R7-07 关联）

- 设备：真实 Android 中端机（Chrome）与 iPhone（Safari）各 ≥1；记录型号/OS/浏览器/网络（Wi-Fi/4G）。
- 手工/设备录制：Jobs 首屏、加载更多、搜索（含中文输入法）、状态筛选、滚到底、编辑/删除菜单；Runs 1000 行首屏、快速滚动、加载更多、展开/收起、筛选/重置、返回顶部；记录 LongTask/INP（如设备 DevTools/Web 性能）与肉眼掉帧/空白/触控目标尺寸。
- 通过判据：核心流程无阻断、关键 INP 目标达成且样本记录；viewport emulation/headless 不得写成真机通过。
- 当前状态：not_verified（仅 390×844 viewport + mouse/keyboard headless）。

## 6. 执行顺序与证据归档（建议 Round8 / 可并行）

1. 先补齐可用设备/凭据与 staging（见 `round7-staging-backend-assessment.md`）；
2. 真实 GPU（Windows 物理机）→ 真实 IME（同一 Windows）→ 读屏 NVDA（同机）可串行；Safari 需 macOS；Firefox/Android/iOS 可并行；
3. 每项产出独立 JSON/MD/截图/录屏，命名 `docs/audit/round7-env-<gpu|ime|screenreader|safari|firefox|touch>-*.{json,md,png}`；**不覆盖**本轮 headless 性能/IME 证据；
4. 更新 Round7/最终报告：未执行项目继续 `not_verified`，并给出 owner/下一次窗口；不得为了放行改写成 PASS。

## 7. 本轮未验证（最终报告必须照抄/引用）

- 真实 GPU 渲染（当前 headless SwiftShader；`gpu_verified:false`）。
- 真实中文系统输入法（仅 CDP composition 代理；真实 IME 候选/键盘未测）。
- NVDA/VoiceOver/TalkBack 等屏幕阅读器。
- Safari、Firefox、Playwright WebKit/Firefox。
- 真实 Android/iOS 触屏与移动网络；真实 RUM/生产 P95。

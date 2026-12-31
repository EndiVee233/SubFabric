# SubFabric 项目文档（唯一技术文档）

本文件合并了原先散落在仓库各处的开发文档，是**结构、流程、约定与设计结论的唯一权威入口**。
用户向介绍见 [README.md](../README.md)；长期工作规则见 [AGENTS.md](../AGENTS.md)。

> 历史材料（三轮代码审查、两次 STATUS 快照、卡拉OK 调研、双引擎实测）已压缩为本文的
> [历史文档索引](#13-历史文档索引)，历史正文可在 git 历史中找回；保留的旧入口不再承担现行约定。
> 本文 SEA/Inno 构建、安装与验证记录均属于旧链路；当前 Electron/NSIS 快照见 §1–§4、§6、§9。

---

## 1. 快速开始

- **当前源码**为 `beta 1.6.0.10`，Windows 文件版本为 `1.6.0.10`，npm 版本为 `1.6.0-beta.10`。
  Windows x64 使用 Electron + NSIS，安装包名为 `SubFabric-1.6.0.10-setup.exe`。打包方法见 §6。
  旧 SEA/Inno 链路（`build_exe.py` / `build/installer/SubFabric.iss`）、`main.py` 与 `启动SubFabric(无窗口).vbs` 已于仓库大扫除中移除；历史 `PROJECT_MAP.md` 归档于 `docs/archive/PROJECT_MAP.md`。
- **数据位置**在程序目录。覆盖安装前保留 `asr/`、`projects/`、`videos/` 和 `.profile/`。
  静默卸载默认保留数据，交互式卸载可分别选择模型与运行时、项目与视频、配置。
- **源码构建**（在仓库根目录执行）：`npm --prefix desktop ci` →
  `node editor/scripts/fetch-vendor.js` → `npm --prefix desktop run dist:win`。
  仅运行桌面开发入口时也须先 `npm --prefix desktop run stage`，再 `npm --prefix desktop start`；
  `start` 不会自动 staging，源码或 vendor 改动后须重新 stage。
- 渲染依赖（新克隆必做一次，约 18MB，不入库）：`node editor/scripts/fetch-vendor.js`。
  缺 `editor/vendor/` 时字幕列表与时间轴正常，但视频区不显示字幕、样式面板也没有「ASS 渲染就绪」
  —— 原因是 libass worker 起不来。安装版已含这四个 vendor 文件，不需要这一步。
- **依赖边界**：只有 `desktop/package.json` 是独立 npm 子包，Electron `45.1.0` / electron-builder
  `26.18.0` 已由 npm 确认；根目录不建 `package.json`，保持 Node 22 同步 `require(esm)` 的模块推断、
  后端零 npm 依赖与 `server.js` 单文件、原生 ESM 前端无构建步骤。随包真实 Node 22.12+
  （当前构建运行时 `22.22.2`）执行后端，不借 Electron 内嵌 Node；安装用户无需自行安装 Node/Python，
  Python 运行时与模型仍按需下载，Python 源码依赖见 `asr/requirements.txt`。
- **桌面端口与数据**：默认固定 `8325`，使 Electron `localStorage` 保持同一本源；
  `SUBFABRIC_DESKTOP_PORT` 可覆盖，测试可设 `0` 申请临时端口。后台经 fork IPC 报告实际 port/pid/version
  就绪，不连接或接管未知占用进程。**数据目录就是程序目录**（打包后取 `path.dirname(app.getPath('exe'))`，
  开发运行取 `build/electron-dev-data`，测试可用 `SUBFABRIC_DESKTOP_DATA` 覆盖）：代码、`projects/`、
  `videos/`、`asr/settings.json`、模型与日志都在这里，Chromium 配置经 `app.setPath('userData')`
  重定向到同目录的 `.profile/`，不再写入用户文件夹的 `workspace/`。安装目录必须可写，
  不可写或旧数据校验迁移失败时启动即报错退出，不改放到 AppData，也不以空状态继续。
  `desktop/migration.cjs` 负责首个 Electron AppData 数据回迁与旧 SEA/Edge 浏览器偏好继承，详见 §3–§4。
- **托盘与退出**：Electron 自己创建右下角托盘图标（打包后 `resources/tray.ico`，开发用 `desktop/assets/logo.ico`），
  Windows 启动时注册与 `desktop/package.json` 一致的 `AppUserModelId`（`com.endivee233.subfabric`），
  菜单为「打开界面 / 打开数据目录 / 完全退出」。点窗口关闭只隐藏到托盘并暂停播放，首次通过
  `Notification`（有开始菜单快捷方式时）或带图标的 `tray.displayBalloon` 弹出「SubFabric 仍在运行」通知；
  窗口最小化/隐藏时同样暂停编辑器与协作页播放。只有托盘「完全退出」、菜单「完全退出」或系统关机才走保存 → 停后端 → 退出。托盘创建失败时退回关窗即退出。
- **浏览器源码入口（保留）**：`node editor/server.js --no-tray`，打开 <http://127.0.0.1:8321/>
  （`/` 与 `/index.html` 均 302 到 `/editor/studio.html`）。`--no-tray` 等价 `SUBFABRIC_TRAY=0`；
  需要旧托盘时直接 `node editor/server.js`。端口优先级为 `--port NNNN` > `PORT` > 默认 `8321`。
  此入口会在源码 root 创建 `logs/`、`projects/`、`asr/settings.json`；手工验收用一次性工作副本
  并确认端口空闲，正常测试不要直接启动源码服务。
- **SEA 启动链路**：启动器默认 `8321`，显式 `PORT` 环境变量可与后端共用其它有效端口；`启动SubFabric(无窗口).vbs` 在 `8321–8324` 找空闲端口、
  就绪后开浏览器。脚本保留，不是当前 Electron/NSIS 安装入口。

## 2. 目录地图

- 桌面画面识字由 scene-ai.js 与 asr/scene_ai.py 实现。独立环境用 uv venv cache/scene-ai --python 3.12 创建，uv pip install --python cache/scene-ai/Scripts/python.exe rapidocr-onnxruntime==1.4.4 onnxruntime==1.32.0 numpy==2.2.6 opencv-python==4.12.0.88 安装。可改用 SUBFABRIC_SCENE_AI_PYTHON。将 [LaMa FP32](https://huggingface.co/Carve/LaMa-ONNX/blob/main/lama_fp32.onnx) 保存为该环境根目录的 lama.onnx，SHA-256 为 1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6。模型与环境不随源码分发。

- 场景翻译由 editor/js/scene-editor.js、scene-plane.js、editor/css/scene.css 和 asr/scene_plane.py 实现。独立 Python 环境可用「uv venv cache/scene-python --python 3.12」和「uv pip install --python cache/scene-python/Scripts/python.exe opencv-python-headless」配置，或指定 SUBFABRIC_SCENE_PYTHON。未配置时尝试 ASR 解释器。

- `editor/hdr-ai.js` 管理 HDRTVNet++ 模型、查找表与子进程，`asr/hdrtvnet.py` 通过 OpenVINO 或 ONNX Runtime CUDA 推理。可选模块 `asr/hdrtvnet_cuda.py` 复用校验后的动态模型，通过 PyTorch CUDA 分块或逐帧构建 LUT。
- `editor/js/hdr-studio.js` 为 HDR 全窗口工作区，`hdr-monitor.js` 解码监看采样，`hdr-curve.js` 供桌面 Node 和渲染器共用亮度曲线。
- `editor/hdr-export.js` 负责桌面 HDR 参数、场景分析、PQ 查找表、临时 ASS 颜色和成片色彩校验。

- `HarmonyOS/` 为独立 ArkTS 工程，入口见 [HarmonyOS/README.md](../HarmonyOS/README.md)，不参与桌面打包。
- `android/`：Android 移植（当前 0.15.0，Vulkan ASR 的 GPU 验证未通过）。`NativeStudio` 提供原生 View 界面，`NativeMotion` 实现原生 UWP 动效与局部 Reveal，
  `android-native.js` 传输控件描述并复用共享文档控制器；`android-workspace.js` 集中管理精简工作流、页面顺序与折叠范围；`stage.mjs` 复制共享编辑器的浏览器模块、
  Windows 样式和 libass 资源；`assets/studio/` 为平台接口与触屏布局，`StudioStore/StudioPack/AudioTools`
  分别负责私有稿件、兼容项目 ZIP、原生解码与真实波形。`LlmStore/LlmClient` 负责 Keystore 凭据和原生 HTTP，
  `android-translate.js` 负责共享翻译协议与批次，`translation-doc.mjs` 保留原文事件写回译文。
  `VideoExport/ExportService/GalleryVideo/SafDirectory` 负责独立进程编码、前台服务与相册/目录发布；`android-video.js` 接原导出 API。
  `DownloadManager/DownloadService/DownloadRuntime` 在独立进程管理下载、固定版本 Python 运行时与媒体发布；
  `download.py` 复用 `asr/fetch` 选择器，`android-download.js` 接下载设置、任务与关联稿件。
  `android-assist.js` 负责术语/语义规划与预览身份，`glossary-doc.mjs` 只替换目标轨可见文字；
  `stage.mjs` 派生桌面术语表合并和重分句规划纯函数。
  `native/` 与 `build-native.ps1` 固定 CrispASR/ggml 源码、严格 Vulkan 补丁和两种 ABI 的 JNI 构建；
  `VulkanModels/VulkanAsr/AsrManager` 负责独立模型资产、GPU 探测/数值自检和前台任务，
  `android-realign.js/alignment-doc.mjs` 接逐句/全片对齐预览与受保护的 SRT→ASS 写回。
  `android-follow.js` 负责 Android 列表宽度/手机断点的高度缓存失效、可见区域偏上跟随与末行滚动留白。
  `android-mobile.js` 提供工作页底部导航、编辑器导出二级菜单与设置工具区；`android-touch.js` 将 Android 触控
  转接到原时间轴创建/框选/编辑处理器，复用原右键菜单。Android staging 移除主播更新组件和轮询；
  `project.js` 的平台刷新钩子让同一稿件页中新建/导入立即显示。`AppStorage` 负责应用存储清单和受限缓存回收；
  `StudioStore` 提供真实的主页操作统计。`build.ps1` 用 SDK 直接构建 APK，无前端打包器。
  `MediaResponse` 负责原媒体与 WAV 的 WebView 范围流，避免重复 seek 和重复长度头。
  `MediaPicker` 统一 WebView 视频文件框和原生关联媒体的相册/文件来源菜单及单选/多选结果。
  `AsrManager/AsrService` 管理独立识别进程与固定模型，`android-asr.js` 接原初稿/区间识别入口，
  `asr-doc.mjs` 用共享 ASS/karaoke 构造文档。`android-dialogs.css/js` 只适配手机弹窗及调用原取消处理器。
  `.tools/`、`out/`、模型、字体缓存和用户稿件不入库。

| 路径 | 职责 |
| --- | --- |
| `desktop/` | 独立 npm 子包（`package.json` / 锁文件）：`main.cjs` 管理隔离窗口与关闭，`backend.cjs` 管理真实 Node 的 fork/IPC 生命周期，`security.cjs` 校验 payload/路径/导航，`migration.cjs` 只补缺继承旧版文件与浏览器状态，`installer.nsh` 复用旧安装目录，`stage.mjs` 生成白名单源码、vendor 与 Node manifest；当前 NSIS 构建入口 |
| `desktop/update.cjs` | Windows 安装版自动更新：筛选 GitHub Release、下载与复核 SHA-256，维护自动检查开关和下载状态 |
| `desktop/bilibili-login.cjs` | 在 Electron 独立会话中打开 bilibili 官方登录页，递交该会话的登录态并在结束时清理会话 |
| `editor/server.js` | 后端全部逻辑的单一文件：安全守卫、薄分发器 + 9 段路由（含 Agent 模式快捷接口）、项目系统、下载/prepare/ASR/翻译流水线、识别并发队列、退出；浏览器入口保留旧托盘，Electron 模式通过 IPC 报告就绪、转接 Windows 更新状态与指令 |
| `editor/agent-cli.js` | 零依赖 Agent 模式 CLI（protocol 2）：自动发现数据目录 `.agent-session.json`，除暂停/导出/回填初稿外，支持字幕读取搜索、质量体检、原子编辑（含 dryRun/乐观锁/自动备份/`--audit`）、快照恢复、备注读写、术语表读取与多模态音视频片段抽取（离线可直接校对修改字幕与备注） |
| `editor/agent-edit.js` | Agent 模式字幕校对/修改/精翻纯逻辑模块（无 DOM/网络，复用 `AssDoc`/`karaoke.js`/`srt.js`/`repair-words.js`/`glued-words.js`，供 `server.js`、`agent-cli.js` 与 `agent-mcp.js` 共用） |
| `editor/agent-mcp.js` | 零依赖 stdio MCP Server（JSON-RPC 2.0，v2.1.0，26 个工具）：支持在线自动重连、离线项目读写、`subfabric_continue`/`batch_status`/`preflight`/`redact`/`unredact`/`resume_plan`/`wait`/`terms`/`diff`/`op_log`/`export_final`、`subfabric_media` 多帧抽帧 |
| `editor/net-proxy.js` | 零依赖本机代理探测（配置/环境变量/Windows 系统代理）、HTTP/HTTPS/SOCKS5 流式请求与 HuggingFace 测速切国内镜像站模块，供 `server.js` 与 `ffmpeg-tool.js` 共用 |
| `editor/js/ass-work.js` | 长稿件的 ASS 解析与预览排版，使用可取消的同源模块 Worker |
| `editor/js/subtitle-position.js` | 单句 ASS 坐标、双语联动、位置预览与应用 |
| `editor/preview.html`、`editor/js/display-layout.js` | 桌面只读预览页、单屏纵向布局和双屏画面同步，显示器、编辑屏工作区和全屏恢复由 `desktop/main.cjs` 管理 |
| `editor/studio.html` | 主编辑器入口，由 `tools/templates/studio.html` 经 `node tools/generate-studio.mjs` 逐字节生成 |
| `editor/css/`、`editor/js/`、`editor/lang/`、`editor/themes/`、`editor/assets/`、`editor/vendor/` | 样式、前端 ESM 模块（含 `welcome-model.js` 首次启动可见性逻辑、`workload.js` 分段工作量纯计算及 `workload-panel.js` 稿件详情卡片和图表）、`zh-CN.json` 文案、主题包 JSON、Logo、libass 资源（vendor 不入库） |
| `editor/js/project.js`、`editor/js/studio.js`、`editor/js/storage.js` | 桌面设置表单、硬件后端选择、保存及返回路由、设置搜索和方案分页、存储扫描与清理 |
| `editor/js/effect-schemes.js`、`editor/js/subtitle-scheme-preview.js`、`editor/js/postprocess.js` | 桌面字幕方案管理与选择、示例视频的 libass 预览、稿件快照归一化、ASS 后处理与累计高亮展示片回读 |
| `editor/collab-session.js` | 联机编辑会话核心，维护条目映射、版本、租约、回执和每位成员的撤销历史。持久化由主机项目服务提供。 |
| `editor/collab-loopback.js`、`editor/collab-discovery.js`、`editor/collab.html` | 独立协作 HTTP/SSE、局域网发现、加入审批、成员区段、在线和本地媒体共享与校对页。 |
| `editor/*.js`（顶层） | 后端 CJS 辅助模块：`cast.js`、`llm-text.js`、`reseg.js`、`k-line.js`、`fonts.js`、`secret-store.js`、`asr-chunks.js`（长音频分片、跨片去重和初稿语义队列）、`audio-slice.js`、`bcut-asr.js`、`capcut-asr.js`、`faster-whisper.js`（Whisper large-v2 参数/JSON 适配与 MDX 重试）、`crispasr.js`（CrispASR `-ojf` 逐词解析与 Parakeet 粘连词还原）、`glossary-repair.js`（术语表拼写修复，所有 ASR 共用）、`hardsub.js`（视频导出，见 §11）、`ffmpeg-tool.js`（ffmpeg 定位与自动下载）、
`asr-params.js`（Faster-Whisper / CrispASR 的参数 schema；Parakeet CUDA / whisper.cpp / VibeVoice 的旧 schema 保留但模型已停用），以及 fork 并入的 `align.js`、`asr-service.js`、`ass-group.js`、`danmaku.js`、`hotwords.js`、`mt-local.js`、`project-pack.js`、`realign-batch.js`（全片重校对的批量分段）、`reflect.js`、`region.js`、`region-merge.js`、`repair-words.js`、`srt-ass.js`（SRT→逐词 ASS 的纯逻辑）、`speech-gap.js` |
| `editor/scripts/` | `fetch-vendor.js`（拉 libass）、`7z.exe`（7-Zip standalone，解 Faster-Whisper-XXL 的 .7z 运行时）与 `7z-README.txt`；`sea-launcher.cjs`、`tray.ps1`、图标生成脚本保留为旧 SEA/托盘链路，不进入 Electron payload |
| `asr/` | Python 侧能力：`asr.py`、`asr_dual.py`、`asr_npu.py`、`asr_perf.py`、`vibevoice.py`、`diarize.py`、`qwen_asr.py`、`qwen_align.py`、`whisperx_asr.py`（WhisperX 转写/逐词对齐及运行时探针）、`whisper_npu.py`（OpenVINO Whisper NPU 转写与运行时探针）、`multitalker.py`、`mt_nllb.py`、`confidence.py`、`common.py`（分句/能量计算及 worker 父进程看护共用）；`asr/faster-whisper-xxl/`、`asr/runtime-whisperx/`、`asr/runtime-whisper-npu/` 为按需安装的运行时（不入库），`asr/settings.json` 为含密文本机设置（不入库） |
| `asr/fetch/` | Bilibili / YouTube 下载内核、独立音轨下载与在线播放轨道解析（见 §8） |
| `tests/` | Node/Python 测试与统一入口 `tests/run-all.mjs`；`tests/jsmod/` 是前端自动同步镜像（入库）；`electron-desktop-test.mjs` 检查 payload、旧版数据/路径/浏览器偏好迁移、路径与窗口安全边界，`electron-backend-smoke.mjs` 检查随包 Node、接口、重启保留数据与断线退出 |
| `tools/` | 探针与验收脚本：`build-install.mjs`（旧链路事务构建入口）、`generate-studio.mjs`、`studio-install.mjs`、`repair15-regression.mjs`；Electron 安装构建改走 `desktop/` |
| `tools/templates/studio.html` | Studio 入口的唯一上游模板，改界面先改模板再生成 |
| `docs/prototypes/` | 与生产隔离的无构建原型：`adaptive-selection/`、`cue-card-redesign/`、`material-you-shapes/`、`subtitle-editor/`、`uwp-controls/`、`uwp-page-motion/`、`uwp-tiles/`、`welcome-flow/`、`wide-desktop/` |
| `desktop/assets/` | Electron 窗口/托盘/安装包图标（`logo.ico`、`logo.png`）；打包输出目录 `build/` 已完全移出仓库 |
| `docs/` | 本文件 + `ui-integration-baseline.json`、`repair15-baseline.json` 等被测试读取的数据文件 |
| `android/tests/` | 29 个 Android WSA/真机验证脚本（从 `android/` 顶层归拢） |
| `eslint.config.js` | ESLint 9 flat config，仅开发/CI 期使用，不是运行时依赖 |

## 3. 后端与数据流

- POST /api/projects/:id/scenes/scan 按 start、end、step 秒和归一化 region 扫描项目视频，按相邻样本的文字及位置关联，返回候选和四角。POST .../scenes/erase 接收最多 100 个 at、q 参考框，本机 LaMa 生成无字 PNG。两者逐行返回进度和结果，断连取消，五分钟无输出超时。

- GET/POST /api/projects/:id/scenes 在项目目录保存带 revision 的 scenes.json（归一化四角、时间、样式、PNG 底图与合成纹理），上限 24 MiB。POST .../scenes/track 从登记视频按参考帧双向光流跟踪，最多 120 秒，断连取消。SDR 双语压制 burnScenes 在字幕前合成按源平均帧率采样的透明图层，软件解码并沿用所选编码器。中间 PNG 限 18000 帧、2 GiB，任务结束随临时目录清理。生肉、HDR 和独立字幕不含场景。

- HDR 能力返回 `aiAvailable` 文件检测结果。动态模型自动选择时优先尝试 CUDA，初始化失败时改用 OpenVINO。显式选择 CUDA 时检查实际执行提供程序，失败即报错。动态模式由 FFmpeg 解码为 GBR 16 位平面，经 Python 逐帧推理，再交给 FFmpeg 限峰、烧字幕并复用原音轨。取消或编码器退出时结束上游进程。`aiAccelerated` 是可选 CUDA 策略的文件检测结果，自定义解释器由运行时确认依赖。解码和推理均成功后才向编码器发送 EOF。工作进程复用 GBR16 帧缓冲，标准推理额外复用 RGB 输入及单平面量化缓冲。
- **CrispASR（Parakeet）词粘连修复（2026-12-27，已完成且已验证：单测 + 真实 Parakeet Vulkan 音频）**：Parakeet TDT 0.6B v2 的 1024-token SentencePiece 词表对数字（0–9）与部分词头（`es` / `vers` / `Z` 等）无带前导空格版本，识别时会吐出独立纯空格 token `" "` 再接后续子词；CrispASR 0.8.42 在构造 `-ojf` 的 `seg.words[]` 时忽略该独立空格 token，导致前后词粘连（如 `toescape`、`inescaping`、`A1v1`、`bro?100%`、`by800%.`、`switchingversions`、`Mapek,Zam,`），长音频流式模式下 `seg.text` 也由 `seg.words[]` 拼出且 `seg.tokens[]` 在分块交界含重复与溢出残片。新增零依赖 CJS 模块 `editor/crispasr.js` 接入 `runCrispAsr`：以已完成流式去重的 `seg.words[]` 为词序基线，在各词时间窗内匹配去重后的 `seg.tokens[]` 连续子序列，仅当拼接文本与词面逐字全等且内部含空白边界时，按原生 token 毫秒时间戳拆回多词；缺 `seg.tokens[]` 时用 `seg.text` 对齐兜底，缺 `seg.words[]` 时退回纯 token 聚词，并防护控制 token、残缺 UTF-8 与无空格 CJK。验证：`tests/crispasr-words-test.mjs` 9/9 及 6 组定向 JS 回归、ESLint（0 error）通过；真实 Parakeet Vulkan 两条完整音频（约 23 分钟）实测全部粘连拆清、总字符 100% 守恒且零重复/零残片，Whisper CrispASR 实测词序逐词一致；未运行全量回归、Python 测试或安装包构建。

- 字幕位置面板使用现有播放器和同源静态模块。拖动仅替换临时预览轨，批量预览只处理当前画面附近的字幕，应用时校验原文快照和事件并修改相关切片的 Text，沿用原稿保存与导出链路。

- 双屏使用同源静态预览页，复用 Studio CSP。主进程拒绝网页弹窗，仅将主编辑器的固定预览路径请求
  映射到另一台已枚举的显示器，自己创建沙箱窗口。编辑屏任务栏开关随请求传入，运行中切换校验预览会话键。预览页没有项目、音源、保存者或 Node 接口。
  预览窗口由编辑窗口拥有，Windows 会把它排在编辑窗口上方，避免裁剪后的标题栏背景渗到上屏下沿。没有设置系统级置顶。
  主编辑器保持原播放器和 libass，合成画面后经每次打开独立的 BroadcastChannel 传送 ImageBitmap，
  长边上限 1920 像素，上一帧确认后再取最新帧。暂停时跟踪 worker 消息和界面变化，保留低频补帧。
  关闭预览、离开编辑器、主窗口隐藏或目标显示器断开时回到单屏，保留原有全屏状态。

- `server.js` 的项目目录、操作日志辅助函数与 `projProcs` 在模块作用域。请求错误由 `invokeRequest` 处理。
  未捕获异常由 `uncaughtExceptionMonitor` 同步记录栈帧并尝试回收子进程，进程以失败状态退出。
  `PUT /api/projects/:id/subtitle` 在流式写入临时文件的同时增量计算 SHA-256 修订号，收尾时仅比对原稿修订并原子替换，避免重复整块读回新文件。
- `secret-store.js` 异步加密，按设置文件版本批量解锁。Windows 使用当前用户 DPAPI，保护失败时中止保存。
  其他平台用 `asr/.secret-key` 中的随机密钥和 AES-GCM，密钥只允许文件所有者读写。旧格式仅供迁移。
  该密钥与密文同机，复制整个数据目录的人仍可读取凭据。勿将密钥和设置随源码分发。
- `POST /api/diag` 只接受不超过 128 KiB 的 JSON，串行原子替换 `logs/diag.json`，最多同时排队 8 份。
  `/api/media` 对已登记的视频检查路径链接、扩展名和打开文件的身份，保留 Range 和 HEAD。
- 说话人模型逐源下载并校验 SHA-256，校验通过后再替换目标。更新上游资产时同步复核长度与摘要。

- 累计高亮的词级特效由前端在预览、导出时生成。压制接口优先沿用前端提交的 ASS，直接读取项目原稿的回退路径整理双语顺序并合并重叠英文切片。项目保存仍使用整句卡拉 OK 事件。

- **SenseNova 翻译服务商**使用模型官方示例的 `https://token.sensenova.cn/v1` 与 `sensenova-6.8-flash-lite`。测试与翻译共用 Bearer 鉴权的 Chat Completions 请求，发送模型、消息、输出预算和方案温度。结构化任务用提示词约定 JSON，解析最终正文。旧自定义方案指向商汤官方域名时也遵循此请求格式。
  上游明确拒绝审核的批次直接报告原因和本批字幕行号范围，保留已成功的译文。参数错误和限流继续按各自的错误类型处理。[SenseNova 模型接入文档](https://github.com/OpenSenseNova/SenseNova6.8/blob/main/API_CN.md)

- **Windows Qwen 对齐提交内存（1455）**：Safetensors 0.8.0 的 `pread` 仍先为读取元数据建立整文件写时复制映射。
  Windows CUDA 对齐将单文件权重按张量边界流式分为标准临时分片，同一张量保持完整。Transformers 从分片读原始 BF16
  权重，原模型文件保留。独立对齐器按任务区间读取音频，减少长稿在加载模型时占用的提交内存。

- **OpenAI 分块对齐的音乐/无语音幻觉（2026-12-02，已完成且已验证：定向范围）**：gpt-transcribe 对某分块的全部尝试都返回空文本、本地回退却"听"出块级文字、独立对齐器又对不出逐词时，判定为音乐/静音上的幻觉。`noSpeechChunkRanges` 读 `asr-chunks.json` 标记这些分块，`alignAsrSegments`/`alignDraftAsrJson` 将其剔除并写日志「剔除 N 个无语音分块（音乐/静音幻觉，不阻塞对齐）」后继续流水线，不再永久卡在「正在对齐逐词时间」。对齐器能补词的真实语音一律保留；OpenAI 有文本而对齐失败的块仍按原逻辑报错，不静默跳过。功能沙箱回归 `tests/music-nospeech-align-test.mjs` 10/10 通过；两份真实卡死稿件重试后各剔除 2 块并进入语义分句。未跑全量回归或整片 GPU 重对齐。

- **穷人模式（手动导出提示词 / 粘贴回填，2026-12-02，已实现但未验证：真实外部工作流往返）**：付费 LLM 全部不可用（余额耗尽/限流）时的出路。`POST /api/projects/:id/manual-export {stage}` 只读导出**下一待处理批**的提示词（`stage='translate'|'reseg'`），不调用任何 API：翻译复用 `systemPromptWithGlossary` + `llmText.buildTranslateUserMessage`（绑定序号原文的 JSON 输入），分句复用 `reseg.DEFAULT_RESEG_PROMPT`（极端模式追加边界后缀）+「全局序号 原词」列表。`POST /api/projects/:id/manual-import {stage,content}` 把用户从任意外部工作流粘贴回来的结果复用既有解析校验落盘：翻译走 `parseTranslationReply` 逐行对应校验 → `saveTranslations`（沿用 sourceKey），全部完成调 `finishTranslate` 收尾、否则置 paused 续翻；分句走 `parsePunctTextReply`/`parsePunctReply` → 写 `reseg.json` 断点（指纹一致才复用）。两接口都拒绝运行中任务（`draftJobs`）与空内容，校验失败明确报错不静默。按批粒度（翻译沿用 `transBatchSize`，分句沿用 `planBatches`），与既有缓存/续跑口径一致。功能沙箱回归 `tests/budget-mode-test.mjs` 20/20 通过（真实 llm-text/reseg 解析）。

- **Agent 模式（protocol 2，2026-12-29，已完成且已验证：隔离沙箱 + 离线/在线 CLI + 双子代理实测迭代）**：在原初稿接管能力基础上，新增 `editor/agent-edit.js` 纯逻辑模块（复用 `AssDoc`/`karaoke.js`/`srt.js`/`repair-words.js`/`glued-words.js`）与 `GET /api/agent/schema` 自描述协议，并扩展 `/api/projects/:id/agent-{read,audit,edit,backups,restore,notes,glossary,media}`（全部受 `X-SubFabric-Agent-Token` 守卫）。支持：① `agent-read` 分页/搜索/正则/上下文/角色/时间范围读取及可选逐词时间；② `agent-audit` 一键体检（空行、时间异常、重叠、过短/过长、CPS、漏翻、中文轨未译、逐词损坏、粘连词定位与拆词建议、残留中文行、术语不一致与未解决备注行号映射）；③ `agent-edit` 原子编辑（`dryRun` diff、`expectedRevision` 409 乐观锁、每操作 `expected*` 守卫、自动 `.agent-backups/` 快照上限 20 份、`oplog.json` 留痕与 `auditAfter` 复检），支持 `update`/`replace`/`insert`/`delete`/`split`（SRT 智能边界拆句与 `atSec` 校验）/`merge`/`shift`（含越界截断警告）/`fix-overlaps`/`role`/`normalize-punct`/`word-repair`/`glossary-apply`（中文空格收敛），且保护 ASS 说话人 `[Role]` 标签不被误标为逐词首词、同步全部事件 `Name` 列；④ `agent-backups`/`agent-restore` 原子回滚（恢复前先做安全备份）；⑤ `agent-notes` 备注增删改查（含 `--undone` 与 `--at`）；⑥ `agent-glossary` 读取当前方案术语表；⑦ `agent-media` 调用 ffmpeg 抽取指定时间点视频帧 PNG 或音频 WAV 片段供多模态核实。`editor/agent-cli.js` 同步支持上述全部命令（`--compact`/`--json`/`--dry-run`/`--audit`）及 UTF-8 BOM 项目文件容错。配套零依赖 `editor/agent-mcp.js`（stdio JSON-RPC 2.0 MCP Server，15 个工具，`subfabric_media` 返回原生 `image`/`audio` 内容块，测试见 `tests/agent-mcp-test.mjs`）。验证：`tests/agent-mode-test.mjs`、`tests/agent-edit-test.mjs`、`tests/agent-mcp-test.mjs` 与 `tests/stage-payload-completeness-test.mjs` 全通。

- **编辑器音频源（人声分离替代降噪后，2026-12-24，已完成且已验证：隔离沙箱 + 前端测试）**：编辑器设置区 `#set-audio-mode-row` 不再提供「降噪后」播放选项，改为切换「原视频 / 人声分离」（`raw` / `vocals`）。使用带 MDX 人声分离的模型（`faster-whisper` 经 `--ff_dump` 落盘、`whisperx` 复用 `prepareWhisperxMdxAudio` 产物，长片分片识别时按片合并）创建初稿后，分离人声保存为项目内 `vocals.wav`（`GET /api/projects/:id/vocals`、`metaView.hasVocals`）；项目不存在 `vocals.wav` 或仅音频播放时隐藏 `#set-audio-mode-row` 并保持视频原声。验证：`tests/vocals-audio-mode-test.mjs` 及相关 JS 回归通过。

- **模型下载自动走代理与国内镜像站测速模式（2026-12-24，已完成且已验证：代理隧道 + 测速回归）**：修复 Node 22 内置 `fetch` 忽略 Windows 系统代理、环境变量代理及下载配置代理导致模型下载报 `UND_ERR_CONNECT_TIMEOUT` 的问题。`editor/net-proxy.js` 按「已填代理 > 环境变量 > Windows 注册表系统代理（尊重 `ProxyOverride`）」自动解析并走 HTTP/HTTPS `CONNECT` 或 SOCKS5 隧道下载（失效系统代理报 `ECONNREFUSED` 时自动回退直连，国内镜像经海外代理失败时自动回退直连），并同步给 `ffmpeg-tool.js` 与 `pySpawnEnv()`。新增国内镜像站模式（`hfMirrorMode`: `auto` / `mirror` / `official`，默认 `auto`）及 `/api/asr/download-network` 接口与「语音识别 → 前置」设置项：`auto` 模式通过真实 `/resolve/main/` 256 KB Range 请求测速连接 `huggingface.co`（按去首包握手后的下载速率判定），若不可达、延迟 > 3.5s 或速率 < 256 KB/s 自动切换国内镜像站（`hf-mirror.com`）优先，仍保留双源互为兜底。验证：`tests/net-proxy-test.mjs` 与 `tests/download-mirrors-test.mjs` 全通。

- **字体方案重叠缩字开关、逐词高亮/已唱色跟随角色与行内字号清理（2026-12-25，已完成且已验证：预览/导出/再导入回归）**：在字幕方案「字幕样式」卡片（`#st-subtitle-style`）新增两项独立于特效总开关的方案配置项：① **重叠字幕自动缩小字号**（`compactOverlap`，默认关闭）：关闭时同方案下所有重叠句均保持原字号，开启后同时出现 ≥3 句重叠时按 80% 缩小并固定双语位置；② **逐词高亮/已唱色跟随角色**（`wordColorFollowRole`，默认关闭）：开启后英文单词高亮（`{\c&H...&}word{\c}`）与卡拉 OK 已唱色（`\1c`）在预览与导出时动态跟随对应中文字幕行首角色色（未识别角色时回退方案逐词高亮色），与微光 `glow.followRole` 互相独立，并通过 `{sfRole1:...}` 支持 `stripEffectTags` 逐字节无损再导入。同时在套用字幕方案 / 修改样式字号或中英顺序时，通过 `stripInlineFontSizeOverrides` 与 `resetEventMarginV` 自动清理非手工排版行（不含 `\pos`/`\move`/`\org`/`\an`/`\p`）上残留的外部行内 `\fs`、`{sfSize1}` 与逐行非零 `MarginV`，修复 `placeOverlap` 固定 `\pos` 忽略「中文在下（`en-top`）」以及 `applyZhEnOrder` 同序未刷新预览/切换方案未清空 `state.zhEnOrder` 的问题；服务端回退读取磁盘 ASS 导出时同步解析内嵌 `; SubFabricSubtitleScheme:` / `meta.effectScheme` 配置传给 `prepareAssPresentation`。验证：`tests/scheme-font-options-test.mjs`、`tests/bilingual-overlap-order-test.mjs`、`tests/glow-role-test.mjs`、`tests/style-preset-test.mjs`、`tests/effect-reimport-test.mjs` 等全通。

- **Whisper large-v2 CUDA / WhisperX 识别失败（2026-11-29，已完成且已验证：定向范围）**：安装版长视频在 MDX Kim2 的
  `mdx_infer.py → ONNX Runtime.run` 首块退出，历史 WhisperX 预处理复现同一异常。原生日志未
  给出明确 OOM，归因到 MDX 的 CUDA 执行阶段。XXL 还可能在分离失败后继续转写原声。
  两条链路识别这一故障后依次使用 5 秒 MDX 分块、CPU MDX 重试，语音解码仍使用 CUDA。
  同一初稿后续分片复用已成功的级别。取消会终止子进程并阻止重试，分离失败保留诊断。
  WhisperX 等待 XXL 宣布落盘或正常退出，校验最终 WAV 的 RIFF 长度，回收 XXL 后再启动 Python。
  故障注入复测使用真实失败素材的 45 秒片段，两种引擎均通过 CPU 分离后继续 CUDA 转写，
  分别输出 8 段与 7 段（WhisperX 有 89 个对齐词）。隔离安装版再跑同素材，WhisperX 的
  CUDA MDX 自然触发同一异常，5 秒分块恢复，两引擎均生成 SRT。隔离夹具补齐英语断句资源
  与模拟翻译回包后通过，七组主线快照定向回归通过。未重跑整片四小时素材。

- **Whisper large-v2 · Intel NPU（2026-11-29，已完成且已验证）**：模型 ID `whisper-large-v2-npu`，独立引擎
  `whisper-npu`。复用现有模型下载与短片／长稿派发，固定官方 INT8 IR 仓库版本及大文件尺寸。
  `asr/whisper_npu.py` 将原声 16 kHz PCM 交给 OpenVINO GenAI 2026.4.1 的 `WhisperPipeline`，
  显式指定 `NPU`。在 NPU 3720 上使用 NPUW 重复块分区并将子图限制在 NPU。Core Ultra 7 155H
  配合 Intel AI Boost 驱动 32.0.100.5600，默认整图和独立编译器均在首次执行时返回
  `ZE_RESULT_ERROR_INVALID_NATIVE_BINARY`，关闭 Level Zero 内存分配仍复现。分区后 30 秒与
  65 秒真实片段分别转写成功，推理 11.33 秒与 26.32 秒，首次编译 106.66 秒，缓存加载 6.57 秒。
  批次输出使用模型实际返回的句级时间，不合成逐词时间或置信度。后对齐仍走独立对齐器。
  独立运行时 `asr/runtime-whisper-npu/`，模型编译缓存置于其 `cache/compiled`；桌面仅打包 worker，
  运行时与权重在设置中下载。普通 Whisper CUDA、WhisperX 与 Parakeet 参数保持各自独立。
  设备和导出依据 [OpenVINO GenAI 在 NPU 上的推理](https://docs.openvino.ai/2026/openvino-workflow-generative/inference-with-genai/inference-with-genai-on-npu.html)
  与 [OpenVINO 官方 large-v2 INT8 权重](https://huggingface.co/OpenVINO/whisper-large-v2-int8-ov)。
  本次完成 5 组定向 JS 回归；隔离安装版先因测试用 LLM 地址不可达而停在语义分句，改用本地模拟接口后
  真实 NPU 转写并生成 SRT。局部更新 beta 1.5.15.2 后，安装版的模型状态为可用，安装目录 worker
  再次在 NPU 转写 30 秒片段并返回 8 段。未运行全量回归、整片转写或 WER 评估。

- **共同协作**：主机通过 `POST /api/collab/open` 以现有字幕哈希打开一个回环或局域网房间。有未完成的旧保存或
  后台任务时拒绝开房。通过检查后读取原稿件。房间期间，旧写入接口和项目包导出被拦截，字幕提交核对磁盘原文后原子替换。
  独立监听只提供房间前端和有凭据的会话 API。SSE 分别通知已保存版本和房间状态版本，浏览器按需取快照。
  局域网监听只绑定主机选择的私网 IPv4 网卡，并校验同一子网的来源地址。UDP `8537` 仅交换房间名称、端口和随机挑战。
  成员先经主机批准加入，然后才能读取字幕。成员须领到管理员批准的区域才可加锁，提交前、序列化回读后均按获批范围校验，不能用改时跨区。
  撤销和重做按已提交作者及条目版本校验，复用同一持久化路径。ASS 恢复原始事件行及位置，
  SRT 恢复原始正文与时间。历史只保留在当前房间。

- **关注的主播**：`GET/PUT /api/youtube/channels` 读取或更新本机 `asr/settings.json` 的
  `youtubeChannels`。配置缺失时沿用原四个频道，明确存空数组时保留空名单。允许 YouTube 的 @账号、
  频道 ID、旧自定义及用户名主页链接，请求地址从固定 YouTube 域名重新组装。主页接口先返回配置和上次的视频，
  按名单合并同一次刷新任务，最多四个频道并行，每次刷新最多 40 秒。在途旧名单结果不覆盖新名单缓存。

- **稿件字幕方案**：ASS 样式落到字幕轨，同一次字幕自动保存将方案标识、版本、特效和预览字号记录在
  `SubFabricSubtitleScheme` 注释中，避免字幕和特效分两次写入。打开稿件先载入快照，再构建字幕预览。
  SRT 的预览字号及旧项目特效快照走 `/api/projects/:id/effect-scheme` 的原子元数据保存。项目包带上 ASS
  原文及经归一化的元数据，旧稿件仍读取 `project.json` 或原本的本机特效偏好。

- **Android 原生界面桥接（0.15.0）**：Activity 的 `NativeStudio` 承担真实控件树；内置 WebView 保留共享 ESM
  文档控制器与专用渲染面，`SubFabric.ui` 仅传输当前页控件描述/播放状态，来源仍被原同源导航策略锁定。
  播放由原生按钮触发，WebView 不再要求 DOM 用户激活；仍只加载应用内置源。
  原生控件的文件输入不依赖浏览器用户激活：`uiPickFiles` 使用 MediaPicker/SAF，视频仅复制一次至私有媒体存储，
  File 的不透明 token、预览 URL 与上传复用同一媒体身份；普通字幕/字体/配置文件有 32MiB 读取上限。
  取消保留前次 File，多选按原顺序绑定，媒体不通过 JS 传输完整大文件；尚未确认稿件的已选媒体保留在本机。

- **Android 数据链路（0.2）**：复用桌面的 ASS/SRT 文档、逐词、角色、样式、特效、编辑面板、时间轴和 libass，
  不再以独立的简化 SRT 编辑器替代。平台适配层把原有项目 API 映射到 Android 私有存储；ASS 原文为权威文档，
  原子保存带 revision 冲突校验，注释、未知段、未编辑事件及标签由共享 AssDoc 保留；导入原文另留副本。
  系统 SAF 负责字幕、字体、媒体和项目包选择与文件创建；ASS/SRT 导出固定保留后缀，避免 Android 自动追加 .txt。
  UTF-8、UTF-16 BOM 和 GB18030 字幕可读。媒体由 MediaExtractor/MediaCodec 流式下混为单声道 PCM 缓存与 100Hz
  min/max 波形；用整数相位分桶。稿件 IO 与媒体任务分开排队，不因音频准备丢失保存请求。
  无视频的 ASS 采用明确的字幕预览时钟和原文 PlayRes 驱动渲染/时间轴，不伪造媒体文件；窗口变化后强制重画。
  ZIP 仅带桌面核心文件，导入生成新 ID、保留字幕/备注/操作日志，媒体重新关联；有条数、体积、重复名与路径限制。
  0.1 稿件仅补缺转换为 SRT 项目，原文件和 Parakeet 模型保留。完整移植仍进行中；0.3 外部字幕翻译见下文，尚未接入的服务返回明确错误。
  WebView 仅运行内置虚拟源、禁止外部页面；WASM/worker/blob 权限限于内置页面所需。应用不启动 Node；0.5 仅在下载服务中嵌入私有 Python，ASS 编辑、翻译和视频导出不依赖 Python。
  当前仍为可调试开发签名，后续正式分发要切换发布签名并关闭调试。

- **Android 视频输入（0.10）**：新建/导入稿件、批量添加视频、缺失视频重新关联及编辑器关联媒体均使用
  MediaPicker 的“从相册导入 / 从文件导入”。相册优先系统 Photo Picker（video/*，按输入支持多选），
  旧系统回退可解析的系统视频选择器；文件用 SAF，原生关联媒体保留音频选择。未增加全库读写权限。
  多选显式读取 ClipData；每个 WebView File 绑定不透明 URI token，后续选择同名视频不改变已有 File 的来源，
  name-only 旧请求遇到歧义即拒绝。临时 URI 仅用于复制到原有私有媒体存储，不依赖持久化外部路径。
  浏览文件期间无 60s 自动放弃；系统完成/取消结果驱动清理。relink 接收共享 videoPath/name 字段并失效旧音频准备标记。
  字幕、字体和项目包仍使用各自文件选择器；网络下载保持独立。

- **Android 媒体播放（0.12.1）**：`MediaResponse` 统一原视频与已生成 WAV 的 WebView 字节范围响应。
  WebView 的 `InputStreamReader` 自行解析 Range 并调用 `skip`，所以返回流必须从文件 0 开始，只约束结束位置；
  不预先移动至请求起点，避免双重偏移。流的 `available/read/skip` 共用剩余长度，支持定长、开放尾段和后缀范围；
  `Content-Range` 保留真实全长，`Content-Length` 由 WebView 生成一次，避免重复且不一致的长度导致解复用失败。
  两个原媒体入口 `/api/media?path=…` 与 `/media/:id` 以及 `/api/projects/:id/audio` 共用实现，Range 请求头不区分大小写。
  私有原文件与关联信息不重写，不转码，不把完整长视频读进 WebView 内存；回归探针同样流式限量读取。
  实现依据：[Chromium InputStreamReader](https://chromium.googlesource.com/chromium/src/+/refs/tags/118.0.5993.65/components/embedder_support/android/util/input_stream_reader.cc)。

- **Android Vulkan ASR（0.12）**：已实现但未验证；本轮 WSA 实际模型推理未通过，不能按 0.11 的 CPU 历史验收推断可用。
  APK 移除 sherpa/ONNX CPU 引擎，旧 CPU RPC 明确拒绝；旧模型文件保留。仅编入 CrispASR v0.8.54 的
  Parakeet、Qwen3-ASR、Qwen3 Forced Aligner 与 ggml Vulkan，不接 Whisper、云端识别或 Python ASR。
  固定源码/ggml 提交和校验值在 `build-native.ps1`，平台补丁在 `native/patch-crisp.mjs`。
  GPU 初始化失败不改选 CPU；Parakeet 强制 GPU 编码、解码及编码投影，投影失败直接停止；Qwen 禁止层与 KV 溢出 CPU。
  ggml 调度器拒绝交给 CPU 的模型矩阵/卷积运算；音频解码、mel、形状处理、少量查表与结果校验仍需 CPU，不宣称零 CPU 占用。
  仅接受硬件 Vulkan 1.2 GPU，拒绝软件 Vulkan；加载模型前以 F32/F16/Q4 矩阵与输入更新验证 GPU 数值。
  已实测失败的 WSA Dozen/Direct3D12 驱动版本 `96477283` 标记不可用，模型方块仍显示原因，不能启动识别。
  基础矩阵自检通过不能替代真实 ASR 验收；WSA 测得 Qwen 生成循环、Parakeet 错误词时间与无效对齐，均未写回。
  失败的矩阵自检按设备、系统与 APK 更新身份记录；应用/驱动环境改变后重新检测。
  
  `vulkan-models.json` 固定三份独立 GGUF：Parakeet TDT 0.6B v2 Q4_K、Qwen3-ASR **0.6B** Q4_K、
  Qwen3 Forced Aligner 0.6B Q8_0。Qwen 1.7B 在 WSA 的 lm_head 超过驱动缓冲区限制，未列入手机目录。
  模型不打包，位于私有 `asr-models/`；可固定 revision HTTPS 下载或 SAF 单文件导入，大小/SHA-256 完整验证后原子替换。
  文件完整与 GPU 可用分开返回；默认/重识别模型独立保存，并实际传入初稿、批量、重试与区间请求。
  
  `AsrService` 保留独立 `:asr` 前台进程、通知、持久任务、取消标记、6h 看门狗与 3s 独立进程终止兜底；模型下载上限 1h。
  识别范围最多 4h，**外层每段最多 600 秒**解码为私有 16kHz 单声道 PCM，模型内部最多 30 秒安全窗口，绝对时间只加一次；
  结果合并回同一稿件，不创建每段独立稿件。600 秒分段不是把 10 分钟直接送入 Qwen 单次上下文。
  每个媒体解码步骤 120s 超时；任务只读私有原媒体，字幕经 taskId/revision/mediaId 守卫原子写入，失败/取消不覆盖原稿。
  Parakeet 原生逐词；Qwen 原生句级 SRT，需独立对齐器才能生成实测逐词 ASS。Qwen 输出必须完整到 EOS，
  对齐必须返回完整、单调、位于字幕范围内的每词时间，不用残段或均分时间伪造成功。CJK 原生词跨度采用 k ASS 保留实测时间。
  
  `/api/projects/:id/realign`、`realign-full`/查询/取消/应用及 `realign-skip` 接原编辑器入口。
  ASS 仍先预览勾选，再由原共享句子身份守卫应用；SRT 转 ASS 另由 `StudioStore.studioApplyAlignment`
  核对任务、媒体与 revision 后写入，原 SRT 与原件名称保留；多行英文、译文及字面花括号/反斜杠保留。
  未勾选行保留整句，不均分伪造词时间。单条对齐字幕最长 120 秒；不完整的一批返回错误，不自动写入。
  说话人分离、置信度复跑、自动后处理仍不接入；翻译独立由用户出稿后操作。
  模型与运行库来源：[CrispASR](https://github.com/CrispStrobe/CrispASR)、
  [Parakeet GGUF](https://huggingface.co/cstr/parakeet-tdt-0.6b-v2-GGUF)、
  [Qwen ASR GGUF](https://huggingface.co/cstr/qwen3-asr-0.6b-GGUF)、
  [Qwen 对齐器 GGUF](https://huggingface.co/cstr/qwen3-forced-aligner-0.6b-GGUF)。

- **Android 外部翻译（0.3）**：原有翻译方案/术语表/单句菜单继续使用共享界面；API 适配到原生
  `LlmStore/LlmClient`，不启动 Node。方案与活动配置私有原子落盘，Key 用 Android Keystore AES-GCM 加密，
  接口仅返回 `hasKey`，不把 Key 回填浏览器存储、项目包或日志。OpenAI 兼容和 Anthropic Messages 均经原生请求，
  最多 2 个并发、15s 连接/120s 总超时、2MB 响应上限；拒绝重定向，厂商错误正文不回传。
  公网只允许 HTTPS；明文 HTTP 限 localhost、回环或数字局域网地址。INTERNET 权限仅服务于原生请求，
  WebView 仍禁止外部页面、跨源 fetch 和外部资源，不放开 SSL 验证。
  `stage.mjs` 从桌面纯函数派生 LLM 默认方案、提示词、术语表与 ID/source 校验模块；多行不按位置猜配。
  全片翻译先保存快照、默认只补缺失中文，可显式覆盖已有译文；校验失败按共享阶梯拆批，失败/停止的批次不写回。
  每批用 revision 条件原子写字幕，已完成批次保留，重启后补翻仍缺失的行；不自动重新发起付费请求。
  ASS 使用共享 AssDoc/karaoke 分析，原英文逐词事件不重建，未知段/注释/样式/标签保留，译文不能注入 ASS 标签。
  模态任务期间阻止编辑；完成后经 Android 专用 detach/open 钩子读取最新稿件与 revision，避免旧内存继续保存冲突。
  单句请求返回前也核对当前项目/文本快照；变化则拒绝迟到回复。视频导出见 0.4 链路，下载见 0.5 链路；术语校对和语义重分句见 0.6；其它辅助流程仍未移植。

- **Android 视频导出（0.4，0.9 接入相册）**：复用原导出窗口、已烘入微光/淡入等效果的字幕快照和桌面首条垫背纯函数。
  `android-video.js` 转接能力/开始/状态/取消及系统目录选择，字体从原 IndexedDB/内存缓存镜像到私有哈希缓存，
  每个任务只带本次使用的字体和内置 Noto。垫背事件仅放渲染临时 ASS，导出的 ASS 不附加它；稿件正文不被导出改写。
  原生 FFmpegKit full 8.1.9（非 GPL 变体，运行时报告 FFmpeg n8.1.3）以动态库接入；有摘要固定的 SDK/JAR 依赖，
  不依赖系统命令行 FFmpeg，视频导出不启动 Node/Python。第三方许可和对应构建源码入口随包提供，见 `android/THIRD_PARTY_NOTICES.txt`。
  编辑进程以私有 `export-jobs/<UUID>/request.json` 保存不可变任务，服务在独立 `:export` 进程运行，用单独原子状态文件通信。
  前台通知提供停止；Activity/WebView 销毁后继续编码，编码器原生崩溃不会带走编辑器。每次编码前先以同一字幕滤镜试跑，
  硬件候选失败才回退软件。总任务上限 6h；试跑/检测各有超时，取消或超时无法正常收尾时只终止本次编码进程。
  软件 H.264 使用 OpenH264，AV1 使用 libaom；该构建的 kvazaar 在 WSA 重复会话中发生原生 mutex 崩溃，路径已停用。
  HEVC 只开放设备实际具备的 MediaCodec 编码器；本次 WSA 没有可用 HEVC 编码器，软件请求明确拒绝，界面移除该选项。
  0.9 的手机“导出 → 导出视频”继续使用原编码/进度窗口，Android 10+ 默认写系统媒体库 `Movies/SubFabric/`。
  `GalleryVideo` 先验证视频轨/格式，以 `IS_PENDING=1` 创建本次新项，流式复制并核对字节数，再发布并核对实际文件名、
  大小和非 pending 状态；其它相册应用可见。无需读取其它照片的权限，同名始终创建新项，绝不替换旧视频。
  平台机制依据 [Android 媒体库文档](https://developer.android.com/training/data-storage/shared/media)。
  写入中取消或失败仅清理本次 URI；强杀进程时 pending 项的回收未验收，不宣称中断后的清理已完成。
  字幕由“导出 → 导出字幕”复用原 ASS/SRT 导出和系统 `ACTION_CREATE_DOCUMENT`，用户选择文件名与位置；
  视频窗口不再包含字幕复选框。Android 8–9 保留已授权 SAF 视频目录方式（本轮未实机验证），
  原生兼容 API 也保留旧目录模式。其成片检查通过后才流式写入 SAF 目录，以临时文档写完整再改最终名；默认同名拒绝，
  显式覆盖先保留旧文件备份、发布完整新文件再回收备份；不支持安全改名的目录明确拒绝。取消时保留已完成项，
  失败清理只针对本任务临时文档/缓存；提供者清理或回滚失败会显示需检查临时文件/备份的错误。
  非正常中断的缓存可能留在私有任务目录；重开显示中断并要求重新导出，不冒充完成。视频音轨转 AAC，原片导出逐字节复制。
  画质参数映射到编码码率，线程限制 1–8（自动至多 4）；视频编码仅允许私有媒体及 file/pipe 输入协议。

- **Android 下载（0.5）**：`DownloadService` 在独立 `:download` 进程运行，前台通知和唤醒锁维持后台任务。
  `DownloadRuntime` 从 APK 解出固定 SHA-256 的 yt-dlp 2026.10.26 / EJS 0.8.0 / certifi 2026.10.23，
  使用 Chaquopy 17 / CPython 3.13；QuickJS 从已固定提交的 Android 原生目录执行，不在可写数据目录运行二进制。
  无设备端 pip、自更新或远程脚本组件；`stage.mjs` 的内容摘要隔离工作代码版本，不改桌面 `asr/fetch`。
  `download.py` 复用原画质/站点选择器，支持单个 bilibili、YouTube 和 yt-dlp 可解析链接；不下载直播或整播放列表。
  公开链接必须 HTTPS，明文 HTTP 仅用于回环/数字私网；拒绝 URL 账号密码。代理支持 HTTP/HTTPS/SOCKS5，
  代理凭据不在本版范围。下载 Cookie 经 Keystore 加密，接口只返回存在状态，Netscape Cookie 限 YouTube/Google 域，
  bilibili 登录 Cookie 限本站域且强制 Secure；不读取 Android 其它应用的浏览器数据库。
  不可变请求和状态原子保存到 `download-jobs/<UUID>/`，签名链接加密、公开状态去掉查询，错误诊断只存密文。
  开发诊断接口对带登录信息的任务拒绝明文输出；产品错误只返回固定说明和 HTTP 状态码。
  单并发，解析最多 120s、下载最多 4h、媒体合并最多 10min；取消或超时收尾失败只终止下载子进程。
  重试先校验终态；已知站点允许 yt-dlp 续传，通用链接把旧分片留为重试快照再重新下载。
  总媒体上限 2GB。下载视频/音频轨经原生 FFmpeg 合并为 MP4，再由 MediaExtractor 验证；完成前不发布给编辑器。
  服务只创建新的私有媒体 UUID，不写现有 Studio 稿件；关联/新建由编辑进程先提交编辑，再复用稿件 API 完成。
  `StudioStore.studioList` 只识别 UUID.json，排除 .export.json 等辅助记录，避免既有导出任务使整个稿件库打不开。
  系统重投递旧控制指令时按 startId 收尾，不能停止后续任务；冷启动按实际进程属主识别中断，不伪报完成。

- **Android 字幕辅助（0.6）**：术语校对和语义重分句继续使用原 Studio 预览/编辑/勾选/确认界面，
  沿用当前翻译方案和原生 `LlmClient`，不依赖识别结果或新模型。读取前提交编辑并保存，规划阶段只读不写。
  `android-assist.js` 的模块级任务/预览表绑定项目对象、原文 revision、内存字幕快照与公开翻译配置；
  切换稿件、修改文本或方案后拒绝旧结果/旧预览。关闭、Android 返回、Escape 和切换路由会取消原生请求；
  单请求最多 120s，总规划最多 10min；Activity 销毁沿用原生请求清退，不在后台重新发起请求。
  术语校对读取中文轨（没有中文时退回源文），逐词 ASS 先归并，最多通读 6 万字符；预览沿用已有译法，
  拒绝空词/多行/ASS 控制符，最多 400 条。应用只改中文轨可见文字，保护说话人前缀、原位置覆盖标签、
  SRT 格式标签、ASS 绘图指令、英文逐词事件、时间、样式、注释与未知段；不重建英文轨。文本以 revision 条件原子更新，
  同步编辑器新版本，并保留会话内撤销快照。独立方案保存只合并目标语言术语，保留注释、顺序和其它分组。
  原生 `llmGlossary` 在 `LlmStore` 锁内重读 active scheme/原术语/语言，冲突时拒绝，不能覆盖期间变化的配置。
  先保存字幕、后保存术语方案；后者失败单独回报 saveError，不把已修改的字幕冒充整体失败。
  重分句由 `stage.mjs` 从 `server.js` 派生原批次规划/拼回原文校验，最多 2000 行、每批 120 行；
  非 JSON 回复显式失败，改写原文的条目丢弃，重复行号去重。确认后仍调用原 `splitRowAt`，保留逐词时间与角色；
  应用前核对快照，每行操作前再核对项目对象，不能把旧规划应用到后来打开的稿件。桌面源码/模板保持不变。

- **Android 应用管理（0.7）**：原存储空间页 `/api/storage` 映射到 `AppStorage`，统计本应用私有文件、
  Parakeet 模型、内置/下载运行环境、媒体、浏览器数据、安装包和原生组件；只读取目录/文件元数据，不启动识别。
  设备磁盘容量取 StatFs；应用清单与扫描时间来自真实文件。扫描最多 20 万项/15s，达到限制明确标为部分统计。
  所有原稿、原媒体、模型、运行时、字体、任务快照、配置和历史记录受保护；仅列出可由本机原媒体重新生成的
  非当前稿件 `.audio.wav` / `.peaks.bin` 缓存供显式确认清理，不递归删除目录，也不接受客户端路径。
  原生扫描为候选生成随机 ID 并保存 10min；确认前完整检查 ID 列表、实际后台媒体服务、稿件 revision/元数据版本、
  原媒体仍存在及缓存 inode/大小/纳秒修改与状态时间；符号链接不参与扫描/清理。状态变化则拒绝或逐项报失败。
  扫描/回收与 AudioTools 共用原生串行工作队列，稿件更新持有 StudioStore 锁。先使音频准备标记失效再删除缓存，
  不改字幕/备注/日志；重开稿件从原媒体生成。扫描/回收都有时间限制，旧扫描不会被默认为清理授权。
  Android staging 让原存储页的扫描单并发，运行期间禁用重复扫描，避免旧回复重置选择；不改共享桌面源码。
  主页 `/api/oplog/stats` 从本机可见稿件的真实 ISO 时间日志统计，支持 1–365 天，读取最多 5s；不再返回零占位值。

- **批量翻译逐条绑定原文（2026-11-11，已完成且已验证）**：多行请求携带 JSON `{id, source}`，回复必须返回
  `{id, source, translation}`。服务端核对 ID 唯一且完整、原文逐字一致、非空原文有非空译文，
  再按 ID 归位。缺行、重复、跨行合并或重新编号导致的原文不符均交给既有重试/拆批处理；
  不再仅凭行数相等保存。单句保留原有纯文本/字符串数组兼容，本地 NLLB 沿用其等行数入口。
  失败批次继续保留空位，后续成功批与补翻仍按原稿索引落盘。已有稿件和缓存不自动重排。

- **导出目录选择（2026-11-10，已实现但未验证：真机窗口层级）**：`/api/pick` 保留 `kind=folder`，
  增加固定用途 `purpose=video-export`，仅该白名单值进入选择器。导出目录说明为“选择导出视频保存目录”，
  通用文件夹为“选择文件夹”，不再声称是必须为空的模型目录；客户端不能传任意 PowerShell 标题。
  原生辅助代码按本进程 PID、属主句柄和 `#32770` 类枚举可见对话框，统一设置标题并激活，
  不再按字幕文件标题查找系统本地化的文件夹窗口；保留非全局 TopMost、有限激活/超时与取消收尾。
  Windows PowerShell 解析及 C# 辅助编译通过；5 组定向回归、合并副本文案/主题/选择器 3 组通过，
  涵盖回填/取消、中文路径、固定用途、来源保护与真实视频导出。ESLint 0 error / 17 个既有 warning；
  未跑全量回归。合并副本首次报告路径错误未写入，纠正后复跑通过。
  原生 UI 验证工具初始化报“failed to write kernel assets / 系统找不到指定的路径”，重置重试和备用入口
  均失败，未操控用户窗口，不能据脚本检查宣称真机前台层级已验收。未实装、重启或重新打包安装版。

- **NPU Parakeet 漏词修复（2026-11-09，已完成且已验证）**：`asr_npu.py` 修正 TDT 非 blank
  零时长的解码推进、跨窗口裁剪的 mel/encoder 帧换算，移除末帧强补 token；前端按 NeMo 的预加重、
  非周期 Hann/居中补零、样本标准差计算特征。默认逐 15.01s 窗口归一化，避免长音频响亮旁白污染轻声段。
  `asrEngineArgs` 统一传入 blank 惩罚、单帧 token 上限、归一化范围，三者都进入常驻 worker 键。
  `/api/asr/status` 独立探测 OpenVINO，模型文件齐全但运行时缺失时不再报 ready/usable。
  真实媒体验证与局限见 §7；不改变其它识别引擎的已保存参数。

- **外部 LLM 共用 `server.js` 的 `llmChat`**。翻译及连通性测试、语义分句与全片重分句、角色推断、
  术语表校对、反思纠错与热词分析按配置的服务商选择协议。既有服务商使用 OpenAI Chat Completions，
  `anthropic` 使用非流式 Anthropic Messages。Anthropic 地址可填服务根地址、带 `/v1` 的基址或完整
  `/messages` 地址；网关有额外路径时可填完整地址。请求使用 `x-api-key` 和 `anthropic-version`，
  系统提示词放在顶层 `system`，JSON 形状沿用各功能提示词。回复仅取文本块，`max_tokens` 停止原因
  归入现有截断和重试处理。Anthropic 请求拒绝重定向，以免转发凭证。
- **模型配置**：翻译方案保存服务商、地址、模型及独立密文 Key。纠错和热词分析可跟随活动翻译方案，也可独立配置。
  三处凭证共用 `secret-store.js`，读取时迁移旧明文，接口只公开是否已保存；涉及 Anthropic 的独立配置仅在
  服务商与地址相同时复用翻译凭证。旧版独立 OpenAI 兼容地址在切换翻译方案后仍使用原协议。
- **分段 ASS 角色色**：逐词颜色必须由颜色设置、实际文本与主色复位组成。行首相邻的 `\c` / `\1c` 颜色覆盖
  仍作为整句角色色处理，取最后一个主色；明确标注的角色可使用绿色。

- **分离身份在翻译后可见（2026-11-07，已完成且已验证；已实装，验收见 §6）**：原生分离已经写入
  ASS Name，但 `patchSubtitleTranslations` 给既有英文 ASS 新增中文轨时只拷贝 Name、没有写正文标签和色标，
  因而列表显示 SPKn 而预览与时间轴仍未标注。翻译插入/覆盖现在共用 `karaoke.draftSpeakerText`，仅对
  本稿 `draft.speakers===true` 且可核对的 SPK1–20 或 `draft.cast.map` 映射身份补可见标签及共享角色色。
  已有可见角色标签、显式主色优先，不覆盖作者选择；普通外部 Name 备注不自动变成正文。
  不改英文逐词事件、k/kf 标签、原始词时间、置信度、角色归属或原有翻译冲突保护。

- **说话人分离详细状态（2026-11-07，已完成且已验证；已实装，验收见 §6）**：`diarize.py` 上报
  runtime/read_audio/load_models/inference/write_result/done 阶段、音频时长、provider 配置及原生
  `processed_chunks/num_chunks`；推理内部不臆造更细的子阶段。独立线程每 5 秒重复当前状态作为通信心跳，
  不增加百分比或模型分块计数；失败/成功均收回线程。CUDA 只表示请求的推理配置，不保证原生库没有静默回退。
  `runDiarize` 按完整 UTF-8 JSON 行解析 stderr，保留跨 chunk 的残行并限制异常行缓存，真实 worker 错误优先回传；
  普通设备/内存/模型日志立即转入稿件日志，不再只在失败时显示最后几行。服务端独立 5 秒状态刷新计算
  本阶段耗时、距模型推进/worker 上报的时间；超过 30 秒无上报提示等待，不据此认定死锁。
  初稿以 `draft.diarizeProgress` 附带结构化状态并更新 message；编辑器补跑接口以 `job.detail` 返回同一结构。
  补跑去掉按预计耗时自动增长的百分比；不改分离算法、音频分片、人数、模型、角色写入与取消策略。

- **分段导入整区替换**：普通导入新增「清空选区后导入」。确认后移除选区内和与选区相交的整条字幕，
  包括与这些字幕配对的 ASS 事件以及选区内孤立事件。接着按绝对时间写入所选文件的字幕。无有效导入内容时
  不提供此操作。先暂存合并结果，校验和转换成功后才写回；沿用目标样式、角色颜色及可用的原始逐词时间。

- **分段 ASS 原事件合并（2026-11-07）**：`ass-group` 为聚合句携带原始 `sourceIndices`，
  `attachImportEvents` 按行号关联原事件并保持源顺序，避免多行同跨度文本无法反向匹配。
  真正成对的逐词高亮样式允许个别词含汉字，不因一个混合语言词否定整份文件的逐词分组；
  纯中文同跨度副本仍不能冒充词轨。覆盖范围取新句与命中的旧句的完整并集，不能只删首次命中的词片。
  `eventsForReplacement` 从原 ASS 文档选取范围内的全部事件，包含 UI 行已不可达的残片。
  同样式 ASS 经 `stageAssLogMerge` 一次构建并校验新文档再写回，保留原标签、词间空档与真实起止时间；
  SRT/未知样式仍走既有转换入口，但批量删除只改写一次 ASS，不为缺失语言创建空白句。

- **分段工作量预测数据**：展开稿件详情中的预测区才读取项目字幕，复用 ASS 双语整句分组和
  `SubFabricConfidence` 注释解析，不按双语行或逐词事件重复计数，不请求操作日志、LLM 或识别模型。
  缺失/非法评分单列；没有评分的 SRT/外部 ASS 显示无可用置信度。
  折线图和柱状图读取同一份分段估算，使用全稿最大值和相对基准。
  服务端仅在 `STATIC_RESOURCES` 明确加入两个新 ESM 文件，不扩大其它静态文件访问范围；无新增后端接口或依赖。
  **精翻标准日志提交校准（2026-11-08，已完成且已验证；已实装，见 §6）**：用户提供精校前两小时 ASS 与外部 JSONL
  历史日志，对照安装版最新生成的同视频 WhisperX 初稿。仅取起点 <7200s 的 2,200 句（均有评分、未启用分离），
  参考 3,163 句；英文词序及 ≤3s 的时间一致性覆盖 91.27% 词，1,993 句的词覆盖率至少 70%。
  15,521 个唯一提交含 19,131 个内部操作，一提交最多 114 项；以提交为单位，批量 ASS 删行不逐事件累计。
  排除 44 条全局换色/重命名、10 条明确无变化、5,011 条时间范围外记录；3 条截断记录不臆造，并有 17 个版本号空档。
  9,659 条可按旧句/逐词边界范围定位，跨两小时边界折算为 9,654.223 单位；一次提交覆盖多句时按重叠时长分摊，
  总量守恒。246 条采用唯一且与次近候选有区分的 ≤150ms 邻接匹配；794 条无对应初稿句单列，不视为零成本。
  五档样本 9/84/1698/403/6，提交折算均值 17.136/5.433/4.444/3.374/23.000；仅至少 30 句且覆盖至少四个
  五分钟块的三档取均值四舍五入、限 1–6、保持随置信度不升高，自动档更新为 **6/5/4/3/1**。
  两端样本不足（最高档仅一块且多数文本匹配差）沿用先验 6/1，不因极少数异常长句抬高全部高置信度预测。
  严格相交与 150ms 匹配均得相同整数值；放宽到 300ms 会将 60–70% 推到 6，提示归属敏感，未采用。
  英文覆盖率 ≥70% 子集的中间三档均值为 5.083/4.183/3.277，取整仍为 5/4/3。交错五分钟块两折训练/留出
  每折仅用训练块拟合，MAE 平均 136.634 → 116.899（−14.4%）；相邻块同属一视频，不是独立视频盲测。
  默认 10 分钟/90% 阈值同稿回看：参考可定位折算 9,516.223，旧估 6,693 → 新估 8,475，分段 MAE
  261.284 → 176.284；5/10/20 分钟 ×75/90/100% 九组合均改善。100% 阈值总估 6,699 → 8,481，低估
  30.6% → 12.2%。历史日志早于新初稿，不是对该初稿实际编辑的重放，不等同真实点击或所需时间；角色标注、
  句长、翻译和初稿漏句仍有独立工作量。`WORKLOAD_CALIBRATION` 仅公开方法/聚合支持范围，不含私有文本或身份。
  私有原件快照、脚本、句级分摊、敏感性检查、报告与分段 CSV 留在 `_test/maintenance/workload-logcal-20261108/`，
  不入库。运行时仍只读置信度，不加载日志/参考字幕；不改用户手动权重、原 ASS、项目或模型，不扣减已编辑句子。
  本次四组定向 JS（工作量计算/静态模块 API/文案/主题）、ESLint 0 error / 0 warning 通过；聚合夹具核对默认
  8,475 次、100% 阈值 8,481 次及手动覆盖不被校准冲掉。MY 深色/UWP 浅色隔离浏览器验证五个自动值、新说明、
  相对/次数切换、阈值、偏好保存重载、旧权重迁移、折叠与分页，310px 窄面板无溢出、无运行时异常；stage 112 文件通过。
  参考初稿与安装版原字幕的 SHA-256 仍相同，私有报告脚本的字段名笔误修正后生成成功。未跑全量回归、独立视频
  或新模型识别/训练；后续已按用户指示实装并正常启动为 beta 1.5.10.1，双包及发布状态见 §6。
  **常规标准（2026-11-08，已完成且已验证；已实装，见 §6）**：沿用同一快照与提交归属，以 2,200 条初稿句
  为归并单位，将 `time_adjust`（整句/动态组起止）、`english_boundary_adjust`（逐词边界）及
  `subtitle_time_adjust` 的全部调整合计为一项；文本、角色、插入/删除、分合句、重识别等其他操作不压缩。
  每句成本 = 精翻成本 − 时间调整折算 +（有时间调整则 1，否则 0）。原 4,774.887 个时间调整折算归并到
  1,454 句各一次，常规总量 6,333.336；即使某句原分摊不足一次，有调整也按一项，不用 `min(1, 原值)`。
  五档均值 6.778/3.410/2.917/2.427/9.167，中间三档按前述样本门槛取整，两端仍保留稀疏先验，
  得到 **6/3/3/2/1**。严格相交/150ms/300ms 三种归属均取相同整数；100% 阈值预计 6,212 次，默认 90%
  阈值预计 6,206 次。交错五分钟块两折训练/留出的 MAE 为 53.431，套用精翻参数预测同一常规目标为 102.892；
  此比较仅说明应区分两种计数口径，不是跨视频泛化证明。归并发生在离线校准，不从运行中日志反推或改写句子。
  `WORKLOAD_STANDARDS` 提供两种自动数组，`WORKLOAD_BANDS[].automatic` 保留精翻值兼容旧调用；
  `WORKLOAD_CALIBRATION.regular` 仅公开计数规则与聚合支持，不含私有字幕或日志身份。
  六组定向 JS（计算/API/描边/文案/主题/导航）、ESLint 0 error / 0 warning 通过；MY 深色/UWP 浅色隔离浏览器
  验证真实下拉切换、各档自动值、独立手动设置、重载、旧配置迁移、折叠/分页、相对/次数及 310px 窄布局，无异常或溢出。
  统计与截图留在 `_test/maintenance/workload-standards-20261108/`（仅本机）；本次全量与实装结果见 §6，未重新进行真实媒体/独立视频验收。
  **历史可见修改项校准（2026-11-07，曾实装，验收见 §6）**：按用户同意的无日志口径，将初稿与精翻做时间约束的
  英文词序多对多对齐，逐句分别记英文/中文/角色归属/整句起止/逐词边界/分合句六类 0/1 可见项；
  不把每个边界变动冒充一次真实点击，先抵消 SPK 的统一改名，也不逐句计软件标签缺陷或全局换色。
  1,064 初稿句中 997 句稳定匹配，参考对白 1,511 句，另有 1 条中文说明；67 初稿句及 35 未稳定对齐的参考句
  不入校准，不据此宣称漏识别。120ms 容差下共 2,970 个类别项，置信度仅覆盖 0.49–0.83。
  2026-11-08 按用户指定的新五档重新统计：60–<70% 为 39 句、均值 4.000；70–<80% 为 625 句、
  均值 3.011；80–<90% 为 332 句、均值 2.795，自动档分别取整数 4/3/3。<60% 仅 1 句，
  90–100% 没有样本，分别沿用保守先验 6/1；100% 与最后一档共用权重，不再单列零次。
  `WORKLOAD_CALIBRATION` 公开聚合方法/支持范围/样本数，不包含私有字幕、人名或逐句数据。
  此为单份 WhisperX 稿件的初始先验，未证明跨视频/模型通用；其他创建改进只形成分析与术语候选，未擅自改用户配置。
  历史两档（60–<75% / 75–<90%）在 80/200ms 时间容差及更严格 85% 词序匹配下均值取整仍为 3。
  当时交错 5 分钟块回看 492 句的
  1,468 个修改项，旧值估 1,208（−17.7%）、新值估 1,479（+0.7%）；仅为同稿聚合检查，不是盲测或跨视频验收。
  多对多译文差异按组内原句各计一项，不能精确回溯每句修改；置信度与六类项总数相关约 −0.153，
  不能只凭识别评分准确预测翻译/人物/断句工作。6 组定向 JS 与 MY 深色/UWP 浅色浏览器的自动值、
  手动覆盖、阈值、保存重载、缺评分切稿及窄布局验证通过；ESLint 0 error / 0 warning。
  未运行全量回归、原音逐句人工验收、独立新视频或跨引擎验证。私有原文、对齐明细、报告及热词候选仅放
  `_test/maintenance/workload-calibration-20261107/`，不入库；用户确认没有日志，统计不还原真实操作次数。

- **WhisperX large-v2（2026-11-07）**：模型 id `whisperx-large-v2` / engine `whisperx`，转写与 wav2vec2
  对齐由 `asr/whisperx_asr.py` 一次完成，接入初稿、长音频分片、单句/选区重新识别及全模型速度测试。
  继续使用通用 `asrEngineArgs/asrArgsFor`，每个入口读取当前参数并使用独立解释器，不进入常驻 sherpa 服务，
  不再重复跑 Qwen 后对齐；语义分句、术语表、翻译及说话人后处理沿用现有流水线，LLM 配置仍是分句前置条件。
  逐词输出保持 `{word,start,end,score?}`，无法完整对齐或词序/文本不一致的句子保留全文和句时间、清空部分词表，
  避免后处理按残缺词表重建时丢字。日志提示这些句子的对齐未完成；不会把缺失词时间宣称为测量结果。
  **句级置信度修复（2026-11-07，已完成且已验证：定向与短样本真实 CUDA）**：接入初版只保留
  wav2vec2 的词对齐 `score`，丢掉了 WhisperX 自带 `avg_logprob`，导致完整置信度模式的新稿也无句评分。
  适配器现在将有效且非正的原生平均对数概率经 `exp` 转为句级 `confidence.score`，保留原字段与来源，
  `parts` 只声明真实存在的 token 项；不将对齐分数冒充识别概率，也不补造音频质量或稳定性信号。
  原生识别窗口切成多个对齐/语义句时可能同分；这不是逐句独立测量或经过正确率校准的概率。
  缺失/非法原生概率仍无评分；对齐未完成但有原生概率时保留整句评分及全文。低分阈值沿用 0.60。
  当前 WhisperX 不接 TTA，fast/full 使用同一原生概率信号，off 沿用服务端丢弃机制。
  9 项 Python worker 回归、5 组 Node 22 定向回归通过；既有 36 秒自制样本实际 CUDA 转写产出
  9/9 句评分、65 个有效词时间，并核对分句迁移 → ASS 写入/解析 → 工作量统计（9 已知/0 缺失）。
  JS 选择器最初误写不存在的测试文件，未执行即报错，修正文件名后五组全部通过。
  本次未重跑用户长稿、真实 LLM 全链路、全量回归或安装器构建；已生成且未保存原生概率的旧稿不能凭空回填。
  修改仅在 Python 识别脚本，已备份并部署至安装目录、核对源码与安装文件哈希一致；新任务启动即读取，
  不要求重启后端，不写用户稿件或模型。首次部署前校验因原诊断稿件已不存在而中止、未执行写入，
  改为只核对仍存在文件后完成部署；没有恢复已删除的稿件。
  worker 使用真实 VAD 分批进度回调、2 小时截止与父进程看护，退出错误由既有任务机制收尾。
  状态：**已完成且已验证（集成、安装与短样本真实 CUDA 推理）**，安装验收见 §6；
  长视频显存峰值、识别准确率基准及真实 LLM 初稿全链路仍未验收，不能以短样本替代。

  模型下载复用现有 HF 下载器：独立 `asr/models/whisperx-large-v2/` 存放 Systran large-v2 CTranslate2 权重，
  `align/en/` 随包下载 facebook/wav2vec2-base-960h 的 safetensors 与处理器文件（合计约 3.46GB）。
  英语强制使用这些本地权重，其它语言由 WhisperX 首次加载对应模型并缓存到程序目录。
  设置页「安装运行时」使用独立 `asr/runtime-whisperx/`：嵌入式 Python 3.12.10、WhisperX 3.8.6、
  CUDA PyTorch/torchaudio 2.8.0 + torchvision 0.23.0（cu128）、Transformers <5、显式安装 soundfile、
  随包 pyannote VAD 与 punkt_tab。WhisperX 自身不依赖 soundfile，但本项目用它预读项目 WAV，不能漏装。
  安装前撤销旧就绪标记，实际导入与 CUDA 检查通过后原子写 `ready.json`；失败不标就绪。
  安装器 pip 使用 isolated 参数与本目录缓存/临时目录；`runCapture/pipInstallRetry` 新增可选子进程环境参数，
  旧调用默认不变。worker 的 HF/Torch/NLTK/Matplotlib/Numba/CUDA 缓存也在独立运行时中；不改 Qwen/基础 Python。
  punkt_tab 由现有 Node 下载器从 NLTK 官方固定包地址取回，解压到 `cache/nltk/tokenizers/`，缺英语四个数据文件
  才补装；worker 用本地 `sent_tokenize` 实际验证，不再请求动态索引，不关闭 NLTK 的代理/SSRF 保护。
  `SUBFABRIC_WHISPERX_PYTHON` 可指定独立解释器。当前接入只使用 NVIDIA CUDA，实际启动再次校验设备。
  Electron/SEA 打包只带脚本，排除运行时；默认卸载保留数据，明确删除 ASR 数据时才清理它。
  存储页识别该运行时，并在它作为当前/重新识别模型使用时保护；stage 通过服务端的脚本引用收集 worker，兼容本地既有索引。
  接口依据 [WhisperX 3.8.6](https://github.com/m-bain/whisperX/tree/v3.8.6) 与
  [PyTorch 2.8 安装组合](https://pytorch.org/get-started/previous-versions/#v280)，未取开发版。

- **重新识别会话队列（2026-11-06，已完成且已验证：定向范围）**：前端按稿件会话 FIFO 排队单句/选区请求，
  在翻译配置检查前锁定启动状态；同一句/相同范围去重，上一条完成写回或失败后才启动下一条。
  ASS 重建会替换行包装对象，排队条目先按引用、再按唯一原时间范围定位；已删除或不能唯一定位时跳过。
  沿用 `/rerecognize` 启动与 `/reidentify` 轮询，后端单项目互斥不变；轮询防重入，切稿清队列并使在途回调失效。
  反思纠错写回复用同一输入保护；排队单句等待既有批量任务收尾。队列属于当前页面，不持久化到磁盘。
  发起请求后条目仍在队列里，收到服务端受理后才移入进行中区域。

- **按日志合并的保护范围（2026-11-06，已完成且已验证：定向范围）**：操作日志可携带
  `scope:{version:1,global,ranges:[{start,end}]}`。后端仅保留有效的非负时间范围，最多 32 个；
  超量、缺失或非法范围按全局影响处理，不能授权自动覆盖。前端在操作发生时记录范围，避免行号随分句/删除变化；
  整块拖动记录移动前后范围，列表删除与时间轴删除共用一次记录，SRT 行编辑也记日志。
  旧日志有明确时间时使用时间范围；只有行号或不能定位的批量记录保守要求人工核对。
  合并前等待待写日志确认并读取完整本稿日志；读取失败、切稿或稿件内容变化时停止应用。
  沿用 `/api/projects/:id/oplog`，没有新增后端依赖或用户素材上传接口。

- **稿件操作日志（2026-11-06，已完成且已验证：定向范围）**：`oplog.json` 继续随项目保存，
  不再按 500 条裁剪；既有被旧版裁掉的历史不能凭空恢复。每条操作记录计一次，批量动作沿用其原有记日志粒度。
  `appendOpLogs` 每批只读写一次、原子替换；客户端 UUID 用于请求重试去重，旧记录无 id 仍原样保留。
  写入及编辑器读取使用严格模式，损坏文件报错而非当空文件覆盖。`GET /api/projects/:id/oplog`
  默认返回全部 entries 与 `stats:{total,byAction}`；limit/offset 分页只限制显示，until/snapshotTotal
  固定翻页基线，期间新追加不会让旧页重复或漏项。主页近 7 天统计仍沿用原接口与时间窗口。
  前端队列在记录时绑定 projectId，普通提交等服务端确认、失败保留原队列/id；隐藏/关闭用 Beacon 补发。
  导出先等待全部在途/待写批次完成，再取完整记录；失败不生成缺项文件，切稿期间不混入另一稿件。

- **下载登录态隔离与 Chromium Cookie 故障（2026-11-06，已完成且已验证：定向范围）**：
  `prepareFetchCookies` 统一链接解析和实际下载的认证选择；B 站只用 B 站 Cookie，YouTube 优先使用导入的
  Netscape 文件，否则用所选浏览器。修复已保存 B 站 Cookie 时误覆盖 YouTube 浏览器来源的问题。
  YouTube 导入经 `normalizeYoutubeCookies` 校验（256KB、7 列、域/字段/控制字符），只保留 YouTube/Google
  相关域，密文写 `fetch.youtubeCookiesEnc`；GET 只回是否保存和时间。明文不进 argv，按请求写随机目录，
  成功/失败后清理；不读取测试机真实浏览器数据库、不关闭浏览器或改浏览器保护设置。
  Python 只在明确的浏览器 Cookie 复制/解密故障时对 YouTube 未登录重试一次，保留格式/代理/下载模式。
  显式 cookies.txt、不相关 HTTP 错误不重试；登录资源未登录仍失败时给中文操作提示。
  logger 不再提前发 error 事件，最终失败统一由异常分支输出，避免重试成功仍被 Node 判失败。
  成功返回 `meta.cookieWarning`，probe 转为顶层 warning 供两个链接解析入口提示本次使用未登录方式。

- **初稿逐词偏好**：本地、链接与已有项目创建统一由 `draftKaraokeOptions` 校验并保存
  `meta.draft.karaokeStyle/karaokeSweep/karaokeBase`；写字幕时读取同一份项目偏好，
  k 走单事件、kf 走扫过标签，有词时间的短初稿保持该形态，无词时间的句子保留整句。

- **后端与模块边界**：`server.js` 仍保持单文件与零 npm 依赖；根目录不建 `package.json`，
  继续由真实 Node 22 同步 `require(esm)` 复用原生前端 ESM。Electron 封装逻辑只放在 `desktop/`。
  旧 SEA 入口 `editor/scripts/sea-launcher.cjs` 的 `Module._compile` / 相对 `require` 限制保留为旧链路说明，
  不是当前 Electron 后端的加载方式。
- **桌面 payload 与可写 root**：`stage.mjs` 按白名单和引用关系收集 `editor/`、`asr/` 源码及四个 vendor 文件，
  排除 settings/projects/videos/models/运行时/logs 与旧 SEA/托盘脚本，不整目录打包用户环境。
  `security.cjs` 在任何复制之前校验 manifest 的逐文件 SHA-256、路径边界及链接；`backend.cjs` 另校验
  随包 Node。只将可信代码与渲染资源同步到 `dataRoot`（安装版为程序目录，开发版默认
  `build/electron-dev-data`，测试可显式覆盖）；`app.getPath('userData')` 指向其 `.profile/`，不复制或删除用户数据。
  后端的入口、cwd 与所有现有 ASR/tools 相对路径仍在同一个可写 root，无需重构路径布局。
- **旧版用户状态继承（2026-11-02）**：`desktop/migration.cjs` 只迁移用户状态——`asr/settings.json`、
  `asr/perf-result.json`、`asr/.qwen-runtime-ok.json`、`asr/models`、`asr/runtime-python`、
  `asr/runtime-vibevoice`、`asr/whisper.cpp`、`asr/crispasr`、`asr/faster-whisper-xxl`、`asr/ytdlp`、
  `asr/logs`、`asr/.venv`、`projects`、`videos`、`samples`、`logs`、`tools/ffmpeg`；不迁移 `editor/`
  旧应用源码。复制采用临时文件 + 流式 SHA-256 校验 + 原子重命名，只补缺、不覆盖当前文件、不删除来源，
  目录包含关系与符号链接直接拒绝，失败时启动报错而不是以空数据继续。实际复制的新设置/项目 JSON 会把
  `modelsRoot`、`pythonExe`、`models.*`、`video.path` 中指向旧根目录的绝对路径改写到新安装目录；
  外部盘符路径与未复制文件不动，源文件保持原值。首个 Electron 版的 Chromium
  `Local Storage/leveldb`、`Preferences`、`Secure Preferences` 在 Electron 初始化前整目录搬入 `.profile/`；
  目标 LevelDB 已存在时整目录跳过，避免两个 profile 的文件交叉混合。
- **桌面启动与回收**：`backend.cjs` 用随包真实 Node 22.12+fork `server.js --no-tray`，
  禁止 Electron 内嵌 Node 替代。监听后发送 `subfabric-ready` IPC（实际 port/pid/version），父进程校验 PID、
  版本与实际端口，再核对 `/api/version`；默认 `8325`，`SUBFABRIC_DESKTOP_PORT` 覆盖，测试 `0` 临时端口。
  退出先带自有控制 token 请求 `/api/quit`，失败用 `subfabric-quit` IPC；IPC 断线同样触发后端 shutdown，
  收回自有 ASR/项目任务与子进程，不按端口杀未知进程。启动限时 30s，quit 请求限时 2s，等待退出 6s
  后收自有进程树；后端 shutdown 另有 4s 退出兜底。
- **铁律：跨请求状态必须放模块作用域**——`prepareJobs`、`draftJobs`、`pendingAsr`、`draftProcs`、
  `asrWaiting`、`asrActive`、`draftAsrSlots`、
  `draftAborts`、`rerecogJobs`、`projProcs`、`MEDIA_ALLOW`、`mediaMetaCache`、`logBuf`、`logClients`、
  `lifeClients`、`dlState`、`CHILDREN`、`realignJobs`、`diarizeJobs`、`subtitleCommits`、`deletedProjects`。
  放进路由段函数等于每请求重置。
- **路由结构**由 `SIMPLE_ROUTE_MAP` 和 `API_SECTIONS` 定义。按前缀分发项目、协作、媒体、
  识别、翻译、下载、存储、日志与更新等请求。项目与操作日志共用 `handleProjectsRoutes`。
  未匹配的静态请求受 `staticResource` 白名单和路径检查约束。
- **Windows 更新数据流**：Electron 主进程通过自有 Node IPC 推送更新快照并接收四种固定指令（检查、启用、停用、安装）。
  `GET /api/desktop-update` 返回状态，`POST /api/desktop-update/<action>` 接受指令。
  仅 Windows 打包版启动更新器。主进程只为自身 Studio 顶层窗口对这些端点的同源请求附加本机控制 token。
  更新源、缓存路径、校验与安装均由主进程控制。自动检查偏好写入 `.profile/update-settings.json`。
- **Electron 下载登录**：Studio 的同源主帧经 `/api/fetch/bilibili-login` 发起登录和读取进度。主进程以临时
  Chromium 会话打开 bilibili 官方登录页，仅接收该会话中属于 bilibili 的根路径安全会话 Cookie。
  凭据走带控制 token 的独立回环请求，Studio 只收到状态。后端到 bilibili 验证登录成功后才通过
  `secret-store.js` 加密保存，沿用现有视频下载设置；关闭、失败、超时均结束窗口并清理临时会话。
  登录窗口与 Studio 分别执行各自的导航策略，关闭外部弹窗、网页权限、文件下载和 Node 集成。
- **YouTube 登录态**：用户可从设置打开系统浏览器和手动导入自己的登录文件，导入内容沿用加密存储与下载链路。
  Google OAuth 要求使用受支持的浏览器。当前未接入 Google 应用授权，设置页没有自动取登录态入口。
  已有浏览器来源配置可通过「清除 YouTube 登录设置」取消。
  FlowFetch 的内嵌账号流程依赖绕过 Google 的登录客户端检查，访客会话也不提供账号权限。官方 OAuth
  可以在外部浏览器授予 Data API 权限，无法提供现有下载链路使用的网页登录态。因此暂无可直接迁入的自动账号流程。
- **安全基线**：Host 必须回环；有 Origin 的读写请求校验明确集合，无 Origin 的写请求须带
  `X-SubFabric-Token`；`/__test/` 仅 `SUBFABRIC_TEST_MODE=1` 启用；`safeJoin` 解码后归一化并补路径
  分隔符边界，拒绝编码穿越。
- **依赖下载国内回退**：模型、说话人分离、运行时、ffmpeg、Python/get-pip、PyTorch CUDA 轮子与渲染依赖
  都按「官方源优先、国内镜像兜底」串行尝试。GitHub / raw.githubusercontent / api.github.com 统一经
  `gh-proxy.com`、`gh.con.sh` 前缀代理；HuggingFace 默认 `hf-mirror.com`，失败回退官方源；内置 Python
  已有华为云镜像，get-pip 增加阿里云镜像；PyTorch CUDA 安装追加阿里云 `pytorch-wheels` find-links；
  ffmpeg 的 release API 与资产 URL 同样走 GitHub 镜像，最后保留 gyan.dev；`fetch-vendor.js` 的 libass
  与 Noto 字体增加 fastly/gcore jsDelivr 及 GitHub raw 代理。镜像只做透明前缀，不改变文件内容校验。
  `tests/download-mirrors-test.mjs` 覆盖候选源生成与各入口接线；真实弱网/被重置环境未复现验收。
- **打开稿件的加载路径（2026-10-26 优化）**：`openProject` 先 `flushSave()`，再**并行**取
  项目元信息与 `subtitle`。稿件库展开时并行读取字幕，超过或等于 524288 个 UTF-16 码元的 ASS/SSA
  在 Worker 中清理、解析、修复并分析逐词事件。整批传回后恢复 AssDoc 原型，保留事件与句子的共享引用。
  等转场结束并复核路由与代次后，
  再同步装入文档和重建时间轴，等待期间隐藏上一稿的列表与轨道。ASS 只做轻量的 `Dialogue:` 行校验（旧实现 `new AssDoc(text).events`
  把 3~4MB 稿件完整解析两遍）。随后**先装项目身份/保存基线**，同步启动视频、peaks、音频源，
  最后才 `routeSub()` 复用后台结果或就地解析，并执行 `rebuildItemsAndLanes` —— 旧实现先建一次列表、
  `__realignRefresh()` 又整份重建一次；现在 `realignSkip` 在第一次构建时已可读。
  `loadPeaks()` 合并并发请求（video 与 prepare 两条路径同时要 peaks 时只下 1 次）。
  `setAss()` 末尾不再同步 `assPlayer.load(serialize())`，改由 `scheduleAssRender()` 在
  **首帧绘制后**再序列化并初始化 libass（期间换稿由代次作废），编辑器/字幕列表先出现。
- **在线获取与播放源**：创建初稿和导入字幕共用「在线获取」开关，默认关闭。关闭时从 Bilibili /
  YouTube 链接下载完整视频到项目 `video/`，识别与播放都使用本地文件；开启时 `fetch_cli.py --audio-only`
  只选独立音轨到 `online-audio/`，供音频与波形重建，画面使用 `playbackSource` 在线播放。导入字幕允许不选
  本地视频、只提供链接；两种模式都可继续既有 prepare/初稿流水线。`project.json` 的 `playbackSource`
  只保存原链接、平台、分 P 与标题。`POST /api/projects/:id/playback-source` 写绑定，空链接解除绑定，
  保留原有项目媒体及字幕。播放器始终优先使用仍存在的本地视频，其次在线源，再退回项目音频；都没有时
  提示导入视频或绑定在线源。项目播放器经 `/playback` 拿同源轨道地址，由本机服务按 Range 转发来自该平台
  允许的媒体 CDN 的数据。画质上限为 1080p60，按分辨率、帧率降级，在同一排序中比较合并流与分轨，
  能读取 Range 的轨道才用于播放。视频直链只驻留在有上限的短期缓存，失效后重新解析。在线播放沿用下载
  设置的登录态和 HTTP(S) 代理。硬字幕和视频导出仍使用本地视频文件。
- **后台补下载视频**：编辑器设置仅在「有在线源且本地视频不存在」时显示下载行。`POST /api/projects/:id/video-download`
  接收画质并启动独立媒体任务，`GET` 返回 `mediaFetch` 与 `videoExists`；任务不推进 ASR，完成后写 `meta.video`，
  下次进入稿件自动切本地播放并隐藏下载行。运行态放模块作用域 `videoDownloadJobs`，删除项目会同时清理登记；
  服务重启后残留 running 状态在视图中标记为中断，可重试。隔离接口测试 `tests/online-fetch-test.mjs` 使用假下载
  内核覆盖默认关闭、仅音频、完整视频、状态查询与错误参数；真实网络下载和浏览器交互另行验收。
- **协作共享播放**：开房时读取稿件绑定的在线源，也可由主机勾选使用稿件已关联的本地视频。房间快照公布是否有播放源，
  获准成员以房间身份读取清单。播放器用与房间身份分开的临时凭证请求同源媒体 Range，离房或关房时撤销访问。
  在线源共用主机的解析缓存及下载设置。本地视频按开房时记录的文件身份读取，换文件或改写后拒绝新的范围请求。
  房间端点从稿件元数据定位文件，播放清单仅公布文件名，客户端使用原生解码。
- **初稿流水线**：创建 → 下载（`startFetchJob` → `asr/fetch/fetch_cli.py`，10 分钟无输出看门狗）→
  prepare（ffprobe → ffmpeg 抽 `audio.wav` + `peaks.bin`；**ASR 默认用原声 `mode='raw'`**，降噪版实测会让
  Whisper large-v2 的 WER 从 8.70% 升到 11.02%）→ ASR（Faster-Whisper-XXL / Parakeet NPU /
  Parakeet Vulkan / Qwen3-ASR + 对齐 / WhisperX large-v2 + wav2vec2 对齐 / 必剪 / 剪映；CUDA Parakeet、Whisper large-v3-turbo、
  Multitalker、双引擎、VibeVoice 已于 2026-10-21 停用）→ **术语表拼写修复**（`glossary-repair.js`，所有引擎共用）→
- **长初稿片间并行**：走大分片路径、英语或自动语言、有可用云端 LLM、无需整片外置对齐时，
  ASR 完成每片即把绝对时间轴上的英文结果交给每个初稿各自的 FIFO 队列。识别按片继续，队列
  每次仅处理一片，使用现有静音优先切批向 LLM 请求标点。非末片在字幕软折前保留整句尾句，
  带入下一有词分片重分句。其余内容立即分批译成中文，继续使用前文和已有译文作为上下文。
  最后一片收尾后一次性写入分句结果及已有译文，按原流程接说话人处理和字幕生成，未译行走已有补译流程。
  取消同时终止队列请求。分句失败保留原始识别结果，重试可从原始识别继续。单片、明确选择其他语言、
  需要整片外置对齐的初稿沿用原流程。真机样本为 57 分钟原声、Whisper large-v2 CUDA 和 DeepSeek，
  并行调度原型墙钟 632.2 秒，同次任务各阶段串行回放 876.8 秒，耗时低 27.9%。长尾句实现另用
  真实跨片边界和自动化回归验证，耗时数据不包含说话人分离与字幕写入。
  语义分句 `reseg`（所有引擎必经）→ 可选 `diarize` → 写字幕（逐词 ASS 或 SRT）→ LLM `translate`。
- **语义分句失败**：每批首次未取得有效标点后最多自动重试三次，日志显示重试序号与原因。截断拆批共享计数，只有思考文本且输出额度用尽时逐次提高额度。重试耗尽后，初稿和选区重新识别在分句阶段报失败，显示失败批次及接口错误。
- **思考档位与分句提示词（2026-12-02）**：方案内新增「翻译思考档位」「分句思考档位」，可选 跟随默认/低/高/最高。
  思考全程开启，档位只控制思考时长；留空不发送任何参数，保持服务商默认（DeepSeek 与商汤默认最高档）。
  OpenAI 兼容（含 DeepSeek、商汤）发 `reasoning_effort`，Anthropic 发 `output_config.effort`，非法值夹空。
  分句提示词从 `reseg.js` 的内置常量改为方案内可见可编辑（`resegPrompt`，留空用内置），
  整稿、分片、选区重识别三条通路统一取用；重试仍换内置严格提示词。回归见 `tests/llm-effort-test.mjs`。
- **LLM 用量账本（2026-12-02）**：`llmChat` 读取 `usage`，按 `kind` 分别累计调用数、输入/输出/思考 token，
  失败请求与译文格式不合规单独计入浪费。每轮分句与翻译在处理日志输出「本次用量」，
  `GET /api/translate/usage` 给出服务启动以来的总账。此前完全不读 usage，花费不可见。
- **请求预算（2026-12-02 修）**：确定性失败不再重试。`http`（Key/模型名/地址错）与 `content_filter` 一次判死；
  翻译遇到 `http` 直接停下整轮（已译行保留），内容审核只跳该批。格式/空回复换严格提示词各试一次，
  不再重复同一份提示词；拆批只服务格式类失败且最多两层，限流与网络故障不拆批。
  实测 100 行 / 每批 25：确定性 400 从 48 次请求降到 1 次，格式失败从 112 次降到 28 次。
  分句同样对确定性失败一次判死。回归见 `tests/llm-request-budget-test.mjs`。
  口径参考 MIT 项目 `llm-subtrans` 与 `chatgpt-subtitle-translator`。
- **本稿件翻译方案（2026-12-02 修）**：`meta.translateSchemeId` 与 `meta.translateOverride` 只作用于本稿件，
  `translateCfgFor(id)` 解析，未选则跟随全局默认。新建页选择随创建请求带上，详情页选择与「高级」参数
  走 `POST /api/projects/:id/translate-config`，都不再写全局 `translateSchemeId`；批量流程也不再先切全局再切回。
  分句、翻译、分片后处理、角色推断、术语表校对、选区重识别全部按本稿件方案取配置。
  回归见 `tests/project-scheme-test.mjs`。
- **时间词不是行号（2026-12-02 修）**：`parsePunctTextReply` 容忍模型回显输入编号（`12. word`），
  但原先无条件剥掉 `\d+[.):、：-]` 前缀，把 `2:30` 剥成 `30`、`10:40` 剥成 `40`。模型明明复述正确，
  却判「未返回本批可用的标点」，同一批次每次都失败且换模型无效。现在只有剥掉前缀后正好等于本格该出现的词才剥。
  回归见 `tests/reseg-time-token-test.mjs`。排查这类失败可用 `SUBFABRIC_LLM_DEBUG=1`，
  但它只转储空回复/截断/思维链；「有回复但解析不通过」需按 `askBatch`的提示词与词表重放该批次取原始回复。
- **碎片 token 被连写（2026-12-07 修）**：词表里的 `%` `,000` `-ing` `'all` 是 whisper 从
  `100 %` / `1,000` / `Elytra-ing` / `y'all` 切出来的碎片，模型只会写成 `100%`，不会把 `%` 当独立单词复述。
  旧实现要求逐词全等，于是 200 多词里只有这一格对不上也整批判废；同一批每次重试都拿到同样的连写，
  断点续跑又永远停在这一批（实测 4 小时稿子卡死在第 35 批，模型回复本身完全正常）。
  现在 `joinedCut` 允许把连写 token 拆回两个词，但**两半都必须逐字对上相邻源词**；数字之间的 `,` `.`
  按千分位/小数点留在后一段（`1,000`），其余标点留给前一段（`Wait,Go`）。另外最后一次重试给
  「复读 / 漏词」各 2 格额度（漏掉的词仍在词表里，只是没拿到标点，字幕文字不会少），
  解析失败的错误信息带上第一格失配（第几词、原词、模型返回）。回归见 `tests/reseg-join-test.mjs`。
  排查提示：`LLM 语义分句` 的失败日志若只有「未返回本批可用的标点」而没有括号里的失配明细，
  说明命中的是更早的构建；带明细的那版会写清是哪一格。
- **OpenAI（ChatGPT）方案**：内置 `openai` 预设指向 `https://api.openai.com/v1`。新一代模型只接受
  `max_completion_tokens`，传 `max_tokens` 会 400；推理模型也只接受默认 `temperature`，因此对 OpenAI
  官方主机（含自定义方案指向 `api.openai.com`）改发 `max_completion_tokens` 且不传 `temperature`，
  与 Anthropic 的既有口径一致。其他 OpenAI 兼容网关仍发 `max_tokens` 与方案温度。
  接口地址粘贴完整端点时归一化：`/chat/completions`、`/responses`、`/models` 结尾都还原成基址再拼接，
  不会重复拼成 `/chat/completions/chat/completions`。翻译方案的 Key 与语音识别的 OpenAI Key 各自独立存储。
- **思考输出只作过程，不作结果**：分句与翻译不向服务商发送关闭思考的参数，模型照常思考；回复只取 `message.content`，
  `reasoning` / `reasoning_content` 永不参与标点或译文。思维链与正文共用 `max_tokens`，因此分句和翻译在按量估算之外
  额外预留 32768 思考余量，上限 131072，正文为空且 `finish_reason=length` 时逐轮翻倍；分句请求超时放宽到 300s。
  限流按分钟窗口退避（30s 起逐轮加长，尊重 `Retry-After`），且属于「没拿到输出」，不占用三次内容重试，
  最多等 30 轮；等待期间取消立即生效。
  DeepSeek 与商汤网关走同一套口径。
  初稿保留识别结果供重试，仅复用采用当前格式且完整成功的检查点。详情页分句失败提供重试。
- **断点续跑只按词表作废（2026-12-02 修）**：`reseg.json` 的复用判据是词表指纹与断句模式，与模型无关；
  落盘时也只在这两者变化时清空批次，模型只作记录。此前落盘额外比较模型，换方案重试会清空上一轮的批次，
  而本轮跳过的批次不回写 —— 实测 104 批跑到第 37 批失败时断点有 30 批，换模型重试后只剩本轮新做的 6 批，
  下一轮又从第 1 批重来。回归见 `tests/reseg-checkpoint-test.mjs`（换模型保留断点、只补未完成批次、词表变更才作废）。
- **OpenAI 云端语音识别**由 `editor/server.js` 内的 `transcribeOpenAiAudio` 对接 `gpt-transcribe`。
  初稿与选区重识别均由 asr-chunks.js 规划约 60 秒一块，优先选择允许区间内接近目标的静音中点。
  每块长 30–120 秒，整段不足 30 秒时直接上传。没有合适静音时按目标切分，保持时间连续。
  各块转 MP3 后按每稿最多 6 个请求并行上传，向接口传入英语语言提示 `languages=["en"]`。
  第一轮遍历全部待处理块，第二、三轮只重试未获得文本的块。
  初稿的 asr-chunks.json 记录分块边界、每次尝试的结果、请求 ID、HTTP 状态、回报用量和实际识别模型。
  三轮结束后集中处理剩余块，默认依次尝试本机已就绪的 Qwen、Whisper、Parakeet，使用对应识别并发池。
  `GET/POST /api/asr/openai-fallback` 读取本地候选或保存启用状态与模型顺序，转录启动时读取该配置。
  缺少配置时使用默认顺序。新候选加入末尾，已失效候选从保存顺序中移除，未就绪模型运行时跳过。
  关闭回退后，未得到文本的分块仍记录诊断并停在语音识别阶段。
  凭据缺失或权限、余额报错时提示修复配置。任一块耗尽本地回退后仍无文本，初稿停在 ASR 并提示重试。
  手动重试复用同一音频及切分计划中已成功的块。初稿与选区重识别固定使用 Qwen3-ForcedAligner
  先取得真实的逐词时间，并以词的边界确定分句时间；初稿输出逐词 ASS。对齐器未就绪时停止在上传前，
  对齐器在音频切分点外给出的末词时间可能被裁成零长。有可用语音锚点且段内有足够空间时，
  按厘秒在实测范围内分配这些末词的时长，保留转录文本。整块音频低于 16-bit PCM 的 −88 dB 门限时，
  不上传也不回退本地 ASR，分块报告记录 `silence`。从旧 `asr.json` 续跑时，未对齐且整块满足同一门限的转录也会跳过。
  分块对齐不完整时保存已对齐的段、记录失败区间和可用的对齐说明，并停在分句前。重试从缓存中未对齐的段继续。
  已完成的 SRT 仍可打开和续译。
  OpenAI 云端识别使用独立 API 项目 Key，
  向云端发请求时不占用本地识别并发名额。凭据由 `POST /api/asr/openai-key`
  保存或清除，使用 `secret-store.js` 加密；状态接口只返回配置是否就绪。
- **初稿结构**：`reseg.js` 拆分粘连的英文与数字，保留千分位、小数和可辨认的型号。
  长句强制分行时，紧贴的数字和常见计数单位留在同一行。逐词 ASS 由 `realign-words.js`
  先定句界，`k-line.js` 再按厘秒分配连续、非重叠的词界，颜色高亮与旧版卡拉 OK 共用这套边界。
  句内时间不足时保留整句文本。通过真实 Whisper large-v2、Parakeet Vulkan 和 Qwen CUDA 短片段
  验证结构，未对全模型或全片识别准确率作验收。
- **桌面大模型方案**：初稿写出后，有可用方案即自动进入翻译流程。沿用稿件或批量队列选中的方案，
  旧配置中的自动翻译开关不再参与决定。热词分析通过当前翻译方案调用 LLM。LLM 分角色与反思纠错暂时停用；
  说话人分离、手动或自动逐词重校仍各走已有链路。
  方案编辑器用 `POST /api/translate/schemes/models` 按服务商协议查询模型 ID。
  已存 API Key 仅在服务商与有效接口地址一致时复用，模型列表响应只带模型 ID。
  每个方案使用一份术语表。旧术语分组汇入时保留各组独有词条，同一原文的冲突按旧选中分组优先。
- **批量初稿独立页（2026-10-27）**：`#/batch` 新页面，不再用项目列表弹窗。点「＋ 添加视频」一次选多个
  文件进入**本地队列**；每条显示状态/进度/项目，提供单独「设置」按钮（模型、翻译方案、逐词/对齐/
  区分说话人可逐条覆盖，空=跟随默认）。右侧默认设置含模型、翻译方案、逐词/对齐/说话人/自动处理。
  点「开始处理」按队列**串行**执行：上传 → 创建项目（`POST /api/projects`，`draft:true`）→
  轮询 `/api/projects/:id/draft`，一个完成/失败才下一个，不并行抢显卡；每条可失败而不中断队列。
  翻译方案逐条切换，批量开始前记录当前方案、全部结束后恢复。刷新会清空尚未开始的队列，已创建项目
  不受影响；支持停止（当前视频处理完后不再开始下一个）。
  旧的 `POST /api/projects/batch-draft` 接口与项目列表弹窗代码保留兼容，但入口已改为本页。
  `tests/batch-queue-test.mjs` 覆盖独立页、队列、全局/单条设置与串行接线；`batch-draft-api-test`
  继续覆盖旧接口。
  **主页入口**：Material You 宽屏工作台第二行依次为「全部稿件」（一列）、「新建稿件 / 批量初稿」
  （组合卡两列）、「全局设置」（一列）。窄屏分行显示。保留首页快捷卡，侧栏去重规则只作用于旧入口。
  批量初稿进入 #/batch，全局设置进入 #/settings。
- **波形包络分桶（2026-10-26 修）**：`attachPeakCollector` 每桶采样数必须用**整数相位累加**
  （`phase += rate`，满 `inSr` 减掉并 flush），不能写 `dur * inSr / (dur * rate)` 再比较 `++inBucket >= spb`。
  2700.502333 这类时长会算出 `160.00000000000003`，第 160 个采样比较失败 → 实际每桶 161 采样；
  前端按 `rate=100`（10ms/桶）换算，包络整体短 1/161，45 分钟片尾少约 17 秒波形，且越往后越提前、
  与字幕错位。旧 `peaks.bin` 由 `metaView` 的 `peaksCoversAudio` 对照同项目 `audio.wav` 字节数校验：
  覆盖时长短超过 0.3% 即 `hasPeaks=false`，打开项目时自动走 prepare 重提取（不会误伤音轨本身比视频短的项目）。
  `tests/peaks-span-test.mjs` 覆盖 160 采样/桶、末尾残桶与真实项目短包络判定，`tools/peaks_e2e.mjs` 覆盖桶覆盖时长。
- **极端断句**：项目初稿 `draft.extremeReseg` 选择启用。映射模型补出的英文逗号、句号、问号、感叹号、
  分号、冒号、破折号和省略号后，在每个边界另起一条字幕。实际词间停顿超过 0.5 秒也会另起一条，
  保留单词短行与原逐词时间。
  仅有块级时间时按文本位置估算句级时间。普通分句仍按原规则工作。
- **语义分句的短碎片（2026-10-23 修）**：`groupResegWords` 只按句末标点 / >0.8s 停顿断句，
  之后 `mergeTinyFrags` 处理 <2 词且 <1s 的碎片：按**前后空档**决定并入哪一侧
  （句内词间停短、句间停长），离上一句更近就并回上一句；首组只能并进下一句、末组并回上一句。
  旧实现一律并进下一句，实测把问句后面的「,Spoke」推给下一句，改了下一句的文本和时长。
- **流水线状态**写 `meta.draft`（`running` / `paused` / `error` / `done`），前端轮询
  `GET /api/projects/:id/draft`；防重入用 `draftJobs.has(id)`，每步统一走 `safeDraftStep`
  （同步异常与 async reject 都收）。
- **识别并发**由 `editor/server.js` 的同进程队列管理，初稿、选区及批量重识别、本地模型测速共享名额。
  Whisper（含 WhisperX）和 Qwen 各含 CUDA/Vulkan 版本，各最多 2 个且合计最多 3 个；Parakeet 的各版本共享 4 个独立名额，
  其他本地引擎各最多 2 个，必剪和剪映不受限制。等待中的任务按可运行顺序补位，排队满 2 小时可重试。
  长音频按整项识别占一个名额，识别与随附对齐结束后释放。语义分句、说话人处理、写字幕与翻译在池外运行。
  项目删除和应用退出会取消仍在等待的任务。`tests/asr-concurrency-test.mjs` 用隔离 HTTP 服务和受控识别结果
  验证容量、失败后补位、等待时删除及语义分句释放名额。
- **项目内操作**统一为 `/api/projects/:id/<action>`：`info`(PUT 改名)、`retry`、`skip`、`rerecognize`、
  `translate`、`draft`、`subtitle`、`relink`、`prepare`、`peaks`、`audio`、`realign-full-apply`、
  `glossary-review`、`glossary-apply`、`diarize`；`DELETE` 无 action 即删项目。
- **本机原生选取（`/api/pick`）**：`nativePick()` 用 PowerShell + WinForms 打开系统文件/文件夹对话框
  （现服务**音频 / 目录**选择），结果经临时文件回传。属性窗体是**真实显示**的 1×1、近乎透明、
  屏幕中心、**非 topmost** 窗口；对话框出现后由 Timer（60ms，约 2.4s）找到它（`#32770` + 标题 +
  本进程 PID）：若被上次遗留的“最大化”状态套用就 `SW_RESTORE` 还原成普通窗口（最大化时拖不动），
  并用 `AttachThreadInput + SetForegroundWindow` 补一次前台激活。这样它只像浏览器自己的选择框那样
  浮在应用上层，切到别的 app 会让位，不会一直压在所有窗口之上。35s 超时/异常返回 `fallback:true`，
  前端改用浏览器 `<input type=file>`。
- **视频选择走浏览器文件框**：新建项目选视频、重新关联视频都用 `<input type=file>` +
  `/api/upload-video` 落盘（与选择字幕/导入项目包**同一个窗口**），不再调用 `/api/pick`。
  代价是视频会复制一份进程序目录；落盘后与本地路径同构，`video`/`relink` 逻辑不变。
  同名上传用 `openSync(..., 'wx')` 原子预留文件，再交给写入流；仅 `EEXIST` 时换下一个名称，
  避免并发请求同时通过 `existsSync` 后覆盖同一文件。响应字段及媒体白名单登记保持原契约。
- **逐词时间重排**（单条 `/realign` + 全片 `/realign-full`）：语义是“文本已确认，只量时间”。
  只调用 **Qwen3-ForcedAligner**：CUDA 用 `asr/qwen_align.py` 批量 worker（一次加载、按切片对齐），
  Vulkan 用 `CrispASR --align-only`；结果经 `align.js` 做 token 映射/单调性修正。**不跑 ASR、
  不改文本、不改整句起止**；对齐失败保持原时间，不回退 ASR。文本不确定走独立的 `rerecognize`。
  已删除 `/api/asr/realign-settings` 与锚点率/置信度门槛。
  - **Qwen 词时间挤压（2026-11-06，已完成且已验证：定向范围）**：复现了 24 个重复的实测时间戳
    经旧映射后仍被判为成功、挤在 157ms 内且 ASS 厘秒起点重复的情况。
    `realign-batch.itemResult` 现在按每行真实匹配锚点的语音跨度收敛最终词时间，逐词预留至少 1 厘秒、
    相邻不重叠；不借整句首尾空白拉伸。实测跨度容不下全部词、零长或无有效锚点时返回失败和空词表，
    保留原逐词时间；同批次的其它正常行仍可应用。单条/全片重排及初稿后对齐共用此出口，
    写回前 `applyRealignItems` 额外拒绝相交或 ASS 舍入后塌缩的旧结果。
    新增 `qwen-realign-overlap-test` 在修复前失败、修复后通过，覆盖重复时间戳、同批异常/正常行、
    轻微边界冲突、颜色/kf 写回与重载、坏结果不改原文件。本次 17 组定向回归全部通过，相关 ESLint
    0 error / 0 warning；未运行全量回归。隔离 Chromium 验证单条重排回调：坏结果不改时间轴，
    正常结果写回颜色/k 字幕后词序、文本、整句范围不变且无切片重叠；模型响应来自生产映射器的构造输入。
    本机报告 `_test/maintenance/qwen-overlap-browser-20261106.json`，不入库。
    实际 Qwen 推理尝试因工作区 Python 缺少 `soundfile` 未启动，未安装或修改运行时；
    尚无用户原片/真实模型输出上的同故障复现证据，未重打包安装版。
  - **单条排队（2026-10-23 修，2026-10-25 补最新状态）**：正在重排 A 句时右键 B 句不再被
    「正在重排另一条，请稍等」挡掉，而是把 `realignTargetKey + 文本 + 句时间` 压进
    `realignQueue`，当前这条结束后自动接着跑（重复目标会被去重）。执行时按 targetKey
    重新定位句子 —— 前一条重排会重建条目对象，写回旧对象会把结果写丢；切稿件时队列整体作废。
    **轮到某条时先 `refreshRealignTarget()`**：按行对象 → 开始时间 → targetKey 依次定位当前句子，
    用**最新**的文本/时间提交对齐（内容被改过时提示「已按最新文本重排」）；行被删除/拆分才跳过。
    这样排队期间编辑字幕不会让这条拿旧文本对齐或报「排队期间已改动」。
  - **仅逐词异常行重校对**：右键「全片逐词重校对」→「仅逐词异常的字幕…」。前端 `wordAnomalyKeys()`
    收集「逐词缺词/多词、词重叠」的行（`enWordCount !== enTokenCount`、`enOverlap`、badReason 含「逐词」），
    确认后随 `/realign-full` 传 `onlyKeys`（开始时间 toFixed(3) 数组）；服务端与 skip/region 一起过滤，
    没有可重校的行时明确报错。
  - **异常行必须能应用（2026-10-26 修）**：异常的定义就是「逐词数 ≠ 文本词数」，
    旧 `applyRealignItems` 却要求对齐结果的词数等于**旧逐词表**，于是 265 条异常全部
    `skipped`，界面只报「已重排 0 句（265 句没对上）」。现在 `onlyKeys` 流程传 `repairWords`：
    按 `splitEnglishWords(文本)` 校验对齐词序列（与坏行判定同一口径），一致就**采纳新词序列**
    并重建切片（文本不动）；词序列对不上仍拒绝。同时去掉「整份稿件 revision 必须等于作业开始时」
    这道全局门槛 —— 改为逐条 `targetKey`（文本/起止/词序）核对，别处的编辑不再
    让整批写回失效；若一条都没写进去，预览不收起并说明原因。
    `tests/repair04-realign-test.mjs` 覆盖严格模式拒绝、修复模式采纳与错误词序列拒绝。
  - **全片应用 0 句 / 保存后行号漂移（2026-10-26 修）**：`realignTargetKey` 以前包含
    `events.lineIdx`，保存后事件行号可能重新编号，而文本/时间/逐词都没变，导致 232 句整批失配
    （用户截图「没有可应用的行：232 句的词序列与当前文本对不上」）。现在 key 只含
    style/proto/start/end/text/词序列；若 key 仍因逐词刚被修过而失配，则用服务端返回的
    `start + end + text` 唯一找回该句，再用**当前**词序列做 `sameAsOld` / `repaired` 核对
    （词真被改过仍拒绝）。0 句提示改为「与当前字幕对不上（文本/时间/逐词可能已改动）」，
    避免把所有跳过都误报成词序列问题。`repair04` 新增「旧 key 失配但起止+文本未变仍应用」断言。
  - **初稿末词尾巴**：本地 Whisper v2 的末词终点常比真实收音早 100~200ms。`buildDraftSubtitle` 调
    `writeSubtitle(..., { tail: 0.15 })`，每句结尾补 0.15s（不超过下一句起点）；`writeSubtitle` 的
    `tail` 默认 0，SRT→ASS 等路径不会越出原片区间（有 `srt-ass-e2e-test` 断言）。
  - **初稿首末词时间（2026-10-23 修）**：`writeSubtitle` 生成逐词 ASS 时，句块时间取
    首词实测起点和末词实测终点（`realign-words.js` 的 `wordSpanRange`，±1s 容差防脏数据）。
    初稿尊重语义分句确定的相邻边界，末词补尾到下一句起点为止；中英文从同一组厘秒边界写出。
    旧实现把首片硬贴 `s.start`、末片硬收 `s.end`，当 ASR 句时间比词时间早一截时，
    首词高亮与末词收音都会比真实语音早。
  - **批量化与可停止（2026-10-23 修）**：`realign-batch.js` 把相邻行合并成 ≤60s / ≤24 行、
    行间空档 >4s 断开的对齐段；CUDA/Vulkan 都按段调用，4 小时 4254 行从约 4254 次调用降到 321 段（60s 段）。
    `qwen_align.py` 每段往 stderr 写 `{"type":"progress"}`，`realignAlignBatch` 解析后映射到
    `job.pct`（3–98）；加载/死锁 5 分钟无输出会主动杀掉并报可读原因。
    `POST /realign-full-cancel` 取消作业（`taskkill /T` 收 worker），前端运行中「关闭」按钮显示
    「停止」；切稿/退出应用也会停掉。worker 同时登记 `projProcs`，并带
    `SUBFABRIC_PARENT_WATCH=1`（每秒轮询父进程句柄，**不阻塞 stdin**），避免父进程被硬杀后留孤儿 Python。
    `qwen_align.py` 与 `diarize.py` 复用 `asr/common.py` 的 `watch_parent`；Windows 显式声明
    HANDLE 参数/返回类型并在 `finally` 关闭句柄，仍在模型导入之前启动看护，不改变推理参数与输出。
    **嵌入式 Python 导入修复（2026-10-28）**：`asr/runtime-python` 的 `python312._pth` 只把
    运行时目录/site-packages 放进 `sys.path`，不包含脚本目录；直接 spawn `qwen_align.py` 时
    `from common import watch_parent` 会 `ModuleNotFoundError: No module named 'common'`。
    `qwen_align.py` 与 `diarize.py` 在 import 前用 `sys.path.insert(0, 脚本目录)` 补齐
    （`asr.py`/`asr_npu.py` 原本就有）；`tests/asr-script-path-test.mjs` 钉住顺序。
  - **SRT 稿件直接转逐词 ASS**：`/realign-full` 带 `{allowSrtToAss:true}`（只由前端在二次确认后发）
    时，`realignSource` 用 `subtitleSource` 的 SRT 行（归一标点空格后）做目标；预览内容不变。
    `POST /realign-full-apply`（只接受 `status=done` 的作业、并核对稿件版本）用 `srt-ass.js`
    把勾选/失败行合成为 segments（勾选行用对齐时间，其余按句内时长分配；纯中文行只进中文轨），
    复用 `writeSubtitle` 生成 `subtitle.ass` 并切换 `meta.subtitle`；**原 SRT 文件保留**。
  - **事后说话人分离**：`POST /api/projects/:id/diarize` 启动后台作业（`diarizeJobs`，10 分钟老化），
    `GET` 轮询。只跑 `runDiarize` 返回 `regions`/`speakers`，**服务端不直接改字幕**；编辑器按每行
    最大重叠写 `[SPKn]` + 角色色后保存。`meta.draft.speakerCount>0` 时沿用该人数，否则传 0
    （`diarize.py` 按 threshold 自动判断，`max(0, args.speakers)`）。
  - **长音频分离（4h 约 80 分钟）**：`diarize.py` 整段一次处理、不做分片；本机实测约
    20s / 音频分钟，4h ≈ 80min。`startProjectDiarize` 用 `0.335 × 秒` 预估时长：
    前端确认框显示「这段音频约 240 分钟，预计约 80 分钟」，超 30 分钟时按钮变成「仍要分离」；
    作业每 15s 用心跳更新「已用 X / 预计 Y」并按时间估算进度（真实回调更高时不回退）。
    `POST /diarize-cancel` + 进度卡右上角 ×（title「停止任务」）可中途停止；切稿/退出应用
    也会停掉。同一项目只允许一个分离作业。
- **对齐模型状态与下载**（`ALIGNER_MODELS`）：`/api/asr/status.aligners` 分开返回
  `filesOk` / `missing` / `partial` / `runtimeReady` / `needRuntime` / `blockedReason`，
  `ready = filesOk && runtimeReady && !blockedReason`。设置页「语音识别 → 对齐模型」据此显示
  「模型已下载 · 还差 <运行时>」并给「安装运行时」；文件齐全时只给「删除」，不完整时同时给
  「删除」和「下载」，不再把“缺运行时”谎报成“未下载”并留一个点击无反馈的下载按钮。
  CUDA 对齐器下载要求 N 卡（无 N 卡直接 400）；Qwen3-ASR 的「对齐」在 worker 内加载 HF
  对齐器目录，只接受 CUDA 对齐器，Vulkan GGUF 只用于非 Qwen 引擎的后对齐（前端/后端都会
  拒绝把 Vulkan 对齐器当 Qwen 的内部对齐）。`modelDirFor` 在 `settings.models` 失效/为空时
  回落到默认 `asr/models/<dirName>`；`draftOutputPlan` / `realignPrep` 在 `nvidiaCache`
  冷启动时补一次 `nvidiaGpu()` 探测，运行时缺失的错误文案指向「安装运行时」。
- **删除项目**：先 `killDraftProc` + `killProjProcs`（Windows 用 `taskkill /T /F`），再带重试逐文件删，
  `project.json` 最后删；新增读写 `projects/<id>/` 的子进程必须 `trackProjProc(id, proc)`。
- **元数据**：`updateMeta(id, mutate)` 同步读取最新内容、字段更新、唯一临时文件原子替换，
  禁止旧对象整体覆盖；跨 await 的新更新优先用它。
- **稿件封面**：本地视频抽帧、已有 JPEG 和 YouTube/bilibili 的 CDN 缩略图统一生成
  `cover.png`。在线封面进入详情或导出时生成，预览和导出并发共用转码任务。
  `GET /api/projects/:id/cover?download=1` 返回 PNG 附件，已有 JPEG 原文件保留。
- **数据文件**（`projects/<id>/`，全部不入库）：`project.json`、`subtitle.ass` / `subtitle.srt`、
  `audio.wav`、`peaks.bin`、`asr.json`、`translation.json`、`reseg.json`、`asr-chunks.json`、
  `cover.png`、`source.json`、`draft.log`、`llm-debug.jsonl`、`video/`。

- **中文译文断行**：写入 ASS/SRT 时将 `，、。` 与 `,.;:!?` 归一为空格，数字内的分隔符保留。初稿、重新翻译、
  选区重识别使用同一规则，让字幕渲染器在这些空格处断行。网址、域名和带点的英文缩写保留原文。

## 4. 前端与主题

- 打开媒体时，时间轴先用本项目的预处理时长或项目时长，收到有效的 durationchange / loadedmetadata 后以媒体为准。前台本地视频 6 秒仍无元数据时换请求地址重试一次，切换项目或媒体后旧重试失效。

- 场景翻译内可按全片或时间轴选区识别，画面可限定为当前框在播放头处的外接矩形。扫描结果临时保留，可筛选、定位、导出文本。勾选擦除后新增空译文场景，保留原文和运动关键帧。单框擦除保留已输入译文。参考帧底图随四角移动，非逐帧视频修复，快速运动、遮挡或背景切换需要手工校正。

- 桌面编辑器「设置 → 外观与特效 → 画面嵌字与场景翻译」提供「场景翻译（四角透视 / 光流跟踪）」入口。拖选矩形、拖四角或中心设关键帧，帧间线性插值，CSS 透视映射与 Canvas 纹理排版。按整片时间显示可跳转轨道，自动保存独立于字幕撤销。跟踪只重算相邻手动帧之间的自动点，失败处需手动复核。

- 视频导出与全屏 HDR 工作区共用上变换引擎选项。AI 模式保留目标峰值、曝光、字幕和 B 站补偿。设备选择仅用于逐帧推理，NVIDIA CUDA 推理与 NVENC 编码可分别选择。动态引擎显式选择 NVIDIA CUDA 后显示 `aiStrategy`，预览和导出共用。旧预设缺少此字段时补 0。只切换参数页签不触发预览。
- 「导出视频 → HDR 全窗口调色与双屏预览」在当前编辑器上打开独立模态工作区，调参后重新生成当前位置的静音短片。上方片段条定位帧，下方项目滑杆切换片段。内屏可查看原片、分屏、SDR 映射、亮度伪色及波形。CC 仅控制预览，正式烧录由 HDR 熟肉勾选决定。
- 导出视频可同时勾选 HDR 生肉和 HDR 熟肉。前端从 capabilities.hdr 获取分组、范围、预设与缺失滤镜，偏好随导出参数保存，英文高亮亮度固定跟随目标峰值。

- 桌面 `main.js` 的 `initDesktopActions` 在原控件初始化后组织样式、校对、媒体三个入口。三者复用 `#tab-settings`，用 `data-view` 筛选直接子项，保留各控件按格式与任务状态设置的隐藏和禁用条件。多栏隐藏主标签时在设置列内切换。Android 保留原生入口。
- 样式页选择稿件方案、逐词样式与画面嵌字，全局设置管理方案。校对页按时间与分句、内容与角色分组。媒体页管理视频、字幕文件与音频。顶栏「视图」提供多行轨道、高度、角色标注与编辑器偏好入口。角色栏菜单可清空标注，禁用角色后仍可在视图重新开启。顶栏导出字幕主按钮沿用 Ctrl+S，展开按钮复用字幕变体、视频、JSON 与项目包处理器。
- **画面嵌字（`editor/js/screen-overlay.js` + `screen-overlay-ui.js`）**：位于编辑器「设置 → 外观与特效」，支持告示牌（矩形或自由四角、木牌配色预设、入/出点淡入淡出）、书与笔（羊皮纸遮罩、右对齐页眉、顺延下一页）与聊天框/死亡信息（固定左下角原位深灰半透明遮罩避开画面昵称、时间切片滚动叠加、MC 常见英文死亡/进出模板）。配置写入 `[Script Info]` 私有注释 `; SubFabricOverlays: <JSON>`，由 `postprocess.js` 的 `prepareAssPresentation()` 在预览与导出时统一注入 `Layer 2`（遮罩）与 `Layer 3`（文字，`Name: sf-overlay:<id>`）；再导入时由 `stripOverlayEvents()` 剥离生成事件并保留源注释。
- 稿件卡未生成字幕时进入详情看进度或重试，有字幕时允许后台下载期间继续编辑。新建稿件的断句与置信度折叠在高级识别选项中，折叠不改变参数值。

- **方案未唱色**：保存或读取字幕方案时，若未唱色与逐词高亮色相同且未启用已唱色跟随角色，使用英文轨 PrimaryColour 作为未唱色。带方案快照的旧逐词稿在载入时同步修正同色的 SubFabricKaraokeBaseColor 与 k 行 \2c。已有独立未唱色保持原值。

- 「添加方案」在编辑副本中默认勾选重叠缩字，预览和保存共用此副本。旧稿及已有方案沿用原配置。预览和导出的超宽重叠行按词换行，换行不额外缩字。
- 字幕卡片或时间轴字幕块右键「字幕位置」。拖动画面或输入 ASS PlayRes 锚点坐标、距四边的距离，中英联动时以中文为基准并保留相对距离。可以分语言或分轴恢复。两轴恢复后去掉手工 `\pos`，重新使用原样式和事件边距。同边距双语在固定前按字号估算行距。含移动、绘图或多组位置的语言保留原排版。
  「应用于全部字幕」每次打开默认关闭。勾选后按当前语言选择遍历整份稿件，忽略列表筛选；仅同步修改轴的绝对坐标，未调整时复制两轴，复位按各句自己的默认位置计算。确认前不写入。固定坐标可能导致多轨重叠。

- 编辑器工具栏「自动布局」按窗口高大于宽切换竖屏，可手选横屏、竖屏并记住单屏偏好。
  桌面版将编辑窗口放在工作屏后，选择「双屏预览」目标屏，Esc 或「退出双屏」恢复。
  「设置 → 外观与体验 → 双屏模式保留编辑屏任务栏」仅桌面端可见，默认开启，偏好保存在本地。
  编辑中可在「双屏预览」菜单直接切换同一偏好，不重开预览窗口。
  Windows 按编辑屏 workArea 定位客户区并裁去窗口边框，无法精确贴合时回退最大化。关闭开关恢复双屏全屏。
  双屏悬停进度时间或展开倍速菜单时，播放区临时高于工具栏。原生倍速列表和自定义菜单共用同一组选项，最高 3×。
  预览屏始终全屏，退出时恢复编辑窗口原有大小、菜单和最大化或全屏状态。不改系统的任务栏自动隐藏设置。
  自动竖屏和双屏复用原有播放控件、时间轴与角色面板。可用宽度至少 600 CSS px 且启用 ASS 角色时，
  字幕页临时开启人物并排。双屏时设置和日志也沿用右栏，人物与备注保留在左侧，右栏隐藏重复的角色标签和日志备注子页。
  单屏或无左侧分栏时恢复原入口。工具栏布局选择器的高度跟随稿件库按钮。
  上屏预览显示系统箭头。切回横屏恢复原偏好。双屏可用宽度至少 600 CSS px 时，关闭人物标注或使用 SRT 会让字幕、设置、日志三栏等宽并排，隐藏三栏共用的顶部标题行，各自滚动，日志保留备注。单行轨的时间轴横跨底部；多行轨时设置、日志位于左上，时间轴和高度拖动条仅占左侧两栏，字幕列表在右侧占满剩余高度。多行轨高度上限为左上内容区预留 160 CSS px，沿用时间轴最小高度。重新开启人物标注或离开双屏时恢复原布局。
  时间轴入场动画每帧校验字幕块缓存键，切屏、尺寸或缩放变化时同步重建块位图和裁剪区域，保持与轨道底图一致。
  双屏的 SRT 与备注使用文字合成，ASS 直接取原画布。画面点选编辑需回到单屏。
  时间轴拖动分隔线与设置滑块共用高度范围。横屏沿用 45% 与 420px 上限，双屏和竖屏根据实际窗口、
  播放区、人物标题及卡片尺寸计算上限，最高时保留一整行人物，其余滚动查看。两种布局各自记忆高度，
  首次沿用横屏偏好，拉满后随窗口大小重新计算。设置等通栏页额外保留操作空间。

- 项目详情页「保存信息」左侧的「返回项目库」直达 #/home。名称未保存时先确认，保存期间禁用。
- ASS 编辑器的角色卡片和右键菜单支持删除单个角色。编辑器「设置 → 角色」可清空当前稿件的全部标注。
  关闭角色标注开关只隐藏相关功能。删除需确认，随后刷新筛选、预览和时间轴，沿用项目自动保存。
  `karaoke.js` 的 `clearRoleAnnotations` 原位更新角色前缀、Name 和整句角色主色，保留逐词事件和时间。
  新分配的颜色叠在原色之后。旧稿若只保留角色色，移除后使用 ASS 样式的默认颜色。

- Studio 以响应头发送 CSP。允许同源脚本、内置脚本摘要和 libass 所需 WebAssembly 编译，
  禁止内联事件、脚本字符串求值、嵌套页面和对象。主题仍需内联样式。外部文本进入 HTML 前必须转义。
- 图标按 `tray.ico`、`editor/assets/app-logo.png`、占位 SVG 的顺序读取。桌面确认框使用中文。
- UDP 发现仅提供候选地址，名称与身份未经认证。界面优先展示来源 IP 与端口，提醒向房主核对。
  入房仍需显式操作及房主批准。

> **前端 UI 硬约束见 [docs/UI.md](UI.md)**（主题 token 表、明暗/design/pack 作用域、弹窗/白名单/i18n 口径、
> 反例与提交前 checklist）。改 `editor/` 前端前先读它；本节约定与 UI.md 冲突时以代码为准并同步两者。

- 「大模型方案 → 添加方案」可选择「SenseNova（商汤日日新）」自动填入官方地址和 Flash Lite 模型；接口地址可按当前账号的控制台设置覆盖，测试连接结果沿用方案内的状态提示。

- 「共同协作」的房间卡片与稿件库卡片沿用同一套主题入场动效；批量页和存储页也接入卡片入场。视频导出弹窗随主题进出，关闭后立即停止接收交互。应用关闭动效和系统减少动态效果均优先。
- Windows 主题的对话框关闭按钮使用方角和完整点击区域，复选项、角色行、筛选按钮、导出参数组复用该主题的边框与焦点反馈。浏览器回归核对实际应用的主题标识，覆盖当前可选的 Windows 10、Material You、各自的明暗模式与两档桌面宽度。早期按四个内置定义循环的数据包含隐藏主题回退到 Windows 的重复采样。
- 稿件、角色、模型等主题单选菜单按按钮上下的可用空间展开，最高 320px。长列表在菜单内滚动，
  再次展开会显示当前选项，方向键、Home 和 End 只滚动菜单；播放倍速菜单同样受可用高度限制。

- **视频区单击与重识别标记**：点画面字幕也切换播放/暂停。整行弹窗通过画面上的双击或右键打开，
  原生控制条直接接收鼠标事件。时间轴以黄框和「正在排队」标出每个待处理范围，受理后转为紫框，
  结束或失败时清除。时间轴提交选区后收起临时框选，保留识别标记。

- **在线初稿与播放源**：新建稿件选「创建初稿」，在「在线获取视频源」填 Bilibili / YouTube 链接，可先解析
  确认标题，之后只下载音频供识别。稿件内「媒体 → 导入与音频 → 绑定播放源」可绑定、更换或解除链接，视频
  使用原编辑器播放器、字幕叠加和时间轴定位。在线轨道读取失败时，有本地视频或项目音频就退回本地媒体。
  稿件库分类（`projectPhase`）判「媒体丢失」时看本地视频、项目音频、绑定播放源和下载中四者，
  与详情页 `proj-missing` 同一口径；纯音频在线初稿本地没有视频文件，做完归「可编辑」而不是「需处理」。
- **协作校对页的主机播放源**：获准进房后自动加载。在线播放显示分辨率和帧率，本地视频显示文件名。
  稿件库「共同协作」与编辑器「本机协作」均可在开房前勾选共享本地视频，选项默认关闭。
  点字幕可把自己的播放位置跳到句首。主机及每位成员独立控制播放、定位和音量。只读成员也可播放。

- **中文行只有人物名称**：ASS 中文行去掉行首人物标签、ASS 覆盖标签与空白后没有正文，或者可见文本只等于
  本行 Name 栏的人物名时，标为异常并归入「缺语言行」。这项判定不依赖角色标注开关。

- **长初稿流水线日志**：大分片并行时继续显示识别进度，任务日志记录各片分句和翻译；
  ASR 全部结束后，仍有云端工作时显示「等待分片分句和翻译…」，再继续说话人处理和字幕生成。

- **Whisper CUDA 人声预处理恢复**：Whisper large-v2 和 WhisperX 开启 MDX 时，初稿日志显示分块或 CPU 分离重试。

- **Whisper large-v2（Intel NPU · OpenVINO INT8）**位于「设置 → 语音识别 → Whisper 系列」。
  Intel NPU 可用、权重与独立运行时就绪后可在「创建初稿」选择。参数支持识别语言，原生输出句级字幕，
  需要逐词字幕时使用现有独立对齐选项。

- **联机编辑接线**：字幕列表提交、整句拖动和手动逐词拖动调用 karaoke.js / srt.js 的共享文档编辑函数。main.js 编排渲染、日志和自动保存。拖动、改时间和新建行保留原有逐词时间。karaoke.js 在预览和导出时检测同层同对齐的英文句，重叠时将可无损转换的逐词切片切换为整句累计高亮，缺译文也生效。仅首尾相接不算重叠，解除重叠后按原稿显示。
  稿件库下方的「共同协作」进入时搜索局域网房间，支持直接输入地址并从已保存稿件开房。
  Electron 使用限制到房间源的独立应用窗口，浏览器使用新标签页。
  稿件工具栏的「本机协作」先确认当前编辑并等自动保存完成，再提供主机及成员链接。两个窗口在独立校对页
  编辑文字、整句起止与逐词起止。校对页时间轴对成员的不可编辑区段显示黑色玻璃遮罩，
  待审批和未认领均为只读。校对页提供撤销和重做按钮，以及编辑框外的 Ctrl+Z / Ctrl+Shift+Z。
  关房后重新打开原稿件，同一标签页可恢复暂存输入或下载恢复记录。

- **初稿极端断句**：新建初稿和批量建稿可勾选「极端断句」。批量队列可设置默认值并按稿件覆盖。

- **穷人模式入口与面板（2026-12-02）**：稿件库卡片在可重试（失败/暂停）时于「重试」旁追加「穷人模式」按钮（`js/project.js` `renderList` 的 `.pc-poor`）。打开 `js/poor-mode.js` 弹窗（复用 `sf-ev-*` 主题弹窗类继承进出场动效，自带最小 scoped 样式）：翻译/语义分句两个阶段页签、本批进度信息、只读提示词框 +「复制提示词」、结果粘贴框 +「提交回填」。复制走 `navigator.clipboard`（失败回退选中 execCommand）；提交调 `manual-import`，成功后清空结果框、刷新卡片（`renderList`）并自动导出下一批；本阶段全部完成时提示点卡片「重试」继续流水线。提示词框为 TEXTAREA，i18n 跳过不翻译正文；新文案登记 `lang/zh-CN.json`（键=原文，动态用 ◇）。

- **既有 ASS 的中文译文**：载入整句轨时同步归一标点。保留英文原文、逐词样式、角色标签、ASS 覆盖标签与手动换行。
  归一后的改动沿用项目自动保存，保存目标为项目内的字幕副本。

- **导出封面**：稿件的「更多 → 详细信息」在预览区提供「导出封面」，
  按当前稿件名称保存 PNG。在线封面保留来源图片尺寸，本地抽帧沿用 640 像素宽预览。

- **OpenAI GPT-Transcribe** 在「设置 → 语音识别 → 云端识别」显示用量条件和独立的 API Key 配置。
  可用已激活的 ChatGPT Pro API 赠额或项目现有 API 余额。选择 OpenAI 时，新建项目、批量默认设置和
  单项设置的「对齐」固定勾选；切换到其他模型时恢复此前的选择。建稿需要已就绪的对齐模型。
  模型详情注明英语提示、并行上传和失败块重试。OpenAI 模型行的「回退设置」支持关闭本地回退、
  拖动模型或用上移、下移按钮排序，保存后对下一次识别生效。

- **稿件识别模型标签**放在卡片右上角和列表操作区右侧。优先读取 draft.usedModelId（云端回退后的实际模型），
  其次读取初稿的 draft.modelId，显示 Whisper、Qwen、Parakeet、OpenAI 等家族名。

- **识别排队**在稿件卡片和「详细信息」中归入语音识别步骤，显示等待识别名额；
  任务获得名额后沿用同一进度视图。

- **初稿逐词分组**：`karaoke.js` 读取带翻译的 ASS 时优先认领完整包含短切片的句子；
  未翻译的初稿按切片中的整句文本分组。编辑器与翻译源读取共用同文首词重启判断，
  相邻重复说出的句子也保留为独立条目。

- **Android 原生界面（0.15.0）**：`NativeStudio` 使用 Android View 实现顶栏、手机工作页底栏、平板左栏、
  Pivot 页签、稿件/字幕/角色列表、普通菜单与参数窗口；`ListView` 回收字幕行，输入、选择、开关、进度分别使用
  `EditText`、`Spinner`、`Switch`、`SeekBar` / `ProgressBar`，不是给 HTML 换皮。视觉固定为 Windows Phone 深色：
  深灰纯色、直角、蓝色强调、大号轻字重标题，按下立即下沉。外观与体验、主题包和流光设置入口均已移除。
  手机编辑器仍只能从稿件打开，隐藏工作页底栏；竖屏全宽 16:9 视频、40dp 播放控件、140dp 时间轴及剩余功能区，
  紧凑横屏/平板为左侧预览和时间轴、右侧功能面板。视频保留媒体本身比例与黑边。
  顶部仅返回、保存状态、导出；导出二级菜单分字幕/视频，字幕走 SAF 保存，视频复用原参数和相册发布。
  工作页只留“主页 / 稿件 / 设置”，平板使用相同三项左栏；主页只提供新建、导入字幕和进入稿件库。
  新建默认识别模式，按素材 → 模型/翻译方案 → 开始排序；视频预览与处理进度折叠，运行中的进度自动展开。
  稿件卡保留搜索/状态、识别与翻译处理、打开及删除，去掉重复设置、批量初稿、封面占位与文件夹分配入口。
  全局设置只留语音识别、翻译与术语、存储；模型管理保留 Parakeet / Qwen ASR / Qwen 对齐器，载入时不显示桌面引擎。
  编辑器只留“字幕 / 角色 / 工具”；工具保留保存、关联媒体、翻译/方案、逐词对齐、撤销/重做、增拆并与适合窗口。
  字幕样式、翻译调用参数和提示词默认折叠；角色仍支持分配、改名与改色。字幕卡保留置信度/异常/样式和中英显示模式，
  重识别、已校对/恢复校对收进长按菜单；正文编辑仍在独立原生窗口中进行。
  原生列表按实际可见高度上方约 12%（最多 48dp）跟随，末行留出滚动余量；手动滚动暂停 5 秒，编辑期间不抢位置。
  普通窗口与文件选择器仍由 Android 返回键取消，字幕编辑取消不写回；新空白字幕取消时复用原撤销逻辑。

  `android-native.js` 从内置共享控制器生成稳定控件标识、字段值和菜单描述，Android 原生动作回到同一控制器；
  自定义桌面下拉读取其真实 select 模型，字体选项保留委托点击，切页继续调用 `panel.showTab()`。
  原生输入只在实际触摸/输入字段期间暂停表单重建，输入和 change 分开派发；切页/设置分类重置滚动，折叠项拒绝旧字段动作。
  翻译方案在独立原生窗口中编辑，取消/返回调用原处理器。被原生页覆盖的 WebView 不暴露重复可访问性控件。
  原生字幕编辑保持 `panel.editItem` 保护，保存检查项目、条目身份、文档引用、修订与原始时间/文本，复用 `onApply` 写回。
  **Windows 动效对照（0.15.0）**：以当前 Windows 10/UWP 主题实际渲染与 `studio.css` / `studio.js` 为基准；
  `NativeMotion` 用 Android `ViewPropertyAnimator`、`ValueAnimator`、`Drawable` 和原生窗口动画实现对应交互。
  页面/设置分类与编辑 Pivot 切换时，仅可见项进行 180ms、24ms 错峰缩放淡入，字幕卡为 120ms 上浮淡入；
  输入/选择/进度轮询不重播入场。原生接管普通页面/表单转场，隐藏 DOM 的 View Transition 降级同步提交，
  避免新建重置与识别模式的延迟回调互相覆盖；CSS/canvas/ASS 动效保留。当前弹窗不重复投影到背景页，字段标题由单一原生控件负责。Pivot 及底栏/平板左栏使用保持身份的控件与滑动强调条，不随快照重建。
  按压以真实触点为轴产生约 2.6° 上限的透视倾斜、105ms 下沉，松开 420ms 轻回弹，取消/多指/脱离窗口恢复原位；
  触点或鼠标/笔悬停对应局部 Reveal 面光及边缘亮光，无全屏模糊、相邻卡扫描或常驻刷新循环。
  字幕选中/播放背景和输入焦点边框在 120ms 内过渡，主要操作使用强调色；进度补间保持真实任务数值。
  普通弹窗、编辑、筛选与系统式选择框使用 220ms 缩放上浮淡入、180ms 退场，取消与保存仍由原处理器决定。
  系统动画策略经只读 `animationsEnabled` 桥接；移除动画时原生动画和共享 WebView 的 `data-motion` 一同关闭，
  设置变化通过 `ContentObserver` 同步；应用后台/销毁时结束自有动画，不重放已有页面。未新增外观或动画设置入口。
  背景保持纯色，不恢复桌面主题/流光、已移除的功能或会遮挡操作的整页 2.1 倍磁贴退场；原生 UI 动效不改 ASS 标签和字幕特效。

  安卓产品目标已调整为识别、翻译、编辑，不再追求桌面全部入口；不得把本阶段当作物理手机已验收。
  已移除下载/登录、性能与调度、帮助/快捷键、未接入的自动增强/分角色、日志/工作量/备注、项目包与样式方案管理、
  复杂发光/淡入特效和连续性转换入口。原始 ASS/效果标签、历史归档、模型与翻译配置保留，桌面代码和功能不受裁剪。

  **保留的专用渲染/尚未独立迁移部分**：视频解码画面与 libass/WASM ASS 排版、波形/时间轴 canvas、逐词拖柄及
  视频画面上的逐词行内编辑仍在同源 WebView 渲染面；这些没有等价的 Android 标准控件，后续可做专门原生绘制/移植，
  不是技术上绝对不能重写。高级颜色的二维色盘、装饰性 SVG 图表未移植成原生自绘；颜色值/预设和统计数值仍由原生表单呈现。
  字幕处理、翻译、样式与高级预览的业务控制器仍复用 ESM；后台存储、ASR、编码继续走原 Android 服务。

  **触控手势**：两指收拢缩小时间轴、显示更大时间跨度；两指张开放大。按指距比连续缩放，以双指中心对应时间为锚点，
  遵守原缩放上下限并暂缓播放跟随；同帧合并两指事件，先超过阈值才区别捏合与中心平移框选。
  等距双指拖动仍复用 Ctrl 框选；空白单指拖动新增，字幕长按 500ms 打开原菜单并提供下沉反馈。
  双指任意一指松开后忽略剩余手指直至全部释放；第三指、取消、切稿、失焦清退手势，不把捏合变成新增或改时。
  鼠标操作、已有块/逐词改时继续复用共享逻辑，Android staging 不改桌面前端功能源码。

- **导出目录用途（2026-11-10）**：导出视频“浏览”明确发送 `purpose: video-export`；成功回填目录，
  取消保留原输入；提示文案及主题覆盖清单随改动核对，不改变编码或输出目录的既有校验。

- **NPU 参数面板（2026-11-09）**：共用既有 ASR 参数模态与读写 API，新增空白惩罚（默认 0.9，
  0–2）、单帧 token 上限（默认 10，1–20）、归一化范围（默认每个窗口，可选整段兼容）。
  参数仍保存在 `modelParams[modelId]`，稳定性重跑次数继续由置信度档位管理。

- **大模型方案**：在「方案与服务商」的 API Key 旁可查询 OpenAI 兼容或 Anthropic 的可用模型。
  模型框支持选取返回的 ID 和直接输入。方案支持自定义接口地址、保存、切换和测试连接。
  新方案调用参数为每批 75 行、上下文 0 行；保留已有方案的显式参数。
  温度用于 OpenAI 兼容接口，Anthropic 使用服务端默认值。术语表随方案保存，统一编辑原文与译法。

- **旧分离稿的标签恢复（2026-11-07，已完成且已验证；已实装，验收见 §6）**：项目打开时在逐词分析之后、双语配对
  之前调用 `restoreDraftSpeakerLabels`，按上述严格身份范围只恢复非逐词锚点轨，更新句子的标签/角色色模型；
  不把 SPKn 塞进词表，恢复幂等，已有显式标签不变，未启用分离的稿件不改。配对、时间轴坏行判定与 libass
  因而看到同一份真实可见标签，保存重开可保留。9 组定向 JS 为 8 passed / 1 partial / 0 failed；partial
  为通用换色断言通过、旧私有样本缺失。ESLint 0 error / 17 个既有 server warning。
  截图对应 1,064 行真实稿件副本恢复 1,064 个标签，未标注角色为 0；英文原事件、所有词时间及置信度
  原样核对。MY 深色/UWP 浅色隔离浏览器验证人物/列表/时间轴颜色、libass 中可见 [SPK1] 与保存重开，
  无运行时异常。最后只读复核发现安装版原稿已有并发变化，原稿哈希不变断言未通过；其余副本保留断言通过，
  源码验收时未向安装目录写入；后续实装先备份当前原稿，不以旧副本覆盖并发变化。
  未重识别/翻译长稿、未跑全量回归或重打包安装器。
  本机私有副本与报告 `_test/maintenance/speaker-label-20261107/` 不入库。

- **分离状态展示（2026-11-07，已完成且已验证；已实装，验收见 §6）**：新建/详情页与编辑器右下角卡显示阶段、
  模型分块计数/比例、推理配置、分离已用时间及两种更新时间。初稿总进度 82–85% 仍是流水线权重，
  不用它推算分离剩余时间；消息中的模型分块比例独立展示。分离消息可换行，专用卡不再截成两行，
  MY/UWP 沿用主题颜色与圆角，不增加第三套样式。9 组定向 JS、3 项 worker 心跳/失败回收测试、
  音频读取回归通过；真实 CPU 短样本验证六阶段、原生分块回调与结果写入。隔离浏览器核对 MY 深色/
  UWP 浅色各 900/360px 四种布局，消息不截断且无运行时异常；为组件在真实应用样式下的布局验收，
  未冒充真实长任务全 UI 验收。ESLint 0 error / 20 个既有 warning，Ruff 未运行（本机未安装）。
  扩展检查首次遇旧 `draft-align-test` 静态断言失败：仅排除 Qwen，未同步此前已有的 WhisperX 排除；
  相同旧断言在任务前基线也不成立，已按现有双引擎行为修正，最终九组全通过。
  安装版当时的约 63 分钟任务从分离 60% → 62% → 90% 后正常进入翻译，分离阶段约 23 分 24 秒，
  不属于已确认卡死。源码验收时只读观察安装版，后续已完成选择性实装与启动；新 worker 未做长视频/GPU 真实验收，
  未跑全量回归或重打包安装器。本机报告位于 `_test/maintenance/diarize-status-20261107/`，不入库。

- **长稿分段导入修复（2026-11-07，已完成且已验证：源码与真实稿件副本）**：导入前提交并暂存行内输入，
  原事件批量合并后以 `setAss(...,{preserveView:true})` 重建；保留视图，未被覆盖且能唯一定位的行恢复编辑。
  导入完成统一同步列表、时间轴和 libass，不靠重复刷新。真实长稿副本复现「一句退化为多个短块」，
  覆盖首小时后，示例句恢复为一个双语块及五个真实词时间，保存并重载仍正确，浏览器无运行时错误；
  本机一次导入/保存/重载约 3.4 秒，不作为跨硬件性能保证。修复预览保留边界之后 26,032 条原事件原文，
  跨边界末句保留完整结尾。12 组 Node 22 定向回归为 11 passed / 1 partial / 0 failed，partial 为通用断言
  通过但旧私有样本缺失；角色色浏览器回归通过，ESLint 0 error / 0 warning。
  最初日志事件顺序断言失败，修正按源行号排序后通过；浏览器测试曾因 CDP 传输多 MB 保存请求体断线，
  改用正式保存后读取夹具磁盘验证，最终保存/重载通过。未跑全量回归、ASR/GPU 或视频导出。
  本机私有样本和修复预览仅放 `_test/maintenance/region-slices-20261107/`，不入库。

- **分段工作量预测**：从稿件卡片「更多」展开「分段工作量预测」，点击时间段进入编辑器并定位播放位置。
  分段可选 5/10/20 分钟，默认 10；阈值可选 75%/90%/100%，默认 90%；显示可选
  预计修改次数/相对工作量，默认相对。按句子起点归段，跨界只计一次；范围覆盖媒体时长及最晚字幕结尾，
  无视频时用字幕结尾。时间无效的句子排除并提示；异常超大范围显式报错，不截断后冒充完整结果。
  当前置信度区间（2026-11-08）为 `<60%`、`60–<70%`、`70–<80%`、`80–<90%`、`90–100%`；
  边界归入以它为下限的档位，100% 包含在最后一档。「预测标准」复用 CSV/JSON 导出格式同一自定义下拉按钮，
  可选精翻标准（默认，五档自动 6/5/4/3/1）或常规标准（6/3/3/2/1），计数口径及校准见 §3；均可选自动或手动
  1–6 次。这是可调整的历史日志提交折算先验，不是识别概率或新初稿的真实点击数，
  也不会自动扣除已编辑的句子；有自动档且能估算时，面板显示当前标准及其日志计数口径。
  75%/90% 阈值仅累加严格低于阈值的句子，100% 阈值包含所有已评分句子（包括恰好 100%）；
  已有评分与缺评分混合的段显示部分估算并标缺失数，完全无评分
  的有字幕段显示「无法估算」。用户确认零修改段为 0；相对值 = 本段次数 / 全部非零段的最小次数，
  全零时统一 0，未知段与空白段不进入基准。每段详情列出五档句数、纳入预测数及缺评分数。
  条宽按全稿最大预计次数缩放，颜色按全稿非零最小/最大值在 success → warning → danger 主题色间插值，
  不把翻页后的局部段重新归一化；零次条不填充。每页显示 20 段，时间按钮复用现有播放定位。
  **工作量图表（2026-11-25，已完成且已验证）**：图表位于分段卡片上方，可切换折线图（默认）、柱状图或隐藏。
  类型随现有偏好保存，切换时保留当前页。图表直接使用卡片的分段结果，横轴随当前页翻动，纵轴按全稿范围，
  随显示方式切换次数或倍率。无法估算的分段留空、折线断开，有效零值仍在基线上显示。
  Node 22 的五组定向回归和隔离 Chromium 的 310px 面板交互通过；首次接口测试在沙箱回环连接处超时，
  放行隔离回环后复跑通过。本次未跑全量回归或构建安装包。
  卡片用原生 `details/summary`，默认折叠，仅显示时间段、进度条、当前选择的倍率或次数；点击摘要/进度条或
  聚焦摘要按 Enter 展开详情，时间按钮只定位、不切换展开。默认勾选「默认折叠分段详情」，可取消并记住偏好；
  每次重新展开预测区按该选项重置，当前访问中的手动展开跨重算/翻页保留，改变分段时长时重置。
  偏好仅保存在本源 `localStorage` 的 `sf-workload-v1`，不修改字幕或项目；`bandsVersion:2` 区分新档位，
  旧手动权重按覆盖区间迁移，交叉时取较高值，新档明确值优先；`legacyWeights` 保留旧有效值并提示可调整。
  `standard` 记住精翻/常规选择；已有 `weights` 仍表示精翻手动值，`regularWeights` 独立保存常规手动值。
  旧配置默认精翻，常规初始自动；切换不覆盖任一标准的手动值。标准变化重算次数/倍率/热度并同步自动选项文字，
  保留本次访问的卡片展开状态，不订阅播放 tick 或加载私有日志。
  字幕重建与媒体时长变化使缓存失效，
  仅页签可见时按帧合并重算；不订阅播放 tick。MY 随现有圆角/色板，UWP 用 2px 角，窄面板下控件折行。
  2026-11-08 本次五档/折叠改动已完成且已验证（源码与安装文件/API；实装见 §6）：4 组定向 JS 回归通过（计算、模块 API、文案、主题），
  ESLint 0 error / 0 warning。MY 深色/UWP 浅色隔离浏览器验证默认折叠、摘要 Enter、时间按钮不切换展开、
  页签重入、偏好重载、旧手动值迁移、五档边界/100% 计数及分页展开保留；两主题及 310px 窄面板无横向溢出，
  无运行时异常；stage 112 文件通过。保留云端并发改动后的合并前端也通过两主题交互复核。
  初次隔离服务连接被沙箱以 EACCES 拒绝，允许自有回环连接后通过；浏览器夹具的无视频时长、
  原生 details 隐藏布局及 Enter 事件假设修正后通过；合并版主题切换中一次自动点击超时，等待布局稳定并核对
  指针命中后复跑通过，未据此改动播放器。已按后续用户指示实装；未重打包、未跑全量回归或
  真实媒体验收；报告位于 `_test/maintenance/workload-fold-bands-20261108/`（不入库）。
  以下为历史初版验证，不替代本次结果：8 组定向 JS 回归通过（计算、模块 API、置信度、文案、主题、桌面边界）；ESLint 0 error / 17 个既有
  server warning。MY 深色/UWP 浅色隔离浏览器验证计数、阈值、权重、配置重载、删除后更新、无置信度切稿及
  44 段分页，未见运行时异常或横向溢出。初次浏览器验收发现新模块不在静态白名单，已修复并加真实 API 回归；
  其余测试夹具的欢迎状态/删除后重用问题已修正后复跑。stage 核对 112 文件及 64 条相对导入闭包；首次 staging
  与测试共用 Node 时遇文件占用，待自有测试结束后复跑通过。用户确认保存后已完成安装目录 8 文件选择性更新，
  正常重启并确认两个工作量模块与页签由安装版提供；安装目录进程及 WhisperX/分离就绪状态核对通过。
  未跑全量回归，未重打包安装器；本机报告 `_test/maintenance/workload-*.json` / `.png` 不入库。

- **WhisperX 设置入口（2026-11-07，已完成且已验证：定向范围）**：「语音识别 → Whisper 系列」新增
  WhisperX large-v2，模型与独立运行时分别显示下载/安装状态。参数面板支持语言、批量大小（默认 4）、
  float16/int8_float16、束搜索、VAD 合并长度与起止阈值；保存后影响下一次识别。模型就绪后可供新建、
  批量初稿、详情页及重新识别选择；当前按 CUDA 后端与硬件过滤。全模型速度测试也包含该引擎。
  本次 15 组定向 JS 回归、5 项 Python worker 测试通过，Python 语法通过，ESLint 0 error / 20 个既有 warning。
  MY/UWP 隔离浏览器验证模型与运行时入口、7 项参数布局/保存；真实 HTTP + ffmpeg 与模拟 GPU/worker/LLM
  验证重新识别完成、逐词时间返回且未自动覆盖原字幕。无浏览器运行时异常；真实模型推理及运行时安装未执行，
  Ruff 未运行（本机未安装），未跑全量回归或重打包。报告 `_test/maintenance/whisperx-*.json` 只留本机。

- **分段导入人物颜色保真（2026-11-07，已完成且已验证：定向范围）**：复现了明确 `[人物]` 的绿色
  整句在 `speakerColorOf` 被当逐词高亮排除、`rimApply` 又拒绝源绿色而改用调色板的问题；行首独立几何标签后
  的 `\1c` 也未被识别。现在从连续行首覆盖块取最终主色，支持 c/1c、RGB/带 alpha 的写法和主色复位；
  用词级 span 结构排除高亮，明确角色可用绿色；k 行未唱位 2c 是默认色，不再作为角色色证据。分组/范围计划保留英文单语人物色，
  写回时同时补齐该行的色标及角色元数据。配色仍优先本稿同名角色已有色，其次源颜色，缺色才分配调色板。
  时间轴、人物列表和字幕列表共用同一行颜色；导入后立即生效，保存重载也保留，不需要额外刷新。
  本次 9 组定向回归为 7 passed / 2 partial / 0 failed；两组的通用断言通过，私有角色换色与 ASS 样本缺失而跳过。
  ESLint 0 error / 0 warning。MY/UWP 隔离浏览器实际分段覆盖导入绿色双语/英文单语角色，核对三个 UI 模型与
  字幕卡 CSS、暂停帧 libass 绿色像素、保存重开，未见运行时异常。未使用用户截图对应原 ASS 同文件验收，
  未跑全量测试或重打包；报告 `_test/maintenance/role-import-*.json` 仅留本机。

- **时间轴逐词重排失败红框（2026-11-07，已完成且已验证：定向范围）**：时间轴右键发起的单句重排
  （含排队项）失败后，以句子签名保存当前会话的未确认标记，下传为时间轴 cue 的 `realignFailed`。
  最后叠加 2px 实线 `--danger` 红框，覆盖选中环但保留拖柄；UWP 保持 2px 圆角，其它主题沿用 3px。
  点击/轻触对应时间轴字幕块确认清除，点击其它块不影响；成功重试、新文件和切稿也清理。
  ASS 重建后按签名恢复，入场位图缓存同步失效，不写入字幕、项目文件或操作日志；既有字幕异常虚线不受影响。
  本次 6 组定向回归通过，ESLint 0 error / 2 个既有 warning；MY/UWP 隔离浏览器验证右键失败绘制、
  其它句重排后的重建保留、鼠标/触摸清除和切稿清理，无运行时异常。识别响应使用模拟结果，未跑真实模型、
  全量测试或重打包安装版。测试报告 `_test/maintenance/realign-border-*.json` 只留本机。

- **后台字幕写回与 UWP 提示（2026-11-06，已完成且已验证：定向范围）**：重新识别、单句逐词重排及
  ASS 全片重校对应用通过 `waitForSubtitleInput` 等待列表行内/视频字幕编辑器结束输入；完成提示卡显示等待状态，
  不自动提交草稿或重建活动编辑框。结束输入后校验项目/文档与目标内容，再同步写回；重新识别范围内已提交的
  文本、句时间或逐词时间发生变化时保留用户修改、跳过旧结果并提示。单句重排继续按目标签名拒绝过期结果。
  UWP 的 `#toast` 恢复右下角 2px 圆角、3px 状态色条与左对齐；胶囊与多行 18px 圆角限定到非 UWP。
  本次 10 组定向回归全部通过，相关 ESLint 无错误；隔离浏览器先复现旧版草稿丢失与 UWP 胶囊覆盖，
  再验证 MY/UWP 的草稿/光标/焦点保留、FIFO 去重、修改优先、逐词重排和切稿清理，无运行时异常。
  模型请求使用可控模拟结果，未验收真实 GPU/ASR、全量测试或重打包；上一份安装包不包含本次修复。

- **时间轴播放跟随恢复（2026-11-06，已完成且已验证：定向范围）**：复现了触屏平移把 `follow` 永久置 false、
  播放头出屏后视图仍不动的问题；旧 `resetView` 也未恢复新稿件的默认跟随。
  手动平移改为 1.5s 暂缓，手势/缩放期间不抢视野；播放中暂缓结束后，播放头越过可见区 10%/90% 边缘就居中跟进，
  同步重新定位选区浮条。暂停时可以自由浏览，恢复播放立即追上；`setFollow` 保留 F 的显式关闭/开启，
  加载新稿件默认重新开启，仍夹在视频/字幕内容边界内。自绘仍沿用原 30fps 节流。
  本次 9 组定向回归全部通过；MY 隔离视频播放复现旧问题，修复后 MY/UWP 的真实播放 + 触摸手势验证
  自动恢复、暂停保持视野、继续播放重获播放头与 F 显式开关，无运行时异常。
  相关语法检查通过，ESLint 0 error / 2 个既有 warning。
  报告 `_test/maintenance/timeline-follow-*.json` 留本机；未跑全量或重打包，上一份 1.5.9.1 SEA 包不包含本次修复。

- **导入窗口随编辑器离场关闭（2026-11-06，已完成且已验证：定向范围）**：`initProjects` 的可选
  `onEditorLeave` 回调在有效路由离开编辑器或切换稿件时调用，重复应用同一编辑器路由不调用。
  `main.js` 用统一 `rimClose` 关闭分段/日志导入浮层、停止选区轮询、清掉原始导入内容与未应用方案；
  关闭按钮也沿用同一清理。条件失效/离场会取消旧日志请求，晚到的文件读取或请求不能清空新稿件的方案与提示，
  等待日志提交期间离场也不会再发起旧稿件的读取；再次打开可直接重新检查。
  本次 6 组定向回归全部通过；MY/UWP 隔离浏览器验证稿件库、全局设置、详情、帮助、切换稿件共 5 条离场路径，
  同路由保留、已有对比清空、在途读取取消、返回后干净重开；无运行时异常。
  相关语法检查通过，ESLint 0 error / 3 个既有 warning。
  报告 `_test/maintenance/rimclose-*.json` 留本机；未跑全量或重打包安装版。

- **按操作日志导入与冲突对比（2026-11-06，已完成且已验证：定向范围）**：编辑器「校对
  → 分段导入」新增日志模式；选择 ASS/SRT 与 JSONL/导出 JSON，手动填写修改发生的本地起止日期时间
  （晚于开始、不晚于结束），单端留空表示该方向不限、两端留空检查全部日志；结束须晚于开始，原生日期输入不完整也拦截。
  选择发生过修改的句子后，内容取 ASS/SRT 当前版本，不重放成历史版本；稳定 UUID 在窗口后继续移位时仍跟踪最终位置，
  只在窗口外改过的其它句子不会加入。修改任一端都会作废原对比方案并要求重新检查。
  「这一段」继续限制视频范围。`editor/js/log-import.js` 负责解析、筛选、范围保护、连通冲突组和只读暂存合并；
  新模块已加入服务端静态白名单。外部稳定 group/line UUID 只用于跟踪日志中的最终位置和历史位置，
  ASS 本身不保留这些 UUID，导入匹配依赖句时间及角色范围；多句、部分覆盖、未知/截断操作均要求人工核对。
  `ops_truncated` 明确报告为未定位，不能宣称还原缺失历史；删除操作不直接重放成整句删除。
  双栏逐句勾选保留本稿/导入版，未勾选本稿会移除，双选保留两版、双不选删除该处；每页 20 组，翻页保留选择。
  无相关本稿修改且定位明确的组默认采用导入版，其余默认保留本稿；旧日志无定位时可能让全部候选进入人工核对。
  ASS 先在新文档上合并并校验事件数，成功后才替换当前文档；复制原始事件保留 k/kf、真实词时间/空档、角色色、
  Name 和 Margin，已有样式名优先、缺失样式按目标语言映射；不会按字母数估算词时间。SRT 沿用逐句整行数据。
  修复 `ass-group` 同跨度中文多条误入逐词样式的问题，避免中英合成一段文字及无法对应回原事件。
  本次时间范围扩展的 6 组定向回归全部通过，相关 ESLint 0 error / 0 warning；MY/UWP 隔离浏览器验证
  有界区间、截止边界、仅结束/双端留空、倒挂范围拦截及修改条件后的旧方案失效，原冲突合并与重开仍通过。
  报告 `_test/maintenance/logrange-*.json` 留本机，未全量回归或重打包。
  初次实现时 13 组定向回归为 12 passed / 1 partial / 0 failed：`ass-group-test` 合成断言通过，旧私有样本缺失而跳过；
  未跑全量或重打包。ESLint 0 error / 17 个既有 warning，相关语法检查通过。
  MY/UWP 隔离 Chromium 验证截止时间、本稿保护默认值、分页选择、冲突逐句取舍、陈旧方案拒绝、原词时间、
  暂停 libass 非透明字幕及重开持久化；无运行时异常。初次浏览器检查发现模块白名单缺项，已补齐并加入 HTTP 回归。
  初次默认沙箱 HTTP 就绪超时，在允许本地回环的隔离环境复跑通过。
  用户提供样本只读检查：15521 行日志、58450 个 ASS 事件整理为 6030 句、原事件映射无缺项；
  北京时间 2026-10-31 00:00:00 后匹配 13 句，真实文件在浏览器只读选择后结果一致。
  报告 `_test/maintenance/logimport-*.json` 留本机，不提交原始日志、字幕或真实项目。

- **操作日志统计与导出（2026-11-06，已完成且已验证：定向范围）**：日志页显示总操作次数与各个已有
  操作类型的次数，统计基于全部持久化记录；列表每次显示 100 条，可加载更早记录。
  CSV（UTF-8 BOM）与 JSON 都包含完整日志和分类/总计，保留完整日期、目标、详情和原因；
  CSV 正确转义引号/换行并将公式样式的用户内容作为文本导出。日志自身的刷新/导出不新增编辑次数。
  首次切到日志页会调用读取入口；隐藏日志页不后台重建列表。修复了旧入口只定义、未接入切页回调的问题。
  本次 8 组定向 JS/HTTP 回归全部通过，相关语法检查通过，ESLint 0 error / 17 个既有 warning；
  未运行全量回归。旧 `log-panel-test` 4 处静态断言仍要求 500 条裁剪或旧签名/回调，已按新约定更新后通过。
  新测试覆盖超过 500 条保留、批量/重试计数、分页期间新增、损坏历史保护、待写导出、项目归属、格式转义。
  隔离 Chromium 在 MY/UWP 各用 1200 条合成日志 + 一次真实时间轴拖动验证总数 1201、分类 400/400/401，
  首屏 100/加载后 200 个 DOM 行；实际 CSV/JSON 下载均包含完整历史及新操作，重开统计一致、无运行时异常。
  测试中完成卡片/缺视频提示遮挡已先关闭后复验；报告 `_test/maintenance/oplog-browser-20261106.json`，不入库。
  未改用户稿件、恢复被旧版丢弃的数据或重打包安装版。

- **下载与登录（2026-11-06，已完成且已验证：定向范围）**：YouTube 卡片增加 cookies.txt 导入/清除与
  加密保存状态，原 Chrome/Edge/Firefox 来源保留；说明数据库占用/解密限制与未登录重试行为。
  导入使用浏览器文件框，读取后只经设置 POST 发送，清空 input，不回显内容；保存失败不报成功、B 站输入保留。
  本次 5 组定向 JS 回归全部通过；新增 Python 重试 4 用例、原下载格式 65 断言及入口边界 4 用例通过。
  首次 Python 用例在系统临时目录清理遇权限错误，改用工作区隔离临时目录后通过。
  ESLint 0 error / 20 个既有 warning，相关 JS 语法检查通过。隔离 Chromium 用合成 Cookie 验证
  Chrome/Edge 选择保存、文件导入、密文落盘、公开接口不回传内容、重开与清除，无运行时异常；
  报告 `_test/maintenance/cookie-browser-20261106.json`（本机生成，不入库）。
  Chrome/Edge 锁库和 DPAPI 故障通过构造 yt-dlp 返回复现；未使用真实账号或真实 YouTube 下载验收，
  不声称能够直接读取仍被锁定/受应用绑定加密保护的数据库；登录资源可使用导入入口。未全量回归或重打包。

- **词高亮终点与连续性转换（2026-11-06，已完成且已验证：定向范围）**：逐词轴增加较暗的结束拖柄，
  起点在上、终点在下；两个边界同一时刻仍可独立命中，首词起点沿用块左边缘下半区。
  独立拖柄只改对应词的 s/e，并夹在邻词和句范围内；块外侧边缘仍沿用整句边界调整。
  末词结束不再绘制独立淡灰方块，也不保留不可见命中区域，句尾沿用整块右边缘调整；其它词的结束拖柄仍保留。
  靠边拖柄内缩并记录抓取偏移避免跳变；点击不拖动不修改词时间。触屏沿用先轻点选中再编辑。
  本次隐藏末词终点的 5 组定向回归全部通过，ESLint 0 error / 2 个既有 warning；未重打包。
  报告 `_test/maintenance/last-handle-tests.json` 留本机。
  「校对 → 逐词连续性转换」处理整份 ASS；时间轴和列表右键同名操作只处理该行。
  `continuousWordTimes` 只把词尾延长至下一词起点，保留所有词起点、末词结束、句范围、角色、正文及 k/kf 元信息；
  已连续/无逐词/异常重叠行不改。转换前提交行内草稿，结束统一更新预览、列表/时间轴与自动保存。
  载入的中英跨度自愈改为识别完整事件覆盖：显式首尾空档（颜色 filler 或 k 整行）不再被误拉伸；
  实际缺失英文覆盖仍沿用原修复。新增 `word-continuity-test` 覆盖作用范围、幂等、颜色/kf 重载、
  起止独立夹取、同坐标拖柄、内缩抓取与点击稳定性。初次实现时 14 组定向 JS 回归全部通过，未运行全量回归。
  隔离 Chromium + 合成视频/libass 在 MY 颜色逐词和 UWP k 字幕中实际拖动起点/终点，点击三个转换入口，
  验证单行/全片作用范围、保存后重开保留词时间，无运行时异常；报告 `_test/maintenance/continuity-browser-20261106.json`。
  初轮静态检查 0 error / 2 个既有 warning；最终新增边缘检查与 ESLint 复查因自动审批用量限额未执行，
  对应抓取偏移/点击行为已由最终定向测试验证。未重打包安装版或使用实体触摸屏验收。

- **时间轴触控输入（2026-11-06，已完成且已验证：定向范围）**：横向滚轮使用带符号的 `deltaX`，
  按像素/行/页单位与平移灵敏度换算，修复触控板左右滑动都往同一方向滚动；纵向鼠标滚轮和 Ctrl 缩放保留。
  触屏首触字幕块或空白时可左右平移，不改字幕时间；轻点选中后，再次触摸同一块才可移动或调边界/词时间。
  滑动、换选中块、删除原块及手势取消会清理对应的触屏编辑状态，多指不会接管已有手势；鼠标仍首次按下即拖动。
  画布设置 `touch-action:none`，避免浏览器抢走手势；8px 触摸阈值过滤轻点抖动。
  手动平移只暂缓播放跟随，沿用 F 显式开关；行为与恢复条件见本节「时间轴播放跟随恢复」。中断已移动的字幕/词拖动会完成一次保存收尾。
  初次触控修复时 10 组定向 JS 回归全部通过，相关 ESLint 0 error / 2 个既有 warning；未运行全量回归。
  隔离 Chromium 协议输入验证横向滚轮双向、首触平移不改任何字幕时间、轻点后再次触摸移动字幕及鼠标首次拖动，
  无运行时异常；初次鼠标断言被相邻字幕边界限制，改为向有空隙一侧移动后通过。
  报告 `_test/maintenance/timeline-input-browser-20261106.json`（本机生成，不入库）。
  尚未使用实体触控板/触摸屏验收，也未重打包安装版。

- **初稿卡拉OK修复（2026-11-06，已完成且已验证：定向范围）**：链接创建此前遗漏保存
  `karaokeStyle/Sweep/Base`，短于 6 词的显式 k 初稿也会走颜色切片的降级分支，生成端还忽略了 sweep。
  后端 `draftKaraokeOptions` 统一本地、链接和已有项目初稿的参数归一化；`writeSubtitle` 在有词时间时
  保留短 k 初稿，按 sweep 输出 `\k` 或 `\kf`。无词时间的句子保留整句正文，不输出空白行。
  前端 `draftKaraokeSettings` 统一单稿参数与批量偏好，批量不再硬编码 color 或重置未唱色/扫过。
  另复现了无私有样式元数据的短单语 k 文件识别失败：解析器现在把显式 k 标签作为词时间证据，
  不要求凑足 6 个事件；对应新用例修复前失败、修复后通过。
  本次 10 组定向回归全部通过；相关 ESLint 0 error / 20 个既有 warning，未运行全量回归。
  新增 `k-draft-test` 验证链接创建分支、已有项目初稿、前端偏好、1/2/7 词初稿、k/kf、混合缺词时间、
  编辑器解析重建与重载。隔离 Chromium 读取真实生成的两词初稿并检查 libass 像素：k 在词内保持不变、
  换词时累计高亮，kf 在词内逐渐扫过；本机报告 `_test/maintenance/k-draft-browser-20261106.json`。
  未运行真实网络下载、GPU/模型识别或重打包安装版；本次以确定的词表验证实际字幕写入和渲染链路。

- **分段覆盖导入显示同步（2026-11-06，已完成且已验证：定向范围）**：复现了覆盖删除某样式最后一条
  事件后，`appendSentence` 找不到插入锚点、导入行未写入的故障。导入前保留目标语言样式；
  `AssDoc.appendEvent` 支持 Events 已空时插入，保持后续段落、样式记录与事件行号有效。
  导入前提交行内编辑并撤销旧临时预览/待播放行；批量删除不逐行更新 libass，合并结束统一送入最终 ASS，
  重建列表/时间轴并置脏，仍存在的编辑行恢复编辑状态。时间轴 `setLanes` 清掉旧入场精灵缓存，
  防止入场窗口内仍显示导入前的块；不重载页面或反复重建整轨。
  `region-import-refresh-test` 覆盖全覆盖/填空、双语与词时间/角色色、单次最终预览更新、空 Events
  与后续样式段落、失效事件引用、旧临时预览与时间轴缓存。修复前全覆盖用例失败（0 行而非 1 行），修复后通过。
  本次 11 组定向回归为 10 passed / 1 partial / 0 failed；`ass-group-test` 36 条断言通过，
  私有 `(5)` 样本缺失而跳过。相关语法检查通过，ESLint 0 error / 2 个既有 warning。
  隔离 Chromium 用合成视频实际执行 MY/UWP 分段覆盖导入：暂停画面 libass 有字幕像素，列表与时间轴
  中英文/角色色/逐词数据一致，最终预览更新一次；本机报告 `_test/maintenance/region-import-browser-20261106.json`。
  未运行依赖私有素材的 `reload-pipeline-test`、全量回归或安装版重打包；用户原稿异常尚无同文件复现证据。

- **编辑器空格播放（2026-11-06，已完成且已验证）**：编辑器内无修饰键的空格在 document 捕获阶段
  统一切换播放/暂停，同时阻止 keydown/keyup 的控件监听与默认动作；进度/音量滑杆、按钮、复选框、
  单选框、原生与自定义下拉框获得焦点后也生效，保留焦点及方向键/Enter 的原有操作。
  文本/数字/时间输入、textarea、contenteditable 与输入法组词时不抢键；编辑器外保留原生行为，
  K 播放快捷键沿用原有规则。空格与 K 共用按住重复/40ms 去重逻辑，快速连按仍可连续切换。
  `tests/editor-space-test.mjs` 覆盖实际捕获/冒泡处理器、控件焦点、菜单抢键、编辑例外及路由边界；
  本次 6 组定向回归全部通过，相关 ESLint 0 error / 0 warning。隔离 Chromium 真实鼠标点击后按空格
  验证进度/音量/静音/倍速、原生控件、文本编辑与页面边界通过；首次断言后清理遇 EBUSY，
  等待自有浏览器退出后完整复跑通过。未运行全量回归或重打包安装版。

- **MY 编辑器播放负载（2026-11-06，已完成且已验证：定向范围）**：流光在 `play` 时即暂停，
  `seeked` 后按视频实际播放/跳转状态决定是否继续暂停；暂停后 260ms 再核对状态恢复，避免跳转后
  一边播放一边重启最高速流光。`syncPlayer` 只在播放状态变化时重建图标，时间文字仅在值变化时写入。
  时间轴播放重绘上限 30fps，等待解码且时间不变时跳过；交互置脏、跳转、暂停定位和入场动画不受节流。
  主视频与 ASS 的呈现帧率不变。冷视频一批跳转只预热一次，1.2s 超时后实际发出 seek，换源清理预热状态。
  新增 `editor-playback-load-test` 验证流光事件顺序、预热超时/换源、跳转合并、重绘预算与播放条 DOM 稳定性。
  隔离 Chromium（GPU 启用）、MY 浅色、2.5× 流光、45s 合成 H.264 + 真实 ASS 渲染对比：3.5s 内时间轴
  重绘 579→97，ScriptDuration 0.628→0.446s，TaskDuration 1.234→0.973s；5 次跳转后首帧延迟中位数
  75.5→75.2ms，短片未证明跳转延迟显著改善。真实长视频、安装版与 GPU 占用百分比本次未验收。
  本机对比报告 `_test/maintenance/my-playback-browser-20261106.json`，不入库。
  最终 14 组定向 JS/HTTP 回归全部通过，相关 JS 语法检查通过，ESLint 0 error / 5 个既有 warning；
  未运行全量 JS、Python 与安装验收。

- **Electron 窗口边界**：仍加载本地 HTTP 的同一生产 Studio 与原生 ESM；`main.cjs` 设置
  `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，无 preload，不向 renderer 暴露
  Node 或特权 IPC。只允许后台本源导航；跨源导航/重定向阻止，新窗口一律 `deny`，合法 `http(s)`
  外链仅在用户明确确认后交系统浏览器，禁止 webview，默认拒绝权限申请。
- **桌面设置与关闭契约**：Electron 的配置与 `localStorage` 随程序目录走（`.profile/`），默认固定端口 `8325`
  保持本源；改端口会改变本源，测试 `0` 不用于持久设置。旧 SEA/Edge 来源（`127.0.0.1:8321–8324`）
  的界面偏好经 `desktop/migration.cjs` 的一次性本机迁移页继承，当前 Electron 已有的键优先；
  首个 Electron 版的 AppData `workspace/` 与 Chromium 配置只补缺回迁，来源保留作回滚。
- **旧浏览器迁移页**：仅在“程序目录已有旧 SEA 用户状态、且没有首个 Electron workspace”时触发；
  迁移页同时监听 `127.0.0.1:8321–8324`，用随机 token 路径、Host 校验、同源 POST 与 CSP 读取各旧源
  `localStorage`，按 8324→8321 合并（8321 同名键优先），所有源返回后才算完成。只导入当前缺失的键，
  已有桌面设置不会被覆盖；导入成功后写入 `.migration-v1.json`，失败则保留 `pending` 并下次启动重试，
  期间不删除旧浏览器或旧程序目录的任何数据。
  关闭窗口只隐藏到托盘，最小化或隐藏窗口（含关窗进托盘与协作窗口）会通过主进程 `minimize`/`hide`
  事件及页面 `visibilitychange`/`pagehide` 经窄钩子 `window.__subfabricPausePlayback` 暂停视频与外挂音轨播放；
  真正退出时先把根元素设为 `inert` 冻结 renderer 编辑，再经窄钩子
  `window.__subfabricFlushSave` 调用 `Projects.flushSave()`；保存失败或 10s 超时默认保持编辑并恢复交互，
  只有明确确认「不保存退出」才允许丢弃。窄钩子调用与干净退出冒烟通过；真实脏稿件关闭失败的人工交互仍未验收。
- **逐词字幕样式（3 选 1 弹窗）**：编辑器「样式」的按钮「逐词字幕样式」（`#btn-k-style`）打开二级弹窗 `#k-style-overlay`，提供 **颜色高亮**（`color`）、**\k 卡拉OK（逐词）**（`k`）与 **\kf 卡拉OK（逐字扫光）**（`kf`）三种样式，当前已选样式置灰禁用；时间轴与字幕卡片右键菜单已移除格式切换项。新建字幕、分句、重新识别与词编辑均通过 `applyActiveWordStyle()` 沿用当前所选样式。
- **字幕方案切回关闭特效**：在编辑器字幕方案下拉框切回「默认样式 · 关闭特效」（`off`）时，除关闭后处理特效与重置缩放为 `1` 外，同步通过 `DEFAULT_DRAFT_STYLE_PRESET` 恢复初稿默认样式（中英 `Comic Sans MS` 65 号、白字、逐词高亮 `#00ff00`、未唱 `#ffffff`、`MarginV` 125/120、`zh-top`）。
- **导入与编辑换行符**：新建项目的「导入字幕」模式提供「删除换行符」，每次新建默认开启；
  在创建请求前按最终勾选状态调用 `prepareImportedSubtitle`，删除字幕正文中的所有字面 `\N`
  （直接删除，不补空格），关闭时保留；不改源文件、不改 ASS 元信息，不处理 SRT 结构换行或项目包。
  区域导入先裁剪再清理。列表/句子模型用 `assPlainText(text, true)` 保留 `\N` / `\n`，
  颜色切片与 `\k` 解析也保留标记；英文分词按等长空白识别边界，保住原文位置与词时间。
  列表直接输入 `\N` 即可换行，Enter / Ctrl+Enter 沿用已有快捷键；视频仍走原 ASS/libass 渲染与命中映射。
- **导出区排列**：「导出视频…」与其余五个按钮共用一个双列 `.export-grid`，位于第三行右侧，
  左侧为「高级导出…」，不再单独凸出一行。
- **装配**：`editor/studio.html` 装载多个 `<script type="module">`（`js/studio.js`、`js/main.js`、
  `js/color-picker.js` 等）。主 hash 路由：`#/dashboard`、`#/home`、`#/new`、`#/settings`、
  `#/project/<id>`、`#/editor`；无 hash 默认 `#/dashboard`，旧 `#/resources` 转 `#/settings`、
  旧 `#/tasks` 转 `#/home`。
- **首次启动**：缺少有效的 `localStorage.sf-welcome-v1` 时显示 `#welcome-view`，编辑工作区置 `inert` 并隐藏。
  Windows Electron 采用欢迎、模型方案、模型与前置、大模型方案、网站登录五步。现有完成记录继续生效，
  可从「性能与调度」重新进入。浏览器保留两步流程。至少选择 CUDA 或 Vulkan 之一才可继续，不支持 CPU 推理。
  NPU 不在欢迎页出现：`GET /api/asr/hardware` 探到 Intel AI Boost / Ryzen AI 才在设置页显示。
  硬件探测：CUDA 走 `nvidia-smi`；Vulkan 用 `System32\vulkan-1.dll` + 非虚拟显卡列表；NPU 用
  `Win32_PnPEntity` 匹配 `AI Boost|Ryzen AI|NPU|IPU`（排除 Input/HID）。结果缓存 5 分钟，
  `?refresh=1` 强制重探。勾选写入 `asr/settings.json` 的 `backends`（`POST /api/asr/backends`），
  服务端 `modelAllowedByBackends` / `modelAllowedByHardware` 过滤 `resolveAsrModel` /
  `resolveDraftModel` / `resolveRerecogModel`；前端 `editor/js/welcome-model.js` 同步过滤
  `/api/asr/status` 的 `models`，系列没有模型时隐藏入口。已下载但不属于当前勾选/硬件的模型
  不删除也不混进正常列表，前端 `extraModels()` 把它们放进「其它模型」，只保留删除，不参与默认选择；
  NPU 没有硬件时连这里也不显示。云端识别不依赖本机加速，仍显示在「云端识别」。
  设置 → 硬件与运行环境 → 「重新进入欢迎界面」
  可再次打开；主题沿用现有令牌（Material 大圆角、UWP 近直角/无毛玻璃、Classic 默认），
  入场/勾选/极光背景动画在 `prefers-reduced-motion` 或 `data-motion=off` 时关闭。首帧由
  `editor/js/welcome-boot.js`（同步脚本）先挂 `sf-welcome-pending` 隐藏 App，避免闪一下主页再弹欢迎。
  未选中卡片使用主题 `surface-2` 的浅色底（不再回落到深色 `--bg-3`）；提示条用
  `grid-template-rows: 0fr → 1fr` 展开/收起，配合负 gap 抵消与 440ms 非线性曲线，
  选择状态切换时卡片、按钮、提示条连续移动，不跳帧。
- **模型与前置准备**：选择 CUDA/Vulkan 后进入 `#welcome-prep`，按所选后端展示显存建议（`welcome-model.js` 的 `welcomeRecommendations()`，
  CUDA 只看第 0 张卡、Vulkan 多卡取最保守单卡容量，下载体积不换算显存）。进入模型步骤时把原「语音识别」
  目录整体移动到 `#welcome-asr-mount`，复用系列卡、模型行、前置安装、目录选择与事件处理；
  「上一步」把目录移回 `#sf-asr-home`、停止准备轮询并保留勾选。`#welcome-next` / `#welcome-back`
  与 `#welcome-prep-refresh` 由 `project.js` 接线。离开模型步骤后恢复原目录。Windows 欢迎流程
  临时挂载设置中的大模型方案和网站登录控件，复用现有接口及凭据存储，支持跳过这两步。
  离开步骤时将控件移回设置，最终确认才保存 GPU 选择及欢迎完成标记。
- **UWP 浅色前景色（同步 15e8ef5）**：`studio-themes.js` 新增 `uwpLightColors()`，按强调色生成
  `--accent-text` / `--on-accent-hover` / `--on-accent-pressed` 与语义色；`applyTheme()` 在
  UWP 浅色下把角色写进控件与 canvas，并先清掉上一套内联语义色，避免切主题残留。
  `tests/uwp-light-test.mjs` 覆盖 9 组强调色与状态对比度。
- **Windows 欢迎页磁贴**：整张 CUDA/Vulkan 卡可点击。隐藏可见复选框并保留键盘和辅助技术语义，
  已选底色在悬停与按下时保持。流程采用固定底栏及可滚动内容区，转场遵守系统与应用动效偏好。
  首步只显示欢迎说明，方案步骤的外层采用透明背景，选中态由方案卡片本身显示。
  已在 Windows x64 打包版验证真实 CUDA/Vulkan 探测、五步完成与保存。真实模型下载和账号登录未运行。
- **文案层（i18n）**：`editor/js/i18n.js` 是显示出口；`editor/lang/zh-CN.json` 是「原文 → 可润色译文」
  词典，键缺失回退原文。`tests/gen-lang.mjs` 用共享 `tools/lib/copy_scan.mjs` 扫描
  `editor/studio.html`（文本/title/placeholder/aria-label/alt/value）、`editor/js/*.js`、
  `editor/server.js`、`editor/scripts/*`，跳过注释，保留已有译文和旧键；`tests/i18n-coverage-test.mjs`
  在回归里保证没有漏进词典的用户可见中文。新增动态 DOM 由 MutationObserver 落地后过词典，
  所以欢迎页、模型卡片、进度日志和提示框都不需要手写 `t()` 才能翻译。
- **入口生成**：`node tools/generate-studio.mjs` 把 `tools/templates/studio.html` 逐字节写到
  `editor/studio.html`（另从 `prototypes/subfabric-ui/` 拷贝 `themes.js`→`editor/js/studio-themes.js`、
  `progress.js`→`editor/js/studio-progress.js`，源不存在时保留现文件）。
- **静态白名单**：`editor/server.js` 的 `STATIC_RESOURCES` 显式列出 `editor/studio.html`、
  `editor/css/studio.css`、`editor/lang/zh-CN.json`、`editor/themes/subfabric-classic.theme.json`、
  `editor/assets/app-logo.png`、指定的 `editor/js/*.js` 与少量 `editor/*.js`、`editor/vendor/` 的 libass
  文件；另仅放行 `samples/` 顶层媒体/字幕。`editor` 下未列出的后端模块不随目录公开。
- **静态服务**：`staticResource` 拒绝反斜杠、空字节、`:`、`%` 及 `.` / `..` 路径段；`publicResource`
  逐级拒绝符号链接与祖先 junction。项目字幕、媒体、字体走各自 API。
- **UI 单入口**：旧 `editor/index.html` 与旧 CSS 已删除，旧视觉迁移为 `subfabric-classic` 主题包；
  根入口无论 `ui-config.json` 缺失、损坏还是 `{"ui":"legacy"}` 都只进 Studio，且该配置不对外服务。
- **主题包**：内置四个定义，但**只对外提供两个**——Windows 10(`uwp`)、Material You(`material`)；
  SubFabric Classic(`classic`) 与 Claude(`claude`) 已下线：定义、CSS/JS 分支与 `editor/themes/*.theme.json`
  都保留以便恢复，但 `themes.list()`/`get()` 会排除它们，设置里不渲染、旧 `themePack` 自动回退 Windows 10、
  导入同设计包被拒绝，静态白名单也不再提供这两个 JSON。残留的旧偏好与同设计导入包会出现在存储空间页，
  由用户确认清理。`design:"studio"` 仅保留给旧自定义包。运行期定义在 `editor/js/studio-themes.js`。自定义包只接受白名单键（`schema` `id` `name` `version` `description`
  `author` `design` `seed` `tokens` `assets` `builtin` `personalization`）、`#RRGGBB` 颜色令牌与内嵌 PNG/JPEG/WebP 预览；
  **不能**含脚本、CSS、HTML、SVG 或远程 URL。导入同名自定义包替换旧版，导入内置包生成 `-custom` 副本，
  内置包不可删除。
- **存储空间**：桌面从「全局设置 → 存储空间」进入，旧 `#/storage` 链接打开这一分类。
  统计、筛选与清理使用 `GET /api/storage` 和 `POST /api/storage/clean`。
  `editor/storage-scan.js` 只扫描白名单目录（项目中间文件 `audio.wav`/`peaks.bin`/`asr.json`/`reseg.json`/`draft.log`、
  `asr/models/*`、`asr/` 下的可选运行时、`__pycache__`、7 天前的日志），字幕、`project.json`、视频目录与
  `videos/` 永不进入清理集。客户端只回传扫描生成的 id，服务端按登记表与前缀边界复核；统计与删除都走
  `lstat` 不跟随符号链接，识别中的项目、当前/重识别模型、`asr/models/diarize`、ASR 基础运行时与 `ytdlp`
  一律标记受保护。删除逐文件进行并对 EBUSY/EPERM 退避重试；扫描会话 30 分钟过期，避免拿旧登记表删新文件。
  页面样式只用主题令牌：Material You 用 28px/26px 大圆角与胶囊筛选，Windows 10 用 2px 直角、磁贴与按下位移。
  主题残留（旧 `themePack` 与同设计导入包）在前端清理，会同时写回 `localStorage`。
  **SubFabric 占用可视化（2026-11-04）**：磁盘圆环在已用弧上叠加一层较细的
  `#stg-ring-app` 弧，长度=扫描到的项目/模型/运行时/缓存/日志总大小占磁盘比例，
  颜色由当前 `--accent` 色相旋转 135°（保持主题饱和度/明度，与已用弧明显区分）；旁边显示 `SubFabric x GB · 占已用 x%`，
  图例圆点同色，不额外扫描全盘大文件。
- **主题包压缩包（2026-10-27）**：导出改为 `.theme.zip`，内含 `theme.json` 与
  `layouts/home.json`、`layouts/library.json`、`layouts/editor.json`、`layouts/help.json`。
  `theme.json` 仍带 `design + tokens + seed + assets.preview`，并附加 `personalization`
  （accent / mode / motion / 背景 solid|aurora / 流光颜色与速度 / 毛玻璃三项 / `rimEnabled` /
  `rimSatLow` / `rimBriGain` / `rimSpecBase` / `rimPower`）与 `layouts` 快照。布局字段：
  `home.widgets`（主页小组件顺序）、`library.view|columns`、`editor.timelineHeight|panelWidth|splitPane`、
  `help.columns`；`studio-themes.js` 的 `validLayouts` 只放行这四页和上述键，数值有范围夹取。
  导入优先读 ZIP 内的布局文件再覆盖 `theme.json`，`applyLayouts()` 重排主页小组件、恢复库视图/列数、
  写入编辑器 localStorage 尺寸与分栏、设置帮助页 CSS 变量；选中带布局的包也同样恢复。
  背景图片与图片模糊/压暗不随包走（体积与素材归属），导出时 `background:image` 回落为 `solid`。
  `zip.js` 是零依赖 store 模式 ZIP 读写；studio.js 动态 import，失败时自动退回内置的同款 store ZIP 实现，因此旧服务进程没有新静态文件也能正常导出/导入，且不会拖垮整个外观模块。回归：`theme-pack-zip-test`（ZIP 往返、UTF-8 文件名、
  四页布局校验、导入导出接线）、`theme-packs-test`（个人化快照/非法键/包选择恢复）。
- **Material You 莫奈取色（2026-10-26）**：设置 → 外观 → 「莫奈取色」只在 MY 主题显示。用户选一张图片，
  `editor/js/monet.js` 的 `seedFromPixels()` 从中挑种子色，再交给现有 `themes.palette(seed, dark)`
  生成整套 Material 配色（`commit({accent:seed})` + `applyTheme()`）。算法是轻量近似 HCT：
  透明/过暗/过亮/灰像素跳过；按 15° 色相桶，权重 = 饱和度² × 中等明度偏好（暗部与高光降权），
  取最高桶并合并左右相邻桶做加权平均；最终饱和度夹到 0.35~0.75、明度 0.42~0.62，避免荧光色或近黑。
  没有可用彩色时退回中性平均色；全透明返回 null。图片先走 `prepareBackgroundImage()`（兼容 HEIC、
  压到长边 2560）再缩到 96px 取色，不依赖当前背景模式，也不会改背景图。回归：
  `tests/monet-test.mjs` 覆盖色相桶选择、灰图兜底、透明/空数据安全与设置页接线。
  主题色遮罩内新增 `#sf-monet-row` 的上分隔线（`margin-top:14px; padding-top:14px`），
  遮罩顶部内边距 16→20px，避免与上一行说明文字挤在一起。
  **三分配色预览（2026-10-28）**：莫奈取色下方显示三片扇形配色按钮（无拍照图标，SVG 绘制）；
  颜色来自最近一次图片取色的 `seedCandidatesFromPixels()` 候选色，未选图时用内置候选。
  第一个圆固定显示当前主题色（最近提取/应用到的颜色），其余为候选；点击只写当前包的 `accent`，
  由现有 `palette()` 生成整套 Material 配色。每个主题包在 `prefs.accentByPack` 保存自己的颜色；
  切换包时先存旧包、再恢复新包自己的颜色，MY 改色不会影响 UWP/其他包。
  **加载方式**：`monet.js` 只在点击取色时 `await import('./monet.js')`，不在 studio.js 顶层静态 import。
  原因：新增静态资源要重启服务才会进白名单；旧进程返回 403 时静态 import 会让整个 studio.js 加载失败，
  表现为主题不应用、背景流光停住。动态加载把影响限制在取色按钮本身。启用取色仍需重启一次服务。
- **背景流光不动（2026-10-26 修）**：根因是上一条——旧服务进程没有 `/editor/js/monet.js` 白名单，
  studio.js 顶层静态 import 403，模块整体不执行，`applyTheme()` 从未运行，`data-bg` 停在 `solid`、
  `data-aurora-motion`/`data-page-visible` 也没写入，CSS 的 `animation-play-state:running` 选择器
  永远不匹配。改为动态 import 后 studio.js 正常执行，流光恢复；参考
  `tests/monet-test.mjs` 的顶层 import 禁令断言。
- **主题示意图几何**：主题卡内的预览示意图按卡片自身 `design` 取圆角（Windows 10 2px / Material You 24px /
  Classic 8px / Studio 12px），不随当前启用主题的 `body[data-design]` 切换；UWP 的三条内容横条保持直角。
- **主题卡悬浮**：Material You 下悬浮非当前主题卡时，1px 边框以 160ms 过渡点亮为 `--accent`；当前卡继续
  使用 2px 选中环，UWP 保留其中性 `--muted` 悬浮边框。
- **描边映射开关**：`#sf-rim-enabled` 复用共享 `.switch` 组件（默认 38×20 / 14px，UWP 40×20 / 12px），
  不再使用 26×15 的自绘双伪元素开关；`configureRim()` 继续同步 `checked`。
- **下拉菜单描边层级（2026-11-08，已完成且已验证：源码与安装文件/API）**：CSV/JSON 与新预测标准菜单复用
  `.sf-choice-menu`，为高于导出浮层已升到 z-index 100010；MY 外置描边环仍为 100001。环挂载后菜单
  `.sf-has-rim` 隐去原边框，而环被不透明菜单盖住，表现为边线闪一下消失。`rim-curve.place()` 现在按所属
  fixed 弹层的 computed z-index +1 定位环，仍以 100001 为下限；不改变菜单、导出弹窗层级或交互命中。
  实际隔离浏览器记录修复前 100010/100001、修复后 100010/100011；延迟采样和截图确认边框持续可见，
  原 CSV/JSON 菜单与新两标准菜单均通过，UWP 保持原生中性描边。描边单元回归及六组定向 JS 通过，
  未进行安装版或真实稿件交互验收；证据与上方两标准校准共用 `_test/maintenance/workload-standards-20261108/`。
- **描边曲线拖动（2026-10-26）**：四个参数滑杆的 `input` 只调用 `rim-curve.js` 新增的
  `updateParams(prefs)`（更新参数 → 同步读数 → 重画 SVG 曲线 → rAF 更新已有环），**不再
  `applyTheme()`**。原实现每次 input 都会 `renderPacks()` 重建主题包卡、重播设置卡入场并重算全部
  令牌，视觉上像整页反复刷新；现在拖动只重画这一张曲线卡，`change` 松手时才 `commit` 写偏好。
- **开关关态配色**：`.switch-slider` 的关态轨道用 `color-mix(in srgb, var(--text) 14%, var(--surface))`，
  浅色模式是浅灰胶囊、深色模式仍是深灰；旧实现写死 `#2a2a34`，浅色主题下开关仍是深色的。
  开态仍走 `--accent` 渐变，UWP 的 `--surface-2` 轨道单独覆盖。
- **稿件归档与文件夹**：桌面 Studio 在本机偏好中用 `archived` 保存稿件 ID，独立于 `assignments`。
  首页和普通文件夹只统计未归档稿件，归档页单独搜索、筛选和取消归档。取消后恢复原分组，原文件夹已删除时回到全部稿件。
  归档不移动文件、不停止任务。普通文件夹右键改名或确认删除，拖到另一行上半部或下半部可插入其前后，顺序按 `folders` 保存。
  `#sf-archive` 固定在滚动列表之外，不参与排序或文件夹分配。
- **文件夹滚动条**：Material You 下隐藏 `#sf-folders` 的右侧滚动条（`scrollbar-width:none` 与 0 宽
  WebKit 滚动条），列表仍可用滚轮/触控板滚动；其它主题保留原滚动条。
- **文件夹头与弹窗**：`.sf-folder-head` 右侧不留内边距，`#sf-folder-add` 与每行删除 X 同为 34×34
  （图标 16px），两个按钮共用同一条右基线；新建/移除文件夹的页内弹窗用 `sf-dialog-veil-*` /
  `sf-dialog-box-*` 入场（UWP 150ms 淡变 + `scale(.96)`）、退场 120ms 反向，`closeFolderDialog()`
  等 `is-closing` 动画结束后再摘 `hidden`；减少动效或 `data-motion=off` 时动画时长为 0，立即收起。
- **文件夹不在识别时反复重建**：稿件识别进度会让主页每 1.5 秒推一次项目快照；`__sfStudio.projects()`
  先比对 `folders + assignments + archived` 的计数签名，只有文件夹名称/数量或归属计数真的变化才 `renderFolders()`。
  单纯进度变化只更新卡片，不重建 `#sf-folders`，也不会重播 Material 文件夹入场动画。
- **主页入场后不再二次刷新**：进入 `#/dashboard` 时磁贴有最长 330ms 错峰 + 420ms 的入场动画，
  而项目快照是异步到的，`refreshLibrary()` 还会再走一次 `renderWidgets()` / `syncDashboardMode()`。
  旧实现里 `renderWidgets()` 整块 `innerHTML` 重建、`syncDashboardMode()` 无条件调
  `animateDashboardCards()`，于是数据晚到会把磁贴节点全换掉、动画从头再播一遍 —— 看起来就是
  「动画播完过一会刷新一下」。现在磁贴只在第一次建节点，之后只改文字（`setWidgetText`）；
  `syncDashboardMode()` 只在 Material 主页 ↔ 磁贴模式真的切换、或显式切换主题时重播入场，
  项目数据刷新不再触发动画。`sf-studio-theme` 仍显式传入重播标记。
- **流光过渡**：`.sf-ambient i` 用 `background-color` 承接 `--sf-aurora-1..3` 并做 420ms 过渡，换配色或
  切换明暗都不硬切；动态/静态只切 `animation-play-state`，静态停在当前帧、切回继续漂移，不跳回原点。
- **流光速度（2026-10-26）**：外观设置「流光速度」滑杆 0.4×~2.5×（默认 1×），存
  `prefs.auroraSpeed`；`applyTheme()` 把 `20s / speed` 写进 `--sf-aurora-duration`，
  `.sf-ambient i` 的 `animation-duration` 读该变量。拖动时实时预览、松手才写 localStorage；
  静态流光下隐藏速度行。归一化：非法值回 1，夹取后保留一位小数。
- **提示条配色**：`#toast` 的底色/文字/描边改用 `--surface` / `--text` / `--line`（旧实现写死深色
  `rgba(22,24,31,.97)`），浅色模式下不再出现"深底 + 深字"看不清的提示；UWP 仍走右下 3px 色条那套。
- **空视频提示卡**：`#stage-hint .hint-card` 的底色改成 `color-mix(in srgb, var(--surface) 84%, transparent)`、
  文字用 `--text` / `--muted`。视频区本身是黑的，浅色模式需要一层浅色遮罩配深色字；旧实现只有
  2.2% 白叠加，浅色下等于一块黑卡片配灰字（实测底色 #060606），几乎看不清。深色模式仍是深色遮罩。
- **页签切回字幕页**：从角色/设置/日志回到字幕页时给 `.tab-body` 加 `is-instant-reveal`，不再播
  260ms 面板淡入 —— 字幕列表是工作区，改完角色切回来要能立刻点条目；新建字幕的 `opts.instant`
  走同一条路径。
- **编辑器布局记忆**：竖向分割线 `#vsplit` 松手时把面板宽（`--panel-w`，280~720）写入
  `localStorage['ss-panel-w']`，启动时 `applyPanelWidth()` 恢复；时间轴高度走 `ss-tl-h` +
  `applyTlHeight()`。刷新或退出编辑器再打开，左右比例与时间轴高度都保持上次拖动结果。
- **稿件库与编辑器双向转场**：单屏 Studio 从稿件库打开可编辑稿件及原路返回时，
  `project.js` 的 `transitionProject` 用 View Transition 配对稿件卡与舞台、封面与视频区。
  长 ASS 预览使用独立 Worker，按原文、特效、样式和语言顺序复用最近一次排版；导出仍同步处理。
  返回稿件库时在路由截图前取消后台解析、排版、字幕列表补测和待启动的 ASS 预览，暂停隐藏编辑器逐帧绘制；
  已完成的行高缓存保留，超过千行时按首屏高度限制同步测量，后续每批最多补测 24 张。保存仍走原流程，列表刷新等收起完成再执行，避免替换目标封面。
  路由同步提交，媒体独立加载，展开时将已解码缩略图一次绘入静态画布（长边最多 1920px），
  原卡片快照保持在上层，落位后由静帧接续，待新视频可显示且定位完成后用 180ms 淡出。工具栏、字幕栏、时间轴错峰进出，
  `studio.js` 跳过重复入场。双屏、减少动效、无对应卡片或缺少 API 时沿用普通切页。
- **编辑器三大板块入场（2026-10-26）**：进入编辑器或切换稿件时，视频区 `#stage-wrap` →
  右侧列表 `#editor-panel` → 时间轴 `#timeline-panel` 按 **0 / 90 / 180ms** 错峰播放
  `sf-editor-panel-in`（`opacity 0→1` + `translate 0 14px→0`），曲线与主页卡片相同
  `cubic-bezier(.2,.8,.2,1)`，时长取主题的 `--sf-card-duration`（UWP 180ms、其它 420ms）。
  由 `studio.js` 的 `animateEditorPanels()` 给 `#app` 加 `is-editor-panels-entering`，
  只在 `firstRoute || !wasEditor || h !== previous`（刷新、进入编辑器或换稿件）时触发，
  同一路由的重复 `applyHash`/项目数据刷新不重播；离开编辑器立即清掉类与定时器。
  `routeBooted` 记录本页第一次收到路由 —— F5 直接刷新在 `#/project/...` 时模块顶部的
  `route` 已等于 `location.hash`，没有这条会被误判成“同一路由的重复 applyHash”而不播动画。
  `prefers-reduced-motion` 与 `data-motion=off` 下关闭动画。只动 `opacity/translate`，不改布局，
  时间轴 canvas 尺寸不受影响。
  **字幕块随后逐个浮现**：时间轴是 canvas，块不能用 CSS 动画。`animateEditorPanels()` 派发
  `sf-editor-panels-enter`，`Timeline._armBlockEntrance()` 用 `_panelEntranceWait()` 读面板
  CSS 动画的剩余时长（WAAPI `getAnimations()`，取不到退回 `getComputedStyle` 的
  delay+duration），把 `_blockEnterAt` 放到**面板淡入结束之后**；`_drawLanes` 按可见顺序
  （`i - lo`）给每块算 `_blockEnterProgress()`：`opacity` 0→1（**只淡入、不做位移**），间隔 28ms、
  单块 480ms、总延迟封顶 392ms（ease-out）。入场窗口内 `drawIfNeeded` 保持重绘，结束后只多画一帧
  全不透明。刷新时 `studio.js` 的初始路由早于 `Timeline` 构造，构造时会检查 `#app` 上的
  `is-editor-panels-entering` 补排一次；字幕数据晚到时 `setLanes` / `setDuration` 会把起点后移一次。
  **等波形再浮现**：`_armBlockEntrance()` 若还没有 `peaks`/`waveform`，置 `_blockEnterWaveWait`，
  块保持隐藏；`setPeaks()`（或波形 PNG `onload`）调用 `_noteWaveRendered()`，再等约 80ms 让波形
  先画上去才起步。项目侧 `openProject` 通过 `setBlockEntranceWaveExpected()` 说明该稿件是否
  应当等波形（无音轨/无视频直接放行）；未知/迟迟不到时 2.5s 兜底，避免一直不出现。
  **解析完成后再起算 + 防整段跳过**：路由一进来就排的面板动画可能被大稿件同步解析拖过整段窗口，
  rAF 恢复时块会全部一下出现（用户实测「所有块闪出来」）。`setAss`/`setSrt` 在内容建好后调
  `Timeline.restartBlockEntrance()` 重新 arm；`draw()` 里 `_blockEnterDrawn` 守卫第一帧若已越过
  窗口就把起点后移，保证逐块动画一定被看到。
  **掉帧优化（2026-10-26，用户多次反馈后）**：浮现阶段**完全不画块内遮罩**（少一次全画布合成），
  也不再逐帧重绘底/标尺/波形或重排块内文字 —— 入场期间预渲染两张离屏图：
  「底色 + 标尺 + 波形 + 轨道底/标签」底图（`_ensureEnterBase`）与所有可见块的块层
  （`_ensureEnterSprites`，用 `_drawLanes(..., { blocksOnly: true, forceFull: true, collect })`
  一次性画好并记下每块裁剪矩形）。每帧只 `drawImage` 底图 + 按块裁剪块层（只套 opacity）
  + 播放头；播放头在入场时不画 `shadowBlur` 光晕（整条画布高的 shadow 很贵）。
  底图/块层键含尺寸、视野、缩放、时长、轨道版本、波形数据与主题色，变化才重建。
  **所有块浮现完毕后**才把预渲染一次的模糊压暗层（`_buildBlockBackdrop`，键 `_backdropKey()`）
  用 300ms 渐入（`BLOCK_ENTER_BLUR`）。动画帧里没有任何 `filter` 运算；进度仍为 0 的块直接
  `continue`；等待期也不逐帧重绘。
  入场结束释放离屏画布、回到原来的直绘路径，最终画面与优化前一致（模糊+压暗）。
- **拖拽磁吸（视频刚好铺满）**：拖 `#vsplit` / `#hsplit` 时先按视频宽高比算出「画面刚好铺满
  播放区」的值（宽 `vw + startPw - ar*vh`、高 `startTl + vh - vw/ar`）；候选值落在 ±32px 内
  用 `magSnap` 按平方衰减吸过去 —— 越接近越“黏”（阻尼），超过 32px 恢复 1:1 跟手；吸附点
  范围要落在 280~720 / `TLH_MIN..TLH_MAX` 内才启用。实测吸附点上 `video.clientWidth/Height`
  的比例与视频一致（1.7773 vs 1.7778）。
- **播放器进度条两侧的时间**：UWP 主题下 `#sf-play-time` / `#sf-play-duration` 原本沿用
  `#sf-player` 的 10px，4 小时视频读起来吃力；现提到 **13px/600**（与 Material 主题同口径）。
- **进度条悬浮时间**：`#sf-seek` 上盖着 `opacity:0` 的原生 `#sf-seek-range`。Chrome 的 range  「位置→数值」映射会在左右各内缩半个拇指宽，所以 CSS 先给 input 设 `appearance:none`（Material You
  下 input 原本是 `appearance:auto`，Chrome 会按 **UA 的 16px 拇指**算映射、忽略自定义拇指宽 ——
  实测只有 MY 主题偏，UWP/Classic 因自带 appearance:none 反而正常），再把拇指固定成
  `--sf-hit-thumb:14px`；提示时间按 `(x - 7) / (宽 - 14)` 反算，提示块也按拇指中心定位。
  旧实现直接用 `x / 宽`，4 小时视频两端能差约 2 分钟。
- **并排栏「人物」首次入场（2026-10-26）**：并排侧栏复用的是同一个 `#role-list`，因此
  完整角色页的 `is-role-entering` 卡片动画（260ms 淡入 + 上移/微缩放，按 `--role-i` 32ms 错峰）
  直接适用。`Panel._renderSplitRoles()` 用独立的 `_splitRoleEnterPlayed` 记账：只在**该会话第一次
  真正看到侧栏人物列表且有角色**时播一次；侧栏停在「备注」、或角色数据还没到时都不播也不记账，
  之后切回「人物」/数据到达再补播。它与角色页的 `_roleEnterPlayed` 各自独立，两个视图第一次打开
  都会各播一次；`resetEntranceAnimations()`（进入编辑器、载入/切换稿件）同时重置两者。
  调用点：并排启停、切回字幕页、`setRoles` 数据刷新、小顶栏切回「人物」。
- **字幕 + 角色并排**：标签栏最右的「两栏」按钮（`#panel-split-roles`）把右侧切成字幕列表 +
  角色单列：`#editor-panel.is-split-roles` 用 grid 排成 `1fr : var(--split-role-w, 30%)`
  （约 2:1~3:1）；角色列左边界有拖拽条（`#split-role-grip`），拖动改宽（108px ~ 面板 45%，
  双击复位、←/→ 16px 步进），宽度存 `localStorage['sf-editor-split-role-w']`；角色卡片**不覆盖尺寸**，
  与完整角色页共用 `.role-card` 规则（实测均 36px 高、内边距 8/10px），列内行距 10px（比角色页 8px 略大），
  只留名字（隐藏条数与「添加角色」卡）。仅 ASS（有角色）可用、SRT 隐藏按钮；
  偏好存 `localStorage['sf-editor-split-roles']`，切到角色/设置/日志自动收起、回字幕页恢复。
  宽度恢复不能只靠初始化那一次：面板还没布局时 `clientWidth=0`，按 45% 夹会把保存值压到 108~150px
  （用户看到的「刷新后变窄」）。现在记在 `_roleW` 里，`_applySplit()` 展开并排时用 rAF + 150ms
  再套一次 `_applyRoleW()`（按当前面板宽夹），刷新后宽度才保持。
- **时间轴块内波形背景**：`timeline.js` 的 `_drawBlockBackdrop` 先用 `waveBg` 把块内已画好的波形
  填掉，再画一次模糊波形并压暗。**不能**直接在原波形上重画 —— canvas 的 `filter` 只作用于本次
  绘制，重画等于叠加，块内会比块外更亮（用户看到的「Win10 主题字幕块边缘灰色遮罩」就是它）。
  模糊/压暗的**裁剪区必须和块的圆角边框重合**（`path.roundRect(x1+0.5, band.y, 宽-1, 高, 圆角)`）；
  以前用 `rect` 并把上下各外扩 2px，方块角与上沿会在彩色边框外露出一圈压暗遮罩（用户实测
  「边角超出彩色框范围，上方也超出了」）。实测修后块内亮度约 82、块外 110。
- **并排栏的小顶栏（人物 / 备注）**：并排模式角色列顶部有 `#split-pane-head` 两个标签；「备注」把
  日志页的 `#note-view` / `#note-empty` **节点搬进** `#split-note-holder`（事件委托挂在列表上，
  搬动不丢），关并排或切页时自动放回 `#log-pane-note`。窄栏里备注行改成「时间 + 删除 / 正文」
  两行、隐藏「停留 X 秒 · 创建时间」，行高从 ~139px 收到 ~89px。偏好存
  `localStorage['sf-editor-split-pane']`（roles / notes）。顶栏激活态的蓝色下划线用
  `.sf-studio #split-pane-head .split-pane-tab.active` 提权 —— UWP 会给所有按钮加 `.uwp-tile`
  （`border-color` 写灰），不提权的话 active 那条蓝线会被盖掉。
- **字幕列表高度缓存（2026-10-23 修）**：`editor.js` 的 `_rebuildMetrics` 只在拿到**真实宽度**
  （`w > 0`）时更新测量宽度并清空高度缓存。面板隐藏（角色/设置/日志页）时 `clientWidth` 是 0，
  旧实现会把 0 记成新宽度，于是在隐藏页里重建条目（改角色、改文本…）就清空了整张缓存，
  切回字幕页要按真实宽度重测所有卡片 —— 实测 1200 行约 500ms，表现是「点完人物立刻点字幕列表
  卡一下」。现在隐藏期间保留缓存与 `_metricsDirty`，列表可见后再校正，实测回落到约 19ms。
- **字幕卡字号**：`.cc-l1` 提到 **13.5px**、`.cc-l2` 提到 **11.2px**（原 12.5 / 10.4），行内编辑同步
  `13.5 / 11.5`；卡片其它元素同步一档：时间 **9.4px**（时长 8.6px）、角色 **10px**、样式 **9px**、
  播放态 **8.6px**、置信度 chip 8.6px、重识别按钮 18px，正文仍最大以保持层次。
  行内编辑的英文行改用 `--cc-text`（与中文同色，原 `--cc-text-2` 灰字在深色卡上难读），
  字号差保留主/副层次。卡片高度由测量容器实时量（`_measure`），不需要写死行高。
- **点文字进编辑的光标位置**：点卡片正文哪一行，编辑框就把光标放在**鼠标点的字间**（旧实现一律
  落在行尾）。`_caretIndexAt` 用 `caretPositionFromPoint` 把点击坐标换成行内字符偏移（多文本节点
  按前缀累加），`startEdit(item, line, caretAt, cardText)` 里再用 `_mapCaret` 把「卡片显示文本」
  的偏移映射到「编辑框文本」（卡片省掉了行首 `[角色]`，两者可能差一段）；取不到时回退行尾。
  正在编辑时点另一条：偏移必须在 `_render()` **之前**取（重建后原节点已游离），且 mousedown 的
  默认焦点动作会把焦点打回 body，所以补一个 `setTimeout(0)` 重新聚焦并落光标。
- **拖动字幕块后的词时长**：`karaoke.js` 的 `recalcWords` 在"只改时间、不改文本"时按原相对位置缩放
  （整块平移＝等长平移，拉长/压缩＝按比例），不再按字母数重铺；只有文本变了才重新分配。
- **手动分句（Ctrl+Enter）的切点**：英文走 `_splitPoint` 的**词边界**（与规范分词、词级时间同口径）；
  中文没有词边界，`splitZhText` 先按英文词数比例得到目标位置，再就近吸附到
  「标点之后 → 英文/数字串边界 → 字间（不拆代理对）」。旧实现直接按字数比例切，
  实测把「ABCDE FGHIJ」切成「ABCD」/「E FGHIJ」。
- **主题色遮罩**：`自定义主题色` 行与色板/恢复默认按钮同处 `.sf-theme-color-panel` 一块遮罩；
  MY 圆角 24px、UWP 2px、其它 8px，避免色板落在遮罩外。
- **角色列表入场**：每次进入编辑器后**第一次**切到角色页时 `#role-list` 加 `is-role-entering`，
  每张 `.role-card` 按 `--role-i` 以 32ms 阶梯执行 260ms 淡入 + `translateY(10px→0)` + `scale(.96→1)`；
  后续切回、数据刷新不重播；进入编辑器路由或载入/切换字幕文件时重置；减少动效或 `data-motion=off` 时关闭。
- **编辑器设置入场**：每次进入编辑器后第一次切到「设置」页时，`.settings-list` 加 `is-settings-entering`，
  直接子级 `.set-group` / `.st-card` 按 `--settings-i` 以 36ms 阶梯执行 260ms 淡入 + `translateY(8px→0)`；
  后续切回不重播，重置时机与角色列表相同。
- **模型列表入场只播一次**：`#st-models` 由下载轮询每秒重建；动画改由用户切换系列时给父级加
  `is-model-entering` 触发（基础主题 `sf-settings-enter`，UWP `uwp-enter-item`），260ms 后移除。
  `.sf-asr-model` 自身不再常驻动画，否则 UWP 会每秒重播一次缩放/淡入。
- **「模型与配置」卡留白**：`#st-models` 用 `padding-top:16px` 下移（`margin-top` 会和标题的
  `margin-bottom` 折叠，等于没动）；列表底部留 4px，同卡 `padding-bottom` 从 22px 收到 3px，
  使标题到首卡、末卡到卡底都约为 25px。
- **参数面板开关动画**：打开时面板从 `scale(.97)`、`translateY(10px)` 在 220ms 内放大上移到原位；
  关闭时用 `is-closing` 播放 180ms 的 `scale(.94)`、`translateY(-10px)` + 淡出，等
  `animationend`（260ms 兜底）后再 `hidden`，并恢复焦点、解除滚动锁。
  `prefers-reduced-motion` 与 `data-motion=off` 时关闭动画；关闭中途重新打开会取消退场，
  不会被旧定时器收起。
- **字幕列表滚动条**：`#cue-list` 的 thumb 使用 `color-mix(--muted 70%, transparent)`，比全局 25%
  更亮；hover 变为 `--accent`，Firefox 的 `scrollbar-color` 同步覆盖。
- **高级字幕操作（两个入口都要二次确认）**：`#btn-realign-full` 点击走 `beginRealignFull`
  → `panel.showConfirm`；SRT 稿件说明「会生成逐词 ASS、原 SRT 保留」，ASS 稿件说明「只改逐词时间」，
  确认后才启动。`#btn-diarize` 点击走 `beginDiarize` → `panel.showConfirm`，确认后才 POST
  `/api/projects/:id/diarize`；SRT 稿件不直接跑，提示先用全片逐词重校对转 ASS。
  两个入口都在 `#editor-advanced-actions` 的网格里，模板改动后必须重新生成 `editor/studio.html`。
- **编辑器入口与 ASS 导出**：隐藏编辑器顶栏的「全局设置」和编辑器设置里的「ASS 英文逐词转换」。
  「导出字幕」及复用此入口的「导出逐词字幕」使用 `<视频标题>_edited.ASS`。依次取来源视频标题、视频文件名
  （去扩展名）、稿件名和原字幕文件名（去扩展名），替换文件名中的非法字符。
- **逐词字幕修复**：打开或分段导入 ASS 时，始终自动检查同时间戳的逐词文本错位，只搬回唯一可匹配的文本。
  单行「修复字幕」从字幕卡或时间轴块的右键菜单进入。英文角色标签须位于行首，并与 ASS 的 Name 栏或配对中文行的
  角色标签相符才提示移除。异常行徽标沿用同一判据，逐词检测按完整英文正文计数。
- **全片术语表校对**：`#btn-glossary-review`（校对）。`POST /api/projects/:id/glossary-review`
  用「字幕翻译」那套模型通读全片中文字幕（行首 `[角色]` 与 ASS 覆盖标签先剥掉；正文超过 6 万字截断
  并在界面注明），找出中英文专有名词；**当前方案**术语表里已有的词由服务端带出现有译法
  （`known:true`，请求里也附带术语表要求模型沿用），其余由模型生成（`known:false`）。
  取正文的顺序：`asr.json` → `subtitleSource()`（当前字幕的中文轨）→ 直接解析 ASS/SRT 文件 ——
  **导入的 ASS/SRT 没有 asr.json 也能校对**（以前这里直接抛 ENOENT）。
  预览弹窗 `#glossary-overlay`：每行两个输入框（原文 / 译法）可改、可删，模型新生成的词用强调色
  亮框提示，术语表已有的词保持普通描边。主按钮**「应用到该视频（N 条）」**走
  `POST /api/projects/:id/glossary-apply-project`：把术语替换进**当前稿件的中文轨**（ASS 双语稿改
  `zh` 行；单语 SRT 直接改正文行，行首 `[角色]` 先摘掉不参与替换），**时间与英文轨不动**；
  替换后前端 `Projects.openProject()` 重新载入稿件，界面立刻显示新文本。勾选
  「保存到翻译方案术语表」时同时走 `editor/glossary-merge.js` 合并进方案——保留注释 / 分组 /
  既有顺序，已有词只改译法，新词追加到目标语言组（`##<glossaryLang>`，组不存在则新建）；
  不勾选则只改当前稿件、不动方案。旧接口 `POST /glossary-apply`（只存方案）保留。
  **中文轨识别（2026-11-01 修）**：ASS 样式名除 `中文/翻译/translation/zh` 外，还接受
  `chinese/chs/cht/简体/繁體/繁体`，并回退到事件正文含 CJK 字符；否则自定义 `CN` 样式会被当成
  英文轨，应用时找不到中文轨。方案术语表保存失败不再把已改好的字幕回报成 400：服务端返回
  `saveError`，前端仍重载字幕并提示「字幕已应用，但方案术语表保存失败」。
  **重复译文轨（2026-11-02 修）**：同一时间点存在多条中文轨时，`subtitleSource()` 不再抛
  「译文轨匹配不唯一」，而是把这些事件都记为 `row.targets`；应用术语时逐条写回，
  两条中文轨会一起替换，统计也按轨数累加。
- **全片语义重分句**：`#btn-reseg-llm`（校对）。前端把当前稿件每行（中文去掉
  `[角色]` 标签、英文）POST 到 `/api/projects/:id/reseg-plan`；服务端按 120 行分批让模型判断
  「哪些行太长、该在哪断」，模型只返回每行的 `parts`（中文/英文），**必须能拼回原文**才保留
  （中文忽略所有空白逐字相同、英文按单空格相连），否则记 `dropped` 丢弃。硬约束：只拆不合并、
  不跨行移动文字/角色；中文 >14 字或英文 >42 字符才考虑拆；中英必须在同一语义/标点边界对应。
  `#reseg-overlay` 预览（每行可勾选，显示原句与各段按比例估算的时间），应用时前端逐行依次调用
  编辑器自己的 `splitRowAt(item, enText, caret, { enFirst, zhFirst, quiet:true, deferUi:true })`：
  逐词时间按切点原样分配给两半、样式与角色标签保留，所以**导入的 ASS 也能重分句**（保存走编辑器
  原有管线）。**无逐词时间戳（含 SRT / 整句 ASS）**：前端 `resegNorm()` 先折叠 ASS 的 `\N` 行内换行
  与不换行空格，模型返回的切点才能和行文本对上；切点时间没有逐词表时按词数比例落在句内。
  批量应用时 `deferUi` **不**每切一刀就 `rebuildItemsAndLanes`/更新播放器，全部切完统一
  做一次；每 10 刀让出一帧并在 `#job-card` 显示「k/总切分」，长稿不再像卡死。
- **分段导入范围预览**：导入有效范围内有字幕时提供「清空选区后导入」。确认框显示起止、移除和导入条数，
  提示相交字幕会整条移除；按操作日志导入时隐藏此入口。
- **长任务进度（分段导入）**：`rimApply` 以 `rimBusy` 防连点；同样式 ASS 显示合并进度后一次原子替换，
  SRT/未知样式批量清理冲突后按「写入 k/N」更新 `#job-card`（每 20 行让出一帧）。
  结束后统一同步播放器与 `rebuildItemsAndLanes`，收尾隐藏进度卡；ASS 载入已做自愈，不再重复全稿自愈。
- **↑/↓ 跳字幕**：`shortcuts.js` 的 `prevCue/nextCue` 同时绑 `ArrowUp/ArrowDown` 与
  `Alt+ArrowUp/Down`；纯方向键走 `jumpCue(±1)`（选中并 seek）。输入框 / 行内编辑器 / 视频上的
  片段编辑框（`cueEditOpen`）以及任何模态浮层打开时不抢键——`anyModalOpen()` 列出 confirm /
  片段编辑 / 修复 / 查找替换 / 术语表 / 重分句 等 overlay id。
- **右下角进度卡跟随主题**：`#job-card` 背景使用 `var(--surface)` / `var(--line)`，不再写死
  `rgba(22,24,31,.97)`；浅色主题下与页面一致（之前是一块突兀的黑卡）。运行中的重校对浮层里
  「关闭」按钮文案变为「停止」，点击会先调 `realign-full-cancel` 再收起。
  说话人分离是长任务：进度卡右上角 × 的 title 变为「停止任务」，点击调 `diarize-cancel`；
  确认框对长音频显示预计耗时，按钮在 >30 分钟时变成「仍要分离」。
- **编辑器设置结构**：`#ass-fx-group` 必须在 `#fx-controls` 后正确闭合，后续「字幕显示 / 角色 /
  导入与音频 / 外观 / 导出」组保持为 `.settings-list` 的直接子级；否则整张后处理卡会吞并后续卡片，
  在窄面板里表现为内容显示不全。设置末尾只闭合 `.settings-list` 与 `#tab-settings`，不能再多一个
  `</div>` 提前关闭 `#app`——否则 `#timeline-panel` / `#hsplit` / `#vsplit` 会被挤出编辑器网格，
  时间轴整块消失。
- **编辑器设置窄宽**：`#tab-settings` 的 range 使用 `flex:1 1 0; min-width:44px` 先收缩，标签
  `min-width:56px`、row gap 8px，右侧 `.setting-val` 保留 `min-width:52px` 与 `white-space:nowrap`；
  拖窄右侧列表时数值不越界。
- **中英上下顺序说明**：`#ass-style-order-val` 通过 `ass-order-row` 独占一行（`flex:0 0 100%`），
  10.5px、左对齐。两句及以上双语 ASS 同时出现时，`prepareAssPresentation` 按句排列，每句中文下方紧跟对应英文。
  现有稿件打开后即生效。单个双语句沿用稿件上下顺序，显式定位、绘图和独立层沿用原布局。
- **Material 时钟**：外轮廓为 13 瓣波浪花形（SVG path，`r = 48 × (1 + .042 cos(13θ + π/2))`），外层 `span` 不再用星形 clip-path，轮廓只由 path 承担；时针与分针统一 `stroke-width:7`；SVG 中先画时针、后画分针，重叠时分针在上。
- **Material 需处理卡**：四瓣花形底做成 1:1 方形（宽 ≤190px，与处理中卡同高，避免抬高整行；SVG path，`r = 53.7 × (1 − .145 cos 4θ)`，`preserveAspectRatio="xMidYMid meet"`），底色为 8% danger 混 `--surface`；底形与两个按钮三部分都加 1px `--line` 框线；文字块水平垂直居中；右上 62px 圆形「继续处理」（play，accent 72% 混 surface 的低饱和底），左下 62×62 圆角方形「详情页」（info），两个按钮外移 5px 并压出轮廓。卡片与按钮的阴影只在鼠标悬浮时出现。继续优先打开第一个 attention 项目，没有项目时进入需处理筛选；详情始终进入模板里的需处理筛选。
- **Material 问候语（2026-11-04）**：花形按钮标题改为 `#sf-mu-greeting`，由
  `materialGreeting(hour)` 按本地时间切换：23–1「该睡啦」、1–3「晚安 好梦」、
  3–5「凌晨好，你起得真早」、5–8「早上好」、8–11「上午好，慢慢进入状态」、
  11–13「中午好，记得吃饭」、13–17「下午好，继续加油」、17–19「傍晚好，收个尾吧」、
  19–22「晚上好，慢慢来」、22–23「夜深了，早点休息」。`updateMuClock()` 每秒同步，
  日期仍显示在下方。
- **Material 改动圆环（2026-11-04）**：可编辑卡右下角新增 `#sf-mu-edits` 小圆环，
  数据来自 `GET /api/oplog/stats?days=7`（读取各项目 `oplog.json` 的操作日志条数，
  近 7 天一个改动计一次）；圆环按项目计数分段，中心显示所有项目总改动次数；
  颜色取主题 accent/info/success/warning/danger，超过五种时用 `color-mix` 派生。
- **YouTube 主播最近更新**：Windows 10 与 MY 主页使用同一个名单。桌面「设置 → 外观与体验」
  用热词输入行编辑 YouTube 频道主页链接或 @账号，离开输入框或按 Enter 自动保存；删除立即保存。
  有效名单应用到主页，按视频发布时间倒序。每 5 分钟检查更新，也可手动刷新。
  `GET /api/youtube/updates` 先显示按当前名单过滤的缓存；RSS 提供标题、频道显示名和发布时间，
  watch 页补时长；网络失败继续显示已有结果。Android staging 保留原有范围，省略主播组件、设置卡及请求。
  MY 主页整体 `padding-top` 54→64px。新建稿件与批量初稿合并为一张横跨两列的长卡，新建稿件主卡铺满整张长卡（`--surface-2` 底色、点击响应覆盖全宽）；批量初稿绝对定位覆盖在右侧（`sf-mu-combo`），子卡约占 47.5% 宽，左边界与上一排卡片对齐，右侧留出与上下一致的 8px 内边距。MY 胶囊只保留轻微上浮、边框和阴影，不再 hover 放大；点击胶囊手动刷新关注的主播。当前稿件卡新增「详情信息」按钮：点整卡或「继续编辑」进编辑器，点详情进 `#/details/<id>`；两个按钮悬浮时亮框并上浮 1px。批量初稿在长卡悬浮时同步亮框，自身再小幅上浮 1px。胶囊整体固定 `rotate(40deg)`，文字层反向 `rotate(-40deg)` 并微调 1px 保持水平居中；hover 只用 `translate` 上浮，不插值旋转/缩放。
- **Material 主页悬浮**：除时钟外，`sf-resume` / `sf-orbit` / `sf-mu-widget` / 注意力卡 / 项目卡统一为 1px `--accent` 边框提亮 + `--sf-hover-shadow` + `brightness(1.04)` + `translateY(-2px)`；时钟没有边框，只做 drop-shadow + brightness + 上浮。注意力卡在卡片悬浮时同时提亮四瓣描边和两个按钮边框。
- **新建项目页布局**：`#np-view` 导入模式为左右两列：左列「稿件预览 + 处理进度」，右列「输入与配置 + 生成设置」；两列等高（`align-items:stretch`），上卡顶边同线、下卡底边同线，中段因预览/输入高度不同自然错开，底部卡片 `flex:1` 填满列高。切到**创建初稿**时加 `is-draft`，变成三列：左列仍是预览+进度，中间输入，右下角的生成设置移到第三列并展开；三列按内容高度，底部不再 flex 拉伸，处理进度保持 `min-height:340px`。模式切换只用一个 View Transition：四张卡（输入、生成设置、稿件预览、处理进度）在同一个 `.46s cubic-bezier(.2,.8,.2,1)` 里整体移动/缩放，模式字段在同一次切换中完成；右侧两张不再单独做垂直 height 动画、100ms 停顿或分段展开/收起。`view-transition-name` 为 `np-input` / `np-generate` / `np-preview` / `np-process`。View Transition 处于 top layer；顶栏单独命名 `np-topbar` 并置于 `z-index:999`，卡片动画不覆盖顶栏，同时顶栏与侧栏文字不会被裁掉。减少动效或不支持时直接切换。稿件预览区固定 16:9、封面 `object-fit:cover`。置信度档位说明 `#np-confidence-desc` 用 `.np-conf-desc` 独占一行显示在置信度选项下方，长文案不再挤在选项右侧；「只导入一段」的 checkbox 标签 `.np-lbl-check` 用 auto 宽度 + nowrap，避免在时间范围行折成两行。处理进度卡内加 `.np-progress-box` 小框，`min-height:170px` 向下延伸到 idle 上方，显示当前百分比/状态和处理记录占位；卡片按内容自然增高，不再用固定高度或 flex 拉伸小框。分角色识别标题与「开启」同一行，开启在标题右侧。导入模式下语音识别组整体隐藏时，生成设置卡片说明与「翻译方案」标题之间不再保留空档。识别来源的 `openvino` 显示为「本机 Parakeet TDT V2（Intel NPU）」；说话人数字紧跟标签，与逐词样式/置信度控件左对齐，「区分说话人（中文行标 [SPKn]，按颜色区分）」独占下一行并保持单行。创建初稿的逐词输出使用颜色高亮。≤1080px 单列恢复预览 → 输入 → 进度 → 设置的顺序；详细信息页仍用原来的 2×2 网格。
- **弹幕备注条**：输入框、停留时长下拉与发送按钮统一 34px 高；「停留」在主题皮肤里被替换成
  `.sf-choice-toggle`（原生 select 隐藏），其默认高度只有 30~32px，所以备注条内单独钉
  `height/min-height:34px; box-sizing:border-box`；MY 下再把下拉圆角对齐输入框的 12px
  （原本 14px 胶囊看起来比输入框“高”），发送键保留 MY 的胶囊形状。三件套实测都对齐在 34px。
  输入框基础圆角 8px，Material You 下为 12px，Windows 10 主题下为 **2px**（含「停留」下拉，
  跟主题的直角语言走）；输入框占位文案为「输入备注/弹幕」；左侧**不再显示**
  「当前播放位置」（原 `#note-at`）：时间轴底部状态栏已经有同一个时间，两处重复且会误导；
  备注仍按发送时的 `video.currentTime` 记录。视频上的弹幕气泡同样**不再显示时间**（`paintDanmaku`
  只输出正文），时间点只在日志/备注列表里出现。
- **材质偏好**：毛玻璃压暗、模糊度、透明度由 `editor/js/studio-state.js` 保存、`studio.js` 同时算
  深浅色令牌、`studio.css` 末端统一应用，主题包不能绕开。
- **玻璃前景可读性**：`editor/js/glass-contrast.js` 把卡片自身的半透明背景逐层压到页面底色上
  （图片背景取 16×16 平均色，按 `opacity` 与 `imageDim` 合成）。浅色模式仅在浅色字至少 4.5:1、
  且比深色字更清楚时加 `.sf-fg-on-dark`；避免中灰背景被误配成白字。
  `readableForeground()` 保留已可读的颜色，否则向黑/白最小调整至 4.6:1；`studio.js` 的
  `.sf-readable-foreground` 局部映射次要文字、强调文字、成功/错误角色，同时更新旧 `--text-1/2`
  别名。两种明暗模式均校正次要文字；不调整字幕、角色色块或视频颜色。
  结构/`hidden` 的 MutationObserver 与主题/路由/窗口事件共用一帧调度，新角色卡、条件面板也更新；
  不观察自身写入的 style/class。主题预览图内部不参与。
- **浅色模式浮层用不透明表面**：浅色玻璃底色是 `rgb(0 0 0 / α)`，叠在浮层背后的**暗 scrim** 上会
  变成近黑色（用户实测：浅色模式「删除项目」确认框仍是深色）。`[data-theme=light]` 下把
  `.modal-surface/.rn-box/.pick-box/.fix-box/.ctd-box/.menu/#role-menu/#card-menu/#tl-menu/
  .sf-choice-menu/.sf-rate-menu/.fp-panel/.fr-menu/.sscp` 的 background 固定为**不透明的 `var(--surface)`**
  并去掉 `backdrop-filter`。⚠ `.sscp` 必须写进**同一个 `:is()` 清单**：玻璃规则的 `:is()` 里带 ID，
  特异性 1,2,0，另起一条 `.sf-studio[data-theme=light] .sscp`（0,3,0）压不住它。实测四个主题
  （UWP/Material/Classic/Claude）全部浅色浮层：0 个深色、正文对比度 ≥ 5.6:1。
- **颜色选择器浅色**：`.sscp` 原为整块深色（`#202027` + 亮字），浅色下补 `.sscp-head` 用
  `--surface-2`、`.sscp-x/.sscp-label/.sscp-fields` 用 `--text/--muted/--line`、输入框用
  `--bg-2`、色块描边改深色半透明。
- **浅色模式视频区**：`#video-stage` / `#video` 原来写死 `#000`，视频比例与舞台不一致时两侧是黑边，
  浅色主题下很突兀；`[data-theme=light]` 下改为 `var(--surface-2)` 并补一格 `--line` 内描边。
- **日志页浅色**：`#log-view` / `#oplog-view` / 备注列表 `#note-view` 原来写死 `#141418`，浅色主题下
  是一整块深色；改用 `var(--bg-2)`，`.oplog-row` / `.note-row` 分隔线用 `var(--border)`、悬停用
  `color-mix`、`.note-row.is-here` 用 `color-mix(var(--accent) 12%)`，级别色在
  `[data-theme=light]` 下换成深一档（error `#b42318` / info `#067647` / warn `#b54708`）。
- **「已校对」标签（全片逐词重校对）**：时间列底部 `.cc-times-rule`（虚线）+ `.cc-foot`（↻ 图标 +
  带描边的「逐词校对 / ✓ 已校对」标签）。三者都在 `.cc-times` 这一列里按流式排列：虚线与按钮的
  间距固定（`.cc-foot` 的 `margin-top`，与正文行数无关）；按钮用 `justify-content:space-between`
  左右对齐到 76px 时间列。时间字号 `10.6px`（原 9.4px）、行高 `1.45`、三行之间 `gap:1px`，
  左列整体 `padding-top` 下移一点。↻ 用 `display:grid; place-items:center` 居中并带 2px 底内边距
  （视觉上抬 1px）；Windows 10 主题下两个按钮的圆角改为主题的 2px（基类是 8px）。
  亮起 = 这一条不参与全片逐词重校对。
  状态存 `project.json` 的 `realignSkip`（开始秒 `toFixed(3)` 的数组），`POST /api/projects/:id/
  realign-skip` 原子写回；`runFullRealign` 按它过滤 targets（全被跳过时给明确错误，提示点掉标签）。
  行内编辑/查找替换等**文本变化**由 `markEditedRealignRows` 在重建条目时用「开始时间 → 文本签名」
  比对自动打上标签（点击可切回参与）。打开项目时 `openProject()` 先装载新项目身份、元信息与保存
  基线，再调用 `routeSub()`；首次构建即可读到 `realignSkip`，不再在末尾重复重建整份条目。
- **项目卡主去向与后台任务**：`editor/js/project-open.js` 决定卡片/「打开」去编辑器还是详情页。
  已有字幕时，即使视频还在下载或音频/波形仍在提取，也直接进编辑器；「更多」始终进详情页。
  无字幕的初稿/空白项目才先去详情页看进度。
- **在线源晚就绪**：稿件已绑定在线播放源但首次解析失败时，按 1.5s / 3s / 6s 退避重试，
  期间只提示「还没准备好」，不弹「没有可用的视频播放源」。重试耗尽仍保留在线源并提示稍后再试；
  只有确实没绑定任何播放源时才弹重新关联。
- **高级字幕操作的区域变体**：点击「全片逐词重校对」/「全片重分句」旁的 ▾ 或右键主按钮弹出 `.op-menu`（全片 / 区域）。时间轴浮条也可直接对当前选区逐词校对或重分句。
  选区域会先弹 `#op-range-overlay`（与分段导入类似的开始/结束输入 + 「用选区」按钮，打开时若
  时间轴有选区自动填入），确认后才执行。弹窗不压暗、顶部居中，且 `pointer-events:none`（只有
  框体可点）—— 开着框也能在时间轴上拖选区，点框外不会自动关闭（取消 / Esc 关闭）。区域重校对把 `{start,end}` 传给 `POST /realign-full`，
  服务端在 `runFullRealign` 里先按「`end > region.start && start < region.end`」过滤 targets ——
  **在加载对齐器之前**过滤，选区里没有句子时直接报错；区域重分句在前端按同一相交规则过滤
  `resegRows`，预览标题变为「区域重分句 · 预览」。
  **弹窗内点击不能清选区（2026-10-26 修）**：main.js 的「点画布外 = 取消选区」捕获监听
  原来会先于按钮 click 清掉 `timeline.rangeSel`，于是点「用选区」读不到区间、时间轴高亮也消失。
  现在该监听显式放行 `#op-range-overlay` 内的 pointerdown。
- **生成设置只有一个识别模型下拉（2026-10-26）**：删除了新建页/详情页的「识别来源」下拉
  （`#np-set-source` / `#dt-set-source`）。它和「语音识别」下拉其实是同一件事（当时用来按引擎过滤
  模型），现在统一成**扁平模型列表**：选哪个模型，来源就是它的引擎。详情页的模型下拉用
  `project.draft.modelId` 回显**这个项目实际用的模型**，而不是全局默认（`genLoad('dt', false, modelId)`）。
- **本地视频也可单独解析在线链接（2026-11-01）**：新建页的「链接」行与本地视频不再互斥。
  只解析链接（`/api/fetch/probe`，不下载）得到标题/作者/简介/封面后，若同时选了本地视频，
  创建请求带 `source` 元数据、视频仍走本地上传/初稿；只有没选本地视频时才走链接下载模式。
  详情页预览卡也加了独立的链接解析框：解析结果通过 `PUT /api/projects/:id/info` 写进
  `meta.source`，立即刷新预览、项目卡封面与列表，不改视频、字幕或处理进度。有真实封面时卡片隐藏占位胶片图标/「SUBFABRIC」字与 UWP 伪元素，不再压在封面上。
- **处理进度显示细节（2026-10-26）**：
  - 新建页的 PROCESS 卡不再只是全灰预览：创建初稿（链接下载或本地视频）后**留在本页**，
    每 1.2s 轮询 `GET /api/projects/:id/draft`，实时更新步骤灯、百分比、当前阶段、已用时间、
    预计剩余（优先用消息里的「剩 Ns」，否则按已用/百分比估算）、下载量/速度与最近 8 行处理记录；
    完成后按钮变「打开项目」，失败/等待翻译变「查看详情」。离开 `#/new` 时停轮询。
  - 详情页同一条进度卡新增 `#dp-meta`（当前阶段 / 已用 / 剩余 / 下载量与速度），步骤条当前步
    后面跟一行小字（下载 4% / 第 3/10 片）；失败步标红。`dpRenderDetail()` 与新建页共用，
    `dpParseTransfer()` 解析 yt-dlp 进度文案。
- **逐词写回不打断行内编辑（2026-11-06 修）**：单条重排与 ASS 全片重校对等待用户主动结束输入后写回，
  不再通过 `stashInlineEdit()` / `resumeInlineEdit()` 自动提交并重开编辑框（该旧机制仍会打断输入法）。
  显式 SRT→ASS 格式转换仍沿用先提交并 `flushSave()`、整份重载项目的既有路径。
- **首页卡片点击（处理中 → 详情）**：卡片/「处理中」组件在稿件仍在处理时点进去是 `#/details/<id>`
  详情页，处理完成后才进 `#/project/<id>` 编辑器。`project.js` 的 `.proj-card` 用 `isCreating(p)`
  分支，Material 的 `#sf-mu-processing` 用 `projectPhase(p) === 'active'` 分支；键盘 Enter/空格与
  「打开」按钮同一条逻辑。
- **需要重试的进度条转红**：`#sf-mu-processing` 在 `draft.status === 'error'` 或 `prepare.status === 'error'`
  时加 `.is-error`，进度填充 `var(--danger)`、底槽用 20% 红；列表卡片本来就有 `.pc-draft.error` 红色进度条。
- **时间轴字幕块样式（2026-10-25）**：块内中英文字重固定 **400（不加粗）**，不跟随字体设置里的
  加粗选项；选中块的左右边缘画**白色菱形手柄**（`_drawBlockHandles`：块高 ≥26px 时每侧上下各一个，落在中文/英文半区中心；更矮时退回中间一个。命中区仍是 `EDGE_TOL` 的拖边）；
  英文逐词区每个词起点画一条 **3/3 竖向虚线**（`_drawWordAxis`，只画在英文半区，不压中文）；
  点中/拖动某一根线时**只有当前块**的那根变白（按 `_wordDrag.block === block` 匹配，
  以前只比 row 引用，cue 没有 row 时会 `undefined === undefined` 让所有块同下标一起亮）。
- **UWP 特例**：默认 Windows 10 蓝 `#0078D7`；仅在未自定义强调色时使用该默认值，`SSAccent.set()`
  允许覆盖，设置页取色控件保持可用；形状走 2–4px 近直角、无 `backdrop-filter`。
- **Claude 特例**：暖纸底 `#F6F4EE` / 墨色文字 / 陶土强调 `#B0512F`（用户改色时用 `readable()` 兜底），
  容器圆角 14px、控件 10px、胶囊与进度 999px；控件描边走 `--outline`（比 `--line` 深，保证 1px 边界仍可辨识）；
  标题与统计数字用「拉丁衬线 + 中文无衬线」的同一字体栈。三处必须注意的层级：
  ① 共享层的浅色玻璃规则用 `:is()` 里带 ID 的选择器（特异性 1,2,0），会盖掉设计层的 `background`，
  因此 Claude 直接改写 `--sf-glass-*-surface` 为纸色，让压暗/模糊参数在纸面主题下自然失效；
  ② 编辑器的文本输入框（`#note-input`、`#search-box`、`.fr-input` 等）是 ID 级旧规则，设计层用同一份
  `:is()` 清单补 ID 级覆盖，否则圆角与描边会回到旧值；
  ③ `.switch` 是 `label.switch > input + span.switch-slider` 三段结构，基底的 `.switch-slider` 写死深色
  `#2a2a34`，必须整体换掉滑块本体而不是外层 label（label 是 `flex:1` 容器）。
  另外 `palette()` 派生出的 `--secondary-container` / `--tertiary-container` 在 Claude 下会收回到陶土家族，
  避免装饰性残留色。
- **Claude 深色强调色**：内置 seed `#B0512F` 是为浅色纸面调的，直接用于深色只有 2.6:1，
  箭头/计数/链接会糊在深底上，因此深色下换用提亮变体 `#DE8A64`（6.1:1）；不用 `palette()` 的
  `readable()`，因为它会把陶土一路洗成 `#EABEAE` 三文鱼粉。用户自选颜色时仍走 `readable()` 兜底。
- **Classic / Claude 主页**：隐藏右下角重复的「打开稿件库」`.dashboard-foot` 浮钮；`sf-widget-library` 作为第 8 张卡纳入错峰入场（延迟 385ms），与其余卡片同节奏出现。
- **MY 主题包缩略图**：`.sf-pack-art.material .sf-pack-symbol` 改用主页时钟同一 13 瓣路径，缩放到 49px 并在 57px 符号内留 4px 边距，避免左瓣贴边被看成裁切；不再用 24 点星形。
- **Windows 10 / UWP MY 图标**：UWP 把 `.sf-pack-symbol` 缩到 48px，material 花形单独用 42px 路径（3px 内边距），避免 57px 路径被裁掉右/下两瓣。
- **设计层与共享层的特异性战争**（Claude 踩过三个坑，都已用注释标在 CSS 里）：
  ① 共享玻璃层 `studio.css:4190` 的 `:is()` 里带 ID 选择器，特异性 1,2,0，会盖掉设计层的
  `background`——Claude 的解法是把 `--sf-glass-*-surface` 本身改写成纸/墨色，并给必须可见的
  选中态（`.cue-card.selected` 等）加 `!important`；
  ② 设计层自己的「深色表面扫描」与 `.sf-widget[data-tone=accent]`、`.cue-card.selected` 特异性
  同为 (0,4,0)，**谁在后面谁赢**——所以深色归一化必须排在所有状态/色调规则之前；
  ③ 编辑器的文本输入框是 ID 级旧规则，需用同一份 `:is()` 清单补 ID 级覆盖。
- **`--on-accent` 深色兜底按 design 分流**：Claude 用暖褐 `#241B14`，其它主题保持 `#101318`，
  避免波及 Material/Classic/Studio 的自定义强调色。
- **翻译行对应**：批量输入与输出按 §3 的 ID/原文契约校验，顺序变化按 ID 归位；
  缺号、重复号或原文不符时重试/拆批。单句保留 `1. 译文` 和纯文本兼容。
  `parseLineArrayReply` 识别到编号后也须通过编号校验，禁止剥掉错误编号按位置凑行数。

- **降批走阶梯而不是折半**（2026-10-21）：`llm-text.nextBatchSize` 一次砍到 1/3 左右
  （100→25→6→1），因为每一档失败都要付一次完整请求时间（实测 100 行约 90 秒），
  折半会在 50 行这种仍容易失败的档位多耗一轮。档位表 `BATCH_LADDER` 可调。
- **译文解析必须接受「空行」**（2026-10-21 修）：`DEFAULT_TRANSLATE_PROMPT` 第 5 条要求
  「原文为空的行输出空行」，但 `llm-text.js` 的逐行兜底原先无条件 `if (!line) continue` 把空行丢掉，
  行数少 1 → 整批抛 `format` → 严格提示词重试（还是丢）→ 拆半（空行仍在某一半）→ 一路失败。
  现象是**含空行的批次必挂、不含的必过**，与模型随机性无关（用户两篇稿件都复现）。
  现改为保留空行占位、只裁到「刚好 n 行」为止；裁不动再回退到旧口径。回归见
  `tests/parse-line-array-test.mjs` 的【5】。
- **打包不要用 `fs.cpSync`**（2026-10-21 修）：Windows 上源路径含非 ASCII 字符（中文项目目录很常见）时，
  `cpSync` 会让进程 **fast-fail（0xC0000409，无任何错误输出）**，`buildAndInstall` 的打包步骤会静默崩掉。
  已改为 `copyDir()`（mkdir + readdir + copyFileSync，同路径下 copyFileSync 正常）。
  `repair12-build-install-test.mjs` 之前一直「失败但无输出」就是踩的这个 —— 它的临时目录叫「源码」「安装」。
- **处理日志必须有上限**（2026-10-21 修）：`#dp-log` 的基础规则本来就有 `max-height:320px`，
  但 `studio.css` 里 `.ws-panel .dp-log { max-height:none; flex:1 1 auto }` 在 2×2 工作台里把它抹掉了：
  日志一长就把整个网格往下顶、整页变长（用户截图）。现改为
  `max-height: clamp(160px, 38vh, 420px)` + `overflow:auto` + `overscroll-behavior:contain`：
  内容少时撑满面板，内容多时自己滚，页面高度不再随日志增长（实测 200 行日志：日志框 306px / 可滚内容 3814px / 页面高度 = 视口）。
- **「生成设置」两处同形**（2026-10-21 修）：新建项目页 (`#np-view`) 与详情页 (`#details/:id`) 共用同一套
  2×2 工作台骨架，但右侧 GENERATE 面板长期是两套 UI——新建页是「翻译方案」卡片，详情页直接摊开
  「翻译模型 / 模型名称 / 翻译提示词 / 角色分析提示词」。用户在同一位置看到两种形态，会以为详情页是
  「回退到了老版本」。现统一为：两处都给「翻译方案」列表（同一份 `savedSchemes`，渲染函数 `renderDtSchemes`
  与 `renderNpSchemes` 共用卡片样式），手改参数收进 `details#dt-advanced`「高级 · 自定义翻译参数」。
  改模板要跑 `node tools/generate-studio.mjs` 重新生成 `editor/studio.html`，不能只改生成物。
- **桌面方案导入和导出**：大模型方案和字幕方案保留列表上的导入入口。打开一条已保存方案，从详情标题栏的「导出已保存方案」下载该条目的 JSON。新建方案需先保存；已打开方案的未保存改动不会写入下载文件。
  大模型沿用 `subfabric.translate-schemes` v1 格式，`schemes` 中只有当前编辑的已保存条目。服务商、模型、提示词、术语和参数随方案导出；密钥仅保留 `hasKey` 标记。导入兼容旧整包，重名自动编号。
  「测试 API」在标题栏报告进行中、成功或失败。关闭详情、切换方案或更改连接配置时，旧请求的结果不会写回当前表单。
- **卡片操作区按钮个数是 3 或 4**：`#home` 的 `.pc-actions` 里「更多」恒在、「重试/翻译」按状态出现、
  「打开」「删除」恒在。UWP 曾用固定三列网格，4 个按钮时会把「删除」挤到第二行、只剩 1/3 宽
  （用户截图报的「突出来一块」）。已改为等宽 flex：文字按钮 `flex:1 1 0`、图标按钮定宽 30px，
  3 个和 4 个都只占一行；「重试」在卡片内退成描边按钮，避免和「打开」两个实心强调色打架。
- **仪表盘网格：跨行与跨列必须成对考虑**（2026-10-20 修）：`.sf-widget[data-widget=settings]`
  与 `[data-widget=library]` 基础层各写 `grid-column: span 2`，这套账只有「主卡只占 1 行」的
  基础布局（Studio / Material / Classic）才配得平：`2+1+1` 与 `2+2` 都能凑满 4 列。
  **UWP 的主卡 `.sf-widget-resume` 跨 2 行**，网格少一行可用空间，第 3 行 `2+2` 会把稿件库挤到
  第 4 行、独占两列并空出右半边；因此 UWP 下这两个磁贴必须退回 `grid-column:auto`（`2+1+1=4`）。
  改这条规则前先数一遍「主卡占几行 × 后面还有几个 span 2」。
- **设置分类**：`studio.js` 的 `initSettingsWorkspace` 管理桌面设置搜索、分类提示和两个方案编辑器的子页。个性化提供外观与主页主播，字幕制作提供语音识别、大模型与翻译、字幕方案和编辑器偏好，媒体与服务提供下载与登录，系统提供硬件与运行环境、存储空间及 Windows 安装版的关于与更新。搜索限定分类和关键词，不检索用户输入。返回按钮与 Esc 共用来源路由。
  语音识别的「模型管理」「默认参数与热词」共用一级入口，保留原 `models` 和 `enhance` 路由。编辑器偏好复用时间轴灵敏度控件、跟随播放状态和快捷键列表。两种方案均使用分页和底部吸附的保存栏。翻译方案编辑表单与方案列表保持同级，新建和编辑时仅隐藏列表与列表操作。主页动态开关按本机保存，关闭不清空关注名单。
- **硬件与运行环境**：加速方式可直接应用，保留首次配置向导及前置依赖入口。全模型速度及双引擎测试仍隐藏。Windows 更新页包含版本、运行信息、手动检查、自动检查和下载开关、下载进度及安装并重启。安装经原生确认并安全退出后交给 NSIS。
- **热词自动保存**：「语音识别 → 默认参数与热词」编辑热词或强度后，合并连续输入并保存到本机设置；正常退出时先写完待保存输入。
  设置页隐藏操作日志挖掘及 LLM 分析选项、重排逐词时间说明卡片。编辑器仍提供逐词对齐操作。
  设置浮动状态 `#st-msg` 在空闲时不占位。`tests/studio-navigation-test.mjs` 覆盖自动保存、退出写入和模型选择。
- **桌面布局与悬停**：生产界面采用原有紧凑宽度，新建项目沿用原列布局。Windows 10 主题中按钮独占
  指针位置的 Reveal，其父卡片停止面光与边光。`tools/theme-visual-test.mjs` 覆盖 2560px 下的布局和指针移动。
- **下载与登录设置**：桌面检测到 Electron 登录能力后显示「登录 bilibili」及本机登录态管理，浏览器保留
  手动登录态输入。YouTube 卡片提供浏览器入口、文件导入与清除，画质与代理在同页配置。
  Windows x64 打包版已实测打开官方登录页和取消反馈，
  加密写入及复用由模拟登录接口验证，真实账号登录、会员画质下载和安装覆盖未运行。
- **桌面字幕方案**：中英字体、字号、颜色、粗斜、字幕顺序、逐词样式及后处理特效共用一个本机方案库。
  「高级特效」沿用基础样式的字段和双语分栏。总开关控制微光、高亮词放大、柔和淡入三个可组合选项，只有选中的效果展开参数。
  微光按范围显示语言，英文高亮词共用英文参数，跟随角色时可编辑备用颜色。折叠保留草稿，滑块与数值框共用原有预览和保存路径。
  套用时写入稿件，更新或删除库中条目不更改已套用的稿件。详情页导出单条原字幕样式预设，导入也接受旧整库文件，
  兼容旧纯 ASS 样式预设，本机视图继承旧样式预设及特效方案。导入重名自动编号，只导出参数及字体名称。
  编辑窗的预览固定在顶部，样式与特效表单在预览下方滚动，特效标题随卡片滚动。内置无音轨视频默认停在示例帧，可手动播放或重播。
  调参数时用现有 libass/后处理链实时重绘字幕，离开释放预览渲染器。
  方案表单隐藏逐词扫过和 SRT 预览字号，原方案字段仍可读取。Android 保留原编辑入口。
  整轨切换以 SubFabricKaraokeStyle 为准，重叠英文句固定累计，首尾相接的句子跟随整轨。编辑器按文档记录上次重叠的句子。时间或相邻关系改变后，颜色轨上已脱离全部重叠的累计句与邻句恢复逐词颜色，累计轨保持原样。拖动时先按旧范围换算词界，再以新范围生成切片与累计事件。解析时先按原文、说话人、图层及连续时间还原重叠区的完整切片，再分配其余译文锚点。「仅活动词」微光跟随高亮范围。累计模式下所有已亮起的词都保留微光直至句末。重叠双语对白在展示副本中按说话人转成单事件分别累计，独白的普通颜色切片仍在停顿时熄灭。预览和导出共用同一处理逻辑，见 §7 特效兼容。
  重叠组的上下方向跟当前方案走：方案选「英文在上」时排成英中英中，选「中文在上」时排成中英中英；
  编辑器把显式选择放在 `state.zhEnOrder`，服务端无此状态时从同一组双语对的先后反推，不再固定英文在下。
- **桌面编辑入口**：编辑器隐藏胶片图和外观设置，主题颜色在全局外观中管理。新建初稿的逐词输出统一使用
  颜色高亮，涵盖本地、链接和批量任务；创建流程隐藏自动重校入口。
- **设置作用域**：字体/字号/颜色等 ASS 设置写入当前项目稿件；文件夹只在浏览器本地记录分组，
  不移动 `projects/` 实际文件。
- **原型隔离**：`prototypes/` 各原型只用合成数据与独立命名空间，不连接真实 API、设置或 `projects/`；
  其模拟识别/进度数据不得当作真实引擎结果。
  可直接打开 `prototypes/wide-desktop/index.html` 试阅主页与存储空间。两页共享双栏框架，左列承载当前任务，
  右列承载主播动态或磁盘摘要。设置分类放在页头，窗口缩窄时右列移到主内容下方。原型待视觉确认。
  `prototypes/welcome-flow/index.html` 演示欢迎、CUDA/Vulkan、模型与前置、大模型配置和网站登录五步。
  切换保留前一步选择。模型准备、模型列表和网站登录均使用本地模拟，支持系统减少动效偏好。
  同目录的 `windows.html` 使用 Windows 主题生产样式与令牌，模型目录复用模板的系列磁贴，方案页复用原
  方案列表结构、工具栏和内联编辑器。原型交互只操作示例数据，供视觉评审。

### 全主题覆盖与防回归（2026-10-27）

**整体状态：进行中。** 下述公共修复与自动检查为“已完成且已验证”；条件任务的真实负载、
所有背景组合和原生系统界面仍待验收，不能把静态清单或可见状态采样等同于全部 UI 的视觉验收。

- 四个正式包以 `studio-themes.js` 的 `builtins` 注册表为准，分发 JSON 与注册表须一致。
  `palette()` 为每个包提供完整的表面、正文、边框、强调与成功/警告/错误/信息令牌；包只覆盖视觉差异。
  切换时重写完整令牌集，`--surface-3` 不再沿用上一包；强调填充保留用户颜色，
  `foregroundColor()` 的 `--accent-text` 专供可读文字，不用原始强调填充色承担小字。
- 公共 CSS 使用这些角色；批量队列和高级导出沿用 `--sf-radius`，增强后的批量下拉宽度同时约束
  `.sf-choice-shell`，不再只约束已隐藏的原生 select。新建页动态警告用 `--warning`。
  字幕卡辅助字使用可读次要色，Classic 的辅助字不再落到过暗的 `--dim`。
- [theme-ui-coverage.json](theme-ui-coverage.json) 是**静态发现清单**：55 个生产模板/JS/CSS/主题/文案文件，
  模板 1046 个 DOM id、92 个动态 id/模式、351 个动态 DOM 调用位置、内容哈希与令牌引用。目录递归枚举，新增文件也进入检查；
  `editor/studio.html` 另与模板逐字节核对。动态位置含辅助调用和注释线索，需要按上下文理解。
  未引用候选保留用于核实；例如玻璃偏好在 JS 中读取、动态令牌不能仅凭 CSS 引用数认定为废代码。

| 优先级 | 确认问题与定位 | 公共处理与验证 |
| --- | --- | --- |
| P1 | `studio-themes.js` / `studio.js`：成功、警告、信息角色缺失，UWP 深色后切 Material 浅色残留深色 `--surface-3` | 完整基础调色板；逐包/明暗/切换断言与浏览器计算样式 |
| P1 | `studio.css`：`.pc-st.st-done`、强调小字与 `.setting-val` 使用适合深底的亮色；浅色完成标签实测约 1:1 | 共用语义前景、成功色与玻璃合成校正；普通可测文字至少 4.5:1 |
| P1 | `studio.css`：`.fr-tabs` / `.fr-hint` / `.fr-menu-item:hover` 残留固定深底 | 改用表面/悬浮角色；四主题查找替换浮层夹具验证 |
| P1 | `studio.js`：动态角色卡、帮助卡和条件面板未随挂载/显隐校正前景 | 复用统一帧调度与结构观察；实际角色/模型/导出/文件夹弹窗验证 |
| P2 | `studio.css`：`--fg-dim`、`--ease-1`、`--font`、`--accent-a24` 无完整定义 | 分别复用 muted/ease/继承字体，补全 accent 的 24% 档及 clear 列表；引用检查 |
| P2 | 批量设置新控件尺寸与圆角未复用主题结构 | 同时约束增强包装层、复用圆角；两种视口队列与单条设置验证 |

**检查入口与维护方式：**

1. `node tools/theme-audit.mjs` 更新发现清单；它不会更新颜色例外。清单包含文件内容哈希，
   覆盖范围内的模板、JS、CSS、主题或文案有任何变化（包括纯逻辑改动）都须重新生成并审阅增量。
2. `tests/theme-audit-test.mjs` 已纳入 `node tests/run-all.mjs`。它核对清单/模板、四包与明暗的必需令牌、
   颜色格式、无默认值的缺失引用和状态对比度；新增 UI 必须审阅清单增量。
3. [theme-literal-exceptions.json](theme-literal-exceptions.json) 按文件、具体声明和次数限制已有视觉字面量，
   每项有原因。覆盖 CSS、HTML 内联/SVG、JS 模板以及直接 style 赋值；复用 `tools/lib/copy_scan.mjs`
   的 `jsLiterals(..., {hanOnly:false})`，英文动态界面也扫描。字幕/角色色块、中性合成、历史样式有明确边界；
   **保留历史例外不代表其所有条件状态已验收**。新增例外要说明视觉语义，不应为过检查而重建整份预算。
4. `node tools/theme-visual-test.mjs --out _test/theme-visual` 用已安装 Chromium 和现有零依赖 CDP 驱动，
   启动一次性源码服务，合成 ASS/项目并模拟欢迎硬件返回；不操作用户设置/稿件、不下载或运行模型。
   `SUBFABRIC_BROWSER` 可指定浏览器路径；缺浏览器或 CDP 超时直接失败。输出逐组件颜色、对比度、
   视口边界、主题/明暗/尺寸、截图及 `matrix.json` 状态；主题从注册表自动加入。
5. 运行时切换已打开的确认框、刷新持久化、真实参数表单的加载/编辑/底部、视频导出、角色/文件夹/
   高级导出/颜色选择/批量设置与下拉菜单均有案例；其余静态浮层用现有生产 DOM 显示夹具，
   不冒充真实 GPU/翻译结果。检查 hover/active、键盘焦点和浮层边界。
6. 静态测试用内存负例确认能检出缺失令牌、无定义引用、CSS/HTML/JS/SVG 固定色；浏览器每轮把测试
   按钮临时设成白底白字，必须测出 1:1，再恢复原样。生产文件和断言均不为负例改写。
7. CI 在 JS 全量回归后执行严格浏览器检查，上传隔离截图/矩阵，保留 14 天；没有新增 npm 运行时依赖、
   前端框架、构建步骤或像素比较库。当前使用计算样式/对比度/边界断言，截图供复核，**没有像素差分基线**。

**本轮验证范围：** 四包 × light/dark × 1440×1000、900×1000；736 个状态采样已通过，包含打开弹窗后切主题、
加载后的参数表单与刷新持久化；普通可合成表面的可见文字无低于 AA 阈值的候选，所测浮层无越界。
此前已抽查代表截图；全主题自动测量不能代替每个像素的人工验收。本次清单修复重新运行 736 个状态，
无发现；本地 JS 全量回归 142 passed / 12 partial / 1 diagnostic / 0 failed / 2 excluded。
部分验证沿用入口报告的硬件/素材限制。CI 接线的云端执行结果
与本地结果分别记录在交付汇报中。

**保留范围：** 真实下载/识别/对齐/翻译/编码作业的全部进度与失败载荷、NPU 专属状态、首次欢迎第二步
的完整模型准备、系统主题联动/任意自定义强调色、图片/流光/玻璃极值组合、所有滚动位置与遮挡关系、
原生文件框和字体面板仍需专项验收。梯度/图片背景、降透明度/禁用控件、视频/字幕/角色自定义色不进入
普通文字自动对比度断言；这些限制写入每份矩阵，不能据此宣称全量视觉通过。

## 5. 测试与验证

- `tests/subtitle-position-test.mjs` 覆盖双语定位、逐词切片、分轴恢复、重开与原稿变动保护。

- `node tests/run-all.mjs display-layout-test.mjs` 模拟慢副屏、暂停改字、过期会话与断屏回退。
  真实双屏验收需在隔离桌面数据目录打开测试 ASS，核对编辑屏保留任务栏与两屏独立全屏、上屏下沿无窗口灰条、进度悬浮提示、3× 播放、暂停首帧、倍速播放、
  连续跳转落点、改字与换人物、关闭预览和 Esc 恢复后播放位置。模拟检查不能代替双屏验收。

- **视频区单击、分句失败与重识别排队**（已完成且已验证，桌面源码）：隔离浏览器实测单击字幕播放/暂停，
  连续提交三区显示一紫两黄，重复提交被拒绝，失败和完成均推动下一项。模拟 HTTP 429 验证初稿与选区接口报失败，
  初稿保留识别结果，选区保留原字幕。未运行真实模型或安装包。

- **双语 ASS 重叠排列**（已完成且已验证，桌面源码）：合成旧稿经过真实编辑器打开和定位后，
  libass-WASM 画面从上到下为中英、中英，常规导出与预览使用同一份字幕。
  FFmpeg 像素回归覆盖直接定位与连续播放跨逐词切片，视频导出接口验证磁盘回退保留原稿。
  本轮未验证安装包。

### Android Windows 动效迁移（0.15.0，2026-11-17）

- **当前状态**：已完成且已验证（下述 WSA 范围）；原生动效实装完成，成员物理设备验收未开始。
- Windows 对照使用隔离服务与合成 ASS，实际核对首页/设置/编辑器及按压矩阵：105ms 按压、180ms UWP 入场、
  24ms 错峰、Reveal 面光与边光；没有打开或改写安装版用户稿件。
- 首轮 Java 构建因同名 `Interpolator` 导入歧义失败，已限定接口；首轮设备包因系统资源 ID 用作状态标签而崩溃，
  已改为弱引用动画映射，后续启动和真实按压检查通过；这些失败不计通过。
- 最终包通过 6 项专项检查：真实按压改变几何、取消恢复且不触发跳转、导航中间动画帧、共享渲染减少动画分支、
  翻译弹窗单实例字段/取消及既有数据保留。设备原生动画策略为开启；导航采样绘制 57 帧，稳定后 1.2 秒空闲 0 帧。初测在异步模型载入尚未稳定
  时记录到刷新；另行稳定后的 2 秒空闲对比（WebView 动画开/关）均为 0 帧。
- 本轮候选包通过 16 项编辑/导出/手势与五尺寸检查、12 项精简流程检查，原生视频/音频播放暂停通过；
  实际对照又修复翻译弹窗背景/字段重复；复测发现开启共享 View Transition 后，新建模式的延迟回调会覆盖默认识别模式，
  已将原生界面背后的 DOM 转场降级同步提交，保留 CSS/canvas 动效。最终包 6 项专项、12 项流程、390×844 的
  12 项编辑/导出/手势和视频/音频播放复测全部通过；实际窗口重复新建保持识别模式。五尺寸为本轮前一候选包结果，
  本次表单/转场同步修正后未重复整套五尺寸。
  另修正流程脚本对记忆设置分类的默认假设，并等待原生入场稳定；失败记录不计通过。
- 本轮 12 组 Android/主题 JS 回归、相关 ESLint 通过。ARM64 物理触屏、高刷新率设备和系统移除动画的实际开关验收未运行。
- 最终 APK 103,658,319 bytes，SHA-256 `1105c1f80a3458e47471b8ba2686041180b238c46fd02194fec9b910bc4d2a98`；
  已安装 APK、随包 15 个 studio JS 和字典逐字节核对一致。
- 4 份本轮测试稿仅归档，原文件保留；226 条既有记录的修订/媒体/归档状态、识别模型选择未改变，保留当前窗口。
  清理核对最初遇 JSON 可选字段省略的比较差异，归一化后只读复核通过，未重复写入已归档项。
- **GitHub 保存**：云端提交成功且已核对；源码、公开 APK 与签名/校验值核对一致，范围外源文件与旧 Release 保留。
  对照、构建与设备证据位于忽略的 `android/out/motion-*`。

### Android 工作流精简（0.14.0，2026-11-17）

- **当前状态**：已完成且已验证（下述 WSA 界面范围）；手机产品按 §4/产品范围精简，原生控件与专用渲染边界保留。
- 最终 APK 通过 12 项 WSA 流程检查：三项导航/主页、默认识别新建、相册/文件选择取消、精简设置、GGUF 管理、
  翻译方案取消与高级参数折叠、存储、稿件库、编辑工具/样式折叠、长按菜单、旧路由收口及既有数据保留。
  原有 219 条稿件记录（含历史归档）、识别模型选择与翻译方案未被界面裁剪改写。
- 本轮另通过 16 项编辑/导出/手势检查，包含真实 Android 输入并保存、双指捏合/等距框选、空白新增取消、长按、
  末行上方跟随，以及 320×650 / 390×844 / 626×998 / 900×420 / 1024×768 逻辑窗口；原生视频/音频播放暂停通过。
  随后的最终修正仅统一稿件按钮短文案，复测上述 12 项（含删除按钮），未重复整套编辑检查。
- 本次 12 组 Android/主题 JS 回归及相关 ESLint 通过；真实 GPU ASR、真实付费翻译与 ARM64 触屏/软键盘未运行。
- 检查中修复新建页面先堆空预览/进度再显示素材输入、切页继承滚动、字段自动聚焦冻结快照和翻译方案返回未取消的问题。
  首轮脚本因未等待模型目录载入失败；编辑脚本曾遇 WSA 空占位层及旧编辑窗未清退，已修正层级恢复和 finally 的异步语法，
  最终复测通过。首次流式安装停在未提交会话，已只放弃该安装会话并用固定 APK 推送安装成功，未重启 WSA 或操作其它应用。
- 最终 APK 103,645,798 bytes，SHA-256 `99fc04bcbe63e2f13f08abb83cb721d8b0f3fc8e4314950adc59ebc9babd850f`；
  与已安装包、随包 15 个 studio JS 和字典逐字节核对一致。证据在忽略的 `android/out/lean-*.json`。
- **GitHub 保存**：云端提交成功且已核对；源码、APK 与公开预发行的目标和内容一致，范围外源文件与旧 Release 均保留。

### Android 原生控件与捏合（0.13.0，2026-11-17）

- **当前状态**：原生控件和手势已完成且已验证（下述 WSA 范围）；完整移植进行中。
- 本次最终构建 16 项 WSA 界面检查通过：真实 View 层级、Android 输入/保存、导出 Spinner/返回取消、选中联动、已校对开关、
  双指捏合/等距平移框选、原生末行跟随、空白拖建取消与原生行长按菜单；320/390/626px、900×420 和 1024×768 窗口已检查。
  WSA 宿主实际手机窗口和宽屏窗口已通过窗口截图核对；ADB 黑区抓图不作为视觉验收依据。
  原生播放按钮在浏览器 userActivation=false 的冷启动状态下推进真实视频帧与音频并成功暂停；
  原生文件选择器实际导入 76,335-byte 合成 MP4，预览 640×360 / 8s，预览与上传复用同一媒体 ID，私有文件字节完全相同。
- 本次 12 组 Android/主题 JS 定向回归通过；相关 ESLint 无错误/警告。未重新运行真实 GPU ASR、长视频编码或云端服务。
- 初期发现自定义 select/字体列表投影、选中回调、原生输入身份和浏览器文件选择用户激活限制等问题，已修复。
  设备脚本初期因滚动位置、输入焦点和播放中等待可访问性空闲的假设失败，已改为实际字段输入断言及复用播放按钮坐标；此前失败不计为通过。
  本次安装保留 208 份已有稿件的修订和媒体；11 份本任务夹具仅设 archived 标记，文件保留。最终 APK 与安装包摘要、平台资产字节均已核对。
- 原生化边界见 §4；固定 Windows Phone 深色，普通 UI 已使用 View，专用渲染及高级二维色盘/装饰图尚非独立原生绘制。
  ARM64 物理手机、真实双指触屏/软键盘、系统大字体、Android 新旧版本与所有高级参数组合仍未验收。
- **GitHub 保存**：云端提交成功且已核对；17 个源码/测试/字典/文档文件原子保存，范围外内容保留。
  源码 CI 首轮主题渲染 Chrome 启动“找不到页面目标”，只重跑失败任务后成功；发布标签固定到该已验证源码。
  最终 APK 已发布并核对，详见 §6；报告位于忽略的 `android/out/native-*-results.json`。

### Android 手机字幕跟随（0.12.2，2026-11-17）

- **当前状态**：已完成且已验证（WSA 自动化范围如下）；完整真机验收未开始。
- 已复现 626×998 的当前字幕顶部 975px、底部 1101px 超出列表可见底部 997px；
  宽度缓存仍为 1112px、实际列表 616px，隐藏按钮 20px 而真实触点 44px，每行少算 24px。
- 最终 APK 的 42 项设备检查通过：320×650、390×844、626×998、900×420 和 1024×768，
  含首行/超长行/末行、旋转、隐藏页恢复、连续预览时钟、手动滚动保护/恢复、关闭跟随、编辑不受干扰。
  这是实际 Android 页面上的 300 行合成 ASS 与字幕预览时钟测试，不是长视频完整播放验收。
- 原媒体稿件另有 4 个真实 seek 位置核对通过；312.49s 时字幕顶部从 975px 调整至约 691px，
  列表顶部约 649px，当前卡片完整落在屏内偏上。原始 201 份稿件的 revision 与媒体关联均未变。
- 8 组定向 JS 回归及相关 ESLint 通过；桌面 `editor.js` 原文件未改变。源码检查点云端提交成功且已核对。
  CI 首次主题渲染因 Chrome 启动未找到页面目标失败，复跑全部检查通过；partial/排除项不计完整模型或 GUI 验收。
  早期检查发现末行边距、隐藏页尺寸时序、自动选中绕过手动保护以及预览时钟 seeked 误判，均已修正并复跑通过；
  测试脚本冷启动曾未等页面就绪，已补等待，不计入最终通过数。
- 最终 APK 为 103,616,891 bytes，SHA-256 `d887a5939f2ef8163f7c815fffdcbfd8d4737f9bbced947687c725c33f3ba3a5`；
  开发签名验证与保留数据覆盖安装通过，双 ABI 仍为 x86_64 / arm64-v8a。
- 未验证：真实手指滚动与软键盘、ARM64 真机、Vulkan ASR。之前 0.12.1 的播放验收仍属于历史范围。

### Android 长视频播放修复（0.12.1，2026-11-16）

- **当前状态**：已完成且已验证（WSA Android 13 / WebView 118，范围如下）。源码检查点按 §10 保存与回读，云端结果不代替设备验收。
- 已复现原包对非零 Range 二次偏移：请求第 128 字节实际得到第 256 字节，靠后区间报读取失败，
  浏览器报告 `PIPELINE_ERROR_READ: FFmpegDemuxer: data source error`；原媒体存在、文件未损坏。
- 最终 APK 的 20 项检查通过：1,296,989,376-byte HEVC 视频正确读取为 1920×1080、3178.218833s；
  首部/中段/尾部精确字节、单一长度头、后缀/开放尾段、全文件前缀、两个视频 URL、WAV 首尾范围、四个位置跳转、
  原播放按钮的真实视频/音频解码、列表/时间轴时钟和 ASS 像素均通过。6 组定向 JS 回归与相关 ESLint 通过。
- 首次 CI：190 组通过、15 组含跳过项、1 组失败（主题清单中的字典 SHA 未同步）；已重新生成清单，
  主题清单与 Windows 主题两组本机回归通过，最终全量状态以 CI 为准。15 组 partial 不计完整通过；
  `colorfix-test` / `font-status-test` 因需要真实项目/GUI 按既有入口排除，不视为本次验收。
- 0.12.1 APK 为 103,616,814 bytes，SHA-256 `6147ef8f22235656777505d48db55df01985dc2576c465080601720dc8aa717f`；
  开发签名校验、保留数据覆盖安装和设备 APK 同摘要核对通过。之前 0.12.0 的验证记录保留为历史。
- 开始前保留 201 份稿件元数据快照与当前稿件完整备份，测试只读取原媒体；最终字幕 revision 和媒体关联均未改变。
  一次诊断误读整文件曾导致 WebView 退出，已改为限量流式探针；重开后修订与媒体关联核对一致。
- 已解码视频帧的实际图像内容已核对；Windows UI 枚举未提供 WSA 前台窗口，本次未做该窗口的目视验收。
- 未验证：ARM64 真机播放、其他系统 WebView 版本及连续播放完整 52 分钟；不会用本次播放检查代替 Vulkan ASR 验收。

### Android Vulkan ASR 阶段（0.12，2026-11-16）

- **当前状态**：已实现但未验证；WSA 真实 GPU 模型推理未通过。ARM64 真机未运行，不把构建、模型文件校验或传输夹具当作模型验收。
- 已核对三份 GGUF 的固定 revision、字节数、LFS SHA-256 和许可，并完整下载校验后放入本机隔离测试环境；旧 ONNX 文件保留。
- WSA 枚举到 RTX 4060 Ti 的 Dozen Vulkan，基础 F32/F16/Q4 矩阵及输入更新自检通过；
  实际 Qwen ASR 无 EOS 循环、Parakeet 返回错误文本/零时长词、Qwen 对齐返回无效时间，因此本版本明确禁用已知失败的 WSA 驱动。
  中间的 Vulkan 扩展、shader 编译、推理与对齐失败均如实计为失败，没有使用 CPU 兜底；中途 WSA 客户端崩溃后已恢复连接。
- 本轮离线字幕文档与协议测试通过：真实时间的 ASS/SRT 序列化、CJK k 时间、多行双语 SRT、字面转义、无效结果拒绝、
  真实 modelId 下传、选择持久化、Qwen 对齐选项、600s 配置与无 GPU/保存失败守卫；协议测试为传输夹具，不是模型运行。
- 已完成且已验证：最终 APK 的 20 项模型/初稿手机和平板页面、6 项原生 GPU/旧 CPU 拦截与对齐写回守卫、
  8 项 ASS 编辑器回归全部通过；8 组定向 JS 回归与相关 ESLint 通过。五种页面尺寸为 320×480、390×844、626×998、900×420、1024×768。
  最终复查发现共享表单异步重新启用说话人分离，已在 Android staging 修正并复跑通过；早期界面失败不计入最终通过数。
- 已完成且已验证：固定归档的 8 个原生补丁文件可重新生成、重复执行不变且与构建缓存一致；修正过缓存换行差异。
  x86_64/arm64-v8a 均编译通过，JNI LOAD 段为 16KB 对齐；APK 不含 sherpa/ONNX 推理库，开发签名验证与覆盖安装通过。
  最终 APK 为 103,612,718 bytes，SHA-256 `95327e8fd87d114b41e3644ba45b00808a0f94e1f79d7a3e596cc59f314633d7`，与 WSA 安装包逐字节摘要一致。
- 已完成且已验证：升级前稿件/配置与旧模型已备份，195 份原有稿件 revision 未改变；测试只写隔离夹具。
  本轮源码检查点按 §10 的预期 HEAD 原子提交、回读范围检查与 CI 流程保存；云端保存不代表模型验收。
- 未验证：兼容 Vulkan 的 ARM 手机/平板实际推理、600 秒边界及长媒体全程识别、公网模型完整下载、实际触屏/软键盘。

### Android 手机布局与 Parakeet 历史验证（0.11，2026-11-16）

- **当前状态**：已完成且已验证（WSA Android 13 x86_64，具体范围如下）；完整移植仍进行中。
- 最终 APK 实际资源：工作页 65 项、Parakeet 动态页面 20 项通过，覆盖 320×480、390×844、626×998、900×420、1024×768，含 7 工作页、
  稿件库网格/列表、设置 6 分类；编辑器 5 页签与 13 共享弹窗专项实际 APK 76 项通过。
  动态初稿模式曾额外发现 320px 管理模型按钮/长标签横溢，修复后实际 APK 复测通过。
- 真实本机 WAV 生成 23 词颜色 ASS，44.1kHz 立体声 MP4 跨块生成 69 词 k ASS；
  取消保留初稿、并发文本修改拒绝覆盖、区间重识别绝对时间验证通过；模型 SHA 校验/单并发/导入保护通过。
  推理期间重载 WebView 后任务正常完成；取消状态不会误标为待翻译。原 ASS 设备回归、布局 10 项与真实 Android 返回取消通过。
  本次升级前 182 份既有稿件 revision 不变；保留升级前稿件/配置/WebView 备份，未回滚覆盖用户数据。
  `android/test-asr-wsa.mjs` 只创建隔离稿件，使用既有官方测试媒体，不改真实稿件。
- `tests/android-asr-test.mjs` 验证真实词时间结构在颜色/k/SRT 通道保留、坏时间和控制标签拒绝；
  本次 9 组 Android/主题/文案定向 JS 通过，修改 JS 的 ESLint 通过。
- 设备恢复入口：`android/test-phone-pages-wsa.mjs`、`test-phone-dialogs-wsa.mjs`、`test-asr-wsa.mjs`；
  另有 `android/test-phone-asr-pages-wsa.mjs`；布局脚本 `--source` 只供构建前预览，最终验收必须不带此参数；证据在忽略的 `android/out/`。
- 未验证：物理 ARM 手机/平板、真实软键盘、旧 Android、长视频全程识别、模型缺失时完整公网下载。
  现有模型完整校验不能代替公网模型下载验收；短音频识别成功也不代表任意素材准确率。

### Android 视频输入历史验证（0.10，2026-11-16）

- **历史状态**：已完成且已验证（WSA Android 13 x86_64）；完整移植仍进行中。
- 实际系统相册单选、文件选择、相册多选均复制真实隔离视频并校验字节；两个目录中的同名视频
  先后选择后仍分别导入正确内容，歧义 name-only 请求被拒绝。文件选择停留 133s 后仍成功，
  来源菜单取消立即恢复新建页按钮并保留前次文件，原生 pickMedia 取消返回 null。
- 排查新建/导入、批量添加、缺失媒体重选、手机设置工具/平板关联媒体及原打开视频按钮，
  视频文件输入和原生 RPC 都落到同一来源选择器；字幕、项目包、字体与网络下载未改成视频选择器。
- 初测批量相册确认后未返回文件，已改为显式解析 ClipData；复测两段视频返回且各自字节完全一致。
  relink 以真实导入 ID 验证 videoPath/name 更新、空请求拒绝和 ASS 原文保留。
- 本次手机/平板布局 10 项、ASS 编辑/渲染/保存/冲突设备回归、4 组 Android/主题/文案定向 JS 与修改文件 ESLint 通过；
  173 份既有稿件 revision 未变。初次静态检查因检查脚本缺少浏览器全局声明失败，补齐声明后 0 错误/警告。
- 设备恢复脚本 android/test-media-input-wsa.mjs（先用系统选择隔离夹具保存实际 File 引用，
  --batch 验证多选；夹具清单/结果在忽略的 android/out/media-input-*）。
- ARM 真机、Android 8–12 回退相册、远程文档提供者、长媒体未验证；批量识别流水线仍未接入，
  本次只验收批量视频选择与导入，不把选择成功记作识别成功。0.9 触控/导出历史结果独立保留。

### Android 手机触控与导出历史验证（0.9，2026-11-16）

- **历史状态**：0.9 已完成且已验证（WSA Android 13 x86_64）；完整移植仍进行中。
- `android/test-touch-wsa.mjs` 使用真实 CDP Touch/Mouse 输入验证单指新增并保存、双指框选/剩余指隔离、
  取消不新增、时间轴块与列表的下沉/长按菜单、超过两秒释放不穿透、鼠标兼容，以及英文逐词时间/元数据/注释保留。
- `android/test-gallery-wsa.mjs` 验证原视频窗口和窄屏布局、真实 H.264 成片写媒体库、非 pending/位置/字节校验、
  两次同名原片字节一致且不覆盖、拒绝将字幕写入相册、编码取消和原稿/原媒体保持。
- 8 组触控、6 组视频相册、10 项手机/平板布局、10 组导航/存储、原 ASS 编辑设备回归通过。
  加大菜单后发现长按释放可能落到新出现的菜单项，已改为消费释放点击；下一次主动点击仍能删除指定隔离字幕。
  字幕辅助首次遇到 CDP `Promise was collected`，独立重跑 12 组通过；8 组定向 JS 与本次修改文件 ESLint 通过。
  框选按钮原为 27px、长按菜单按钮原为 32px，本轮统一改为至少 44px，并验证边界。145 份既有稿件 revision 不变，最终 APK 与设备包哈希一致。
- 系统文件窗口实测 ASS 保存和取消：隔离文件后缀 `.ass`，内容与原导出结果逐字一致，取消不生成文件。
- 初次构建因误改固定 EJS 依赖版本而失败，已恢复 0.8.0 及原摘要；首次文字断言因逐词标签打断字符串而失败，
  改为解析可见文本并单独核对原词时间。手势和持久化本身通过，不用原始 ASS 的连续字符串冒充可见字幕。
- 本轮未跑 ARM/物理触屏、真实软键盘、Android 8–9、长媒体全程、真实付费 LLM、公网下载和全部编码器；
  历史结果独立保留。媒体库记录已核对，未针对特定相册应用做界面验收。

### Android 手机独立编辑器历史验证（0.8，2026-11-16）

- **历史状态**：0.8 手机界面已完成且已验证（WSA Android 13 x86_64）。完整移植仍进行中，识别层不在本阶段。
- 新专项 `android/test-phone-layout-wsa.mjs` 覆盖 320×480、390×844、626×998、900×420、1024×768，
  卡片/列表的真实打开触点、16:9 预览、时间轴绘制、功能区到底、独立页返回、顶部操作、角色/设置页签、
  主播组件移除和主页继续编辑先回库；另以本机隔离媒体验证明暗预览。10 项通过；
  修订后的导航/存储设备 10 组及原版 ASS 导入、中文组合输入、样式编辑、逐词保留和 revision 冲突回归均通过。
  字幕辅助 12 组设备回归、8 组 Android/主题/文案定向 JS 及本次修改文件 ESLint 通过。首次小屏检查发现筛选/提示条挤占列表，
  已收起筛选并移除提示条；主题清单刷新后检查通过，卡片/列表进入动画的触点采样改为等待稳定。
  覆盖安装前保留私有数据备份；安装后 127 份既有稿件全部保留且 revision 不变，设备 APK 与本地 0.8 成品哈希一致。
- 保留共享编辑器载入时的中文标点规范化；布局切换以首次载入后的快照比较正文，导入原文副本逐字保留。
- 本机全量 JS、Python、公网下载、编码与真实 LLM 本次未重跑；历史结果不代替本次验证。
  ARM 物理手机/平板、真实软键盘与长媒体未验收。GitHub 保存结果在交付时独立核对。

### Android 手机导航与应用管理历史验证（0.7，2026-11-16）

- **历史状态**：0.7 手机导航与应用管理已完成且已验证（WSA Android 13 x86_64）。
  完整移植仍进行中，识别层不在本阶段。
- 本次专项：320px 小屏、390px 竖屏、900×420 紧凑横屏、1024px 平板，底栏命中/遮挡、底部面板、
  原稿件创建/保存/重新打开、文件夹操作、设置/帮助/存储导航；真实应用存储与操作统计。
  10 组设备专项通过，包括保存失败留在当前页、面板内可读错误、文件夹 DOM 更新后仍能操作、平板切换关闭手机面板。
  首轮发现秒级时间戳漏报和重复扫描重置选择，分别改为纳秒 stat 校验和扫描串行，完整复跑通过。
  原有 ASS 和字幕辅助 12 组设备回归通过；8 组 Android/主题/文案定向 JS 通过。
  本机全量回归本次未重跑，云端完整 JS/主题/Python 检查独立核对；不把历史媒体/服务验证当成本次结果。
- 清理仅操作本次创建的隔离缓存夹具，原媒体来自此前的隔离下载测试；验证伪造/混合 ID、扫描后文件变化、
  活跃后台服务拒绝、确认取消、显式确认、原文/备注/日志/媒体字节保持和清理后重建。未清理任何既有稿件缓存。
- 脚本：`android/test-mobile-wsa.mjs`，要求 WSA 与已有隔离媒体 ID（`SUBFABRIC_TEST_MEDIA_ID` 或此前下载夹具），
  输出 `android/out/mobile-*`。物理手机/平板、真实软键盘、ARM、真实 LLM 与长媒体本阶段未验收。
  已确认仍待完善的非识别入口包括独立分析模型/热词候选、LLM 角色辅助和操作日志完整分页（频道更新在 0.8 按用户要求移除）；
  该列表只记录本轮确认的缺口，不宣称其它全部 API 已完成移植。
  历史字幕辅助、下载、视频编码结果独立保留在下节；本次不重跑公网或编码全链路。
- GitHub 与 CI 以预期 HEAD 事务和交付核对为准，不以云端保存代替设备验收。

### Android 字幕辅助验证（2026-11-15）

- **当前状态**：0.6 字幕辅助链路已完成且已验证（WSA Android 13 x86_64，隔离 LLM 协议接口）。
  完整移植仍进行中，识别层不在本阶段。
- 原界面预览/编辑/确认、模拟 320/390/1024px 布局、术语保留已有译法/方案注释与分组、字幕标签/逐词/时间保留、
  稿件 revision 冲突、过期术语配置拒绝、语义旧预览拒绝、模型改写拒绝、重复行号去重、非法 JSON、
  返回/切换稿件取消、迟到结果拒绝和术语撤销等 12 组设备专项通过。逐词时间前后逐项相同，
  原有方案的注释、其它语言分组和 Key 均保留；独立方案快照冲突在原生层拒绝。术语保存的迟到响应不会切回旧稿件或把日志记到后来打开的稿件。
  原编辑器 ASS 与完整翻译协议/冷启动/中断/并发编辑的设备回归通过；本次 10 组定向 JS 和新测试 ESLint 通过。
  首次构建被 CRLF 锚点校验拦住，stage 读取行尾规范化后通过；首次设备脚本的标点/混合行尾期待
  与共享编辑器载入规范化冲突，改以已保存快照验收后完整复跑通过。浮层曾被后台进度卡遮挡，调整层级后触点命中检查通过。
- 证据：`android/test-assist-wsa.mjs` 和 `tests/android-assist-test.mjs`，输出在忽略的 `android/out/`。
  使用隔离 OpenAI 兼容接口及假凭据；不调用真实付费 LLM。真实服务、ARM 真机和长稿未验收；
  历史 0.5 公网下载/0.4 编码结果在下节独立保留，不据此宣称本次重新验收。
- 本机全量 JS 本次未重跑（上一阶段 CRLF 正则失败及隔离 LF 复测见下节）；本次定向回归与云端 CI 单独核对。
- **GitHub 保存**：本节与阶段代码按预期 HEAD 事务一起保存，最终提交与 CI 状态在交付中单独核对。

### Android 下载验证（2026-11-15）

- **当前状态**：0.5 下载链路已完成且已验证（WSA Android 13 x86_64，真实 HTTP/MP4/DASH 与两站短视频）。
  完整应用移植仍进行中；识别层不在本阶段，物理 ARM、会员/地区限制、真实登录 Cookie、长视频/大文件未验收。
- 本次通过：单文件 MP4 与来源逐字节相同；DASH 分轨下载/原生合并并完整解码，含音轨且时长约 8s；
  纯音频下载不误判视频轨。原下载窗口 320/390/1024px 模拟视口触控布局，新建 ASS 与素材关联，保留已有稿件和导出记录。
  实际传输中取消、同任务重试、下载进程故障隔离、Activity/WebView 销毁后继续完成，以及强制停止后重开识别中断。
  首轮验收发现自定义下拉触控高度、旧任务重投递/同 ID 重试服务状态问题，均修复后完整流程复跑通过；
  测试脚本的首次 DASH 夹具输出目录、稿件 meta 取值和行尾保存等待已纠正，失败记录保留在忽略输出目录。
- 公网验证：WSA 直连域名解析失败（shell ping 同样 unknown host），未修改系统网络。
  用仅绑定主机回环、经 ADB reverse 的临时 CONNECT 代理保留端到端 TLS 校验；两站真实解析通过。
  YouTube 19.014s / 475,990B、bilibili 11.605s / 301,315B 的短视频实际下载、合并、双轨探测和全片解码通过。
  测试结束恢复原代理设置；这不代表 WSA 当前可直连，也不代表全部站点/格式已验收。
- 登录设置：生产 Cookie 保存/Netscape 文件导入、清空输入、API 不回显、私有文件密文与冷重开保留通过；
  仅使用隔离假凭据，未向真实服务发送用户 Cookie；带登录信息的任务拒绝开发明文诊断。
- 离线回归：5 组 Android JS、主题/文案 2 组、4 个 Python 边界用例及本次 Python Ruff/JS ESLint 通过。
  完整 JS 本机 Node 24：186 passed / 14 partial / 1 diagnostic / 2 failed / 2 excluded；
  失败为未改动的 `oplog-editor-test` / `reflect-lock-test` 对本机 CRLF 文件使用 LF 正则；
  有关源文件/测试与远程 0.4 基线规范化行尾后逐字节一致，隔离 LF 副本两项均通过，未改桌面代码或断言。
  部分执行/排除涉及模型、私有素材和独立浏览器条件，不算通过。WSA ASS 与既有 LLM 设备回归复跑通过；
  LLM 首次在设置载入期间填值导致保存超时，重跑生产表单及完整协议/中断/冲突场景通过。
  历史 0.4 视频导出验证独立保留在下节，本次未重新编码覆盖其全部场景。
- 设备脚本：`android/test-download-wsa.mjs`（合成媒体/任务/布局）、`test-download-public-wsa.mjs`（临时测试代理/公网）、
  `test-download-settings-wsa.mjs`（隔离设置，不适用于已配置真实下载 Cookie 的档案）。证据保存在 `android/out/`，不入库。
- **GitHub 保存**：本节与阶段代码一起按预期 HEAD 事务保存；最终仓库/提交/CI 状态单独核对并在交付汇报中使用约定状态。

### Android 视频导出验证（2026-11-15）

- **当前状态**：0.4 导出链路已完成且已验证（WSA Android 13 x86_64，实际本地视频/系统目录/编码器）。
  完整应用移植仍进行中；物理 ARM、真实硬件编码及长视频不是本次验收范围。
- 本次通过：原“更多”入口/导出弹窗，320/390/1024px 控件边界；系统 SAF 目录授权和重启保留；实际 H.264、AV1 成片。
  640×360/8s 合成音视频经主机 FFmpeg 全片解码、ffprobe 视频/音轨/时长检查；帧像素确认中文、逐词绿色高亮移动和定位标题，
  Roboto 缓存字体镜像参与导出；原片 SHA-256 完全相同，ASS 导出不带渲染垫背事件，源稿件保持不变。
  同名默认拒绝、显式覆盖后完整内容核对；实际编码中取消不发布成片；Activity/WebView 销毁后前台服务完成 AV1。
  开发构建的定向故障注入只终止编码进程，编辑器与稿件仍正常；整应用强停后任务显示中断。无媒体 SRT 仅导出字幕，
  返回键只关导出窗口；x86_64/arm64-v8a 所选 native 库聚合静态检查无未解析 C++ 符号（不等于 ARM 推理验收）。
- 本次曾发现并处理：共享垫背函数缺常量；导出的 ASS 误混入渲染垫背事件；kvazaar 原生 mutex 崩溃。
  已补齐共享模块并运行纯回归、分离渲染/下载字幕、隔离编码进程并停用不稳定路径。HEVC 成片测试因 WSA 无平台编码器跳过，
  已验证能力过滤和请求拒绝。安装曾因 WSA Windows 验证请求发送失败受阻，经用户确认空闲并授权重启后正常覆盖安装。
- 恢复入口：`node android/test-export-wsa.mjs [fixture.json]`；需通过系统选择合成 8s/40s 媒体和 `SubFabric-WSA-*` 测试目录，
  夹具只保存媒体 ID/目录名。设备报告与成片在 `android/out/export-acceptance-*/`；纯共享导出回归为 `tests/android-export-test.mjs`。
  本次定向 JS 回归 7 通过、0 部分、0 失败，ESLint 定向检查通过；0.3 翻译、ASS 编辑和键盘布局设备回归复验通过。
- 未做：ARM 真机/Android 15 的 16KB 运行验收、硬件编码成功/故障回退的真机路径、4K/HDR/长视频、云文档提供者、
  实际 Parakeet 推理与真实付费 LLM；平台 HEVC 无条件时不执行危险替代。已保留升级前稿件、密文设置和 WebView 备份，
  不回滚新稿件；非正常强杀发生于提供者写入时，临时文档或旧文件备份仍可能需要用户检查。

### Android 外部翻译验证（2026-11-15）

- **当前状态**：0.3 翻译平台适配已完成且已验证（WSA Android 13 x86_64 + 隔离模拟厂商）；
  没有调用真实付费 LLM，不能把协议模拟当成译文质量或真实服务可用性验收。
- 本次通过：原生产设置表单创建方案；320/390/1024px 参数框宽度和边界；Android Keystore 密文落盘、接口无 Key，
  冷启动解密并复用凭据；OpenAI / Anthropic 请求协议、术语表、单句接口；拒绝重定向、HTTP 错误不回显凭据、原生取消。
  实际全片翻译弹窗拒绝 source 错配回复后拆批成功；ASS 保留英文原事件、逐词时间、特效标签、注释与未知元数据。
  第二批请求期间强停：已保存 5 行，重启只补余下 7 行；原字幕菜单重译并保存；并发修改使旧批次 revision 写回失败，
  保留并发改动；切换项目后单句迟到回复返回冲突，不污染新项目。
  SRT 保留编号/原时码/英文标签/空行的纯回归通过。本次定向统一回归 7 通过、0 部分、0 失败；
  另复验真实 ASS 渲染、手机/平板视口、键盘收缩/恢复布局，ESLint 定向检查通过。
- 本次曾发现：手机设置字段被侧栏挤到 50px；批量保存后旧编辑器状态造成后续单句保存冲突。
  已改为手机单栏表单和显式刷新项目/save revision，并完成上述定向复验。
- 恢复入口：`node android/test-translation-wsa.mjs`（WSA/ADB，临时模拟接口及反向端口，测试后移除自建方案）；
  `node tests/run-all.mjs android-translation-test.mjs translation-alignment-test.mjs llm-params-test.mjs`。
  设备报告 `android/out/translation-wsa-report.json`，升级前稿件/WebView 已备份；不恢复旧快照覆盖用户新数据。
- 未做：真实厂商/真实 Key、付费翻译质量、物理 ARM/软键盘、长时间后台任务保活；APP 被杀时中断并保留已存批次，
  不宣称有后台常驻服务。下载、视频压制、其它 LLM 辅助任务与识别新 UI 仍未完成。

### Android ASS 编辑器验证（2026-11-15）

- **当前状态**：完整安卓移植进行中；本阶段 ASS 编辑链路已完成且已验证（WSA Android 13 x86_64）。
  0.1 的 Parakeet/SRT 历史冒烟不代表 ASS 验收；本次复用并验证真正的桌面 ASS 编辑链路。
- 本次已通过：SDK/APK 签名与覆盖安装；真实 libass WASM 非透明像素；中英逐词分组；中文组合输入事件与自动保存；
  英文词时间、未知段、注释、定位标签保留；字号面板写回；触屏添加/拆分/合并及空 ASS 首条创建；
  真实触屏长按角色改名、选择后拖动时间轴；原生系统字幕/
  字体选择器、Roboto 缓存与预览；MP4 关联、流式音频与波形；系统创建器导出 .ass 并重新解析验证；项目 ZIP 导出经
  桌面校验器通过，系统选择器重新导入后字幕/备注保留；revision 拒绝过期覆盖；强停后恢复当前项目、保存原文和字体缓存。
- 390/320/1024px 实际 WebView 视口检查通过：工具栏不越界，手机列表保留编辑高度，时间轴可用；500 句/1000 事件
  长稿仅挂载 8 张卡片且可滚到第 500 句。此为 WSA 单机结果，不是手机性能承诺或 ARM 真机验收。
- 本次曾发现并修复：手机控件溢出/列表被挤压、预览画布在尺寸变化后未重画、首次字幕时钟延迟重置跳转、
  系统文件创建器追加 .txt、字体选择器引发页面重建、键盘使 WebView 同步变矮时未切换紧凑布局。
  修正后定向复验；同宽度收缩/恢复布局回归通过（390×650 → 390×350 → 恢复），真实软键盘仍待手工验收。
  ASS 阶段云端全量 JS/Python 与主题浏览器检查已通过；后续增量以对应 CI 为准。
- 恢复入口：`node android/ass-core-test.mjs`、`node android/test-ass-wsa.mjs`、
  `node android/test-ass-touch-wsa.mjs`、`node android/test-ass-actions-wsa.mjs`、`node android/test-ass-large-wsa.mjs`、
  `node android/test-ass-keyboard-wsa.mjs`（设备脚本需要 WSA/ADB）。
  纯 ASS 回归已由 `tests/android-ass-test.mjs` 纳入统一入口。报告、系统导出文件和截图在 `android/out/`。
- 未做：物理 ARM 手机、真实软键盘手工输入、4 小时级稿件与 Android 中途杀进程的任务恢复；翻译/下载/压制等完整
  移植尚未完成，不能把桌面历史验证当成安卓验收。旧原型数据升级前已备份；不回滚用户已保存的新稿件。

- `translation-alignment-test.mjs` 覆盖模型合并原文后重新编号并重复末句凑数、缺号/重复号、
  原文回显不符、空译文、重复原文和特殊字符；隔离 HTTP 服务验证前批失败后后批原位落盘、
  只补未完成行及补翻后缓存/字幕一一对应。`repair13` 验证新契约下的上下文、稀疏待翻行和拆批。

- `tests/anthropic-llm-test.mjs` 通过隔离服务和回环模拟厂商验证翻译方案、单条翻译、术语表校对、
  反思纠错和热词分析。覆盖系统提示词、分块文本、思考块、输出截断重试、HTTP 错误、重定向拦截、
  密文保存和跨协议凭证隔离。Node 22 全量回归 181 通过、1 项诊断、14 部分执行、0 失败、2 项排除。
  ESLint 0 错误。Chromium 实际渲染 4 套主题、744 个状态、0 问题；导出对话框使用固定编码器能力，
  避免在主题测试中触发本机编码探测。真实 Claude 服务与 GPU/模型推理需要另行验收。

- **导入/列表换行符验证（2026-10-27，已完成且已验证）**：`subtitle-linebreak-test`
  验证导入开/关、ASS 元信息与 SRT 结构保留、实际列表提交、普通/颜色切片/`\k` 保存重载、
  预览标记与逐词时间；`studio-navigation-test` 走选文件后切开关、实际建稿 POST、默认复位与导出网格。
  实现阶段的历史验证为相关回归 19 组通过、`word-boundary-test` 1 组部分通过（未配置
  `SUBFABRIC_PYTHON`，跳过 Python 行为探针）。首次云端全量回归 140 passed / 13 partial /
  1 diagnostic / 1 failed：漏同步 `theme-ui-coverage.json`，导致 `theme-audit-test` 失败并跳过浏览器步骤；
  同轮 ESLint 与 Python 检查通过。清单已按新增两个 DOM id 和相关源码变化更新，未改变主题令牌或
  颜色例外；本次本地全量与 736 个浏览器状态的验证见上节，已完成且已验证。开发期间的文案漏项、
  源码换行编码和新增测试夹具问题已修正。本轮未做真实媒体播放、GPU 或视频压制验收。
- **JS 全量回归**：`node tests/run-all.mjs`；带机器可读报告：
  `node tests/run-all.mjs --report _test/maintenance/js-results.json`。入口先跑 `tests/gen-fixture.mjs`
  生成 ASS 夹具，再**串行**执行 `tests/` 根目录的 `.mjs`，默认注入 `SUBFABRIC_TEST_ISOLATED=1`、
  `PYTHONDONTWRITEBYTECODE=1`，不连接默认 8321 服务、不写用户设置或稿件。报告只记录本轮结果。
- **只跑单项**：`node tests/run-all.mjs secret-store-test.mjs translate-schemes-test.mjs`。文件名须匹配
  `^[\w-]+\.mjs$`，`gen-lang`/`gen-fixture`/`ass-fixture`/`run-all` 这些 helper 不可选。
- **结果口径**：`passed` / `partial` / `diagnostic` / `failed`。`partial` 表示输出出现跳过标记
  （缺素材、私有夹具或 GUI/硬件限制），不算完整通过；`diagnostic`（`rows-timeline-test.mjs`）是诊断脚本，
  不计入断言通过数；`EXCLUDED` 固定排除 `colorfix-test.mjs`（需真实用户项目）与
  `font-status-test.mjs`（需真实 GUI 与项目）。单项超时 180s；有 `failed` 时退出码 1。
- **ASR 纯逻辑单测**：`tests/faster-whisper-test.mjs`（XXL 参数跨版本、JSON → segments、进度解析）、
  `tests/glossary-repair-test.mjs`（术语表修复的命中与误伤边界）、`tests/welcome-model-test.mjs`
  （CUDA/Vulkan/NPU/云端模型的可见性、双引擎依赖、其它模型、过滤后默认选择）、
  `tests/glass-contrast-test.mjs`（玻璃背景 alpha 合成、相对亮度、对比度与浅色前景阈值）、
  `tests/asr-params-test.mjs`（模型参数 schema/默认值/范围校验/`multipleOf` 吸附/重置语义；
  已停用引擎的旧 schema 保留但模型不可达）、
  `tests/asr-params-api-test.mjs`（隔离服务上的 GET/POST 保存、状态摘要、恢复默认，退役模型返回 400）、
  `tests/asr-model-args-test.mjs`（参数 → 命令行 → worker argparse 的静态契约；含已停用引擎的旧分支，
  只验证静态拼接，不代表模型仍可运行）、
  `tests/asr-bench-repair-test.mjs`（速度测试工作目录不得落 `%TEMP%`、退役引擎统一兜底与安装接口拒绝）。
  这些测试不加载模型、不需要 GPU。
- **文案覆盖**：`tests/i18n-coverage-test.mjs` 用 `tools/lib/copy_scan.mjs` 重扫
  `editor/studio.html`、`editor/js/*.js`、`editor/server.js`、`editor/asr-params.js`、`editor/scripts/*`，要求每条
  用户可见中文都能在 `editor/lang/zh-CN.json` 找到键；`node tests/gen-lang.mjs` 负责补齐/保留用户润色。
- **兼容别名**：`node tools/repair15-regression.mjs` 内部转发到同一实现，参数相同。
- **编辑器入场**：`tests/editor-panels-entrance-test.mjs` 守三板块 CSS 的 0/90/180ms 顺序、
  `studio.js` 的刷新/进入/切换触发与事件、以及 `Timeline._blockEnterProgress` 的左→右顺序、
  等待、ease 与延迟封顶；`tests/studio-navigation-test.mjs` 走真实路由断言类名出现/清除。
- **打开稿件懒加载**：`tests/project-open-lazy-test.mjs` 守 meta+字幕并行、轻量 ASS 校验、
  只构建一次、视频/波形提前请求、peaks 合并、libass 首帧后加载；`tests/repair05-project-load-test.mjs`
  断言 `routeSub` 执行时新项目身份已就位（A/B 失败、快速切换、卸载与保存 flush 行为不变）。
- **Python 隔离回归**：先设 `$env:SUBFABRIC_TEST_ISOLATED='1'; $env:PYTHONDONTWRITEBYTECODE='1'`，
  再对 `confidence-test`、`draft-role-gap-test`、`fetch-format-test`、`glommed-split-test`、
  `frame-units-test`、`asr-segment-parity-test`、`vibevoice-worker-test`、`diarize-wav-test` 逐个执行
  `python -B tests/<名>.py`。
- **SRT→逐词 ASS / 事后说话人分离**：`tests/srt-ass-test.mjs`、`tests/speaker-map-test.mjs`、
  `tests/realign-batch-test.mjs`（批量分段 / 按行切回词时间）、`tests/srt-realign-api-test.mjs`、
  `tests/srt-ass-e2e-test.mjs`（假 `qwen_align.py` + 真 Python，跑通 realign→apply→writeSubtitle）、
  `tests/realign-cancel-api-test.mjs`（长任务取消后作业 canceled、Python 进程已结束）、
  `tests/diarize-api-test.mjs`（隔离服务 + 假 `diarize.py`：regions / 人数 0 与 3 / 取消后
  worker PID 已结束）、
  `tests/advanced-actions-test.mjs`（二次确认入口 / 路由接线 / 模板一致 / 进度卡主题）。缺 Python
  或 CUDA 时相关用例输出 `SKIP` 记 partial，不加载真实对齐器/分离模型。
- **静态检查**：全仓 JS 用 `node --check` 遍历 `editor/`、`tools/`、`tests/`（跳过 `vendor/`、`jsmod/`
  镜像与依赖目录）；Python 用 `ast.parse`。开发期另跑 ESLint、Ruff：`npx --yes eslint@9 editor/ tools/ tests/`
  与 `ruff check .`（配置见 `eslint.config.js`、`ruff.toml`），二者都不是运行时依赖。
- **其它探针**：`tools/route_smoke.mjs`（24 路由，需先起服务）、`tools/http_layer_probe.mjs`
  （自带服务但会写同树数据，只在隔离副本执行）、`tools/studio-install.mjs --prepare` /
  `--apply <backup-directory>`（候选、备份、锁与回滚）。
- **夹具与镜像**：`tests/jsmod/` 镜像按内容比对补齐、互不清空，跑完恒等于源；改过源码后镜像要与源码
  一起提交。先记录已有修改，只提交属于当前任务的镜像差异。
- **CI**（`.github/workflows/ci.yml`，push 到 main 与所有 PR，同分支连推取消旧任务）两个 job：
  `JS · ESLint + 全量测试` 在 ubuntu-latest + Node 22 上跑 `npx --yes eslint@9 editor/ tools/ tests/` 与
  `node tests/run-all.mjs`；`Python · ruff + 单测` 在 ubuntu-latest + Python 3.12 上 `pip install ruff numpy`
  （刻意不装 sherpa-onnx/openvino），跑 `ruff check .` 并逐个执行 CI 中列出的 10 个可移植测试文件。
- GPU、模型、真实媒体或服务依赖必须具备后才做相应验收。造测试媒体用 ffmpeg lavfi 的 `testsrc`，
  必须加 `sine` 音轨，否则抽音轨失败。

### 全项目维护审查覆盖（2026-10-27）

**整体状态：进行中。** 本阶段以 `15e8ef5` 建立内容哈希基线，随后按用户要求同步到
`f90bf8d`；576 个上游文件逐字节核对，27 个更新、无删除，本轮改动在独立源码副本中三方合并。
不使用本地暂存/提交/推送。以下计数与 [review-coverage.json](review-coverage.json) 是审查快照，
不是全项目功能验收；该 JSON 只登记文件、审查深度与静态检查结果，不另立技术文档。

范围包含生产前后端、Python、测试、工具、发行脚本、原型、配置和文档文本；模型、运行时、
依赖、用户项目、下载媒体与构建产物不纳入源码审查。镜像按源文件核对，不重复算人工审查。
本阶段正文通读与调用点核对集中在 ASR 生命周期、上传、下载内核、测试入口及若干公共纯逻辑；
`server.js`、`main.js`、`project.js`、`timeline.js` 等大文件仍只审查了相关段，不能标成整文件完成。

| 模块 | 已登记文件（含资源/镜像） | 人工通读 | 部分人工审查 | 待人工审查的文本 | 阶段范围 |
| --- | ---: | ---: | ---: | ---: | --- |
| `editor/` | 87 | 13 | 6 | 64 | 上传、常驻 ASR、公共纯逻辑、前端死代码；编辑器核心大模块仍进行中 |
| `asr/` | 22 | 11 | 0 | 11 | 下载内核、common、Qwen、分离 worker；NPU/置信度等仍待深入 |
| `tests/` | 250 | 14 | 0 | 169 | 回归入口、隔离服务、相关行为测试；另 67 份机械镜像 |
| `tools/` | 129 | 3 | 2 | 124 | 入口生成、兼容测试入口、探针夹具；大部分探针待人工审查 |
| `build/` | 5 | 2 | 1 | 0 | 启动脚本通读、安装清单部分核对；另 2 个图标资源 |
| `docs/` | 45 | 1 | 0 | 34 | PROJECT 正文与引用核对；其余基线/历史材料待按用途核对，另 10 个资源 |
| `prototypes/` | 34 | 0 | 0 | 11 | 仅登记、语法扫描；另 23 个资源，未作交互验收 |
| 根目录与 CI | 10 | 6 | 0 | 3 | AGENTS/README、ESLint/Ruff、CI、build_exe；main.py 与旧地图/启动器仍待深入 |

以上合计 582 个文件（不计清单文件本身）：475 份源码/配置/文档文本中，50 份已人工通读、
9 份部分审查、416 份待人工审查；另有 67 份镜像和 40 份资源。人工通读不等于真实 GPU、
GUI、网络、构建或业务全路径验收。Node/Python/JSON 解析已覆盖的文件单列于清单；HTML/CSS、
PowerShell、VBS、安装脚本的静态登记不冒充解析器或实际运行验证。

本阶段问题与处理（位置用函数/标识符定位，避免后续行号漂移）：

| 编号/级别 | 位置、证据与影响 | 修改/收益 | 风险与验证 | 状态 |
| --- | --- | --- | --- | --- |
| R01 P1 | `server.js` `/api/upload-video`：12 个同名并发上传只产生 10 个独立文件，2 份内容被覆盖 | 独占预留文件名，避免检查后写入竞争；响应和文件命名规则兼容 | 中，用户已确认；12 路并发、已有文件保留、内容逐字节与媒体 API 验证 | 已完成且已验证 |
| R02 P1 | `asr/fetch/ytdlp.py::_unpack_wheel`：只检查路径段，没有拒绝绝对路径；受控恶意 wheel 尝试写组件目录外，测试守卫拦住；前提是恶意/损坏包进入安装链 | 拒绝根路径、盘符/ADS、穿越；用已校验的路径段拼接目标 | 中，用户已确认；9 类恶意路径与正常 wheel 布局，不联网、不向目录外写入 | 已完成且已验证 |
| R03 P1 | `asr/fetch/yt_format.py::is_youtube_url`：子串判定接受查询参数、伪子域与 userinfo 伪装，影响独立 CLI；Node 服务本已有 hostname 守卫 | 用 HTTP(S) hostname 精确匹配，保留短链、子域、nocookie 与无协议头合法输入 | 中，用户已确认；URL 集合与 CLI 在自举/建目录之前拒绝测试 | 已完成且已验证 |
| R04 P2 | `editor/asr-service.js`：close/error 重复清理等待者，成功/catch/finally 重复检查空闲 | 复用 `_fail`，统一在 finally 归还 active 后调度；错误文案、共享 worker 与迟到结果语义保留 | 低；ready 前后失败、并发拒绝、替代 worker、取消与空闲回收行为测试 | 已完成且已验证 |
| R05 P2 | `qwen_align.py` / `diarize.py`：父进程轮询逐份复制，Windows ctypes 未显式声明 HANDLE 契约 | 复用现有 `common.py::watch_parent`，明确句柄类型与 finally 关闭；不碰模型/分句算法 | 低；启用开关、句柄清理、真实进程存活/退出、真实孤儿 worker 自退；不代表模型推理验收 | 已完成且已验证 |
| R06 P2 | `tests/run-all.mjs`：读取不存在的 `spawnSync().duration`，每项耗时恒为 null | 用单调时钟记录实际耗时，保持通过/部分/诊断/失败分类 | 低；独立小测试树验证真实通过、部分、失败与耗时，未删断言 | 已完成且已验证 |
| R07 P3 | `main.js` 两个未使用 import 和回调下标、`project.js::schemeConfigured`、timeline 的 ZH_ROW_R/FALLBACK_FAMILY/GAP、videoedit 的 NEAR_MAX；Python 三个未使用标准库/typing 导入 | 删除无导出、无调用、无初始化副作用的绑定，简化等价登录态判定；更新过期注释 | 低；调用/脚本/测试引用核对，前端相关回归、fetch 回归、静态检查 | 已完成且已验证 |
| R08 P2 | `tests/helpers/isolated-server.mjs`：Windows 硬杀绕过 shutdown，硬件探针可能继续占临时目录；close 的竞速超时也未清除。Node 22 全量曾在 vibevoice-backend 清理时报 EBUSY；新增测试复现成功清理仍残留一个定时器 | 先调用隔离实例自身 quit，等待 close、取消定时器；超时强制终止，收尾幂等 | 低，仅测试基础设施；定时器护栏、退出、vibevoice-backend、并发上传复验 | 已完成且已验证 |
| R09 P2 | 文档仍声称 openProject 二次重建；README 将暂停的 Grow 描述为可用、将浏览器选视频描述为不复制；旧地图/STATUS 自称权威 | 按代码更新说明，保留旧文件原文并加历史提示，现行信息集中于本文 | 低；代码/模板/文档引用核对，未改业务语义 | 已完成且已验证 |

保留项与下一阶段（不能据静态告警猜测性删除）：

- **P1，已实现但未验证（2026-12-29，待原生 Windows/macOS 实机启动验收）**：`build/installer/start-editor.bat`、
  `start-editor.command` 与 `editor/scripts/sea-launcher.cjs` 现改为通过 `GET /api/version` 核验本机监听进程是否为
  SubFabric 实例：确认后直接复用，遇未知进程占用则报错退出、不再盲杀端口，同时尊重 `PORT` 并等待 `/api/version` 就绪后再打开浏览器。
- **P1，已完成且已验证（2026-12-28）**：`tools/lib/fixture.mjs` 现以非递归 `mkdirSync` 独占建目录并写入 `.probe-owner.json`（含 `pid` 与随机 `nonce`），`removeProbeProject` 校验目录位于 `projects/` 内且所有权标记匹配后才删除；由 `tests/audit-fixes-test.mjs` 覆盖。
- **P2，已完成且已验证（2026-12-28）**：`AsrService.serviceKey` 已纳入规范化 Python 解释器路径，`setPython()` 切换解释器后自动回收已空闲的旧解释器 worker（不打断在途识别），`editor/server.js` 三处 `ASR_PY = resolvePython()` 均同步调用 `asrSvc.setPython(ASR_PY)` 并重置 `_localMt`，并修复 `transcribe`/`waitReady` 取消后残留 pending 与 30 分钟定时器导致多 GB worker 永不回收的问题；由 `tests/audit-fixes-test.mjs` 覆盖。
- **全仓深度代码质量审查与修复（2026-12-28，已完成且已验证：Node 全量 + Python 全量 + ESLint + 桌面 staging）**：
  - **Windows 8.3 短路径误判与安全边界**：修复 `desktop/security.cjs`（`safePath`）、`desktop/migration.cjs`（`assertRealFile`）与 `editor/server.js`（`linkedPath`）将 Windows 8.3 短名（如 `C:\Users\USERNAME~1\AppData\Local\Temp`）误报为符号链接/junction 的缺陷，仍严格拒绝真实符号链接与 NTFS junction（含 8.3 风格命名的同级 junction）；同步修复 `welcomeContinue` 对 `applyAccel` 的前向引用回归，并更新 `docs/theme-ui-coverage.json` 与 `docs/theme-literal-exceptions.json`（登记 `editor/js/hdr-studio.js` 暗房调色区字面量）。
  - **后台任务生命周期、资源清理与安全加固**：修复 `POST /api/projects/:id/export-video` 取消生肉复制时流销毁不带错导致 Promise 永不结算/泄漏临时目录/锁死后续导出的问题；将 `hardsub.js`、`hdr-export.js`、`mt-local.js` 接入受控 `spawn` 跟踪，补齐 `shutdown()` 与 `DELETE /api/projects/:id` 对 `draftAborts`/`hdrPreviews`/`hardsub.exportJobs`/`realignJobs`/`diarizeJobs`/`rerecogJobs`/`MEDIA_ALLOW` 的回收与终态 TTL；修补 `updateMeta`/`persistMeta`/字幕保存与删除项目的竞态、`downloadFileOnce` 416 无限递归、`writeAsrSettings` 原子临时文件；`net-proxy.js` 增加非 HTTP(S) 拦截、禁止 HTTPS→HTTP 降级与外部→回环/链路地址 SSRF 重定向、跨源不区分大小写清除敏感头及 303→GET；`agent-cli.js` 离线模式增加项目 ID 边界校验、`--atomic`/严格 `pairs`/极端断句提示与回环 origin 校验；`collab-loopback.js` 避免被拒认领永久耗尽 50 条上限；`secret-store.js` 非 Windows 密钥原子创建。
  - **HDR/PQ 预览与桌面 Electron 修复**：修复 `hdr-export.js` `analyse()` 写错时提前关 FD 的竞态、`preview()` 保留原项目 `fonts/`、遵循 `o.independent`、校验偶数宽高、`filters()` `setpts=PTS-STARTPTS` 及 `mapAss()` 短十六进制 `&H0` 轮廓提亮；修复 `display-layout.js` 将 `AbortError` 误判 `decode-failed` 永久降级 10bit PQ 的问题；修复 `export-video.js` 关闭/切稿轮询泄漏与 `hdr-studio.js` 切页重复触发 FFmpeg 渲染、`ImageBitmap` 释放及减弱动效响应；修复 `desktop/main.cjs` HDR 子弹窗 `Esc` 拦截与结构体清零、`desktop/migration.cjs` 补齐 `.secret-key`/Whisper 运行时迁移与末响应刷出后再关连接、`desktop/bilibili-login.cjs` 已销毁窗口 `.focus()` 异常、`desktop/backend.cjs` 剥离 `SUBFABRIC_AGENT_TOKEN`、`desktop/stage.mjs` 与 `desktop/update.cjs` 原子写盘。
  - **纯逻辑模块与 Python 侧修复**：修复 `asr/asr.py` CUDA 稳定性误比对 `enumerate` 下标与 `--tta > 0` 双倍洁净解码；修复 `asr/confidence.py` `audio_quality` 长音频 `float64` 广播 OOM、`edit_align` 长序列回退线性空间 `SequenceMatcher` 与非有限值防护；修复 `asr/asr_npu.py` `--manifest` 误拦 `out`、`_recognize_one` 丢弃稳定性、`_enc_cache` 异常残留与固定 TTA 种子；修复 `asr/common.py`、`asr/qwen_align.py`、`asr/qwen_asr.py`、`asr/diarize.py`、`asr/whisper_npu.py` 及 `asr/fetch/`（`fetch_cli.py`/`bilibili.py`/`ytdlp.py`/`selector.py`/`bili_format.py`）；修复 `editor/glossary-repair.js`、`realign-batch.js`、`reseg.js`、`srt-ass.js`、`llm-text.js`、`asr-chunks.js`、`glossary-merge.js`、`fonts.js`、`project-pack.js` 与 `eslint.config.js`/`ruff.toml`。
  - **本次验证**：新增 `tests/audit-fixes-test.mjs`（16 组）与 `tests/audit-fixes-test.py`（6 项，已入 CI）；Node 全量回归复跑 247/261 通过（13 partial、0 failed、2 excluded，修复前为 14 failed），Python 17 组单测全通，ESLint 9 为 0 error / 20 warning（较基线减 6 项），`npm --prefix desktop run stage`（135 文件）与 `electron-backend-smoke` 通过；未运行真实 GPU/NPU 模型推理、真机 GUI 交互或 NSIS 打包。
- **第二轮全仓深度代码质量审查与修复（2026-12-29，已完成且已验证：定向回归 + Round 2 新增单测 + ESLint + 资产同步 + Electron stage；未运行全量 JS/Python 套测、真机 Android APK 编译与 GPU/NPU 推理）**：
  - **前端应用壳与字幕引擎**：修复 `main.js`、`project.js`、`glossary-review.js`、`poor-mode.js`、`collab-room.js`、`collab-portal.js`、`studio.js`、`effect-schemes.js`、`subtitle-scheme-preview.js`、`storage.js`、`color-picker.js`、`modal.js`、`zip.js`（CRC32/长度/路径穿越校验）、`workload-panel.js`、`log-import.js` 以及 `ass.js`、`srt.js`、`karaoke.js`、`postprocess.js`、`editor.js`、`timeline.js`、`videoedit.js`、`assplayer.js` 中的并发竞态、资源泄漏、边界校验与状态复位缺陷；同步更新 `editor/lang/zh-CN.json` 与 `docs/theme-ui-coverage.json`。
  - **后端 `server.js` 与顶层流水线模块**：修复 `schemes/test` 等路径在覆盖 `baseUrl` 时的密钥外泄风险、`/relink` 路径白名单与扩展名校验、`PUT /api/youtube/channels` 50 频道上限、SSE 背压与连接上限、有界响应读取、PowerShell `packProject` UTF-8 清单防注入、流式 `export-pack`、`nativePick` 句柄清理与 `/api/upload-video` 预校验；加固 `storage-scan.js`（纳入 `vocals.wav` 与 `clean()` 动态受保护/占用复核）、`ffmpeg-tool.js`（保留镜像同时强制 SHA-256 校验与异步子进程）、`bcut-asr.js`/`capcut-asr.js`（上传域安全校验、原生 `zlib.crc32`、匿名随机 `tdid` 不读硬件 MAC）、`collab-session.js`/`collab-discovery.js`（`lock` 返回 `ttlMs`、`forgetMember` 回收回执、FIFO 有界淘汰、忽略 Windows 瞬态 UDP 错误）以及 `faster-whisper.js`、`cast.js`、`hotwords.js`、`align.js`、`reflect.js`、`region-merge.js`、`ass-group.js`、`speech-gap.js`、`asr-params.js`、`audio-slice.js`、`danmaku.js`、`k-line.js`。
  - **Python Worker、构建脚本与 Android**：加固 `asr/whisperx_asr.py`、`whisper_npu.py`、`mt_nllb.py` + `editor/mt-local.js`（可选每进程 `X-SubFabric-Token`、Content-Type 与 4 MiB 上限、空行过滤与锁保护）、`asr_dual.py`（父进程看护、子进程清理、切片校验与 `want` 记录修正）、`asr_perf.py`（RTF 评分、失败项剔除、切片/预算校验）、`vibevoice.py`、`multitalker.py`；加固 `editor/scripts/fetch-vendor.js`（4 个 vendor 文件固定 SHA-256）、`build_exe.py`、`tools/generate-studio.mjs`；修复 `android/stage.mjs` 锚点漂移并增加 `replaceOnce` 守卫、`android/download.py` 本地/私网 SSRF 拦截，以及 Android JS 桥接 10 文件与 Java 9 文件（Java 为静态审查，未在本地以 Android SDK 编译）。
  - **本次验证**：新增 `tests/audit-round2-test.mjs` 与 `tests/audit-round2-test.py`（已入 `.github/workflows/ci.yml`），四批定向 JS 回归（9 + 11 + 41 + 11 项 Android 回归）、定向 Python 回归（`whisperx`/`vibevoice`/`sea-build`/`android-download`/`audit-round2`）、`i18n-coverage`、`theme-audit`、ESLint 9（0 error）与 `desktop run stage` 均通过；因本轮对话提前收尾，全量 JS/Python 回归与主题实际渲染留待云端 CI 自动执行。
- `APP_FILE_VERSION` 由 `build_exe.py` 文本读取；停用引擎 schema/函数、双引擎回滚实现、
  测试直接取用的 `textOnTranslucent`、旧工具引用的 `settingsVisit` 均保留。`k-line.js` 与编辑器的
  序列化场景不同，未机械合并；主题 ZIP 内置回退承担旧服务兼容，也未仅因相似就删除。
- 下一轮优先覆盖 `server.js` 持久化/后台作业与退出、前端保存/切稿/编辑状态，之后是 Python
  NPU/置信度和工程探针；字幕时间轴、逐词语义、ASS 特效不作缺乏真实验收的改写。

**本次验证**：模块回归 10 项、同步后新功能/上传回归 7 项、退出问题复验 3 项通过；
Python 3.12 隔离测试 10 文件通过，新增 `parent-watch-test` / `fetch-boundary-test` 已加入 CI。
Node 22.23.4 全量重跑 **140 passed / 12 partial / 1 diagnostic / 0 failed / 2 excluded**；
首轮曾为 138 passed / 12 partial / 1 diagnostic / 1 failed / 2 excluded，失败为上面的隔离服务收尾，
原报告保留。ESLint 9 为 0 error / 27 warning（包含构建文本读取、兼容/回滚与测试参考绑定），
Ruff 0 error；Node --check / Python AST / JSON 静态解析无失败，范围见覆盖清单。
12 个 partial 为 ass-group、diarize-api、font-picker、realign-cancel-api、role-order、role-recolor、
speech-gap、srt-ass-e2e、vibevoice-worker-behavior、word-boundary、zh-ghost-heal、zh-punct，
分别受真实夹具、GUI 或 Python/模型运行时限制；rows-timeline 为诊断，colorfix/font-status 按约定排除。
未运行真实 GPU/ASR/翻译服务、模型下载、真实稿件人工交互、SEA/Inno 安装构建与原生启动验收。
历史验证仍保留在原章节，不能替代本轮验证。本阶段交付到独立审查分支
`maintenance/deep-review-20261027`，GitHub 保存结果单独在交付汇报中核对，不能代替功能验收；
该维护阶段已按用户授权合入 main，云端 CI 通过；后续 UI 审查检查点另见 §4，独立保存，不发布安装包。

## 6. 打包与发版

### Android 构建与安装（当前 0.15.0）

- 需要 JDK 17+、Android SDK platform 34 / build-tools 34.0.0 / platform-tools。
  首次执行 `node editor/scripts/fetch-vendor.js` 下载带必需重画补丁的 libass WASM/worker 与 Noto CJK 字体。
  运行 `./android/build.ps1 -Sdk <SDK目录> -Jdk <JDK目录> -Install -Device <ADB设备>`。
  输出 `android/out/SubFabric-Android-0.15.0.apk`；含 x86_64 / arm64-v8a，包名仍为 `com.subfabric.android`，
  沿用开发签名，versionCode 17，已从 0.14.0 覆盖升级并保留旧数据。仅复制浏览器导入闭包、样式、图标、字典与渲染资源，不打包桌面后端、凭据或稿件。
- `stage.mjs` 对字幕单独项目、空 ASS 文档和 Android 欢迎逻辑作有锚点检查的局部适配；上游结构变化时构建报错，
  不静默打补丁。前端仍为无 npm/打包步骤的原生 ESM，桌面源码与模板保持不变。
- 原生构建还需 NDK `27.0.12077973`、SDK CMake `3.22.1`（含 Ninja / NDK glslc）。
  `build-native.ps1` 在忽略目录获取固定归档并核验 SHA-256，使用固定 Zig 0.13 构建 Windows 宿主 shader 生成器，
  分别构建 x86_64 / arm64-v8a 静态 ggml 和 JNI；不安装系统编译器、不初始化 Git。JNI ELF 链接使用 16KB 对齐。
  模型改用设置中的独立 GGUF 导入/下载；`prepare-model.ps1` 仅用于旧 CPU 版历史模型，不是 0.12 的准备入口。
- 开发签名和缓存仅在忽略目录 `.tools/`、`out/`；每次保留独立 APK 构建目录。第三方许可与源码入口见
  `android/THIRD_PARTY_NOTICES.txt`、`android/licenses/`，随 APK 附带。媒体上限 2GB，项目包内容上限 16MB。
  0.15.0 已发布原生 Windows 动效预发行版；设备验证见 §5。0.11 的 CPU 推理验收是历史结果，不能代替 0.12 Vulkan 验收。
- **0.15.0 Windows 动效发布（2026-11-17）**：已完成且已验证（WSA 与发布核对范围）；成员物理设备验收未开始。
  [验收 Release](https://github.com/EndiVee233/SubFabric/releases/tag/android-v0.15.0) 为预发行，未设为 Latest；
  源码 `7d11a79295f122f9a53b9c135e606ef2ab263d4c`，[源码 CI](https://github.com/EndiVee233/SubFabric/actions/runs/44051216835) 第 1 次通过 JS / Python / 实际主题渲染。
  APK 103,658,319 bytes，SHA-256 `1105c1f80a3458e47471b8ba2686041180b238c46fd02194fec9b910bc4d2a98`；
  已安装包、上传资产、公开校验文件一致，公开 APK HTTP 200，既有 Release 保留。范围与未验收条件见 §5。
- **0.14.0 核心工作流精简发布（2026-11-17）**：已完成且已验证（WSA 与发布核对范围）；成员真机验收未开始。
  [验收 Release](https://github.com/EndiVee233/SubFabric/releases/tag/android-v0.14.0) 为预发行，未设为 Latest；
  源码提交 `16551c523578e60c9f2f67713f22890f4e7c138e`，[源码 CI](https://github.com/EndiVee233/SubFabric/actions/runs/44011361767) 第 1 次通过 JS / Python / 实际主题渲染。
  APK 103,645,798 bytes，SHA-256 `99fc04bcbe63e2f13f08abb83cb721d8b0f3fc8e4314950adc59ebc9babd850f`；
  与已安装包和上传资产一致，公开 APK HTTP 200，公开校验文件一致。7 份本次夹具仅归档，219 条既有记录未改写，原文件保留；
  实际手机主页/稿件/设置及宽屏左栏已核对。真实 ARM64/触屏/软键盘、GPU ASR 与真实付费翻译仍未验收，见 §5。
- **0.13.0 原生界面验收发布（2026-11-17）**：已完成且已验证（WSA 与发布核对范围）；成员真机验收未开始。
  [验收 Release](https://github.com/EndiVee233/SubFabric/releases/tag/android-v0.13.0) 为预发行，未设为 Latest；
  标签固定至 `02396e1c4b701453612c8890ea17185d32991c83`，源码 CI `44003225892` 第 2 次运行成功。
  附件 `SubFabric-Android-0.13.0.apk`（103,641,622 bytes）与 `SHA256SUMS.txt`；APK SHA-256 为
  `ab302998dcb9af361495b18e716810adc2fd5cd8eb0af4ee5a32a9678ffde623`，与实际安装包一致。
  已核对 tag 目标、资产大小/digest、公开 APK HTTP 200、公开校验文本；分页核对基线的 100 份旧 Release/资产未变。
  发布说明列出原生控件、捏合/框选、输入/导出链路、保留专用渲染边界与 WSA GPU/ARM64/真实触屏未验收范围。
- **0.12.2 成员验收发布（2026-11-17）**：已完成且已验证（发布与资产校验）；成员真机验收未开始。
  [验收 Release](https://github.com/EndiVee233/SubFabric/releases/tag/android-v0.12.2) 为预发行，不接管桌面版 Latest；
  标签固定至 `419d2ec7551d8b62f5f54fb10a1e5a19d1fd91e2`，对应源码 CI 复跑通过。
  附件为 `SubFabric-Android-0.12.2.apk`（103,616,891 bytes）和 `SHA256SUMS.txt`；APK SHA-256 为
  `d887a5939f2ef8163f7c815fffdcbfd8d4737f9bbced947687c725c33f3ba3a5`，与最终设备安装包一致。
  已核对两份资产的大小/digest、公开 APK HTTP 200、公开摘要文件内容、标签目标，以及既有 Release/资产未变。
  发布说明写明手机偏上跟随修复、42 项自动化及真实稿件 4 个位置、物理触屏/ARM64 与 Vulkan ASR 未验收范围。
- **0.12.1 成员验收发布（2026-11-16）**：已完成且已验证（发布与资产校验）；成员真机验收未开始。
  [验收 Release](https://github.com/EndiVee233/SubFabric/releases/tag/android-v0.12.1) 标记为预发行，不接管桌面版 Latest；
  标签 `android-v0.12.1` 固定至 `b3d0661ba297896cacb4600a6c6ded94c33fa373`，该源码 CI 已通过。
  公开附件为 `SubFabric-Android-0.12.1.apk`（103,616,814 bytes）与 `SHA256SUMS.txt`；
  APK SHA-256 为 `6147ef8f22235656777505d48db55df01985dc2576c465080601720dc8aa717f`。
  本轮核对 GitHub 两份资产的大小/digest、公开 APK HTTP 200、公开摘要文件内容和标签目标，均通过；
  使用与 WSA 已验证包相同的 APK，没有重新构建或重复运行设备/模型测试，未上传模型、用户数据和签名私钥。
  发布说明明确记录当前 WSA Vulkan ASR 推理失败且被禁用、CPU 识别停用及 ARM64 等未验收范围，并列出视频播放修复与成员验收要点。
- **0.9.0 成员验收发布（2026-11-16）**：已完成且已验证（发布与资产校验）；成员真机验收未开始，待反馈。
  [验收 Release](https://github.com/EndiVee233/SubFabric/releases/tag/android-v0.9.0) 标记为预发行，不接管桌面版 Latest；
  标签 `android-v0.9.0` 指向已验证源码 `19432fc9f981fcac95425f84850f06568962a62a`，对应 CI 已通过。
  当前公开附件为 `SubFabric-Android-0.9.0.apk`（100,548,163 bytes），摘要记录见下方；未上传签名私钥、模型或用户数据。
  APK SHA-256：`8d2dfd015de2b083d085474bfabba4ecea06e9d011d77c3eae02dd71464238ca`；
  GitHub 资产 digest、大小、标签目标及公开下载 HTTP 200 已核对，与 WSA 已验证包一致，未重新构建。
  发布说明含触控/编辑/保存/相册验收要点，以及 ARM64 真机、物理触屏、真实软键盘、旧 Android 等未验证范围。
  本次只核对原有构建、签名与已通过的检查，没有重复执行设备或全量功能测试。

- **翻译错位增量修复（2026-11-11，已完成且已验证）**：Node 22 全量 JS 回归 183 通过、
  1 项诊断、14 部分执行、0 失败、2 排除；定向 ESLint 0 错误、17 个既有 warning。
  安装版先正常退出，备份后更新 `server.js`、`llm-text.js`、语言字典及后端 payload/manifest
  共 7 个文件，逐项核对哈希并重启通过。实际稿件中已确认的一段连续错位恢复 83 行，其中两行
  拆分合并译文，其余使用已有译文归位；字幕/缓存/项目元数据保留备份，英文事件与逐词时间核对一致。
  列表与视频预览在重开后验证对应关系。未调用真实 LLM 重新翻译，未做全片逐句人工验收或重打包安装器。

**beta 1.5.13.3（2026-11-19）**：OpenAI 无逐词对齐初稿按原文句读和长度输出 SRT。
从一份历史缓存的 6 段转录经隔离建稿接口生成 349 条 SRT，最长 9.9 秒，保留原文和原始转录缺口。
验证文字分句、无翻译配置的续跑、逐词 ASS 回归及界面词典等九项定向检查。未重新调用真实转录或翻译服务。
Windows 沙盒从 1.5.13.2 覆盖升级、启动和三份模拟数据保留通过，115 个后台载荷文件已核对。
Electron/NSIS 安装包 158,569,366 B，未签名，SHA-256 `07a3223e22f3e4ca1b7ac142303a94e781140f910e0c132b82fb5a0af12d5314`。

**beta 1.5.13.2（2026-11-19）**：OpenAI 改为静音优先的 30–120 秒分块，目标 60 秒。
两份真实媒体共 33 个块均返回文本，实测 45.4–113.9 秒且无时间缺口。另以 FFmpeg 合成音频验证静音中点，
并通过分片规划、OpenAI 接口模拟、ASR 并发、Electron 文件同步和 Windows 更新五项定向回归。
Windows 沙盒从 1.5.13.1 覆盖升级、启动和三份模拟数据保留通过。两份真实媒体的验证范围为原始转录。
Electron/NSIS 安装包 158,568,813 B，未签名，SHA-256 `136575943a79d247c15bd7f870da2dccfe50b37122108b9afa77b3c6a34d636f`。

**beta 1.5.13.1（2026-11-19）**：Windows x64 Electron/NSIS 构建与隔离安装已完成且已验证。
本版包含本地 ASR 并发排队、OpenAI `gpt-transcribe` 云端识别与可选 Qwen 逐词对齐，以及逐词高亮和稿件分句边界修复。
PE FileVersion `1.5.13.1` / ProductVersion `1.5.13-beta.1`，随包 Node `v22.22.2`。
安装包 158,568,406 B，SHA-256 `e24a735662fd6bf70088c170e34d4567770910858545b2047701a2d38ef87d9c`。
Windows 沙盒验证静默新装、启动、后端退出、覆盖重装及三份模拟数据保留。115 个载荷文件与源文件哈希一致。
并发排队、OpenAI 请求与逐词对齐的模拟回归、Electron 文件同步及更新筛选四项通过。未调用付费 API 或运行 GPU 实际识别。
安装包未签名，仅发布 Electron/NSIS，通过标签 `v1.5.13-beta.1` 分发。


**beta 1.5.12.1（2026-11-11）**：Electron/NSIS 安装包构建完成且已验证；本次云端保存与发布结果以对应提交/Release 为准。
承接 `ced32ff` 的导出目录文案与原生选择器前台激活修复；按四段版本规则抬补丁段，避开 11-09 已发布的
`1.5.11.1` 撞号，不修改既有 Release。既有 Anthropic Messages 协议兼容保留且定向回归通过，版本常量同步到
显示版本 / 文件版本 / npm 版本 / stage 校验 / 旧链路 `.iss` / 用户向 README 与测试镜像共 8 个文件。
构建环境未安装 Inno Setup，旧 SEA/Inno 包本次未构建，Release 只含 Electron/NSIS 单包。
本机代理会让 Node 侧 HTTPS 下载挂起：Electron 45.1.0 win32-x64 zip 与 winCodeSign 2.6.0、
nsis 3.0.4.1、nsis-resources 3.4.1 三个工具包改由镜像下载并预置缓存后离线构建；zip 与三个 7z 的
SHA-256 均与官方校验和逐项一致。未改仓库构建脚本，仅本次构建以 `electronDist` 指向本地 zip。
Electron/NSIS 包 **158,590,565 B**，SHA-256 `7f2068b7661751ed8de05f4e9b47a5692a257d754716709fe5fcdc73014b53f5`；
PE FileVersion `1.5.12.1` / ProductVersion `1.5.12-beta.1`，staging manifest 112 文件、
appVersion `beta 1.5.12.1`、fileVersion `1.5.12.1`、Node `v22.22.2`。
全量 JS 回归 181 passed / 13 partial / 1 diagnostic / 2 failed / 2 excluded。`oplog-editor-test` 与
`reflect-lock-test` 的源码静态断言在未改动的 `ced32ff` 基线上同样失败，属既有项、非本次版本改动引入；
partial 来自私有夹具、Python/模型与独立浏览器条件，不算完整验收。未做真实安装/覆盖安装、GUI 启动、
长媒体推理、真实翻译服务与编码导出验收；安装包未签名。

**beta 1.5.11.1（2026-11-09）**：双版本构建已完成且已验证；本次云端保存与发布结果以对应提交/Release 为准。
修复 NPU 参数摘要缺失的 i18n 模板词条，并更新主题清单中的语言文件哈希；未放宽文案或主题守卫。
全主题脚本等待真实稿件身份就绪再检查编辑器，失败时附带路由/稿件/弹窗诊断，避免旧字幕 DOM 冒充加载完成。
从固定 main 加本次增量构建，保留 NPU 修复及既有 Anthropic 支持，不夹带本机范围外修改。
显示版本 `beta 1.5.11.1` / 文件版本 `1.5.11.1` / npm `1.5.11-beta.1`；两种安装包均为 GUI 子系统 2。
SEA/Inno 包 38,325,538 B，SHA-256 `b2e58fa916b2e48e01561006d134120ed3a94196d76e365b306c8729d96e0ae2`；
Electron/NSIS 包 158,586,967 B，SHA-256 `e2513393a825c8e565ac01e825def843a4651a6ee033d3bc962fcc33505c2ff0`。
固定快照全量 JS 为 181 passed / 14 partial / 1 diagnostic / 0 failed，另两项按约定排除；partial 来自私有夹具、
Python/模型/独立浏览器条件，不算完整验收。ESLint 全量 0 error / 29 warning（既有项）；本次未本机重跑 Ruff/Python，
上一 NPU 提交的 Python CI 成功是历史验证。全主题实际 Chromium 最终 4 套、723 状态、0 问题。
主题前两轮曾在能力/稿件等待时超时，补强身份同步与错误诊断后通过；一次工作目录错误未进入检查。
最终四组定向回归通过；桌面复核首次受默认沙箱临时目录 rename EPERM 影响，改工作区隔离目录后通过。
两种真实 EXE 的隔离启动、版本/API、正常退出及 6 份合成数据保留通过；SEA 独立测试 AppId 的新装/覆盖/
默认保留数据卸载通过，9 份合成用户数据不变。四个桌面模块与固定源码逐字节一致，112 项后台/渲染载荷哈希一致；
package.json 按 builder 裁剪规则核对运行元数据（辅助审计首次误作全文比较，修正后通过）。
未覆盖安装至真实用户目录、未停止其编辑器，未重新验收长媒体推理、真实翻译服务和编码导出；安装包未签名。
本机证据位于 `_test/maintenance/release-15111-20261109/`，发布时核对远端两个资产 digest 与上述 SHA-256 一致。


- **NPU 修复局部实装（2026-11-09，已完成且已验证）**：安装版补齐 OpenVINO 2026.4.1 与其 telemetry，
  只合并 `asr/asr_npu.py`、`editor/asr-params.js`、`editor/server.js`、`editor/lang/zh-CN.json`；
  四文件先备份并校验前后哈希，保留安装版既有 Anthropic 功能。未改项目、设置、视频或模型，未结束当前编辑器。
  真实 NPU 60 秒推理通过，完整置信度重跑不改变主词序列/时间起点；隔离候选服务实际验证缺运行时不可用、
  已安装运行时可用及参数保存。识别 worker 已更新，新参数面板/状态路由待下次正常重启加载；
  未重打安装包、未发布 Release。

**beta 1.5.10.1（2026-11-08）**：双版本构建、SEA 实装及 Release 均已完成且已验证；云端提交成功且已核对。
固定 main 快照加本次版本/PE 配置增量构建，保留本地已有修改；隔离构建中的 stage 文件发现改用该快照路径表，
并复用已安装 Electron 45.1.0，仅为工具链适配、不进入程序载荷。两包都带精翻 6/5/4/3/1、常规 6/3/3/2/1、
默认折叠与菜单描边修复。显示版本 `beta 1.5.10.1`、文件版本 `1.5.10.1`、npm `1.5.10-beta.1`；
`buildVersion`/`buildNumber` 显式固定 Windows 四段资源，stage 与桌面测试校验其和后端一致。
SEA/Inno 包 **38,324,197 B**，SHA-256 `ce52df5c7e0f59579c8444be4e5a75f6e5fb401bb2fa31133c05b40da552c9b2`；
Electron/NSIS 包 **158,585,598 B**，SHA-256 `222b07d3abb35be61094ad2fa1ba08b566010f051b84eabb09b55520da7aa74a`。
两种真实 EXE 的版本/API/隔离启动、正常退出和六份合成数据保留通过；Electron 验证托盘隐藏、沙箱、独立 Node
及程序目录内 Chromium 配置，SEA 主程序与安装器 PE 版本为 1.5.10.1、GUI 子系统 2。NSIS FileVersion 为
1.5.10.1，ProductVersion 文案保留 npm beta 标识；Electron 主程序的 FileVersion/ProductVersion 均为 1.5.10.1。
SEA 独立测试 AppId 的新装/覆盖/默认保留卸载通过，九份合成用户数据不变；未对真实用户目录执行 Electron 安装。
固定快照全量 JS 196 项：182 passed、13 partial、1 diagnostic、0 failed，另按约定排除两项真实项目/GUI 测试。
partial 为私有样本、Python/模型或独立浏览器条件缺失，不视为完全通过；PE 配置修正后另三组相关桌面/安装回归通过。
SEA Python PE 单测三项通过。首轮完整回归报告路径落在工作区父目录，正文零失败而报告写入失败，纠正后复跑成功；
Python 首轮默认沙箱临时目录无写权限，改为工作区临时目录复跑通过；Electron 首次四段资源不一致，修正配置后重建并复核。
Electron ASAR 中四个程序模块逐字节等于固定源码，归档仅含它们和 package.json；审计夹具的 Windows 分隔符断言归一化后通过。
用户明确确认保存后，备份 120 个程序文件（实际变更 10 个）及最新稿件数据，正常退出已核实 PID 后，以 SEA 安装包
覆盖原安装目录并正常启动；120 文件哈希、六个 HTTP 前端内容、监听进程/数据根、两种标准及描边代码核对通过。
31 份 ASS/SRT/项目 JSON/日志/设置哈希不变，WhisperX 与说话人分离均就绪；模型/运行时/媒体不随包覆盖或删除。
备份位于安装目录 `.maintenance/release-1.5.10.1-*`，本机证据位于 `_test/maintenance/release-15101-20261108/`。
未签名测试版；未重新验收长稿 GPU/真实翻译服务/媒体导出，不能把模型就绪等同推理通过。
已发布 [v1.5.10-beta.1](https://github.com/EndiVee233/SubFabric/releases/tag/v1.5.10-beta.1)（prerelease），
包含上述 Electron/SEA 两个 setup.exe；标签指向本次版本提交，108 个受 Git 管理的入包源码逐文件 Git blob SHA
与该提交一致，另四个 libass/字体资源核对本地构建哈希。发布后两个远端资产 digest、文件名、大小及固定目标提交
全部核对通过，版本提交 GitHub CI 成功。没有上传私有字幕、日志、模型、用户 ASR 运行时或构建目录；未修改既有 Release。

### 当前主链路：Electron + NSIS

- **beta 1.5.20.3（2026-12-09，已完成：分句稳定性 + 超长句重分句）**：修掉三类会让整份稿子卡在某一批的
  词表问题 —— 碎片 token 被连写（`100%` / `1,000` / `y'all` / `pre-loot`）、术语表多词词条被塞进单个 token
  （`Jumper Who`）、以及中文行带 `\N` 时「各段拼回原文」校验必然失败（实测 47 行里 34 行被静默丢掉）。
  分片并行补了按片断点（`reseg-chunks.json`）与失败降级整篇分句；重分句按钮右键新增「超长句重分句」（3~8 段）；
  改英文单词（词数不变）不再重铺整句逐词时间；手动分句的中文切点优先落在子句空格；工作量图表一屏画完；
  日志时间带日期。构建 `SubFabric-1.5.20.3-setup.exe` 158,687,120 字节，SHA-256
  `4b9ded803d4dbc5423f029fdf3a4a465816f08546aa5f0e1038fc23de0bd8c3f`；124 个载荷文件，manifest
  `fileVersion: 1.5.20.3` / `appVersion: beta 1.5.20.3`。
  **本机未跑安装器**（延续 11-04 事故后的规矩），验收改为：把 `win-unpacked/resources/backend` 复制到
  临时目录跑 `node.exe payload/editor/server.js --no-tray --port 8399`，`/api/version` 返回
  `beta 1.5.20.3`、`vendorOk:true`，`/api/projects` 200；载荷里逐个核对 `logTime` / `joinedCut` /
  `xlong` / `reseg-chunks.json` 标记存在。**真实安装与升级路径未在本机复测**（需要干净环境或用户自带机器）。
- **beta 1.5.20.2（2026-12-08，已完成且已验证：定向范围）**：ASS 写出格式收敛到 `joinAssLines()` ——
  `[Events]` 段内不再写空白行、文件末尾一律补行尾（`serialize` / 预览 / 三个导出同口径，服务端译文落盘也补行尾，
  详见 §7「ASS 写出去的形状」）。修的就是「稿件 480 的 ASS 格式复现记录」里那两处：逐版本多出的 0 字节裸行、
  末行缺 LF。构建 `SubFabric-1.5.20.2-setup.exe` 158,649,738 字节，SHA-256
  `bcd9eb86830f74ae6f402acc6f625e2f9d33681248ec687e876ac0d8dbfc5be4`；123 个载荷文件 SHA-256 与源码一致、
  0 缺 0 不符，随包 Node `v22.23.4`。本机覆盖安装：数据（`.maintenance`/`.profile`/`asr`/`projects`/`videos`/
  `logs`/`tools`/`editor`/`cache`/`backups`/`browser-profile`，100,298 个文件、73.42 GB）先移出安装目录，
  `/S` 静默安装后按目录重命名移回，前后文件数与总体积一致；安装后 `resources/backend/manifest.json` 的
  123 个文件逐个复核通过，`/api/version` 返回 `beta 1.5.20.2`、`vendorOk:true`。
  **安装器注意**：`/S --updated` 在本机返回 `-1`（不落盘），纯 `/S` 正常；不给 `/D=` 时按
  `HKCU\Software\<appId>` 的 `InstallLocation` 复用 `D:\SubFabric`，避免 `/D=` 掉反斜杠的老问题。
  **构建环境注意**：本机 `http_proxy/https_proxy` 指向本地代理，electron-builder 拉二进制会 502；要
  `env -u http_proxy -u https_proxy ... NO_PROXY='*'` 并设
  `ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/`、`ELECTRON_CUSTOM_DIR=<版本>`、
  `ELECTRON_BUILDER_BINARIES_MIRROR=https://cdn.npmmirror.com/binaries/electron-builder-binaries/` 才能构建。
  本轮未复测真实模型推理、GPU 与媒体导出；GUI 窗口启动在本会话沙箱内无法验证（便携副本与安装版都在
  `requestSingleInstanceLock` 处直接退出，属环境限制，与构建无关）。

- **beta 1.5.20.1（2026-12-04，已完成且已验证）**：Windows x64 NSIS 构建覆盖在线获取开关、
  导入链接建稿、后台补下载视频、本地优先播放与全依赖国内镜像回退。本地全量 JS 221 通过 / 14 部分 / 0 失败；
  GitHub CI 通过（主题渲染首轮 Chrome 启动失败，仅重跑失败任务后通过）。
  隔离目录静默安装后由安装版 Electron 启动，`/api/version` 返回 `beta 1.5.20.1`、vendor 就绪并正常退出；
  124 个载荷文件 SHA-256 与源码一致，随包 Node `v22.22.2`。安装包未签名，158,649,336 字节，
  SHA-256 `e5ac5ad1ae8914464c8989c46006c2d83998a818a98039dae8fcee869e2d0f5f`；
  Release `v1.5.20-beta.1` 资产 digest 与本地一致。真实弱网/被重置网络与真实 GPU 推理未复测。

- **beta 1.5.19.1（2026-12-01，已完成且已验证）**：Windows x64 NSIS 构建覆盖局域网共同协作、
  在线播放源、双语重叠排版、分句失败和区域重识别队列。8 项定向回归通过。
  隔离 Windows Sandbox 静默安装后启动并验证后端版本、退出回收与预置样本文件保留。
  安装包未签名，158,629,875 字节；从安装包解出的 123 个载荷文件及 Node 摘要已核对。
  SHA-256 为 `3393702d46f2d98add9ad09368ae296619dc9a328150bbac0f6389b67a8133ba`。
  本轮未复测真实模型推理或跨设备协作。

- **独立子包**：`desktop/package.json` / 锁文件固定 Electron `45.1.0`、electron-builder `26.18.0`
  （已由 npm 确认），依赖只在 `desktop/`。根目录不建 `package.json`，后端与原生 ESM 前端无 npm 运行依赖。
  `builder.cjs` 合并子包 build 配置，并以 manifest 路径逐文件过滤资源；不清理旧 staging，不将残留文件带入包。
- **构建顺序**（仓库根目录）：`npm --prefix desktop ci` → `node editor/scripts/fetch-vendor.js` →
  `npm --prefix desktop run dist:win`。`dist:win` 经 `build.mjs` 先 stage，再以完整配置执行
  `electron-builder --config builder.cjs --win nsis --x64 --publish never`，每次使用新的构建目录，不删除旧产物、不自动发布。开发启动必须先 `npm --prefix desktop run stage` 再 `npm --prefix desktop start`，
  `start` 本身只执行 `electron .`。
- **白名单 staging** 使用 `desktop/stage.mjs` 收集 Git 跟踪源码。没有 Git 元数据的源码包仅扫描指定目录。
  同时解析相对模块引用、HTML 入口、协作资源与 Python 工作进程。新增动态路径需更新收集规则和
  `tests/stage-payload-completeness-test.mjs`。所有路径均需通过 `security.cjs` 校验。
  `editor/scripts/` 仅保留 `7z.exe` 与 `7z-README.txt`，旧 SEA/tray/图标生成脚本不随包；额外添加
  `subtitles-octopus.js`、`subtitles-octopus-worker.js`、`subtitles-octopus-worker.wasm`、
  `fonts/NotoSansCJKsc-Regular.otf` 四个 `editor/vendor/` 文件。拒绝 settings/projects/videos/models/运行时/logs，
  输出 `build/electron-stage/{payload,manifest.json,node.exe}`；随包真实 Node 限定 22.12+ 的 22.x。优先使用 `SUBFABRIC_NODE` 指定的可执行文件，其次使用当前 Node。默认版本不符时可复用清单摘要匹配的旧 stage Node。
- **产品与版本**。版本见 §1。`desktopVersion` 校验服务端、子包、锁文件、`buildNumber`、
  `buildVersion` 和 `win.artifactName`。产物为 `build/electron/build-<id>/SubFabric-<四段版本>-setup.exe`。
  `build/electron/latest-build.json`
  记录最新成功安装包路径与 SHA-256，版本推进沿用下述四段规则。
  旧 `.iss` 版本仅在构建旧链路时同步，不是 Electron 主构建入口。
- **可自动更新的 Release**：发布 `v<主>.<次>.<补丁>` 或 `v<主>.<次>.<补丁>-beta.<序号>`，
  附上与标签前三段匹配的四段版号 NSIS 安装包 `SubFabric-<四段版号>-setup.exe`，并核对 GitHub
  资产的 SHA-256 与字节数。每个发布包使用唯一四段版号。已发布的当前版本按发布时间识别同补丁版本的跨日构建；
  缺少当前版本发布记录时按数值比较四段版号。beta 可接收预发布与正式包，正式版只接收正式包。
  安装包缓存于系统临时目录中按安装目录区分的子目录。下载安装分别核对 SHA-256 和字节数，
  成功提交安装前先保存稿件、停止自有后端，再以 `/S --updated --force-run /D=<当前安装目录>` 启动 NSIS。
  `tests/windows-update-test.mjs` 覆盖发布筛选、分页、校验失败、缓存复用、取消与安装交接。
- **安装与数据边界**：NSIS 安装允许选择目录，`desktop/installer.nsh` 优先复用当前 Electron、首个 Electron
  或旧 SEA/Inno 的已有安装目录（含 Inno 在 32 位 `WOW6432Node` 视图的登记）；调用方显式 `/D=` 时仍以调用方目录为准。默认按用户安装到
  `%LOCALAPPDATA%\Programs\SubFabric`（可改到任意可写目录，例如非系统盘目录），随包代码校验后复制进
  **安装目录本身**，同一个可写 root 执行后端与现有 ASR/tools 路径，`projects/`、`videos/`、`asr/`、
  `samples/`、`logs/` 与 `.profile/` 都落在程序目录；安装包不携带 settings/projects/videos/models/运行时，
  不删除用户数据，`deleteAppDataOnUninstall: false`，`runAfterFinish: false`。首个 Electron 版的 AppData
  用户状态由 `migration.cjs` 逐文件流式校验后只补缺回迁，不迁移旧应用源码；旧 SEA/Edge 浏览器偏好经
  一次性迁移页继承。安装到 `Program Files` 等只读位置时启动报错，不回退到用户目录。
  用户无需预装 Python 或 Node，Python 运行时、模型与工具仍按需下载。
- **两条链路互通（2026-11-05 起）**：SEA 的 Inno 包改为 `PrivilegesRequired=lowest`
  （`PrivilegesRequiredOverridesAllowed=dialog commandline`，向导首屏仍可选「为所有用户安装」），
  这样两边默认都按用户安装、都能装进对方的目录；`[InstallDelete]` 清掉 Electron 版的
  `resources/`、`*.dll`、`*.pak`、`*.bin`、`locales/` 等纯程序文件，`[Code]` 在
  `ssPostInstall` 里删掉 Electron 的卸载登记（`HKCU\…\Uninstall\fc565a39-…` + `HKCU\Software\fc565a39-…`）；
  NSIS 侧反过来清 SEA 的 `unins000.*`、`main.py`、`start-editor.*` 与
  `…\Uninstall\{8F4E7C2A-…}_is1`。**两边都只在「对方登记的目录 == 本次安装目录」时才动手**，
  装到别处不会误删另一份安装（2026-11-05 实测踩过一次，已加目录比较）。
- **卸载可选保留数据**：NSIS 在欢迎页之后插自定义页（`customUnWelcomePage` + `nsDialogs`），
  Inno 在 `InitializeUninstall` 里弹模态窗体（`CreateCustomForm`），两边都是三个复选框，
  默认全勾 = 全保留；取消勾选才在卸载后删对应目录。静默卸载不弹窗、永远全保留；
  自动化要清空数据须显式传 `/DELETE-DATA`。数据分组：ASR = `asr\models`、`runtime-*`、
  `whisper.cpp`、`crispasr`、`faster-whisper-xxl`、`ytdlp`、`.venv`、`asr\logs`、`tools`；
  项目 = `projects`、`videos`；配置 = `asr\settings.json`、`.profile`、`logs`、`cache`。
- **修改与发布**：代码/vendor 变化后重新 stage，正式安装版必须重新 `dist:win`；只发 setup.exe，
  真正发布后核对远端资产 digest 与本地 SHA-256；不将构建成功当作上传成功证据。
- **本轮验证（2026-11-02，旧版状态继承）**：JS 全量 157 项为 142 passed、12 partial、1 diagnostic、
  2 failed（另 2 项按约定排除）。两项失败均为既有 `isolated-server` 在 Windows 临时目录清理时
  `EBUSY`，测试正文已输出 `asr-params-api-test: ok`；`electron-desktop-test` 与
  `electron-backend-smoke` 定向复跑通过。ESLint 全量 0 error、27 既有 warning。
  NSIS 最终安装包 158,403,155 B，SHA-256 `b45501d3abfa3f4bf5762de462cc7dfba687988b7682aaf8139d31ada1fd7b9d`。
  隔离实际静默覆盖安装（不是真实安装目录；旧进程占用 8321，验证等价使用 18321/18322）：
  旧 SEA/Edge 程序目录的 11 个用户文件哈希保持不变，设置字节不变，项目、模型目录/文件清单、运行时、
  samples、logs、tools 保留；5 个浏览器界面键继承，8321 等价源同名键优先，主题与欢迎完成状态生效。
  不指定 `/D` 时，安装器按已登记的首个 Electron 目录自动复用并通过；Inno 的 32 位 `WOW6432Node`
  登记路径已纳入检测。首个 Electron AppData 场景回迁 17 个 workspace 文件、2 个 profile 文件并重写 2 个 JSON 路径；
  `models.*`、`pythonExe`、`modelsRoot`、`video.path` 指向新安装目录，外部路径与旧源保持原值。
  测试模型使用小型夹具，故 `filesOk=false` 是尺寸校验结果、不是文件丢失（`missing=[]`）；
  真实大模型、GPU 推理、媒体导出与 Edge 默认配置未运行。安装器快捷方式/注册表已在验证后清理。
  未签名测试版；脏稿件失败关闭的人工交互仍未验收。

### 旧链路与历史记录：SEA + Inno Setup（保留，非当前主链路）

以下脚本、限制、安装行为与验证记录仅适用于旧 SEA/Inno 包，不自动套用于 Electron/NSIS。

- **本次 SEA 产物（2026-11-06，已完成且已验证：定向范围）**：显示 `beta 1.5.9.1` / 文件 `1.5.9.1`，
  Node `22.22.2` + Inno Setup；`build/installer/SubFabric-1.5.9.1-sea-setup.exe` **38,301,988 B**，
  SHA-256 `121bff4e8720a9f9ef77828e90f67db265f293def0e78a1648c11fb5d3811cce`。
  独立构建目录按源码白名单与 4 个 vendor 文件准备 125 项输入，包含新 `log-import.js` / `style-preset.js`，
  不依赖本地 Git 跟踪清单，不携带用户配置、稿件、模型或运行时；旧安装包与可执行文件保留。
  新 SEA EXE 位于 `build/sea-1.5.9.1-*/build/SubFabric.exe`，**87,110,144 B**，
  SHA-256 `0b2ed9d4b60480f6ea7886e4c3540a6f7fc20255d77fd1a39712aa5d695809c4`；
  EXE/Setup 的 FileVersion、ProductVersion 均核对为 `1.5.9.1`，图标沿用现有 ICO（Pillow 缺失时的既有回退）。
  默认 8321 被已有实例占用，未接管；启动器补齐既有 `PORT` 环境配置，在空闲端口实际运行 SEA 后端，
  `/api/version` 返回新版本，Studio、新模块与 libass WASM 均 200；核对监听 PID 后通过本机退出接口正常退出。
  安装验证使用另编的独立测试 AppId（仅身份/产物名不同、同一程序载荷），不写真实安装的登记或目录：
  静默安装、覆盖安装、默认保留数据卸载通过，9 个合成项目/视频/模型/运行时/配置/浏览器数据文件哈希不变，
  关键安装源码与 SEA EXE 哈希匹配。正式生产 AppId 包未覆盖安装到用户目录。
  本次 14 组打包/安装边界与近期编辑器定向 JS 回归全部通过；未跑全量、真实 GPU/ASR、媒体导出或 Electron 构建，
  相关 ESLint 0 error / 17 个既有 warning。
  未创建 tag、Release 或上传资产。报告 `_test/maintenance/sea-build-report.json` 与 `sea-package-tests.json` 留本机。
- SEA 链路只生成 Inno Setup 安装包 `SubFabric-<文件版本>-sea-setup.exe`，不出便携版 zip。链路：
  `node editor/scripts/fetch-vendor.js` → `python build_exe.py` →
  `"<Inno Setup 目录>\ISCC.exe" build/installer/SubFabric.iss`。
- `build_exe.py` 生成 Node 22 SEA 单文件 `build/SubFabric.exe`（内嵌 `editor/scripts/sea-launcher.cjs`；
  会按需跑 `gen_app_icon.py` 刷新 `logo.ico`，再用 rcedit 把图标与版本资源嵌进 exe——在注入 SEA blob
  之前）。Node 依次取 `SUBFABRIC_NODE` → PATH → 托管 Node → 常见安装路径，首次需联网下载 node.exe。
- `build/installer/SubFabric.iss` 把 `build/SubFabric.exe`、`main.py`、`start-editor.*`、`editor\*`、
  `asr\*` 等收进安装包，并排除 `projects/`、`asr\.venv`、`asr\models`、`settings.json`、`whisper.cpp`、
  `crispasr`、`faster-whisper-xxl`、`runtime-python`、`ytdlp`、`logs` 等用户数据与运行时。入库的只有
  `build/installer/{SubFabric.iss, logo.png, logo.ico, start-editor.*}`。
- **旧 SEA 链路三处版本号必须同步**（漏一处会出现"装完版本还是旧的"）：`editor/server.js` 的 `APP_VERSION`
  （显示版本）与 `APP_FILE_VERSION`（Windows 文件版本）；`build/installer/SubFabric.iss` 的
  `MyAppVersion` / `MyAppFileVersion`；安装包名自动跟 `MyAppVersion`。`.iss` 的 `VersionInfoVersion` /
  `VersionInfoProductVersion` **只接受纯数字**，一律填 `MyAppFileVersion`；显示版本只走
  `AppVersion` / `AppVerName` / `VersionInfoProductName`。
- **四段版本号规则**（现行规则以本节为准）：
  `<主>.<次>.<补丁>.<当日构建序号>`。末段是**同一天内的第几次构建/修复**，当天第一版为 `1`，同一天再修
  一版 `+1`，次日重新从 `1` 开始；因此第四段可以比前一天更小，跨天比较看前三段。当天只修 bug 时保持
  前三段不变（如 `1.4.6.2` 的次日第一版是 `1.4.6.1`）；需要抬前三段时，抬完末段也从 `1` 开始。
  推出的号仍要与远端 tag/Release 列表比对，避免撞号。
- **Release**：SEA 链路只上传其 setup.exe，不另发便携 zip；双版本同发时同一 Release 再上传 Electron setup.exe。发布后分别核对 `assets[].digest` 与本地 SHA-256 一致。
- **静默安装自检**：当前 `InitializeWizard` 仅在目录仍为默认值时预填检测到的旧目录，保留显式 `/DIR`。
  安装仍会登记对应 AppId，隔离验收应另编独立测试身份、显式临时目录和 `/NOICONS`，不能拿生产 AppId
  测试包去覆盖用户机器的安装登记。更早版本曾错误覆盖显式目录，不能沿用其旧验收结论。
- **构建稳定性**：刚写出的约 90MB exe 会被杀毒/索引短暂占用，rcedit 报
  `Fatal error: Unable to commit changes`；`build_exe.py` 的 `embed_icon_and_version` 已做短重试
  （0.4–2.0s，最多 5 次），真失败仍退出。
- **安装包被杀软误判（2026-10-25 实测）**：荣耀电脑管家（内置奇安信引擎）会把
  `Compression=lzma2/max` + `SolidCompression=yes` 的 Inno 包判成木马并**实时删除**，连 20 秒都留不住。
  同一份代码只把压缩改成 `lzma/normal` + `SolidCompression=no` 就能正常留存（体积 36.5MB → 38.2MB）。
  另外 `build_exe.py` 新增 `strip_invalid_signature()`：rcedit/postject 会让 node.exe 自带的
  OpenJS 签名失效但证书表仍在，清掉目录项（**不要按 cert_off 截断**——证书表落在 `.rsrc` 节区间内部，
  截断会把资源后半段砍掉，exe 直接 `Exec format error`）。根治仍是代码签名，且必须签在最后一步。
- **升级原地覆盖**：`SubFabric.iss` 三路检测已有安装目录（Inno 的 `UsePreviousAppDir` → 注册表 AppId →
  扫盘），结果预填到目录页；不要把 `DefaultDirName` 写成 `{code:...}`（会顶掉命令行 `/DIR`）。
  `UsePreviousAppDir=yes` 且没有 `[InstallDelete]`：覆盖安装只更新清单内文件，不清理旧目录里
  用户额外放的文件。**卸载器数据选项（2026-11-04）**：`InitializeUninstall` 默认问“保留数据？”，
  默认按钮保留；只有选“否”或静默卸载带 `/REMOVEDATA` 才在 `usPostUninstall` 删除
  projects、asr\models、runtime-python/runtime-vibevoice、whisper.cpp/crispasr/faster-whisper-xxl、
  ytdlp、logs、asr\settings.json 及 `%APPDATA%` / `%LOCALAPPDATA%` 的 SubFabric 目录。
- **安装包与已停用运行时**：`SubFabric.iss` 现在排除 `asr/runtime-vibevoice` 以及
  `multitalker.py` / `vibevoice.py` / `asr_dual.py` / `asr_perf.py`，不会再打包约 2.2GB 的
  VibeVoice 运行时；用户已下载的旧目录不会被安装/卸载碰到。
- **旧 SEA 安装版更新边界**：`SubFabric.exe` 内嵌的是 `sea-launcher.cjs`，启动时由
  `Module._compile` 加载安装目录的 `editor/server.js`；前后端源码仍是外置文件。
  仅更新这些源码时，先备份、按白名单局部部署并重启即可生效，不能只更新源码仓库后声称安装版已更新。
  启动器、Node 或图标变更须重新构建 SEA；交付安装包还须运行 ISCC。安装版验收须核对实际程序文件哈希、
  `/api/version` 与启动日志，保留稿件、配置、浏览器状态及原模型/运行时。
- **工作量折叠/五档增量实装（2026-11-08，已完成且已验证：安装文件/API）**：核对后台与 8321 均已关闭，
  现有浏览器窗口保留；五个安装文件与本次任务前基线一致，按白名单备份后原子替换 `workload.js`、
  `workload-panel.js`、`studio.css`、`studio.html`、`zh-CN.json`。正常启动安装版后，监听进程与安装 root、
  五文件哈希及实际 HTTP 内容一致；默认折叠、新五档 6/4/3/3/1、100% 归末档及旧权重迁移函数核对通过。
  28 份项目字幕/元数据/日志与设置文件哈希保持不变；WhisperX 四项就绪、diarize.ready、vendorOk 均为 true。
  启动器哈希保持不变、PE GUI 子系统仍为 2，未重建 EXE/安装器；模型、运行时、媒体未复制或删除。
  五个旧文件及 manifest 备份在安装目录 `.maintenance/workload-fold-*`；验证报告位于
  `_test/maintenance/install-workload-fold-20261108/verified.json`（仅本机）。首次 HTTP 严格比较遗漏既有 HTML
  版本戳注入，按服务端规则归一化后复跑通过；不是部署缺文件。此次未对真实稿件进行编辑器写入验收、未跑全量回归，
  界面交互与窄布局证据沿用本次实装前的源码/合并副本浏览器验证，不能将文件/API 核对冒充真实稿件交互验收。
- **main 增量实装（2026-11-07，已完成且已验证）**：将分离详细状态、翻译/旧稿 SPK 可见标签恢复、
  工作量 6/5/3/3/1 自动档及说明共 9 个运行文件按白名单部署。用户明确确认已保存并关闭后，核对安装进程
  和 8321 均已退出、无初稿/准备任务，刷新备份再原子替换并正常启动；不按端口强杀未知进程。
  9 文件哈希、7 个实际 HTTP 前端文件与进程/数据 root 核对通过；实际加载的工作量模块返回新参数，
  安装目录 SPK 恢复函数与分离 worker 阶段代码检查通过，WhisperX 四项就绪及 diarize.ready 均为 true。
  启动器保持 PE GUI 子系统 2；未重建 EXE 或安装器。部署时 28 份项目 ASS/SRT/JSON 与设置哈希保持不变，
  模型/运行时/媒体未复制或删除；9 个旧程序文件及 1 份分离稿当前字幕/元数据/日志备份在安装目录 `.maintenance/`。
  首次审批服务用量故障、随后未确认残留窗口保存状态时均拦截且未执行；Computer Use 因浏览器 URL 识别保护停止，
  用户再次明确确认保存关闭后完成实装。当前验收为安装文件/API/函数核对，不替代上方历史副本浏览器与短样本测试；
  未重新跑全量回归或长稿真实分离。报告 `_test/maintenance/install-main-20261107/verified.json` 仅留本机。
- **SEA 无控制台构建校验（2026-11-07，已完成且已验证：构建与定向测试）**：此前手工补做
  postject 后漏掉 GUI 子系统补丁，所得 EXE 仍是 console（3），造成运行时显示 CMD。
  `inject_postject.mjs` 在随包 Node 没有 npm 时继续从 PATH 定位已有 npx CLI，也支持显式路径；
  `build_exe.py` 完整执行注入、GUI 补丁和失效证书目录清理后，强制检查 PE、GUI 子系统（2）、
  SEA fuse 与空证书目录，不再允许半成品发布。本次完整构建产物 87,109,632 字节，校验通过；
  Pillow 缺失使用已有 ICO，rcedit 临时提交失败自动重试后成功。JS 注入定位回归与 3 项 Python PE
  校验测试通过。本次未重建 NSIS/Inno 安装器；这项变更针对现有 SEA 安装目录的启动程序。
  已备份后部署 GUI EXE 与四个导入模块，按用户已保存并允许更新重启的明确授权，经正常退出接口
  停止身份已核实的源码实例，再在原端口启动安装版；进程路径、数据 root 与实际接口均已核对。
  指定稿件先核对原文件哈希再修复，13,405 行恢复为 5,239 行；边界后 26,032 条原事件保持原文，
  末句跨边界保留至 01:00:00.590。原字幕、元数据与日志备份在安装目录 `.maintenance/`，不删音视频/模型。
  修复后追加一条范围日志并核对旧日志不变；安装版提供的字幕、工作量模块与 WhisperX/分离状态验证通过。
  安装验收首次模块逐字节断言因服务端既有 import 缓存戳失败，按该规则归一化后通过；不是部署缺文件。
- **安装与真实推理验收（2026-11-07）**：在既有 SEA 安装目录先备份再按白名单局部部署，111 个程序/渲染
  文件核对通过，部署时 25 个稿件及配置文件哈希一致；large-v2 权重独立复制复用，原模型保留。
  WhisperX 独立 Python 3.12.10、3.8.6/cu128 依赖及英语对齐模型完成安装，RTX 4060 Laptop 8GB 上真实
  CUDA 探针通过；自制约 36 秒双音色录音产出 9 段、65 个有效逐词时间，无残缺对齐或词时间重叠。
  同一录音用既有 sherpa-onnx 分离模型实际 CUDA 推理，返回 2 位说话人、9 个有效片段，交替音色归属一致。
  安装版 API 的 `filesOk/runtimeReady/ready/usable` 与 `diarize.ready` 均为 true；默认识别模型未切换。
  实装暴露并修复 soundfile 漏装、NLTK 动态索引拒绝代理请求两处问题；定向 JS 合约/API 与 7 项 Python
  worker 测试通过，JS 语法通过，ESLint 0 error / 17 个既有 warning。API 测试首次因沙箱回环网络限制
  超时，获准本机网络后复跑通过；SEA 构建首次因随包 Node 没有 npx CLI 失败，改用已有系统 npm 完成
  postject 注入，图标生成因缺 Pillow 使用已有 ICO，安装后启动日志确认实际 Node 22.22.2。
  包解码库 TorchCodec 因缺共享版 FFmpeg 给出导入警告；本接入由 soundfile 读 WAV、内存交给 VAD，真实推理
  已通过，未宣称 TorchCodec 自带解码可用。界面自动化因无法可靠确定浏览器地址停止，未完成本次界面验收；
  安装器最后两处外置文件修复已同步；当时未重启，随后用户明确确认保存并授权重启，完成情况见上方更新验收。
  本次未做安装包构建、全量回归、长视频/显存峰值或真实 LLM 初稿验收；本机报告位于
  `_test/maintenance/install-*-20261107.*` 与 `_test/maintenance/whisperx-real/`，不含入库模型或用户稿件。
- **构建记录（2026-10-26，波形分桶修复）**：版本按四段规则定为 `beta 1.4.6.1` / `1.4.6.1`（末段 = 当天
  第几版，今天第一版）。`fetch-vendor` → `build_exe.py` 得 `build/SubFabric.exe` 93,613,568 B
  （FileVersion/ProductVersion `1.4.6.1`；SEA sentinel 与 `NODE_SEA_BLOB` 在）；Inno Setup 7.1 编译
  `SubFabric-beta 1.4.6.1-setup.exe` 39,768,494 B。静默安装到原目录后 `editor/server.js` 与源码逐字节
  一致，`/api/version` 返回 `beta 1.4.6.1`；安装版打开旧项目会自动重算 `peaks.bin`（536,746 B →
  540,102 B），UI 在数秒内切换，44:55 片尾波形恢复。

## 7. 功能与设计结论

### 局域网联机编辑（设计草案）

**实现状态：进行中。** 阶段 0 的共享编辑及 SEA 加载已完成且已验证。阶段 1 已接通实际回环房间，
使用独立校对页、邀请链接、本机 HTTP 和 SSE。通过两个独立 Chromium 窗口验证了 SRT
文字、整句时间和 ASS 词时的提交、同步、抢锁及关房时保留未提交输入。旧 PUT 流、后续整稿保存、
翻译与删稿入口的隔离回归通过。已接入按成员撤销与重做、局域网发现和加入审批。
共享在线与本地视频已完成且已验证。完整编辑器、跨物理设备 LAN 和安装版仍待验收。

**产品目标。** 一位主机打开现有稿件并邀请成员。主机与成员在同一份稿件上校对字幕，
各自播放、定位和缩放时间轴。主机服务是唯一写入者，所有在线编辑都走同一提交队列。
首版目标为 Windows 桌面主机（Electron 或源码服务）和桌面浏览器成员，单主机进程一个房间，
每房最多 5 人（含主机）。入口放在稿件编辑器；房间内显示连接、谁在编辑哪句、待保存数量与恢复入口。

#### 功能与权限

| 能力 | 首版行为 |
| --- | --- |
| 校对 | 主机与已领到区域的成员可修改 SRT 或 ASS 文字、整句起止和逐词 ASS 的词时。成员只可编辑获批区域内的完整字幕。首版列表编辑与画面内编辑复用同一命令。 |
| 旁观 | 成员加入后默认为只读。区域未获批时可浏览字幕和播放主机共享的视频。首版计划另提供整个房间一键只读，以及主机踢出成员或结束房间。 |
| 本机工作 | 主机负责保存与导出。导出先等待已提交的修改写盘，再按指定已保存版本生成输入快照；后续编辑继续，产物标明所用版本。完成快照接入前，首个内部测试版要求先结束协作再导出。 |
| 结构及批量操作 | 插入、删除、拆分、合并、轨道、角色和样式变更在首版校对闭环通过后逐项接入。ASR、翻译、全片校词、重链接和整稿替换在房间活动期间禁止启动。开启房间前检查该稿件的活跃任务及其待写回结果。 |

房间以「复制邀请链接」为主，二维码可复用同一链接。加入者填写昵称，主机确认后才可取稿。
区分邀请、确认中、连接中、同步中、可编辑、断线和会话已结束。播放状态、视图滚动、搜索及主题保留在各端。
主持转让、离线多人合并、聊天与批注留作后续评估。正式首版以可信局域网为使用边界。

#### 共同协作入口

「稿件库」下方的「共同协作」打开房间列表并搜索当前局域网。也能输入管理员给出的 IPv4 地址和端口，或直接使用邀请链接。
开房时选择已保存的字幕稿件和共享网络。选择「仅本机」沿用回环邀请，选择网卡则只在对应私网地址监听。
局域网成员填昵称并等待主机同意，获准后先以只读身份查看稿件，再单独申请认领。浏览器可打开同一房间地址。
Electron 房间窗口使用独立网络会话，只允许当前房间源，关闭房间后移除广播。

每房最多 5 人含主机，字幕上限 4 MiB。选择房间后使用现有协作校对页，确认修改直接写回主机稿件。
广播受阻时仍可用邀请地址。隔离 HTTP/UDP 测试和 Chromium 实测均在同一台机器的两个独立后端间，经实际私网 IPv4
接口验证侧栏入口、创建、发现、加入审批、认领、编辑及撤销。隔离 Electron 运行还核对了房间独立窗口、独立会话及阻断返回主程序源的网络请求。跨两台物理设备及正式安装包仍待验收。
专项入口为 `node tests/run-all.mjs collab-loopback-test.mjs collab-session-test.mjs collab-lan-test.mjs`，
浏览器入口为 `node tools/collab-lan-browser-test.mjs`。

共享播放在同一物理机器的两套 Chromium 独立会话经私网 IPv4 验证。YouTube 公共样本播放 1080p60，
Bilibili 公共样本播放 1080p25。测试覆盖入房前拒绝访问、批准后只读播放、Range、音画同步、
各自定位及离开后的媒体访问失效。专项回归覆盖高画质地址拒绝时降级和媒体凭证隔离。
本地视频验收使用合成 H.264/AAC MP4，在同机双 Chromium 经私网 IPv4 验证开房勾选、审批、播放、点字幕定位和关房。
本机编辑器入口另验收了默认关闭、取消和勾选后播放。HTTP 回归覆盖部分读取、HEAD、无效 Range、路径隔离、
文件改写后拒绝、离房后凭证失效及中止正在进行的传输。

#### 区域认领

- 成员在校对页的时间轴填写起点和终点，可用秒数、`MM:SS` 或例如 `10min`，等待主机批准。区间按半开区间
  计算。稿件有 9:55–10:05 的字幕时，申请 0:00–10:00 会扩到 0:00–10:05。两端如有穿过边界的字幕
  都纳入，存在相互交叠的字幕时继续扩展到完整的一组。仅接触边界的下一句独立归属。
- 审批列表同时显示申请范围和实际范围。主机审批时重算字幕边界，如果与主机看到的范围不同，要求重新核对。
  无字幕或与其他获批区域重叠时拒绝。成员可拥有多个互不重叠的片段，可撤回申请和释放区域。主机可拒绝和收回。
  成员离开或断线资格过期后释放其区域。认领与字幕稿件分别管理，关闭房间会清空认领。
- 成员端时间轴上，未获批以及其他成员获批的区间以黑色玻璃显示「您处于只读模式」。收回后立即恢复只读，
  本地未提交的内容仍可下载。主机保留全稿审校权，普通改时不能改变已分配字幕的归属。
- 区域认领的接口及 Chromium 实测覆盖了默认只读、`0:00–10:05` 跨界扩展、相邻区间、审核与重叠拒绝、
  越区提交、黑色玻璃及收回后保留输入。同一套权限也用于局域网房间。完整编辑器、跨物理设备 LAN 与安装版验收仍待完成。

#### 协作撤销与重做

主机与成员各自保留最近 50 步已保存操作，记录量同时受内存上限约束。校对页可点「撤销」「重做」，
也可在输入框外按 Ctrl+Z、Ctrl+Shift+Z 或 Ctrl+Y。当前尚有未提交输入时暂不执行房间历史操作。
撤销和重做仍会申请条目锁、校验领区和核对磁盘版本，回执丢失可安全重试。普通新编辑清除本人的重做分支。

他人改过同一条后，该成员的旧历史会失效。可以跳过失效记录，继续访问更早的自身记录。
失效的记录不会写回文件。同一成员可连续撤销或重做同一条的多个修改。ASS 以原事件行还原文字、样式、
词时和交错位置，其他字幕的修改保留。三窗口自动化覆盖 SRT 和 ASS 词时撤销重做、按人隔离与失去区域后的只读，
会话回归覆盖重复请求、版本冲突、磁盘失败及 ASS 原始事件位置。

#### 现有资产与接线

- 后端落点为 `editor/server.js` 的独立协作监听与路由，状态放模块作用域，遵守 §3 的 SEA 约束。
  原管理监听继续绑定回环。前端复用 `editor/js/main.js`、`project.js`、`timeline.js`、
  `karaoke.js` 与现有 ASS/SRT 编辑逻辑，新增原生 ESM 接线与成员入口。入口、静态白名单、
  打包资源、文案和隔离测试按 §4–§6 接入。阶段 0 先证明改一次能走现有的文本及逐词重建规则，
  并证明 SEA 能加载被复用的纯逻辑，再确定具体模块边界。
- `project.js` 当前向 `/api/projects/:id/subtitle` 送整份序列化文本，服务端用内容哈希与临时文件替换。
  复用持久化、渲染与格式处理；在房间内接管应用命令和保存入口。主机编辑也走协作队列。
  开房先提交当前窗口的本机编辑，再在服务端取得排他写入权、检查当前字幕哈希并建立会话快照。
  同稿件其他窗口的旧保存、退出 beacon、延迟任务回调都必须在真正写盘前经过同一个写入守卫。
- `oplog.json` 保留为用户可读的操作历史。有 ID 去重、范围或稳定分页的版本仍无重建字幕所需的
  前后值及事务边界。协作另维护位于内存的有序变更、提交回执和撤销记录。
  `project-pack.js` 只借用白名单思想，快照从编辑器实际要用的字段投影。

#### 字幕身份与操作协议

- 首版为每个**逻辑字幕编辑单元**分配会话内稳定 ID。SRT 对应一个 cue，ASS 对应现有分组逻辑识别的
  编辑单元，包含归属明确的中英行、逐词切片和相关事件。快照携带服务端确认的分组成员关系以及绑定
  到同一字幕字节串的事件定位表，客户端用它恢复 ID；完整重连快照沿用同一房间的 ID。
  时间、文本、行号和词索引可变。词编辑在对应条目的基础版本内定位词片段，文本或词序重建后旧词定位失效。
  无法无歧义映射的条目只读，无法保真读写的稿件不开放写入。旧稿件无需迁移或改写 ASS 字段。
- 房间 `sessionId` 表示一代会话，`revision` 表示有序已保存事务，文件哈希用于发现外部修改，两者独立。
  `intent` 带稳定请求 ID、操作、目标 ID、预期条目版本和锁令牌。每个客户端同一时刻只发一个编辑事务，
  未提交输入在本地合并。服务端从真实目标和操作语义推导读写集合，原子比较并更新相关条目的版本。
  别的条目推进房间版本时仍可提交。目标版本变化、目标已消失或关联字段改变时拒绝并返回当前值。
- 锁在进入编辑或开始拖拽时申请，选中条目只广播 presence。锁令牌仅给持有者，建议初始租约 15 秒、
  每 5 秒续租，以主机时钟校验；后台标签或掉线失去锁时保留输入。释放、成员降权或被踢后旧令牌失效。
  修改重试按 `sessionId + memberId + requestId` 检查回执及原请求摘要，再检查当前锁与版本。
  原样重发得到同一个结果，同 ID 不同内容拒绝。回执覆盖房间存续期，设置内存或笔数上限，到上限前提示
  结束并重开房间，避免忘记旧请求后再次执行。
- 主机队列校验后在临时状态应用命令；可按短窗口合并保存彼此独立的操作。以字幕文件成功替换为提交点，
  替换后才发 `patch` 与成功回执。写盘前重新核对文件基线及房间写入权限；写盘失败不发布该批变更，
  保留输入并暂停编辑，提示主机处理。字幕已替换但时间戳或历史写入失败时保留已提交结果，另报附属错误。
  首版以主机进程异常退出后仍能读回已确认修改为验收目标。开房后如果检测到第三方改写字幕文件，
  暂停提交并由主机重新打开核对。
- `patch` 带连续版本、作者、请求 ID 和受影响条目的权威结果（含关联事件、位置及版本），原子应用。
  客户端用独立输入层保留正在输入的内容，IME 合成结束才发编辑；拖动期间本地预览，松手提交。
  收到自己的 patch 只清除对应待确认内容，首笔请求发出后继续输入的较新文字留在输入层。
  单次事务覆盖双语、行内 ASS 标签、逐词分配等所有连带写入。
- 结构编辑接入时，插入使用主机分配的新 ID 及稳定锚点；删除使旧 ID 失效；拆分与合并明确旧 ID 和新 ID，
  并锁定受影响条目及定位依赖。撤销/重做从首个双窗口版本接入，服务端按作者及具体已提交请求查找逆操作，
  检查当前条目版本与撤销栈预期一致，再走同一锁与提交队列。成功撤销后为受影响条目的相邻可撤销操作
  更新前置版本，允许连续撤销自己的修改；新编辑清除本人的重做分支。目标被他人改过或失效时提示冲突。
  房间开启与结束时重置会话撤销栈，避免沿用旧窗口的整稿撤销。

#### 局域网访问与媒体

- 主机显式选局域网接口后才开启独立监听，房间结束随即关闭。邀请包含地址及短期高熵随机值，
  可放在 URL fragment 由页面读取后通过同源 POST 兑换，页面随即清除 fragment。六位码如以后加入，
  只用于识别房间。成员经主机批准后取得限房间凭据，用协作专用名称及房间路径限定的 HttpOnly、SameSite Cookie，
  使原生 SSE 与同源媒体 Range 共用鉴权。校验实际 Host、写请求 Origin、方法、类型与角色，限制邀请
  尝试、请求体、流连接和待确认连接数量。成员凭据按房间分别签发，踢出或结束时作废并断开媒体及事件流。
- LAN 监听只提供成员页和明确列出的前端资源、入房、快照、提交、锁、presence、事件流和授权媒体端点。
  普通项目 API、配额、设置、密钥、文件选取和主机控制从该监听不可访问。关闭跨源访问，限制资源和连接来源，
  昵称与字幕输入按文本处理。首版 HTTP 无传输加密，页面与开房提示明确共享范围，无自动公网映射。
- `snapshot` 绑定同一已保存房间版本，只含字幕、ID 映射、所需样式及最少的展示元数据。可传输
  经限制大小的项目波形和渲染所需字体，均仅限房间显式共享的资源；缺失时对应功能降级。路径、服务凭据、
  原始识别数据、翻译缓存、整份项目元数据及工作日志均不进入成员快照。
- 本地视频由主机在开房时单独确认共享。独立同源 Range 端点只读该稿件固定的媒体，路径来自主机项目数据。
  获准成员可按需读取媒体字节。成员在自己设备选择同一视频并核对内容仍是后续设计，无可用媒体时可继续文字校对。
  首版沿用原媒体编码，播放进度由各端独立控制。

#### 同步、恢复与退出

1. 入房先取得版本 R 的一致快照，再用 SSE 订阅 R 之后的 patch。服务端在队列内确定回放边界和订阅起点，
   保证快照生成期间提交的修改可续接。重复版本跳过，遇缺号先补齐；补发窗口已淘汰时重取快照。
   慢客户端超过发送缓冲上限即断开并触发重同步。presence 节流，独立于持久版本，可丢弃过时消息。
2. 连接中断后冻结共享编辑。保存当前输入及发送状态到成员设备的恢复区（浏览器 IndexedDB）。
   连接正常时也持续记录尚未确认的输入，收到已提交 patch 或对应成功回执后再清除。区分「未送出」和
   「可能已在主机落盘」。浏览器储存不可用时明确显示风险，并提供下载恢复文件。恢复区不保存令牌或媒体。
3. 同一会话重连时先追平，再用相同请求 ID 确认在途请求结果。其余输入重新申请锁，只有依赖版本仍一致
   才继续提交。冲突面板显示「编辑前」「我的修改」「当前稿件」，可复制、导出改动或手工合并并重提；
   旧条目已删除时可另选目标，禁止按原行号套用。更换会话或主机进程重启时只允许人工核对和重新采用，
   因为旧会话的 ID 和回执已失效。
4. 正常结束先通知成员并留出有限的提交时间，截止后停止受理新编辑，结清已进入队列的事务。
   成功后发送最终已保存版本、撤销凭据并关闭监听。若写盘失败，主机可重试或明确结束，成员仍可导出
   待恢复内容。关窗与托盘「完全退出」分别接入；强制终止时由成员端进入断线恢复流程。

#### 开发顺序与验收

| 阶段 | 交付与出口 |
| --- | --- |
| 0 · 单机编辑接线 | 核对 ASS/SRT、双语分组、逐词切片、行内标签、句子与事件的映射。测试原稿件读写往返与单机撤销不回归；验证打包后的 SEA 入口可调用同一编辑逻辑。 |
| 1 · 同机双窗口 | 两个编辑器通过真实会话接口完成文字、句时间和词时校对。覆盖同步、同条抢锁、不同条并行、撤销与重做、拒绝保留输入、主机其他窗口与后台写入的拦截。 |
| 2 · 真实 LAN | 两台设备用地址邀请；覆盖旁观、踢出、只读、中文输入法、刷新与断线重连、过期锁、存储不可用、退出恢复、真实媒体 seek 以及 LAN API 隔离。 |
| 3 · 首版发布验证 | 5 人、普通 SRT、代表性双语逐词 ASS、45 分钟以上媒体。记录连续操作的同步延迟、落盘延迟、补发/快照体积与内存峰值。局域网初始目标为已提交操作到其他成员显示 p95 ≤ 500 ms，输入预览不等待网络。用安装版验证生产资源与退出流程。 |
| 后续 | 接入结构、角色与批量编辑，再独立评估 mDNS、Steam、Android。Steam Lobby 用于发现，编辑可试用 Steamworks P2P/SDR，身份仍映射为房间权限。先验证发行资格和跨网连接；媒体使用本地匹配文件或另行设计传输，不把 LAN Range URL 当作异地数据路径。参见 [Steamworks SDR 文档](https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay?l=english)。 |

隔离测试走 `tests/helpers/isolated-server.mjs` 与 `tests/run-all.mjs`。除正常路径外，必须注入
「写盘前失败」「写盘后、回执前断线」「重复请求并发抵达」「快照到订阅间产生新提交」「租约过期后迟到提交」
及「主机提交时旧窗口发出整稿保存」。断言稿件落盘与在线版本收敛、已确认修改在强制结束进程后仍在、
未确认修改可恢复、其他条目不串写、导出固定于选定版本、越权请求无副作用。当前回归由两个独立成员身份验证不同条目可提交、同条抢锁、序列化重排后 ID 不变、写失败不推进版本及丢失回执后安全重试。未运行双窗口和 LAN 实机验收。

### Android 产品范围（0.14.0）

- 当前用户目标调整为手机“识别 → 翻译 → 编辑”，三项工作页导航：主页、稿件、设置；平板保持左右布局。
- ASS/逐词、双语、角色、基础样式、导入、字幕/视频导出是保留核心；低频参数折叠，具体保留/移除范围见 §4。
- 语音识别保留 Parakeet / Qwen ASR / Qwen 对齐器的 Vulkan 路径，CPU ASR、Whisper、云端 ASR 不接入。
  WSA Dozen 驱动推理未通过的限制仍存在；物理 ARM64 GPU 尚未验收，不因 UI 精简宣称识别已可用。
- 外部 LLM 翻译方案与术语表、Android Keystore、批次续翻保留；真实付费服务尚未重新验收。
- 下载器/字幕辅助等旧平台实现和用户数据保留兼容，但已退出当前手机入口，不再列作必需的完整桌面移植目标。
- 说话人分离、置信度复跑、自动后处理、主题系统、桌面快捷键和工作量分析不在当前手机产品范围。

### `\k` 逐词字幕

- 单一数据模型 `words[] = {w, s, e}`（秒），两条序列化通道：颜色覆盖切片（旧）与 `\k` 卡拉OK（新）；
  分析时两种形态都还原为同一 `words[]`，编辑管线完全复用。
- 逐句判定形态并存 `sentence.karStyle: 'color' | 'k'`（文本含 `\k` → k，含 `{\c&H..&}词{\c}` → color）；
  整轨默认值写 ScriptInfo 元数据 `SubFabricKaraokeStyle`，与 `SubFabricWordStyle` /
  `SubFabricWordHighlightColor` 同一惯例。混合文件天然支持。
- `\k` 时长单位是厘秒；k 模式下词时间吸附到 10ms 网格，保存↔重载严格往返、误差不累积。
- 解析：`parseKLine(text)` 逐 `{\k..}` 段推进游标，段文本非空 → 一个词，无文本段 = 空档 filler；
  `\kf`/`\K`/`\ko` 读入时按段时长等价处理并记录原标签写法（`kTag`）供重建沿用。
- 生成：`buildWordSpecs` 是按 `karStyle` 分派的分发器（原实现改名 `buildWordSpecsColor`，新增
  `buildWordSpecsK`），13 个调用点零改动。
- k 行是单事件整行：行首自包含颜色头 `{\1c<已唱色>&\2c<未唱色>&}`，随后是句首 filler、每词一段、
  词间空档 filler、行尾 filler；段时长用 `Math.round(差*100)` 且下限 1，段总和严格等于行时长。
- 用 filler 而非"连排"：`\k` 没有"熄灭"语义，连排会丢掉词间空档的 `e`。
- 明文零重排：解析时按裸文本原样拼接并记录位置，重建按"原文位置 → 应用分词口径 → 词+空格连排兜底"
  三级回退，外来文件的任意空格布局都能逐字节往返。
- 末词不强贴行尾：正常编辑路径本就保证末词 `e == 句尾`，尾部留空由行尾 filler 吸收残差。
- k 行的"缺词"校验不能用 `splitEnglishWords`，改用 `kLineTokens(sent)`，否则打开外来 k 文件会整轨误报。
- 中英时间自愈对齐对 k 行必须走 `replaceEvents(events, buildWordSpecs(en))` 重建，不能逐条 `setEventTime`。
- 新建初稿由**服务端直接产出 `\k`**（初稿在后台跑、用户可能已关闭页面）；`editor/k-line.js` 与编辑器
  `buildWordSpecsK` 同格式，二者一致性由交叉单测守着。
  本地、链接与已有项目创建均保留逐词形态、未唱色及扫过偏好；有词时间的 k 初稿不受颜色切片的
  六词降级阈值限制。生成端 `wordKText` 默认输出 `\k` 瞬切，扫过输出 `\kf`；没有词时间的句子保留整句。
  外来短单语文件只要有显式 k 标签即可识别，不依赖 SubFabric 私有样式元数据。

### SRT → 逐词 ASS / 事后说话人分离

- **SRT 转逐词 ASS 的前提**：对齐器按英文运行，所以只把**含英文原文**的行作为目标；
  纯中文行不送对齐，但不会被丢掉 —— 转换时作为中文轨写入（`srt-ass.js`）。
- **文本口径**：`normalizeSrtText` 合并空白并在 `, . ? !` 后补空格，使词划分与编辑器的
  `splitEnglishWords` 一致；大小写/缩写/数字原样保留。词数对不上（标点并进词里）时退回按句内
  时长平均分配，不写"半对半错"的时间。
- **预览与写入**：与 ASS 重校对共用预览；勾选行用对齐时间，未勾选/失败行按句内时长分配。
  `realign-full-apply` 重新核对稿件版本后才写 `subtitle.ass`，原 SRT 保留，项目字幕切换为 ASS。
- **批量对齐**：逐行调用 Qwen 的固定开销很大（4h/4254 行实测约 0.4s/行）；`realign-batch.js`
  把相邻行合并成 ≤60s / ≤24 行、空档 >4s 断开的段，每段一次模型调用，再把段内词时间按行
  token 数切回并逐行走 `planBlock`。180s 样本（39 行 → 3 段）与逐行结果对比：38/39 行成功，
  起始时间中位差 20ms、P90 60ms；600s 音频按 10×60s 段对齐约 15s（含模型加载与首次 CUDA 预热）。
  4h 实测（321 段、8GB 显存）约 462s，4184/4254 行对齐；进度按段上报。**8GB 显存上 120s 段会逼近
  CUDA 内存上限、偶发卡顿，故上限取 60s。**
- **事后说话人分离**：只跑 `diarize.py`，服务端**不直接改字幕**；编辑器用
  `speakerSpansForRows` 取每行最大重叠的说话人、按首次出现编号 SPK1..N，复用
  `applyRoleToRowWith` 写 `[SPKn]`/Name/角色色；`\k` 行的未唱位保持「未唱默认色」，不跟随角色色，
  然后自动保存。已有角色会被覆盖，确认框里明说。
- **人数口径**：创建时填过就沿用；没填（0）让聚类按 threshold 自动判断（`diarize.py` 的
  `num_clusters=max(0, args.speakers)`，`>0` 时 threshold 被忽略）。
- **长音频分离很慢**：`diarize.py` 不分片，4h 实测约 80 分钟（约 20s / 音频分钟）。确认框会
  显示预计时长（>30min 按钮变「仍要分离」），服务端每 15s 用心跳更新「已用/预计」并按时间
  估算进度；`diarize-cancel` / 进度卡 × 可随时停止，切稿/退出应用也会收掉 worker。
- **二次确认**：两个入口都先 `panel.showConfirm`；SRT 的确认文案会明确"生成逐词 ASS、原 SRT 保留"。

### 颜色设计

- 已唱 = 逐词高亮色（现有设置，默认绿）；未唱 = 「未唱默认色」，所有英文 `\k` 行统一使用，不跟随角色色。
- 采用行内 `\1c/\2c` 自带颜色头，不动样式表：只影响该行、随文件走、导出即生效。
- 两色都可自定义：已唱色复用「逐词高亮色」全链路，未唱默认色是同款选择器，对全部 `\k` 行生效。
- 角色色只写中文行首；角色换色、说话人分离、样式预设与整轨切换都不能改英文 `\2c`。全局换高亮色只改 `\1c/\c`。
- 整轨切换会写 `SubFabricKaraokeBaseColor`；载入有该元数据的稿件时，`normalizeKaraokeBaseColor` 把全部 k 行统一回真正未唱色，修复旧版本写进 `\2c` 的角色色污染。
- 颜色模式是"当前词瞬时高亮、空档可熄灭"，k 模式是**高亮累积、唱过不灭**（标准卡拉OK观感）。重叠双语组为保持单事件，颜色切片折叠成 `\kf`，保留词内字母级推进。

### ASS 写出去的形状（2026-12-08）

- **约定**：`AssDoc.serialize()` 与预览快照（`previewMulti`）共用一个 `joinAssLines()`；
  `[Events]` 段内**不写空白行**，整份文件**末尾一定补一个行尾**（CRLF，与存储一致）。
- **来源**：「稿件 480 的 ASS 格式复现记录」逐版本比对（v6963/v6964 正常，v6965 起每版都带）指出两个
  检查点：字幕区多出一条 0 字节裸行、最后一条 Dialogue 结尾没有换行（末行 `53148 缺 LF`）。
  实测本机该稿件（`p-mxajphja-g3p5o`，53148 条事件）与报告完全对上：`[Events]` 内 1 条空行、
  文件末尾无换行；修复后逐行比对只有这两处变化，事件文本/时间/色标一条不差。
- **为什么空行必须删**：ASS 规范里段的范围只由下一个 `[节名]` 决定，段内空行**没有语义**；
  但按"空行分隔记录"解析的工具会把它当分隔符，把一句话的逐词切片拆成两条字幕。
  文件一旦带上它就会被原样保存、跟着每一版往下传，所以在序列化这一层统一收敛（幂等）。
- **为什么行尾必须有**：旧实现 `lines.join('\r\n')` 在原文以换行结尾时，split 出来的最后那个空串
  会被过滤掉，于是"最后一条 Dialogue 没有行尾"，再合并时补不回来。
- **同一口径的其它写出点**：`buildCleanAss` / `buildSpeakerAss` / `buildLangAss`（导出）一并补行尾；
  服务端 `patchSubtitleTranslations` 落盘前补行尾。`writeSubtitle`（初稿生成器）本来就是
  每行一个 `\n`、末行有换行，不用改。
- **回归**：`tests/ass-serialize-format-test.mjs` 钉住「段内无空行 / 末尾有行尾 / 段间空行保留 /
  事件逐字不变 / 序列化幂等 / 导出与预览同口径」。

### 特效兼容（Glow / Fade / Grow）

- 整行微光和淡入适用于两种模式。非重叠累计行启用词级特效时，`postprocess.js` 按词首、词尾切出首尾相接的展示片。
  已唱段时长归零，所有已亮词持续带特效，词间及句尾空档也保留。当前词按词首加入特效，保留瞬切或扫过，未唱段保持原色。整行淡入按句首计时，切词不重启。角色光色优先匹配同跨度中文行，重叠同跨度时用 Name 区分。
  保持原图层与碰撞避让，不叠画、不用 `\t`。含外部动画、移动、绘图、非空 Effect、逆向时间，或超过 128 个时段、8192 字符的行不展开。
- `orderOverlappingBilingualCues` 在展示副本中将重叠双语组内可无损合并的英文颜色切片转为每句一个逐词 `\k` 事件，保留空档和重复词，已有 k 行不再分片。带角色标签的中文轨允许纯拉丁人名。非重叠颜色行保留单词高亮。
- 在字体方案中启用「重叠字幕自动缩小字号」（`compactOverlap: true`，添加方案时默认开启，旧稿和已有方案保留原设置）且同时出现至少三句时，重叠组的中英字号统一为各自原字号的 80%，更多句重叠仍使用这一档；未开启时保持方案原字号。双语对白按一条计算，只有两句同时出现的连续重叠组保留原字号。展示副本将重叠句的扫光标签转为 `\k`，从词首整词累计亮起。
- 字体方案另提供「逐词高亮/已唱色跟随角色」（`wordColorFollowRole`，默认关闭，不依赖特效总开关）：开启后英文单词高亮色与卡拉 OK 已唱色（`\1c`）动态跟随配对中文字幕行首角色色，无角色时回退手动逐词高亮色，并写入 `{sfRole1:...}` 以便再导入时无损恢复原色。
- 居中置底或置顶的重叠组在缩小字号或应用逐词特效时使用固定双语位置，长句优先靠近边缘，超宽行按估算宽度优先在词间换行，连续无空格长串按字符换行。按换行后的行数预留高度，换行不增加对白计数。词级特效用 `\t` 在词首切换微光，整行效果仍按当前配置应用。再导入时移除 `sfSize1`、`sfPos1`、`sfWrap1`、`sfGlow1`、`sfRole1` 及对应展示标签，保留整句 k 时间与原高亮色。仍能清理旧版 `sfLit1`。无配对译文或其他对齐方式沿用原有碰撞避让，同样按词触发特效。
- **Grow（词生长）已暂停**：模板中整段控件注释、生成产物同步注释、初始化强制 `grow.enabled=false`，
  旧 localStorage/项目配置也不会再生效；生长引擎与旧存档解析保留，生产 UI/运行时不可达。Glow/Fade 仍在。
- 首片保留原词时，末片保留原句尾。`stripEffectTagsSafe` 用首片末尾的 `{sfK1:片数:校验值}` 注释验证连续片组，合并后再剥特效并核对行数。缺片或校验不符时保留输入，避免覆盖外部编辑。

### WhisperX 前置 MDX 人声分离（2026-11-16）

- **需求**：WhisperX 与 Whisper large-v2 面对带 BGM 的素材应有同等人声清理能力，而不是只有
  Faster-Whisper-XXL 一路能开 MDX。
- **实现**：XXL 的 MDX 只存在于 exe 内部，没有可独立调用的入口。`prepareWhisperxMdxAudio()`
  用 `faster-whisper-xxl.exe --ff_dump` 把 16k 预处理音频 dump 到隔离临时目录，轮询发现 dump 文件
  后立刻杀掉 XXL 的后续 ASR，再把这份音频交给 WhisperX worker。输入用硬链接复用、模型目录优先复用
  已下载的 `faster-whisper-large-v2`（没有就建 junction），不复制大 WAV 或 3GB 权重。
  dump 出来的 stem 可能仍是 44.1kHz，统一 ffmpeg 重采样成 16k 单声道，不把 XXL 构建差异泄漏给 worker。
- **参数**：`asr-params.js` 的 `whisperx` profile 新增 `vocalExtract`（默认开），摘要行显示 `MDX 开/关`；
  `asrEngineArgs()` 据此补 `--vocal-extract` 到 worker 契约（worker 只保留该开关，实做仍在 Node 侧）。
  分片路径每片各自做人声分离，进度按片内比例折算到 30–75%。
- **验证**：`whisperx-api-test` 断言 8 项参数与 `vocalExtract` 默认值，`whisperx-test`、`asr-params-test`、
  `asr-params-api-test`、`faster-whisper-test`、`asr-model-args-test` 通过；未做真实 GPU WhisperX + MDX 推理验收。

### 双引擎（NPU + GPU）

> **2026-10-21 起已停用**：`parakeet-tdt-0.6b-v2-dual` 模型、`/api/asr/dual`、`/api/asr/perf/*`
> 和设置页的双引擎页签均已关闭；以下保留为历史设计记录，不能再作为当前行为依据。

- **最终结论（历史）：双引擎有效**，比最快的单引擎再快，NPU 与 N 卡分工并行是净收益。
  2026-10-08 那份「双引擎在本机没有收益、用 GPU 单引擎就够」的判断**已被 2026-10-11 复测推翻**，只作历史记录。
- 反转原因是代码变了而非测量噪声：旧版走 8 秒分片 + 每片重载模型，且 NPU 侧时间戳单位有错；当前版本
  单窗口 15.01s、时间戳覆盖整段。结论有时效性——**复测要重跑，不能引用旧数字**。
- 分工约定：NPU 侧只碰 NPU + 核显（`--joint GPU.0`），N 卡整块留给 sherpa 侧。注意两套设备编号含义相反
  （OpenVINO 的 `GPU.0`=Arc 核显、`GPU.1`=RTX 4060；CUDA 的 `cuda:0`=RTX 4060）。
- joint 设备以 `GPU.0` 为最优（当前默认），挪到 CPU 或独显都更慢，**别按"独显更快"的直觉改**。
- 质量结论：不同配比跑出的前 40 秒词序列逐词一致，合并时间轴没有引入重复或错序。
- NPU 的账：算力不是瓶颈，时间主要花在逐帧串行的 TDT 主循环上；`full` 置信度档的稳定性重跑（加噪再跑
  两遍）是最大单项开销，现已改为一次识别内缓存编码结果（键为 `(窗口偏移, 窗口长度)`），编码器调用 3→1 次，
  词表与置信度逐位不变。窗口重叠合并逻辑逐字保留。
- 尚未做：三遍解码仍串行（`InferRequest` 非线程安全，OpenVINO 异步实测更慢）；`_tdt_loop` 的
  reshape + softmax 固定开销值得优化；双引擎没走常驻识别服务，短音频因重载模型不划算。

### ASR 准确率（Whisper large-v2 与 Parakeet 实测）

**NPU 修复后的新验证（2026-11-09）**：同一份 56m21.824s 英文视频和精翻参考，参考英文归一化后
8,616 词；以词序列编辑距离计，非时间轴/句子数准确率。旧 NPU WER 34.47%、删除率 26.47%；
修复后 blank=0.9 / 单帧上限=10 / window 归一化为 WER **17.44%**、删除率 **6.48%**，
删除词 2,281→558，插词 97→277，不能把增加的词都当正确。干净一遍推理 82.3→76.9s，
模型加载约 2.7s（已有编译缓存）；实际 encoder=NPU，预测/联合网络=Intel GPU。
12 分钟抽样的前 9 分钟调参、后 3 分钟检查，比较 blank 0/0.3/0.6/0.9/1.2 与单帧上限 5/10/20，
保留 0.9/10；独立 NeMo 数值对照最大特征差 0.000947。7 项新 Python 解码/特征测试、10 项帧单位测试、
24 项分句一致性检查、4 组 JS 参数/HTTP/WhisperX 回归通过；帧单位旧私有媒体检查缺夹具跳过。
ESLint 0 error / 17 个既有 warning；Ruff 未运行（本机未安装），未跑全量 JS 或重新打包。
最终 HTTP 回归通过；早轮曾因旧断言、沙箱回环限制和 Windows 临时目录 EBUSY 失败，已分别修正与复测。
仍会漏重叠人声、弱背景声和专名；同一 12 分钟 WhisperX 对照只降低 VAD 阈值反而更差，保留原配置。
以下表格是另一段视频的**历史验证**，其中“当前默认”是当时口径，不覆盖以上 NPU 新默认与其它已保存参数。

**口径**：`How I Saved the World's Largest Minecraft Server.webm` 前 10 分钟；参考文本由
`人工精校的字幕（前两小时）.ass` 还原（去掉颜色标签、按相同文本合并逐词事件）；WER 比较前做
大小写、标点、撇号与数字统一，不比较时间轴。数字只对本机/本段素材有效，换素材必须重跑。

| 引擎/配置 | WER | 说明 |
| --- | ---: | --- |
| Whisper large-v2（无 MDX，无 VAD） | 19.38% | 只有 VAD 时实测；人声分离是分水岭 |
| Whisper large-v2（MDX + VAD 0.05） | 8.70% | 「卡卡」参考设置；VAD 会切掉 31 词 |
| **Whisper large-v2（MDX + 关 VAD）** | **7.74%** | 当前默认；逐词 1740 |
| + 术语表拼写修复 | **7.23%** | 只修专名；不动时间轴 |
| Whisper 后接语义分句（完整初稿） | 8.36% | 分句会重拼词/标点，口径与原始转写略有差异 |
| Parakeet TDT 0.6B v2（greedy） | 11.02% | 原默认 |
| + `blank_penalty=0.5` | 10.68% | 减少漏短词；0.7 为 10.62，取 0.5 更稳 |
| + 术语表拼写修复 | **10.34%** | 当前默认 |
| Parakeet NPU（滑窗，携带 LSTM 状态） | 27.06% | 成片漏词 |
| Parakeet NPU（每窗口重置状态） | **22.99%** | 当前默认；重叠 400 帧无进一步收益 |
| Parakeet NPU（dual 固定 15s 分片） | 19.66% | `asr_dual.py --ratio 0:1`，分片边界仍丢词 |

**结论（必须如实记录）**：本段素材上 **Whisper large-v2 仍比 Parakeet 准**。参考 ASS 本身由
WhisperX（Whisper large-v2 + 对齐）+ 人工修正生成，Whisper 在专名/上下文上有先天优势；Parakeet
的强项是速度（10 分钟约 33 秒 vs Whisper 约 2 分钟）与不需要 MDX。**没有**把「Parakeet 准确率
高于 Whisper」写成结论，也没有用双引擎拼接去伪造这个数字：Parakeet+Whisper 交叉校验实测
8.08%~9.2%，反而比 Whisper 单引擎差，所以未启用。

**Whisper large-v2 的实现约定**：
- 运行时 `Faster-Whisper-XXL`（`asr/faster-whisper-xxl/`，约 4.4GB 解压 / 1.4GB 下载，服务端按需
  下载并用 `editor/scripts/7z.exe` 解包）；模型 `Systran/faster-whisper-large-v2` 放
  `asr/models/faster-whisper-large-v2`（CTranslate2，3.09GB），XXL 用
  `--model large-v2 --model_dir <父目录>` 加载。
- 默认参数：`--ff_mdx_kim2`（r245.3+ 自动换 `--ff_vocal_extract mdx_kim2`）、`--vad_filter False`、
  `--word_timestamps True`、`--language en`、**不给 `--initial_prompt`**。实测把专名表当 prompt 会
  让 1740 词的转写塌到 1528 词、WER 17.34%，专名改由识别后的术语表修复处理。
- 输出 JSON → `{segments:[{start,end,text,words,confidence}]}`，与 `asr.py` 同构，
  后面复用同一套 reseg / 置信度 / ASS 生成。

**模型参数设置（Whisper 等）**：设置 → 语音识别 → 模型行上的「参数」打开独立模态面板，
  显示每个字段的**当前值**与**默认值**，支持保存和「恢复默认」。参数存在 `asr/settings.json`
  的 `modelParams[modelId]`，不写进项目；新建初稿、长音频分片和选区重新识别都读当前值。
  - Faster-Whisper-XXL：识别语言、VAD 开关 / 阈值 / 方法（pyannote v3、Silero v3–v5、WebRTC）、
    MDX 人声分离、逐词时间戳、识别提示词。
  - CrispASR/Parakeet（Vulkan）：CPU 线程数、词时间戳阈值。
  - Qwen3-ASR：分块长度（默认 150s，30–240）、ASR 最大生成 token（默认 4096，1024–8192）。
  - Parakeet NPU：blank 惩罚、单帧 token 上限、特征归一化范围；稳定性重跑遍数仍由置信度档位统一控制，
    线程数仍由 OpenVINO 自管。已实际暴露的三个参数均传给 worker。
  - **已停用**：whisper.cpp、Parakeet CUDA（sherpa-onnx）、VibeVoice 的 schema 保留在
    `editor/asr-params.js` 作为回滚参考，但模型条目已注释，`GET/POST /api/asr/params` 对它们返回 400。
  - schema / 默认值 / 范围校验集中在 `editor/asr-params.js`（支持 `multipleOf` 吸附）；
    `GET/POST /api/asr/params` 读写。参数面板使用独立模态而不是行内展开，因为下载轮询每秒重建
    模型列表，行内输入会丢焦点。
  - 参数在命令行只由 `asrEngineArgs` / `asrArgsFor` 落一次，初稿、分片、选区重新识别、
    全模型速度测试共用；常驻识别服务把线程数与 blank 惩罚计入 worker 键，改参数会另起进程，
    不会静默沿用旧设置。
  - 默认值保持现有实测口径：VAD 默认关（避免漏掉轻词）、MDX 开、逐词开、Whisper 提示词默认空。

**全模型速度测试**：设置 → 硬件与运行环境 →「全模型速度」（双引擎页签已于 2026-10-21 停用）。
  - 从 `/api/asr/status` 读取 `ready` 的本地模型（排除云端与退役引擎），勾选后逐个测试；
    默认勾选当前 `usable` 的模型，可刷新、全选、清空。当前只有 Faster-Whisper、Parakeet Vulkan、
    Parakeet NPU 三类本地模型。
  - 测试音频可复用项目 `audio.wav`（自动查找）或手动选择；截取开头 5–600 秒，
    每个模型串行跑一次，避免多模型同时抢 GPU。
  - 结果表列出模型、**识别耗时 / 后处理耗时 / 总耗时 / 倍率 / 平均置信度**：倍率 = 音频秒数 /
    实际总耗时（识别 + 已开启的后处理，含模型加载），按实际倍率从高到低排列；失败模型单列错误原因。
  - `details:true` 时结果额外返回每个模型的识别文本（横评脚本据此算 WER）；普通 UI 不传，避免状态膨胀。
  - **测试条件**（与创建稿件页对齐）：逐词、置信度（完整 / 快速 / 关闭）、分角色识别、说话人区分 +
    说话人数。逐词只对可关闭词时间戳的引擎生效（Faster-Whisper-XXL）；置信度「完整」会给
    Parakeet NPU 加 2 遍稳定性重跑；分角色识别以说话人区分为前提（勾选分角色会自动勾上说话人）。
  - 后处理与模型无关：同一段音频只测一次，时间加到每个模型的 `postSec`/`totalSec`。
    说话人分离用 `diarize.py` 实测；分角色识别用第一份成功结果跑与创建流程相同的两步 LLM
    （会调用用户已配置的 LLM，可能产生费用；未配置/已关闭时跳过并在结果下方说明）。
  - `POST /api/asr/bench/start`、`GET /api/asr/bench/state`、`POST /api/asr/bench/cancel`
    使用独立模块状态；`conditions` 随状态返回，刷新页面可恢复。
  - 支持引擎：OpenVINO NPU、Faster-Whisper-XXL、CrispASR、Qwen3-ASR + 对齐。已停用的 sherpa-onnx /
    whisper.cpp / NeMo / VibeVoice / dual 即使被旧前端点名，也会被 `RETIRED_ENGINES` 和
    `benchSupported` 拒绝。
  - **测试工作目录固定为 `projects/.bench/run-*`**，测完删除；**不能放 `%TEMP%`**：
    Faster-Whisper-XXL 的 PyInstaller 子进程写 `%TEMP%` 下的 `input.json` 会报
    `PermissionError: [Errno 13]`（同一段音频只换输出目录即可复现；写项目目录正常，见
    `runFasterWhisper` 的 `outRoot` 约定）。`.bench` 以点开头，`validId` 不接受，不会被当成项目。
  - 失败行只保留 Faster-Whisper 运行时的应用内修复入口；VibeVoice 修复入口已随模型停用。
  - 倍率只代表本机这次测得的吞吐，不代表准确率；不同模型适合的素材不同。

**运行时修复（历史：VibeVoice / Faster-Whisper；VibeVoice 已停用）**：
  - 以下 VibeVoice 记录只作历史参考；模型与运行时安装接口已于 2026-10-21 停用。
  - VibeVoice 的 `bitsandbytes` 单独补装（`bitsandbytes==0.50.2`），与
    `transformers==5.17.0` / `accelerate` / `soundfile` / `soxr` 分两段执行：镜像源缺 wheel 时
    用 `--extra-index-url https://pypi.org/simple` 兜底；bitsandbytes 失败会明确报错，
    其它依赖已装好，下次只需补缺的那一段。
  - 模型行在「运行时只装了一部分」时把按钮显示为「修复运行时」；已满足的包 pip 会跳过，
    不会重下 2.2GB。安装结束仍以 `probeVibeVoice(true)` 的真实 CUDA/NF4 预检为准。

**音频预处理约定**：新项目 ASR 默认用原声 `mode='raw'`。项目里原本默认 `afftdn` 降噪，实测
Whisper large-v2 的 WER 8.70% → 11.02%、Parakeet 11.02% → 11.19%；降噪版仍保留给「降噪模式播放」
和用户显式「重新生成音频」。

## 8. 下载内核（`asr/fetch/`）

给「下载初稿流水线」用的 bilibili / YouTube 下载内核：粘贴链接 → 下载进项目目录 → 接着跑初稿。
`yt_format.py` / `bili_format.py` / `priority.py` 提供画质档位表与选择器构造（纯标准库），`selector.py`
把界面档位翻成 yt-dlp `-f`（bilibili 默认 1080P 优先、只降不升，YouTube 保留通用兜底），`ytdlp.py` 从
PyPI 自举官方 wheel 到 `asr/ytdlp/`（不入库/不进安装包），`bilibili.py` 只留 URL 判定与 Cookie 解析，
`fetch_cli.py` 走"解析 → 下载 → 元数据 → 逐行 JSON 进度"协议。登录态只复制 `SESSDATA` 值，Cookie 落
项目目录 `_bili_cookies.txt`，桌面设置里密文保存（Windows DPAPI / 其他平台 AES-GCM），绝不写日志；
元数据写 `source.json` 供 LLM 分角色推断阵容。验证见 `tests/fetch-format-test.py`，`--simulate` 只解析不下载。

Python CLI 的 YouTube 判站同样按 HTTP(S) hostname 精确匹配，保留 youtube.com / youtu.be /
youtube-nocookie.com 及其子域，不接受查询参数或 userinfo 中的伪装域名。自举 wheel 只提取
yt_dlp 与 dist-info 的合法相对路径，拒绝根路径、盘符/ADS 和穿越，按校验后的路径段构造目标；
`tests/fetch-boundary-test.py` 覆盖正常布局、恶意归档与无网络的 CLI 拒绝路径。

**YouTube 的 JavaScript 运行时（2026-10-26 修）**：新版 yt-dlp 解析 YouTube 需要一个 JS 运行时
（nsig/挑战脚本），默认只启用 Deno；没有时它退回兼容客户端并打一条英文 WARNING
（`No supported JavaScript runtime could be found...`），用户会当成故障。`fetch_cli.py` 现在
`find_js_runtimes()` 按优先级探测 Deno / Node.js / QuickJS / Bun：显式环境变量
`SUBFABRIC_JS_RUNTIME`（`node:<path>`、单路径或分号分隔）→ `SUBFABRIC_NODE_PATH` →
`PATH` 上的 `deno` / `node` / `bun` / `qjs`，去重后以 `js_runtimes = {name: {path}}` 传给
yt-dlp（2026.08 与 2026.10 的 Python API 都已核对同为此格式），并在日志写中文的
「JS 运行时: node 24.x（YouTube 完整格式解析已启用）」。都没有时写中文说明而不是让英文警告
冒充错误；YouTube 仍可下载，只是个别高清格式可能缺失。源码与 Electron 的真实 Node 后端中，
`server.js` 的 `pySpawnEnv()` 会把 `process.execPath`（basename 是 `node` / `node.exe`）作为
`SUBFABRIC_NODE_PATH` 传下去；旧 SEA 安装版（`SubFabric.exe`）不能当 node 用，仍靠 PATH 探测。

## 9. 工作约定与红线

- **读数规则**：新任务或上下文压缩后恢复，先读本文件与被引用的代码，再看 `AGENTS.md`；按当前任务读完整
  需求/计划/相关设计与代码，首次建立认识、后续只核对变化，不遍历模型、运行时、依赖、构建产物或无关历史。
- **状态用词**：`未开始` / `进行中` / `已实现但未验证` / `已完成且已验证`；GitHub 保存用词：
  `尚未提交 GitHub` / `云端提交成功且已核对` / `提交失败或受到阻塞`。测试失败、未运行与跳过必须写明；
  历史验证与本次验证分开；提交成功不能代替功能验收。
- **文档职责**：本文件承担结构、流程、约定与设计结论；`AGENTS.md` 承担长期工作规则；`README.md` 面向
  用户。结构、职责、接口或数据流变化要同步更新本文件 §2–§4。文档与代码冲突时先核实并以代码为准。
- **代码红线**：不引入前端构建步骤或后端 npm 依赖；Electron / electron-builder 仅允许在 `desktop/`
  独立子包，根目录不得建 `package.json` 或改变 Node 22 同步 `require(esm)` / 原生 ESM 模块边界。
  不把 `server.js` 拆成多文件；跨请求状态不得放进路由段函数体；新增后台任务必须有超时/看门狗与异常收尾；
  新增用户可见文案进 `editor/lang/zh-CN.json`（键=原文）。SEA 脚本保留为旧链路，当前安装主链路是 NSIS。
- **桌面安全与资产**：保持 sandbox/contextIsolation 开启、nodeIntegration 关闭、无 preload；
  Studio 只允许同源导航，新窗口 deny，http(s) 外链先确认。bilibili 登录窗口使用 §3 的独立会话与域名限制。
  只校验并同步白名单代码/vendor，设置、项目、视频、模型与
  已下载运行时不随包复制或删除；旧版状态仅按 §3–§4 的既有流程只补缺继承，保留来源，不扩大迁移范围。关闭先冻结编辑再 flushSave，
  保存失败默认保持编辑、丢弃须明确确认；quit / IPC 断线仅回收自有进程且必须有超时。
- **敏感值**：桌面统一走 `editor/secret-store.js`。Windows 的 DPAPI 不可用时拒绝写入新凭据。其他平台使用独立随机密钥和 AES-GCM。
  Android 走 `LlmStore` 的 Android Keystore AES-GCM，不进命令行参数、不进日志、
  不回传前端；临时明文文件用完即删。文档中不写凭据、隐私或无必要本机绝对路径。
- **不提交用户数据与大文件**：`projects/`、`asr/settings.json`、`asr/models/`、`asr/runtime-python/`、
  `editor/vendor/` 等已被 `.gitignore` 排除。
- **保留用户资产**：保留所有原文件、已有修改、项目数据与历史快照，不清理运行环境；验收不得改写真实
  用户稿件。只改源码仓库，安装版另做带备份与回滚的局部合并，不整体覆盖安装目录。

## 10. GitHub 云端里程碑

- 目标仓库固定为 `EndiVee233/SubFabric`；本地 `origin` 的 fork 不改变该目标。只用已有 GitHub 连接器、
  GitHub API 或已认证的 `gh api` 写入：**不初始化仓库，不本地暂存、提交或推送**。按项目分支约定；
  没有约定时读取仓库默认分支（不假定叫 main/master）。
- 并发校验：优先多文件原子接口 + 预期 HEAD，例如 GraphQL `createCommitOnBranch.expectedHeadOid`；
  用 REST Git Data API 时必须保留 base tree、显式父提交、非强制更新。远程前进或内容冲突时重读核对，
  无法安全分离的文件暂缓并记录；不用整个本地目录覆盖远程，不把本地缺失当远程删除。
- 提交门槛：记录相关文件基线与远程 HEAD → 审阅实际差异并分离用户已有修改 → 执行阶段相关验证 →
  更新状态记录 → 重读远程 HEAD 与相关文件、比较基线与并发变化 → 确认只纳入归属本任务的改动 → 提交。
  相关代码、测试与文档尽量一次原子提交；不为刷新日期、自填 SHA 或无实质变化制造提交。
- 提交前排查敏感信息、隐私、无关修改、运行时与大文件，不输出敏感值；发现问题暂停受影响内容。
  不强制更新引用、不改写历史、不删分支/标签、不绕过保护或检查；不创建其他仓库/Release、不改可见性、
  不擅自合并其他分支。
- 用户明确要求 PR 时，才在已有且有写权限的 fork 里从最新上游基线开独立分支、经云端 API 提交并向指定
  上游发起 PR，不改 fork 默认分支、不夹带其他提交、不自动合并；fork 保存、PR 创建、上游合并分别核对。
- 提交后核对目标仓库与分支确含该提交、实际文件内容与范围一致、范围外内容未变；部分成功逐项核对、
  不盲目重试。无认证或写权限时记录具体阻塞、未提交内容与恢复入口，继续可做的工作；不切换成本地提交
  推送，不要求用户粘贴密码/令牌/私钥。不创建、修改、启用或信任任何 Hook。

### 高级导出（按说话人筛选）

「顶栏导出字幕 ▾ → 按角色筛选…」打开弹窗，列出当前 ASS 稿件的全部角色（含「未标注角色」），
**默认全选**，可用「全选 / 全不选」。导出时只写入勾选角色的字幕行，例如取消「译者注」
后，导出文件里不再出现该角色的任何台词。可选格式：原始字幕（保留逐词）、干净 ASS、
仅中文、仅英文、逐词 JSON。**逐词切片导出（2026-10-28 修）**：颜色逐词形态下一句由多条
事件组成，原始/仅中文/仅英文导出必须把 `sent.events` 全部写回（各自 start/end），只取
`events[0]` 会表现成“每句只有第一个词亮且一直亮”。`karaoke.js` 的 `sentenceSpeakerNames()` /
`filterSentencesBySpeakers()` 是唯一判定口径：说话人取行首 `[角色]` 文本标签，缺失时退回
ASS Name 栏；一句有多个说话人时必须全部勾选才保留。`main.js` 的 `buildSpeakerAss()`
保留原 ASS 头/样式，仅按选中句子重建 Dialogue 行，因此不会把未选角色的行带出去。

## 11. 视频导出（硬字幕 / 生肉 / 字幕）

编辑器「顶栏导出字幕 ▾ → 导出视频…」打开导出对话框：选一个导出目录，勾选要产出的内容（可多选同时导出）。

| 选项 | 产出 | 说明 |
| --- | --- | --- |
| 双语言硬字幕视频 | `<稿件名>_双语.mp4/.mkv` | 把字幕**永久烧进画面**，逐词高亮、角色色、微光/淡入全部按稿件的 ASS 样式渲染 |
| 生肉（原视频） | `<稿件名>_生肉<原扩展名>` | 复制原片。链接下载的视频本就在项目目录里，复制一份到目标目录 |
| 字幕文件 | `<稿件名>_字幕.ass` | 当前稿件的 ASS（含你在设置里调好的样式与已启用的特效） |

### 双屏 HDR 监看

- Windows 10 和 Material You 主题下，HDR 工作区从页面继承深浅色和强调色，覆盖调色曲线、输出选择、预设与编码弹窗。监听根元素和 body 的设计、明暗和色板变化并重绘曲线，退出时解除监听。视频画布与波形图保持深色监看底，主题不参与像素计算。

- 内屏「B站 SDR 模拟」参考一条 1000 nit 游戏投稿的近中性灰样本。PQ 解码后将线性 RGB 转到 BT.709 原色，逐通道按灰阶插值，646 nit 以上外推。可再选左右对比，点 SDR 映射恢复通用曲线。模拟不改外屏、波形、伪色或导出。该近似不能预测其他投稿的转码策略。
- 「B站」调试页的亮度补偿默认关闭。开启后预览和正式 HDR 导出共用 hdr-curve.js 的两套 LUT，在黑位以上按 2、38、203 nit 分区，在对数亮度域插值，按 0.76 灰阶比例和 2.4 伽马估算补偿。峰值保护开启时柔和过渡，关闭时硬限幅。字幕保护默认开启，关闭后调整普通 ASS 字幕参考亮度，英文逐词高亮仍锁定峰值。旧版 38 项预设缺少整个补偿组时补默认值，新版保存 45 项。

- HDR 预设菜单在工作区 Shadow DOM 中继承主题包色板及 Material / UWP 轮廓。内置项只读，个人项以 `sf.hdr.presets.v1` 保存于当前本地存储，普通导出面板共享。编辑将当前参数写回选中的个人项；删除保留当前参数为自定义。单项交换格式 `subfabric-hdr-preset-v1` 仅含格式、名称及完整 HDR 参数，导入限制 64 KiB，按服务端参数定义校验后另存。

- HDR 工作区打开时，编辑器让出空格键。空格切换预览播放并同步外屏，按住不重复触发。文本、数字、下拉、复选框和编码弹窗保留原生按键行为。

- 预览与 SDR/HDR 压制共用临时 ASS。为避免 Windows DirectWrite 将「霞鶩文楷 Medium」回退到 Arial，样式和行内字体标签中的繁体族名转为 LXGW WenKai，保留字重。原稿、可见台词与其他字体不变。

- Windows 桌面版用 QueryDisplayConfig 获取屏幕坐标、位深、HDR 支持和活动模式。进入工作区和打开期间每 15 秒刷新，显示器事件触发重新枚举。只读检测，不修改 Windows 开关。检测不可用时以预览窗口 dynamic-range 查询辅助判断。
- 工作区用现有的独立沙箱预览窗口，将经过上变换和可选字幕合成的 VP9 Profile 2 片段经 BroadcastChannel 交给外屏 video 元素。外屏活动 HDR 时直接解码 BT.2020 PQ，未开启或解码失败回落至 SDR 位图。Esc、拔屏或离开工作区回收窗口。普通编辑器双屏仍走原位图路径。
- 预览为 3 秒循环、15 fps、长边至多 1280 像素，需 FFmpeg 的 libvpx-vp9。监看采样在预览编码前获取，长边至多 576 像素。按 PQ 反函数与 BT.2020 线性亮度分量计算 nit，波形纵轴上限为目标峰值。SDR 映射将参考白设为线性显示白的 75%，高光平滑压缩。伪色分界为 10、100、203、400、600、1000 nit。局部采样、缩放和片段场景历史可能与整片输出不同。无法据此测量设备实际背光亮度。
- 验证入口包括 `tests/hdr-monitor-test.mjs`、`tests/export-video-test.mjs` 和 `tests/display-layout-test.mjs`。真机另核对外屏全屏归属、PQ 解码标记、回落与关闭恢复。

### SDR 逆色调映射

- `aiEngine` 默认 0 沿用传统曲线。1 在 CPU 上用固定 AGCM 生成 65³ LUT，2 逐帧运行 AGCM，3 逐帧运行 AGCM + LE。两种动态模式预览长边最多 768 像素，正式输出按源平均帧率转恒帧率，生肉与熟肉分别推理。AI 输出为 BT.2020 PQ，避免重复上变换。未接入独立高光重建阶段。
- `aiDevice` 依次为自动、Intel GPU、CPU、Intel NPU（实验）、NVIDIA CUDA（4）。OpenVINO 自动选择 Intel GPU 或 CPU。默认解释器为 `asr/runtime-whisper-npu/python.exe`，需 OpenVINO 与 NumPy，可用 `SUBFABRIC_HDR_PYTHON` 指定解释器。
- CUDA 使用 `asr/runtime-python/python.exe` 的 NumPy、OpenVINO 和 torch/lib 中的 CUDA 12、cuDNN 9。用该解释器执行 `-m pip install --target asr/runtime-hdr-cuda --no-deps onnxruntime-gpu==1.22.0`（项目根目录）。自带 GPU 版 ONNX Runtime 的解释器可由 `SUBFABRIC_HDR_CUDA_PYTHON` 指定，自动回退还需 OpenVINO。模型仍按 FP32 输入，视频帧经过系统内存。快速 LUT 仍只在 CPU 上生成一次。标准 CUDA 按需扩展显存池，可用 `SUBFABRIC_HDR_CUDA_ARENA_MIB` 限制 ORT 显存池大小（正整数 MiB，不包含其他 GPU 分配）。
- `aiStrategy` 仅在引擎 2/3、设备 4 生效。0 保留标准推理。1 整帧分析后分条执行 FP16 映射。2 逐帧分析并生成 65³ LUT，3 尺寸允许时先将分析图宽高各缩小至 1/4，可能影响高光和帧间稳定性。两种 LUT 均在原分辨率做四面体插值，Windows 优先使用 PyTorch 随附 NVRTC，编译不可用时回退 Torch 插值。联合增强使用自身权重，FP16 局部增强每侧多算 120 行再裁边。所有策略保留 FFmpeg 管道、限峰、补偿和字幕流程。
- 策略 1–3 使用 CUDA 版 PyTorch、NumPy 与 ONNX。可用同一 CUDA 解释器执行 `-m pip install --target asr/runtime-hdr-cuda --no-deps onnx==1.18.0 protobuf==5.29.5 ml_dtypes==0.5.1`，解释器需有 typing_extensions。可选包不随安装器分发。上述策略已实现但未验证，独立实验吞吐不代表导出速度。
- 从 [HWEnc-onnx-models 20261031](https://github.com/rigaya/HWEnc-onnx-models/releases/tag/20261031) 的主包将 hdrtvnetpp 目录及许可放到 `asr/models/hdrtvnetpp`，也可通过 `SUBFABRIC_HDR_MODELS` 指定目录。加载前按文件校验 SHA-256。权重与运行时不随源码分发。旧 38 项和 45 项预设自动补默认值。测试见 `tests/hdrtvnet-test.mjs`。

- 新增 `_HDR生肉` 和 `_HDR熟肉` 两种独立成片，原片复制和原稿导出保留原有行为。POST 的 `hdr` 参数按服务端定义检查类型和范围，缺项使用自然预设。H.264 选择仅对 HDR 输出自动改用 HEVC Main10，AV1 走 10bit。
- 面向偶数宽高的 SDR 视频，缺少色彩信息时按 BT.709 有限范围处理。按显示端 gamma 2.4 线性化、转换到 BT.2020，使用自定义高光曲线和 33³ LUT 输出 PQ。拒绝 PQ、HLG 和 BT.2020 源。未生成母版显示或 MaxCLL/MaxFALL 静态元数据。
- 自适应、大片亮区或静态界面保护会先按 6 fps 采样 64×36 灰度，分析百分位、镜头差和静态高对比边缘。每小时增益遮罩约 48 MiB，任务结束清除。静态界面仅作估计。关闭三项可免预扫描。保真预设关闭画面高光扩展，字幕峰值仍独立生效。
- 先映射视频再烧录临时字幕。英文 ASS 的卡拉 OK 主色与带颜色复位的逐词片段按设定峰值归一，未唱色和普通中英文另设，保留透明度和时轴。彩色字按线性亮度计算，极端颜色可能降饱和。字缘、淡入和有损编码会影响实测值。
- CPU 负责滤镜，优先使用 GPU 编码。HDR 必须通过 10bit、BT.2020 非恒定亮度矩阵、PQ 与有限范围自检。测试入口为 `tests/hdr-export-test.mjs` 和 `tests/export-video-test.mjs`，后者在具备滤镜和 HEVC 时检查双输出及 PQ 码值。

### 关键约定

- **样式默认继承稿件**：压制不重新生成样式，而是直接烧稿件字幕。用户调过的字体/字号/颜色/逐词高亮色
  全在那份 ASS 里，所以对话框只问"怎么编码"，不问"长什么样"。
- **双语排列与特效**：`prepareAssPresentation` 先按句重排重叠区间的 ASS Dialogue，再应用稿件特效，
  由编辑器预览、字幕文件和硬字幕导出共用。视频导出通过 `subtitleText` 传入处理结果。
  服务端回退到磁盘 ASS/SSA 时复用 `prepareAssPresentation` 的重叠排版，有变化就暂存为任务文件，保留原稿内容。
- **不改写用户稿件**：内联正文落到临时目录；生肉是复制；只有显式勾选 `overwrite` 才覆盖同名产出。
- 同名文件默认拒绝覆盖并给出明确原因，避免误删。
- **大字幕正文**：`subtitleText` 可能到几百 KB 甚至几 MB，导出路由单独放宽到 **32MB**；其它 API 仍保持
  64KB 上限。压缩失败和取消都会删除写了一半的成片/生肉，不让半成品冒充成功。
- **检测与结果**：打开对话框时先禁用「开始导出」并显示“正在检测本机的编码器…”，探测完成后才允许；
  完成后在对话框里列出产出文件名与完整路径。`ffmpeg` 从缺失恢复后，加速下拉会重新启用。

### 实现位置

- `editor/hardsub.js`（后端 CJS）：硬件编码探测与回退、垫背事件注入、滤镜链、进度解析、成片自检。
  逻辑取自同作者的 [hardsub-py](https://github.com/EndiVee233/hardsub-py)，内嵌后用户不用再装那个 CLI。
- `editor/ffmpeg-tool.js`（后端 CJS）：ffmpeg/ffprobe 定位与按需自动下载（见下节）。
- `editor/server.js`：`/api/projects/:id/export-video` 及其 `capabilities` / `status` / `cancel` 子路由。
- `editor/js/export-video.js`（前端 ESM）：对话框 DOM、目录选择、进度轮询、能力展示。

### 加速方案：GPU 优先

**用户明确要求的口径：压制首先选用 GPU，而不是 CPU。** 优先级 NVIDIA → AMD → Intel → CPU。

- **必须按"厂商 × 编码格式"逐项判断，不能只看厂商**。实测 RX550：`h264_amf` / `hevc_amf` 能跑，
  但 `av1_amf` 不行。若只记"AMD 可用"就去配 `av1_amf`，会白跑一次试压再掉回 CPU，而别的厂商
  （如 Intel QSV）本来就能压 AV1。所以 `probe()` 把每个组合的真实结果都记下来，`pickAccel()` 按需查。
- 用户显式指定了某个 GPU 但它压不了当前格式时，**先降到其它 GPU**，最后才落 CPU，并在进度提示里说明。
- 环境变量 `FFMPEG_PATH` / `FFPROBE_PATH` 永远优先，自动下载绝不覆盖用户显式指定的路径。

### ffmpeg 的获取（前置依赖）

ffmpeg 是波形、抽音频与视频压制的前提。定位顺序（`editor/ffmpeg-tool.js`）：

1. 环境变量 `FFMPEG_PATH` / `FFPROBE_PATH`
2. 程序自带副本 `tools/ffmpeg/bin/`（自动下载的落点，已在 `.gitignore`）
3. 常见安装路径
4. `PATH`

都找不到时，在「设置 → 语音识别 → 前置」里点「下载」即可自动获取一份到 `tools/ffmpeg/`，
**不动系统 PATH、不需要管理员权限**；装完立刻生效（`FFMPEG`/`FFPROBE` 是 `let` + `refreshFfmpegBinaries()`，
不是启动时固定的 `const`）。

- 下载源 **GitHub 优先**（`GyanD/codexffmpeg` 的 essentials 构建，实测约 800KB/s），
  release API 与资产 URL 失败时经 `gh-proxy.com` / `gh.con.sh` 镜像重试，最后 gyan.dev 兜底
  （同一台机器实测只有约 64KB/s，109MB 要 29 分钟）。
- 每条源先试 Node `fetch`，失败再试 PowerShell `Invoke-WebRequest`：有些机器缺中间证书，
  Node 会报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`，而 Windows 证书库是好的。
- 解包用系统自带 `tar`（Windows 10 1803+ 的 bsdtar 能直接解 zip），不额外依赖 7zip。
- **ffmpeg 不可用时不能显示成"没有硬件编码，将用 CPU"** —— 那会让人以为只是慢，实际必然失败。
  `checkTools()` 把"根本跑不起来"与"能用但只有 CPU"分开；导出接口会在接活之前就明确拒绝并给出安装指引。

### 四个必须保留的实现要点

1. **垫背事件**：ffmpeg/libass 在事件数多（实测 ≥100）时会吞掉 `[Events]` 首条字幕。解法是在 `Format:`
   之后插一条"空文本 + 10ms"的事件，被吞的是它。加 `Collisions`、删 `WrapStyle`、把首条时间改成 0 都无效。
2. **硬件链路必须先试跑**：硬件编码常常"能列出编码器但跑不动"。正式压之前用真实视频试跑 0.5 秒整条链路，
   失败就自动回退 CPU，并把原因写进进度提示。
3. **Windows 路径进 `-vf` 的转义**：必须同时满足"反斜杠转正斜杠 + 盘符冒号转义 + 整段单引号"
   （`subtitles='D\:/x/y.ass'`），少一条就报 `Unable to parse "original_size"`。三种写法都实测过。
4. **CPU 路径不能带 `hwdownload`**；`libsvtav1` 的 preset 必须是数字（写 `medium` 直接失败）。

### 验证

- `tests/export-video-test.mjs`（9 组断言，真实 ffmpeg，无 ffmpeg 时记部分执行）：能力探测、参数校验、
  三种内容并存、生肉逐字节等于原片、字幕与稿件一致、成片时长/分辨率/音轨自检、
  **首条字幕在 120 条事件时仍入画**、同名不覆盖与 `overwrite`、前端正文优先且不改写稿件。
- `tests/hardsub-accel-test.mjs`（30 项，纯逻辑）：GPU 优先、按编码格式逐项判断、显式指定不可用时的降级、
  工具不可用时不假装能压、垫背事件不变量、路径转义、ffmpeg 定位与 `checkTools`。

## 12. 原始原型

`prototypes/` 下共 9 个原型目录（含下方早期三项及 `material-you-shapes/`、`uwp-controls/`、`uwp-page-motion/`、`uwp-tiles/`、`welcome-flow/`、`wide-desktop/`，后两项详见 §4），均为无依赖、无构建的静态原型，可直接用 `file://` 打开，**与生产 `editor/` 隔离**：

- `prototypes/adaptive-selection/`：把「边框随背景取色」落到设置页与字幕栏各类可选表面，含取样窗口与
  描边映射曲线（S ↑ → kSat ↓ / kBri ↑）；生产接入时需把 `--wp` 换成真实背景层。
- `prototypes/cue-card-redesign/`：字幕卡「Quiet Card」视觉原型，内容优先的单容器卡片、三级层级、
  状态按需出现、操作渐进披露、角色名从正文提升为元信息。
- `prototypes/subtitle-editor/`：只替换右侧字幕卡（样式常驻、时间轴块背景降饱和）的编辑器原型；
  上一版整页暗色重设计归档为 `redesign-full-dark.html`。

## 13. 历史文档索引

旧文档正文已归并，历史内容可在 git 历史中找回；仓库仍保留的旧地图/状态文件只作历史入口，不更新现行约定。

| 原文件 | 内容 | 现状 |
| --- | --- | --- |
| `PROJECT_MAP.md` | 目录地图、后端/前端结构、核心数据流、开发约定、测试地图 | 已并入本文 §2–§6、§9；原路径保留历史提示 |
| `README-DEV.md` | 环境、测试、启动与构建、仓库写入 | 已并入本文 §1、§5、§6、§10 |
| `docs/STATUS.md` | 旧逐条任务状态流水账 | 已压缩进下文「最近状态」；远端恢复的原路径保留历史提示 |
| `docs/STATUS-before-maintenance-20261015.md` | 维护前状态快照 | 已被 STATUS 取代，仅历史存档 |
| `docs/CONTINUITY.md` | 连续性要求与验收门槛 | 已并入本文 §9、§10 |
| `docs/MAINTENANCE.md` | 全项目测试与维护命令 | 已并入本文 §5 |
| `docs/UI_INTEGRATION.md` | 新 UI 生产接线的逐日施工记录（约 42KB） | 已并入本文 §4；施工细节仅历史存档 |
| `docs/UI_REDESIGN.md` | 独立 UI 原型的信息架构与验收 | 已被实装取代，仅历史存档 |
| `docs/THEME_PACKS.md` | 主题包 JSON 格式与校验规则 | 已并入本文 §4 |
| `docs/KARAOKE_DESIGN.md` | `\k` 逐词字幕完整设计 | 已并入本文 §7 |
| `docs/KARAOKE_REFS.md` | `\k` 开源项目调研与许可证核验 | 调研已完成，结论已吸收，仅历史存档 |
| `docs/双引擎实测结论.md` | NPU+GPU 实测；2026-10-08 旧结论 + 2026-10-11 反转 | 旧结论已作废，最终结论见本文 §7 |
| `docs/CODE_REVIEW.md` | 第一轮审查（2026-10-04），5 项，全部已修 | 已被后续两轮覆盖，仅历史存档 |
| `docs/CODE_REVIEW_2026-10-10.md` | 第二轮全面审查，10 项高危 | 已在第三轮逐项验收，仅历史存档 |
| `docs/CODE_REVIEW_2026-10-11.md` | 第三/四轮，安全专项与全面清扫 | 已由 REPAIR_15 落实，仅历史存档 |
| `docs/REPAIR_15.md` | 15 项修复需求书 | 已由 `REPAIR_15_RESULTS.md` 交付 |
| `docs/REPAIR_15_RESULTS.md` | 15 项验收记录 | 修复结论仍生效，要点见 §9 |
| `editor/README.md` | 约 150KB 的逐版本 changelog + 发版流程 | 发版流程已并入本文 §6，changelog 仅历史存档 |
| `asr/fetch/README.md` | 下载内核的目录内容、设计要点、验证 | 已并入本文 §8 |
| `prototypes/*/README.md` | 三个原型各自的说明 | 已并入本文 §12 |

[此前的接管记录和阶段验证](https://github.com/EndiVee233/SubFabric/blob/2b83c318d328db853468eeb0f8e6f76c45d65a2e/docs/PROJECT.md#最近状态)保留在对应源码快照中。当前入口见 §1，打包与验证方法见 §6。

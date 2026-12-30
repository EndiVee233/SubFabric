# SubFabric Android Next（Kotlin + Jetpack Compose）

面向字幕组团队（手机 + 平板自适应排版）的原生 Android 重写工程。在验收替代旧版之前，独立存放于 `android-next/`，使用测试包名 `com.subfabric.android.next`，可与旧版 `android/` 并存安装。

## 当前进度（`0.7.0-alpha`）

- ✅ **核心纯逻辑层**（`:core`）：1:1 移植 `HarmonyOS/common/` 全部 6 个模块（`TimeUtil`、`Cue`、`SubtitleIo`、`MelFrontend`、`TdtDecoder`、`Pipeline`）及 `GlossaryHelper`，15/15 JUnit 单测通过（直接复用 `HarmonyOS/common/src/test/golden/`）。
- ✅ **原生自适应 UI**：参考 HarmonyOS `HomeTokens.ets` 双主题，支持手机底部导航 / 平板侧边导航与编辑器左右双栏、Media3 视频播放与双语叠加预览、行内编辑、时间微调、拆分/合并、20 步撤销、查找替换、统一导出弹窗。
- ✅ **大模型翻译与术语表**：Android Keystore AES-256-GCM 加密 Key，OpenAI 兼容 / Anthropic 双协议，术语表重复词条实时标红，批量补翻与单句翻译。
- ✅ **FFmpegKit 视频硬字幕压制**：自动 SHA-256 校验拉取 `ffmpeg-kit-full-8.1.9`，硬件 `h264_mediacodec` 试跑后回退 `libopenh264`，原子写入系统相册 `Movies/SubFabric/`；字幕可一键存至 `Download/SubFabric/`。
- ✅ **GGUF 模型管理**：对齐旧版 `VulkanModels.java` 固定版本与 SHA-256，支持断点续传下载、本地 SAF 导入、校验与删除。
- ✅ **Vulkan 本地语音识别桥接**：复用 `android/native/bridge.cpp` 编译的 `libsubfabric_asr.so`（`x86_64` + `arm64-v8a`），FFmpeg 提取 16 kHz PCM + 25s 分窗推理 + 逐词时间戳断句。
- ✅ **视频下载（Bilibili / YouTube）**：自动 SHA-256 校验拉取 Chaquopy + `yt-dlp 2026.10.26` + QuickJS，支持画质、代理、Keystore 加密 Cookie 与 FFmpegKit 混流，完成后自动创建项目。

## 构建说明

需 **JDK 17**、**Gradle 8.14.3**、**Android SDK 35**（以及 NDK `27.0.12077973` / CMake `3.22.1` 用于编译原生 Vulkan 库）：

```powershell
# 1. 可选：编译原生 Vulkan libsubfabric_asr.so 并拷入 jniLibs/
android/build-native.ps1 -Sdk '<Android SDK 路径>' -Abis @('x86_64','arm64-v8a')
# 复制 android/.tools/crisp-vulkan/build-<abi>/libsubfabric_asr.so -> android-next/app/src/main/jniLibs/<abi>/

# 2. 跑核心单测 + 构建 APK（会自动拉取并校验 FFmpegKit AAR 与 Chaquopy/yt-dlp/QuickJS 运行时）
$env:JAVA_HOME = '<JDK 17 路径>'
gradle -p android-next :core:test :app:assembleDebug --no-daemon
```

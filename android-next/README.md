# SubFabric Android Next（Kotlin + Jetpack Compose）

面向字幕组团队（手机 + 平板自适应排版）的原生 Android 重写工程。在验收替代旧版之前，独立存放于 `android-next/`，使用测试包名 `com.subfabric.android.next`，可与旧版 `android/` 并存安装。

## 结构

- `core/`：纯 Kotlin JVM 核心库（零 Android 依赖），从 `HarmonyOS/common/` 1:1 移植的 6 个模块：`TimeUtil`、`Cue`、`SubtitleIo`、`MelFrontend`、`TdtDecoder`、`Pipeline`。单元测试直接复用 `../../HarmonyOS/common/src/test/golden/`。
- `app/`：Kotlin + Jetpack Compose + Material 3 `WindowSizeClass` 应用壳（阶段 2 将对齐 HarmonyOS 页面与交互，并逐步接回旧版 `android/` 的导出、翻译、识别与下载底层服务）。

## 运行核心单元测试

需 **JDK 17** 与 **Gradle 8.14.3**：

```powershell
$env:JAVA_HOME = '<JDK 17 路径>'
gradle -p android-next :core:test --no-daemon
```

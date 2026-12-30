package com.subfabric.android.next.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.CloudDownload
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Palette
import androidx.compose.material.icons.rounded.Subtitles
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.ui.harmony.GlassCard
import com.subfabric.android.next.ui.harmony.GlassPillButton
import com.subfabric.android.next.ui.harmony.HarmonyDims
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.ThemeMode
import com.subfabric.core.subtitle.parseGlossaryWithDuplicates
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

private enum class SettingsCategory(
    val title: String,
    val subtitle: String,
    val icon: ImageVector,
) {
    PERSONAL("个性化", "深浅外观与流光材质", Icons.Rounded.Palette),
    TRANSLATE("翻译与术语", "大模型接口、Keystore 加密与术语表", Icons.Rounded.Translate),
    PREVIEW("字幕预览", "视频叠加字号与双语显示", Icons.Rounded.Subtitles),
    DOWNLOAD("下载与登录", "Bilibili / YouTube 画质与代理", Icons.Rounded.CloudDownload),
    ABOUT("关于", "版本信息与窗口断点", Icons.Rounded.Info),
}

/** 对齐 HarmonyOS SettingsPane.ets：宽屏双栏系统设置 / 手机单列二级钻取。 */
@Composable
fun SettingsScreen(
    state: AppState,
    dims: HarmonyDims,
    windowSizeLabel: String,
    onBarCollapse: (Boolean) -> Unit,
) {
    val c = LocalSfColors
    var selected by remember { mutableStateOf(SettingsCategory.PERSONAL) }
    var mobileDetailOpen by remember { mutableStateOf(false) }

    BackHandler(enabled = !dims.twoPane && mobileDetailOpen) {
        mobileDetailOpen = false
    }

    if (dims.twoPane) {
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = dims.pagePadH, vertical = dims.pagePadTop),
            horizontalArrangement = Arrangement.spacedBy(dims.gap),
        ) {
            // 左栏：一级分类玻璃列表
            Column(
                modifier = Modifier
                    .width(260.dp)
                    .fillMaxHeight(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "设置",
                    color = c.text,
                    fontSize = (dims.titleSp.value + 4f).sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(bottom = 6.dp, start = 4.dp),
                )
                SettingsCategory.entries.forEach { cat ->
                    val active = cat == selected
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .background(if (active) c.accentGlass else c.glassFill.copy(alpha = 0.08f))
                            .clickable { selected = cat }
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(cat.icon, contentDescription = null, tint = if (active) c.primary else c.textDim, modifier = Modifier.size(20.dp))
                        Column(Modifier.weight(1f)) {
                            Text(
                                cat.title,
                                color = if (active) c.primary else c.text,
                                fontSize = dims.bodySp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                            )
                            Text(cat.subtitle, color = c.textFaint, fontSize = dims.miniSp, maxLines = 1)
                        }
                    }
                }
            }

            // 右栏：二级设置内容
            Box(modifier = Modifier.weight(1f).fillMaxHeight()) {
                AnimatedContent(
                    targetState = selected,
                    transitionSpec = { fadeIn() togetherWith fadeOut() },
                    label = "settingsPane",
                ) { cat ->
                    SettingsDetailScroll(
                        category = cat,
                        state = state,
                        dims = dims,
                        windowSizeLabel = windowSizeLabel,
                        onBarCollapse = onBarCollapse,
                    )
                }
            }
        }
    } else {
        AnimatedContent(
            targetState = mobileDetailOpen,
            transitionSpec = { fadeIn() togetherWith fadeOut() },
            label = "mobileSettings",
        ) { inDetail ->
            if (!inDetail) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(
                        start = dims.pagePadH,
                        end = dims.pagePadH,
                        top = dims.pagePadTop,
                        bottom = dims.barBottomSpace,
                    ),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    item {
                        Text(
                            "设置",
                            color = c.text,
                            fontSize = (dims.titleSp.value + 4f).sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(bottom = 4.dp),
                        )
                    }
                    SettingsCategory.entries.forEach { cat ->
                        item(key = cat.name) {
                            GlassCard(
                                radius = dims.radiusCard,
                                padding = 16.dp,
                                onClick = {
                                    selected = cat
                                    mobileDetailOpen = true
                                },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(38.dp)
                                            .clip(RoundedCornerShape(12.dp))
                                            .background(c.accentGlass),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(cat.icon, contentDescription = null, tint = c.primary, modifier = Modifier.size(20.dp))
                                    }
                                    Column(Modifier.weight(1f)) {
                                        Text(cat.title, color = c.text, fontSize = (dims.bodySp.value + 1f).sp, fontWeight = FontWeight.Medium)
                                        Text(cat.subtitle, color = c.textDim, fontSize = dims.labelSp)
                                    }
                                    Icon(Icons.Rounded.ChevronRight, contentDescription = null, tint = c.textFaint)
                                }
                            }
                        }
                    }
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = dims.pagePadH, vertical = dims.pagePadTop),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        IconButton(onClick = { mobileDetailOpen = false }) {
                            Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "返回", tint = c.text)
                        }
                        Text(selected.title, color = c.text, fontSize = dims.titleSp, fontWeight = FontWeight.SemiBold)
                    }
                    SettingsDetailScroll(
                        category = selected,
                        state = state,
                        dims = dims,
                        windowSizeLabel = windowSizeLabel,
                        onBarCollapse = onBarCollapse,
                    )
                }
            }
        }
    }
}

@Composable
private fun SettingsDetailScroll(
    category: SettingsCategory,
    state: AppState,
    dims: HarmonyDims,
    windowSizeLabel: String,
    onBarCollapse: (Boolean) -> Unit,
) {
    val listState = rememberLazyListState()
    val scrollKey by remember {
        derivedStateOf { listState.firstVisibleItemIndex * 10000 + listState.firstVisibleItemScrollOffset }
    }
    LaunchedEffect(listState) {
        var last = scrollKey
        snapshotFlow { scrollKey }.distinctUntilChanged().collect { cur ->
            val delta = cur - last
            last = cur
            when {
                cur <= 12 -> onBarCollapse(false)
                delta > 24 -> onBarCollapse(true)
                delta < -20 -> onBarCollapse(false)
            }
        }
    }

    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(top = 6.dp, bottom = dims.barBottomSpace),
        verticalArrangement = Arrangement.spacedBy(dims.gap),
    ) {
        when (category) {
            SettingsCategory.PERSONAL -> item { PersonalCard(state, dims) }
            SettingsCategory.TRANSLATE -> item { TranslateCard(state, dims) }
            SettingsCategory.PREVIEW -> item { PreviewCard(state, dims) }
            SettingsCategory.DOWNLOAD -> item { DownloadPrefsGlassCard(state, dims) }
            SettingsCategory.ABOUT -> item { AboutGlassCard(dims, windowSizeLabel) }
        }
    }
}

@Composable
private fun PersonalCard(state: AppState, dims: HarmonyDims) {
    val c = LocalSfColors
    GlassCard(radius = dims.radiusCard, padding = dims.cardPad) {
        Text("外观主题", color = c.text, fontSize = (dims.bodySp.value + 2f).sp, fontWeight = FontWeight.Medium)
        Text("与 HarmonyOS 共享同一套 seed #4C8DFF 沉浸流光双主题令牌，切换即刻生效。", color = c.textFaint, fontSize = dims.labelSp)
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ThemeMode.entries.forEach { mode ->
                GlassPillButton(
                    label = mode.label,
                    primary = state.themeMode == mode,
                    onClick = { state.updatePrefs(mode = mode) },
                )
            }
        }
    }
}

@Composable
private fun TranslateCard(state: AppState, dims: HarmonyDims) {
    val c = LocalSfColors
    val scope = rememberCoroutineScope()
    var provider by remember(state.llmConfig) { mutableStateOf(state.llmConfig.provider) }
    var baseUrl by remember(state.llmConfig) { mutableStateOf(state.llmConfig.baseUrl) }
    var model by remember(state.llmConfig) { mutableStateOf(state.llmConfig.model) }
    var apiKeyInput by remember { mutableStateOf("") }
    var glossary by remember(state.llmConfig) { mutableStateOf(state.llmConfig.glossary) }
    var customPrompt by remember(state.llmConfig) { mutableStateOf(state.llmConfig.prompt) }
    var batchSize by remember(state.llmConfig) { mutableStateOf(state.llmConfig.batchSize) }
    var testStatus by remember { mutableStateOf("") }
    var testing by remember { mutableStateOf(false) }

    val glossaryStats = remember(glossary) { parseGlossaryWithDuplicates(glossary) }

    GlassCard(radius = dims.radiusCard, padding = dims.cardPad) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("大模型翻译与术语表", color = c.text, fontSize = (dims.bodySp.value + 2f).sp, fontWeight = FontWeight.Medium)
            Text(
                "API Key 经 Android Keystore AES-256-GCM 加密存放在本机，不会回显明文；公网地址强制 HTTPS。",
                color = c.textFaint,
                fontSize = dims.labelSp,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(selected = provider != "anthropic", onClick = { provider = "openai" }, label = { Text("OpenAI 兼容") })
                FilterChip(selected = provider == "anthropic", onClick = { provider = "anthropic" }, label = { Text("Anthropic") })
            }
            OutlinedTextField(value = baseUrl, onValueChange = { baseUrl = it }, label = { Text("接口地址（Base URL）") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(value = model, onValueChange = { model = it }, label = { Text("模型名称（如 gpt-4o-mini / deepseek-chat）") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(
                value = apiKeyInput,
                onValueChange = { apiKeyInput = it },
                label = { Text(if (state.llmConfig.hasKey) "API Key（已保存，留空不修改）" else "API Key") },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
            )
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("每批翻译行数", color = c.textDim, fontSize = dims.bodySp)
                Text("$batchSize 行", color = c.primary, fontWeight = FontWeight.SemiBold)
            }
            Slider(value = batchSize.toFloat(), onValueChange = { batchSize = it.roundToInt() }, valueRange = 5f..60f)
            OutlinedTextField(
                value = glossary,
                onValueChange = { glossary = it },
                label = { Text("术语表（每行：原文 = 译文）") },
                placeholder = { Text("Enderman = 末影人\nJumperWho => Jumper") },
                minLines = 3,
                maxLines = 8,
                isError = glossaryStats.duplicateLines.isNotEmpty(),
                modifier = Modifier.fillMaxWidth(),
            )
            if (glossaryStats.duplicateLines.isNotEmpty()) {
                Text(
                    "检测到重复词条：第 ${glossaryStats.duplicateLines.sorted().joinToString("、")} 行" +
                        "（完全重复 ${glossaryStats.exactDuplicateCount}，同原文 ${glossaryStats.sourceDuplicateCount}）",
                    color = c.danger,
                    fontSize = dims.labelSp,
                )
            } else if (glossaryStats.terms.isNotEmpty()) {
                Text("已识别 ${glossaryStats.terms.size} 条有效术语", color = c.success, fontSize = dims.labelSp)
            }
            OutlinedTextField(
                value = customPrompt,
                onValueChange = { customPrompt = it },
                label = { Text("补充翻译要求（可选）") },
                minLines = 2,
                maxLines = 5,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                GlassPillButton(
                    label = "保存配置",
                    primary = true,
                    onClick = {
                        state.saveLlmConfig(
                            state.llmConfig.copy(provider = provider, baseUrl = baseUrl, model = model, prompt = customPrompt, glossary = glossary, batchSize = batchSize),
                            newApiKey = apiKeyInput.takeIf { it.isNotBlank() },
                        )
                        apiKeyInput = ""
                    },
                )
                GlassPillButton(
                    label = if (testing) "测试中…" else "测试连接",
                    enabled = !testing,
                    onClick = {
                        state.saveLlmConfig(
                            state.llmConfig.copy(provider = provider, baseUrl = baseUrl, model = model, prompt = customPrompt, glossary = glossary, batchSize = batchSize),
                            newApiKey = apiKeyInput.takeIf { it.isNotBlank() },
                        )
                        apiKeyInput = ""
                        testing = true
                        testStatus = "正在测试连接…"
                        scope.launch {
                            testStatus = state.testLlmConnection()
                            testing = false
                        }
                    },
                )
                if (state.llmConfig.hasKey) {
                    GlassPillButton(
                        label = "清除 Key",
                        danger = true,
                        onClick = {
                            state.saveLlmConfig(state.llmConfig, clearApiKey = true)
                            apiKeyInput = ""
                        },
                    )
                }
            }
            if (testStatus.isNotEmpty()) {
                Text(testStatus, color = if (testStatus.startsWith("连接成功")) c.success else c.textDim, fontSize = dims.labelSp)
            }
        }
    }
}

@Composable
private fun PreviewCard(state: AppState, dims: HarmonyDims) {
    val c = LocalSfColors
    GlassCard(radius = dims.radiusCard, padding = dims.cardPad) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("字幕预览", color = c.text, fontSize = (dims.bodySp.value + 2f).sp, fontWeight = FontWeight.Medium)
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("叠加字号", color = c.textDim, fontSize = dims.bodySp)
                Text("${state.overlayFontSp} sp", color = c.primary, fontWeight = FontWeight.SemiBold)
            }
            Slider(value = state.overlayFontSp.toFloat(), onValueChange = { state.updatePrefs(fontSp = it.roundToInt()) }, valueRange = 12f..28f)
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("叠加显示原文", color = c.text, fontSize = dims.bodySp)
                    Text("在视频预览底部同时显示英文原文", color = c.textFaint, fontSize = dims.labelSp)
                }
                Switch(checked = state.showSourceInOverlay, onCheckedChange = { state.updatePrefs(showSource = it) })
            }
        }
    }
}

@Composable
private fun DownloadPrefsGlassCard(state: AppState, dims: HarmonyDims) {
    val c = LocalSfColors
    var quality by remember(state.downloadPrefs) { mutableStateOf(state.downloadPrefs.quality) }
    var proxy by remember(state.downloadPrefs) { mutableStateOf(state.downloadPrefs.proxy) }
    var biliInput by remember { mutableStateOf("") }
    var ytInput by remember { mutableStateOf("") }

    GlassCard(radius = dims.radiusCard, padding = dims.cardPad) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("视频下载配置（Bilibili / YouTube）", color = c.text, fontSize = (dims.bodySp.value + 2f).sp, fontWeight = FontWeight.Medium)
            Text(
                "已内置 Chaquopy + yt-dlp 2026.10.26 + QuickJS 引擎；Cookie 经 Android Keystore AES-256-GCM 加密存放在本机。",
                color = c.textFaint,
                fontSize = dims.labelSp,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf("best", "1080", "720", "audio").forEach { q ->
                    FilterChip(
                        selected = quality == q,
                        onClick = { quality = q },
                        label = { Text(if (q == "best") "最高画质" else if (q == "audio") "仅音频" else "${q}p") },
                    )
                }
            }
            OutlinedTextField(value = proxy, onValueChange = { proxy = it }, label = { Text("代理地址（可选，不含账号密码）") }, placeholder = { Text("http://127.0.0.1:7890") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(
                value = biliInput,
                onValueChange = { biliInput = it },
                label = { Text(if (state.downloadPrefs.hasBiliCookie) "B站 Cookie（已加密保存，留空不改）" else "B站 Cookie（可选）") },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = ytInput,
                onValueChange = { ytInput = it },
                label = { Text(if (state.downloadPrefs.hasYoutubeCookies) "YouTube cookies.txt（已加密保存）" else "YouTube Netscape cookies.txt（可选）") },
                maxLines = 3,
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                GlassPillButton(
                    label = "保存下载配置",
                    primary = true,
                    onClick = {
                        state.saveDownloadPrefs(
                            quality = quality,
                            proxy = proxy,
                            biliCookie = biliInput.takeIf { it.isNotBlank() },
                            youtubeCookies = ytInput.takeIf { it.isNotBlank() },
                        )
                        biliInput = ""
                        ytInput = ""
                    },
                )
                if (state.downloadPrefs.hasBiliCookie || state.downloadPrefs.hasYoutubeCookies) {
                    GlassPillButton(
                        label = "清除 Cookie",
                        danger = true,
                        onClick = {
                            state.saveDownloadPrefs(quality = quality, proxy = proxy, clearBili = true, clearYoutube = true)
                            biliInput = ""
                            ytInput = ""
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun AboutGlassCard(dims: HarmonyDims, windowSizeLabel: String) {
    val c = LocalSfColors
    GlassCard(radius = dims.radiusCard, padding = dims.cardPad) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("关于 SubFabric Next", color = c.text, fontSize = (dims.bodySp.value + 2f).sp, fontWeight = FontWeight.Medium)
            Text("版本：0.8.0-alpha（HarmonyOS 同源沉浸玻璃 UI + 全功能后端）", color = c.textDim, fontSize = dims.labelSp)
            Text("包名：com.subfabric.android.next（仅 64 位，可与旧版并存）", color = c.textDim, fontSize = dims.labelSp)
            Text("当前窗口档位：$windowSizeLabel", color = c.primary, fontSize = dims.labelSp, fontWeight = FontWeight.Medium)
        }
    }
}

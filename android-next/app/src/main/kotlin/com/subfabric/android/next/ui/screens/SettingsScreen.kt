package com.subfabric.android.next.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.ThemeMode
import com.subfabric.android.next.ui.theme.sfBorder
import com.subfabric.core.subtitle.parseGlossaryWithDuplicates
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

@Composable
fun SettingsScreen(state: AppState, isWide: Boolean, windowSizeLabel: String) {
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

    LazyColumn(
        modifier = Modifier.fillMaxSize().background(c.base),
        contentPadding = PaddingValues(horizontal = if (isWide) 24.dp else 16.dp, vertical = 18.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            Text("设置", style = MaterialTheme.typography.headlineSmall, color = c.text, fontWeight = FontWeight.Bold)
        }
        item {
            Card(
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = c.cardFill),
                border = sfBorder(c),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("外观主题", style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ThemeMode.entries.forEach { mode ->
                            FilterChip(
                                selected = state.themeMode == mode,
                                onClick = { state.updatePrefs(mode = mode) },
                                label = { Text(mode.label) },
                            )
                        }
                    }
                }
            }
        }
        item {
            Card(
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = c.cardFill),
                border = sfBorder(c),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("大模型翻译与术语表", style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold)
                    Text(
                        "API Key 经 Android Keystore AES-256-GCM 加密存放在本机，不会回显明文；公网地址强制 HTTPS。",
                        color = c.textFaint,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(
                            selected = provider != "anthropic",
                            onClick = { provider = "openai" },
                            label = { Text("OpenAI 兼容") },
                        )
                        FilterChip(
                            selected = provider == "anthropic",
                            onClick = { provider = "anthropic" },
                            label = { Text("Anthropic") },
                        )
                    }
                    OutlinedTextField(
                        value = baseUrl,
                        onValueChange = { baseUrl = it },
                        label = { Text("接口地址（Base URL）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = model,
                        onValueChange = { model = it },
                        label = { Text("模型名称（例如 gpt-4o-mini / deepseek-chat）") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = apiKeyInput,
                        onValueChange = { apiKeyInput = it },
                        label = { Text(if (state.llmConfig.hasKey) "API Key（已保存，留空不修改）" else "API Key") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("每批翻译行数", color = c.textDim, style = MaterialTheme.typography.bodyMedium)
                        Text("$batchSize 行", color = c.primary, fontWeight = FontWeight.SemiBold)
                    }
                    Slider(
                        value = batchSize.toFloat(),
                        onValueChange = { batchSize = it.roundToInt() },
                        valueRange = 5f..60f,
                    )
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
                            style = MaterialTheme.typography.bodySmall,
                        )
                    } else if (glossaryStats.terms.isNotEmpty()) {
                        Text(
                            "已识别 ${glossaryStats.terms.size} 条有效术语",
                            color = c.success,
                            style = MaterialTheme.typography.bodySmall,
                        )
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
                        Button(
                            onClick = {
                                state.saveLlmConfig(
                                    state.llmConfig.copy(
                                        provider = provider,
                                        baseUrl = baseUrl,
                                        model = model,
                                        prompt = customPrompt,
                                        glossary = glossary,
                                        batchSize = batchSize,
                                    ),
                                    newApiKey = apiKeyInput.takeIf { it.isNotBlank() },
                                )
                                apiKeyInput = ""
                            },
                        ) { Text("保存配置") }
                        OutlinedButton(
                            enabled = !testing,
                            onClick = {
                                state.saveLlmConfig(
                                    state.llmConfig.copy(
                                        provider = provider,
                                        baseUrl = baseUrl,
                                        model = model,
                                        prompt = customPrompt,
                                        glossary = glossary,
                                        batchSize = batchSize,
                                    ),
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
                        ) { Text(if (testing) "测试中…" else "测试连接") }
                        if (state.llmConfig.hasKey) {
                            TextButton(
                                onClick = {
                                    state.saveLlmConfig(state.llmConfig, clearApiKey = true)
                                    apiKeyInput = ""
                                },
                            ) { Text("清除 Key", color = c.danger) }
                        }
                    }
                    if (testStatus.isNotEmpty()) {
                        Text(
                            testStatus,
                            color = if (testStatus.startsWith("连接成功")) c.success else c.textDim,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
        }
        item {
            Card(
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = c.cardFill),
                border = sfBorder(c),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("字幕预览", style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold)
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("叠加字号", color = c.textDim, style = MaterialTheme.typography.bodyMedium)
                        Text("${state.overlayFontSp} sp", color = c.primary, fontWeight = FontWeight.SemiBold)
                    }
                    Slider(
                        value = state.overlayFontSp.toFloat(),
                        onValueChange = { state.updatePrefs(fontSp = it.roundToInt()) },
                        valueRange = 12f..28f,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text("叠加显示原文", color = c.text, style = MaterialTheme.typography.bodyMedium)
                            Text("在视频预览底部同时显示英文原文", color = c.textFaint, style = MaterialTheme.typography.bodySmall)
                        }
                        Switch(
                            checked = state.showSourceInOverlay,
                            onCheckedChange = { state.updatePrefs(showSource = it) },
                        )
                    }
                }
            }
        }
        item {
            DownloadPrefsCard(state)
        }
        item {
            Card(
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = c.cardFill),
                border = sfBorder(c),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("关于 SubFabric Next", style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold)
                    Text("版本：0.7.0-alpha（全功能齐备：核心 + Compose UI + LLM + FFmpegKit + Vulkan ASR + yt-dlp 下载）", color = c.textDim, style = MaterialTheme.typography.bodySmall)
                    Text("包名：com.subfabric.android.next（可与旧版并存）", color = c.textDim, style = MaterialTheme.typography.bodySmall)
                    Text("当前窗口档位：$windowSizeLabel", color = c.primary, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}

@Composable
private fun DownloadPrefsCard(state: AppState) {
    val c = LocalSfColors
    var quality by remember(state.downloadPrefs) { mutableStateOf(state.downloadPrefs.quality) }
    var proxy by remember(state.downloadPrefs) { mutableStateOf(state.downloadPrefs.proxy) }
    var biliInput by remember { mutableStateOf("") }
    var ytInput by remember { mutableStateOf("") }

    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = c.cardFill),
        border = sfBorder(c),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("视频下载配置（Bilibili / YouTube）", style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold)
            Text(
                "画质、代理与 Cookie（Android Keystore AES-256-GCM 加密）已就绪；Chaquopy/yt-dlp 下载内核待后续接入。",
                color = c.textFaint,
                style = MaterialTheme.typography.bodySmall,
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
            OutlinedTextField(
                value = proxy,
                onValueChange = { proxy = it },
                label = { Text("代理地址（可选，不含账号密码）") },
                placeholder = { Text("http://127.0.0.1:7890") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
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
                Button(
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
                ) { Text("保存下载配置") }
                if (state.downloadPrefs.hasBiliCookie || state.downloadPrefs.hasYoutubeCookies) {
                    TextButton(
                        onClick = {
                            state.saveDownloadPrefs(quality = quality, proxy = proxy, clearBili = true, clearYoutube = true)
                            biliInput = ""
                            ytInput = ""
                        },
                    ) { Text("清除 Cookie", color = c.danger) }
                }
            }
        }
    }
}

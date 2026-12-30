package com.subfabric.android.next.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.subfabric.android.next.data.ModelRepository
import com.subfabric.android.next.data.ModelSpec
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.sfBorder
import kotlinx.coroutines.launch

@Composable
fun ModelsScreen(
    state: AppState,
    isWide: Boolean,
    onImportLocalModel: (ModelSpec) -> Unit,
) {
    val c = LocalSfColors
    val scope = rememberCoroutineScope()

    LazyColumn(
        modifier = Modifier.fillMaxSize().background(c.base),
        contentPadding = PaddingValues(horizontal = if (isWide) 24.dp else 16.dp, vertical = 18.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Text("模型与能力", style = MaterialTheme.typography.headlineSmall, color = c.text, fontWeight = FontWeight.Bold)
            Text(
                "支持从 Hugging Face 断点续传下载或本地导入离线 GGUF 文件（全程 SHA-256 校验，方便字幕组群内分发）。",
                style = MaterialTheme.typography.bodyMedium,
                color = c.textDim,
                modifier = Modifier.padding(top = 4.dp),
            )
        }

        items(state.modelStatuses, key = { it.spec.id }) { st ->
            val isWorking = state.activeModelId == st.spec.id
            Card(
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = c.cardFill),
                border = sfBorder(c, selected = st.installed || isWorking),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(st.spec.name, style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold)
                            Text(st.spec.desc, style = MaterialTheme.typography.bodySmall, color = c.textDim)
                        }
                        if (st.installed) {
                            Icon(Icons.Rounded.CheckCircle, contentDescription = "已就绪", tint = c.success, modifier = Modifier.size(22.dp))
                        }
                    }

                    Text(
                        "大小：${ModelRepository.formatMb(st.spec.expectedBytes)} · 协议：${st.spec.license}" +
                            when {
                                st.installed -> " · 已下载"
                                st.hasPartial -> " · 已有断点 ${ModelRepository.formatMb(st.sizeBytes)}"
                                else -> ""
                            },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (st.installed) c.success else c.textFaint,
                    )

                    if (isWorking) {
                        LinearProgressIndicator(
                            progress = { state.modelProgress.coerceIn(0f, 1f) },
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(state.modelStatusText, style = MaterialTheme.typography.labelSmall, color = c.primary)
                            TextButton(onClick = { state.cancelModelTask() }) {
                                Text("暂停/取消", color = c.danger)
                            }
                        }
                    } else {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (!st.installed) {
                                Button(
                                    enabled = state.activeModelId == null,
                                    onClick = { scope.launch { state.downloadModel(st.spec) } },
                                ) {
                                    Icon(Icons.Rounded.Download, contentDescription = null, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text(if (st.hasPartial) "继续下载" else "下载")
                                }
                            } else {
                                OutlinedButton(
                                    enabled = state.activeModelId == null,
                                    onClick = { scope.launch { state.verifyModel(st.spec) } },
                                ) {
                                    Icon(Icons.Rounded.Verified, contentDescription = null, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("校验")
                                }
                            }
                            OutlinedButton(
                                enabled = state.activeModelId == null,
                                onClick = { onImportLocalModel(st.spec) },
                            ) {
                                Icon(Icons.Rounded.UploadFile, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("导入本地")
                            }
                            Spacer(Modifier.weight(1f))
                            if (st.installed || st.hasPartial) {
                                IconButton(
                                    enabled = state.activeModelId == null,
                                    onClick = { state.deleteModel(st.spec) },
                                ) {
                                    Icon(Icons.Rounded.Delete, contentDescription = "删除", tint = c.danger)
                                }
                            }
                        }
                    }
                }
            }
        }

        item {
            Text(
                "底层能力状态",
                style = MaterialTheme.typography.titleMedium,
                color = c.text,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.padding(top = 6.dp),
            )
        }
        item { StatusRow("大模型翻译与术语表", "Android Keystore 加密 · OpenAI / Anthropic · 重复词条检测", "已接入 ✓") }
        item { StatusRow("视频硬字幕压制与相册导出", "FFmpegKit full 8.1.9 · Movies/SubFabric/", "已接入 ✓") }
        item { StatusRow("GGUF 模型下载与校验", "断点续传 · 本地 SAF 导入 · SHA-256 校验", "已接入 ✓") }
        item {
            val ctx = androidx.compose.ui.platform.LocalContext.current
            Card(
                shape = RoundedCornerShape(14.dp),
                colors = CardDefaults.cardColors(containerColor = c.cardFill),
                border = sfBorder(c),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.padding(14.dp).fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(Modifier.weight(1f)) {
                        Text("Vulkan 推理引擎（libsubfabric_asr.so）", style = MaterialTheme.typography.titleSmall, color = c.text, fontWeight = FontWeight.SemiBold)
                        Text(state.gpuStatusText, style = MaterialTheme.typography.bodySmall, color = c.textDim)
                    }
                    OutlinedButton(onClick = { state.probeGpu(ctx) }) {
                        Text("探测")
                    }
                }
            }
        }
        item { StatusRow("Bilibili / YouTube 视频下载", "内置 Chaquopy + yt-dlp 2026.10.26 + QuickJS + FFmpeg 混流", "已接入 ✓") }
    }
}

@Composable
private fun StatusRow(title: String, desc: String, badge: String) {
    val c = LocalSfColors
    Card(
        shape = RoundedCornerShape(14.dp),
        colors = CardDefaults.cardColors(containerColor = c.cardFill),
        border = sfBorder(c),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(14.dp).fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleSmall, color = c.text, fontWeight = FontWeight.SemiBold)
                Text(desc, style = MaterialTheme.typography.bodySmall, color = c.textDim)
            }
            Text(badge, style = MaterialTheme.typography.labelMedium, color = if (badge.contains("✓")) c.success else c.primary)
        }
    }
}

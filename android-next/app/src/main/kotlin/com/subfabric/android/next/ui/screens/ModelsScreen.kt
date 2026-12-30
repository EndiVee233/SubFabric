package com.subfabric.android.next.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.subfabric.android.next.data.ModelRepository
import com.subfabric.android.next.data.ModelSpec
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.ui.harmony.GlassCard
import com.subfabric.android.next.ui.harmony.GlassPillButton
import com.subfabric.android.next.ui.harmony.GlassProgressBar
import com.subfabric.android.next.ui.harmony.GlassTone
import com.subfabric.android.next.ui.harmony.HarmonyDims
import com.subfabric.android.next.ui.theme.LocalSfColors
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

@Composable
fun ModelsScreen(
    state: AppState,
    dims: HarmonyDims,
    onImportLocalModel: (ModelSpec) -> Unit,
    onBarCollapse: (Boolean) -> Unit,
) {
    val c = LocalSfColors
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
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
        contentPadding = PaddingValues(
            start = dims.pagePadH,
            end = dims.pagePadH,
            top = dims.pagePadTop,
            bottom = dims.barBottomSpace,
        ),
        verticalArrangement = Arrangement.spacedBy(dims.gap),
    ) {
        item {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("模型", color = c.text, fontSize = (dims.titleSp.value + 4f).sp, fontWeight = FontWeight.SemiBold)
                Text(
                    "支持从 Hugging Face 断点续传下载或本地导入离线 GGUF 文件（全程 SHA-256 校验，方便字幕组群内分发）。",
                    color = c.textDim,
                    fontSize = dims.labelSp,
                )
            }
        }

        items(state.modelStatuses, key = { it.spec.id }) { st ->
            val isWorking = state.activeModelId == st.spec.id
            GlassCard(
                radius = dims.radiusCard,
                padding = dims.cardPad,
                tone = when {
                    isWorking -> GlassTone.ACCENT
                    st.installed -> GlassTone.SUCCESS
                    else -> GlassTone.PLAIN
                },
                selected = st.installed || isWorking,
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(st.spec.name, color = c.text, fontSize = (dims.bodySp.value + 2f).sp, fontWeight = FontWeight.Medium)
                        Text(st.spec.desc, color = c.textDim, fontSize = dims.labelSp)
                    }
                    if (st.installed) {
                        Icon(Icons.Rounded.CheckCircle, contentDescription = "已就绪", tint = c.success, modifier = Modifier.size(22.dp))
                    }
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    "大小：${ModelRepository.formatMb(st.spec.expectedBytes)} · 协议：${st.spec.license}" +
                        when {
                            st.installed -> " · 已就绪"
                            st.hasPartial -> " · 已有断点 ${ModelRepository.formatMb(st.sizeBytes)}"
                            else -> ""
                        },
                    color = if (st.installed) c.success else c.textFaint,
                    fontSize = dims.miniSp,
                )
                Spacer(Modifier.height(10.dp))

                if (isWorking) {
                    GlassProgressBar(progress = state.modelProgress, label = state.modelStatusText)
                    Spacer(Modifier.height(8.dp))
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        GlassPillButton(label = "暂停 / 取消", danger = true, onClick = { state.cancelModelTask() })
                    }
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (!st.installed) {
                            GlassPillButton(
                                label = if (st.hasPartial) "继续下载" else "下载",
                                icon = Icons.Rounded.Download,
                                primary = true,
                                enabled = state.activeModelId == null,
                                onClick = { scope.launch { state.downloadModel(st.spec) } },
                            )
                        } else {
                            GlassPillButton(
                                label = "校验",
                                icon = Icons.Rounded.Verified,
                                enabled = state.activeModelId == null,
                                onClick = { scope.launch { state.verifyModel(st.spec) } },
                            )
                        }
                        GlassPillButton(
                            label = "导入本地",
                            icon = Icons.Rounded.UploadFile,
                            enabled = state.activeModelId == null,
                            onClick = { onImportLocalModel(st.spec) },
                        )
                        Spacer(Modifier.weight(1f))
                        if (st.installed || st.hasPartial) {
                            IconButton(
                                enabled = state.activeModelId == null,
                                onClick = { state.deleteModel(st.spec) },
                                modifier = Modifier.size(34.dp),
                            ) {
                                Icon(Icons.Rounded.Delete, contentDescription = "删除", tint = c.danger, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }
            }
        }

        item {
            Text(
                "硬件与底层能力",
                color = c.text,
                fontSize = (dims.bodySp.value + 2f).sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.padding(top = 6.dp),
            )
        }
        item {
            GlassCard(radius = dims.radiusCard, padding = dims.cardPad) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text("Vulkan 推理引擎（libsubfabric_asr.so）", color = c.text, fontSize = dims.bodySp, fontWeight = FontWeight.Medium)
                        Text(state.gpuStatusText, color = c.textDim, fontSize = dims.labelSp)
                    }
                    GlassPillButton(label = "探测", primary = true, onClick = { state.probeGpu(context) })
                }
            }
        }
        item { StatusGlassRow(dims, "大模型翻译与术语表", "Android Keystore 加密 · OpenAI / Anthropic · 重复词条检测", "已接入") }
        item { StatusGlassRow(dims, "视频硬字幕压制与相册导出", "FFmpegKit full 8.1.9 · Movies/SubFabric/", "已接入") }
        item { StatusGlassRow(dims, "GGUF 模型下载与校验", "断点续传 · 本地 SAF 导入 · SHA-256 校验", "已接入") }
        item { StatusGlassRow(dims, "Bilibili / YouTube 视频下载", "内置 Chaquopy + yt-dlp 2026.10.26 + QuickJS", "已接入") }
    }
}

@Composable
private fun StatusGlassRow(dims: HarmonyDims, title: String, desc: String, badge: String) {
    val c = LocalSfColors
    GlassCard(radius = dims.radiusInner, padding = 14.dp) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, color = c.text, fontSize = dims.bodySp, fontWeight = FontWeight.Medium)
                Text(desc, color = c.textDim, fontSize = dims.labelSp)
            }
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(c.successGlass)
                    .padding(horizontal = 10.dp, vertical = 4.dp),
            ) {
                Text("$badge ✓", color = c.success, fontSize = dims.miniSp, fontWeight = FontWeight.Medium)
            }
        }
    }
}

package com.subfabric.android.next.ui.screens

import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.background
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.subfabric.android.next.data.ProjectMeta
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.state.AppTab
import com.subfabric.android.next.ui.harmony.FlowerClock
import com.subfabric.android.next.ui.harmony.GlassCard
import com.subfabric.android.next.ui.harmony.GlassProgressBar
import com.subfabric.android.next.ui.harmony.GlassTone
import com.subfabric.android.next.ui.harmony.GlowButton
import com.subfabric.android.next.ui.harmony.HarmonyDims
import com.subfabric.android.next.ui.harmony.SfBp
import com.subfabric.android.next.ui.harmony.dateLabel
import com.subfabric.android.next.ui.harmony.greetingOf
import com.subfabric.android.next.ui.harmony.relativeLabel
import com.subfabric.android.next.ui.theme.LocalSfColors
import kotlinx.coroutines.flow.distinctUntilChanged
import java.util.Calendar

private data class HomeQuickCard(
    val key: String,
    val kicker: String,
    val title: String,
    val hint: String,
    val tone: GlassTone,
    val bigNumber: Boolean = false,
)

@Composable
fun HomeScreen(
    state: AppState,
    dims: HarmonyDims,
    onImportSubtitleNew: () -> Unit,
    onCreateProject: () -> Unit,
    onOpenDownload: () -> Unit,
    onBarCollapse: (Boolean) -> Unit,
) {
    val c = LocalSfColors
    val listState = rememberLazyListState()
    val nowCal = remember { Calendar.getInstance() }

    // 滚动自动收起 / 展开底部浮动胶囊栏（对齐 HarmonyOS BarAutoHide）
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

    val totalProjects = state.projects.size
    val editable = state.projects.count { it.cueCount > 0 }
    val todo = (totalProjects - editable).coerceAtLeast(0)
    val recent = remember(state.projects) { state.projects.sortedByDescending { it.updatedAtMs }.take(3) }

    // 聚合真实后台任务状态到 PROCESSING 卡片
    val busyInfo = when {
        state.isRecognizing -> Triple("正在本地语音识别", state.asrPct, state.asrStatus.ifEmpty { "Vulkan 推理中…" })
        state.isDownloadingVideo -> Triple("正在下载视频", state.downloadPct, state.downloadStage.ifEmpty { "yt-dlp 处理中…" })
        state.isExportingVideo -> Triple("正在压制导出视频", state.videoExportPct, state.videoExportStatus.ifEmpty { "FFmpegKit 压制中…" })
        state.isTranslating -> Triple("正在 AI 翻译字幕", 0.55f, state.translateStatus.ifEmpty { "大模型请求中…" })
        state.activeModelId != null -> Triple("正在处理模型文件", state.modelProgress, state.modelStatusText.ifEmpty { "校验中…" })
        else -> null
    }

    val quickCards = listOf(
        HomeQuickCard("all", "LIBRARY", "$totalProjects", "全部稿件", GlassTone.PLAIN, bigNumber = true),
        HomeQuickCard("ready", "READY", "$editable", "可编辑", GlassTone.PLAIN, bigNumber = true),
        HomeQuickCard("todo", "TODO", "$todo", "待补充字幕", if (todo > 0) GlassTone.DANGER else GlassTone.PLAIN, bigNumber = true),
        HomeQuickCard("new", "NEW", "新建稿件", "视频、链接或字幕", GlassTone.ACCENT),
        HomeQuickCard("download", "DOWNLOAD", "视频下载", "Bilibili / YouTube", GlassTone.ACCENT),
        HomeQuickCard("settings", "SETTINGS", "全局设置", "模型、翻译与外观", GlassTone.PLAIN),
    )

    val handleQuick: (String) -> Unit = { key ->
        when (key) {
            "all", "ready", "todo" -> state.activeTab = AppTab.PROJECTS
            "new" -> onCreateProject()
            "download" -> onOpenDownload()
            "settings" -> state.activeTab = AppTab.SETTINGS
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
        verticalArrangement = Arrangement.spacedBy(dims.rowGap),
    ) {
        // HarmonyOS HeroSection：13 瓣花形实时时钟 + 问候日期 + 右侧竖排光晕按钮
        item {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = if (dims.bp == SfBp.SM) Arrangement.SpaceBetween else Arrangement.spacedBy(dims.gap * 1.4f),
            ) {
                Column(
                    verticalArrangement = Arrangement.spacedBy(dims.gap * 0.55f),
                    modifier = Modifier.padding(start = if (dims.bp == SfBp.SM) 4.dp else 10.dp),
                ) {
                    FlowerClock(size = dims.flowerSize)
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = greetingOf(nowCal.get(Calendar.HOUR_OF_DAY)),
                            color = c.text,
                            fontSize = dims.titleSp,
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            text = dateLabel(nowCal),
                            color = c.textDim,
                            fontSize = dims.labelSp,
                        )
                    }
                }

                Column(
                    verticalArrangement = Arrangement.spacedBy(dims.gap * 0.8f),
                    horizontalAlignment = Alignment.End,
                ) {
                    GlowButton(
                        label = "新建稿件",
                        icon = Icons.Rounded.Add,
                        accent = true,
                        height = dims.btnHeight,
                        fontSize = dims.bodySp,
                        modifier = Modifier.width(dims.heroBtnWidth),
                        onClick = onCreateProject,
                    )
                    GlowButton(
                        label = "导入字幕",
                        icon = Icons.Rounded.UploadFile,
                        accent = false,
                        height = dims.btnHeight,
                        fontSize = dims.bodySp,
                        modifier = Modifier.width(dims.heroBtnWidth),
                        onClick = onImportSubtitleNew,
                    )
                }
            }
        }

        // HarmonyOS WaterFlow 风格自适应卡片网格
        item {
            if (dims.bp == SfBp.LG) {
                Column(verticalArrangement = Arrangement.spacedBy(dims.rowGap)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(dims.gap), modifier = Modifier.fillMaxWidth()) {
                        ProcessingGlassCard(dims, busyInfo, Modifier.weight(1.35f)) {
                            if (state.activeProject != null) state.editorOpen = true
                            else state.activeTab = AppTab.PROJECTS
                        }
                        QuickActionGlassCard(dims, quickCards[0], Modifier.weight(0.88f)) { handleQuick(quickCards[0].key) }
                        QuickActionGlassCard(dims, quickCards[1], Modifier.weight(0.88f)) { handleQuick(quickCards[1].key) }
                        QuickActionGlassCard(dims, quickCards[2], Modifier.weight(0.88f)) { handleQuick(quickCards[2].key) }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(dims.gap), modifier = Modifier.fillMaxWidth()) {
                        QuickActionGlassCard(dims, quickCards[3], Modifier.weight(1f)) { handleQuick(quickCards[3].key) }
                        QuickActionGlassCard(dims, quickCards[4], Modifier.weight(1f)) { handleQuick(quickCards[4].key) }
                        QuickActionGlassCard(dims, quickCards[5], Modifier.weight(1f)) { handleQuick(quickCards[5].key) }
                        RecentGlassCard(dims, state.projects.size, recent, Modifier.weight(1.35f)) { p ->
                            state.openProject(p, switchToEditor = true)
                        }
                    }
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(dims.gap)) {
                    ProcessingGlassCard(dims, busyInfo, Modifier.fillMaxWidth()) {
                        if (state.activeProject != null) state.editorOpen = true
                        else state.activeTab = AppTab.PROJECTS
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(dims.gap), modifier = Modifier.fillMaxWidth()) {
                        QuickActionGlassCard(dims, quickCards[0], Modifier.weight(1f)) { handleQuick(quickCards[0].key) }
                        QuickActionGlassCard(dims, quickCards[1], Modifier.weight(1f)) { handleQuick(quickCards[1].key) }
                        QuickActionGlassCard(dims, quickCards[2], Modifier.weight(1f)) { handleQuick(quickCards[2].key) }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(dims.gap), modifier = Modifier.fillMaxWidth()) {
                        QuickActionGlassCard(dims, quickCards[3], Modifier.weight(1f)) { handleQuick(quickCards[3].key) }
                        QuickActionGlassCard(dims, quickCards[4], Modifier.weight(1f)) { handleQuick(quickCards[4].key) }
                    }
                    RecentGlassCard(dims, state.projects.size, recent, Modifier.fillMaxWidth()) { p ->
                        state.openProject(p, switchToEditor = true)
                    }
                    QuickActionGlassCard(dims, quickCards[5], Modifier.fillMaxWidth()) { handleQuick(quickCards[5].key) }
                }
            }
        }
    }
}

@Composable
private fun ProcessingGlassCard(
    dims: HarmonyDims,
    busyInfo: Triple<String, Float, String>?,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = LocalSfColors
    val isBusy = busyInfo != null
    GlassCard(
        modifier = modifier,
        radius = dims.radiusCard,
        padding = dims.cardPad,
        minHeight = dims.cardMinHeight,
        onClick = onClick,
    ) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("PROCESSING", color = c.textDim, fontSize = dims.miniSp, letterSpacing = 1.sp)
            Text(
                if (isBusy) "${((busyInfo?.second ?: 0f) * 100).toInt()}%" else "空闲",
                color = if (isBusy) c.primary else c.textFaint,
                fontSize = dims.miniSp,
                fontWeight = FontWeight.Medium,
            )
        }
        Spacer(Modifier.height(6.dp))
        Text(
            text = busyInfo?.first ?: "还没有处理中的稿件",
            color = c.text,
            fontSize = dims.bodySp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(12.dp))
        GlassProgressBar(
            progress = busyInfo?.second ?: 0f,
            label = busyInfo?.third ?: "本机工作空间待命",
            height = if (dims.bp == SfBp.LG) 34.dp else 28.dp,
        )
    }
}

@Composable
private fun QuickActionGlassCard(
    dims: HarmonyDims,
    card: HomeQuickCard,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = LocalSfColors
    GlassCard(
        modifier = modifier,
        radius = dims.radiusCard,
        padding = dims.cardPad,
        minHeight = dims.cardMinHeight,
        tone = card.tone,
        onClick = onClick,
    ) {
        Text(
            text = card.kicker,
            color = when (card.tone) {
                GlassTone.ACCENT -> c.primary
                GlassTone.DANGER -> c.danger
                else -> c.textDim
            },
            fontSize = dims.miniSp,
            letterSpacing = 1.sp,
        )
        Spacer(Modifier.height(4.dp))
        Text(
            text = card.title,
            color = c.text,
            fontSize = if (card.bigNumber) dims.bigNumberSp else dims.titleSp,
            fontWeight = if (card.bigNumber) FontWeight.Normal else FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(2.dp))
        Text(
            text = card.hint,
            color = c.textDim,
            fontSize = dims.labelSp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun RecentGlassCard(
    dims: HarmonyDims,
    totalCount: Int,
    recent: List<ProjectMeta>,
    modifier: Modifier = Modifier,
    onOpen: (ProjectMeta) -> Unit,
) {
    val c = LocalSfColors
    GlassCard(
        modifier = modifier,
        radius = dims.radiusCard,
        padding = dims.cardPad,
        minHeight = dims.cardMinHeight,
    ) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("最近稿件", color = c.text, fontSize = dims.bodySp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
            Text("$totalCount 个", color = c.textFaint, fontSize = dims.miniSp)
        }
        Spacer(Modifier.height(8.dp))
        if (recent.isEmpty()) {
            Text(
                "还没有稿件。点上面的「新建稿件」，导入一个视频或字幕文件。",
                color = c.textDim,
                fontSize = dims.labelSp,
            )
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                recent.forEach { p ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .clickable { onOpen(p) }
                            .padding(vertical = 5.dp, horizontal = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(c.accentGlass)
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        ) {
                            Text("${p.cueCount} 条", color = c.primary, fontSize = dims.miniSp, fontWeight = FontWeight.Medium)
                        }
                        Text(
                            p.title.ifBlank { "未命名稿件" },
                            color = c.text,
                            fontSize = dims.labelSp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Text(relativeLabel(p.updatedAtMs), color = c.textFaint, fontSize = dims.miniSp)
                    }
                }
            }
        }
    }
}

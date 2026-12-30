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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.CloudDownload
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.DriveFileRenameOutline
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Subtitles
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material.icons.rounded.Videocam
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.subfabric.android.next.data.ProjectMeta
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.ui.harmony.GlassCard
import com.subfabric.android.next.ui.harmony.GlassDialogScrim
import com.subfabric.android.next.ui.harmony.GlassPillButton
import com.subfabric.android.next.ui.harmony.GlassProgressBar
import com.subfabric.android.next.ui.harmony.GlassTone
import com.subfabric.android.next.ui.harmony.HarmonyDims
import com.subfabric.android.next.ui.harmony.SfBp
import com.subfabric.android.next.ui.harmony.relativeLabel
import com.subfabric.android.next.ui.theme.LocalSfColors
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

@Composable
fun ProjectsScreen(
    state: AppState,
    dims: HarmonyDims,
    onImportSubtitleNew: () -> Unit,
    onCreateProject: () -> Unit,
    onBarCollapse: (Boolean) -> Unit,
) {
    val c = LocalSfColors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val gridState = rememberLazyGridState()

    var filter by remember { mutableStateOf("") }
    var renameTarget by remember { mutableStateOf<ProjectMeta?>(null) }
    var renameText by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<ProjectMeta?>(null) }
    var showDownloadDialog by remember { mutableStateOf(false) }
    var downloadUrl by remember { mutableStateOf("") }
    var downloadQuality by remember { mutableStateOf(state.downloadPrefs.quality) }

    LaunchedEffect(state.openDownloadDialogRequest) {
        if (state.openDownloadDialogRequest) {
            state.openDownloadDialogRequest = false
            downloadQuality = state.downloadPrefs.quality
            showDownloadDialog = true
        }
    }

    val scrollKey by remember {
        derivedStateOf { gridState.firstVisibleItemIndex * 10000 + gridState.firstVisibleItemScrollOffset }
    }
    LaunchedEffect(gridState) {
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

    val visible = remember(state.projects, filter) {
        val q = filter.trim()
        if (q.isEmpty()) state.projects
        else state.projects.filter { it.title.contains(q, ignoreCase = true) || it.videoName.contains(q, ignoreCase = true) }
    }

    Box(modifier = Modifier.fillMaxSize()) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = dims.pagePadH, vertical = dims.pagePadTop),
            verticalArrangement = Arrangement.spacedBy(dims.gap),
        ) {
            // HarmonyOS 项目页顶栏：项目 + 数量 + 玻璃胶囊动作
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(Modifier.weight(1f)) {
                    Text("项目", color = c.text, fontSize = (dims.titleSp.value + 4f).sp, fontWeight = FontWeight.SemiBold)
                    Text("${state.projects.size} 个稿件", color = c.textFaint, fontSize = dims.labelSp)
                }
                GlassPillButton(
                    label = if (dims.bp == SfBp.SM) "" else "下载",
                    icon = Icons.Rounded.CloudDownload,
                    enabled = !state.isDownloadingVideo,
                    onClick = {
                        downloadQuality = state.downloadPrefs.quality
                        showDownloadDialog = true
                    },
                )
                GlassPillButton(
                    label = if (dims.bp == SfBp.SM) "" else "导入",
                    icon = Icons.Rounded.UploadFile,
                    onClick = onImportSubtitleNew,
                )
                GlassPillButton(
                    label = "新建",
                    icon = Icons.Rounded.Add,
                    primary = true,
                    onClick = onCreateProject,
                )
            }

            // 玻璃搜索条（单层高光边框，无双重嵌套描边）
            OutlinedTextField(
                value = filter,
                onValueChange = { filter = it },
                placeholder = { Text("搜索稿件标题或视频文件名…", color = c.textFaint, fontSize = dims.labelSp) },
                leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null, tint = c.textDim, modifier = Modifier.size(18.dp)) },
                singleLine = true,
                shape = RoundedCornerShape(999.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = c.glassFillStrong,
                    unfocusedContainerColor = c.glassFill,
                    focusedBorderColor = c.accentEdge,
                    unfocusedBorderColor = c.glassEdge,
                    focusedTextColor = c.text,
                    unfocusedTextColor = c.text,
                ),
                modifier = Modifier.fillMaxWidth(),
            )

            if (state.isDownloadingVideo) {
                GlassCard(radius = dims.radiusInner, padding = 14.dp, tone = GlassTone.ACCENT) {
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            state.downloadStage.ifEmpty { "正在下载视频…" },
                            color = c.text,
                            fontSize = dims.labelSp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.weight(1f),
                        )
                        GlassPillButton(label = "取消", danger = true, onClick = { state.cancelVideoDownload() })
                    }
                    Spacer(Modifier.height(8.dp))
                    GlassProgressBar(progress = state.downloadPct, label = "${(state.downloadPct * 100).toInt()}%")
                }
            }

            if (visible.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(
                        if (filter.isBlank()) "还没有稿件，点右上角「新建」或「导入」开始。" else "没有匹配的稿件。",
                        color = c.textDim,
                        fontSize = dims.bodySp,
                    )
                }
            } else {
                LazyVerticalGrid(
                    state = gridState,
                    columns = when (dims.bp) {
                        SfBp.LG -> GridCells.Adaptive(minSize = 260.dp)
                        SfBp.MD -> GridCells.Fixed(2)
                        SfBp.SM -> GridCells.Fixed(1)
                    },
                    contentPadding = PaddingValues(bottom = dims.barBottomSpace),
                    horizontalArrangement = Arrangement.spacedBy(dims.gap),
                    verticalArrangement = Arrangement.spacedBy(dims.gap),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    items(visible, key = { it.id }) { meta ->
                        val isCurrent = state.activeProject?.id == meta.id
                        val pct = if (meta.cueCount > 0) meta.translatedCount.toFloat() / meta.cueCount.toFloat() else 0f
                        GlassCard(
                            radius = dims.radiusCard,
                            padding = dims.cardPad,
                            minHeight = 152.dp,
                            selected = isCurrent,
                            onClick = { state.openProject(meta, switchToEditor = true) },
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(38.dp)
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(if (meta.videoUri.isNotEmpty()) c.accentGlass else c.innerFill),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        if (meta.videoUri.isNotEmpty()) Icons.Rounded.Videocam else Icons.Rounded.Subtitles,
                                        contentDescription = null,
                                        tint = if (meta.videoUri.isNotEmpty()) c.primary else c.textDim,
                                        modifier = Modifier.size(20.dp),
                                    )
                                }
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        meta.title.ifBlank { "未命名稿件" },
                                        color = c.text,
                                        fontSize = (dims.bodySp.value + 1f).sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        relativeLabel(meta.updatedAtMs),
                                        color = c.textFaint,
                                        fontSize = dims.miniSp,
                                    )
                                }
                                Box(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(c.accentGlass)
                                        .padding(horizontal = 7.dp, vertical = 2.dp),
                                ) {
                                    Text("${meta.cueCount} 条", color = c.primary, fontSize = dims.miniSp, fontWeight = FontWeight.Medium)
                                }
                            }
                            Spacer(Modifier.height(10.dp))
                            GlassProgressBar(
                                progress = pct,
                                label = if (meta.cueCount > 0) "已译 ${meta.translatedCount} / ${meta.cueCount}" else "待导入/识别字幕",
                                height = 22.dp,
                            )
                            Text(
                                text = meta.videoName.ifEmpty { "纯字幕稿件" },
                                color = c.textFaint,
                                fontSize = dims.miniSp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(top = 6.dp),
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                                horizontalArrangement = Arrangement.End,
                            ) {
                                IconButton(
                                    onClick = {
                                        renameTarget = meta
                                        renameText = meta.title
                                    },
                                    modifier = Modifier.size(34.dp),
                                ) {
                                    Icon(Icons.Rounded.DriveFileRenameOutline, contentDescription = "重命名", tint = c.textDim, modifier = Modifier.size(18.dp))
                                }
                                IconButton(
                                    onClick = { deleteTarget = meta },
                                    modifier = Modifier.size(34.dp),
                                ) {
                                    Icon(Icons.Rounded.Delete, contentDescription = "删除", tint = c.danger, modifier = Modifier.size(18.dp))
                                }
                            }
                        }
                    }
                }
            }
        }

        // 重命名玻璃弹窗
        renameTarget?.let { target ->
            GlassDialogScrim(onDismiss = { renameTarget = null }) {
                GlassCard(
                    radius = dims.radiusCard,
                    padding = 22.dp,
                    modifier = Modifier.padding(horizontal = 24.dp).widthIn(max = 420.dp).fillMaxWidth(),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        Text("重命名稿件", color = c.text, fontSize = dims.titleSp, fontWeight = FontWeight.SemiBold)
                        OutlinedTextField(
                            value = renameText,
                            onValueChange = { renameText = it },
                            singleLine = true,
                            label = { Text("稿件标题") },
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            GlassPillButton(label = "取消", modifier = Modifier.weight(1f), onClick = { renameTarget = null })
                            GlassPillButton(label = "保存", primary = true, modifier = Modifier.weight(1f), onClick = {
                                state.renameProject(target, renameText)
                                renameTarget = null
                            })
                        }
                    }
                }
            }
        }

        // 删除确认玻璃弹窗
        deleteTarget?.let { target ->
            GlassDialogScrim(onDismiss = { deleteTarget = null }) {
                GlassCard(
                    radius = dims.radiusCard,
                    padding = 22.dp,
                    modifier = Modifier.padding(horizontal = 24.dp).widthIn(max = 420.dp).fillMaxWidth(),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        Text("删除稿件？", color = c.text, fontSize = dims.titleSp, fontWeight = FontWeight.SemiBold)
                        Text("将删除「${target.title}」的本地字幕数据（不会删除手机里的原视频文件）。", color = c.textDim, fontSize = dims.bodySp)
                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            GlassPillButton(label = "取消", modifier = Modifier.weight(1f), onClick = { deleteTarget = null })
                            GlassPillButton(label = "删除", danger = true, modifier = Modifier.weight(1f), onClick = {
                                state.deleteProject(target)
                                deleteTarget = null
                            })
                        }
                    }
                }
            }
        }

        // 视频下载玻璃弹窗
        if (showDownloadDialog) {
            GlassDialogScrim(onDismiss = { showDownloadDialog = false }) {
                GlassCard(
                    radius = dims.radiusCard,
                    padding = 22.dp,
                    modifier = Modifier.padding(horizontal = 24.dp).widthIn(max = 440.dp).fillMaxWidth(),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text("从链接下载视频", color = c.text, fontSize = dims.titleSp, fontWeight = FontWeight.SemiBold)
                        Text("支持 Bilibili / YouTube 单个视频链接（可在「设置 → 下载与登录」配置代理与加密 Cookie）。", color = c.textDim, fontSize = dims.labelSp)
                        OutlinedTextField(
                            value = downloadUrl,
                            onValueChange = { downloadUrl = it },
                            label = { Text("视频链接") },
                            placeholder = { Text("https://www.bilibili.com/video/BV…") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            listOf("best", "1080", "720", "audio").forEach { q ->
                                FilterChip(
                                    selected = downloadQuality == q,
                                    onClick = { downloadQuality = q },
                                    label = { Text(if (q == "best") "最高" else if (q == "audio") "纯音频" else "${q}p") },
                                )
                            }
                        }
                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            GlassPillButton(label = "取消", modifier = Modifier.weight(1f), onClick = { showDownloadDialog = false })
                            GlassPillButton(
                                label = "开始下载",
                                primary = true,
                                enabled = downloadUrl.isNotBlank(),
                                modifier = Modifier.weight(1f),
                                onClick = {
                                    val u = downloadUrl.trim()
                                    val q = downloadQuality
                                    showDownloadDialog = false
                                    downloadUrl = ""
                                    scope.launch { state.downloadVideoAsProject(context, u, q) }
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

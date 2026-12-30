package com.subfabric.android.next.ui.screens

import android.net.Uri
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.CallSplit
import androidx.compose.material.icons.automirrored.rounded.MergeType
import androidx.compose.material.icons.automirrored.rounded.NavigateNext
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.FindReplace
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material.icons.rounded.VideoFile
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.state.ExportFormat
import com.subfabric.android.next.ui.harmony.GlassCard
import com.subfabric.android.next.ui.harmony.GlassDialogScrim
import com.subfabric.android.next.ui.harmony.GlassPillButton
import com.subfabric.android.next.ui.harmony.GlassProgressBar
import com.subfabric.android.next.ui.harmony.GlassTone
import com.subfabric.android.next.ui.harmony.HarmonyDims
import com.subfabric.android.next.ui.harmony.SfBp
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.core.model.Cue
import com.subfabric.core.util.formatTimestamp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** HarmonyOS EditorPage.ets 风格全屏沉浸玻璃编辑页（宽屏 8:4 双栏 / 手机上下堆叠）。 */
@Composable
fun EditorScreen(
    state: AppState,
    dims: HarmonyDims,
    onClose: () -> Unit,
    onPickVideo: () -> Unit,
    onImportSubtitleIntoActive: () -> Unit,
    onExport: (ExportFormat) -> Unit,
) {
    val c = LocalSfColors
    val project = state.activeProject
    var showSearch by remember { mutableStateOf(false) }
    var showExportDialog by remember { mutableStateOf(false) }

    if (project == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            GlassCard(radius = dims.radiusCard, padding = 24.dp) {
                Text("请先在「项目」页新建或选择一个稿件。", color = c.textDim, fontSize = dims.bodySp)
                Spacer(Modifier.height(12.dp))
                GlassPillButton(label = "返回", primary = true, onClick = onClose)
            }
        }
        return
    }

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val player = remember {
        ExoPlayer.Builder(context).build().apply { playWhenReady = false }
    }
    var isPlaying by remember { mutableStateOf(false) }
    var durationMs by remember { mutableLongStateOf(0L) }

    DisposableEffect(Unit) {
        onDispose { player.release() }
    }

    LaunchedEffect(project.videoUri) {
        if (project.videoUri.isNotEmpty()) {
            runCatching {
                player.setMediaItem(MediaItem.fromUri(Uri.parse(project.videoUri)))
                player.prepare()
            }.onFailure { state.notify("视频加载失败：${it.message}") }
        } else {
            player.clearMediaItems()
            durationMs = 0L
            isPlaying = false
        }
    }

    LaunchedEffect(state.seekRequestMs) {
        val target = state.seekRequestMs ?: return@LaunchedEffect
        if (project.videoUri.isNotEmpty()) player.seekTo(target.coerceAtLeast(0L))
        state.playbackMs = target
        state.seekRequestMs = null
    }

    LaunchedEffect(player, project.videoUri) {
        while (true) {
            isPlaying = player.isPlaying
            if (project.videoUri.isNotEmpty()) {
                state.playbackMs = player.currentPosition.coerceAtLeast(0L)
                if (player.duration > 0) durationMs = player.duration
            }
            delay(120L)
        }
    }

    val safeDuration = durationMs.takeIf { it > 0L } ?: ((state.cues.maxOfOrNull { it.end } ?: 10.0) * 1000).toLong()

    Box(modifier = Modifier.fillMaxSize()) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = if (dims.bp == SfBp.SM) 10.dp else 18.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // 顶部玻璃导航栏（带返回键收起全屏模态编辑页）
            GlassCard(radius = 999.dp, padding = 6.dp) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    GlassPillButton(label = "", icon = Icons.AutoMirrored.Rounded.ArrowBack, onClick = onClose)
                    Column(Modifier.weight(1f).padding(horizontal = 4.dp)) {
                        Text(
                            project.title,
                            color = c.text,
                            fontSize = dims.bodySp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            "${state.cues.size} 条 · 已译 ${state.cues.count { it.targetText.isNotBlank() }}",
                            color = c.textFaint,
                            fontSize = dims.miniSp,
                        )
                    }
                    IconButton(onClick = { state.undo() }, enabled = state.canUndo, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.AutoMirrored.Rounded.Undo, contentDescription = "撤销", tint = if (state.canUndo) c.text else c.textFaint, modifier = Modifier.size(18.dp))
                    }
                    IconButton(onClick = { scope.launch { state.recognizeActiveProject(context) } }, enabled = !state.isRecognizing, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.Rounded.Mic, contentDescription = "本地语音识别", tint = if (state.isRecognizing) c.textFaint else c.tertiary, modifier = Modifier.size(18.dp))
                    }
                    IconButton(onClick = { scope.launch { state.translateMissingCues() } }, enabled = !state.isTranslating, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.Rounded.Translate, contentDescription = "AI 补翻空行", tint = if (state.isTranslating) c.textFaint else c.primary, modifier = Modifier.size(18.dp))
                    }
                    IconButton(onClick = { showSearch = !showSearch }, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.Rounded.FindReplace, contentDescription = "查找替换", tint = if (showSearch) c.primary else c.textDim, modifier = Modifier.size(18.dp))
                    }
                    IconButton(onClick = onImportSubtitleIntoActive, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.Rounded.UploadFile, contentDescription = "导入字幕覆盖", tint = c.textDim, modifier = Modifier.size(18.dp))
                    }
                    GlassPillButton(
                        label = "导出",
                        icon = Icons.Rounded.Download,
                        primary = true,
                        onClick = { showExportDialog = true },
                    )
                }
            }

            if (state.isRecognizing) {
                GlassCard(radius = dims.radiusInner, padding = 12.dp, tone = GlassTone.ACCENT) {
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(state.asrStatus.ifEmpty { "正在语音识别…" }, color = c.text, fontSize = dims.labelSp, modifier = Modifier.weight(1f))
                        GlassPillButton(label = "停止", danger = true, onClick = { state.cancelAsr() })
                    }
                    Spacer(Modifier.height(6.dp))
                    GlassProgressBar(progress = state.asrPct, label = "${(state.asrPct * 100).toInt()}%", height = 22.dp)
                }
            }
            if (state.isTranslating) {
                GlassCard(radius = dims.radiusInner, padding = 12.dp, tone = GlassTone.ACCENT) {
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(state.translateStatus.ifEmpty { "正在 AI 翻译…" }, color = c.text, fontSize = dims.labelSp, modifier = Modifier.weight(1f))
                        GlassPillButton(label = "停止", danger = true, onClick = { state.cancelTranslation() })
                    }
                }
            }
            if (state.isExportingVideo) {
                GlassCard(radius = dims.radiusInner, padding = 12.dp, tone = GlassTone.ACCENT) {
                    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(state.videoExportStatus.ifEmpty { "正在压制导出视频…" }, color = c.text, fontSize = dims.labelSp, modifier = Modifier.weight(1f))
                        GlassPillButton(label = "取消", danger = true, onClick = { state.cancelVideoExport() })
                    }
                    Spacer(Modifier.height(6.dp))
                    GlassProgressBar(progress = state.videoExportPct, label = "${(state.videoExportPct * 100).toInt()}%", height = 22.dp)
                }
            }

            if (showSearch) {
                SearchReplaceGlassBar(state = state, dims = dims, onClose = { showSearch = false })
            }

            // HarmonyOS EditorPage 主体：宽屏 8:4 玻璃双栏，手机上下堆叠
            if (dims.twoPane) {
                Row(
                    modifier = Modifier.fillMaxSize(),
                    horizontalArrangement = Arrangement.spacedBy(dims.gap),
                ) {
                    Column(
                        modifier = Modifier.weight(0.58f).fillMaxHeight(),
                        verticalArrangement = Arrangement.spacedBy(dims.gap),
                    ) {
                        GlassCard(radius = dims.radiusCard, padding = 12.dp) {
                            VideoPreviewPane(
                                player = player,
                                hasVideo = project.videoUri.isNotEmpty(),
                                activeCue = state.activeCueAtPlayback(),
                                overlayFontSp = state.overlayFontSp,
                                showSource = state.showSourceInOverlay,
                                onPickVideo = onPickVideo,
                            )
                        }
                        GlassCard(radius = dims.radiusCard, padding = 12.dp) {
                            PlaybackControls(
                                hasVideo = project.videoUri.isNotEmpty(),
                                isPlaying = isPlaying,
                                playbackMs = state.playbackMs,
                                durationMs = safeDuration,
                                onTogglePlay = { if (player.isPlaying) player.pause() else player.play() },
                                onSeek = { ms ->
                                    state.playbackMs = ms
                                    if (project.videoUri.isNotEmpty()) player.seekTo(ms)
                                },
                                onPickVideo = onPickVideo,
                            )
                        }
                    }
                    GlassCard(
                        radius = dims.radiusCard,
                        padding = 10.dp,
                        modifier = Modifier.weight(0.42f).fillMaxHeight(),
                    ) {
                        CueListPane(
                            state = state,
                            dims = dims,
                            onTranslateCue = { idx -> scope.launch { state.translateMissingCues(onlyIndex = idx) } },
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                }
            } else {
                Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    GlassCard(radius = dims.radiusInner, padding = 8.dp) {
                        VideoPreviewPane(
                            player = player,
                            hasVideo = project.videoUri.isNotEmpty(),
                            activeCue = state.activeCueAtPlayback(),
                            overlayFontSp = state.overlayFontSp,
                            showSource = state.showSourceInOverlay,
                            onPickVideo = onPickVideo,
                        )
                        Spacer(Modifier.height(6.dp))
                        PlaybackControls(
                            hasVideo = project.videoUri.isNotEmpty(),
                            isPlaying = isPlaying,
                            playbackMs = state.playbackMs,
                            durationMs = safeDuration,
                            onTogglePlay = { if (player.isPlaying) player.pause() else player.play() },
                            onSeek = { ms ->
                                state.playbackMs = ms
                                if (project.videoUri.isNotEmpty()) player.seekTo(ms)
                            },
                            onPickVideo = onPickVideo,
                        )
                    }
                    CueListPane(
                        state = state,
                        dims = dims,
                        onTranslateCue = { idx -> scope.launch { state.translateMissingCues(onlyIndex = idx) } },
                        modifier = Modifier.weight(1f).fillMaxWidth(),
                    )
                }
            }
        }

        // 统一玻璃导出弹窗
        if (showExportDialog) {
            GlassDialogScrim(onDismiss = { showExportDialog = false }) {
                GlassCard(
                    radius = dims.radiusCard,
                    padding = 20.dp,
                    modifier = Modifier
                        .padding(horizontal = 20.dp)
                        .widthIn(max = 460.dp)
                        .fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text("导出", color = c.text, fontSize = dims.titleSp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                            GlassPillButton(label = "关闭", onClick = { showExportDialog = false })
                        }
                        GlassCard(
                            radius = dims.radiusInner,
                            padding = 12.dp,
                            tone = GlassTone.ACCENT,
                            onClick = if (!state.isExportingVideo) {
                                {
                                    showExportDialog = false
                                    scope.launch { state.exportBurnedVideo(context) }
                                }
                            } else null,
                        ) {
                            Text("烧录导出视频（存至相册）", color = c.primary, fontWeight = FontWeight.SemiBold, fontSize = dims.bodySp)
                            Text(
                                if (project.videoUri.isNotEmpty()) "使用 FFmpegKit 压制双语 ASS 到 Movies/SubFabric/" else "请先关联本地视频",
                                color = c.textDim,
                                fontSize = dims.labelSp,
                            )
                        }
                        ExportFormat.entries.forEach { fmt ->
                            GlassCard(
                                radius = dims.radiusInner,
                                padding = 12.dp,
                                onClick = {
                                    showExportDialog = false
                                    onExport(fmt)
                                },
                            ) {
                                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f)) {
                                        Text(fmt.label, color = c.text, fontWeight = FontWeight.Medium, fontSize = dims.bodySp)
                                        Text(fmt.desc, color = c.textDim, fontSize = dims.miniSp)
                                    }
                                    GlassPillButton(
                                        label = "存至下载",
                                        onClick = {
                                            showExportDialog = false
                                            state.exportToDownloads(context, fmt)
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun VideoPreviewPane(
    player: ExoPlayer,
    hasVideo: Boolean,
    activeCue: Cue?,
    overlayFontSp: Int,
    showSource: Boolean,
    onPickVideo: () -> Unit,
) {
    val c = LocalSfColors
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .aspectRatio(16f / 9f)
            .clip(RoundedCornerShape(18.dp))
            .background(if (c.isLight) Color(0xFFE6EEF7) else Color(0xCC000000)),
        contentAlignment = Alignment.Center,
    ) {
        if (hasVideo) {
            AndroidView(
                factory = { ctx ->
                    PlayerView(ctx).apply {
                        useController = false
                        this.player = player
                        layoutParams = FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT,
                        )
                    }
                },
                update = { view -> view.player = player },
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(Icons.Rounded.VideoFile, contentDescription = null, tint = c.textFaint, modifier = Modifier.size(36.dp))
                Text("未关联视频（纯字幕编辑模式）", color = c.textDim, fontSize = 13.sp)
                GlassPillButton(label = "选择本地视频", primary = true, onClick = onPickVideo)
            }
        }

        if (activeCue != null) {
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(horizontal = 14.dp, vertical = 12.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(Color(0xA6000000))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (activeCue.targetText.isNotBlank()) {
                    Text(activeCue.targetText, color = Color.White, fontSize = overlayFontSp.sp, fontWeight = FontWeight.Medium, textAlign = TextAlign.Center)
                }
                if (showSource && activeCue.sourceText.isNotBlank()) {
                    Text(activeCue.sourceText, color = Color(0xFFE0E8F5), fontSize = (overlayFontSp - 3).coerceAtLeast(11).sp, textAlign = TextAlign.Center)
                }
            }
        }
    }
}

@Composable
private fun PlaybackControls(
    hasVideo: Boolean,
    isPlaying: Boolean,
    playbackMs: Long,
    durationMs: Long,
    onTogglePlay: () -> Unit,
    onSeek: (Long) -> Unit,
    onPickVideo: () -> Unit,
) {
    val c = LocalSfColors
    val safeDur = durationMs.coerceAtLeast(1000L)
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        IconButton(onClick = onTogglePlay, enabled = hasVideo, modifier = Modifier.size(36.dp)) {
            Icon(
                if (isPlaying) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                contentDescription = if (isPlaying) "暂停" else "播放",
                tint = if (hasVideo) c.primary else c.textFaint,
            )
        }
        Text(
            formatTimestamp(playbackMs / 1000.0, comma = false).substringBefore('.'),
            color = c.textDim,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
        )
        Slider(
            value = (playbackMs.toFloat() / safeDur.toFloat()).coerceIn(0f, 1f),
            onValueChange = { onSeek((it * safeDur).toLong()) },
            modifier = Modifier.weight(1f),
        )
        if (hasVideo) {
            IconButton(onClick = onPickVideo, modifier = Modifier.size(34.dp)) {
                Icon(Icons.Rounded.VideoFile, contentDescription = "更换视频", tint = c.textDim, modifier = Modifier.size(18.dp))
            }
        }
    }
}

@Composable
private fun SearchReplaceGlassBar(state: AppState, dims: HarmonyDims, onClose: () -> Unit) {
    val c = LocalSfColors
    val matchCount = state.matchingCueIndices().size
    GlassCard(radius = dims.radiusInner, padding = 10.dp) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = state.searchQuery,
                onValueChange = {
                    state.searchQuery = it
                    state.activeMatchCursor = -1
                },
                placeholder = { Text("查找") },
                singleLine = true,
                modifier = Modifier.weight(1f),
            )
            OutlinedTextField(
                value = state.replaceQuery,
                onValueChange = { state.replaceQuery = it },
                placeholder = { Text("替换为") },
                singleLine = true,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onClose, modifier = Modifier.size(34.dp)) {
                Icon(Icons.Rounded.Close, contentDescription = "关闭", tint = c.textDim)
            }
        }
        Spacer(Modifier.height(4.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (state.searchQuery.isBlank()) "输入关键词开始查找" else "匹配 $matchCount 条",
                color = c.textDim,
                fontSize = dims.miniSp,
                modifier = Modifier.weight(1f),
            )
            GlassPillButton(label = "下一个", icon = Icons.AutoMirrored.Rounded.NavigateNext, onClick = { state.jumpToNextMatch() })
            GlassPillButton(label = "替换", onClick = { state.replaceCurrentMatch() })
            GlassPillButton(label = "全部替换", primary = true, onClick = { state.replaceAllMatches() })
        }
    }
}

@Composable
private fun CueListPane(
    state: AppState,
    dims: HarmonyDims,
    onTranslateCue: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    val listState = rememberLazyListState()
    LaunchedEffect(state.selectedCueIndex) {
        if (state.selectedCueIndex in state.cues.indices) {
            listState.animateScrollToItem(state.selectedCueIndex)
        }
    }

    LazyColumn(
        state = listState,
        modifier = modifier,
        contentPadding = PaddingValues(bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        itemsIndexed(state.cues, key = { i, cue -> "${i}_${cue.index}_${cue.start}" }) { index, cue ->
            CueGlassCard(
                index = index,
                cue = cue,
                dims = dims,
                isSelected = index == state.selectedCueIndex,
                canMergeNext = index < state.cues.lastIndex,
                onSelect = { state.seekToCue(index) },
                onSaveText = { src, tgt -> state.updateCueText(index, src, tgt) },
                onNudgeStart = { d -> state.nudgeCueTime(index, d, 0.0) },
                onNudgeEnd = { d -> state.nudgeCueTime(index, 0.0, d) },
                onSplit = { state.splitCue(index) },
                onMergeNext = { state.mergeWithNext(index) },
                onTranslate = { onTranslateCue(index) },
                onAddAfter = { state.addCueAfter(index) },
                onDelete = { state.deleteCue(index) },
            )
        }
        item {
            GlassPillButton(
                label = "新增一行字幕",
                icon = Icons.Rounded.Add,
                modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                onClick = { state.addCueAfter(state.cues.lastIndex) },
            )
        }
    }
}

@Composable
private fun CueGlassCard(
    index: Int,
    cue: Cue,
    dims: HarmonyDims,
    isSelected: Boolean,
    canMergeNext: Boolean,
    onSelect: () -> Unit,
    onSaveText: (String, String) -> Unit,
    onNudgeStart: (Double) -> Unit,
    onNudgeEnd: (Double) -> Unit,
    onSplit: () -> Unit,
    onMergeNext: () -> Unit,
    onTranslate: () -> Unit,
    onAddAfter: () -> Unit,
    onDelete: () -> Unit,
) {
    val c = LocalSfColors
    var draftSrc by remember(cue.index, cue.sourceText) { mutableStateOf(cue.sourceText) }
    var draftTgt by remember(cue.index, cue.targetText) { mutableStateOf(cue.targetText) }
    val shape = RoundedCornerShape(16.dp)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(if (isSelected) c.accentGlass else c.cueCardFill)
            .clickable(onClick = onSelect)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                "#${index + 1}",
                color = if (isSelected) c.primary else c.textDim,
                fontWeight = FontWeight.SemiBold,
                fontSize = dims.miniSp,
            )
            Text(
                "${formatTimestamp(cue.start)} → ${formatTimestamp(cue.end)}",
                color = c.textFaint,
                fontFamily = FontFamily.Monospace,
                fontSize = dims.miniSp,
                modifier = Modifier.weight(1f),
            )
            if (cue.edited) {
                Text("已改", color = c.success, fontSize = dims.miniSp, fontWeight = FontWeight.Medium)
            }
        }

        if (isSelected) {
            OutlinedTextField(
                value = draftTgt,
                onValueChange = {
                    draftTgt = it
                    onSaveText(draftSrc, draftTgt)
                },
                label = { Text("译文（中文）") },
                modifier = Modifier.fillMaxWidth(),
                maxLines = 4,
            )
            OutlinedTextField(
                value = draftSrc,
                onValueChange = {
                    draftSrc = it
                    onSaveText(draftSrc, draftTgt)
                },
                label = { Text("原文（识别）") },
                modifier = Modifier.fillMaxWidth(),
                maxLines = 4,
            )
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                TextButton(onClick = { onNudgeStart(-0.1) }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text("起-0.1s", fontSize = 11.sp) }
                TextButton(onClick = { onNudgeStart(0.1) }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text("起+0.1s", fontSize = 11.sp) }
                TextButton(onClick = { onNudgeEnd(-0.1) }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text("止-0.1s", fontSize = 11.sp) }
                TextButton(onClick = { onNudgeEnd(0.1) }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text("止+0.1s", fontSize = 11.sp) }
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Row {
                    IconButton(onClick = onTranslate, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.Rounded.Translate, contentDescription = "AI 翻译此句", tint = c.primary, modifier = Modifier.size(18.dp))
                    }
                    IconButton(onClick = onSplit, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.AutoMirrored.Rounded.CallSplit, contentDescription = "拆分", tint = c.textDim, modifier = Modifier.size(18.dp))
                    }
                    IconButton(onClick = onMergeNext, enabled = canMergeNext, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.AutoMirrored.Rounded.MergeType, contentDescription = "与下一条合并", tint = if (canMergeNext) c.textDim else c.textFaint, modifier = Modifier.size(18.dp))
                    }
                    IconButton(onClick = onAddAfter, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.Rounded.Add, contentDescription = "下方插入", tint = c.textDim, modifier = Modifier.size(18.dp))
                    }
                }
                IconButton(onClick = onDelete, modifier = Modifier.size(34.dp)) {
                    Icon(Icons.Rounded.Delete, contentDescription = "删除", tint = c.danger, modifier = Modifier.size(18.dp))
                }
            }
        } else {
            if (cue.targetText.isNotBlank()) Text(cue.targetText, color = c.text, fontSize = dims.bodySp)
            if (cue.sourceText.isNotBlank()) Text(cue.sourceText, color = c.textDim, fontSize = dims.labelSp)
            if (cue.targetText.isBlank() && cue.sourceText.isBlank()) Text("（空字幕，点击编辑）", color = c.textFaint, fontSize = dims.labelSp)
        }
    }
}

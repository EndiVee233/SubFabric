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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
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
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.material3.LinearProgressIndicator
import kotlinx.coroutines.launch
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
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.sfBorder
import com.subfabric.core.model.Cue
import com.subfabric.core.util.formatTimestamp
import kotlinx.coroutines.delay

@Composable
fun EditorScreen(
    state: AppState,
    isWide: Boolean,
    onPickVideo: () -> Unit,
    onImportSubtitleIntoActive: () -> Unit,
    onExport: (ExportFormat) -> Unit,
) {
    val c = LocalSfColors
    val project = state.activeProject
    var showSearch by remember { mutableStateOf(false) }
    var showExportDialog by remember { mutableStateOf(false) }

    if (project == null) {
        Box(Modifier.fillMaxSize().background(c.base), contentAlignment = Alignment.Center) {
            Text("请先在「稿件」页新建或选择一个稿件。", color = c.textDim)
        }
        return
    }

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val player = remember {
        ExoPlayer.Builder(context).build().apply {
            playWhenReady = false
        }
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
        if (project.videoUri.isNotEmpty()) {
            player.seekTo(target.coerceAtLeast(0L))
        }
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

    Column(modifier = Modifier.fillMaxSize().background(c.base)) {
        // 顶部精简工具栏
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(c.panelFill)
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    project.title,
                    style = MaterialTheme.typography.titleSmall,
                    color = c.text,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    "${state.cues.size} 行字幕 · 已译 ${state.cues.count { it.targetText.isNotBlank() }}",
                    style = MaterialTheme.typography.labelSmall,
                    color = c.textFaint,
                )
            }
            IconButton(onClick = { state.undo() }, enabled = state.canUndo) {
                Icon(Icons.AutoMirrored.Rounded.Undo, contentDescription = "撤销", tint = if (state.canUndo) c.text else c.textFaint)
            }
            IconButton(
                onClick = { scope.launch { state.recognizeActiveProject(context) } },
                enabled = !state.isRecognizing,
            ) {
                Icon(Icons.Rounded.Mic, contentDescription = "本地语音识别", tint = if (state.isRecognizing) c.textFaint else c.tertiary)
            }
            IconButton(
                onClick = { scope.launch { state.translateMissingCues() } },
                enabled = !state.isTranslating,
            ) {
                Icon(Icons.Rounded.Translate, contentDescription = "AI 补翻空行", tint = if (state.isTranslating) c.textFaint else c.primary)
            }
            IconButton(onClick = { showSearch = !showSearch }) {
                Icon(Icons.Rounded.FindReplace, contentDescription = "查找替换", tint = if (showSearch) c.primary else c.textDim)
            }
            IconButton(onClick = onImportSubtitleIntoActive) {
                Icon(Icons.Rounded.UploadFile, contentDescription = "导入字幕覆盖", tint = c.textDim)
            }
            Button(
                onClick = { showExportDialog = true },
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
            ) {
                Icon(Icons.Rounded.Download, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(4.dp))
                Text("导出")
            }
        }
        HorizontalDivider(color = c.glassEdge)

        if (state.isRecognizing) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(c.tertiaryGlass)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        "${state.asrStatus.ifEmpty { "正在识别…" }} ${(state.asrPct * 100).toInt()}%",
                        color = c.text,
                        style = MaterialTheme.typography.labelMedium,
                    )
                    TextButton(onClick = { state.cancelAsr() }, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)) {
                        Text("停止", color = c.danger)
                    }
                }
                LinearProgressIndicator(progress = { state.asrPct.coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
            }
        }

        if (state.isTranslating) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(c.accentGlass)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Text(state.translateStatus.ifEmpty { "正在翻译…" }, color = c.text, style = MaterialTheme.typography.labelMedium)
                    TextButton(onClick = { state.cancelTranslation() }, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)) {
                        Text("停止", color = c.danger)
                    }
                }
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }
        }

        if (state.isExportingVideo) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(c.tertiaryGlass)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        "${state.videoExportStatus.ifEmpty { "正在压制视频…" }} ${(state.videoExportPct * 100).toInt()}%",
                        color = c.text,
                        style = MaterialTheme.typography.labelMedium,
                    )
                    TextButton(onClick = { state.cancelVideoExport() }, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)) {
                        Text("取消", color = c.danger)
                    }
                }
                LinearProgressIndicator(progress = { state.videoExportPct.coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
            }
        }

        if (showSearch) {
            SearchReplaceBar(state = state, onClose = { showSearch = false })
        }

        // 自适应主体：平板/横屏左右双栏，手机上下分栏
        if (isWide) {
            Row(modifier = Modifier.fillMaxSize()) {
                Column(
                    modifier = Modifier
                        .weight(0.46f)
                        .fillMaxHeight()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    VideoPreviewPane(
                        player = player,
                        hasVideo = project.videoUri.isNotEmpty(),
                        activeCue = state.activeCueAtPlayback(),
                        overlayFontSp = state.overlayFontSp,
                        showSource = state.showSourceInOverlay,
                        onPickVideo = onPickVideo,
                    )
                    PlaybackControls(
                        hasVideo = project.videoUri.isNotEmpty(),
                        isPlaying = isPlaying,
                        playbackMs = state.playbackMs,
                        durationMs = durationMs.takeIf { it > 0L } ?: ((state.cues.maxOfOrNull { it.end } ?: 10.0) * 1000).toLong(),
                        onTogglePlay = { if (player.isPlaying) player.pause() else player.play() },
                        onSeek = { ms ->
                            state.playbackMs = ms
                            if (project.videoUri.isNotEmpty()) player.seekTo(ms)
                        },
                        onPickVideo = onPickVideo,
                    )
                }
                Box(
                    modifier = Modifier
                        .width(1.dp)
                        .fillMaxHeight()
                        .background(c.glassEdge),
                )
                CueListPane(
                    state = state,
                    onTranslateCue = { idx -> scope.launch { state.translateMissingCues(onlyIndex = idx) } },
                    modifier = Modifier
                        .weight(0.54f)
                        .fillMaxHeight(),
                )
            }
        } else {
            Column(modifier = Modifier.fillMaxSize()) {
                Box(modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                    VideoPreviewPane(
                        player = player,
                        hasVideo = project.videoUri.isNotEmpty(),
                        activeCue = state.activeCueAtPlayback(),
                        overlayFontSp = state.overlayFontSp,
                        showSource = state.showSourceInOverlay,
                        onPickVideo = onPickVideo,
                    )
                }
                Box(modifier = Modifier.padding(horizontal = 12.dp)) {
                    PlaybackControls(
                        hasVideo = project.videoUri.isNotEmpty(),
                        isPlaying = isPlaying,
                        playbackMs = state.playbackMs,
                        durationMs = durationMs.takeIf { it > 0L } ?: ((state.cues.maxOfOrNull { it.end } ?: 10.0) * 1000).toLong(),
                        onTogglePlay = { if (player.isPlaying) player.pause() else player.play() },
                        onSeek = { ms ->
                            state.playbackMs = ms
                            if (project.videoUri.isNotEmpty()) player.seekTo(ms)
                        },
                        onPickVideo = onPickVideo,
                    )
                }
                Spacer(Modifier.height(6.dp))
                CueListPane(
                    state = state,
                    onTranslateCue = { idx -> scope.launch { state.translateMissingCues(onlyIndex = idx) } },
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                )
            }
        }
    }

    if (showExportDialog) {
        AlertDialog(
            onDismissRequest = { showExportDialog = false },
            containerColor = c.panelFill,
            title = { Text("导出字幕", color = c.text, fontWeight = FontWeight.Bold) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Card(
                        shape = RoundedCornerShape(12.dp),
                        colors = CardDefaults.cardColors(containerColor = c.accentGlass),
                        border = sfBorder(c, selected = project.videoUri.isNotEmpty()),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = !state.isExportingVideo) {
                                showExportDialog = false
                                scope.launch { state.exportBurnedVideo(context) }
                            },
                    ) {
                        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text("烧录导出视频（存至相册）", color = c.primary, fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall)
                            Text(
                                if (project.videoUri.isNotEmpty()) "使用 FFmpegKit 压制双语 ASS 到 Movies/SubFabric/" else "请先关联本地视频",
                                color = c.textDim,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                    ExportFormat.entries.forEach { fmt ->
                        Card(
                            shape = RoundedCornerShape(12.dp),
                            colors = CardDefaults.cardColors(containerColor = c.cardFill),
                            border = sfBorder(c),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    showExportDialog = false
                                    onExport(fmt)
                                },
                        ) {
                            Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Text(fmt.label, color = c.text, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.titleSmall)
                                    TextButton(
                                        onClick = {
                                            showExportDialog = false
                                            state.exportToDownloads(context, fmt)
                                        },
                                        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp),
                                    ) {
                                        Text("存至下载", style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                                Text(fmt.desc, color = c.textDim, style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { showExportDialog = false }) { Text("关闭") }
            },
        )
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
            .clip(RoundedCornerShape(16.dp))
            .background(Color(0xFF070A10)),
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
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(Icons.Rounded.VideoFile, contentDescription = null, tint = c.textFaint, modifier = Modifier.size(36.dp))
                Text("未关联视频（纯字幕编辑模式）", color = c.textDim, style = MaterialTheme.typography.bodySmall)
                OutlinedButton(onClick = onPickVideo) {
                    Text("选择本地视频")
                }
            }
        }

        // 实时双语字幕叠加预览
        if (activeCue != null) {
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(horizontal = 14.dp, vertical = 12.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(Color(0xA6000000))
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (activeCue.targetText.isNotBlank()) {
                    Text(
                        activeCue.targetText,
                        color = Color.White,
                        fontSize = overlayFontSp.sp,
                        fontWeight = FontWeight.Medium,
                        textAlign = TextAlign.Center,
                    )
                }
                if (showSource && activeCue.sourceText.isNotBlank()) {
                    Text(
                        activeCue.sourceText,
                        color = Color(0xFFE0E8F5),
                        fontSize = (overlayFontSp - 3).coerceAtLeast(11).sp,
                        textAlign = TextAlign.Center,
                    )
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
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(c.cardFill)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        IconButton(onClick = onTogglePlay, enabled = hasVideo) {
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
            style = MaterialTheme.typography.labelSmall,
        )
        Slider(
            value = (playbackMs.toFloat() / safeDur.toFloat()).coerceIn(0f, 1f),
            onValueChange = { onSeek((it * safeDur).toLong()) },
            modifier = Modifier.weight(1f),
        )
        if (hasVideo) {
            IconButton(onClick = onPickVideo) {
                Icon(Icons.Rounded.VideoFile, contentDescription = "更换视频", tint = c.textDim, modifier = Modifier.size(18.dp))
            }
        }
    }
}

@Composable
private fun SearchReplaceBar(state: AppState, onClose: () -> Unit) {
    val c = LocalSfColors
    val matchCount = state.matchingCueIndices().size
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(c.panelFill)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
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
            IconButton(onClick = onClose) {
                Icon(Icons.Rounded.Close, contentDescription = "关闭")
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (state.searchQuery.isBlank()) "输入关键词开始查找" else "匹配 $matchCount 条",
                color = c.textDim,
                style = MaterialTheme.typography.labelSmall,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = { state.jumpToNextMatch() }) {
                Icon(Icons.AutoMirrored.Rounded.NavigateNext, contentDescription = null, modifier = Modifier.size(16.dp))
                Text("下一个")
            }
            TextButton(onClick = { state.replaceCurrentMatch() }) { Text("替换") }
            TextButton(onClick = { state.replaceAllMatches() }) { Text("全部替换") }
        }
    }
    HorizontalDivider(color = c.glassEdge)
}

@Composable
private fun CueListPane(
    state: AppState,
    onTranslateCue: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = LocalSfColors
    val listState = rememberLazyListState()

    LaunchedEffect(state.selectedCueIndex) {
        if (state.selectedCueIndex in state.cues.indices) {
            listState.animateScrollToItem(state.selectedCueIndex)
        }
    }

    LazyColumn(
        state = listState,
        modifier = modifier.padding(horizontal = 12.dp),
        contentPadding = PaddingValues(top = 8.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        itemsIndexed(state.cues, key = { i, cue -> "${i}_${cue.index}_${cue.start}" }) { index, cue ->
            CueCard(
                index = index,
                cue = cue,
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
            OutlinedButton(
                onClick = { state.addCueAfter(state.cues.lastIndex) },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(6.dp))
                Text("新增一行字幕")
            }
        }
    }
}

@Composable
private fun CueCard(
    index: Int,
    cue: Cue,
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

    Card(
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = c.cueCardFill),
        border = sfBorder(c, selected = isSelected),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "#${index + 1}",
                    color = if (isSelected) c.primary else c.textDim,
                    fontWeight = FontWeight.Bold,
                    style = MaterialTheme.typography.labelLarge,
                )
                Text(
                    "${formatTimestamp(cue.start)} → ${formatTimestamp(cue.end)}",
                    color = c.textFaint,
                    fontFamily = FontFamily.Monospace,
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier.weight(1f),
                )
                if (cue.edited) {
                    Text("已改", color = c.success, style = MaterialTheme.typography.labelSmall)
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
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = { onNudgeStart(-0.1) }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text("起-0.1s") }
                    TextButton(onClick = { onNudgeStart(0.1) }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text("起+0.1s") }
                    TextButton(onClick = { onNudgeEnd(-0.1) }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text("止-0.1s") }
                    TextButton(onClick = { onNudgeEnd(0.1) }, contentPadding = PaddingValues(horizontal = 6.dp)) { Text("止+0.1s") }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row {
                        IconButton(onClick = onTranslate) {
                            Icon(Icons.Rounded.Translate, contentDescription = "AI 翻译此句", tint = c.primary, modifier = Modifier.size(20.dp))
                        }
                        IconButton(onClick = onSplit) {
                            Icon(Icons.AutoMirrored.Rounded.CallSplit, contentDescription = "拆分", tint = c.textDim, modifier = Modifier.size(20.dp))
                        }
                        IconButton(onClick = onMergeNext, enabled = canMergeNext) {
                            Icon(Icons.AutoMirrored.Rounded.MergeType, contentDescription = "与下一条合并", tint = if (canMergeNext) c.textDim else c.textFaint, modifier = Modifier.size(20.dp))
                        }
                        IconButton(onClick = onAddAfter) {
                            Icon(Icons.Rounded.Add, contentDescription = "下方插入", tint = c.textDim, modifier = Modifier.size(20.dp))
                        }
                    }
                    IconButton(onClick = onDelete) {
                        Icon(Icons.Rounded.Delete, contentDescription = "删除", tint = c.danger, modifier = Modifier.size(20.dp))
                    }
                }
            } else {
                if (cue.targetText.isNotBlank()) {
                    Text(cue.targetText, color = c.text, style = MaterialTheme.typography.bodyMedium)
                }
                if (cue.sourceText.isNotBlank()) {
                    Text(cue.sourceText, color = c.textDim, style = MaterialTheme.typography.bodySmall)
                }
                if (cue.targetText.isBlank() && cue.sourceText.isBlank()) {
                    Text("（空字幕，点击编辑）", color = c.textFaint, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}

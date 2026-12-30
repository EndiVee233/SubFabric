package com.subfabric.android.next.ui.screens

import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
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
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.launch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.subfabric.android.next.data.ProjectMeta
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.sfBorder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun ProjectsScreen(
    state: AppState,
    isWide: Boolean,
    onImportSubtitleNew: () -> Unit,
    onCreateProject: () -> Unit,
) {
    val c = LocalSfColors
    var filter by remember { mutableStateOf("") }
    var renameTarget by remember { mutableStateOf<ProjectMeta?>(null) }
    var renameText by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<ProjectMeta?>(null) }
    var showDownloadDialog by remember { mutableStateOf(false) }
    var downloadUrl by remember { mutableStateOf("") }
    var downloadQuality by remember { mutableStateOf(state.downloadPrefs.quality) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val visible = remember(state.projects, filter) {
        val q = filter.trim()
        if (q.isEmpty()) state.projects
        else state.projects.filter { it.title.contains(q, ignoreCase = true) || it.videoName.contains(q, ignoreCase = true) }
    }
    val dateFmt = remember { SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(c.base)
            .padding(horizontal = if (isWide) 24.dp else 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                "稿件库",
                style = MaterialTheme.typography.headlineSmall,
                color = c.text,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
            )
            OutlinedButton(onClick = { showDownloadDialog = true }, enabled = !state.isDownloadingVideo) {
                Icon(Icons.Rounded.CloudDownload, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(4.dp))
                Text("下载")
            }
            OutlinedButton(onClick = onImportSubtitleNew) {
                Icon(Icons.Rounded.UploadFile, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(4.dp))
                Text("导入")
            }
            Button(onClick = onCreateProject) {
                Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(4.dp))
                Text("新建")
            }
        }

        OutlinedTextField(
            value = filter,
            onValueChange = { filter = it },
            placeholder = { Text("搜索稿件标题或视频文件名…") },
            leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null) },
            singleLine = true,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.fillMaxWidth(),
        )

        if (state.isDownloadingVideo) {
            Card(
                shape = RoundedCornerShape(14.dp),
                colors = CardDefaults.cardColors(containerColor = c.accentGlass),
                border = sfBorder(c, selected = true),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Text("${state.downloadStage.ifEmpty { "正在下载…" }} ${(state.downloadPct * 100).toInt()}%", color = c.text, style = MaterialTheme.typography.labelMedium)
                        TextButton(onClick = { state.cancelVideoDownload() }) { Text("取消", color = c.danger) }
                    }
                    LinearProgressIndicator(progress = { state.downloadPct.coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
                }
            }
        }

        if (visible.isEmpty()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text(
                    if (filter.isBlank()) "还没有稿件，点击右上角「新建」或「导入字幕」开始。" else "没有匹配的稿件。",
                    color = c.textDim,
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        } else {
            LazyVerticalGrid(
                columns = if (isWide) GridCells.Adaptive(minSize = 280.dp) else GridCells.Fixed(1),
                contentPadding = PaddingValues(bottom = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                items(visible, key = { it.id }) { meta ->
                    val isCurrent = state.activeProject?.id == meta.id
                    Card(
                        shape = RoundedCornerShape(18.dp),
                        colors = CardDefaults.cardColors(containerColor = c.cardFill),
                        border = sfBorder(c, selected = isCurrent),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { state.openProject(meta) },
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                Box(
                                    modifier = Modifier
                                        .size(40.dp)
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(if (meta.videoUri.isNotEmpty()) c.accentGlass else c.innerFill),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        if (meta.videoUri.isNotEmpty()) Icons.Rounded.Videocam else Icons.Rounded.Subtitles,
                                        contentDescription = null,
                                        tint = if (meta.videoUri.isNotEmpty()) c.primary else c.textDim,
                                    )
                                }
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        meta.title,
                                        style = MaterialTheme.typography.titleMedium,
                                        color = c.text,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        "${meta.cueCount} 行 · 已译 ${meta.translatedCount} · ${dateFmt.format(Date(meta.updatedAtMs))}",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = c.textDim,
                                    )
                                }
                            }
                            if (meta.videoName.isNotEmpty()) {
                                Text(
                                    "关联视频：${meta.videoName}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = c.textFaint,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Spacer(Modifier.height(2.dp))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.End,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                IconButton(
                                    onClick = {
                                        renameTarget = meta
                                        renameText = meta.title
                                    },
                                ) {
                                    Icon(Icons.Rounded.DriveFileRenameOutline, contentDescription = "重命名", tint = c.textDim, modifier = Modifier.size(20.dp))
                                }
                                IconButton(onClick = { deleteTarget = meta }) {
                                    Icon(Icons.Rounded.Delete, contentDescription = "删除", tint = c.danger, modifier = Modifier.size(20.dp))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    renameTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { renameTarget = null },
            containerColor = c.panelFill,
            title = { Text("重命名稿件", color = c.text) },
            text = {
                OutlinedTextField(
                    value = renameText,
                    onValueChange = { renameText = it },
                    singleLine = true,
                    label = { Text("稿件标题") },
                )
            },
            confirmButton = {
                Button(onClick = {
                    state.renameProject(target, renameText)
                    renameTarget = null
                }) { Text("保存") }
            },
            dismissButton = {
                TextButton(onClick = { renameTarget = null }) { Text("取消") }
            },
        )
    }

    deleteTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            containerColor = c.panelFill,
            title = { Text("删除稿件？", color = c.text) },
            text = { Text("将删除「${target.title}」的本地字幕数据（不会删除你手机里的原视频文件）。", color = c.textDim) },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = c.danger),
                    onClick = {
                        state.deleteProject(target)
                        deleteTarget = null
                    },
                ) { Text("删除") }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) { Text("取消") }
            },
        )
    }

    if (showDownloadDialog) {
        AlertDialog(
            onDismissRequest = { showDownloadDialog = false },
            containerColor = c.panelFill,
            title = { Text("从链接下载视频", color = c.text) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("支持 Bilibili / YouTube 单个视频链接（可在「设置」配置代理与加密 Cookie）。", color = c.textDim, style = MaterialTheme.typography.bodySmall)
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
                }
            },
            confirmButton = {
                Button(
                    enabled = downloadUrl.isNotBlank(),
                    onClick = {
                        val u = downloadUrl.trim()
                        val q = downloadQuality
                        showDownloadDialog = false
                        downloadUrl = ""
                        scope.launch { state.downloadVideoAsProject(context, u, q) }
                    },
                ) { Text("开始下载") }
            },
            dismissButton = {
                TextButton(onClick = { showDownloadDialog = false }) { Text("取消") }
            },
        )
    }
}

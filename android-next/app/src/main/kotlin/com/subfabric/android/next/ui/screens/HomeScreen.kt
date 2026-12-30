package com.subfabric.android.next.ui.screens

import androidx.compose.foundation.BorderStroke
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Memory
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.UploadFile
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.state.AppTab
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.sfBorder

@Composable
fun HomeScreen(
    state: AppState,
    isWide: Boolean,
    onImportSubtitleNew: () -> Unit,
    onCreateProject: () -> Unit,
) {
    val c = LocalSfColors
    val totalCues = state.projects.sumOf { it.cueCount }
    val totalTranslated = state.projects.sumOf { it.translatedCount }
    val pct = if (totalCues > 0) (totalTranslated * 100 / totalCues) else 0
    val latest = state.projects.firstOrNull()

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(c.base),
        contentPadding = PaddingValues(horizontal = if (isWide) 28.dp else 16.dp, vertical = 20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        // Hero Banner（参考 HarmonyOS HeroSection）
        item {
            Card(
                shape = RoundedCornerShape(22.dp),
                colors = CardDefaults.cardColors(containerColor = c.cardFill),
                border = BorderStroke(1.dp, c.glassEdge),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(
                            Brush.linearGradient(
                                listOf(c.accentGlass, c.tertiaryGlass),
                            ),
                        )
                        .padding(if (isWide) 28.dp else 20.dp),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = "SubFabric Next",
                            style = MaterialTheme.typography.labelLarge,
                            color = c.primary,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = "原生流畅的移动端字幕工作台",
                            style = if (isWide) MaterialTheme.typography.headlineMedium else MaterialTheme.typography.headlineSmall,
                            color = c.text,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            text = "已适配手机与平板双端排版。导入 SRT / VTT 即可开始精校与双语编辑，导出支持双语 SRT、ASS 与逐词卡拉 OK。",
                            style = MaterialTheme.typography.bodyMedium,
                            color = c.textDim,
                        )
                        Spacer(Modifier.height(4.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Button(onClick = onCreateProject) {
                                Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("新建稿件")
                            }
                            if (latest != null) {
                                Card(
                                    shape = RoundedCornerShape(20.dp),
                                    colors = CardDefaults.cardColors(containerColor = c.panelFill),
                                    border = sfBorder(c),
                                    modifier = Modifier.clickable { state.openProject(latest) },
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Icon(Icons.Rounded.PlayArrow, contentDescription = null, tint = c.primary, modifier = Modifier.size(18.dp))
                                        Spacer(Modifier.width(4.dp))
                                        Text("继续最近稿件", color = c.text, style = MaterialTheme.typography.labelLarge)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // 统计卡片行
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                StatCard("稿件总数", "${state.projects.size}", "个本地项目", Modifier.weight(1f))
                StatCard("累计字幕", "$totalCues", "条双语行", Modifier.weight(1f))
                StatCard("译文覆盖", "$pct%", "$totalTranslated / $totalCues", Modifier.weight(1f))
            }
        }

        // 宽屏双栏：左继续编辑，右快捷入口
        item {
            if (isWide) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Column(Modifier.weight(1.2f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        SectionTitle("最近编辑")
                        if (latest != null) {
                            ResumeCard(latest.title, latest.cueCount, latest.translatedCount) {
                                state.openProject(latest)
                            }
                        }
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        SectionTitle("快捷操作")
                        QuickActionGrid(
                            onImportSubtitleNew = onImportSubtitleNew,
                            onOpenProjects = { state.activeTab = AppTab.PROJECTS },
                            onOpenEditor = { state.activeTab = AppTab.EDITOR },
                            onOpenModels = { state.activeTab = AppTab.MODELS },
                        )
                    }
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (latest != null) {
                        SectionTitle("最近编辑")
                        ResumeCard(latest.title, latest.cueCount, latest.translatedCount) {
                            state.openProject(latest)
                        }
                    }
                    SectionTitle("快捷操作")
                    QuickActionGrid(
                        onImportSubtitleNew = onImportSubtitleNew,
                        onOpenProjects = { state.activeTab = AppTab.PROJECTS },
                        onOpenEditor = { state.activeTab = AppTab.EDITOR },
                        onOpenModels = { state.activeTab = AppTab.MODELS },
                    )
                }
            }
        }
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.titleMedium,
        color = LocalSfColors.text,
        fontWeight = FontWeight.SemiBold,
    )
}

@Composable
private fun StatCard(label: String, value: String, sub: String, modifier: Modifier = Modifier) {
    val c = LocalSfColors
    Card(
        modifier = modifier,
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = c.cardFill),
        border = sfBorder(c),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(label, style = MaterialTheme.typography.labelMedium, color = c.textDim)
            Text(value, style = MaterialTheme.typography.headlineSmall, color = c.text, fontWeight = FontWeight.Bold)
            Text(sub, style = MaterialTheme.typography.bodySmall, color = c.textFaint, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun ResumeCard(title: String, cueCount: Int, translatedCount: Int, onClick: () -> Unit) {
    val c = LocalSfColors
    Card(
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = c.cardFill),
        border = sfBorder(c, selected = false),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier.padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(48.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(c.accentGlass),
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Rounded.EditNote, contentDescription = null, tint = c.primary, modifier = Modifier.size(26.dp))
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(title, style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text("$cueCount 条字幕 · 已译 $translatedCount 条", style = MaterialTheme.typography.bodySmall, color = c.textDim)
            }
            Icon(Icons.Rounded.PlayArrow, contentDescription = "打开", tint = c.primary)
        }
    }
}

@Composable
private fun QuickActionGrid(
    onImportSubtitleNew: () -> Unit,
    onOpenProjects: () -> Unit,
    onOpenEditor: () -> Unit,
    onOpenModels: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
            QuickTile("导入字幕", "SRT / VTT", Icons.Rounded.UploadFile, Modifier.weight(1f), onImportSubtitleNew)
            QuickTile("稿件库", "管理项目", Icons.Rounded.FolderOpen, Modifier.weight(1f), onOpenProjects)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
            QuickTile("打开编辑", "当前稿件", Icons.Rounded.EditNote, Modifier.weight(1f), onOpenEditor)
            QuickTile("模型管理", "阶段 3 接入", Icons.Rounded.Memory, Modifier.weight(1f), onOpenModels)
        }
    }
}

@Composable
private fun QuickTile(
    title: String,
    subtitle: String,
    icon: ImageVector,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = LocalSfColors
    Card(
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = c.cardFill),
        border = sfBorder(c),
        modifier = modifier.clickable(onClick = onClick),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(icon, contentDescription = null, tint = c.primary, modifier = Modifier.size(22.dp))
            Text(title, style = MaterialTheme.typography.titleSmall, color = c.text, fontWeight = FontWeight.SemiBold)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = c.textFaint)
        }
    }
}

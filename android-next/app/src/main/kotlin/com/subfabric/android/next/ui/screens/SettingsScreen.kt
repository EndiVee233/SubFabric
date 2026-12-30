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
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.ThemeMode
import com.subfabric.android.next.ui.theme.sfBorder
import kotlin.math.roundToInt

@Composable
fun SettingsScreen(state: AppState, isWide: Boolean, windowSizeLabel: String) {
    val c = LocalSfColors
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
            Card(
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(containerColor = c.cardFill),
                border = sfBorder(c),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("关于 SubFabric Next", style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold)
                    Text("版本：0.2.0-alpha（阶段 2 原生 UI 与编辑器）", color = c.textDim, style = MaterialTheme.typography.bodySmall)
                    Text("包名：com.subfabric.android.next（可与旧版并存）", color = c.textDim, style = MaterialTheme.typography.bodySmall)
                    Text("当前窗口档位：$windowSizeLabel", color = c.primary, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}

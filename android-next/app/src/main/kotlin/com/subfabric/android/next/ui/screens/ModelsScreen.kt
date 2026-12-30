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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.sfBorder

@Composable
fun ModelsScreen(isWide: Boolean) {
    val c = LocalSfColors
    LazyColumn(
        modifier = Modifier.fillMaxSize().background(c.base),
        contentPadding = PaddingValues(horizontal = if (isWide) 24.dp else 16.dp, vertical = 18.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Text("模型与后端", style = MaterialTheme.typography.headlineSmall, color = c.text, fontWeight = FontWeight.Bold)
            Text(
                "阶段 2 已完成原生界面与字幕编辑；以下底层能力将在阶段 3 直接复用旧版 Android 的成熟服务接入。",
                style = MaterialTheme.typography.bodyMedium,
                color = c.textDim,
                modifier = Modifier.padding(top = 6.dp),
            )
        }
        item {
            ServiceRoadmapCard("视频导出与相册写入", "FFmpegKit full 8.1.9（硬件 H.264 试跑 + libopenh264 回退）· Movies/SubFabric/", "已接入 ✓")
        }
        item {
            ServiceRoadmapCard("大模型翻译与术语表", "Android Keystore AES-256-GCM 加密 · OpenAI / Anthropic 协议 · 术语表重复检测", "已接入 ✓")
        }
        item {
            ServiceRoadmapCard("本地语音识别", "复用 AsrService / VulkanAsr（Parakeet、Qwen3-ASR）", "待阶段 3 接入")
        }
        item {
            ServiceRoadmapCard("Bilibili / YouTube 下载", "复用 DownloadService / yt-dlp", "待阶段 3 接入")
        }
    }
}

@Composable
private fun ServiceRoadmapCard(title: String, desc: String, status: String) {
    val c = LocalSfColors
    Card(
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = c.cardFill),
        border = sfBorder(c),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(title, style = MaterialTheme.typography.titleMedium, color = c.text, fontWeight = FontWeight.SemiBold)
                Text(status, style = MaterialTheme.typography.labelMedium, color = c.primary)
            }
            Text(desc, style = MaterialTheme.typography.bodySmall, color = c.textDim)
        }
    }
}

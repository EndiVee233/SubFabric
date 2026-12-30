package com.subfabric.android.next

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.windowsizeclass.ExperimentalMaterial3WindowSizeClassApi
import androidx.compose.material3.windowsizeclass.WindowWidthSizeClass
import androidx.compose.material3.windowsizeclass.calculateWindowSizeClass
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.subfabric.core.util.formatTimestamp

class MainActivity : ComponentActivity() {
    @OptIn(ExperimentalMaterial3WindowSizeClassApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            val sizeClass = calculateWindowSizeClass(this)
            MaterialTheme {
                SubFabricNextApp(widthSizeClass = sizeClass.widthSizeClass)
            }
        }
    }
}

@Composable
private fun SubFabricNextApp(widthSizeClass: WindowWidthSizeClass) {
    val layoutLabel = when (widthSizeClass) {
        WindowWidthSizeClass.Compact -> "手机竖屏（底部导航）"
        WindowWidthSizeClass.Medium -> "小平板 / 横屏（侧边导航）"
        else -> "大平板（双栏工作台）"
    }
    Scaffold { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(text = "SubFabric Next", style = MaterialTheme.typography.headlineMedium)
            Text(text = "当前布局模式：$layoutLabel", modifier = Modifier.padding(top = 8.dp))
            Text(
                text = "核心字幕引擎已就绪（示例时间戳：${formatTimestamp(83.456)}）",
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.padding(top = 4.dp),
            )
        }
    }
}

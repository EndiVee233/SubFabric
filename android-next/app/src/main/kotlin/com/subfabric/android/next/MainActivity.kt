package com.subfabric.android.next

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.windowsizeclass.ExperimentalMaterial3WindowSizeClassApi
import androidx.compose.material3.windowsizeclass.WindowWidthSizeClass
import androidx.compose.material3.windowsizeclass.calculateWindowSizeClass
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.subfabric.android.next.data.DownloadSettingsRepository
import com.subfabric.android.next.data.LlmRepository
import com.subfabric.android.next.data.ModelRepository
import com.subfabric.android.next.data.ModelSpec
import com.subfabric.android.next.data.ProjectRepository
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.state.AppTab
import com.subfabric.android.next.state.ExportFormat
import com.subfabric.android.next.ui.harmony.FloatingGlassTabBar
import com.subfabric.android.next.ui.harmony.GlassCard
import com.subfabric.android.next.ui.harmony.GlassDialogScrim
import com.subfabric.android.next.ui.harmony.GlassPillButton
import com.subfabric.android.next.ui.harmony.HarmonyDims
import com.subfabric.android.next.ui.harmony.ImmersiveBackground
import com.subfabric.android.next.ui.harmony.SfBp
import com.subfabric.android.next.ui.screens.EditorScreen
import com.subfabric.android.next.ui.screens.HomeScreen
import com.subfabric.android.next.ui.screens.ModelsScreen
import com.subfabric.android.next.ui.screens.ProjectsScreen
import com.subfabric.android.next.ui.screens.SettingsScreen
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.SubFabricTheme
import com.subfabric.android.next.ui.theme.ThemeMode
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    @OptIn(ExperimentalMaterial3WindowSizeClassApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val repo = ProjectRepository(applicationContext)
        val llmRepo = LlmRepository(applicationContext)
        val modelRepo = ModelRepository(applicationContext)
        val dlRepo = DownloadSettingsRepository(applicationContext)
        val appState = AppState(repo, llmRepo, modelRepo, dlRepo)

        setContent {
            val sizeClass = calculateWindowSizeClass(this)
            val isDark = when (appState.themeMode) {
                ThemeMode.SYSTEM -> isSystemInDarkTheme()
                ThemeMode.LIGHT -> false
                ThemeMode.DARK -> true
            }
            LaunchedEffect(isDark) {
                val style = if (isDark) {
                    SystemBarStyle.dark(Color.Transparent.toArgb())
                } else {
                    SystemBarStyle.light(Color.Transparent.toArgb(), Color.Transparent.toArgb())
                }
                enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
            }
            SubFabricTheme(mode = appState.themeMode) {
                SubFabricNextRoot(
                    state = appState,
                    widthSizeClass = sizeClass.widthSizeClass,
                    onPersistReadPermission = { uri ->
                        runCatching {
                            contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }
                    },
                )
            }
        }
    }
}

@Composable
private fun SubFabricNextRoot(
    state: AppState,
    widthSizeClass: WindowWidthSizeClass,
    onPersistReadPermission: (android.net.Uri) -> Unit,
) {
    val c = LocalSfColors
    val bp = when (widthSizeClass) {
        WindowWidthSizeClass.Compact -> SfBp.SM
        WindowWidthSizeClass.Medium -> SfBp.MD
        else -> SfBp.LG
    }
    val dims = remember(bp) { HarmonyDims.of(bp) }
    val sizeLabel = when (bp) {
        SfBp.SM -> "SM（手机竖屏）"
        SfBp.MD -> "MD（折叠屏 / 小平板）"
        SfBp.LG -> "LG（平板 / 宽屏）"
    }

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    var barHidden by remember { mutableStateOf(false) }

    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    LaunchedEffect(state.pendingMessage) {
        val msg = state.pendingMessage ?: return@LaunchedEffect
        state.consumeMessage()
        snackbarHostState.showSnackbar(msg)
    }
    LaunchedEffect(state.activeTab) {
        barHidden = false
    }

    var importIntoActive by remember { mutableStateOf(false) }
    var pendingExportFormat by remember { mutableStateOf<ExportFormat?>(null) }
    var showCreateDialog by remember { mutableStateOf(false) }
    var newProjectTitle by remember { mutableStateOf("") }
    var pendingImportModel by remember { mutableStateOf<ModelSpec?>(null) }

    val modelPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val spec = pendingImportModel
        if (uri != null && spec != null) {
            scope.launch { state.importLocalModel(spec, uri) }
        }
        pendingImportModel = null
    }
    val subtitlePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) state.importSubtitlesIntoNewOrActive(uri, intoActive = importIntoActive)
    }
    val videoPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            onPersistReadPermission(uri)
            state.attachVideoToActive(uri)
        }
    }
    val exportCreator = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { uri ->
        val fmt = pendingExportFormat
        if (uri != null && fmt != null) state.exportToUri(uri, fmt)
        pendingExportFormat = null
    }

    val launchSubtitleImport = { intoActive: Boolean ->
        importIntoActive = intoActive
        subtitlePicker.launch(arrayOf("text/*", "application/x-subrip", "application/octet-stream"))
    }
    val launchExport = { fmt: ExportFormat ->
        pendingExportFormat = fmt
        val base = (state.activeProject?.title ?: "subtitle").replace(Regex("[\\\\/:*?\"<>|]"), "_")
        exportCreator.launch("$base.${fmt.extension}")
    }

    // 编辑器全屏模态覆盖时，拦截系统返回键收起编辑页（对齐 HarmonyOS Index.ets）
    BackHandler(enabled = state.editorOpen) {
        state.editorOpen = false
    }

    Box(modifier = Modifier.fillMaxSize()) {
        // 全局沉浸流光背景（铺满状态栏与导航条下方）
        ImmersiveBackground()

        // 四大分区主内容（主页 / 项目 / 模型 / 设置）
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(top = statusTop),
        ) {
            AnimatedContent(
                targetState = state.activeTab,
                transitionSpec = {
                    (fadeIn(tween(220)) + scaleIn(initialScale = 0.985f, animationSpec = tween(220))) togetherWith
                        fadeOut(tween(150))
                },
                label = "tabContent",
            ) { tab ->
                when (tab) {
                    AppTab.HOME -> HomeScreen(
                        state = state,
                        dims = dims,
                        onImportSubtitleNew = { launchSubtitleImport(false) },
                        onCreateProject = {
                            newProjectTitle = ""
                            showCreateDialog = true
                        },
                        onOpenDownload = {
                            state.openDownloadDialogRequest = true
                            state.activeTab = AppTab.PROJECTS
                        },
                        onBarCollapse = { barHidden = it },
                    )
                    AppTab.PROJECTS -> ProjectsScreen(
                        state = state,
                        dims = dims,
                        onImportSubtitleNew = { launchSubtitleImport(false) },
                        onCreateProject = {
                            newProjectTitle = ""
                            showCreateDialog = true
                        },
                        onBarCollapse = { barHidden = it },
                    )
                    AppTab.MODELS -> ModelsScreen(
                        state = state,
                        dims = dims,
                        onImportLocalModel = { spec ->
                            pendingImportModel = spec
                            modelPicker.launch(arrayOf("application/octet-stream", "*/*"))
                        },
                        onBarCollapse = { barHidden = it },
                    )
                    AppTab.SETTINGS -> SettingsScreen(
                        state = state,
                        dims = dims,
                        windowSizeLabel = sizeLabel,
                        onBarCollapse = { barHidden = it },
                    )
                }
            }
        }

        // HarmonyOS 同款悬浮玻璃胶囊底栏（滚动自动收起）
        FloatingGlassTabBar(
            activeTab = state.activeTab,
            dims = dims,
            hidden = barHidden || state.editorOpen,
            onSelect = { tab ->
                barHidden = false
                state.activeTab = tab
            },
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = navBottom + 10.dp),
        )

        // 全屏模态编辑页（对齐 HarmonyOS bindContentCover + springMotion）
        AnimatedVisibility(
            visible = state.editorOpen,
            enter = fadeIn(tween(240)) + scaleIn(
                initialScale = 0.94f,
                animationSpec = spring(dampingRatio = 0.85f, stiffness = Spring.StiffnessMediumLow),
            ) + slideInVertically(
                initialOffsetY = { it / 16 },
                animationSpec = spring(dampingRatio = 0.85f, stiffness = Spring.StiffnessMediumLow),
            ),
            exit = fadeOut(tween(180)) + scaleOut(
                targetScale = 0.95f,
                animationSpec = tween(180),
            ) + slideOutVertically(
                targetOffsetY = { it / 18 },
                animationSpec = tween(180),
            ),
        ) {
            Box(modifier = Modifier.fillMaxSize()) {
                ImmersiveBackground()
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(top = statusTop, bottom = navBottom),
                ) {
                    EditorScreen(
                        state = state,
                        dims = dims,
                        onClose = { state.editorOpen = false },
                        onPickVideo = { videoPicker.launch(arrayOf("video/*")) },
                        onImportSubtitleIntoActive = { launchSubtitleImport(true) },
                        onExport = launchExport,
                    )
                }
            }
        }

        // 全局轻提示（避开悬浮底栏）
        SnackbarHost(
            hostState = snackbarHostState,
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = if (state.editorOpen) navBottom + 16.dp else navBottom + dims.floatingBarHeight + 20.dp, start = 20.dp, end = 20.dp),
        ) { data ->
            Snackbar(
                snackbarData = data,
                containerColor = c.panelFill,
                contentColor = c.text,
            )
        }

        // 新建稿件玻璃弹窗
        if (showCreateDialog) {
            GlassDialogScrim(onDismiss = { showCreateDialog = false }) {
                GlassCard(
                    radius = dims.radiusCard,
                    padding = 22.dp,
                    modifier = Modifier
                        .padding(horizontal = 24.dp)
                        .widthIn(max = 420.dp)
                        .fillMaxWidth(),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        Text("新建稿件", color = c.text, fontSize = dims.titleSp, fontWeight = FontWeight.SemiBold)
                        OutlinedTextField(
                            value = newProjectTitle,
                            onValueChange = { newProjectTitle = it },
                            label = { Text("稿件标题") },
                            placeholder = { Text("例如：第 01 期 双语精翻") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            GlassPillButton(
                                label = "取消",
                                modifier = Modifier.weight(1f),
                                onClick = { showCreateDialog = false },
                            )
                            GlassPillButton(
                                label = "创建并打开",
                                primary = true,
                                modifier = Modifier.weight(1f),
                                onClick = {
                                    state.createNewProject(newProjectTitle)
                                    showCreateDialog = false
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

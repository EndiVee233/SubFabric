package com.subfabric.android.next

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Memory
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import kotlinx.coroutines.launch
import com.subfabric.android.next.data.DownloadSettingsRepository
import com.subfabric.android.next.data.ModelRepository
import com.subfabric.android.next.data.ModelSpec
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import com.subfabric.android.next.data.ProjectRepository
import com.subfabric.android.next.state.AppState
import com.subfabric.android.next.state.AppTab
import com.subfabric.android.next.state.ExportFormat
import com.subfabric.android.next.ui.screens.EditorScreen
import com.subfabric.android.next.ui.screens.HomeScreen
import com.subfabric.android.next.ui.screens.ModelsScreen
import com.subfabric.android.next.ui.screens.ProjectsScreen
import com.subfabric.android.next.ui.screens.SettingsScreen
import com.subfabric.android.next.ui.theme.LocalSfColors
import com.subfabric.android.next.ui.theme.SubFabricTheme
import com.subfabric.android.next.ui.theme.ThemeMode

class MainActivity : ComponentActivity() {
    @OptIn(ExperimentalMaterial3WindowSizeClassApi::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val repo = ProjectRepository(applicationContext)
        val llmRepo = com.subfabric.android.next.data.LlmRepository(applicationContext)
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
    val isWide = widthSizeClass != WindowWidthSizeClass.Compact
    val sizeLabel = when (widthSizeClass) {
        WindowWidthSizeClass.Compact -> "Compact（手机竖屏）"
        WindowWidthSizeClass.Medium -> "Medium（小平板 / 横屏）"
        else -> "Expanded（大平板 / 宽屏）"
    }

    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    LaunchedEffect(state.pendingMessage) {
        val msg = state.pendingMessage ?: return@LaunchedEffect
        state.consumeMessage()
        snackbarHostState.showSnackbar(msg)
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

    val navIcon = @Composable { tab: AppTab ->
        when (tab) {
            AppTab.HOME -> Icons.Rounded.Home
            AppTab.PROJECTS -> Icons.Rounded.Folder
            AppTab.EDITOR -> Icons.Rounded.EditNote
            AppTab.MODELS -> Icons.Rounded.Memory
            AppTab.SETTINGS -> Icons.Rounded.Settings
        }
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

    Scaffold(
        containerColor = c.base,
        snackbarHost = { SnackbarHost(snackbarHostState) },
        bottomBar = {
            if (!isWide) {
                NavigationBar(containerColor = c.panelFill) {
                    AppTab.entries.forEach { tab ->
                        NavigationBarItem(
                            selected = state.activeTab == tab,
                            onClick = { state.activeTab = tab },
                            icon = { Icon(navIcon(tab), contentDescription = tab.label) },
                            label = { Text(tab.label) },
                        )
                    }
                }
            }
        },
    ) { innerPadding ->
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            if (isWide) {
                NavigationRail(containerColor = c.panelFill) {
                    AppTab.entries.forEach { tab ->
                        NavigationRailItem(
                            selected = state.activeTab == tab,
                            onClick = { state.activeTab = tab },
                            icon = { Icon(navIcon(tab), contentDescription = tab.label) },
                            label = { Text(tab.label) },
                        )
                    }
                }
            }
            Box(modifier = Modifier.weight(1f).fillMaxSize()) {
                when (state.activeTab) {
                    AppTab.HOME -> HomeScreen(
                        state = state,
                        isWide = isWide,
                        onImportSubtitleNew = { launchSubtitleImport(false) },
                        onCreateProject = {
                            newProjectTitle = ""
                            showCreateDialog = true
                        },
                    )
                    AppTab.PROJECTS -> ProjectsScreen(
                        state = state,
                        isWide = isWide,
                        onImportSubtitleNew = { launchSubtitleImport(false) },
                        onCreateProject = {
                            newProjectTitle = ""
                            showCreateDialog = true
                        },
                    )
                    AppTab.EDITOR -> EditorScreen(
                        state = state,
                        isWide = isWide,
                        onPickVideo = { videoPicker.launch(arrayOf("video/*")) },
                        onImportSubtitleIntoActive = { launchSubtitleImport(true) },
                        onExport = launchExport,
                    )
                    AppTab.MODELS -> ModelsScreen(
                        state = state,
                        isWide = isWide,
                        onImportLocalModel = { spec ->
                            pendingImportModel = spec
                            modelPicker.launch(arrayOf("application/octet-stream", "*/*"))
                        },
                    )
                    AppTab.SETTINGS -> SettingsScreen(state = state, isWide = isWide, windowSizeLabel = sizeLabel)
                }
            }
        }
    }

    if (showCreateDialog) {
        AlertDialog(
            onDismissRequest = { showCreateDialog = false },
            containerColor = c.panelFill,
            title = { Text("新建稿件", color = c.text) },
            text = {
                OutlinedTextField(
                    value = newProjectTitle,
                    onValueChange = { newProjectTitle = it },
                    label = { Text("稿件标题") },
                    placeholder = { Text("例如：第 01 期 双语精翻") },
                    singleLine = true,
                )
            },
            confirmButton = {
                Button(onClick = {
                    state.createNewProject(newProjectTitle)
                    showCreateDialog = false
                }) { Text("创建") }
            },
            dismissButton = {
                TextButton(onClick = { showCreateDialog = false }) { Text("取消") }
            },
        )
    }
}

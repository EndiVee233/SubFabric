package com.subfabric.android.next.state

import android.content.Context
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.subfabric.android.next.data.AsrRunner
import com.subfabric.android.next.data.DownloadPrefs
import com.subfabric.android.next.data.DownloadSettingsRepository
import com.subfabric.android.next.data.GalleryExporter
import com.subfabric.android.next.data.LlmConfig
import com.subfabric.android.next.data.LlmRepository
import com.subfabric.android.next.data.ModelRepository
import com.subfabric.android.next.data.ModelSpec
import com.subfabric.android.next.data.ModelStatus
import com.subfabric.android.next.data.ProjectMeta
import com.subfabric.android.next.data.ProjectPrefs
import com.subfabric.android.next.data.ProjectRepository
import com.subfabric.android.next.data.VideoBurnExporter
import com.subfabric.android.next.data.VideoDownloadRunner
import com.subfabric.android.next.ui.theme.ThemeMode
import com.subfabric.core.model.Cue
import com.subfabric.core.subtitle.AssExportOptions
import com.subfabric.core.subtitle.buildBatchTranslatePrompt
import com.subfabric.core.subtitle.parseBatchTranslateReply
import com.subfabric.core.subtitle.parseGlossaryWithDuplicates
import com.subfabric.core.subtitle.writeAss
import com.subfabric.core.subtitle.writeJson
import com.subfabric.core.subtitle.writeKaraokeAss
import com.subfabric.core.subtitle.writeSrt
import com.subfabric.core.subtitle.writeVtt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.max

enum class AppTab(val label: String) {
    HOME("主页"),
    PROJECTS("项目"),
    MODELS("模型"),
    SETTINGS("设置"),
}

enum class ExportFormat(val label: String, val extension: String, val mimeType: String, val desc: String) {
    SRT_BILINGUAL("双语 SRT", "srt", "application/x-subrip", "译文在上、原文在下，通用播放器兼容"),
    SRT_ZH("单语 SRT（译文优先）", "srt", "application/x-subrip", "优先输出译文，空行自动回退原文"),
    VTT("WebVTT", "vtt", "text/vtt", "适合网页与移动端播放器"),
    ASS("ASS 字幕", "ass", "text/x-ssa", "双样式轨（Main / Sub），保留描边与字号"),
    ASS_KARAOKE("ASS 逐词卡拉 OK", "ass", "text/x-ssa", "按逐词时间戳生成高亮跟随事件"),
    JSON("逐词 JSON", "json", "application/json", "保留完整元数据与逐词时间戳"),
}

class AppState(
    private val repo: ProjectRepository,
    val llmRepo: LlmRepository? = null,
    val modelRepo: ModelRepository? = null,
    val downloadSettingsRepo: DownloadSettingsRepository? = null,
) {
    var activeTab by mutableStateOf(AppTab.HOME)
    var editorOpen by mutableStateOf(false)
    var openDownloadDialogRequest by mutableStateOf(false)
    var projects by mutableStateOf<List<ProjectMeta>>(emptyList())
    var activeProject by mutableStateOf<ProjectMeta?>(null)
    var cues by mutableStateOf<List<Cue>>(emptyList())
    var selectedCueIndex by mutableIntStateOf(-1)
    var playbackMs by mutableLongStateOf(0L)
    var seekRequestMs by mutableStateOf<Long?>(null)
    var pendingMessage by mutableStateOf<String?>(null)

    var themeMode by mutableStateOf(ThemeMode.SYSTEM)
    var overlayFontSp by mutableIntStateOf(16)
    var showSourceInOverlay by mutableStateOf(true)

    var llmConfig by mutableStateOf(LlmConfig())
    var isTranslating by mutableStateOf(false)
    var translateStatus by mutableStateOf("")
    @Volatile
    private var translateCancelled = false

    var isExportingVideo by mutableStateOf(false)
    var videoExportPct by mutableStateOf(0f)
    var videoExportStatus by mutableStateOf("")
    private var activeVideoExporter: VideoBurnExporter? = null

    var modelStatuses by mutableStateOf<List<ModelStatus>>(emptyList())
    var activeModelId by mutableStateOf<String?>(null)
    var modelProgress by mutableStateOf(0f)
    var modelStatusText by mutableStateOf("")

    var isRecognizing by mutableStateOf(false)
    var asrPct by mutableStateOf(0f)
    var asrStatus by mutableStateOf("")
    var gpuStatusText by mutableStateOf("点击探测本机 Vulkan 状态")
    private var activeAsrRunner: AsrRunner? = null

    var downloadPrefs by mutableStateOf(DownloadPrefs())
    var isDownloadingVideo by mutableStateOf(false)
    var downloadPct by mutableStateOf(0f)
    var downloadStage by mutableStateOf("")
    private var activeDownloader: VideoDownloadRunner? = null

    // 搜索 / 替换状态（保留当前命中位置，修复桌面版历史跳回第一处的问题）
    var searchQuery by mutableStateOf("")
    var replaceQuery by mutableStateOf("")
    var activeMatchCursor by mutableIntStateOf(-1)

    private val undoStack = ArrayDeque<List<Cue>>()
    var canUndo by mutableStateOf(false)
        private set

    init {
        val prefs = repo.loadPrefs()
        themeMode = runCatching { ThemeMode.valueOf(prefs.themeMode) }.getOrDefault(ThemeMode.SYSTEM)
        overlayFontSp = prefs.overlayFontSp
        showSourceInOverlay = prefs.showSourceInOverlay
        llmRepo?.let { llmConfig = it.loadPublicConfig() }
        downloadSettingsRepo?.let { downloadPrefs = it.load() }
        refreshModels()

        repo.ensureDemoProject()
        refreshProjects()
        projects.firstOrNull()?.let { openProject(it, switchToEditor = false) }
    }

    fun refreshProjects() {
        projects = repo.listProjects()
    }

    fun notify(msg: String) {
        pendingMessage = msg
    }

    fun consumeMessage() {
        pendingMessage = null
    }

    fun openProject(meta: ProjectMeta, switchToEditor: Boolean = true) {
        activeProject = meta
        cues = repo.loadCues(meta.id)
        selectedCueIndex = if (cues.isNotEmpty()) 0 else -1
        playbackMs = 0L
        undoStack.clear()
        canUndo = false
        activeMatchCursor = -1
        if (switchToEditor) editorOpen = true
    }

    fun createNewProject(title: String, videoUri: String = "", videoName: String = "", initialCues: List<Cue> = emptyList()) {
        val meta = repo.createProject(title, videoUri, videoName, initialCues)
        refreshProjects()
        openProject(meta, switchToEditor = true)
        notify("已创建稿件：${meta.title}")
    }

    fun renameProject(meta: ProjectMeta, newTitle: String) {
        val updated = repo.renameProject(meta, newTitle)
        if (activeProject?.id == updated.id) activeProject = updated
        refreshProjects()
        notify("已重命名为「${updated.title}」")
    }

    fun deleteProject(meta: ProjectMeta) {
        repo.deleteProject(meta.id)
        refreshProjects()
        if (activeProject?.id == meta.id) {
            val next = projects.firstOrNull()
            if (next != null) {
                openProject(next, switchToEditor = false)
            } else {
                activeProject = null
                cues = emptyList()
                selectedCueIndex = -1
                editorOpen = false
            }
        }
        notify("已删除稿件：${meta.title}")
    }

    fun attachVideoToActive(uri: Uri) {
        val proj = activeProject ?: return
        val name = repo.queryDisplayName(uri) ?: "video.mp4"
        val updated = repo.saveProject(proj.copy(videoUri = uri.toString(), videoName = name), cues)
        activeProject = updated
        refreshProjects()
        notify("已关联视频：$name")
    }

    fun importSubtitlesIntoNewOrActive(uri: Uri, intoActive: Boolean) {
        runCatching {
            val (name, imported) = repo.importSubtitlesFromUri(uri)
            if (intoActive && activeProject != null) {
                pushUndo()
                cues = imported.mapIndexed { i, c -> c.copy(index = i + 1) }
                selectedCueIndex = if (cues.isNotEmpty()) 0 else -1
                persistActive()
                notify("已导入 ${cues.size} 条字幕：$name")
            } else {
                val baseTitle = name.substringBeforeLast('.')
                createNewProject(baseTitle, initialCues = imported)
            }
        }.onFailure { e ->
            notify("导入失败：${e.message}")
        }
    }

    fun buildExportContent(format: ExportFormat): String {
        val proj = activeProject
        return when (format) {
            ExportFormat.SRT_BILINGUAL -> writeSrt(cues, bilingual = true)
            ExportFormat.SRT_ZH -> writeSrt(cues, bilingual = false, preferSource = false)
            ExportFormat.VTT -> writeVtt(cues)
            ExportFormat.ASS -> writeAss(cues, AssExportOptions(useTranslation = true, secondLine = true))
            ExportFormat.ASS_KARAOKE -> writeKaraokeAss(cues, AssExportOptions(useTranslation = false, secondLine = true))
            ExportFormat.JSON -> writeJson(cues, mapOf("title" to (proj?.title ?: "SubFabric")))
        }
    }

    fun exportToUri(uri: Uri, format: ExportFormat) {
        runCatching {
            repo.writeTextToUri(uri, buildExportContent(format))
            notify("已导出 ${format.label}")
        }.onFailure { e ->
            notify("导出失败：${e.message}")
        }
    }

    fun exportToDownloads(context: Context, format: ExportFormat) {
        val base = (activeProject?.title ?: "subtitle").replace(Regex("[\\\\/:*?\"<>|]"), "_")
        runCatching {
            val saved = GalleryExporter.saveSubtitleToDownloads(context, "$base.${format.extension}", buildExportContent(format), format.mimeType)
            notify("已保存到 $saved")
        }.onFailure { e ->
            notify("保存失败：${e.message}")
        }
    }

    fun cancelVideoExport() {
        activeVideoExporter?.cancel()
    }

    fun refreshModels() {
        modelRepo?.let { modelStatuses = it.statusList() }
    }

    fun cancelModelTask() {
        modelRepo?.cancelActive()
    }

    suspend fun downloadModel(spec: ModelSpec) {
        val mr = modelRepo ?: return
        if (activeModelId != null) return
        activeModelId = spec.id
        modelProgress = 0f
        modelStatusText = "正在连接…"
        try {
            withContext(Dispatchers.IO) {
                mr.download(spec) { pct, msg ->
                    modelProgress = pct
                    modelStatusText = msg
                }
            }
            notify("模型已下载并通过校验：${spec.name}")
        } catch (e: Exception) {
            notify("${spec.name}：${e.message}")
        } finally {
            activeModelId = null
            modelProgress = 0f
            modelStatusText = ""
            refreshModels()
        }
    }

    suspend fun importLocalModel(spec: ModelSpec, uri: Uri) {
        val mr = modelRepo ?: return
        if (activeModelId != null) return
        activeModelId = spec.id
        modelProgress = 0f
        modelStatusText = "准备导入…"
        try {
            withContext(Dispatchers.IO) {
                mr.importLocal(spec, uri) { pct, msg ->
                    modelProgress = pct
                    modelStatusText = msg
                }
            }
            notify("模型导入成功：${spec.name}")
        } catch (e: Exception) {
            notify("导入失败：${e.message}")
        } finally {
            activeModelId = null
            modelProgress = 0f
            modelStatusText = ""
            refreshModels()
        }
    }

    suspend fun verifyModel(spec: ModelSpec) {
        val mr = modelRepo ?: return
        if (activeModelId != null) return
        activeModelId = spec.id
        modelProgress = 0.5f
        modelStatusText = "正在校验 SHA-256…"
        try {
            val ok = withContext(Dispatchers.IO) { mr.verifyInstalled(spec) }
            notify(if (ok) "${spec.name} 校验通过 ✓" else "${spec.name} 文件损坏，请重新下载")
        } finally {
            activeModelId = null
            modelProgress = 0f
            modelStatusText = ""
            refreshModels()
        }
    }

    fun deleteModel(spec: ModelSpec) {
        modelRepo?.delete(spec)
        refreshModels()
        notify("已删除模型：${spec.name}")
    }

    fun probeGpu(context: Context) {
        gpuStatusText = runCatching { AsrRunner(context.applicationContext).probeGpu() }
            .getOrElse { "探测失败：${it.message}" }
    }

    fun cancelAsr() {
        activeAsrRunner?.cancel()
    }

    suspend fun recognizeActiveProject(context: Context) {
        val proj = activeProject ?: return
        if (proj.videoUri.isBlank()) {
            notify("请先在编辑器关联本地视频")
            return
        }
        val readyModel = modelStatuses.firstOrNull {
            it.installed && it.spec.id != "qwen3-forced-aligner-android"
        }?.spec
        if (readyModel == null) {
            notify("请先在「模型」页下载或导入 Parakeet / Qwen3-ASR 模型")
            activeTab = AppTab.MODELS
            return
        }
        if (isRecognizing) return
        val runner = AsrRunner(context.applicationContext)
        activeAsrRunner = runner
        isRecognizing = true
        asrPct = 0f
        asrStatus = "正在准备语音识别…"
        try {
            val recognized = withContext(Dispatchers.IO) {
                runner.transcribeVideo(Uri.parse(proj.videoUri), readyModel) { pct, msg ->
                    asrPct = pct
                    asrStatus = msg
                }
            }
            pushUndo()
            cues = recognized.mapIndexed { i, c -> c.copy(index = i + 1) }
            selectedCueIndex = if (cues.isNotEmpty()) 0 else -1
            persistActive()
            notify("语音识别完成：共 ${cues.size} 条字幕（${readyModel.name}）")
        } catch (e: Exception) {
            notify("语音识别失败：${e.message}")
        } finally {
            activeAsrRunner = null
            isRecognizing = false
            asrPct = 0f
            asrStatus = ""
        }
    }

    fun saveDownloadPrefs(
        quality: String,
        proxy: String,
        biliCookie: String? = null,
        youtubeCookies: String? = null,
        clearBili: Boolean = false,
        clearYoutube: Boolean = false,
    ) {
        val dr = downloadSettingsRepo ?: return
        runCatching {
            downloadPrefs = dr.save(quality, proxy, biliCookie, youtubeCookies, clearBili, clearYoutube)
            notify("已保存下载设置（Cookie 已加密存储）")
        }.onFailure { e ->
            notify("保存失败：${e.message}")
        }
    }

    fun cancelVideoDownload() {
        activeDownloader?.cancel()
    }

    suspend fun downloadVideoAsProject(context: Context, url: String, quality: String) {
        val dr = downloadSettingsRepo ?: return
        if (isDownloadingVideo) return
        val runner = VideoDownloadRunner(context.applicationContext, dr)
        activeDownloader = runner
        isDownloadingVideo = true
        downloadPct = 0f
        downloadStage = "正在准备下载…"
        try {
            val res = withContext(Dispatchers.IO) {
                runner.download(url, quality) { pct, stage ->
                    downloadPct = pct
                    downloadStage = stage
                }
            }
            createNewProject(
                title = res.title,
                videoUri = VideoDownloadRunner.fileUri(res.videoFile).toString(),
                videoName = res.videoFile.name,
            )
        } catch (e: Exception) {
            notify("视频下载失败：${e.message}")
        } finally {
            activeDownloader = null
            isDownloadingVideo = false
            downloadPct = 0f
            downloadStage = ""
        }
    }

    suspend fun exportBurnedVideo(context: Context) {
        val proj = activeProject ?: return
        if (proj.videoUri.isBlank()) {
            notify("请先在编辑器中关联本地视频")
            return
        }
        if (cues.isEmpty()) {
            notify("当前稿件还没有字幕")
            return
        }
        if (isExportingVideo) return
        val ass = writeAss(cues, AssExportOptions(useTranslation = true, secondLine = showSourceInOverlay))
        val exporter = VideoBurnExporter(context.applicationContext)
        activeVideoExporter = exporter
        isExportingVideo = true
        videoExportPct = 0f
        videoExportStatus = "正在启动压制…"
        try {
            val saved = withContext(Dispatchers.IO) {
                exporter.exportToGallery(
                    videoUri = Uri.parse(proj.videoUri),
                    title = proj.title,
                    assContent = ass,
                    onProgress = { pct, msg ->
                        videoExportPct = pct
                        videoExportStatus = msg
                    },
                )
            }
            notify("视频已导出至相册：$saved")
        } catch (e: Exception) {
            notify("视频导出失败：${e.message}")
        } finally {
            activeVideoExporter = null
            isExportingVideo = false
            videoExportPct = 0f
            videoExportStatus = ""
        }
    }

    fun saveLlmConfig(cfg: LlmConfig, newApiKey: String? = null, clearApiKey: Boolean = false) {
        val lr = llmRepo ?: return
        runCatching {
            llmConfig = lr.saveConfig(cfg, newApiKey, clearApiKey)
            notify("已保存翻译配置（API Key 已加密存储）")
        }.onFailure { e ->
            notify("保存失败：${e.message}")
        }
    }

    suspend fun testLlmConnection(): String {
        val lr = llmRepo ?: return "LLM 服务未初始化"
        return withContext(Dispatchers.IO) {
            runCatching {
                val reply = lr.chat("你是测试助手", "只回复 ok", maxTokens = 256)
                "连接成功，模型回复：${reply.take(40)}"
            }.getOrElse { e -> "连接失败：${e.message}" }
        }
    }

    fun cancelTranslation() {
        translateCancelled = true
        llmRepo?.cancelActive()
    }

    suspend fun translateMissingCues(onlyIndex: Int? = null) {
        val lr = llmRepo ?: return notify("LLM 服务未初始化")
        if (isTranslating) return
        val targets = if (onlyIndex != null && onlyIndex in cues.indices) {
            listOf(onlyIndex)
        } else {
            cues.indices.filter { i -> cues[i].sourceText.isNotBlank() && cues[i].targetText.isBlank() }
        }
        if (targets.isEmpty()) {
            notify("没有需要翻译的空译文行")
            return
        }
        isTranslating = true
        translateCancelled = false
        translateStatus = "准备翻译 ${targets.size} 行…"
        val glossary = parseGlossaryWithDuplicates(llmConfig.glossary).terms
        val batchSize = llmConfig.batchSize.coerceIn(5, 60)
        var doneCount = 0
        try {
            pushUndo()
            for (chunk in targets.chunked(batchSize)) {
                if (translateCancelled) break
                translateStatus = "正在翻译 $doneCount / ${targets.size}…"
                val firstIdx = chunk.first()
                val ctxLines = if (firstIdx > 0) {
                    cues.subList(max(0, firstIdx - 2), firstIdx).map { it.sourceText }
                } else {
                    emptyList()
                }
                val (sys, user) = buildBatchTranslatePrompt(
                    lines = chunk.map { cues[it].sourceText },
                    glossary = glossary,
                    context = ctxLines,
                    customPrompt = llmConfig.prompt,
                )
                val reply = withContext(Dispatchers.IO) { lr.chat(sys, user) }
                if (translateCancelled) break
                val parsed = parseBatchTranslateReply(reply, chunk.size)
                val updated = cues.toMutableList()
                chunk.forEachIndexed { localIdx, cueIdx ->
                    val zh = parsed[localIdx]
                    if (!zh.isNullOrBlank()) {
                        updated[cueIdx] = updated[cueIdx].copy(targetText = zh)
                        doneCount++
                    }
                }
                cues = updated
                persistActive()
            }
            notify(if (translateCancelled) "已停止翻译（已完成 $doneCount 行）" else "翻译完成：共写入 $doneCount 行")
        } catch (e: Exception) {
            notify("翻译出错：${e.message}")
        } finally {
            isTranslating = false
            translateStatus = ""
        }
    }

    // ── 字幕编辑操作（均带自动持久化 + 撤销栈） ──

    private fun pushUndo() {
        undoStack.addLast(cues.map { it.clone() })
        if (undoStack.size > 20) undoStack.removeFirst()
        canUndo = undoStack.isNotEmpty()
    }

    private fun persistActive() {
        val proj = activeProject ?: return
        val normalized = cues.mapIndexed { i, c -> c.copy(index = i + 1) }
        cues = normalized
        val saved = repo.saveProject(proj, normalized)
        activeProject = saved
        refreshProjects()
    }

    fun undo() {
        val prev = undoStack.removeLastOrNull() ?: return
        canUndo = undoStack.isNotEmpty()
        cues = prev
        if (selectedCueIndex >= cues.size) selectedCueIndex = cues.lastIndex
        persistActive()
        notify("已撤销上一步")
    }

    fun updateCueText(index: Int, sourceText: String, targetText: String) {
        if (index !in cues.indices) return
        val old = cues[index]
        if (old.sourceText == sourceText && old.targetText == targetText) return
        pushUndo()
        cues = cues.toMutableList().also {
            it[index] = old.copy(sourceText = sourceText, targetText = targetText, edited = true)
        }
        persistActive()
    }

    fun nudgeCueTime(index: Int, startDelta: Double, endDelta: Double) {
        if (index !in cues.indices) return
        val old = cues[index]
        val ns = max(0.0, old.start + startDelta)
        val ne = max(ns + 0.1, old.end + endDelta)
        pushUndo()
        cues = cues.toMutableList().also {
            it[index] = old.copy(start = ns, end = ne, edited = true)
        }
        persistActive()
    }

    fun addCueAfter(index: Int) {
        pushUndo()
        val insertAt = if (index in cues.indices) index + 1 else cues.size
        val start = if (index in cues.indices) cues[index].end + 0.1 else (playbackMs / 1000.0)
        val newCue = Cue(insertAt + 1, start, start + 2.0, "", "", edited = true)
        cues = cues.toMutableList().also { it.add(insertAt, newCue) }
        selectedCueIndex = insertAt
        persistActive()
        notify("已新增第 ${insertAt + 1} 条字幕")
    }

    fun splitCue(index: Int) {
        if (index !in cues.indices) return
        val c = cues[index]
        val mid = (c.start + c.end) / 2.0
        val (s1, s2) = splitStringMid(c.sourceText)
        val (t1, t2) = splitStringMid(c.targetText)
        pushUndo()
        val first = c.copy(end = max(c.start + 0.1, mid), sourceText = s1, targetText = t1, edited = true, words = mutableListOf())
        val second = c.copy(start = first.end, sourceText = s2, targetText = t2, edited = true, words = mutableListOf())
        cues = cues.toMutableList().also {
            it[index] = first
            it.add(index + 1, second)
        }
        selectedCueIndex = index
        persistActive()
        notify("已拆分为两条")
    }

    fun mergeWithNext(index: Int) {
        if (index !in 0 until cues.lastIndex) return
        val a = cues[index]
        val b = cues[index + 1]
        pushUndo()
        val mergedSrc = listOf(a.sourceText.trim(), b.sourceText.trim()).filter { it.isNotEmpty() }.joinToString(" ")
        val mergedTgt = listOf(a.targetText.trim(), b.targetText.trim()).filter { it.isNotEmpty() }.joinToString(" ")
        val merged = a.copy(
            end = max(a.end, b.end),
            sourceText = mergedSrc,
            targetText = mergedTgt,
            edited = true,
            words = (a.words + b.words).toMutableList(),
        )
        cues = cues.toMutableList().also {
            it[index] = merged
            it.removeAt(index + 1)
        }
        selectedCueIndex = index
        persistActive()
        notify("已合并第 ${index + 1}、${index + 2} 条")
    }

    fun deleteCue(index: Int) {
        if (index !in cues.indices) return
        pushUndo()
        cues = cues.toMutableList().also { it.removeAt(index) }
        selectedCueIndex = if (cues.isEmpty()) -1 else index.coerceAtMost(cues.lastIndex)
        persistActive()
        notify("已删除字幕行")
    }

    fun matchingCueIndices(): List<Int> {
        val q = searchQuery.trim()
        if (q.isEmpty()) return emptyList()
        return cues.indices.filter { i ->
            cues[i].sourceText.contains(q, ignoreCase = true) ||
                cues[i].targetText.contains(q, ignoreCase = true)
        }
    }

    fun jumpToNextMatch() {
        val matches = matchingCueIndices()
        if (matches.isEmpty()) {
            notify("未找到匹配项")
            return
        }
        val next = matches.firstOrNull { it > activeMatchCursor } ?: matches.first()
        activeMatchCursor = next
        selectedCueIndex = next
        seekRequestMs = (cues[next].start * 1000.0).toLong()
    }

    fun replaceCurrentMatch() {
        val q = searchQuery
        if (q.isEmpty()) return
        val target = if (selectedCueIndex in cues.indices) selectedCueIndex else return
        val c = cues[target]
        val ns = c.sourceText.replace(q, replaceQuery, ignoreCase = true)
        val nt = c.targetText.replace(q, replaceQuery, ignoreCase = true)
        if (ns == c.sourceText && nt == c.targetText) {
            jumpToNextMatch()
            return
        }
        updateCueText(target, ns, nt)
        activeMatchCursor = target
        notify("已替换第 ${target + 1} 条")
    }

    fun replaceAllMatches() {
        val q = searchQuery
        if (q.isEmpty()) return
        var count = 0
        val next = cues.map { c ->
            val ns = c.sourceText.replace(q, replaceQuery, ignoreCase = true)
            val nt = c.targetText.replace(q, replaceQuery, ignoreCase = true)
            if (ns != c.sourceText || nt != c.targetText) {
                count++
                c.copy(sourceText = ns, targetText = nt, edited = true)
            } else {
                c
            }
        }
        if (count == 0) {
            notify("没有可替换的匹配项")
            return
        }
        pushUndo()
        cues = next
        persistActive()
        notify("已批量替换 $count 条字幕")
    }

    fun activeCueAtPlayback(): Cue? {
        val sec = playbackMs / 1000.0
        return cues.firstOrNull { sec >= it.start && sec <= it.end }
    }

    fun seekToCue(index: Int) {
        if (index !in cues.indices) return
        selectedCueIndex = index
        val ms = (cues[index].start * 1000.0).toLong()
        playbackMs = ms
        seekRequestMs = ms
    }

    fun updatePrefs(mode: ThemeMode = themeMode, fontSp: Int = overlayFontSp, showSource: Boolean = showSourceInOverlay) {
        themeMode = mode
        overlayFontSp = fontSp.coerceIn(12, 28)
        showSourceInOverlay = showSource
        repo.savePrefs(ProjectPrefs(mode.name, overlayFontSp, showSourceInOverlay))
    }

    private fun splitStringMid(text: String): Pair<String, String> {
        val clean = text.trim()
        if (clean.length < 2) return clean to ""
        val mid = clean.length / 2
        val delims = charArrayOf(' ', ',', '，', '。', '！', '？', '；', '、', ';', '.', '!', '?')
        var best = -1
        var bestDist = Int.MAX_VALUE
        for (i in 1 until clean.lastIndex) {
            if (clean[i] in delims) {
                val dist = kotlin.math.abs(i - mid)
                if (dist < bestDist) {
                    bestDist = dist
                    best = i
                }
            }
        }
        return if (best > 0) {
            clean.substring(0, best + 1).trim() to clean.substring(best + 1).trim()
        } else {
            clean.substring(0, mid).trim() to clean.substring(mid).trim()
        }
    }
}

package com.subfabric.android.next.data

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import com.subfabric.core.model.Cue
import com.subfabric.core.model.WordTiming
import com.subfabric.core.subtitle.looksChinese
import com.subfabric.core.subtitle.readSubtitles
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

data class ProjectMeta(
    val id: String,
    val title: String,
    val videoUri: String = "",
    val videoName: String = "",
    val cueCount: Int = 0,
    val translatedCount: Int = 0,
    val updatedAtMs: Long = System.currentTimeMillis(),
)

data class ProjectPrefs(
    val themeMode: String = "SYSTEM",
    val overlayFontSp: Int = 16,
    val showSourceInOverlay: Boolean = true,
)

class ProjectRepository(private val context: Context) {
    private val projectsRoot: File
        get() = File(context.filesDir, "projects").also { it.mkdirs() }

    private val prefsFile: File
        get() = File(context.filesDir, "prefs.json")

    fun loadPrefs(): ProjectPrefs {
        if (!prefsFile.exists()) return ProjectPrefs()
        return runCatching {
            val o = JSONObject(prefsFile.readText(Charsets.UTF_8))
            ProjectPrefs(
                themeMode = o.optString("themeMode", "SYSTEM"),
                overlayFontSp = o.optInt("overlayFontSp", 16).coerceIn(12, 28),
                showSourceInOverlay = o.optBoolean("showSourceInOverlay", true),
            )
        }.getOrDefault(ProjectPrefs())
    }

    fun savePrefs(prefs: ProjectPrefs) {
        val o = JSONObject()
            .put("themeMode", prefs.themeMode)
            .put("overlayFontSp", prefs.overlayFontSp)
            .put("showSourceInOverlay", prefs.showSourceInOverlay)
        writeAtomic(prefsFile, o.toString(2))
    }

    fun ensureDemoProject() {
        if (listProjects().isNotEmpty()) return
        val demoCues = listOf(
            Cue(
                index = 1,
                start = 0.4,
                end = 3.2,
                sourceText = "Welcome to SubFabric Next on Android!",
                targetText = "欢迎体验原生版 SubFabric Next！",
                confidence = 0.96,
                words = mutableListOf(
                    WordTiming("Welcome", 0.4, 0.9, 0.97),
                    WordTiming("to", 0.92, 1.08, 0.95),
                    WordTiming("SubFabric", 1.1, 1.8, 0.96),
                    WordTiming("Next", 1.85, 2.2, 0.94),
                    WordTiming("on", 2.25, 2.4, 0.95),
                    WordTiming("Android!", 2.45, 3.15, 0.98),
                ),
            ),
            Cue(
                index = 2,
                start = 3.6,
                end = 6.8,
                sourceText = "Resize the WSA window to preview phone and tablet layouts.",
                targetText = "拖动 WSA 窗口大小，即可实时体验手机与平板双端排版。",
                confidence = 0.93,
            ),
            Cue(
                index = 3,
                start = 7.2,
                end = 10.5,
                sourceText = "Tap any cue card to edit text, nudge timing, split or merge.",
                targetText = "点击任意字幕卡片即可改字、微调时间、拆分或合并。",
                confidence = 0.94,
            ),
            Cue(
                index = 4,
                start = 11.0,
                end = 14.0,
                sourceText = "Use Export to save SRT, bilingual SRT, VTT or karaoke ASS.",
                targetText = "",
                confidence = 0.91,
            ),
        )
        val meta = ProjectMeta(
            id = "demo-welcome",
            title = "示例稿件 · 欢迎使用 SubFabric Next",
            cueCount = demoCues.size,
            translatedCount = demoCues.count { it.targetText.isNotBlank() },
            updatedAtMs = System.currentTimeMillis(),
        )
        saveProject(meta, demoCues)
    }

    fun listProjects(): List<ProjectMeta> {
        val dirs = projectsRoot.listFiles { f -> f.isDirectory } ?: return emptyList()
        return dirs.mapNotNull { dir ->
            val mf = File(dir, "meta.json")
            if (!mf.exists()) return@mapNotNull null
            runCatching { parseMeta(JSONObject(mf.readText(Charsets.UTF_8))) }.getOrNull()
        }.sortedByDescending { it.updatedAtMs }
    }

    fun loadCues(projectId: String): MutableList<Cue> {
        val cf = File(projectDir(projectId), "cues.json")
        if (!cf.exists()) return mutableListOf()
        return runCatching {
            val arr = JSONArray(cf.readText(Charsets.UTF_8))
            MutableList(arr.length()) { i -> parseCue(arr.getJSONObject(i)) }
        }.getOrDefault(mutableListOf())
    }

    fun saveProject(meta: ProjectMeta, cues: List<Cue>): ProjectMeta {
        val normalized = cues.mapIndexed { i, c -> c.copy(index = i + 1) }
        val updated = meta.copy(
            cueCount = normalized.size,
            translatedCount = normalized.count { it.targetText.isNotBlank() },
            updatedAtMs = System.currentTimeMillis(),
        )
        val dir = projectDir(updated.id).also { it.mkdirs() }
        writeAtomic(File(dir, "meta.json"), metaToJson(updated).toString(2))
        val arr = JSONArray()
        for (c in normalized) arr.put(cueToJson(c))
        writeAtomic(File(dir, "cues.json"), arr.toString(2))
        return updated
    }

    fun createProject(title: String, videoUri: String = "", videoName: String = "", cues: List<Cue> = emptyList()): ProjectMeta {
        val id = "p-" + UUID.randomUUID().toString().substring(0, 8)
        val meta = ProjectMeta(
            id = id,
            title = title.trim().ifEmpty { "未命名稿件" },
            videoUri = videoUri,
            videoName = videoName,
        )
        return saveProject(meta, cues)
    }

    fun renameProject(meta: ProjectMeta, newTitle: String): ProjectMeta {
        val updated = meta.copy(title = newTitle.trim().ifEmpty { meta.title }, updatedAtMs = System.currentTimeMillis())
        val dir = projectDir(updated.id).also { it.mkdirs() }
        writeAtomic(File(dir, "meta.json"), metaToJson(updated).toString(2))
        return updated
    }

    fun deleteProject(projectId: String) {
        projectDir(projectId).deleteRecursively()
    }

    /** 从系统文件选择器读取文本字幕（SRT / VTT），自动识别中英文栏位。 */
    fun importSubtitlesFromUri(uri: Uri): Pair<String, List<Cue>> {
        val name = queryDisplayName(uri) ?: "imported.srt"
        val raw = context.contentResolver.openInputStream(uri)?.use {
            it.bufferedReader(Charsets.UTF_8).readText()
        } ?: error("无法读取所选字幕文件")
        val parsed = readSubtitles(raw)
        for (c in parsed) {
            if (looksChinese(c.sourceText)) {
                c.targetText = c.sourceText
                c.sourceText = ""
            }
        }
        return name to parsed
    }

    fun writeTextToUri(uri: Uri, content: String) {
        context.contentResolver.openOutputStream(uri, "wt")?.use { out ->
            out.write(content.toByteArray(Charsets.UTF_8))
        } ?: error("无法写入目标文件")
    }

    fun queryDisplayName(uri: Uri): String? = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    }.getOrNull()

    private fun projectDir(id: String): File {
        val safe = id.replace(Regex("[^a-zA-Z0-9_-]"), "")
        require(safe.isNotEmpty()) { "Invalid project id" }
        return File(projectsRoot, safe)
    }

    private fun writeAtomic(file: File, text: String) {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, "${file.name}.tmp")
        tmp.writeText(text, Charsets.UTF_8)
        if (!tmp.renameTo(file)) {
            tmp.copyTo(file, overwrite = true)
            tmp.delete()
        }
    }

    private fun metaToJson(m: ProjectMeta): JSONObject = JSONObject()
        .put("id", m.id)
        .put("title", m.title)
        .put("videoUri", m.videoUri)
        .put("videoName", m.videoName)
        .put("cueCount", m.cueCount)
        .put("translatedCount", m.translatedCount)
        .put("updatedAtMs", m.updatedAtMs)

    private fun parseMeta(o: JSONObject): ProjectMeta = ProjectMeta(
        id = o.getString("id"),
        title = o.optString("title", "未命名稿件"),
        videoUri = o.optString("videoUri", ""),
        videoName = o.optString("videoName", ""),
        cueCount = o.optInt("cueCount", 0),
        translatedCount = o.optInt("translatedCount", 0),
        updatedAtMs = o.optLong("updatedAtMs", 0L),
    )

    private fun cueToJson(c: Cue): JSONObject {
        val words = JSONArray()
        for (w in c.words) {
            words.put(
                JSONObject()
                    .put("t", w.text)
                    .put("s", w.start)
                    .put("e", w.end)
                    .put("c", w.confidence),
            )
        }
        return JSONObject()
            .put("index", c.index)
            .put("start", c.start)
            .put("end", c.end)
            .put("sourceText", c.sourceText)
            .put("targetText", c.targetText)
            .put("edited", c.edited)
            .put("confidence", c.confidence)
            .put("speaker", c.speaker)
            .put("words", words)
    }

    private fun parseCue(o: JSONObject): Cue {
        val wa = o.optJSONArray("words")
        val words = mutableListOf<WordTiming>()
        if (wa != null) {
            for (i in 0 until wa.length()) {
                val w = wa.getJSONObject(i)
                words.add(
                    WordTiming(
                        text = w.optString("t", ""),
                        start = w.optDouble("s", 0.0),
                        end = w.optDouble("e", 0.0),
                        confidence = w.optDouble("c", 0.0),
                    ),
                )
            }
        }
        return Cue(
            index = o.optInt("index", 0),
            start = o.optDouble("start", 0.0),
            end = o.optDouble("end", 0.0),
            sourceText = o.optString("sourceText", ""),
            targetText = o.optString("targetText", ""),
            edited = o.optBoolean("edited", false),
            confidence = o.optDouble("confidence", 0.0),
            speaker = o.optString("speaker", ""),
            words = words,
        )
    }
}

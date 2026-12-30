package com.subfabric.android.next.data

import android.content.Context
import android.net.Uri
import com.arthenica.ffmpegkit.FFmpegKitConfig
import com.arthenica.ffmpegkit.FFmpegSession
import com.arthenica.ffmpegkit.LogRedirectionStrategy
import com.arthenica.ffmpegkit.ReturnCode
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.URI
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

data class DownloadedVideoResult(
    val title: String,
    val videoFile: File,
)

/**
 * 原生 Bilibili / YouTube 下载执行器（复用 Chaquopy + yt-dlp + QuickJS + FFmpegKit 混流）。
 */
class VideoDownloadRunner(
    private val context: Context,
    private val settingsRepo: DownloadSettingsRepository,
) {
    private val cancelled = AtomicBoolean(false)

    @Volatile
    private var activeFfmpeg: FFmpegSession? = null

    fun cancel() {
        cancelled.set(true)
        runCatching { activeFfmpeg?.cancel() }
    }

    fun download(
        rawUrl: String,
        qualityOverride: String? = null,
        onProgress: (pct: Float, stage: String) -> Unit,
    ): DownloadedVideoResult {
        cancelled.set(false)
        val cleanUrl = validateUrl(rawUrl)
        val prefs = settingsRepo.load()
        val quality = qualityOverride?.takeIf { it in DownloadSettingsRepository.ALLOWED_QUALITIES } ?: prefs.quality
        val (biliCookie, ytCookie) = settingsRepo.loadSecrets()

        val mediaDir = File(context.filesDir, "downloaded-media").apply { mkdirs() }
        val jobId = UUID.randomUUID().toString()
        val jobDir = File(context.cacheDir, "dl-${jobId.take(8)}").apply { mkdirs() }

        try {
            onProgress(0.02f, "正在初始化 yt-dlp 下载引擎…")
            val request = JSONObject()
                .put("kind", "download")
                .put("url", cleanUrl)
                .put("quality", quality)
                .put("part", 1)
                .put("proxy", prefs.proxy)
                .put("attempt", 0)

            val runtime = DownloadRuntime(context)
            val result = runtime.run(
                request,
                jobDir,
                biliCookie,
                ytCookie,
                object : DownloadRuntime.Callback {
                    override fun isCancelled(): Boolean = cancelled.get()
                    override fun onProgress(bytes: Long, total: Long, pct: Double, stage: String) {
                        val safePct = (pct / 100.0).toFloat().coerceIn(0f, 0.9f)
                        onProgress(safePct, stage.ifEmpty { "正在下载…" })
                    }
                },
            )
            if (cancelled.get()) throw IOException("已取消下载")

            val tracks = result.getJSONArray("tracks")
            if (tracks.length() < 1) throw IOException("未获取到可用媒体轨道")
            val files = mutableListOf<File>()
            for (i in 0 until tracks.length()) {
                val fname = tracks.getJSONObject(i).getString("file")
                if (!Regex("track-[a-zA-Z0-9_-]+\\.[a-z0-9]{1,8}").matches(fname)) {
                    throw IOException("下载轨道文件名不合法")
                }
                val f = File(jobDir, fname)
                if (!f.isFile || f.length() == 0L) throw IOException("下载轨道不完整")
                files.add(f)
            }

            onProgress(0.92f, "正在合并音视频轨…")
            val finalFile = File(mediaDir, "${jobId.take(12)}.mp4")
            if (files.size == 1 && tracks.getJSONObject(0).optString("ext") == "mp4") {
                files[0].copyTo(finalFile, overwrite = true)
            } else {
                val args = mutableListOf("-hide_banner", "-nostats", "-v", "warning", "-y")
                files.forEach { f ->
                    args.add("-i")
                    args.add(f.absolutePath)
                }
                args.addAll(listOf("-c", "copy", "-movflags", "+faststart", finalFile.absolutePath))
                val session = FFmpegSession.create(
                    args.toTypedArray(),
                    null,
                    {},
                    {},
                    LogRedirectionStrategy.NEVER_PRINT_LOGS,
                )
                activeFfmpeg = session
                try {
                    FFmpegKitConfig.ffmpegExecute(session)
                    if (cancelled.get()) throw IOException("已取消下载")
                    if (session.returnCode == null || !ReturnCode.isSuccess(session.returnCode) || !finalFile.isFile) {
                        throw IOException("音视频合并失败")
                    }
                } finally {
                    activeFfmpeg = null
                }
            }

            val title = result.optString("title", "").trim().ifEmpty { "下载视频" }
            onProgress(1f, "下载完成")
            return DownloadedVideoResult(title = title, videoFile = finalFile)
        } finally {
            activeFfmpeg = null
            runCatching { jobDir.deleteRecursively() }
        }
    }

    private fun validateUrl(raw: String): String {
        val t = raw.trim().let { if (!it.contains("://")) "https://$it" else it }
        if (t.length > 8192 || t.any { it.code < 0x20 }) throw IOException("链接格式无效")
        val uri = try { URI(t.substringBefore('#')) } catch (_: Exception) { throw IOException("链接格式无效") }
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (uri.host.isNullOrBlank() || uri.userInfo != null || (scheme != "http" && scheme != "https")) {
            throw IOException("仅支持不含账号密码的 HTTP/HTTPS 链接")
        }
        return uri.toString()
    }

    companion object {
        fun fileUri(file: File): Uri = Uri.fromFile(file)
    }
}

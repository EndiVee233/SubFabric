package com.subfabric.android.next.data

import android.content.Context
import android.media.MediaMetadataRetriever
import android.net.Uri
import com.arthenica.ffmpegkit.AbstractSession
import com.arthenica.ffmpegkit.FFmpegKitConfig
import com.arthenica.ffmpegkit.FFmpegSession
import com.arthenica.ffmpegkit.FFprobeSession
import com.arthenica.ffmpegkit.LogRedirectionStrategy
import com.arthenica.ffmpegkit.ReturnCode
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.roundToLong

data class VideoExportOptions(
    val qualityCrf: Int = 23,
    val preferHardware: Boolean = true,
)

/**
 * 原生 FFmpegKit 视频硬字幕压制导出器：
 * - 复用旧版 VideoExport 的安全策略（私有临时目录、硬件编码试跑后回退 libopenh264、
 *   严禁 libkvazaar、成片时长/视频轨校验、IS_PENDING 发布至 Movies/SubFabric/）。
 */
class VideoBurnExporter(private val context: Context) {
    private val cancelled = AtomicBoolean(false)

    @Volatile
    private var activeSession: AbstractSession? = null

    fun cancel() {
        cancelled.set(true)
        runCatching { activeSession?.cancel() }
    }

    fun exportToGallery(
        videoUri: Uri,
        title: String,
        assContent: String,
        options: VideoExportOptions = VideoExportOptions(),
        onProgress: (pct: Float, message: String) -> Unit,
    ): String {
        cancelled.set(false)
        val jobDir = File(context.cacheDir, "burn-${UUID.randomUUID().toString().take(8)}").apply { mkdirs() }
        val inputFile = File(jobDir, "input.mp4")
        val subFile = File(jobDir, "subtitle.ass")
        val trialFile = File(jobDir, "trial.mp4")
        val outFile = File(jobDir, "encoded.mp4")

        try {
            onProgress(0.02f, "正在准备视频与字幕…")
            copyUriToFile(videoUri, inputFile)
            checkCancelled()
            subFile.writeText(assContent, Charsets.UTF_8)

            // 探测原片宽高与时长
            val meta = probeVideo(inputFile)
            if (meta.durationSec <= 0.0 || meta.width <= 0 || meta.height <= 0) {
                throw IOException("所选文件没有可用的视频轨")
            }

            // 配置字体目录（优先复用系统字体目录中的 CJK 字体）
            val systemFonts = File("/system/fonts")
            if (systemFonts.isDirectory) {
                runCatching { FFmpegKitConfig.setFontDirectory(context, systemFonts.absolutePath, emptyMap()) }
            }

            val bitrate = computeBitrate(meta.width, meta.height, options.qualityCrf)
            val threads = Runtime.getRuntime().availableProcessors().coerceIn(1, 4)

            // 尝试硬件 H.264 编码试跑，失败自动回退 libopenh264
            var encoder = "libopenh264"
            if (options.preferHardware) {
                onProgress(0.06f, "正在检测硬件编码器…")
                val hwOk = runCatching {
                    runFfmpeg(
                        buildArgs(inputFile, trialFile, subFile, "h264_mediacodec", bitrate, threads, trial = true),
                        durationSec = meta.durationSec,
                        onProgress = { _, _ -> },
                    )
                }.isSuccess
                trialFile.delete()
                checkCancelled()
                if (hwOk) encoder = "h264_mediacodec"
            }

            onProgress(0.1f, if (encoder == "h264_mediacodec") "正在使用硬件编码压制…" else "正在使用软件编码压制…")
            runFfmpeg(
                buildArgs(inputFile, outFile, subFile, encoder, bitrate, threads, trial = false),
                durationSec = meta.durationSec,
                onProgress = { pct, msg -> onProgress(0.1f + pct * 0.82f, msg) },
            )
            checkCancelled()

            // 校验成片
            val outMeta = probeVideo(outFile)
            if (outFile.length() < 1000L || outMeta.durationSec <= 0.0 ||
                abs(outMeta.durationSec - meta.durationSec) > max(0.8, meta.durationSec * 0.03)
            ) {
                throw IOException("成片校验失败，未写入相册")
            }

            onProgress(0.95f, "正在保存到系统相册…")
            val safeBase = title.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").take(80).ifBlank { "SubFabric" }
            val savedPath = GalleryExporter.publishVideoToGallery(context, outFile, "${safeBase}_双语.mp4")
            onProgress(1f, "已导出至相册")
            return savedPath
        } finally {
            activeSession = null
            runCatching { jobDir.deleteRecursively() }
        }
    }

    private fun checkCancelled() {
        if (cancelled.get() || Thread.currentThread().isInterrupted) {
            throw IOException("已取消视频导出")
        }
    }

    private fun copyUriToFile(uri: Uri, dst: File) {
        context.contentResolver.openInputStream(uri)?.use { input ->
            dst.outputStream().use { output ->
                val buf = ByteArray(128 * 1024)
                while (true) {
                    checkCancelled()
                    val n = input.read(buf)
                    if (n == -1) break
                    output.write(buf, 0, n)
                }
            }
        } ?: throw IOException("无法读取所选视频文件")
        if (dst.length() == 0L) throw IOException("视频文件为空")
    }

    private data class VideoProbe(val width: Int, val height: Int, val durationSec: Double)

    private fun probeVideo(file: File): VideoProbe {
        val mmr = MediaMetadataRetriever()
        return try {
            mmr.setDataSource(file.path)
            val hasVideo = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO) == "yes"
            if (!hasVideo) return VideoProbe(0, 0, 0.0)
            val w = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
            val h = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
            val durMs = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
            VideoProbe(w, h, durMs / 1000.0)
        } finally {
            mmr.release()
        }
    }

    private fun computeBitrate(width: Int, height: Int, crf: Int): Long {
        val q = crf.coerceIn(14, 36)
        val pixels = width.toLong() * height.toLong()
        return (pixels * 30.0 * 0.09 * 2.0.pow((23.0 - q) / 12.0))
            .roundToLong()
            .coerceIn(400_000L, 40_000_000L)
    }

    private fun buildArgs(
        input: File,
        output: File,
        subtitle: File,
        encoder: String,
        bitrate: Long,
        threads: Int,
        trial: Boolean,
    ): Array<String> {
        val escapedSub = subtitle.absolutePath.replace("\\", "/").replace("'", "\\'")
        val args = mutableListOf(
            "-hide_banner", "-nostats", "-v", "warning", "-y",
            "-protocol_whitelist", "file,pipe",
            "-i", input.absolutePath,
            "-map", "0:v:0", "-map", "0:a:0?",
            "-vf", "subtitles=filename='$escapedSub',scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:v", encoder,
            "-threads", threads.toString(),
            "-pix_fmt", "yuv420p",
            "-b:v", bitrate.toString(),
            "-c:a", "aac", "-b:a", "128k",
            "-movflags", "+faststart",
        )
        if (trial) {
            args.add("-t")
            args.add("0.5")
        }
        args.add(output.absolutePath)
        return args.toTypedArray()
    }

    private fun runFfmpeg(
        args: Array<String>,
        durationSec: Double,
        onProgress: (Float, String) -> Unit,
    ) {
        val session = FFmpegSession.create(
            args,
            null,
            {},
            { stats ->
                if (durationSec > 0.0) {
                    val ratio = (stats.time / (durationSec * 1000.0)).toFloat().coerceIn(0f, 0.99f)
                    onProgress(ratio, "正在编码 ${(ratio * 100).toInt()}%")
                }
            },
            LogRedirectionStrategy.NEVER_PRINT_LOGS,
        )
        activeSession = session
        try {
            FFmpegKitConfig.ffmpegExecute(session)
            checkCancelled()
            if (session.returnCode == null || !ReturnCode.isSuccess(session.returnCode)) {
                val log = session.allLogsAsString.orEmpty().takeLast(500)
                    .replace(Regex("/data/[^\\s'\"]+"), "[app-file]")
                throw IOException("编码失败：$log")
            }
        } finally {
            if (activeSession === session) activeSession = null
        }
    }

    @Suppress("unused")
    private fun ffprobeAvailable(): Boolean {
        val s = FFprobeSession.create(arrayOf("-version"), null, {}, LogRedirectionStrategy.NEVER_PRINT_LOGS)
        FFmpegKitConfig.ffprobeExecute(s)
        return ReturnCode.isSuccess(s.returnCode)
    }
}

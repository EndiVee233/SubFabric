package com.subfabric.android.next.data

import android.content.Context
import android.net.Uri
import com.arthenica.ffmpegkit.FFmpegKitConfig
import com.arthenica.ffmpegkit.FFmpegSession
import com.arthenica.ffmpegkit.LogRedirectionStrategy
import com.arthenica.ffmpegkit.ReturnCode
import com.subfabric.android.VulkanAsr
import com.subfabric.core.asr.SAMPLE_RATE
import com.subfabric.core.asr.segmentsFromWords
import com.subfabric.core.model.Cue
import com.subfabric.core.model.WordTiming
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.min

/**
 * 原生 Vulkan 语音识别执行器：
 * - 用 FFmpegKit 解出 16 kHz 单声道 s16le PCM；
 * - 按 ≤ 25s 安全窗口送入 libsubfabric_asr.so（对齐 bridge.cpp 30s 硬上限）；
 * - 复用 :core 的 segmentsFromWords() 切成字幕行并保留逐词时间戳。
 */
class AsrRunner(private val context: Context) {
    private val cancelled = AtomicBoolean(false)

    @Volatile
    private var activeFfmpeg: FFmpegSession? = null

    fun cancel() {
        cancelled.set(true)
        runCatching { activeFfmpeg?.cancel() }
    }

    fun probeGpu(): String {
        val json = VulkanAsr.probe()
        val ok = json.optBoolean("available", false)
        val dev = json.optString("device", "未知设备")
        val err = json.optString("error", "")
        return if (ok) "Vulkan 可用：$dev" else "Vulkan 不可用：${err.ifEmpty { dev }}"
    }

    fun transcribeVideo(
        videoUri: Uri,
        modelSpec: ModelSpec,
        onProgress: (pct: Float, message: String) -> Unit,
    ): List<Cue> {
        cancelled.set(false)
        val modelFile = File(context.filesDir, "asr-models/${modelSpec.fileName}")
        if (!modelFile.isFile || modelFile.length() != modelSpec.expectedBytes) {
            throw IOException("请先在「模型」页下载并校验 ${modelSpec.name}")
        }
        val kind = when (modelSpec.id) {
            "parakeet-tdt-0.6b-v2-android" -> 1
            "qwen3-asr-0.6b-android" -> 2
            else -> throw IOException("所选模型不是识别模型")
        }

        val jobDir = File(context.cacheDir, "asr-${UUID.randomUUID().toString().take(8)}").apply { mkdirs() }
        val inputFile = File(jobDir, "input.media")
        val pcmFile = File(jobDir, "audio16k.pcm")

        try {
            onProgress(0.02f, "正在读取媒体文件…")
            context.contentResolver.openInputStream(videoUri)?.use { input ->
                inputFile.outputStream().use { out ->
                    val buf = ByteArray(128 * 1024)
                    while (true) {
                        checkCancelled()
                        val n = input.read(buf)
                        if (n == -1) break
                        out.write(buf, 0, n)
                    }
                }
            } ?: throw IOException("无法打开关联的视频文件")

            onProgress(0.08f, "正在提取 16 kHz 单声道音频…")
            val extract = FFmpegSession.create(
                arrayOf(
                    "-hide_banner", "-nostats", "-v", "warning", "-y",
                    "-protocol_whitelist", "file,pipe",
                    "-i", inputFile.absolutePath,
                    "-vn", "-ac", "1", "-ar", SAMPLE_RATE.toString(),
                    "-f", "s16le", pcmFile.absolutePath,
                ),
                null,
                {},
                {},
                LogRedirectionStrategy.NEVER_PRINT_LOGS,
            )
            activeFfmpeg = extract
            try {
                FFmpegKitConfig.ffmpegExecute(extract)
                checkCancelled()
                if (extract.returnCode == null || !ReturnCode.isSuccess(extract.returnCode) || !pcmFile.isFile) {
                    throw IOException("音频提取失败")
                }
            } finally {
                activeFfmpeg = null
            }

            val totalSamples = (pcmFile.length() / 2L).toInt()
            if (totalSamples < SAMPLE_RATE / 4) throw IOException("音频过短，无法识别")

            onProgress(0.16f, "正在加载 Vulkan 模型…")
            val threads = Runtime.getRuntime().availableProcessors().coerceIn(1, 4)
            val allWords = mutableListOf<WordTiming>()
            val allCues = mutableListOf<Cue>()

            VulkanAsr(modelFile.absolutePath, kind, threads).use { engine ->
                val windowSamples = SAMPLE_RATE * 25
                var offsetSamples = 0
                pcmFile.inputStream().buffered(256 * 1024).use { input ->
                    val rawBuf = ByteArray(windowSamples * 2)
                    while (offsetSamples < totalSamples) {
                        checkCancelled()
                        val wantSamples = min(windowSamples, totalSamples - offsetSamples)
                        val wantBytes = wantSamples * 2
                        var readTotal = 0
                        while (readTotal < wantBytes) {
                            val n = input.read(rawBuf, readTotal, wantBytes - readTotal)
                            if (n == -1) break
                            readTotal += n
                        }
                        if (readTotal < 2) break
                        val gotSamples = readTotal / 2
                        val floatBuf = FloatArray(gotSamples)
                        val bb = ByteBuffer.wrap(rawBuf, 0, gotSamples * 2).order(ByteOrder.LITTLE_ENDIAN)
                        for (i in 0 until gotSamples) {
                            floatBuf[i] = bb.short.toFloat() / 32768.0f
                        }

                        val offsetSec = offsetSamples.toDouble() / SAMPLE_RATE.toDouble()
                        val pct = 0.18f + (offsetSamples.toFloat() / totalSamples.toFloat()) * 0.78f
                        onProgress(pct, "正在识别 ${(offsetSamples / SAMPLE_RATE)}s / ${totalSamples / SAMPLE_RATE}s…")

                        val res = engine.recognize(floatBuf, offsetSec)
                        val wordsJson = res.optJSONArray("words")
                        if (wordsJson != null && wordsJson.length() > 0) {
                            for (wi in 0 until wordsJson.length()) {
                                val w = wordsJson.getJSONObject(wi)
                                allWords.add(
                                    WordTiming(
                                        text = w.optString("text", ""),
                                        start = w.optDouble("start", offsetSec),
                                        end = w.optDouble("end", offsetSec + 0.1),
                                        confidence = 0.0,
                                    ),
                                )
                            }
                        } else {
                            val text = res.optString("text", "").trim()
                            if (text.isNotEmpty()) {
                                val endSec = (offsetSamples + gotSamples).toDouble() / SAMPLE_RATE.toDouble()
                                allCues.add(Cue(allCues.size + 1, offsetSec, endSec, text, ""))
                            }
                        }
                        offsetSamples += gotSamples
                    }
                }
            }

            onProgress(0.98f, "正在整理字幕断句…")
            val finalCues = if (allWords.isNotEmpty()) segmentsFromWords(allWords) else allCues
            onProgress(1f, "识别完成：${finalCues.size} 条字幕")
            return finalCues
        } finally {
            activeFfmpeg = null
            runCatching { jobDir.deleteRecursively() }
        }
    }

    private fun checkCancelled() {
        if (cancelled.get() || Thread.currentThread().isInterrupted) {
            throw IOException("已取消语音识别")
        }
    }
}

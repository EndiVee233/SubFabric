package com.subfabric.core.subtitle

import com.subfabric.core.asr.DecoderConfig
import com.subfabric.core.asr.ParakeetModel
import com.subfabric.core.asr.ParakeetTdtDecoder
import com.subfabric.core.asr.SAMPLE_RATE
import com.subfabric.core.asr.SegmentOptions
import com.subfabric.core.asr.SpeechSegment
import com.subfabric.core.asr.detectSpeech
import com.subfabric.core.asr.segmentsFromWords
import com.subfabric.core.model.Cue
import com.subfabric.core.model.DecodeStats
import com.subfabric.core.model.MediaInfo
import com.subfabric.core.model.Progress
import com.subfabric.core.model.Stage
import com.subfabric.core.model.WordTiming
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

class CancelledException(message: String = "已取消") : RuntimeException(message)

interface AudioDecoder {
    fun decodeToPcm16k(uri: String, onProgress: ((Double) -> Unit)? = null): DoubleArray
    fun probe(uri: String): MediaInfo
}

interface Translator {
    fun backendName(): String
    fun isReady(): Boolean
    fun translate(texts: List<String>, sourceLang: String, targetLang: String, context: String? = null): List<String>
}

data class PipelineConfig(
    var sourceLang: String = "en",
    var targetLang: String = "zh",
    var useVad: Boolean = true,
    var minSilenceSec: Double = 0.45,
    var maxSegmentSec: Double = 14.0,
    var contextCues: Int = 1,
    var autoTranslate: Boolean = true,
    var segmentOptions: SegmentOptions = SegmentOptions(),
    var decoderConfig: DecoderConfig = DecoderConfig(),
)

/** 处理流水线：解码 -> VAD -> 识别 -> 翻译（平台能力通过接口注入）。 */
class Pipeline(
    model: ParakeetModel,
    vocab: List<String>,
    private val audioDecoder: AudioDecoder,
    private val translator: Translator? = null,
    val config: PipelineConfig = PipelineConfig(),
    private val log: (String) -> Unit = {},
) {
    private val decoder = ParakeetTdtDecoder(model, vocab, config.decoderConfig, log)

    @Volatile
    private var cancelled = false

    var decodedAudio: DoubleArray? = null
        private set

    var lastStats: DecodeStats = DecodeStats()
        private set

    fun cancel() {
        cancelled = true
    }

    fun resetCancel() {
        cancelled = false
    }

    private fun checkCancel() {
        if (cancelled) throw CancelledException()
    }

    fun transcribeSamples(samples: DoubleArray): String {
        checkCancel()
        val res = decoder.transcribe(samples)
        lastStats = res.stats
        return res.text
    }

    fun run(
        uri: String,
        onProgress: ((Progress) -> Unit)? = null,
        onCue: ((Cue) -> Unit)? = null,
    ): MutableList<Cue> {
        resetCancel()
        val t0 = System.currentTimeMillis()
        fun report(stage: String, message: String, current: Int = 0, total: Int = 0) {
            onProgress?.invoke(Progress(stage, message, current, total, System.currentTimeMillis() - t0))
        }

        report(Stage.DECODE, "正在提取音频…")
        val samples = audioDecoder.decodeToPcm16k(uri) { r ->
            report(Stage.DECODE, "正在提取音频…", (r * 100.0).roundToInt(), 100)
        }
        decodedAudio = samples
        checkCancel()
        val duration = samples.size.toDouble() / SAMPLE_RATE

        val regions = if (config.useVad) {
            report(Stage.VAD, "正在检测语音区间…")
            detectSpeech(samples, SAMPLE_RATE, config.minSilenceSec, config.maxSegmentSec)
        } else {
            val step = config.maxSegmentSec
            val list = mutableListOf<SpeechSegment>()
            var t = 0.0
            while (t < duration) {
                list.add(SpeechSegment(t, min(duration, t + step)))
                t += step
            }
            list
        }
        checkCancel()

        val cues = mutableListOf<Cue>()
        val statsTotal = DecodeStats()
        var idx = 1

        for ((n, region) in regions.withIndex()) {
            checkCancel()
            report(
                Stage.ASR,
                "识别第 ${n + 1}/${regions.size} 段 [${"%.1f".format(region.start)}s - ${"%.1f".format(region.end)}s]",
                n,
                regions.size,
            )
            val newCues = cuesForRegion(region.start, region.end, single = true)
            if (newCues.isEmpty()) continue
            statsTotal.encoderMs += lastStats.encoderMs
            statsTotal.decoderMs += lastStats.decoderMs

            if (config.autoTranslate && translator != null) {
                report(Stage.TRANSLATE, "正在翻译第 ${n + 1} 段…", n, regions.size)
                translateCues(newCues, cues)
            }
            for (cue in newCues) {
                cue.index = idx++
                cues.add(cue)
                onCue?.invoke(cue)
            }
        }

        statsTotal.audioSeconds = duration
        statsTotal.tokens = cues.sumOf { it.words.size }
        statsTotal.backend = lastStats.backend
        lastStats = statsTotal

        val elapsed = (System.currentTimeMillis() - t0) / 1000.0
        report(Stage.DONE, "完成：${cues.size} 条字幕，用时 ${"%.1f".format(elapsed)}s", cues.size, cues.size)
        return cues
    }

    private fun cuesForRegion(start: Double, end: Double, single: Boolean): List<Cue> {
        val audio = decodedAudio ?: return emptyList()
        val a = max(0, floor(start * SAMPLE_RATE).toInt())
        val b = min(audio.size, ceil(end * SAMPLE_RATE).toInt())
        if (b - a < (0.05 * SAMPLE_RATE).toInt()) return emptyList()

        val chunk = audio.copyOfRange(a, b)
        val result = decoder.transcribe(chunk)
        lastStats = result.stats
        val text = result.text.trim()
        if (text.isEmpty()) return emptyList()

        val words = result.words.map { w -> WordTiming(w.text, w.start + start, w.end + start, w.confidence) }
        if (single || text.length <= 90) {
            val meanConf = if (words.isEmpty()) 0.0 else words.sumOf { it.confidence } / words.size
            return listOf(Cue(0, start, end, text, "", confidence = meanConf, words = words.toMutableList()))
        }
        return segmentsFromWords(words, config.segmentOptions)
    }

    private fun translateCues(cues: List<Cue>, done: List<Cue>) {
        val tr = translator ?: return
        if (cues.isEmpty()) return
        val context = if (config.contextCues > 0 && done.isNotEmpty()) {
            val from = max(0, done.size - config.contextCues)
            done.subList(from, done.size).joinToString("\n") { it.sourceText }
        } else {
            null
        }
        try {
            val out = tr.translate(cues.map { it.sourceText }, config.sourceLang, config.targetLang, context)
            for (i in 0 until min(cues.size, out.size)) {
                cues[i].targetText = out[i]
            }
        } catch (e: Exception) {
            log("[MT] 翻译失败：${e.message}")
        }
    }

    fun retranscribeCue(cue: Cue, pad: Double = 0.25): Cue {
        checkCancel()
        val audio = decodedAudio
        val start = max(0.0, cue.start - pad)
        val end = if (audio != null) min(audio.size.toDouble() / SAMPLE_RATE, cue.end + pad) else cue.end + pad
        val fresh = cuesForRegion(start, end, single = true).firstOrNull() ?: return cue
        if (fresh.sourceText.trim().isEmpty()) return cue
        cue.sourceText = fresh.sourceText
        cue.words = fresh.words
        cue.confidence = fresh.confidence
        cue.edited = false
        cue.snapToWords()
        return cue
    }

    fun retranslateCue(cue: Cue, context: String? = null): Cue {
        checkCancel()
        val tr = translator ?: return cue
        try {
            val out = tr.translate(listOf(cue.sourceText), config.sourceLang, config.targetLang, context)
            cue.targetText = out.firstOrNull() ?: ""
        } catch (e: Exception) {
            log("[MT] 重翻译失败：${e.message}")
        }
        return cue
    }

    fun redoCues(cues: List<Cue>, which: String = "both", onProgress: ((Progress) -> Unit)? = null) {
        resetCancel()
        for ((i, cue) in cues.withIndex()) {
            checkCancel()
            if (cue.edited) continue
            onProgress?.invoke(
                Progress(
                    if (which == "mt") Stage.TRANSLATE else Stage.ASR,
                    "重做第 ${i + 1}/${cues.size} 条",
                    i,
                    cues.size,
                ),
            )
            if (which == "asr" || which == "both") retranscribeCue(cue)
            if (which == "mt" || which == "both") retranslateCue(cue)
        }
    }

    /** 把一条字幕的边界吸附到附近真实语音能量上。 */
    fun findSpeechBounds(start: Double, end: Double, pad: Double = 0.35): Pair<Double, Double> {
        val audio = decodedAudio ?: return start to end
        val sr = SAMPLE_RATE
        val lo = max(0, floor((start - 1.5) * sr).toInt())
        val hi = min(audio.size, ceil((end + 1.5) * sr).toInt())
        if (hi - lo < sr / 10) return start to end
        val frame = (0.02 * sr).toInt()
        val hop = (0.01 * sr).toInt()
        val n = max(1, 1 + (hi - lo - frame) / hop)
        val rms = DoubleArray(n) { i ->
            val base = lo + i * hop
            var acc = 0.0
            for (j in 0 until frame) {
                val v = audio[base + j]
                acc += v * v
            }
            sqrt(acc / frame)
        }
        val sorted = rms.copyOf().apply { sort() }
        val p20 = sorted[floor(0.2 * (n - 1)).toInt()]
        val thr = max(p20 * 3.0, 1e-4)
        val mid = (((start + end) / 2.0 - lo.toDouble() / sr) / (hop.toDouble() / sr)).toInt().coerceIn(0, n - 1)
        var i = mid
        while (i > 0 && rms[i - 1] > thr) i--
        var j = mid
        while (j < n - 1 && rms[j + 1] > thr) j++
        return max(0.0, (lo + i * hop).toDouble() / sr - pad) to
            min(audio.size.toDouble() / sr, (lo + j * hop + frame).toDouble() / sr + pad)
    }
}

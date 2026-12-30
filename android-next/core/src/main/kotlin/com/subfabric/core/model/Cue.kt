package com.subfabric.core.model

import kotlin.math.max
import kotlin.math.min

/** 逐词时间戳：卡拉 OK 逐词染色的最小单位。 */
data class WordTiming(
    val text: String,
    val start: Double,
    val end: Double,
    val confidence: Double = 0.0,
) {
    fun clone(): WordTiming = copy()
}

/** 一条字幕。sourceText 为原文（识别结果），targetText 为译文。 */
data class Cue(
    var index: Int = 0,
    var start: Double = 0.0,
    var end: Double = 0.0,
    var sourceText: String = "",
    var targetText: String = "",
    var edited: Boolean = false,
    var wordChecked: Boolean = true,
    var confidence: Double = 0.0,
    var words: MutableList<WordTiming> = mutableListOf(),
    var speaker: String = "",
    var speakerColor: String = "",
    var targetColor: String = "",
    var sourceColor: String = "",
    var wordColor: String = "",
) {
    val duration: Double
        get() = end - start

    val hasWords: Boolean
        get() = words.isNotEmpty()

    /** 优先取译文，没有译文时退回原文。 */
    fun bestText(): String {
        val t = targetText.trim()
        return t.ifEmpty { sourceText.trim() }
    }

    fun clone(): Cue = copy(words = words.map { it.clone() }.toMutableList())

    /** 把行的边界吸附到逐词时间戳上（识别后修正边界用）。 */
    fun snapToWords(minDuration: Double = 0.2, lead: Double = 0.05, tail: Double = 0.15): Cue {
        if (words.isEmpty()) return this
        val first = words.first()
        val last = words.last()
        start = max(0.0, first.start - lead)
        end = max(start + minDuration, last.end + tail)
        return this
    }
}

/** 视频 / 音频源信息。 */
data class MediaInfo(
    val displayName: String = "",
    val uri: String = "",
    val durationSec: Double = 0.0,
    val width: Int = 0,
    val height: Int = 0,
    val hasVideo: Boolean = false,
)

/** 处理阶段常量，与 HarmonyOS Stage 对齐。 */
object Stage {
    const val IDLE = "idle"
    const val DECODE = "decode"
    const val VAD = "vad"
    const val ASR = "asr"
    const val TRANSLATE = "translate"
    const val DONE = "done"
    const val CANCELLED = "cancelled"
    const val ERROR = "error"
}

/** 一次任务的可观察进度。 */
data class Progress(
    val stage: String = Stage.IDLE,
    val message: String = "",
    val current: Int = 0,
    val total: Int = 0,
    val elapsedMs: Long = 0L,
) {
    val ratio: Double
        get() = if (total <= 0) 0.0 else min(1.0, max(0.0, current.toDouble() / total.toDouble()))
}

/** 识别统计信息。 */
data class DecodeStats(
    var preprocessMs: Long = 0L,
    var encoderMs: Long = 0L,
    var decoderMs: Long = 0L,
    var chunks: Int = 0,
    var tokens: Int = 0,
    var audioSeconds: Double = 0.0,
    var backend: String = "",
) {
    val totalMs: Long
        get() = preprocessMs + encoderMs + decoderMs

    val rtfx: Double
        get() = if (totalMs <= 0L || audioSeconds <= 0.0) 0.0 else audioSeconds / (totalMs / 1000.0)
}

/** 识别结果。 */
data class Transcription(
    val text: String = "",
    val words: List<WordTiming> = emptyList(),
    val stats: DecodeStats = DecodeStats(),
)

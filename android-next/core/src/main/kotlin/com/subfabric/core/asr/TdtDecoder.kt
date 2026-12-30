package com.subfabric.core.asr

import com.subfabric.core.model.Cue
import com.subfabric.core.model.DecodeStats
import com.subfabric.core.model.Transcription
import com.subfabric.core.model.WordTiming
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

const val BLANK_TOKEN_ID: Int = 1024
val DURATION_BINS: IntArray = intArrayOf(0, 1, 2, 3, 4)
const val NUM_DURATION_BINS: Int = 5
const val JOINT_OUT_DIM: Int = BLANK_TOKEN_ID + 1 + NUM_DURATION_BINS
const val ENCODER_WINDOW_FRAMES: Int = 1501
const val ENCODER_DOWNSAMPLE: Int = 8
const val ENCODER_FRAME_RATE: Double = MEL_FRAME_RATE / ENCODER_DOWNSAMPLE
const val WORD_BOUNDARY: String = "\u2581"

class EncoderOutput(
    val activations: FloatArray,
    val nFrames: Int,
    val hidden: Int,
    val validFrames: Int,
) {
    fun frame(t: Int): FloatArray {
        val base = t * hidden
        return activations.copyOfRange(base, base + hidden)
    }
}

class JointStepOutput(
    val logits: FloatArray,
    val hidden: FloatArray,
    val cell: FloatArray,
)

/** 声学模型抽象接口（Android 可由 Vulkan/ONNX 实现，单测可注入 mock）。 */
interface ParakeetModel {
    fun encoderHidden(): Int
    fun decoderHidden(): Int
    fun jointOutDim(): Int
    fun load()
    fun isLoaded(): Boolean
    fun backendName(): String
    fun release()
    fun runEncoder(mel: FloatArray, validFrames: Int): EncoderOutput
    fun runJoint(token: Int, hidden: FloatArray, cell: FloatArray, frameIndex: Int): JointStepOutput
}

class TdtState(
    var hidden: FloatArray,
    var cell: FloatArray,
    var lastToken: Int = BLANK_TOKEN_ID,
) {
    fun clone(): TdtState = TdtState(hidden.copyOf(), cell.copyOf(), lastToken)

    companion object {
        fun zeros(decoderHidden: Int): TdtState =
            TdtState(FloatArray(2 * decoderHidden), FloatArray(2 * decoderHidden), BLANK_TOKEN_ID)
    }
}

data class TokenTiming(
    val tokenId: Int,
    var frameIndex: Int,
    val confidence: Double,
)

data class SpeechSegment(
    val start: Double,
    val end: Double,
) {
    val duration: Double
        get() = end - start
}

/** 能量 VAD（与 HarmonyOS TdtDecoder.ets::detectSpeech 保持一致）。 */
fun detectSpeech(
    samples: DoubleArray,
    sampleRate: Int = SAMPLE_RATE,
    minSilenceSec: Double = 0.45,
    maxSegmentSec: Double = 14.0,
    minSpeechSec: Double = 0.25,
): List<SpeechSegment> {
    val frame = max(1, (0.02 * sampleRate).roundToInt())
    val hop = max(1, (0.01 * sampleRate).roundToInt())
    val n = samples.size
    if (n < frame) return emptyList()
    val nFrames = 1 + (n - frame) / hop

    val rms = DoubleArray(nFrames) { i ->
        val base = i * hop
        var acc = 0.0
        for (j in 0 until frame) {
            val v = samples[base + j]
            acc += v * v
        }
        sqrt(acc / frame)
    }

    val sorted = rms.copyOf().apply { sort() }
    val p20 = sorted[floor(0.2 * (nFrames - 1)).toInt()]
    val peak = sorted[nFrames - 1]
    val thr = max(p20 * 3.0, peak * 0.02)
    if (thr < 1e-6) return emptyList()

    val voiced = BooleanArray(nFrames) { i -> rms[i] > thr }
    val maxSilFrames = max(1, (minSilenceSec / (hop.toDouble() / sampleRate)).roundToInt())

    var i = 0
    while (i < nFrames) {
        if (!voiced[i]) {
            var j = i
            while (j < nFrames && !voiced[j]) j++
            if (i > 0 && j < nFrames && (j - i) <= maxSilFrames) {
                for (k in i until j) voiced[k] = true
            }
            i = j
        } else {
            i++
        }
    }

    val raw = mutableListOf<SpeechSegment>()
    i = 0
    while (i < nFrames) {
        if (voiced[i]) {
            var j = i
            while (j < nFrames && voiced[j]) j++
            val startSec = (i * hop).toDouble() / sampleRate
            val endSec = min(n.toDouble() / sampleRate, (j * hop + frame).toDouble() / sampleRate)
            if (endSec - startSec >= minSpeechSec) {
                raw.add(SpeechSegment(startSec, endSec))
            }
            i = j
        } else {
            i++
        }
    }

    val out = mutableListOf<SpeechSegment>()
    for (seg in raw) {
        if (seg.duration <= maxSegmentSec) {
            out.add(seg)
            continue
        }
        var t = seg.start
        while (t < seg.end) {
            val e = min(seg.end, t + maxSegmentSec)
            if (e - t >= minSpeechSec) out.add(SpeechSegment(t, e))
            t = e
        }
    }
    return out
}

data class DecoderConfig(
    var nMels: Int = N_MELS_DEFAULT,
    var maxSymbolsPerFrame: Int = 10,
    var flushSymbols: Int = 8,
    var dedupeWindow: Int = 15,
    /** Android 允许 Vulkan / CPU 兜底；需要强制硬件加速时可设为 true。 */
    var requireHardwareBackend: Boolean = false,
)

data class SegmentOptions(
    var maxChars: Int = 84,
    var maxDuration: Double = 7.0,
    var minDuration: Double = 0.8,
    var gapSplit: Double = 0.7,
)

class ParakeetTdtDecoder(
    private val model: ParakeetModel,
    private val vocab: List<String>,
    private val config: DecoderConfig = DecoderConfig(),
    private val log: (String) -> Unit = {},
) {
    private val mel = MelFrontend(config.nMels)

    fun piece(tokenId: Int): String = if (tokenId in vocab.indices) vocab[tokenId] else ""

    fun isPunctuation(tokenId: Int): Boolean {
        val p = piece(tokenId).removePrefix(WORD_BOUNDARY)
        return p == "." || p == "?" || p == "!"
    }

    /** SentencePiece 反分词（兼容裸 `▁` 词边界 token）。 */
    fun decodeTokens(tokenIds: List<Int>): String {
        val out = StringBuilder()
        var pendingSpace = false
        for (tid in tokenIds) {
            if (tid == BLANK_TOKEN_ID || tid < 0) continue
            var p = piece(tid)
            if (p.isEmpty()) continue
            if (p == WORD_BOUNDARY) {
                pendingSpace = true
                continue
            }
            val leading = p.startsWith(WORD_BOUNDARY)
            if (leading) p = p.substring(WORD_BOUNDARY.length)
            if (p.isEmpty()) continue
            if (out.isNotEmpty() && (leading || pendingSpace)) out.append(' ')
            pendingSpace = false
            out.append(p)
        }
        return out.toString().trim()
    }

    /** 由 token 流重建词级时间戳。 */
    fun wordsFromTokens(tokens: List<Int>, timings: List<TokenTiming>): List<WordTiming> {
        if (tokens.isEmpty() || timings.isEmpty()) return emptyList()
        val frameToS = 1.0 / ENCODER_FRAME_RATE
        val words = mutableListOf<WordTiming>()
        val cur = StringBuilder()
        var curStart = 0
        var curConfSum = 0.0
        var curConfN = 0
        var pendingSpace = false

        fun flush(endTime: Double) {
            if (cur.isEmpty()) return
            val text = cur.toString().trim()
            if (text.isNotEmpty()) {
                val start = timings[curStart].frameIndex * frameToS
                val end = max(endTime, start + 0.08)
                val conf = if (curConfN > 0) curConfSum / curConfN else 0.0
                words.add(WordTiming(text, start, end, conf))
            }
            cur.clear()
            curConfSum = 0.0
            curConfN = 0
        }

        val limit = min(tokens.size, timings.size)
        for (i in 0 until limit) {
            val rawPiece = piece(tokens[i])
            if (rawPiece == WORD_BOUNDARY) {
                pendingSpace = true
                continue
            }
            val leading = rawPiece.startsWith(WORD_BOUNDARY)
            val clean = if (leading) rawPiece.substring(WORD_BOUNDARY.length) else rawPiece
            if (clean.isEmpty()) continue
            if ((leading || pendingSpace) && cur.isNotEmpty()) {
                flush(timings[i].frameIndex * frameToS)
                curStart = i
            } else if (cur.isEmpty()) {
                curStart = i
            }
            pendingSpace = false
            cur.append(clean)
            curConfSum += timings[i].confidence
            curConfN++
        }
        val tail = (timings[limit - 1].frameIndex + 2) * frameToS
        flush(tail)
        return words
    }

    fun transcribe(samples: DoubleArray): Transcription {
        if (!model.isLoaded()) model.load()

        val backendName = model.backendName()
        if (config.requireHardwareBackend) {
            val lower = backendName.lowercase()
            val ok = lower.contains("npu") || lower.contains("nnrt") || lower.contains("vulkan") || lower.contains("gpu")
            if (!ok) {
                val msg = "已启用仅硬件加速，但当前后端是「$backendName」。识别终止。"
                log("[中止] $msg")
                error(msg)
            }
        }

        val stats = DecodeStats(audioSeconds = samples.size.toDouble() / SAMPLE_RATE, backend = backendName)
        if (samples.size < WIN_LENGTH) return Transcription("", emptyList(), stats)

        val frames = 1 + (samples.size - WIN_LENGTH) / HOP_LENGTH
        if (frames <= 0) return Transcription("", emptyList(), stats)

        val maxFrames = ENCODER_WINDOW_FRAMES
        val overlap = max(4, maxFrames / 9)
        val state = TdtState.zeros(model.decoderHidden())
        val windowSamples = (maxFrames - 1) * HOP_LENGTH + WIN_LENGTH

        val tokens = mutableListOf<Int>()
        val timings = mutableListOf<TokenTiming>()
        var lastGlobalFrame = 0
        var haveLast = false
        var chunkIdx = 0
        var offset = 0

        while (offset < frames) {
            val size = min(maxFrames, frames - offset)
            val isLast = (offset + size) >= frames
            val sampleStart = offset * HOP_LENGTH
            val sampleEnd = min(samples.size, sampleStart + windowSamples)
            val chunk = samples.copyOfRange(sampleStart, sampleEnd)
            val melWin = mel.logMelWindow(chunk, maxFrames)

            val windowBuf = FloatArray(config.nMels * maxFrames) { i -> melWin.data[i].toFloat() }
            val tEnc = System.currentTimeMillis()
            val enc = model.runEncoder(windowBuf, melWin.validFrames)
            stats.encoderMs += System.currentTimeMillis() - tEnc

            val tDec = System.currentTimeMillis()
            val (wTokens, wTimings) = decodeWindow(enc, state, isLast)
            stats.decoderMs += System.currentTimeMillis() - tDec
            for (tm in wTimings) tm.frameIndex += offset

            if (chunkIdx == 0) {
                tokens.addAll(wTokens)
                timings.addAll(wTimings)
            } else {
                var skip = 0
                if (haveLast) {
                    while (skip < wTimings.size && wTimings[skip].frameIndex <= lastGlobalFrame) skip++
                }
                if (skip < wTokens.size && tokens.isNotEmpty() &&
                    wTokens[skip] == tokens.last() && isPunctuation(wTokens[skip])
                ) {
                    skip++
                }
                val dedupeLen = minOf(config.dedupeWindow, tokens.size, wTokens.size - skip)
                for (len in dedupeLen downTo 2) {
                    var matched = true
                    for (k in 0 until len) {
                        if (tokens[tokens.size - len + k] != wTokens[skip + k]) {
                            matched = false
                            break
                        }
                    }
                    if (matched) {
                        skip += len
                        break
                    }
                }
                var emitEnd = wTokens.size
                if (!isLast && wTimings.isNotEmpty()) {
                    val boundary = if (size > overlap) size - overlap else 0
                    for (idx in wTimings.indices) {
                        if (wTimings[idx].frameIndex - offset >= boundary) {
                            emitEnd = min(emitEnd, idx)
                            break
                        }
                    }
                }
                for (k in skip until emitEnd) {
                    tokens.add(wTokens[k])
                    timings.add(wTimings[k])
                }
            }

            if (timings.isNotEmpty()) {
                lastGlobalFrame = timings.last().frameIndex
                haveLast = true
            }
            chunkIdx++
            if (isLast) break
            offset += (maxFrames - overlap)
        }

        stats.chunks = chunkIdx
        stats.tokens = tokens.size
        val duration = samples.size.toDouble() / SAMPLE_RATE
        val words = wordsFromTokens(tokens, timings).map { w ->
            if (w.end > duration) w.copy(end = duration) else w
        }
        return Transcription(decodeTokens(tokens), words, stats)
    }

    private fun decodeWindow(enc: EncoderOutput, state: TdtState, isLast: Boolean): Pair<List<Int>, List<TokenTiming>> {
        val outTokens = mutableListOf<Int>()
        val outTimings = mutableListOf<TokenTiming>()
        val validFrames = min(enc.validFrames, enc.nFrames)
        if (validFrames <= 0) return outTokens to outTimings

        var lastToken = state.lastToken
        var frame = 0
        while (frame < validFrames) {
            var emitted = 0
            while (frame < validFrames) {
                val step = model.runJoint(lastToken, state.hidden, state.cell, frame)
                val (token, rawDur, conf) = pick(step, frame)
                val dur = if (rawDur <= 0) 1 else rawDur
                if (token == BLANK_TOKEN_ID) {
                    frame = min(frame + dur, validFrames)
                    break
                }
                outTokens.add(token)
                outTimings.add(TokenTiming(token, frame, conf))
                lastToken = token
                state.hidden = step.hidden
                state.cell = step.cell
                state.lastToken = token
                frame = min(frame + dur, validFrames)
                emitted++
                if (emitted >= config.maxSymbolsPerFrame) break
            }
        }

        if (isLast && outTokens.isNotEmpty()) {
            val lastFrame = max(0, validFrames - 1)
            for (n in 0 until config.flushSymbols) {
                val step = model.runJoint(lastToken, state.hidden, state.cell, lastFrame)
                val (token, _, conf) = pick(step, lastFrame)
                if (token == BLANK_TOKEN_ID) break
                outTokens.add(token)
                outTimings.add(TokenTiming(token, lastFrame, conf))
                lastToken = token
                state.hidden = step.hidden
                state.cell = step.cell
                state.lastToken = token
            }
        }
        return outTokens to outTimings
    }

    private fun pick(step: JointStepOutput, frame: Int): Triple<Int, Int, Double> {
        val outDim = model.jointOutDim().takeIf { it > 0 } ?: JOINT_OUT_DIM
        val vocabSize = BLANK_TOKEN_ID + 1
        val base = if (step.logits.size >= outDim * (frame + 1)) frame * outDim else 0

        var bestToken = 0
        var bestScore = Float.NEGATIVE_INFINITY
        for (i in 0 until vocabSize) {
            val v = step.logits[base + i]
            if (v > bestScore) {
                bestScore = v
                bestToken = i
            }
        }

        var bestDurIdx = 0
        var bestDurScore = Float.NEGATIVE_INFINITY
        for (d in 0 until NUM_DURATION_BINS) {
            val v = step.logits[base + vocabSize + d]
            if (v > bestDurScore) {
                bestDurScore = v
                bestDurIdx = d
            }
        }
        return Triple(bestToken, DURATION_BINS[bestDurIdx], bestScore.toDouble())
    }
}

/** 把词级结果聚合成字幕行。 */
fun segmentsFromWords(words: List<WordTiming>, opts: SegmentOptions = SegmentOptions()): MutableList<Cue> {
    val cues = mutableListOf<Cue>()
    val cur = mutableListOf<WordTiming>()

    fun flush() {
        if (cur.isEmpty()) return
        val text = cur.joinToString(" ") { it.text }.trim()
        if (text.isEmpty()) {
            cur.clear()
            return
        }
        var confSum = 0.0
        var confN = 0
        for (w in cur) {
            if (w.confidence > 0.0) {
                confSum += w.confidence
                confN++
            }
        }
        val start = cur.first().start
        val end = max(cur.last().end, start + 0.3)
        cues.add(
            Cue(
                index = cues.size + 1,
                start = start,
                end = end,
                sourceText = text,
                targetText = "",
                confidence = if (confN > 0) confSum / confN else 0.0,
                words = cur.map { it.clone() }.toMutableList(),
            ),
        )
        cur.clear()
    }

    for (word in words) {
        if (cur.isNotEmpty()) {
            val gap = word.start - cur.last().end
            val projected = cur.sumOf { it.text.length + 1 } + word.text.length
            val duration = word.end - cur.first().start
            if (gap > opts.gapSplit || projected > opts.maxChars || duration > opts.maxDuration) {
                flush()
            }
        }
        cur.add(word)
        val last = word.text
        val endsSentence = last.endsWith('.') || last.endsWith('?') || last.endsWith('!') ||
            last.endsWith('\u3002') || last.endsWith('\uFF1F') || last.endsWith('\uFF01')
        if (endsSentence && (word.end - cur.first().start) >= opts.minDuration) {
            flush()
        }
    }
    flush()
    return cues
}

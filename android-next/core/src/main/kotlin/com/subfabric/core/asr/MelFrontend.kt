package com.subfabric.core.asr

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

const val SAMPLE_RATE: Int = 16000
const val N_FFT: Int = 512
const val WIN_LENGTH: Int = 400
const val HOP_LENGTH: Int = 160
const val N_MELS_DEFAULT: Int = 128 // parakeet-tdt-0.6b-v2 uses 128; 110m uses 80
const val F_MIN: Double = 0.0
const val F_MAX: Double = 8000.0
val LOG_GUARD: Double = 2.0.pow(-24.0)
const val NORM_EPS: Double = 1e-5
const val NORM_CONST: Double = 1.0
const val NORM_MAX: Double = 4.0
const val MEL_FRAME_RATE: Double = SAMPLE_RATE.toDouble() / HOP_LENGTH.toDouble()

/** FFT 工作区：预计算 twiddle 因子与位反转表。 */
class FftWorkspace(val n: Int) {
    private val levels: Int
    private val cosTable: DoubleArray
    private val sinTable: DoubleArray
    private val rev: IntArray

    init {
        var lv = 0
        while ((1 shl lv) < n) lv++
        require((1 shl lv) == n) { "FFT 长度必须是 2 的幂，收到 $n" }
        levels = lv

        val half = n shr 1
        cosTable = DoubleArray(half)
        sinTable = DoubleArray(half)
        for (k in 0 until half) {
            val ang = (2.0 * PI * k) / n
            cosTable[k] = cos(ang)
            sinTable[k] = sin(ang)
        }

        rev = IntArray(n)
        for (i in 0 until n) {
            var x = i
            var r = 0
            for (b in 0 until levels) {
                r = (r shl 1) or (x and 1)
                x = x shr 1
            }
            rev[i] = r
        }
    }

    /** 原地复数 FFT（radix-2 DIT）。 */
    fun transform(re: DoubleArray, im: DoubleArray) {
        for (i in 0 until n) {
            val j = rev[i]
            if (j > i) {
                val tr = re[i]; re[i] = re[j]; re[j] = tr
                val ti = im[i]; im[i] = im[j]; im[j] = ti
            }
        }
        var size = 2
        while (size <= n) {
            val half = size shr 1
            val step = n / size
            var i = 0
            while (i < n) {
                var k = 0
                for (j in i until i + half) {
                    val l = j + half
                    val wr = cosTable[k]
                    val wi = -sinTable[k]
                    val xr = re[l]
                    val xi = im[l]
                    val tr = xr * wr - xi * wi
                    val ti = xr * wi + xi * wr
                    re[l] = re[j] - tr
                    im[l] = im[j] - ti
                    re[j] += tr
                    im[j] += ti
                    k += step
                }
                i += size
            }
            size = size shl 1
        }
    }
}

/** 实数 512 点功率谱，等价于 |np.fft.rfft(frame)|^2。 */
class Rfft512 {
    private val sub = N_FFT shr 1
    private val ws = FftWorkspace(sub)
    private val re = DoubleArray(sub)
    private val im = DoubleArray(sub)
    private val xr = DoubleArray(sub + 1)
    private val xi = DoubleArray(sub + 1)
    val power = DoubleArray(sub + 1)

    fun computePower(frame: DoubleArray): DoubleArray {
        for (j in 0 until sub) {
            re[j] = if (2 * j < frame.size) frame[2 * j] else 0.0
            im[j] = if (2 * j + 1 < frame.size) frame[2 * j + 1] else 0.0
        }
        ws.transform(re, im)

        for (k in 0..sub) {
            val kk = (sub - k) % sub
            val ar = re[k % sub]
            val ai = im[k % sub]
            val br = re[kk]
            val bi = -im[kk]
            val er = 0.5 * (ar + br)
            val ei = 0.5 * (ai + bi)
            val dr = 0.5 * (ar - br)
            val di = 0.5 * (ai - bi)
            val orr = di
            val oi = -dr
            val ang = (-2.0 * PI * k) / N_FFT
            val wr = cos(ang)
            val wi = sin(ang)
            xr[k] = er + (orr * wr - oi * wi)
            xi[k] = ei + (orr * wi + oi * wr)
        }

        for (k in 0..sub) {
            val r = xr[k] * 0.5
            val i = xi[k] * 0.5
            power[k] = r * r + i * i
        }
        return power
    }
}

/** Slaney hz -> mel 映射（librosa 默认）。 */
fun hzToMel(freq: Double): Double {
    val fMin = 0.0
    val fSp = 200.0 / 3.0
    val minLogHz = 1000.0
    val minLogMel = (minLogHz - fMin) / fSp
    val logStep = ln(6.4) / 27.0
    return if (freq >= minLogHz) {
        minLogMel + ln(max(freq, 1e-10) / minLogHz) / logStep
    } else {
        (freq - fMin) / fSp
    }
}

/** Slaney mel -> hz 映射。 */
fun melToHz(mel: Double): Double {
    val fMin = 0.0
    val fSp = 200.0 / 3.0
    val minLogHz = 1000.0
    val minLogMel = (minLogHz - fMin) / fSp
    val logStep = ln(6.4) / 27.0
    return if (mel >= minLogMel) {
        minLogHz * exp(logStep * (mel - minLogMel))
    } else {
        fMin + fSp * mel
    }
}

/** 生成 [nMels, nFft/2+1] 的 Slaney 归一化 mel 滤波器组。 */
fun melFilterbank(
    nMels: Int = N_MELS_DEFAULT,
    nFft: Int = N_FFT,
    sampleRate: Int = SAMPLE_RATE,
    fMin: Double = F_MIN,
    fMax: Double = F_MAX,
    slaneyNorm: Boolean = true,
): DoubleArray {
    val nFreqs = (nFft shr 1) + 1
    val fb = DoubleArray(nMels * nFreqs)

    val fftFreqs = DoubleArray(nFreqs) { i -> (i.toDouble() * sampleRate) / nFft }
    val melMin = hzToMel(fMin)
    val melMax = hzToMel(fMax)
    val hzPts = DoubleArray(nMels + 2) { i ->
        melToHz(melMin + ((melMax - melMin) * i) / (nMels + 1))
    }

    for (m in 0 until nMels) {
        val lower = hzPts[m]
        val center = hzPts[m + 1]
        val upper = hzPts[m + 2]
        val leftWidth = center - lower
        val rightWidth = upper - center
        val base = m * nFreqs
        for (k in 0 until nFreqs) {
            val f = fftFreqs[k]
            val rising = if (leftWidth > 0.0) (f - lower) / leftWidth else 0.0
            val falling = if (rightWidth > 0.0) (upper - f) / rightWidth else 0.0
            var w = min(rising, falling)
            if (w < 0.0) w = 0.0
            if (slaneyNorm) {
                val denom = upper - lower
                if (denom > 0.0) w *= 2.0 / denom
            }
            fb[base + k] = w
        }
    }
    return fb
}

/** [nMels, nFrames] 的 log-mel 特征结果。 */
class MelFrameSet(
    val data: DoubleArray,
    val nMels: Int,
    val nFrames: Int,
    val validFrames: Int = nFrames,
) {
    fun at(mel: Int, frame: Int): Double = data[mel * nFrames + frame]
}

/** Parakeet log-mel 前端（1:1 对齐 HarmonyOS MelFrontend.ets）。 */
class MelFrontend(val nMels: Int = N_MELS_DEFAULT) {
    private val nFreqs = (N_FFT shr 1) + 1
    private val fb = melFilterbank(nMels)
    private val fft = Rfft512()
    // 周期 Hann 窗：denominator = WIN_LENGTH（对齐 golden window.json 与 scipy/librosa periodic hann）
    val window = DoubleArray(WIN_LENGTH) { i ->
        0.5 - 0.5 * cos((2.0 * PI * i) / WIN_LENGTH)
    }

    fun framePower(samples: DoubleArray, offset: Int): DoubleArray {
        val frame = DoubleArray(WIN_LENGTH) { i ->
            val idx = offset + i
            (if (idx in samples.indices) samples[idx] else 0.0) * window[i]
        }
        return fft.computePower(frame)
    }

    fun logMel(samples: DoubleArray, normalize: Boolean = true): MelFrameSet {
        if (samples.size < WIN_LENGTH) {
            val padded = DoubleArray(WIN_LENGTH)
            samples.copyInto(padded, 0, 0, samples.size)
            return computeOn(padded, normalize, 1, 1)
        }
        val nFrames = 1 + (samples.size - WIN_LENGTH) / HOP_LENGTH
        return computeOn(samples, normalize, nFrames, nFrames)
    }

    fun logMelWindow(samples: DoubleArray, windowFrames: Int): MelFrameSet {
        val needSamples = (windowFrames - 1) * HOP_LENGTH + WIN_LENGTH
        val x = if (samples.size < needSamples) {
            DoubleArray(needSamples).also { samples.copyInto(it, 0, 0, samples.size) }
        } else {
            samples
        }
        val rawValid = when {
            samples.size >= WIN_LENGTH -> 1 + (samples.size - WIN_LENGTH) / HOP_LENGTH
            samples.isNotEmpty() -> 1
            else -> 0
        }
        return computeOn(x, true, windowFrames, min(rawValid, windowFrames))
    }

    private fun computeOn(x: DoubleArray, normalize: Boolean, nFrames: Int, validFrames: Int): MelFrameSet {
        val out = DoubleArray(nMels * nFrames)
        val frame = DoubleArray(WIN_LENGTH)

        for (t in 0 until nFrames) {
            val off = t * HOP_LENGTH
            for (i in 0 until WIN_LENGTH) {
                val idx = off + i
                frame[i] = (if (idx < x.size) x[idx] else 0.0) * window[i]
            }
            val power = fft.computePower(frame)
            for (m in 0 until nMels) {
                val base = m * nFreqs
                var acc = 0.0
                for (k in 0 until nFreqs) {
                    val w = fb[base + k]
                    if (w != 0.0) acc += power[k] * w
                }
                out[m * nFrames + t] = ln(acc + LOG_GUARD)
            }
        }

        if (!normalize) return MelFrameSet(out, nMels, nFrames, validFrames)

        val n = if (validFrames > 0) validFrames else nFrames
        for (m in 0 until nMels) {
            val base = m * nFrames
            var sum = 0.0
            for (t in 0 until n) sum += out[base + t]
            val mean = sum / n
            var varSum = 0.0
            for (t in 0 until n) {
                val d = out[base + t] - mean
                varSum += d * d
            }
            val denom = sqrt(varSum / n) + NORM_EPS
            for (t in 0 until n) {
                var v = (out[base + t] - mean) / denom
                if (v > NORM_MAX) v = NORM_MAX
                else if (v < -NORM_MAX) v = -NORM_MAX
                out[base + t] = v * NORM_CONST
            }
            for (t in n until nFrames) out[base + t] = 0.0
        }
        return MelFrameSet(out, nMels, nFrames, validFrames)
    }
}

/** 16 位 PCM 转 Float64 样本。 */
fun pcm16ToDouble(pcm: ShortArray): DoubleArray = DoubleArray(pcm.size) { pcm[it].toDouble() }

/** 线性重采样到 16 kHz（整数倍下采样先做 box 平均抗混叠）。 */
fun resampleTo16k(input: DoubleArray, sourceRate: Int): DoubleArray {
    if (sourceRate == SAMPLE_RATE) return input
    if (sourceRate <= 0 || input.isEmpty()) return DoubleArray(0)

    if (sourceRate > SAMPLE_RATE && sourceRate % SAMPLE_RATE == 0) {
        val factor = sourceRate / SAMPLE_RATE
        val outLen = input.size / factor
        return DoubleArray(outLen) { i ->
            var acc = 0.0
            val base = i * factor
            for (j in 0 until factor) acc += input[base + j]
            acc / factor
        }
    }

    val ratio = SAMPLE_RATE.toDouble() / sourceRate.toDouble()
    val outLen = max(1, floor(input.size * ratio).toInt())
    return DoubleArray(outLen) { i ->
        val pos = i / ratio
        val i0 = floor(pos).toInt()
        val i1 = min(i0 + 1, input.size - 1)
        val frac = pos - i0
        val a = if (i0 in input.indices) input[i0] else 0.0
        val b = if (i1 in input.indices) input[i1] else 0.0
        a + (b - a) * frac
    }
}

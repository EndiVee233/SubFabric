package com.subfabric.core.util

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.roundToLong

private fun pad(value: Number, width: Int): String {
    var s = floor(abs(value.toDouble())).toLong().toString()
    while (s.length < width) {
        s = "0$s"
    }
    return s
}

/**
 * 秒 -> "HH:MM:SS,mmm"（SRT）或 "HH:MM:SS.mmm"（VTT）。
 * 与 HarmonyOS common/util/TimeUtil.ets 与 editor/js/srt.js 对齐。
 */
fun formatTimestamp(seconds: Double, comma: Boolean = true): String {
    val safe = max(0.0, if (seconds.isFinite()) seconds else 0.0)
    val totalMs = (safe * 1000.0).roundToLong()
    val ms = totalMs % 1000L
    val totalSec = totalMs / 1000L
    val s = totalSec % 60L
    val totalMin = totalSec / 60L
    val m = totalMin % 60L
    val h = totalMin / 60L
    val sep = if (comma) ',' else '.'
    return "${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}$sep${pad(ms, 3)}"
}

/** 秒 -> ASS 时间戳 "H:MM:SS.cc"（厘秒）。 */
fun formatAssTime(seconds: Double): String {
    val safe = max(0.0, if (seconds.isFinite()) seconds else 0.0)
    val totalCs = (safe * 100.0).roundToLong()
    val cs = totalCs % 100L
    val totalSec = totalCs / 100L
    val s = totalSec % 60L
    val totalMin = totalSec / 60L
    val m = totalMin % 60L
    val h = totalMin / 60L
    return "$h:${pad(m, 2)}:${pad(s, 2)}.${pad(cs, 2)}"
}

/**
 * 接受 "1:02:03.5" / "02:03,500" / "12.34" / "83.2" 等多种写法并转成秒。
 */
fun parseTimestamp(text: String): Double {
    val t = text.trim().replace(',', '.')
    if (t.isEmpty()) return 0.0

    val parts = t.split(':')
    if (parts.size == 1) {
        val v = parts[0].toDoubleOrNull()
        return if (v != null && v.isFinite()) max(0.0, v) else 0.0
    }

    val h: Double
    val m: Double
    val s: Double
    if (parts.size == 2) {
        h = 0.0
        m = parts[0].toDoubleOrNull() ?: 0.0
        s = parts[1].toDoubleOrNull() ?: 0.0
    } else {
        var acc = 0.0
        for (i in 0 until parts.size - 2) {
            val v = parts[i].toDoubleOrNull()
            acc = acc * 60.0 + if (v != null && v.isFinite()) v else 0.0
        }
        h = acc
        m = parts[parts.size - 2].toDoubleOrNull() ?: 0.0
        s = parts[parts.size - 1].toDoubleOrNull() ?: 0.0
    }

    val hh = if (h.isFinite()) h else 0.0
    val mm = if (m.isFinite()) m else 0.0
    val ss = if (s.isFinite()) s else 0.0
    return max(0.0, hh * 3600.0 + mm * 60.0 + ss)
}

/** "MM:SS" 或 "MM:SS.d" 形式的紧凑时间轴标签。 */
fun formatClock(seconds: Double, withMs: Boolean = false): String {
    val safe = max(0.0, if (seconds.isFinite()) seconds else 0.0)
    val totalSec = floor(safe).toLong()
    val m = totalSec / 60L
    val s = totalSec % 60L
    if (!withMs) return "${pad(m, 2)}:${pad(s, 2)}"
    val d = ((safe - totalSec) * 10.0).roundToLong()
    return "${pad(m, 2)}:${pad(s, 2)}.${pad(d, 1)}"
}

/** 便于表格显示的小数秒字符串。 */
fun formatSeconds(seconds: Double, digits: Int = 2): String {
    val f = 10.0.pow(digits)
    val rounded = (max(0.0, if (seconds.isFinite()) seconds else 0.0) * f).roundToLong() / f
    return "%.${digits}f".format(java.util.Locale.ROOT, rounded)
}

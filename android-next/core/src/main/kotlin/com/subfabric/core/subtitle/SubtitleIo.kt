package com.subfabric.core.subtitle

import com.subfabric.core.model.Cue
import com.subfabric.core.model.WordTiming
import com.subfabric.core.util.formatAssTime
import com.subfabric.core.util.formatTimestamp
import com.subfabric.core.util.parseTimestamp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round
import kotlin.math.roundToInt

/** SRT/VTT 时间行：允许逗号或点作为小数分隔符，允许 1~3 位毫秒。 */
private val TIME_LINE = Regex("""(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})""")

/** 去掉 UTF-8 BOM。 */
fun stripBom(text: String): String =
    if (text.isNotEmpty() && text[0] == '\uFEFF') text.substring(1) else text

/** 统一换行符为 \n。 */
fun normalizeNewlines(text: String): String =
    stripBom(text).replace("\r\n", "\n").replace("\r", "\n")

// ------------------------------------------------------------------ 导出

/** 导出 SRT。bilingual 为 true 时译文在上、原文在下。 */
fun writeSrt(cues: List<Cue>, bilingual: Boolean = false, preferSource: Boolean = false): String {
    val out = ArrayList<String>(cues.size * 4)
    var idx = 0
    for (cue in cues) {
        val src = cue.sourceText.trim()
        val tgt = cue.targetText.trim()
        if (src.isEmpty() && tgt.isEmpty()) continue
        idx++
        out.add(idx.toString())
        out.add("${formatTimestamp(cue.start)} --> ${formatTimestamp(cue.end)}")
        if (bilingual) {
            if (tgt.isNotEmpty()) out.add(tgt)
            if (src.isNotEmpty()) out.add(src)
        } else {
            val body = if (preferSource) src.ifEmpty { tgt } else cue.bestText()
            out.add(body)
        }
        out.add("")
    }
    return out.joinToString("\n")
}

/** 只导出原文（识别稿）。 */
fun writeSourceSrt(cues: List<Cue>): String = writeSrt(cues, bilingual = false, preferSource = true)

/** 导出 WebVTT（时间戳用点号，带 WEBVTT 头）。 */
fun writeVtt(cues: List<Cue>): String {
    val out = ArrayList<String>(cues.size * 3 + 2)
    out.add("WEBVTT")
    out.add("")
    for (cue in cues) {
        val body = cue.bestText()
        if (body.isEmpty()) continue
        out.add("${formatTimestamp(cue.start, comma = false)} --> ${formatTimestamp(cue.end, comma = false)}")
        out.add(body)
        out.add("")
    }
    return out.joinToString("\n")
}

private fun jsonEscape(s: String): String = buildString(s.length + 8) {
    append('"')
    for (ch in s) {
        when (ch) {
            '"' -> append("\\\"")
            '\\' -> append("\\\\")
            '\b' -> append("\\b")
            '\u000C' -> append("\\f")
            '\n' -> append("\\n")
            '\r' -> append("\\r")
            '\t' -> append("\\t")
            else -> if (ch.code < 0x20) append("\\u%04x".format(ch.code)) else append(ch)
        }
    }
    append('"')
}

private fun round4(v: Double): Double = round(v * 10000.0) / 10000.0

/** 导出逐词 JSON（无第三方 JSON 依赖，供其它工具消费）。 */
fun writeJson(cues: List<Cue>, meta: Map<String, String> = emptyMap()): String = buildString {
    append("{\n  \"meta\": {")
    if (meta.isNotEmpty()) {
        append('\n')
        meta.entries.forEachIndexed { idx, (k, v) ->
            append("    ").append(jsonEscape(k)).append(": ").append(jsonEscape(v))
            if (idx < meta.size - 1) append(',')
            append('\n')
        }
        append("  ")
    }
    append("},\n  \"cues\": [")
    if (cues.isNotEmpty()) {
        append('\n')
        cues.forEachIndexed { ci, c ->
            append("    {\n")
            append("      \"index\": ").append(c.index).append(",\n")
            append("      \"start\": ").append(round4(c.start)).append(",\n")
            append("      \"end\": ").append(round4(c.end)).append(",\n")
            append("      \"source_text\": ").append(jsonEscape(c.sourceText)).append(",\n")
            append("      \"target_text\": ").append(jsonEscape(c.targetText)).append(",\n")
            append("      \"confidence\": ").append(round4(c.confidence)).append(",\n")
            append("      \"words\": [")
            if (c.words.isNotEmpty()) {
                append('\n')
                c.words.forEachIndexed { wi, w ->
                    append("        { \"text\": ").append(jsonEscape(w.text))
                        .append(", \"start\": ").append(round4(w.start))
                        .append(", \"end\": ").append(round4(w.end)).append(" }")
                    if (wi < c.words.size - 1) append(',')
                    append('\n')
                }
                append("      ")
            }
            append("]\n    }")
            if (ci < cues.size - 1) append(',')
            append('\n')
        }
        append("  ")
    }
    append("]\n}")
}

// ------------------------------------------------------------------ 读入

/** 解析 SRT / VTT 文本（按空行分块）。 */
fun readSubtitles(text: String): MutableList<Cue> {
    val body = normalizeNewlines(text)
    val cues = mutableListOf<Cue>()
    val blocks = body.split(Regex("\n{2,}"))

    for (block in blocks) {
        val lines = block.split('\n').filter { it.trim().isNotEmpty() }
        if (lines.isEmpty()) continue
        if (lines.size == 1 && (
                lines[0].startsWith("WEBVTT") ||
                    lines[0].startsWith("NOTE") ||
                    lines[0].startsWith("STYLE")
                )
        ) {
            continue
        }

        val timeIdx = lines.indexOfFirst { it.contains("-->") }
        if (timeIdx < 0) continue
        val m = TIME_LINE.find(lines[timeIdx]) ?: continue

        val bodyText = lines.subList(timeIdx + 1, lines.size)
            .joinToString(" ") { it.trim() }
            .trim()
        if (bodyText.isEmpty()) continue

        cues.add(
            Cue(
                index = cues.size + 1,
                start = parseTimestamp(m.groupValues[1]),
                end = parseTimestamp(m.groupValues[2]),
                sourceText = bodyText,
                targetText = "",
            ),
        )
    }
    return cues
}

/** 包含 CJK 基本汉字即视为中文。 */
fun looksChinese(text: String): Boolean = text.any { it.code in 0x4E00..0x9FFF }

/** 导入 SRT/VTT 时把内容放入原文或译文栏。 */
fun readAsCues(text: String, asTranslated: Boolean = false): MutableList<Cue> {
    val cues = readSubtitles(text)
    if (asTranslated) {
        for (cue in cues) {
            cue.targetText = cue.sourceText
            cue.sourceText = ""
        }
    }
    return cues
}

// ------------------------------------------------------------------ ASS 导出

/** ASS 转义：反斜杠与花括号转义，换行变为 \N。 */
fun assEscape(text: String): String =
    text.replace("\\", "\\\\")
        .replace("{", "\\{")
        .replace("}", "\\}")
        .replace("\n", "\\N")

/** 智能引号/破折号换为 ASCII，避免部分字体缺字。 */
fun assSafeQuote(text: String): String =
    text.replace(Regex("[\u2018\u2019\u201B]"), "'")
        .replace(Regex("[\u201C\u201D]"), "\"")
        .replace("\u2014", "-")
        .replace("\u2013", "-")
        .replace("\u2026", "...")

data class AssStyle(
    val name: String = "Main",
    val font: String = "Noto Sans CJK SC",
    val fontSize: Int = 54,
    var primaryColour: String = "&H00FFFFFF",
    var outlineColour: String = "&H00101010",
    var backColour: String = "&H80000000",
    var borderStyle: Int = 1,
    var outline: Int = 3,
    var shadow: Int = 1,
    var alignment: Int = 2,
    var marginL: Int = 60,
    var marginR: Int = 60,
    var marginV: Int = 54,
)

data class AssExportOptions(
    var useTranslation: Boolean = true,
    var secondLine: Boolean = true,
    var width: Int = 1920,
    var height: Int = 1080,
    var font: String = "Noto Sans CJK SC",
    var fontSize: Int = 54,
    var karaoke: Boolean = false,
    var karaokeColour: String = "&H0062F6FF",
    var karaokeMaxWords: Int = 14,
)

data class KaraokeEvent(
    val start: Double,
    val end: Double,
    val text: String,
)

/** 生成 ASS 文件，可选逐词颜色覆盖卡拉 OK。 */
fun writeAss(cues: List<Cue>, opts: AssExportOptions = AssExportOptions()): String {
    val mainStyle = AssStyle("Main", opts.font, opts.fontSize)
    val subStyle = AssStyle(
        name = "Sub",
        font = opts.font,
        fontSize = max(20, (opts.fontSize * 0.62).roundToInt()),
        outline = 2,
        marginV = 16,
    )
    val styles = listOf(mainStyle, subStyle)

    val out = mutableListOf<String>()
    out.add("[Script Info]")
    out.add("ScriptType: v4.00+")
    out.add("PlayResX: ${opts.width}")
    out.add("PlayResY: ${opts.height}")
    out.add("WrapStyle: 0")
    out.add("ScaledBorderAndShadow: yes")
    out.add("")
    out.add("[V4+ Styles]")
    out.add(
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, " +
            "OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, " +
            "Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, " +
            "MarginV, Encoding",
    )
    for (s in styles) {
        out.add(
            "Style: ${s.name},${s.font},${s.fontSize},${s.primaryColour},&H000000FF," +
                "${s.outlineColour},${s.backColour},0,0,0,0,100,100,0,0,${s.borderStyle}," +
                "${s.outline},${s.shadow},${s.alignment},${s.marginL},${s.marginR},${s.marginV},134",
        )
    }
    out.add("")
    out.add("[Events]")
    out.add("Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text")

    for (cue in cues) {
        val primary = if (opts.useTranslation) {
            cue.targetText.trim().ifEmpty { cue.sourceText.trim() }
        } else {
            cue.sourceText.trim().ifEmpty { cue.targetText.trim() }
        }
        if (primary.isEmpty()) continue
        val start = formatAssTime(cue.start)
        val end = formatAssTime(max(cue.end, cue.start + 0.2))

        if (opts.karaoke && cue.words.isNotEmpty() &&
            (opts.karaokeMaxWords <= 0 || cue.words.size <= opts.karaokeMaxWords)
        ) {
            for (ev in karaokeEvents(cue.words, cue.start, cue.end, opts.karaokeColour)) {
                out.add("Dialogue: 0,${formatAssTime(ev.start)},${formatAssTime(ev.end)},Main,,0,0,0,,${ev.text}")
            }
        } else {
            out.add("Dialogue: 0,$start,$end,Main,,0,0,0,,${assEscape(assSafeQuote(primary))}")
        }

        if (opts.secondLine) {
            val secondary = if (opts.useTranslation) cue.sourceText.trim() else cue.targetText.trim()
            if (secondary.isNotEmpty() && secondary != primary) {
                out.add("Dialogue: 0,$start,$end,Sub,,0,0,0,,${assEscape(assSafeQuote(secondary))}")
            }
        }
    }
    return out.joinToString("\n") + "\n"
}

/** 把一行词的逐词时间戳展开成多个 ASS 事件。 */
fun karaokeEvents(words: List<WordTiming>, cueStart: Double, cueEnd: Double, colour: String): List<KaraokeEvent> {
    if (words.isEmpty()) return emptyList()
    val n = words.size
    val bounds = DoubleArray(n + 1)
    bounds[0] = max(0.0, min(cueStart, words[0].start))
    for (i in 0 until n - 1) {
        val mid = (words[i].end + words[i + 1].start) / 2.0
        bounds[i + 1] = max(words[i].start, min(mid, words[i + 1].end))
    }
    bounds[n] = max(words[n - 1].end, cueEnd)

    val events = ArrayList<KaraokeEvent>(n)
    for (i in 0 until n) {
        val start = bounds[i]
        val end = max(bounds[i + 1], start + 0.04)
        val text = buildString {
            for (k in 0 until n) {
                if (k > 0) append(' ')
                val piece = assEscape(words[k].text)
                if (k == i) append("{\\c").append(colour).append('}').append(piece).append("{\\c}")
                else append(piece)
            }
        }
        events.add(KaraokeEvent(start, end, text))
    }
    return events
}

/** 快捷入口：生成逐词卡拉 OK ASS。 */
fun writeKaraokeAss(cues: List<Cue>, opts: AssExportOptions = AssExportOptions()): String =
    writeAss(cues, opts.copy(karaoke = true))

/** 导出纯文本。 */
fun cuesToPlainText(cues: List<Cue>, useTranslation: Boolean = false): String =
    cues.map { if (useTranslation) it.targetText.trim() else it.sourceText.trim() }
        .filter { it.isNotEmpty() }
        .joinToString("\n")

package com.subfabric.core.subtitle

/** 术语表条目（src -> dst）。 */
data class GlossaryTerm(val src: String, val dst: String)

data class GlossaryParseResult(
    val terms: List<GlossaryTerm>,
    val duplicateLines: Set<Int>,
    val exactDuplicateCount: Int,
    val sourceDuplicateCount: Int,
)

/**
 * 解析纯文本术语表（支持 `原文 = 译文`、`原文 -> 译文`、`原文\t译文`）。
 * 同时标记完全重复与同原文重复行号（1-based），供 UI 实时标红提示。
 */
fun parseGlossaryWithDuplicates(raw: String): GlossaryParseResult {
    val terms = mutableListOf<GlossaryTerm>()
    val dupLines = mutableSetOf<Int>()
    val seenPairs = mutableMapOf<String, Int>()
    val seenSources = mutableMapOf<String, Int>()
    var exactDups = 0
    var sourceDups = 0

    raw.replace("\r\n", "\n").replace("\r", "\n").split('\n').forEachIndexed { idx, line ->
        val lineNo = idx + 1
        val trimmed = line.trim()
        if (trimmed.isEmpty() || trimmed.startsWith("#")) return@forEachIndexed
        val m = Regex("""^(.+?)\s*(?:->|=>|→|=|\t)\s*(.+)$""").matchEntire(trimmed) ?: return@forEachIndexed
        val src = m.groupValues[1].trim()
        val dst = m.groupValues[2].trim()
        if (src.isEmpty() || dst.isEmpty()) return@forEachIndexed

        val srcKey = src.lowercase()
        val pairKey = "$srcKey\u0000${dst.lowercase()}"
        val prevPairLine = seenPairs[pairKey]
        val prevSrcLine = seenSources[srcKey]
        if (prevPairLine != null) {
            dupLines.add(prevPairLine)
            dupLines.add(lineNo)
            exactDups++
        } else if (prevSrcLine != null) {
            dupLines.add(prevSrcLine)
            dupLines.add(lineNo)
            sourceDups++
        } else {
            seenPairs[pairKey] = lineNo
            seenSources[srcKey] = lineNo
        }
        terms.add(GlossaryTerm(src, dst))
    }
    return GlossaryParseResult(terms, dupLines, exactDups, sourceDups)
}

/** 构造批量翻译提示词（附带术语表与上下文）。 */
fun buildBatchTranslatePrompt(
    lines: List<String>,
    glossary: List<GlossaryTerm> = emptyList(),
    context: List<String> = emptyList(),
    customPrompt: String = "",
): Pair<String, String> {
    val sys = buildString {
        append("你是专业字幕翻译员。请将用户给出的编号英文字幕逐行翻译成自然、简洁、口语化的简体中文字幕。\n")
        append("严格要求：\n")
        append("1. 必须按相同编号逐行返回，格式为 `1|译文`，不要合并或拆行，不要输出多余解释。\n")
        append("2. 保留游戏/专有名词与数字准确，避免冗余长句。\n")
        if (glossary.isNotEmpty()) {
            append("\n术语表（必须遵守）：\n")
            glossary.take(120).forEach { append("- ${it.src} => ${it.dst}\n") }
        }
        if (customPrompt.isNotBlank()) {
            append("\n补充要求：\n").append(customPrompt.trim()).append('\n')
        }
    }
    val user = buildString {
        if (context.isNotEmpty()) {
            append("【上文参考（无需翻译）】\n")
            context.forEach { append(it).append('\n') }
            append('\n')
        }
        append("【请翻译以下 ${lines.size} 行】\n")
        lines.forEachIndexed { idx, line ->
            append("${idx + 1}|${line.replace('\n', ' ').trim()}\n")
        }
    }
    return sys to user
}

/** 解析模型返回的 `1|译文` 行列表；缺失行返回 null。 */
fun parseBatchTranslateReply(reply: String, expectedCount: Int): List<String?> {
    val result = MutableList<String?>(expectedCount) { null }
    val cleaned = reply
        .replace(Regex("^```[a-zA-Z]*\\s*\\n?", RegexOption.MULTILINE), "")
        .replace(Regex("\\n?```\\s*$", RegexOption.MULTILINE), "")
    val lineRe = Regex("""^\s*(\d+)\s*[|｜:：、.]\s*(.+?)\s*$""")
    for (rawLine in cleaned.replace("\r\n", "\n").split('\n')) {
        val m = lineRe.matchEntire(rawLine) ?: continue
        val idx = m.groupValues[1].toIntOrNull() ?: continue
        if (idx in 1..expectedCount) {
            result[idx - 1] = m.groupValues[2].trim()
        }
    }
    return result
}

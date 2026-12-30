package com.subfabric.core

import com.subfabric.core.subtitle.GlossaryTerm
import com.subfabric.core.subtitle.buildBatchTranslatePrompt
import com.subfabric.core.subtitle.parseBatchTranslateReply
import com.subfabric.core.subtitle.parseGlossaryWithDuplicates
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class GlossaryAndTranslateTest {
    @Test
    fun detectsExactAndSourceDuplicatesInGlossary() {
        val raw = """
            # comment
            Enderman = 末影人
            JumperWho => Jumper
            enderman = 末影人
            JumperWho -> 跳哥
        """.trimIndent()
        val parsed = parseGlossaryWithDuplicates(raw)
        assertEquals(4, parsed.terms.size)
        assertEquals(1, parsed.exactDuplicateCount)
        assertEquals(1, parsed.sourceDuplicateCount)
        assertTrue(parsed.duplicateLines.containsAll(setOf(2, 3, 4, 5)))
    }

    @Test
    fun buildsPromptAndParsesNumberedReply() {
        val (sys, user) = buildBatchTranslatePrompt(
            lines = listOf("An Enderman was chasing me.", "This is so winnable!"),
            glossary = listOf(GlossaryTerm("Enderman", "末影人")),
            context = listOf("How did you die?"),
        )
        assertTrue(sys.contains("Enderman => 末影人"))
        assertTrue(user.contains("1|An Enderman was chasing me."))
        assertTrue(user.contains("2|This is so winnable!"))

        val reply = """
            ```
            1|末影人一路追着我砍
            2|这波超有戏！
            ```
        """.trimIndent()
        val parsed = parseBatchTranslateReply(reply, 2)
        assertEquals(listOf("末影人一路追着我砍", "这波超有戏！"), parsed)
    }
}

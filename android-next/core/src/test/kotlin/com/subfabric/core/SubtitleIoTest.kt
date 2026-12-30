package com.subfabric.core

import com.subfabric.core.model.Cue
import com.subfabric.core.model.WordTiming
import com.subfabric.core.subtitle.assEscape
import com.subfabric.core.subtitle.cuesToPlainText
import com.subfabric.core.subtitle.looksChinese
import com.subfabric.core.subtitle.readAsCues
import com.subfabric.core.subtitle.readSubtitles
import com.subfabric.core.subtitle.writeAss
import com.subfabric.core.subtitle.writeJson
import com.subfabric.core.subtitle.writeKaraokeAss
import com.subfabric.core.subtitle.writeSrt
import com.subfabric.core.subtitle.writeVtt
import com.subfabric.core.subtitle.AssExportOptions
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SubtitleIoTest {
    @Test
    fun roundTripsSrtWithBomAndCrlf() {
        val raw = "\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\nHello world\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,200\r\n你好世界\r\n"
        val cues = readSubtitles(raw)
        assertEquals(2, cues.size)
        assertEquals(1.0, cues[0].start, 1e-6)
        assertEquals("Hello world", cues[0].sourceText)
        assertFalse(looksChinese(cues[0].sourceText))
        assertTrue(looksChinese(cues[1].sourceText))

        val out = writeSrt(cues, bilingual = false, preferSource = true)
        assertTrue(out.contains("00:00:01,000 --> 00:00:02,500"))
        assertTrue(out.contains("你好世界"))
    }

    @Test
    fun readsAsTranslatedAndWritesBilingualAndVtt() {
        val cues = readAsCues("1\n00:00:00,500 --> 00:00:01,500\n中文字幕\n", asTranslated = true)
        assertEquals("", cues[0].sourceText)
        assertEquals("中文字幕", cues[0].targetText)
        cues[0].sourceText = "English line"

        val bi = writeSrt(cues, bilingual = true)
        assertTrue(bi.contains("中文字幕\nEnglish line"))
        val vtt = writeVtt(cues)
        assertTrue(vtt.startsWith("WEBVTT\n"))
        assertTrue(vtt.contains("00:00:00.500 --> 00:00:01.500"))
        assertEquals("English line", cuesToPlainText(cues, useTranslation = false))
    }

    @Test
    fun writesAssKaraokeAndJsonSafely() {
        val cue = Cue(
            index = 1,
            start = 1.0,
            end = 2.0,
            sourceText = "a {b}\\c",
            targetText = "你好",
            words = mutableListOf(
                WordTiming("Hello", 1.0, 1.4, 0.9),
                WordTiming("world", 1.45, 1.95, 0.8),
            ),
        )
        assertEquals("a \\{b\\}\\\\c", assEscape("a {b}\\c"))
        val ass = writeKaraokeAss(listOf(cue), AssExportOptions(useTranslation = false, secondLine = true))
        assertTrue(ass.contains("[Script Info]"))
        assertTrue(ass.contains("{\\c&H0062F6FF}Hello{\\c} world"))
        assertTrue(ass.contains("Hello {\\c&H0062F6FF}world{\\c}"))
        assertTrue(ass.contains("Sub,,0,0,0,,你好"))

        val regularAss = writeAss(listOf(cue), AssExportOptions(useTranslation = true, secondLine = true))
        assertTrue(regularAss.contains("Main,,0,0,0,,你好"))
        assertTrue(regularAss.contains("Sub,,0,0,0,,a \\{b\\}\\\\c"))

        val jsonObj = JSONObject(writeJson(listOf(cue), mapOf("title" to "Demo")))
        assertEquals("Demo", jsonObj.getJSONObject("meta").getString("title"))
        assertEquals(2, jsonObj.getJSONArray("cues").getJSONObject(0).getJSONArray("words").length())
    }
}

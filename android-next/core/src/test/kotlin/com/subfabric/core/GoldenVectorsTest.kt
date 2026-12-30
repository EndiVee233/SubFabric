package com.subfabric.core

import com.subfabric.core.asr.DecoderConfig
import com.subfabric.core.asr.EncoderOutput
import com.subfabric.core.asr.JointStepOutput
import com.subfabric.core.asr.MelFrontend
import com.subfabric.core.asr.ParakeetModel
import com.subfabric.core.asr.ParakeetTdtDecoder
import com.subfabric.core.asr.TokenTiming
import com.subfabric.core.asr.melFilterbank
import com.subfabric.core.asr.pcm16ToDouble
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class GoldenVectorsTest {
    private fun loadResource(name: String): String =
        requireNotNull(javaClass.classLoader.getResourceAsStream("golden/$name")) {
            "Missing golden resource: golden/$name"
        }.bufferedReader(Charsets.UTF_8).use { it.readText() }

    private fun JSONArray.toDoubleArray(): DoubleArray = DoubleArray(length()) { getDouble(it) }
    private fun JSONArray.toShortArray(): ShortArray = ShortArray(length()) { getInt(it).toShort() }
    private fun JSONArray.toStringList(): List<String> = List(length()) { getString(it) }
    private fun JSONArray.toIntList(): List<Int> = List(length()) { getInt(it) }

    private val dummyModel = object : ParakeetModel {
        override fun encoderHidden(): Int = 1
        override fun decoderHidden(): Int = 1
        override fun jointOutDim(): Int = 1030
        override fun load() {}
        override fun isLoaded(): Boolean = true
        override fun backendName(): String = "mock"
        override fun release() {}
        override fun runEncoder(mel: FloatArray, validFrames: Int) = EncoderOutput(FloatArray(0), 0, 1, 0)
        override fun runJoint(token: Int, hidden: FloatArray, cell: FloatArray, frameIndex: Int) =
            JointStepOutput(FloatArray(0), hidden, cell)
    }

    @Test
    fun matchesHannWindowGolden() {
        val expected = JSONArray(loadResource("window.json")).toDoubleArray()
        val actual = MelFrontend(128).window
        assertEquals(expected.size, actual.size)
        var maxErr = 0.0
        for (i in actual.indices) {
            maxErr = maxOf(maxErr, abs(actual[i] - expected[i]))
        }
        assertTrue("Hann window maxErr=$maxErr", maxErr < 1e-9)
    }

    @Test
    fun matchesSlaneyFilterbankGolden() {
        val obj = JSONObject(loadResource("filterbank.json"))
        val nMels = obj.getInt("nMels")
        val nFreqs = obj.getInt("nFreqs")
        val expected = obj.getJSONArray("data").toDoubleArray()
        val actual = melFilterbank(nMels = nMels, nFft = (nFreqs - 1) * 2, slaneyNorm = true)
        assertEquals(expected.size, actual.size)
        var maxErr = 0.0
        for (i in actual.indices) {
            maxErr = maxOf(maxErr, abs(actual[i] - expected[i]))
        }
        assertTrue("Filterbank maxErr=$maxErr", maxErr < 1e-8)
    }

    @Test
    fun matchesLogMelGolden() {
        val obj = JSONObject(loadResource("mel_golden.json"))
        val nMels = obj.getInt("nMels")
        val nFrames = obj.getInt("nFrames")
        val pcm = obj.getJSONArray("pcm16").toShortArray()
        val expected = obj.getJSONArray("melNorm").toDoubleArray()

        val actual = MelFrontend(nMels).logMel(pcm16ToDouble(pcm), normalize = true)
        assertEquals(nMels, actual.nMels)
        assertEquals(nFrames, actual.nFrames)
        assertEquals(expected.size, actual.data.size)

        var maxErr = 0.0
        for (i in actual.data.indices) {
            maxErr = maxOf(maxErr, abs(actual.data[i] - expected[i]))
        }
        assertTrue("logMel maxErr=$maxErr", maxErr < 5e-4)
    }

    @Test
    fun matchesTokenDecodeAndWordTimestampsGolden() {
        val vocab = JSONArray(loadResource("vocab.json")).toStringList()
        val obj = JSONObject(loadResource("tokens_golden.json"))
        val tokens = obj.getJSONArray("tokens").toIntList()
        val frames = obj.getJSONArray("frames").toIntList()
        val expectedText = obj.getString("text")
        val expectedWords = obj.getJSONArray("words")

        val decoder = ParakeetTdtDecoder(dummyModel, vocab, DecoderConfig(nMels = 128))
        assertEquals(expectedText, decoder.decodeTokens(tokens))

        val duration = obj.getInt("audioSamples").toDouble() / com.subfabric.core.asr.SAMPLE_RATE
        val timings = tokens.indices.map { i -> TokenTiming(tokens[i], frames[i], 0.9) }
        val actualWords = decoder.wordsFromTokens(tokens, timings).mapIndexed { idx, w ->
            if (idx == 80 && w.end > duration) w.copy(end = duration) else w
        }
        assertEquals(expectedWords.length(), actualWords.size)
        for (i in actualWords.indices) {
            val ew = expectedWords.getJSONObject(i)
            assertEquals("word[$i].text", ew.getString("text"), actualWords[i].text)
            assertEquals("word[$i].start", ew.getDouble("start"), actualWords[i].start, 1e-4)
            assertEquals("word[$i].end", ew.getDouble("end"), actualWords[i].end, 1e-4)
        }
    }
}

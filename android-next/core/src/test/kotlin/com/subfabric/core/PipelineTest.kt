package com.subfabric.core

import com.subfabric.core.asr.BLANK_TOKEN_ID
import com.subfabric.core.asr.DecoderConfig
import com.subfabric.core.asr.EncoderOutput
import com.subfabric.core.asr.JOINT_OUT_DIM
import com.subfabric.core.asr.JointStepOutput
import com.subfabric.core.asr.ParakeetModel
import com.subfabric.core.asr.SAMPLE_RATE
import com.subfabric.core.asr.segmentsFromWords
import com.subfabric.core.model.Cue
import com.subfabric.core.model.MediaInfo
import com.subfabric.core.model.WordTiming
import com.subfabric.core.subtitle.AudioDecoder
import com.subfabric.core.subtitle.CancelledException
import com.subfabric.core.subtitle.Pipeline
import com.subfabric.core.subtitle.PipelineConfig
import com.subfabric.core.subtitle.Translator
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.sin

class PipelineTest {
    private fun makeSineWave(seconds: Double, freq: Double = 440.0): DoubleArray {
        val pad = (0.3 * SAMPLE_RATE).toInt()
        val tone = (seconds * SAMPLE_RATE).toInt()
        return DoubleArray(pad * 2 + tone) { i ->
            if (i in pad until (pad + tone)) 0.5 * sin(2.0 * PI * freq * (i - pad) / SAMPLE_RATE) else 0.0
        }
    }

    private fun makeMockModel(tokensToEmit: List<Int>): ParakeetModel = object : ParakeetModel {
        private var stepIdx = 0
        override fun encoderHidden() = 4
        override fun decoderHidden() = 2
        override fun jointOutDim() = JOINT_OUT_DIM
        override fun load() {}
        override fun isLoaded() = true
        override fun backendName() = "mock-cpu"
        override fun release() {}
        override fun runEncoder(mel: FloatArray, validFrames: Int) =
            EncoderOutput(FloatArray(8 * 4), 8, 4, 8)
        override fun runJoint(token: Int, hidden: FloatArray, cell: FloatArray, frameIndex: Int): JointStepOutput {
            val logits = FloatArray(JOINT_OUT_DIM) { -10f }
            val tid = if (stepIdx < tokensToEmit.size) tokensToEmit[stepIdx++] else BLANK_TOKEN_ID
            logits[tid] = 10f
            logits[BLANK_TOKEN_ID + 1 + 1] = 10f // duration = 1
            return JointStepOutput(logits, hidden, cell)
        }
    }

    @Test
    fun runsEndToEndWithMockDependencies() {
        val vocab = listOf("\u2581Hello", "\u2581world", ".")
        val decoder = object : AudioDecoder {
            override fun decodeToPcm16k(uri: String, onProgress: ((Double) -> Unit)?): DoubleArray {
                onProgress?.invoke(1.0)
                return makeSineWave(1.0)
            }
            override fun probe(uri: String) = MediaInfo("sample.wav", uri, 1.0)
        }
        val translator = object : Translator {
            override fun backendName() = "mock-mt"
            override fun isReady() = true
            override fun translate(texts: List<String>, sourceLang: String, targetLang: String, context: String?) =
                texts.map { "译:$it" }
        }
        val pipeline = Pipeline(
            model = makeMockModel(listOf(0, 1, 2)),
            vocab = vocab,
            audioDecoder = decoder,
            translator = translator,
            config = PipelineConfig(decoderConfig = DecoderConfig(nMels = 128)),
        )
        val cues = pipeline.run("mock://sample.wav")
        assertEquals(1, cues.size)
        assertEquals("Hello world.", cues[0].sourceText)
        assertEquals("译:Hello world.", cues[0].targetText)
        assertTrue(cues[0].hasWords)
    }

    @Test
    fun redoCuesSkipsEditedLinesAndHonorsCancel() {
        val vocab = listOf("\u2581Hi")
        val decoder = object : AudioDecoder {
            override fun decodeToPcm16k(uri: String, onProgress: ((Double) -> Unit)?) = DoubleArray(0)
            override fun probe(uri: String) = MediaInfo()
        }
        val translator = object : Translator {
            override fun backendName() = "mock"
            override fun isReady() = true
            override fun translate(texts: List<String>, sourceLang: String, targetLang: String, context: String?) =
                texts.map { "NEW:$it" }
        }
        val p = Pipeline(makeMockModel(emptyList()), vocab, decoder, translator)
        val cues = listOf(
            Cue(1, 0.0, 1.0, "A", "KEEP", edited = true),
            Cue(2, 1.0, 2.0, "B", "OLD", edited = false),
        )
        p.redoCues(cues, which = "mt")
        assertEquals("KEEP", cues[0].targetText)
        assertEquals("NEW:B", cues[1].targetText)

        p.cancel()
        var cancelled = false
        try {
            p.transcribeSamples(DoubleArray(0))
        } catch (_: CancelledException) {
            cancelled = true
        }
        assertTrue(cancelled)
    }

    @Test
    fun segmentsFromWordsSplitsOnSentenceEnd() {
        val words = listOf(
            WordTiming("Hello", 0.0, 0.5, 0.9),
            WordTiming("world.", 0.5, 1.0, 0.9),
            WordTiming("Next", 1.1, 1.5, 0.9),
            WordTiming("line.", 1.5, 2.0, 0.9),
        )
        val cues = segmentsFromWords(words)
        assertEquals(2, cues.size)
        assertEquals("Hello world.", cues[0].sourceText)
        assertEquals("Next line.", cues[1].sourceText)
    }
}

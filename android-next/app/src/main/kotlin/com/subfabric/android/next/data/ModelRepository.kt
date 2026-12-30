package com.subfabric.android.next.data

import android.content.Context
import android.net.Uri
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

data class ModelSpec(
    val id: String,
    val name: String,
    val desc: String,
    val fileName: String,
    val url: String,
    val sha256: String,
    val expectedBytes: Long,
    val license: String,
)

data class ModelStatus(
    val spec: ModelSpec,
    val installed: Boolean,
    val sizeBytes: Long,
    val hasPartial: Boolean,
)

/**
 * 与旧版 android/app/src/main/java/com/subfabric/android/VulkanModels.java 对齐的模型清单与校验下载器。
 * 支持断点续传（.part）、SHA-256 校验、本地 SAF 导入与一键删除。
 */
class ModelRepository(private val context: Context) {
    private val modelsDir: File
        get() = File(context.filesDir, "asr-models").also { it.mkdirs() }

    private val cancelled = AtomicBoolean(false)

    @Volatile
    private var activeConn: HttpURLConnection? = null

    fun catalog(): List<ModelSpec> = ALL_MODELS

    fun statusList(): List<ModelStatus> = ALL_MODELS.map { spec ->
        val file = File(modelsDir, spec.fileName)
        val part = File(modelsDir, "${spec.fileName}.part")
        val ok = file.isFile && file.length() == spec.expectedBytes
        ModelStatus(
            spec = spec,
            installed = ok,
            sizeBytes = if (file.isFile) file.length() else if (part.isFile) part.length() else 0L,
            hasPartial = !ok && part.isFile && part.length() > 0L,
        )
    }

    fun cancelActive() {
        cancelled.set(true)
        runCatching { activeConn?.disconnect() }
    }

    fun download(spec: ModelSpec, onProgress: (pct: Float, message: String) -> Unit) {
        cancelled.set(false)
        val target = File(modelsDir, spec.fileName)
        val part = File(modelsDir, "${spec.fileName}.part")
        val existing = if (part.isFile) part.length() else 0L
        if (existing > spec.expectedBytes) part.delete()

        val resumeFrom = if (part.isFile && part.length() in 1 until spec.expectedBytes) part.length() else 0L
        val conn = URL(spec.url).openConnection() as HttpURLConnection
        activeConn = conn
        try {
            conn.instanceFollowRedirects = true
            conn.connectTimeout = 20_000
            conn.readTimeout = 60_000
            if (resumeFrom > 0L) conn.setRequestProperty("Range", "bytes=$resumeFrom-")

            val code = conn.responseCode
            val append = code == HttpURLConnection.HTTP_PARTIAL && resumeFrom > 0L
            if (code != HttpURLConnection.HTTP_OK && !append) {
                throw IOException("下载失败（HTTP $code）")
            }
            val startBytes = if (append) resumeFrom else 0L
            var copied = startBytes
            var lastUi = 0L

            conn.inputStream.use { input ->
                java.io.FileOutputStream(part, append).use { out ->
                    val buf = ByteArray(128 * 1024)
                    while (true) {
                        if (cancelled.get()) throw IOException("已暂停下载（保留断点）")
                        val n = input.read(buf)
                        if (n == -1) break
                        out.write(buf, 0, n)
                        copied += n
                        val now = System.currentTimeMillis()
                        if (now - lastUi > 250L) {
                            lastUi = now
                            val pct = (copied.toDouble() / spec.expectedBytes.toDouble()).toFloat().coerceIn(0f, 0.99f)
                            onProgress(pct, "已下载 ${formatMb(copied)} / ${formatMb(spec.expectedBytes)}")
                        }
                    }
                    out.flush()
                }
            }
            onProgress(0.99f, "正在校验 SHA-256…")
            verifySha256(part, spec)
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.delete()
            }
            onProgress(1f, "下载并校验完成")
        } finally {
            activeConn = null
            runCatching { conn.disconnect() }
        }
    }

    /** 从系统文件选择器导入本地 GGUF 模型（适合字幕组群文件离线分发）。 */
    fun importLocal(spec: ModelSpec, uri: Uri, onProgress: (pct: Float, message: String) -> Unit) {
        cancelled.set(false)
        val target = File(modelsDir, spec.fileName)
        val part = File(modelsDir, "${spec.fileName}.import.tmp")
        try {
            var copied = 0L
            context.contentResolver.openInputStream(uri)?.use { input ->
                part.outputStream().use { out ->
                    val buf = ByteArray(256 * 1024)
                    while (true) {
                        if (cancelled.get()) throw IOException("已取消导入")
                        val n = input.read(buf)
                        if (n == -1) break
                        out.write(buf, 0, n)
                        copied += n
                        val pct = (copied.toDouble() / spec.expectedBytes.toDouble()).toFloat().coerceIn(0f, 0.99f)
                        onProgress(pct, "正在复制 ${formatMb(copied)} / ${formatMb(spec.expectedBytes)}")
                    }
                    out.flush()
                }
            } ?: throw IOException("无法读取所选模型文件")
            onProgress(0.99f, "正在校验 SHA-256…")
            verifySha256(part, spec)
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) {
                part.copyTo(target, overwrite = true)
                part.delete()
            }
            onProgress(1f, "本地模型导入成功")
        } finally {
            if (part.exists()) part.delete()
        }
    }

    fun delete(spec: ModelSpec) {
        File(modelsDir, spec.fileName).delete()
        File(modelsDir, "${spec.fileName}.part").delete()
    }

    fun verifyInstalled(spec: ModelSpec): Boolean {
        val file = File(modelsDir, spec.fileName)
        return runCatching { verifySha256(file, spec); true }.getOrDefault(false)
    }

    private fun verifySha256(file: File, spec: ModelSpec) {
        if (!file.isFile || file.length() != spec.expectedBytes) {
            throw IOException("文件大小不匹配（${file.length()} != ${spec.expectedBytes}）")
        }
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(1024 * 1024)
            while (true) {
                if (cancelled.get()) throw IOException("已取消校验")
                val n = input.read(buf)
                if (n == -1) break
                md.update(buf, 0, n)
            }
        }
        val hex = md.digest().joinToString("") { "%02x".format(it) }
        if (hex != spec.sha256) {
            throw IOException("SHA-256 校验失败，文件可能已损坏")
        }
    }

    companion object {
        fun formatMb(bytes: Long): String = "%.1f MB".format(bytes / (1024.0 * 1024.0))

        val ALL_MODELS = listOf(
            ModelSpec(
                id = "parakeet-tdt-0.6b-v2-android",
                name = "Parakeet TDT 0.6B v2（英文主力）",
                desc = "带原生逐词时间戳，英文高速高精度识别",
                fileName = "parakeet-tdt-0.6b-v2-q4_k.gguf",
                url = "https://huggingface.co/cstr/parakeet-tdt-0.6b-v2-GGUF/resolve/8878172f3c45ba231fac8cfd4aff2542b13bc875/parakeet-tdt-0.6b-v2-q4_k.gguf",
                sha256 = "287f8a46b64e7785bbd634c2d17fe178145b70266c33f7e7aa8acbf7854d8518",
                expectedBytes = 396_937_984L,
                license = "CC-BY-4.0",
            ),
            ModelSpec(
                id = "qwen3-asr-0.6b-android",
                name = "Qwen3-ASR 0.6B（多语种）",
                desc = "中英日等多语种识别，需搭配下方对齐器输出逐词时间戳",
                fileName = "qwen3-asr-0.6b-q4_k.gguf",
                url = "https://huggingface.co/cstr/qwen3-asr-1.7b-GGUF/resolve/674df5d44b50a63e7102a18895ed20e3f91de301/qwen3-asr-0.6b-q4_k.gguf",
                sha256 = "f63771c02dfa486d9399d41ab6ab8cd2d8ca24e077cd32130ea1f67f4fd8dade",
                expectedBytes = 631_026_336L,
                license = "Apache-2.0",
            ),
            ModelSpec(
                id = "qwen3-forced-aligner-android",
                name = "Qwen3 Forced Aligner 0.6B（逐词对齐）",
                desc = "为句级字幕补回实测逐词卡拉 OK 时间戳",
                fileName = "qwen3-forced-aligner-0.6b-q8_0.gguf",
                url = "https://huggingface.co/cstr/qwen3-forced-aligner-0.6b-GGUF/resolve/1ec5110602ccab18c878ddebedab0891e290a95c/qwen3-forced-aligner-0.6b-q8_0.gguf",
                sha256 = "539df5dd0fe1721e378ac13bfac9a26b1260dafb62d892c518c1f21244762636",
                expectedBytes = 985_594_624L,
                license = "Apache-2.0",
            ),
        )
    }
}

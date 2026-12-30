package com.subfabric.android.next.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URI
import java.net.URL
import java.security.KeyStore
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class LlmConfig(
    val provider: String = "openai",
    val baseUrl: String = "https://api.openai.com/v1",
    val model: String = "",
    val prompt: String = "",
    val glossary: String = "",
    val batchSize: Int = 20,
    val temperature: Double = 0.3,
    val hasKey: Boolean = false,
)

/**
 * 原生加密 LLM 配置存储 + HTTPS 客户端（复用旧版 LlmStore / LlmClient 的全部安全约束）：
 * - API Key 经 AndroidKeyStore AES-256-GCM 加密落盘，永不回传明文；
 * - 公网强制 HTTPS，明文 HTTP 仅限本机/局域网；
 * - 禁止重定向、限制 2 MB 响应体、不回传上游错误正文。
 */
class LlmRepository(context: Context) {
    private val file = File(context.filesDir, "llm-settings.json")

    @Volatile
    private var activeConn: HttpURLConnection? = null

    @Volatile
    private var cancelled = false

    fun loadPublicConfig(): LlmConfig {
        if (!file.exists()) return LlmConfig()
        return runCatching {
            val o = JSONObject(file.readText(Charsets.UTF_8))
            LlmConfig(
                provider = o.optString("provider", "openai"),
                baseUrl = o.optString("baseUrl", "https://api.openai.com/v1"),
                model = o.optString("model", ""),
                prompt = o.optString("prompt", ""),
                glossary = o.optString("glossary", ""),
                batchSize = o.optInt("batchSize", 20).coerceIn(5, 60),
                temperature = o.optDouble("temperature", 0.3).coerceIn(0.0, 2.0),
                hasKey = o.optString("apiKeyEnc", "").isNotEmpty(),
            )
        }.getOrDefault(LlmConfig())
    }

    fun saveConfig(cfg: LlmConfig, newApiKey: String? = null, clearApiKey: Boolean = false): LlmConfig {
        val prev = if (file.exists()) runCatching { JSONObject(file.readText(Charsets.UTF_8)) }.getOrDefault(JSONObject()) else JSONObject()
        val prevOrigin = originOf(prev.optString("baseUrl", ""))
        val nextOrigin = originOf(cfg.baseUrl)
        val prevProvider = prev.optString("provider", "")

        if (cfg.baseUrl.isNotBlank()) buildEndpoint(cfg.provider, cfg.baseUrl)

        val out = JSONObject()
            .put("provider", cfg.provider)
            .put("baseUrl", cfg.baseUrl.trim())
            .put("model", cfg.model.trim())
            .put("prompt", cfg.prompt.take(32_000))
            .put("glossary", cfg.glossary.take(100_000))
            .put("batchSize", cfg.batchSize.coerceIn(5, 60))
            .put("temperature", cfg.temperature.coerceIn(0.0, 2.0))

        val sameTarget = (prevOrigin.isEmpty() || prevOrigin == nextOrigin) &&
            (prevProvider.isEmpty() || prevProvider == cfg.provider)
        val keptEnc = if (sameTarget && !clearApiKey) prev.optString("apiKeyEnc", "") else ""

        val trimmedKey = newApiKey?.trim().orEmpty()
        when {
            clearApiKey -> Unit
            trimmedKey.isNotEmpty() -> {
                require(trimmedKey.length <= 8192) { "API Key 过长" }
                out.put("apiKeyEnc", encrypt(trimmedKey))
            }
            keptEnc.isNotEmpty() -> out.put("apiKeyEnc", keptEnc)
        }
        writeAtomic(out.toString(2))
        return loadPublicConfig()
    }

    fun cancelActive() {
        cancelled = true
        runCatching { activeConn?.disconnect() }
    }

    fun chat(systemPrompt: String, userPrompt: String, maxTokens: Int = 4096): String {
        val raw = if (file.exists()) JSONObject(file.readText(Charsets.UTF_8)) else throw IOException("请先在「设置」中配置大模型接口")
        val provider = raw.optString("provider", "openai")
        val baseUrl = raw.optString("baseUrl", "").trim()
        val model = raw.optString("model", "").trim()
        if (baseUrl.isEmpty() || model.isEmpty()) throw IOException("请先填写 API 地址与模型名称")
        val enc = raw.optString("apiKeyEnc", "")
        val secret = if (enc.isNotEmpty()) decrypt(enc) else ""
        if (secret.isEmpty() && !isLocalUrl(baseUrl)) throw IOException("请先填写 API Key")

        val url = buildEndpoint(provider, baseUrl)
        val anthropic = provider == "anthropic"
        val messages = JSONArray()
        if (!anthropic && systemPrompt.isNotBlank()) {
            messages.put(JSONObject().put("role", "system").put("content", systemPrompt))
        }
        messages.put(JSONObject().put("role", "user").put("content", userPrompt))

        val body = JSONObject()
            .put("model", model)
            .put("messages", messages)
            .put("max_tokens", maxTokens.coerceIn(256, 16_384))
        if (anthropic) {
            if (systemPrompt.isNotBlank()) body.put("system", systemPrompt)
        } else {
            body.put("temperature", raw.optDouble("temperature", 0.3).coerceIn(0.0, 2.0))
        }

        cancelled = false
        val conn = url.openConnection() as HttpURLConnection
        activeConn = conn
        try {
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 15_000
            conn.readTimeout = 120_000
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Accept", "application/json")
            if (anthropic) {
                conn.setRequestProperty("anthropic-version", "2023-06-01")
                if (secret.isNotEmpty()) conn.setRequestProperty("x-api-key", secret)
            } else if (secret.isNotEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer $secret")
            }

            if (cancelled) throw IOException("已取消翻译")
            val payload = body.toString().toByteArray(Charsets.UTF_8)
            conn.setFixedLengthStreamingMode(payload.size)
            conn.outputStream.use { it.write(payload) }

            val status = conn.responseCode
            if (status in 300..399) throw IOException("API 返回重定向，请填写最终接口地址")
            if (status !in 200..299) throw IOException("接口返回 HTTP $status，请检查模型、Key 与地址")

            val out = ByteArrayOutputStream()
            conn.inputStream.use { input ->
                val buf = ByteArray(8192)
                while (true) {
                    val n = input.read(buf)
                    if (n == -1) break
                    if (cancelled) throw IOException("已取消翻译")
                    if (out.size() + n > 2 * 1024 * 1024) throw IOException("响应内容超过 2 MB 上限")
                    out.write(buf, 0, n)
                }
            }
            val result = JSONObject(String(out.toByteArray(), Charsets.UTF_8))
            val content: String
            val finish: String
            if (anthropic) {
                val sb = StringBuilder()
                val blocks = result.optJSONArray("content")
                if (blocks != null) {
                    for (i in 0 until blocks.length()) {
                        val b = blocks.getJSONObject(i)
                        if (b.optString("type") == "text") sb.append(b.optString("text"))
                    }
                }
                content = sb.toString()
                finish = result.optString("stop_reason", "")
            } else {
                val choice = result.getJSONArray("choices").getJSONObject(0)
                val msg = choice.getJSONObject("message")
                content = if (msg.isNull("content")) "" else msg.optString("content", "")
                finish = if (choice.isNull("finish_reason")) "" else choice.optString("finish_reason", "")
            }
            if (finish == "length" || finish == "max_tokens") throw IOException("输出被截断，请调小每批行数")
            if (content.trim().isEmpty()) throw IOException("接口返回内容为空")
            return if (secret.isNotEmpty()) content.replace(secret, "[redacted]") else content
        } finally {
            activeConn = null
            runCatching { conn.disconnect() }
        }
    }

    private fun buildEndpoint(provider: String, baseUrl: String): URL {
        val uri = try { URI(baseUrl.trim()) } catch (_: Exception) { throw IOException("请填写有效的 API 接口地址") }
        val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
        val host = uri.host?.lowercase(Locale.ROOT).orEmpty()
        if (host.isEmpty() || uri.userInfo != null || uri.fragment != null || (scheme != "http" && scheme != "https")) {
            throw IOException("API 地址仅支持 HTTP/HTTPS，密钥请填入 API Key")
        }
        if (scheme == "http" && !isLocalHost(host)) {
            throw IOException("公网 API 地址必须使用 HTTPS；HTTP 仅限本机或局域网")
        }
        var p = uri.path?.replace(Regex("/+$"), "").orEmpty()
        p = if (provider == "anthropic") {
            when {
                p.endsWith("/messages") -> p
                p.endsWith("/v1") -> "$p/messages"
                else -> "$p/v1/messages"
            }
        } else {
            if (p.endsWith("/chat/completions")) p else "$p/chat/completions"
        }
        return URI(scheme, null, host, uri.port, p, uri.query, null).toURL()
    }

    private fun originOf(raw: String): String {
        if (raw.isBlank()) return ""
        return runCatching {
            val u = URI(raw.trim())
            val s = u.scheme?.lowercase(Locale.ROOT).orEmpty()
            val h = u.host?.lowercase(Locale.ROOT).orEmpty()
            if (s.isEmpty() || h.isEmpty()) return ""
            val port = u.port
            val isDefault = port < 0 || (s == "https" && port == 443) || (s == "http" && port == 80)
            if (isDefault) "$s://$h" else "$s://$h:$port"
        }.getOrDefault("")
    }

    private fun isLocalUrl(raw: String): Boolean = runCatching {
        isLocalHost(URI(raw.trim()).host.orEmpty())
    }.getOrDefault(false)

    private fun isLocalHost(host: String): Boolean {
        val h = host.lowercase(Locale.ROOT)
        if (h == "localhost" || h == "[::1]" || h == "::1") return true
        if (!Regex("""\d{1,3}(\.\d{1,3}){3}""").matches(h)) return false
        return runCatching {
            val addr = InetAddress.getByName(h)
            addr.isLoopbackAddress || addr.isSiteLocalAddress
        }.getOrDefault(false)
    }

    private fun writeAtomic(text: String) {
        val tmp = File(file.parentFile, "${file.name}.tmp")
        tmp.writeText(text, Charsets.UTF_8)
        if (!tmp.renameTo(file)) {
            tmp.copyTo(file, overwrite = true)
            tmp.delete()
        }
    }

    private fun encrypt(plain: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, secretKey())
        val iv = Base64.encodeToString(c.iv, Base64.NO_WRAP)
        val ct = Base64.encodeToString(c.doFinal(plain.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
        return "$iv:$ct"
    }

    private fun decrypt(encoded: String): String = try {
        val parts = encoded.split(':')
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)))
        String(c.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), Charsets.UTF_8)
    } catch (_: Exception) {
        throw IOException("已存 Key 无法解密，请重新填写")
    }

    companion object {
        private const val KEY_ALIAS = "subfabric.next.llm.v1"

        @Synchronized
        private fun secretKey(): SecretKey {
            val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (!ks.containsAlias(KEY_ALIAS)) {
                val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
                gen.init(
                    KeyGenParameterSpec.Builder(
                        KEY_ALIAS,
                        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                    )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .build(),
                )
                gen.generateKey()
            }
            return ks.getKey(KEY_ALIAS, null) as SecretKey
        }
    }
}

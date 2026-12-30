package com.subfabric.android.next.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class DownloadPrefs(
    val quality: String = "best",
    val proxy: String = "",
    val hasBiliCookie: Boolean = false,
    val hasYoutubeCookies: Boolean = false,
)

/**
 * 与旧版 android/DownloadSettings.java 对齐的下载配置存储：
 * - 画质档位校验、代理地址禁止账号密码；
 * - Bilibili / YouTube Cookie 经 AndroidKeyStore AES-256-GCM 加密存放。
 */
class DownloadSettingsRepository(context: Context) {
    private val file = File(context.filesDir, "download-settings.json")

    fun load(): DownloadPrefs {
        if (!file.exists()) return DownloadPrefs()
        return runCatching {
            val o = JSONObject(file.readText(Charsets.UTF_8))
            DownloadPrefs(
                quality = o.optString("quality", "best"),
                proxy = o.optString("proxy", ""),
                hasBiliCookie = o.optString("biliEnc", "").isNotEmpty(),
                hasYoutubeCookies = o.optString("youtubeEnc", "").isNotEmpty(),
            )
        }.getOrDefault(DownloadPrefs())
    }

    fun save(
        quality: String,
        proxy: String,
        biliCookie: String? = null,
        youtubeCookies: String? = null,
        clearBili: Boolean = false,
        clearYoutube: Boolean = false,
    ): DownloadPrefs {
        if (!ALLOWED_QUALITIES.contains(quality)) throw IOException("画质档位无效")
        val cleanProxy = proxy.trim()
        if (cleanProxy.length > 2048) throw IOException("代理地址过长")
        if (cleanProxy.isNotEmpty()) {
            val uri = try { URI(cleanProxy) } catch (_: Exception) { throw IOException("代理地址格式无效") }
            val scheme = uri.scheme?.lowercase().orEmpty()
            if (uri.host == null || uri.userInfo != null || uri.rawFragment != null ||
                scheme !in setOf("http", "https", "socks5", "socks5h")
            ) {
                throw IOException("代理需为不含账号密码的 HTTP/HTTPS/SOCKS5 地址")
            }
        }
        val prev = if (file.exists()) runCatching { JSONObject(file.readText(Charsets.UTF_8)) }.getOrDefault(JSONObject()) else JSONObject()
        prev.put("quality", quality).put("proxy", cleanProxy)

        if (clearBili) prev.remove("biliEnc")
        else if (!biliCookie.isNullOrBlank()) {
            if (biliCookie.toByteArray(Charsets.UTF_8).size > 256 * 1024) throw IOException("Cookie 超过 256 KB 上限")
            prev.put("biliEnc", encrypt(biliCookie.trim()))
        }

        if (clearYoutube) prev.remove("youtubeEnc")
        else if (!youtubeCookies.isNullOrBlank()) {
            if (youtubeCookies.toByteArray(Charsets.UTF_8).size > 256 * 1024) throw IOException("Cookie 超过 256 KB 上限")
            if (!youtubeCookies.contains("Netscape HTTP Cookie File")) {
                throw IOException("请选择 Netscape 格式的 YouTube cookies.txt")
            }
            prev.put("youtubeEnc", encrypt(youtubeCookies.trim()))
        }

        val tmp = File(file.parentFile, "${file.name}.tmp")
        tmp.writeText(prev.toString(2), Charsets.UTF_8)
        if (!tmp.renameTo(file)) {
            tmp.copyTo(file, overwrite = true)
            tmp.delete()
        }
        return load()
    }

    fun loadSecrets(): Pair<String, String> {
        if (!file.exists()) return "" to ""
        return runCatching {
            val o = JSONObject(file.readText(Charsets.UTF_8))
            val bili = o.optString("biliEnc", "").let { if (it.isNotEmpty()) decrypt(it) else "" }
            val yt = o.optString("youtubeEnc", "").let { if (it.isNotEmpty()) decrypt(it) else "" }
            bili to yt
        }.getOrDefault("" to "")
    }

    private fun encrypt(plain: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, secretKey())
        return Base64.encodeToString(c.iv, Base64.NO_WRAP) + ":" +
            Base64.encodeToString(c.doFinal(plain.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
    }

    private fun decrypt(encoded: String): String {
        val parts = encoded.split(':')
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)))
        return String(c.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), Charsets.UTF_8)
    }

    companion object {
        val ALLOWED_QUALITIES = listOf("best", "2160", "1440", "1080", "720", "480", "360", "audio", "worst")
        private const val KEY_ALIAS = "subfabric.next.download.v1"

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

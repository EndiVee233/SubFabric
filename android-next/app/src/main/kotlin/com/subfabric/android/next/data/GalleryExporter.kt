package com.subfabric.android.next.data

import android.content.ContentValues
import android.content.Context
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import java.io.File
import java.io.FileInputStream
import java.io.IOException

/**
 * 系统相册与下载目录原子导出（复用旧版 GalleryVideo 的 IS_PENDING 校验策略，绝不覆盖已有文件）。
 */
object GalleryExporter {
    fun publishVideoToGallery(context: Context, source: File, displayName: String): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            throw IOException("当前安卓版本请使用文件夹导出视频")
        }
        if (!source.isFile || source.length() == 0L) {
            throw IOException("导出视频为空，未写入相册")
        }
        val values = ContentValues()
        val meta = MediaMetadataRetriever()
        try {
            meta.setDataSource(source.path)
            if (meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO) != "yes") {
                throw IOException("文件没有视频轨，未写入相册")
            }
            val mime = meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_MIMETYPE)
                ?: throw IOException("无法识别视频格式")
            if (!mime.startsWith("video/")) throw IOException("无效视频格式：$mime")
            values.put(MediaStore.Video.Media.MIME_TYPE, mime)
            meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toLongOrNull()?.let {
                values.put(MediaStore.Video.Media.WIDTH, it)
            }
            meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toLongOrNull()?.let {
                values.put(MediaStore.Video.Media.HEIGHT, it)
            }
            meta.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.let {
                values.put(MediaStore.Video.Media.DURATION, it)
            }
        } finally {
            meta.release()
        }
        values.put(MediaStore.Video.Media.DISPLAY_NAME, displayName)
        values.put(MediaStore.Video.Media.RELATIVE_PATH, "Movies/SubFabric/")
        values.put(MediaStore.Video.Media.IS_PENDING, 1)

        val resolver = context.contentResolver
        var created: Uri? = null
        var published = false
        try {
            created = resolver.insert(MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values)
                ?: throw IOException("无法创建相册视频")
            var copied = 0L
            FileInputStream(source).use { input ->
                resolver.openOutputStream(created, "w")?.use { output ->
                    val buf = ByteArray(128 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n == -1) break
                        output.write(buf, 0, n)
                        copied += n
                    }
                    output.flush()
                } ?: throw IOException("无法写入相册视频")
            }
            if (copied != source.length()) throw IOException("相册视频写入不完整")
            val ready = ContentValues().apply { put(MediaStore.Video.Media.IS_PENDING, 0) }
            if (resolver.update(created, ready, null, null) != 1) throw IOException("相册视频发布失败")
            published = true
            return "Movies/SubFabric/$displayName"
        } finally {
            if (created != null && !published) {
                runCatching { resolver.delete(created, null, null) }
            }
        }
    }

    /** 一键将字幕保存到系统下载目录 `Download/SubFabric/`（Android 10+ 无需存储权限）。 */
    fun saveSubtitleToDownloads(context: Context, displayName: String, content: String, mimeType: String): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            throw IOException("当前安卓版本请使用系统文件选择器导出")
        }
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, displayName)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/SubFabric/")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("无法创建下载文件")
        var published = false
        try {
            resolver.openOutputStream(uri, "w")?.use { out ->
                out.write(content.toByteArray(Charsets.UTF_8))
                out.flush()
            } ?: throw IOException("无法写入下载文件")
            val ready = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            if (resolver.update(uri, ready, null, null) != 1) throw IOException("文件发布失败")
            published = true
            return "Download/SubFabric/$displayName"
        } finally {
            if (!published) runCatching { resolver.delete(uri, null, null) }
        }
    }
}

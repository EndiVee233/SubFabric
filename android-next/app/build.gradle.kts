import java.io.File
import java.net.URI
import java.security.MessageDigest
import java.util.zip.ZipFile

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val libsDir = layout.projectDirectory.dir("libs").asFile
val downloadCacheDir = layout.buildDirectory.dir("download-cache").get().asFile
val downloadAssetsDir = layout.buildDirectory.dir("generated/download-assets").get().asFile
val jniLibsDir = layout.projectDirectory.dir("src/main/jniLibs").asFile
val repoRoot = rootProject.projectDir.parentFile

fun downloadAndVerify(url: String, target: File, expectedSha256: String) {
    if (target.isFile && sha256(target) == expectedSha256) return
    target.parentFile.mkdirs()
    val tmp = File(target.parentFile, "${target.name}.tmp")
    URI(url).toURL().openStream().use { input ->
        tmp.outputStream().use { output -> input.copyTo(output) }
    }
    val actual = sha256(tmp)
    if (actual != expectedSha256) {
        tmp.delete()
        throw GradleException("SHA-256 mismatch for ${target.name}: expected $expectedSha256, got $actual")
    }
    if (target.exists()) target.delete()
    tmp.renameTo(target)
}

fun sha256(file: File): String = sha256Bytes(file.readBytes())

fun sha256Bytes(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

val ffmpegAarFile = File(libsDir, "ffmpeg-kit-full-8.1.9.aar")
val fetchFfmpegKit by tasks.registering {
    outputs.file(ffmpegAarFile)
    doLast {
        downloadAndVerify(
            "https://github.com/ffmpegkit-maintained/ffmpeg/releases/download/v8.1.9-lts-android/ffmpeg-kit-full-8.1.9-arm64-v8a-x86_64.aar",
            ffmpegAarFile,
            "40b52770a339af3bf8c02d8a9808c89b5f0e0e56eca39c10dc76c01b90f32306",
        )
    }
}

val fetchDownloadRuntime by tasks.registering {
    outputs.dir(downloadAssetsDir)
    outputs.file(File(libsDir, "chaquopy_java-17.0.0.jar"))
    doLast {
        val aar = File(downloadCacheDir, "yt-dlp-android-2.0.2.aar")
        downloadAndVerify(
            "https://github.com/ffmpegkit-maintained/yt-dlp-android/releases/download/v2.0.2/yt-dlp-android-release.aar",
            aar,
            "6a836fed71490fcd7ecbcf50d4ec36b0f0919eff58d51faf843db6dc497a2e61",
        )

        val dlOut = File(downloadAssetsDir, "download").apply { mkdirs() }
        val chaquopyJar = File(libsDir, "chaquopy_java-17.0.0.jar")
        libsDir.mkdirs()

        ZipFile(aar).use { zip ->
            val entries = zip.entries()
            while (entries.hasMoreElements()) {
                val entry = entries.nextElement()
                if (entry.isDirectory) continue
                val name = entry.name
                when {
                    name == "libs/chaquopy_java-17.0.0.jar" -> {
                        zip.getInputStream(entry).use { input ->
                            chaquopyJar.outputStream().use { input.copyTo(it) }
                        }
                    }
                    name.startsWith("assets/") -> {
                        val dst = File(downloadAssetsDir, name.removePrefix("assets/"))
                        dst.parentFile.mkdirs()
                        zip.getInputStream(entry).use { input ->
                            dst.outputStream().use { input.copyTo(it) }
                        }
                    }
                    name.startsWith("jni/x86_64/") || name.startsWith("jni/arm64-v8a/") -> {
                        val rel = name.removePrefix("jni/")
                        val dst = File(jniLibsDir, rel)
                        dst.parentFile.mkdirs()
                        zip.getInputStream(entry).use { input ->
                            dst.outputStream().use { input.copyTo(it) }
                        }
                    }
                }
            }
        }

        val wheels = listOf(
            Triple(
                "yt_dlp-2026.10.26-py3-none-any.whl",
                "https://files.pythonhosted.org/packages/7f/3d/16ea7d5638cf585991f2c5705e8083688dde633d32d0871f2404e0f4d827/yt_dlp-2026.10.26-py3-none-any.whl",
                "a05c5b5d8562f7e8a62f5334348b406af4930d56d3a65f8021d14af0e22339ae",
            ),
            Triple(
                "yt_dlp_ejs-0.8.0-py3-none-any.whl",
                "https://files.pythonhosted.org/packages/e3/bd/520769863744b669440a924271a6159ddd82ad5ae26b4ac4d4b69e9f8d44/yt_dlp_ejs-0.8.0-py3-none-any.whl",
                "79300e5fca7f937a1eeede11f0456862c1b41107ce1d726871e0207424f4bdb4",
            ),
            Triple(
                "certifi-2026.10.23-py3-none-any.whl",
                "https://files.pythonhosted.org/packages/32/d1/a3652fe2c19134d0d15922177821d863cbd7e842d53a21bbe7e8e3a1b5ac/certifi-2026.10.23-py3-none-any.whl",
                "e9b54de76e530bb6cf0ccd036787103acb58fd42ba930ea8bf948ddbaa2f61d1",
            ),
        )
        wheels.forEach { (fname, url, hash) ->
            downloadAndVerify(url, File(dlOut, fname), hash)
        }

        listOf(
            "x86_64" to "d295c3d13f5cbd17ac8de1a4e4352ac7099617e3cfa2706977a7c2ac7092b487",
            "arm64-v8a" to "a0fe160a8cd76eec34132f945664856e96687d701e3b1ff28dff44ea1fad13bc",
        ).forEach { (abi, hash) ->
            downloadAndVerify(
                "https://raw.githubusercontent.com/yausername/youtubedl-android/d725d5c9a18c3a99a13ee0308bf78275dc310760/library/src/main/jniLibs/$abi/libqjs.so",
                File(jniLibsDir, "$abi/libqjs.so"),
                hash,
            )
        }

        val pyDir = File(dlOut, "python").apply { mkdirs() }
        val fetchDir = File(pyDir, "fetch").apply { mkdirs() }
        val pyFiles = listOf("__init__.py", "selector.py", "bilibili.py", "bili_format.py", "yt_format.py", "priority.py")
        pyFiles.forEach { f ->
            File(repoRoot, "asr/fetch/$f").copyTo(File(fetchDir, f), overwrite = true)
        }
        File(repoRoot, "android/download.py").copyTo(File(pyDir, "sf_download.py"), overwrite = true)

        val md = MessageDigest.getInstance("SHA-256")
        val wheelNames = wheels.map { it.first }
        md.update("2.0.2:${wheelNames.joinToString(",")}".toByteArray(Charsets.UTF_8))
        wheelNames.forEach { w -> md.update(File(dlOut, w).readBytes()) }
        md.update(File(pyDir, "sf_download.py").readBytes())
        pyFiles.forEach { f -> md.update(File(fetchDir, f).readBytes()) }
        val runtimeId = md.digest().joinToString("") { "%02x".format(it) }
        val wheelsJson = wheelNames.joinToString(",") { "\"$it\"" }
        File(dlOut, "runtime.json").writeText("{\"id\":\"$runtimeId\",\"wheels\":[$wheelsJson]}", Charsets.UTF_8)
    }
}

tasks.named("preBuild") {
    dependsOn(fetchFfmpegKit, fetchDownloadRuntime)
}

android {
    namespace = "com.subfabric.android.next"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.subfabric.android.next"
        minSdk = 26
        targetSdk = 34
        versionCode = 7
        versionName = "0.7.0-alpha"
        ndk {
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
    }

    signingConfigs {
        getByName("debug") {
            enableV1Signing = true
            enableV2Signing = true
            enableV3Signing = true
        }
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("debug")
        }
        release {
            isMinifyEnabled = false
        }
    }

    sourceSets {
        getByName("main") {
            assets.srcDir(downloadAssetsDir)
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
        jniLibs {
            useLegacyPackaging = true
            pickFirsts += "**/libc++_shared.so"
        }
    }
}

dependencies {
    implementation(project(":core"))
    implementation(platform("androidx.compose:compose-bom:2025.02.00"))
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-compose:1.10.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material3:material3-window-size-class")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.media3:media3-exoplayer:1.5.1")
    implementation("androidx.media3:media3-ui:1.5.1")
    implementation(files("libs/ffmpeg-kit-full-8.1.9.aar"))
    implementation(files("libs/chaquopy_java-17.0.0.jar"))
    implementation("com.arthenica:smart-exception-java:0.2.1")
    implementation("com.arthenica:smart-exception-common:0.2.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.json:json:20240303")
    debugImplementation("androidx.compose.ui:ui-tooling")
}

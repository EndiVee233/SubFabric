import java.net.URI
import java.security.MessageDigest

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val ffmpegAarFile = layout.projectDirectory.file("libs/ffmpeg-kit-full-8.1.9.aar").asFile
val ffmpegAarUrl = "https://github.com/ffmpegkit-maintained/ffmpeg/releases/download/v8.1.9-lts-android/ffmpeg-kit-full-8.1.9-arm64-v8a-x86_64.aar"
val ffmpegAarSha256 = "40b52770a339af3bf8c02d8a9808c89b5f0e0e56eca39c10dc76c01b90f32306"

val fetchFfmpegKit by tasks.registering {
    outputs.file(ffmpegAarFile)
    doLast {
        if (!ffmpegAarFile.exists()) {
            ffmpegAarFile.parentFile.mkdirs()
            val tmp = File(ffmpegAarFile.parentFile, "${ffmpegAarFile.name}.tmp")
            URI(ffmpegAarUrl).toURL().openStream().use { input ->
                tmp.outputStream().use { output -> input.copyTo(output) }
            }
            val digest = MessageDigest.getInstance("SHA-256").digest(tmp.readBytes())
                .joinToString("") { "%02x".format(it) }
            if (digest != ffmpegAarSha256) {
                tmp.delete()
                throw GradleException("FFmpegKit AAR SHA-256 mismatch: $digest")
            }
            tmp.renameTo(ffmpegAarFile)
        }
    }
}

tasks.named("preBuild") {
    dependsOn(fetchFfmpegKit)
}

android {
    namespace = "com.subfabric.android.next"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.subfabric.android.next"
        minSdk = 26
        targetSdk = 34
        versionCode = 6
        versionName = "0.6.0-alpha"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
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
            useLegacyPackaging = false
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
    implementation("com.arthenica:smart-exception-java:0.2.1")
    implementation("com.arthenica:smart-exception-common:0.2.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.json:json:20240303")
    debugImplementation("androidx.compose.ui:ui-tooling")
}

plugins {
    id("org.jetbrains.kotlin.jvm")
}

kotlin {
    jvmToolchain(17)
}

sourceSets {
    named("test") {
        // Reuse HarmonyOS golden vectors directly — single source of truth, zero repo duplication.
        resources.srcDir("../../HarmonyOS/common/src/test")
    }
}

dependencies {
    testImplementation(kotlin("test"))
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}

tasks.test {
    useJUnit()
}

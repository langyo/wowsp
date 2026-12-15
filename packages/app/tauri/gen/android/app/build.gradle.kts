import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// Release signing (2026-12-15 mobile hardening). The keystore NEVER lives
// in the tree (AGENTS.md §7): the release identity is read from the
// gitignored key.properties next to this file, with the standard
// Android Studio keys:
//
//   storeFile=/absolute/path/to/wowsp-release.jks
//   storePassword=…
//   keyAlias=…
//   keyPassword=…
//
// Environment variables with the WOWSP_ prefix override each key
// (WOWSP_KEYSTORE_PATH / WOWSP_KEYSTORE_PASSWORD / WOWSP_KEY_ALIAS /
// WOWSP_KEY_PASSWORD), which is how the CI lane injects the identity
// from repository secrets without ever writing the file. When NEITHER
// source configures a keystore, the release buildType keeps NO
// signingConfig: gradle assemble…Release then produces an unsigned APK
// (the historical behavior) and this script says so loudly, instead of
// silently signing a "release" with the debug key — the two root APKs
// that shipped before this change were debug-cert builds, which is fine
// for side-loading and useless for store distribution.
val signingProperties = Properties().apply {
    val propFile = file("key.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}
fun signingValue(propertyKey: String, envKey: String): String? =
    System.getenv(envKey)?.takeIf { it.isNotBlank() }
        ?: signingProperties.getProperty(propertyKey)?.takeIf { it.isNotBlank() }

val releaseKeystorePath = signingValue("storeFile", "WOWSP_KEYSTORE_PATH")
val releaseStorePassword = signingValue("storePassword", "WOWSP_KEYSTORE_PASSWORD")
val releaseKeyAlias = signingValue("keyAlias", "WOWSP_KEY_ALIAS")
val releaseKeyPassword = signingValue("keyPassword", "WOWSP_KEY_PASSWORD")
val hasReleaseSigning = listOf(
    releaseKeystorePath,
    releaseStorePassword,
    releaseKeyAlias,
    releaseKeyPassword,
).all { it != null }

if (!hasReleaseSigning) {
    logger.warn(
        "[wowsp] No release keystore configured (key.properties absent or incomplete, " +
            "no WOWSP_KEYSTORE_* env): the RELEASE build will be UNSIGNED. See " +
            "docs/en/guides/building.md, Signing the release APK."
    )
}

android {
    compileSdk = 36
    namespace = "com.langyo.wowsp"
    defaultConfig {
        // LAN pairing (phone ↔ desktop replay/game-data sync) is plain HTTP
        // v1 by design, so RELEASE builds need cleartext too — the default
        // "false" would make every pairing call fail on a signed APK. The
        // debug buildType's override stays for clarity.
        manifestPlaceholders["usesCleartextTraffic"] = "true"
        applicationId = "com.langyo.wowsp"
        minSdk = 24
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            isMinifyEnabled = true
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
            // Wired only when a complete keystore identity was resolved above;
            // otherwise the buildType stays unsigned (and the warning above
            // names the fix), never debug-signed under a release name.
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.create("wowspRelease") {
                    storeFile = file(releaseKeystorePath!!)
                    storePassword = releaseStorePassword
                    keyAlias = releaseKeyAlias
                    keyPassword = releaseKeyPassword
                }
            }
        }
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
    buildFeatures {
        buildConfig = true
    }
    androidResources {
        // The mobile bundle ships the resource pack inside the frontend
        // (WOWSP_MOBILE_BUNDLE=1 keeps the ~1.1 GB of .glb in dist), which
        // tauri embeds into libwowsp_tauri.so itself — aapt never sees the
        // GLBs today. This keeps any asset that DOES land in the aapt asset
        // dir STORED: deflating incompressible GLB data multiplies packaging
        // time and memory for ~0 size win.
        noCompress.add("glb")
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = "tauri.build.gradle.kts")
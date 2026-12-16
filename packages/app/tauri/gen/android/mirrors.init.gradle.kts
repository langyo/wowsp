// Chinese Maven mirrors for the Android build (2026-12-16).
//
// WHY AN INIT SCRIPT: Gradle resolves buildscript / plugin / library
// repositories from EVERY declaration in the graph — buildSrc's own
// `repositories {}`, the app's, and the ones `tauri.settings.gradle`
// pulls in from the tauri crate's mobile/android project — so patching
// any one build file leaves the others on the slow route. An init script
// runs BEFORE projects are evaluated and rewrites them all at the source.
//
// HOW IT IS WIRED: Gradle auto-loads every script under
// <GRADLE_USER_HOME>/init.d/, and scripts/android_gradle_mirror.py installs
// this file there — so `cargo tauri android build`, which shells out to
// gradlew and takes no extra gradle flags, picks the mirror up with no
// CLI plumbing. CI never installs it: GitHub runners sit next to the
// upstream repositories, where a mirror only adds a hop.
//
// Set WOWSP_GRADLE_MIRROR=0 to disable the rewrite (mirror outage, or
// when the direct route is faster). WOWSP_GRADLE_MIRROR_BASE overrides the
// mirror root (Tencent / Huawei publish the same google/central/
// gradle-plugin proxies).
//
// The rewrite is IN PLACE (each upstream repository's url is pointed at its
// mirror) rather than adding a mirror repository with the upstream kept as
// a fallback: adding repositories collides on Gradle's per-container name
// uniqueness across the settings facades, the separate buildSrc build and
// the allprojects replay. The three proxies are full mirrors of their
// upstreams, so no fallback is needed; an upstream-only artifact (none
// known) would fail its lookup loudly — set WOWSP_GRADLE_MIRROR=0 to
// build directly while it is sorted out.

val mirrorEnabled = System.getenv("WOWSP_GRADLE_MIRROR") != "0"
val mirrorBase = (System.getenv("WOWSP_GRADLE_MIRROR_BASE")
    ?: "https://maven.aliyun.com/repository").trimEnd('/')

/** google() / mavenCentral() / gradlePluginPortal() upstream URLs → mirror. */
val upstreams = linkedMapOf(
    "https://dl.google.com/dl/android/maven2/" to "$mirrorBase/google",
    "https://repo1.maven.org/maven2" to "$mirrorBase/central",
    "https://plugins.gradle.org/m2" to "$mirrorBase/gradle-plugin",
)

fun String.repoKey(): String = trimEnd('/')

/** Rewrite one RepositoryHandler IN PLACE: every Maven repository on an
 *  upstream URL has its url pointed at the mirror. No repository is
 *  added, so there is nothing to collide on a name — the earlier
 *  add-first-then-fallback design kept hitting Gradle's per-container name
 *  uniqueness across the settings facades, the buildSrc build and the
 *  allprojects replay ("Cannot add a repository with name … already
 *  exists"), whichever naming scheme was tried. A mirror that lacks an
 *  artifact fails that lookup; the three Aliyun proxies are full mirrors
 *  of their upstreams, which is why a fallback repository is not needed.
 *  Idempotent: a URL already on the mirror has no upstream match. */
fun RepositoryHandler.mirrorUpstreams() {
    for (repo in withType<MavenArtifactRepository>()) {
        val key = repo.url.toString().repoKey()
        val mirror = upstreams[key] ?: continue
        repo.setUrl(mirror)
    }
}

if (mirrorEnabled) {
    settingsEvaluated {
        pluginManagement.repositories.mirrorUpstreams()
        dependencyResolutionManagement.repositories.mirrorUpstreams()
    }
    allprojects {
        buildscript.repositories.mirrorUpstreams()
        repositories.mirrorUpstreams()
    }
}
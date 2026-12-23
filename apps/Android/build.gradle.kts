plugins {
    id("com.android.application") version "9.0.0"
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.10"
}
android {
    namespace = "com.krewbot.android"
    compileSdk = 36
    defaultConfig {
        minSdk = 28
        targetSdk = 36
        versionCode = 1
        versionName = "0.1-dev"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // Without a client ID the build has no Sign in with Google. Set both in ~/.gradle/gradle.properties or with -P.
        fun setting(name: String, fallback: String) = "\"" + providers.gradleProperty(name).getOrElse(fallback) + "\""
        buildConfigField("String", "GOOGLE_WEB_CLIENT_ID", setting("krewbot.googleWebClientId", ""))
        buildConfigField("String", "ACCOUNTS_URL", setting("krewbot.accountsUrl", "https://krewbot-accounts.fly.dev"))
        // Who sells KrewBot Cloud in this build: "stripe" for the APK from our own site. Without it nothing is sold.
        buildConfigField("String", "STORE", setting("krewbot.store", ""))
        // The number of the Google Cloud project that checks phones for the relay (Play Integrity). Without it a private
        // server opens only through a relay that doesn't ask, such as a test one.
        buildConfigField("String", "PLAY_INTEGRITY_PROJECT", setting("krewbot.playIntegrityProject", ""))
    }
    // WebRTC is native code. These cover phones, and x86_64 the emulators on PCs.
    defaultConfig.ndk.abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64")
    buildFeatures { compose = true; buildConfig = true }
    sourceSets["test"].resources.srcDir("../../protocol/fixtures")
    // The stand-in accounts service, for the unit tests and the phone journeys.
    for (tests in listOf("test", "androidTest")) sourceSets[tests].kotlin.srcDir("src/fakes/java")
}
dependencies {
    val bom = platform("androidx.compose:compose-bom:2025.10.01")
    implementation(bom)
    implementation("androidx.activity:activity-compose:1.11.0")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.credentials:credentials:1.6.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.6.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.2.0")
    // Google's sign-in brings an older Fragment, which breaks activity results (lint: InvalidFragmentVersionForActivityResult).
    implementation("androidx.fragment:fragment:1.8.9")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Stripe's pages in the person's own browser, over the app.
    implementation("androidx.browser:browser:1.9.0")
    // Google's WebRTC, built by the webrtc-sdk project. Google itself publishes no Android build.
    implementation("io.github.webrtc-sdk:android:150.7871.10")
    implementation("com.google.android.play:integrity:1.6.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
    androidTestImplementation(bom)
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test:runner:1.7.0")
}

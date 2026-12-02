// `java.util.Properties` cannot be written inline here: Kotlin DSL resolves
// a bare `java` to Gradle's `java` extension on Project, not the JDK package.
import java.util.Properties

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// ---------------------------------------------------------------------------
// Release signing
//
// A Play Store upload must be signed with an *upload key*. This project has none
// on disk (only ~/.android/debug.keystore exists), so the block below reads one
// from `android/key.properties` when it is present and the build is otherwise
// debug-signed.
//
// Create the keystore once, then never lose it:
//
//   keytool -genkey -v -keystore nobogent-upload.jks \
//     -keyalg RSA -keysize 4096 -validity 10000 -alias upload
//
// and `android/key.properties` (gitignored):
//
//   storeFile=../nobogent-upload.jks
//   storePassword=…
//   keyAlias=upload
//   keyPassword=…
//
// Beware: `flutter build appbundle --release` SUCCEEDS with a debug key and
// produces an .aab the Play Console will reject — it fails at upload, not here.
// So `signingReady` is checked and printed loudly below.
// ---------------------------------------------------------------------------
val keystorePropertiesFile = rootProject.file("key.properties")
val keystoreProperties = Properties()
val signingReady: Boolean = keystorePropertiesFile.exists().also { exists ->
    if (exists) {
        keystorePropertiesFile.inputStream().use { keystoreProperties.load(it) }
    }
}

android {
    // The application id deliberately reuses `com.nobogent.app` — the identifier
    // already used by the shipping Capacitor shell (see capacitor.config.ts).
    // A Play Store listing's application id is permanent, so this native build
    // must keep it to be published as an update to the existing listing rather
    // than as a brand-new app.
    namespace = "com.nobogent.app"

    // permission_handler_android compiles against API 37, so this project must
    // too. Compiling against a higher SDK is backward compatible.
    compileSdk = 37
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        applicationId = "com.nobogent.app"
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName

        // Deep links: `nobogent://auth-callback` completes Supabase OAuth and
        // password recovery on both platforms with one scheme.
        manifestPlaceholders["appAuthRedirectScheme"] = "nobogent"
    }

    // Real upload key when `android/key.properties` exists; debug keys otherwise,
    // so local `--release` builds still run. See the note at the top of this file.
    signingConfigs {
        if (signingReady) {
            create("upload") {
                storeFile = file(keystoreProperties.getProperty("storeFile"))
                storePassword = keystoreProperties.getProperty("storePassword")
                keyAlias = keystoreProperties.getProperty("keyAlias")
                keyPassword = keystoreProperties.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (signingReady) {
                signingConfigs.getByName("upload")
            } else {
                println(
                    "\n\u001B[33m[signing] android/key.properties is missing — this release build is " +
                    "DEBUG-signed and the Play Console will REJECT it. Create an upload keystore " +
                    "before publishing (see the header of android/app/build.gradle.kts).\u001B[0m\n"
                )
                signingConfigs.getByName("debug")
            }
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    // Media is streamed from R2 and never bundled, so trim packaging noise.
    packaging {
        resources {
            excludes += setOf("META-INF/DEPENDENCIES", "META-INF/LICENSE*")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

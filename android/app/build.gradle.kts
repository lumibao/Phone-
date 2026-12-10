plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.cloudphone.client"
    compileSdk = 34

    defaultConfig {
        applicationId = "dev.cloudphone.client"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
        // Change this to your own server, e.g.
        //   gradle assembleDebug -PcloudPhoneUrl=https://phone.example.com
        val defaultServer = "https://phone.example.com"
        buildConfigField("String", "DEFAULT_SERVER", "\"${project.findProperty("cloudPhoneUrl") ?: defaultServer}\"")
    }

    buildFeatures {
        buildConfig = true
        viewBinding = true
    }

    lint {
        // Wrong/missing resources are errors; style nits are not.
        abortOnError = true
        checkReleaseBuilds = false
        warningsAsErrors = false
        disable += setOf("GradleDependency", "AndroidGradlePluginVersion", "OldTargetApi", "NewerVersionAvailable")
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            applicationIdSuffix = ".debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.4")
}

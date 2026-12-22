# PrismMeta — Android APK Project

This project packages the **PrismMeta Liquid Glass Metadata Editor & Privacy Scrubber** into a native Android WebView APK with full Android file picker (`ACTION_OPEN_DOCUMENT`) and native Downloads folder saving (`MediaStore.Downloads`).

## Option 1: Build APK in the Cloud (Zero Local Setup)
1. Create a new GitHub repository and push the contents of this folder.
2. Open the **Actions** tab and run **Build PrismMeta Android APK** (or let it trigger automatically on push).
3. Download the compiled `PrismMeta-APK` artifact (`app-debug.apk`) and install it on your Android device.

## Option 2: Build Locally in Android Studio
1. Open this folder in **Android Studio**.
2. Wait for Gradle Sync to finish.
3. Click **Build > Build Bundle(s) / APK(s) > Build APK(s)**.
4. Find your APK at `app/build/outputs/apk/debug/app-debug.apk`.

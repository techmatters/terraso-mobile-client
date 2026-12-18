/*
 * Copyright © 2024 Technology Matters
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see https://www.gnu.org/licenses/.
 */

import 'ts-node/register';

import * as fs from 'fs';
import * as path from 'path';

import {ExpoConfig} from 'expo/config';
import {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties,
} from 'expo/config-plugins';

import {withSentry} from '@sentry/react-native/expo';

import {fromEntries} from 'terraso-client-shared/utils';

const BUILD_REGEX = /^v?(?<build>[0-9]+)(?<tag>staging)?$/;

const STRICT = process.env.STRICT === 'true';

const validateEnvConfig = <K extends string>(
  env: Record<string, string | undefined>,
  variables: readonly K[],
) =>
  fromEntries(
    variables.map(k => {
      const value = env[k];
      if (STRICT && value === undefined) {
        throw new Error(`Config setting ${k} not set`);
      }
      return [k, value];
    }),
  );

const BUILD_CONFIG = validateEnvConfig(process.env, [
  'MAPBOX_DOWNLOADS_TOKEN',
] as const);

const ENV_CONFIG = {
  ...validateEnvConfig(process.env, [
    'APP_BUILD',
    'CI',
    'ENV',
    'PUBLIC_MAPBOX_TOKEN',
    'SENTRY_DSN',
    'SENTRY_ENABLED',
    'SENTRY_ORG',
    'SENTRY_PROJECT',
    'TERRASO_BACKEND',
    'GOOGLE_OAUTH_ANDROID_CLIENT_ID',
    'GOOGLE_OAUTH_IOS_CLIENT_ID',
    'GOOGLE_OAUTH_IOS_URI_SCHEME',
    'MICROSOFT_OAUTH_CLIENT_ID',
    'MICROSOFT_SIGNATURE_HASH',
    'POSTHOG_API_KEY',
    'POSTHOG_HOST',
  ] as const),
  // Optional: defaults to undefined (treated as 'false' in config/index.ts)
  POSTHOG_DEBUG: process.env.POSTHOG_DEBUG,
  SENTRY_DEBUG: process.env.SENTRY_DEBUG,
  DEBUG_ENABLED: process.env.DEBUG_ENABLED,
  SYNC_DEBUG_ENABLED: process.env.SYNC_DEBUG_ENABLED,
  ALWAYS_SHOW_WELCOME: process.env.ALWAYS_SHOW_WELCOME,
  // Cloudflare Worker for feature flags (session recording config, etc.)
  FEATURE_FLAG_URL: process.env.FEATURE_FLAG_URL,
  FEATURE_FLAG_SECRET: process.env.FEATURE_FLAG_SECRET,
};

// Local dev loads user media (profile images + signed URLs for data-entry files
// / story-map media) from a local S3 silo over cleartext HTTP — e.g.
// http://<host>:9000/... — on a host INDEPENDENT of TERRASO_BACKEND (so we
// can't key off the API URL's scheme). iOS App Transport Security blocks
// cleartext by default, so those images don't render. Allow arbitrary cleartext
// ONLY in development (or an unresolved local prebuild).
//
// Allowlist `development` + unknown rather than deny-listing `production`: the
// dev prebuild path (scripts/rebuild_all, bare `npm run prebuild`) does NOT load
// ~/secrets/.env, so ENV is `undefined` at native-config-generation time — an
// exact `=== 'development'` match would silently drop the override and break
// local media. `!ENV_CONFIG.ENV` keeps that unresolved-local case permissive.
// Every *named* CI environment (staging, production, and any future one) talks
// to a real https backend and has no local S3 silo, so it stays https-only by
// default — staging no longer inherits cleartext just for being non-production.
// CI sets ENV as a real environment variable (build-shared-ios.yml), so those
// prebuilds evaluate this to false and ATS stays locked down.
const allowCleartextHttp = !ENV_CONFIG.ENV || ENV_CONFIG.ENV === 'development';

let buildNumber = 1;
const APP_BUILD = process.env.APP_BUILD;

if (typeof APP_BUILD === 'string') {
  const result = BUILD_REGEX.exec(APP_BUILD);
  if (result === null) {
    throw Error(
      `invalid app build: ${APP_BUILD}. should be v[0-9]+ or v[0-9]+staging`,
    );
  }
  buildNumber = parseInt(result.groups!.build, 10);

  ENV_CONFIG.APP_BUILD = buildNumber.toString();
}

// This app outgrew the React Native template's 2GB default: release builds intermittently failed with OutOfMemoryError while merging our ~48k classes into dex. That merge step runs inside the Gradle daemon, so grow the daemon's heap.
const GRADLE_JVM_ARGS = '-Xmx6g -XX:MaxMetaspaceSize=512m';

const withGradleHeap = (modConfig: ExpoConfig): ExpoConfig =>
  withGradleProperties(modConfig, gradle => {
    const jvmArgs = gradle.modResults.find(
      item => item.type === 'property' && item.key === 'org.gradle.jvmargs',
    );
    // The React Native template always ships this property, so its absence means the template changed and this override has silently stopped applying. Fail here rather than let the build run out of heap 15 minutes later.
    if (jvmArgs?.type !== 'property') {
      throw new Error(
        `Expected org.gradle.jvmargs in gradle.properties; cannot apply "${GRADLE_JVM_ARGS}".`,
      );
    }
    jvmArgs.value = GRADLE_JVM_ARGS;
    return gradle;
  });

// Stop the PostHog pod from emitting a Swift module interface.
// Xcode 26 fails release archives with:
//   error: underlying Objective-C module 'PostHog' not found
//   error: failed to verify module interface of 'PostHog' ...
//   ** ARCHIVE FAILED **
// The PostHog iOS SDK (a pod dependency of `posthog-react-native`) is a
// mixed Swift/ObjC module built with library evolution; its emitted
// `PostHog.swiftinterface` opens with `@_exported import PostHog` — a
// self-import the SwiftVerifyEmittedModuleInterface task then rejects
// because PostHog ships no standalone ObjC modulemap. PostHog 3.68.4
// turns this emission on where 3.68.2 did not, so the failure started
// appearing on release runs that picked up the newer point release
// (ios/Podfile.lock isn't tracked in git — prebuild regenerates the
// whole ios/ tree, so CI can silently bump PostHog).
//
// An earlier attempt set SWIFT_VERIFY_EMITTED_MODULE_INTERFACE=NO on
// the pod. That setting is NOT honored under the implicit-modules
// pipeline CI actually uses — the verify task is still scheduled and
// still throws (reproduced locally on Xcode 26.6). The reliable lever
// is BUILD_LIBRARY_FOR_DISTRIBUTION=NO: with library evolution off, no
// `.swiftinterface` is emitted, so there is nothing to verify. This is
// correct for a pod compiled straight into the app — distributable
// module interfaces only matter for prebuilt binary frameworks, which
// PostHog is not here. (Verified locally: BUILD_LIBRARY_FOR_DISTRIBUTION
// =NO archives cleanly; the verify flag alone does not.) The verify
// flag is left set too as harmless defense-in-depth for pipelines that
// do honor it.
//
// Only PostHog is targeted so nothing changes for our own code or
// other pods.
const withPostHogSwiftInterfaceFix = (modConfig: ExpoConfig): ExpoConfig =>
  withDangerousMod(modConfig, [
    'ios',
    async config => {
      const podfilePath = path.join(
        config.modRequest.platformProjectRoot,
        'Podfile',
      );
      let contents = await fs.promises.readFile(podfilePath, 'utf8');
      // Idempotent — bail if we've already injected this once.
      if (contents.includes("target.name == 'PostHog'")) return config;
      const hook = `
    installer.pods_project.targets.each do |target|
      if target.name == 'PostHog'
        target.build_configurations.each do |c|
          c.build_settings['BUILD_LIBRARY_FOR_DISTRIBUTION'] = 'NO'
          c.build_settings['SWIFT_VERIFY_EMITTED_MODULE_INTERFACE'] = 'NO'
        end
      end
    end
`;
      const replaced = contents.replace(
        /post_install do \|installer\|\n/,
        `post_install do |installer|\n${hook}`,
      );
      if (replaced === contents) {
        throw new Error(
          'Could not find `post_install do |installer|` block in Podfile — ' +
            'PostHog Swift-interface fix was not applied.',
        );
      }
      await fs.promises.writeFile(podfilePath, replaced);
      return config;
    },
  ]);

// Exclude the soil-image PROTECTED tier (filesDir/color-images) from Android
// Auto Backup + device-transfer — the Android mirror of the iOS
// NSURLIsExcludedFromBackupKey flag (see colorImageStore.default.ts). A field
// user with many un-uploaded captures shouldn't have the whole dir backed up to
// Google Drive. Android has no runtime per-file backup API, so this is declared
// via res/xml rules pointed at from <application>. MERGE CAVEAT: no other plugin
// sets fullBackupContent/dataExtractionRules in this app today; if one is added,
// merge the <exclude> into the existing rules rather than overwriting.
const COLOR_BACKUP_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<full-backup-content>
    <exclude domain="file" path="color-images" />
</full-backup-content>
`;
const COLOR_DATA_EXTRACTION_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
    <cloud-backup>
        <exclude domain="file" path="color-images" />
    </cloud-backup>
    <device-transfer>
        <exclude domain="file" path="color-images" />
    </device-transfer>
</data-extraction-rules>
`;
const withColorBackupExclusion = (modConfig: ExpoConfig): ExpoConfig => {
  const withManifest = withAndroidManifest(modConfig, config => {
    const app = config.modResults.manifest.application?.[0];
    if (app) {
      // fullBackupContent → Android ≤11; dataExtractionRules → Android 12+.
      app.$['android:fullBackupContent'] = '@xml/color_backup_rules';
      app.$['android:dataExtractionRules'] = '@xml/color_data_extraction_rules';
    }
    return config;
  });
  return withDangerousMod(withManifest, [
    'android',
    async config => {
      const xmlDir = path.join(
        config.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml',
      );
      await fs.promises.mkdir(xmlDir, {recursive: true});
      await fs.promises.writeFile(
        path.join(xmlDir, 'color_backup_rules.xml'),
        COLOR_BACKUP_RULES_XML,
      );
      await fs.promises.writeFile(
        path.join(xmlDir, 'color_data_extraction_rules.xml'),
        COLOR_DATA_EXTRACTION_RULES_XML,
      );
      return config;
    },
  ]);
};

const defaultConfig: ExpoConfig = {
  name: 'LandPKS Soil ID',
  slug: 'landpks',
  version: '1.4.10',
  // newArchEnabled removed as of SDK 55 — new arch is always on now.
  orientation: 'portrait',
  splash: {
    image: 'src/assets/splash.png',
    backgroundColor: '#028843',
  },
  scheme: ['org.terraso.landpks', 'msauth.org.terraso.landpks'],
  android: {
    package: 'org.terraso.landpks',
    versionCode: buildNumber,
    icon: 'src/assets/landpks-round.png',
    adaptiveIcon: {
      foregroundImage: 'src/assets/landpks-android-adaptive.png',
    },
    permissions: [
      'android.permission.ACCESS_COARSE_LOCATION',
      'android.permission.ACCESS_FINE_LOCATION',
    ],
    blockedPermissions: [
      'android.permission.ACTIVITY_RECOGNITION',
      'android.permission.RECORD_AUDIO',
      'android.permission.MODIFY_AUDIO_SETTINGS',
      'android.permission.VIBRATE',
      'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
      // Block legacy storage permissions - deprecated on Android 13+, cause Play Store rejection
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      // Block broad media permissions - app uses Android Photo Picker instead
      'android.permission.READ_MEDIA_IMAGES',
      'android.permission.READ_MEDIA_VIDEO',
      'android.permission.READ_MEDIA_AUDIO',
      // Note: READ_MEDIA_VISUAL_USER_SELECTED is intentionally NOT blocked -
      // it's the correct permission for Android 14+ Photo Picker usage
      // Block SYSTEM_ALERT_WINDOW only in CI/release builds - needed for dev menu in debug
      ...(ENV_CONFIG.CI === 'true'
        ? ['android.permission.SYSTEM_ALERT_WINDOW']
        : []),
    ],
  },
  ios: {
    bundleIdentifier: 'org.terraso.landpks',
    appleTeamId: '2A8W5MT5NL',
    buildNumber: buildNumber.toString(),
    icon: 'src/assets/landpks-round.png',
    supportsTablet: true,
    requireFullScreen: true,
    usesAppleSignIn: true,
    entitlements: {
      'aps-environment': 'development',
    },
    infoPlist: {
      // DEV ONLY (see allowCleartextHttp): allow arbitrary cleartext HTTP so
      // local-silo media (http://<host>:9000/...) renders. Emitted in any
      // non-production build; absent when ENV === 'production', so Release ATS
      // stays https-only.
      ...(allowCleartextHttp
        ? {NSAppTransportSecurity: {NSAllowsArbitraryLoads: true}}
        : {}),
      // Apple's Xcode-26 validator (ITMS-91164) rejects LSMinimumSystemVersion
      // values in the 16.0–25.x range because macOS numbering jumped from
      // 15.x straight to 26.0 (Tahoe). Must be either <16.0 or ≥26.0. This
      // key only controls the min macOS version for "Designed for iPad" on
      // Apple Silicon; iOS API surface is governed by ios.deploymentTarget.
      LSMinimumSystemVersion: '15.0',
      CFBundleAllowMixedLocalizations: true,
      ITSAppUsesNonExemptEncryption: false,
      NSPhotoLibraryUsageDescription:
        'LandPKS Soil ID uses your photo library to analyze soil color.',
      NSCameraUsageDescription:
        'LandPKS Soil ID uses your camera to analyze soil color.',
      NSLocationAlwaysAndWhenInUseUsageDescription:
        'LandPKS Soil ID uses your location to create sites.',
      NSLocationWhenInUseUsageDescription:
        'LandPKS Soil ID uses your location to create sites.',
      NSMotionUsageDescription:
        'LandPKS Soil ID uses motion to determine slope steepness',
    },
  },
  plugins: [
    // Required as of Expo SDK 55 — previously auto-registered.
    '@sentry/react-native',
    'expo-asset',
    'expo-font',
    ['expo-apple-authentication'],
    ['expo-localization'],
    ['expo-screen-orientation', {initialOrientation: 'PORTRAIT'}],
    ['expo-web-browser'],
    ['expo-video'],
    [
      '@rnmapbox/maps',
      {
        RNMapboxMapsDownloadToken: BUILD_CONFIG.MAPBOX_DOWNLOADS_TOKEN,
      },
    ],
    [
      ((modConfig: ExpoConfig): ExpoConfig => {
        // Avoid double signing with debug keychain when using GitHub actions.
        if (ENV_CONFIG.CI === 'true') {
          withAppBuildGradle(modConfig, gradle => {
            gradle.modResults.contents = gradle.modResults.contents.replace(
              /signingConfig signingConfigs.debug/g,
              '',
            );
            return gradle;
          });
        }
        return modConfig;
      }) as any,
    ],
    [withGradleHeap as any],
    [withPostHogSwiftInterfaceFix as any],
    [withColorBackupExclusion as any],
    [
      'expo-build-properties',
      {
        ios: {
          // iOS deployment floor. SDK 57's expo-build-properties hard-rejected
          // anything below 16.4; SDK 58 dropped that validation, so 16.4 is now
          // just our retained minimum (no longer plugin-enforced). Bump only if
          // a future dep requires it.
          deploymentTarget: '16.4',
        },
        android: {
          // No gradleVersion pin: SDK 58 / RN 0.88 sets the wrapper to 9.4.1
          // regardless of what we put here — the override was dead config.
          minSdkVersion: 26, // Required for PostHog session replay
          // DEV ONLY (see allowCleartextHttp): permit cleartext HTTP so the
          // local media silo (http://<host>:9000/...) loads. True in any
          // non-production build; production stays cleartext-blocked (the API
          // 28+ default).
          usesCleartextTraffic: allowCleartextHttp,
          // Narrow the NDK compile matrix to the two ABIs real Android
          // phones ship on. x86 and x86_64 exist for the Android emulator
          // (and a handful of Chromebooks); AAB bundling only serves
          // matching ABIs to each device, so dropping them doesn't affect
          // what users install — it only trims what CI has to build.
          //
          // Before this, CI was OOM-killing the ubuntu-latest runner
          // (~7GB RAM) ~59 minutes into `bundleRelease`. Two native C++
          // modules (dng-decoder, raw-camera-android) each pass this
          // ABI list to externalNativeBuild.cmake.abiFilters(), so each
          // ABI spawns its own ninja -jN during linking. Four ABIs ×
          // two modules at peak = the kernel ends the runner.
          //
          // Both module build.gradle files read the `reactNativeArchitectures`
          // gradle property (fallback to the full 4-ABI list), which
          // expo-build-properties writes from this field. Note: the TS
          // field is `buildArchs`, not `reactNativeArchitectures` — the
          // plugin's doc comment names the gradle property it maps TO,
          // which is a trap.
          buildArchs: ['arm64-v8a', 'armeabi-v7a'],
        },
      },
    ],
  ],
  extra: ENV_CONFIG,
};

export default withSentry(defaultConfig, {
  url: 'https://sentry.io/',
  organization: ENV_CONFIG.SENTRY_ORG,
  project: ENV_CONFIG.SENTRY_PROJECT,
});

# End-to-end tests (Maestro)

Smoke tests that drive the real app on an iOS simulator or Android emulator, using [Maestro](https://docs.maestro.dev). Each test is a YAML "flow" in this directory. The same flows run on both platforms.

Status: early setup. Sign-in and offline support are not built yet, so flows can only cover screens reachable while signed out.

## Install

From `dev-client`:

```sh
npm run install-maestro
```

This installs the Maestro version pinned in [scripts/install-maestro](../scripts/install-maestro) into `~/.maestro`, after checking the download against a pinned SHA-256. Re-run it after pulling a version bump. Don't install Maestro with Homebrew or Maestro's own install script: they install whatever is latest, so your version can drift from everyone else's and from CI. (Also, a plain `brew install maestro` installs an unrelated app with the same name.)

Maestro needs Java 17+ (pinned in the repo's `.tool-versions`).

Then add this to your shell profile (e.g. `~/.zshrc`):

```sh
export PATH="$PATH:$HOME/.maestro/bin"
# Maestro collects usage analytics by default.
export MAESTRO_CLI_NO_ANALYTICS=true
export MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
# We pin the version, so skip Maestro's "new version available" check.
export MAESTRO_DISABLE_UPDATE_CHECK=true
```

To bump the version, update `MAESTRO_VERSION` and `MAESTRO_SHA256` in the install script, using the `checksums_sha256.txt` file from the [release](https://github.com/mobile-dev-inc/maestro/releases).

## Run

**Each flow wipes the LandPKS app's data on the device first** (you'll be signed out, and anything not yet synced is lost). Use a simulator or emulator you don't mind resetting.

1. Boot a simulator or emulator and install the dev build on it (`npm run ios` / `npm run android`).
2. Keep Metro running (`npm run start`).
3. From `dev-client`:
   ```sh
   npm run e2e                                  # all flows
   npm run e2e -- e2e/launch.yaml               # one flow
   npm run e2e -- --device <id> e2e/            # when several devices are running
   ```

[scripts/e2e](../scripts/e2e) checks that Metro is running and Maestro Studio isn't, points Android devices' port 8081 at Metro (`adb reverse`), and tells the flows Metro's address. They need it because clearing the app's data also makes the dev build forget where Metro is. Anything after `--` goes to `maestro test`.

**Reading the result:** a passing run ends with `[Passed]` and every step marked ✅. A failed step shows ❌. If every step stays 🔲, the run never started; the reason is in `maestro.log` in the debug folder Maestro prints at the end.

`maestro studio` opens an interactive browser UI for inspecting elements and trying commands, which helps when writing a flow.

## Troubleshooting

- **`Device server died during 'deviceInfo'`, about 0.1 s into the run.** Another Maestro program is (or recently was) connected to the device, so the CLI skips setting up its own driver. Fully quit the Maestro Studio desktop app (disconnecting the device in Studio isn't enough). If no Maestro program is running, a crashed run may have left its claim on the device in `~/.maestro/sessions`; wait about 30 s, or empty that file.
- **`Maestro Android driver did not start up in time`.** Probably another UI-automation tool is attached to the emulator (Android allows only one). If you've been using Google's Android CLI (`android layout`, `android input`), stop it: `adb shell am force-stop com.android.cli.interact.instrumentation`.
- **The flow waits on the Expo dev launcher ("Development servers") and fails.** The flow didn't get Metro's address, or can't reach it. Run through `npm run e2e` rather than plain `maestro test`.

## Writing flows

- **Select elements by `testID`** (`id: login-screen`). Maestro matches React Native's `testID` on both platforms. If an element has no `testID`, add one in the app rather than matching on visible text: text changes with the device language and copy edits.
- **Wait for elements, not time.** Use `assertVisible` or `extendedWaitUntil` for things that load; avoid fixed delays.
- **Start every flow with `runFlow: subflows/start-fresh.yaml`**, or a subflow that runs it, so each flow passes on its own and in any order. Maestro doesn't reset the app between flows. Don't use `launchApp: {clearState: true}` instead: on a dev build it doesn't reconnect to Metro. Cleared state means the welcome screen shows first.
- **Keep the device language set to English** until every selector uses a `testID`.
- **Don't use Maestro Cloud** (`maestro cloud`, `maestro login`): it uploads the app build to Maestro's servers.

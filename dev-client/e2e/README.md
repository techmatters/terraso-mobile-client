# End-to-end tests (Maestro)

Smoke tests that drive the real app on an iOS simulator or Android emulator, using [Maestro](https://docs.maestro.dev). Each test is a YAML "flow" in this directory. The same flows run on both platforms.

Status: early setup. Flows run on dev builds only, and don't cover offline use yet.

## Install

`npm run e2e` (see [Run](#run)) installs Maestro on first use, and switches to the new Maestro version after someone bumps it. To install without running tests, from the repo root:

```sh
make install-maestro
```

Either way, [scripts/install-maestro](../scripts/install-maestro) installs the pinned Maestro version into `~/.maestro`, after checking the download against a pinned SHA-256. Don't install Maestro with Homebrew or Maestro's own install script, and don't follow Maestro's "upgrade" prompts: they install whatever is latest, so your version can drift from everyone else's and from CI. (Also, a plain `brew install maestro` installs an unrelated app with the same name.)

Maestro needs Java 17+ (pinned in the repo's `.tool-versions`).

`npm run e2e` doesn't need anything in your shell profile. If you'll also run `maestro` yourself (e.g. `maestro studio`), add this to your profile (e.g. `~/.zshrc`):

```sh
export PATH="$PATH:$HOME/.maestro/bin"
# Maestro collects usage analytics by default.
export MAESTRO_CLI_NO_ANALYTICS=true
export MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
# We pin the version, so skip Maestro's "new version available" check.
export MAESTRO_DISABLE_UPDATE_CHECK=true
```

### Bumping the version

Bump monthly, or along with the team's dependency updates. Maestro doesn't flag security fixes in its releases, so don't wait for something to break.

1. On Maestro's [releases page](https://github.com/mobile-dev-inc/maestro/releases), pick the latest `cli-*` release and open its `checksums_sha256.txt`.
2. In [scripts/install-maestro](../scripts/install-maestro), set `MAESTRO_VERSION` to the new version and `MAESTRO_SHA256` to the hash listed for `maestro.zip`.
3. Run `npm run e2e`. It installs the new version, then runs the flows. If they pass, commit. Teammates get the new version on their next `npm run e2e`.

### Set up sign-in

LandPKS only offers Google, Microsoft and Apple sign-in, which block automated sign-ins. So flows sign in as a test user through a test-only link, `org.terraso.landpks://e2e-login?rtoken=<refresh token>`. The app trades the token for fresh ones the same way it does when a real user's session renews. The app ignores the link except in dev builds run with `E2E_ENABLED=true`, so store builds can't act on it.

Once per developer:

Flows use two test users:

- `testuser-mobile-e2e@terraso.org` has 10 seeded sites, enough for the sites list to scroll. Flows only read its data.
- `testuser-mobile-e2e-new@terraso.org` starts with nothing. Flows that create data sign in as this user, and delete its data first. Both platforms share it, so **don't run iOS and Android flows at the same time.**

1. Get a refresh token for each test user from the backend your dev build talks to (`TERRASO_BACKEND`). A token only works on the backend that made it, so switching backends means getting new ones.
   - **Local backend:** from your terraso-backend checkout, run `make setup-mobile-e2e`. It creates the test users and seeded sites if they don't exist, mints new 1-year tokens, and prints the lines for step 2. It's safe to re-run, e.g. to restore deleted seeded sites.
   - **Staging:** in staging's Django admin, select each user and run the action "Mint 1-year partner refresh token". Use these users rather than the web client's test user, so the two test suites don't change each other's data. Staging doesn't have the seeded sites yet.

   Unchecking "Active" on a user in Django admin revokes all its tokens.
2. Add these lines to `~/secrets/terraso-mobile-client/.env`, replacing any existing ones:
   ```sh
   E2E_ENABLED=true
   E2E_REFRESH_TOKEN=<testuser-mobile-e2e's token>
   E2E_NEW_USER_REFRESH_TOKEN=<testuser-mobile-e2e-new's token>
   ```
3. Restart Metro: it reads `E2E_ENABLED` when it starts.

Treat the tokens like passwords: don't paste them in chat, issues or commits. `npm run e2e` keeps them out of the terminal and blanks them from Maestro's debug logs after each run.

## Run

**Each flow wipes the LandPKS app's data on the device first** (you'll be signed out, and anything not yet synced is lost). Use a simulator or emulator you don't mind resetting.

1. Boot a simulator or emulator and install the dev build on it (`npm run ios` / `npm run android`).
2. Keep Metro running (`npm run start`).
3. From `dev-client`:
   ```sh
   npm run e2e                                  # all flows
   npm run e2e -- e2e/sign-in.yaml              # one flow
   npm run e2e -- --platform ios e2e/           # only on the iOS simulator (or android)
   npm run e2e -- --device <id> e2e/            # a specific simulator/emulator
   ```

   If no device of the requested platform is running, Maestro waits and starts on the first one that boots rather than failing.

[scripts/e2e](../scripts/e2e) loads `~/secrets/terraso-mobile-client/.env`, checks that Metro is running and Maestro Studio isn't, points Android devices' port 8081 at Metro (`adb reverse`), and tells the flows Metro's address. They need it because clearing the app's data also makes the dev build forget where Metro is. Anything after `--` goes to `maestro test`. If you pass anything, also name the flows to run (a file, or `e2e/` for all); otherwise Maestro fails with `Missing required parameter: '<flowFiles>'`.

**Reading the result:**

- Running one flow shows each step: ✅ passed, ❌ failed, 🔲 not run. If every step stays 🔲, the run never started; the reason is in `maestro.log` in the debug folder Maestro prints at the end.
- Running several flows (e.g. plain `npm run e2e`) shows only one line per flow, like `[Failed] sign-in (28s) (Assertion is false: ...)`. To see the steps of a failed flow, re-run it alone: `npm run e2e -- e2e/sign-in.yaml`.

`maestro studio` opens an interactive browser UI for inspecting elements and trying commands, which helps when writing a flow.

## Troubleshooting

- **`Device server died during 'deviceInfo'`, about 0.1 s into the run.** Another Maestro program is (or recently was) connected to the device, so the CLI skips setting up its own driver. Fully quit the Maestro Studio desktop app (disconnecting the device in Studio isn't enough). If no Maestro program is running, a crashed run may have left its claim on the device in `~/.maestro/sessions`; wait about 30 s, or empty that file.
- **`Maestro Android driver did not start up in time`.** Probably another UI-automation tool is attached to the emulator (Android allows only one). If you've been using Google's Android CLI (`android layout`, `android input`), stop it: `adb shell am force-stop com.android.cli.interact.instrumentation`.
- **The flow waits on the Expo dev launcher ("Development servers") and fails.** The flow didn't get Metro's address, or can't reach it. Run through `npm run e2e` rather than plain `maestro test`.

## Writing flows

- **Select elements by `testID`** (`id: login-screen`). Maestro matches React Native's `testID` on both platforms. If an element has no `testID`, add one in the app rather than matching on visible text: text changes with the device language and copy edits.
- **Wait for elements, not time.** Use `assertVisible` or `extendedWaitUntil` for things that load; avoid fixed delays.
- **Start every flow with `runFlow: subflows/start-fresh.yaml`**, or a subflow that runs it (for a signed-in user, `runFlow: subflows/sign-in-as-test-user.yaml`, which ends on the Sites screen), so each flow passes on its own and in any order. Maestro doesn't reset the app between flows. Don't use `launchApp: {clearState: true}` instead: on a dev build it doesn't reconnect to Metro. Cleared state means the welcome screen shows first.
- **Keep the device language set to English.** `subflows/start-fresh.yaml` dismisses the Expo developer menu by its English text ("Continue", "Close"). That menu is Expo's, so we can't add `testID`s to it.
- **Don't use Maestro Cloud** (`maestro cloud`, `maestro login`): it uploads the app build to Maestro's servers.

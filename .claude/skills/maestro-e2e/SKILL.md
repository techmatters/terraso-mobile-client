---
name: maestro-e2e
description: Write, run, and debug the Maestro end-to-end (E2E) smoke tests in dev-client/e2e. Use when asked to add, change, or run E2E tests, smoke tests, or Maestro flows.
---

# Maestro E2E tests

**Read [dev-client/e2e/README.md](../../../dev-client/e2e/README.md) first.** It's the team's source of truth for installing, running, and writing flows. This skill only adds rules for Claude. Paths below are relative to `dev-client`.

If you hit a new problem and find a reliable fix that teammates are likely to hit too, propose adding it to the README and ask the user before editing.

## Before running anything

- **Installing Maestro:** `npm run e2e` installs or updates it to the pinned version automatically (the first time downloads about 350 MB). To install without running tests, use `make install-maestro` from the repo root. Never install or upgrade Maestro another way (Homebrew, `curl | bash`, Maestro's upgrade prompt). The `maestro` binary is at `~/.maestro/bin/maestro` and may not be on your `PATH`.
- **Run flows with `npm run e2e -- <maestro test args> <flow file or e2e/>`**, not `maestro test` directly. Only a bare `npm run e2e` defaults to all flows; with any arguments, you must name the flows. The script sets the analytics opt-outs, sets up Metro forwarding and passes `DEV_BUNDLE_URL`. For any other `maestro` command (e.g. `hierarchy`), prefix it with the opt-out variables, since the user's profile may not set them:
  ```sh
  MAESTRO_CLI_NO_ANALYTICS=true MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true MAESTRO_DISABLE_UPDATE_CHECK=true ~/.maestro/bin/maestro hierarchy
  ```
- **The user starts the simulator/emulator and Metro; you don't.** Same rules as the ios-simulator and android-simulator skills: check they're running, and ask the user if not. If several devices are running, ask which one and pass `--device <id>`.
- **Ask before the first run on a device in a session.** Every flow clears the app's data, signing the user out and deleting anything unsynced on that device.
- **Don't drive the same device with other tools while Maestro runs**, and before a run on Android, release the Android CLI if you've used it: `adb shell am force-stop com.android.cli.interact.instrumentation`. Only one UI-automation client can attach at a time.
- Add `--format junit --output <scratchpad file>` to get a reliable pass/fail; the default console output is hard to parse. On failure, look at the screenshot Maestro saves under `~/.maestro/tests/<run>/` before changing the flow.
- **Never use Maestro Cloud** (`maestro cloud`, `maestro login`): it uploads the app build to Maestro's servers.

## Writing flows

- Before writing a selector, find the element's real `testID` in the source (`grep -rn 'testID="..."' src/`) or in the live UI (`maestro hierarchy`). Don't guess.
- When an element needs a `testID`, add it in the app code as part of the same change, and say so in your recap.
- Run each new or changed flow at least once on the device before calling it done, and report the result. If you could only run it on one platform, say which.
- **Never sign in with the user's personal accounts.** Flows sign in only through `subflows/sign-in-as-test-user.yaml`.
- **Never read, print or ask for `E2E_FACTORY_SECRET` or the test users' tokens**, and don't call the backend's `/e2e/users` yourself outside a flow. Don't read `~/secrets/**`, and don't run `npm run e2e:setup` yourself (it edits the secrets files); ask the user to. If creating the test user or signing in fails, show the user the flow's error message and point them to the README's "Set up sign-in" section.
- When a flow needs existing data, add or reuse a data set in `e2e/starting-data/data-sets.js` (see the README's "Writing flows"), rather than tapping through the app to create it.

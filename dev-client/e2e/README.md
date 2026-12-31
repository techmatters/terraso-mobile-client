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

LandPKS only offers Google, Microsoft and Apple sign-in, which block automated sign-ins. So flows sign in through a test-only link, `org.terraso.landpks://e2e-login?rtoken=<refresh token>`. The app trades the token for fresh ones the same way it does when a real user's session renews. The app ignores the link except in dev builds run with `E2E_ENABLED=true`, so store builds can't act on it.

**Each flow signs in as a new user that only it uses.** Before starting the app, the flow asks the backend for a new, empty user (`POST /e2e/users`) and gets back a short-lived refresh token for the link. Flows can't change each other's data, so they pass in any order. The backend deletes these users after 24 hours. See terraso-backend's `docs/e2e_test_users.md`.

This only works against a **local backend**: the backend only offers test users when it runs with `ENV=development` and `E2E_FACTORY_SECRET` set, and the flows must send the same secret. Staging and production don't offer them at all. Once per developer:

1. From `dev-client`, run:
   ```sh
   npm run e2e:setup
   ```
   It makes a random `E2E_FACTORY_SECRET` and adds it to both `~/secrets/terraso-backend/.env` and `~/secrets/terraso-mobile-client/.env` (or copies it from one to the other if only one has it), and sets `E2E_ENABLED=true` in the app's. It never prints the secret, and is safe to re-run.
2. Restart what it tells you to: the backend reads the secret, and Metro reads `E2E_ENABLED`, only when they start.
3. Check that `TERRASO_BACKEND` in `~/secrets/terraso-mobile-client/.env` points at your local backend at an address this computer can reach too (e.g. your LAN IP, not the Android emulator's `10.0.2.2`), since flows create users from this computer, not the device.

The secret only guards your local backend, and only ever needs to match between your two secrets files, so each developer has their own. Still, treat it like a password: don't paste it in chat, issues or commits, and don't reuse a real password for it. `npm run e2e` keeps it and the test users' tokens out of the terminal, and blanks them from Maestro's debug logs after each run.

## Run

**Each flow wipes the LandPKS app's data on the device first** (you'll be signed out, and anything not yet synced is lost). Use a simulator or emulator you don't mind resetting.

1. Boot a simulator or emulator and install the dev build on it (`npm run ios` / `npm run android`).
2. Keep Metro running (`npm run start`).
3. From `dev-client`:
   ```sh
   npm run e2e                                  # all flows
   npm run e2e -- e2e/welcome-and-login.yaml    # one flow
   npm run e2e -- --platform ios e2e/           # only on the iOS simulator (or android)
   npm run e2e -- --device <id> e2e/            # a specific simulator/emulator
   ```

   If no device of the requested platform is running, Maestro waits and starts on the first one that boots rather than failing.

[scripts/e2e](../scripts/e2e) loads `~/secrets/terraso-mobile-client/.env`, checks that Metro is running and Maestro Studio isn't, points Android devices' port 8081 at Metro (`adb reverse`), and tells the flows Metro's address. They need it because clearing the app's data also makes the dev build forget where Metro is. Anything after `--` goes to `maestro test`. If you pass anything, also name the flows to run (a file, or `e2e/` for all); otherwise Maestro fails with `Missing required parameter: '<flowFiles>'`.

**Reading the result:**

- Running one flow shows each step: ✅ passed, ❌ failed, 🔲 not run. If every step stays 🔲, the run never started; the reason is in `maestro.log` in the debug folder Maestro prints at the end.
- Running several flows (e.g. plain `npm run e2e`) shows only one line per flow, like `[Failed] welcome-and-login (28s) (Assertion is false: ...)`. To see the steps of a failed flow, re-run it alone: `npm run e2e -- e2e/welcome-and-login.yaml`.

`maestro studio` opens an interactive browser UI for inspecting elements and trying commands, which helps when writing a flow.

## Troubleshooting

- **`Device server died during 'deviceInfo'`, about 0.1 s into the run.** Another Maestro program is (or recently was) connected to the device, so the CLI skips setting up its own driver. Fully quit the Maestro Studio desktop app (disconnecting the device in Studio isn't enough). If no Maestro program is running, a crashed run may have left its claim on the device in `~/.maestro/sessions`; wait about 30 s, or empty that file.
- **`Maestro Android driver did not start up in time`.** Probably another UI-automation tool is attached to the emulator (Android allows only one). If you've been using Google's Android CLI (`android layout`, `android input`), stop it: `adb shell am force-stop com.android.cli.interact.instrumentation`.
- **The flow waits on the Expo dev launcher ("Development servers") and fails.** The flow didn't get Metro's address, or can't reach it. Run through `npm run e2e` rather than plain `maestro test`.

## Writing flows

- **Select elements by `testID`** (`id: login-screen`). Maestro matches React Native's `testID` on both platforms. If an element has no `testID`, add one in the app rather than matching on visible text: text changes with the device language and copy edits.
- **Wait for elements, not time.** Use `assertVisible` or `extendedWaitUntil` for things that load; avoid fixed delays.
- **Start every flow with `runFlow: subflows/start-fresh.yaml`**, or a subflow that runs it (for a signed-in user, `runFlow: subflows/sign-in-as-test-user.yaml`, which skips the welcome and login screens and ends on the Sites screen; `welcome-and-login.yaml` covers those screens), so each flow passes on its own and in any order. (`runScript: subflows/create-test-user.js` may come first, as in `welcome-and-login.yaml`, so a backend problem fails the flow before the app opens.) Maestro doesn't reset the app between flows. Don't use `launchApp: {clearState: true}` instead: on a dev build it doesn't reconnect to Metro. Cleared state means the welcome screen shows first.
- **Give the test user its starting data with a script in `starting-data/`**, rather than tapping through the app to create it. Pass the script's name to `subflows/sign-in-as-test-user.yaml` as `STARTING_DATA` (e.g. `ten-sites`: 10 sites, enough for the sites list to scroll); the comment at the top of that file shows how. With starting data, the subflow also waits for the first sync to show the sites. See [Adding starting data](#adding-starting-data) to make a new one.
- **Keep the device language set to English.** On iOS, signing in taps the system's prompts ("Open in LandPKS", "Allow While Using App") by their English text, since they aren't the app's and have no `testID`s.
- **If an element's `testID` doesn't show up on iOS, look for an accessible wrapper around it.** iOS merges an accessible element's children into one element, hiding their `testID`s. React Native's `Pressable` is accessible by default, and so are `@gorhom/bottom-sheet` sheets (ours set `accessible={false}`). Put the `testID` on the wrapper, or set `accessible={false}` on it if what's inside is accessible on its own. The same merging is why flows match site and project names as `.*name.*` (see [Naming](#naming)).
- **A floating button (`Fab`) passed as a modal's `trigger` doesn't show up on iOS**, not even its text. The trigger's wrapper has no height, and iOS leaves out the button drawn outside it. Render the button outside the modal and open the modal through a ref, as `SiteTransferProjectScreen` does.
- **Navigating the sites list:** To see more than one site in the sites list, run `subflows/expand-sites-list.yaml` first.
- **To pick an option from a dropdown (`Select`), run `subflows/select-option.yaml` with `SELECT` and `OPTION`**, rather than tapping the option directly. On the Android emulator an option can start below the bottom of the options sheet, and the subflow swipes to it.
- **Location:** `start-fresh.yaml` sets the device's location, since the device keeps the last one set between flows. A flow that needs a particular location (e.g. for distance sorting) calls `setLocation` after it, as `sort-sites.yaml` does.
- **Don't use Maestro Cloud** (`maestro cloud`, `maestro login`): it uploads the app build to Maestro's servers.

### Naming

- **`testID`s** are kebab-case: `<screen or component>-<what it is or does>`, ending in the element's kind where it has one, e.g. `create-site-submit-button`, `site-settings-delete-button`, `project-list-empty`. A shared component's own `testID` starts with the component's name (`screen-back-button`, `confirm-modal-confirm-button`). Components that make one per item add the item's key: `site-sort-select-option-nameAsc`, `site-transfer-checkbox-<site ID>`.
- **Site and project names are matched as `.*name.*`**, not exactly. On iOS, a site card's text is its name merged with its map thumbnail's labels ("Compass About this map ... <name> Show <name> on map"), and the map's site popup is similar. So a name that's part of another one on the same screen matches both: `E2E site 1` would also match `E2E site 10`. In starting data, give each site a name that isn't part of any other site's name in the same script.
- **Name test data with an `E2E` prefix** (`E2E project`, `E2E sort Alpha`), so it's easy to spot in the app and the backend.

### Adding starting data

Starting-data scripts run on this computer after the test user is created and before the app signs in, so the app downloads the data on its first sync. To add one, e.g. `one-project`:

1. Add `starting-data/one-project.js`. Copy [two-sites.js](starting-data/two-sites.js) as a starting point. Create data through the same mutations the app uses, so it looks like data a user made. Use the helpers in `output.startingDataLib`, from [lib.js](starting-data/lib.js), which `sign-in-as-test-user.yaml` runs first:
   - `site(name, latitude, longitude, fields)` makes a new private site; `fields` adds or overrides fields, e.g. `projectId`.
   - `pushSites(sites)` creates them through `pushUserData`.
   - `graphql(what, query, variables)` calls any other mutation as the test user, as [project-and-sites.js](starting-data/project-and-sites.js) does for `addProject`.

   The helpers throw an `Error` if the backend reports a failure, so the flow stops with that message instead of failing later on a missing screen element. Do the same for failures the backend reports inside a mutation's result, e.g. `addProject`'s `errors`. Maestro scripts can't import each other, which is why the helpers come through `output`.
2. In [subflows/sign-in-as-test-user.yaml](subflows/sign-in-as-test-user.yaml), copy the `ten-sites` block and change both mentions of the name. Maestro needs every script's path when it reads a flow, so it can't build the path from `STARTING_DATA`. A name with no block fails with "No starting data named …".
3. Use it in a flow with `STARTING_DATA: one-project`, and run that flow.

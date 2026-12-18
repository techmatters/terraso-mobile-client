/*
 * Copyright © 2023 Technology Matters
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

/**
 * Sample React Native App
 * https://github.com/facebook/react-native
 *
 * @format
 */

// react-native-get-random-values needed for uuid - https://github.com/uuidjs/uuid#react-native--expo
import 'setimmediate';
import 'react-native-get-random-values';

import {LogBox} from 'react-native';

import {Directory, File, Paths} from 'expo-file-system';

import Mapbox from '@rnmapbox/maps';

import 'terraso-mobile-client/translations';
import 'terraso-mobile-client/config';

import {enableFreeze} from 'react-native-screens';

// import NetInfo from '@react-native-community/netinfo';

import {AppContent} from 'terraso-mobile-client/app/AppContent';
import {AppWrappers} from 'terraso-mobile-client/app/AppWrappers';
import {DevKeepAwake} from 'terraso-mobile-client/app/DevKeepAwake';
import {wrapSentry} from 'terraso-mobile-client/app/Sentry';
import {APP_CONFIG} from 'terraso-mobile-client/config';
import {evictColorImages} from 'terraso-mobile-client/model/rawColor/colorImageStore.default';
import {createStore} from 'terraso-mobile-client/store';
import {flushDataIfBackendChanged} from 'terraso-mobile-client/store/backendSwitch';
import {
  loadPersistedReduxState,
  patchPersistedReduxState,
} from 'terraso-mobile-client/store/persistence';

// Suppress known third-party library warnings that are not actionable.
// Must be called BEFORE any imports that generate warnings.
// - 'SSRProvider': Native Base includes deprecated SSRProvider from React Aria (no-op in React 18+)
// - 'is not a valid color or brush': Native Base + React 19 compatibility issue where Radio
//   components internally pass empty strings to react-native-svg. Defensive code prevents
//   the error, but warning still appears. See WARNINGS_TO_FIX.md Issue #7.
// - 'Invalid size is used for setting the map view': Mapbox timing issue during app startup.
//   Maps display correctly despite warnings. See WARNINGS_TO_FIX.md Issue #8.
// - 'Dependencies should only be used on the web': Reanimated >= 4.6 warns when a hook gets a
//   dependency array, which native ignores. Comes from @gorhom/bottom-sheet 5.2.14, not app code
//   (gorhom/react-native-bottom-sheet#2785).
const IGNORED_WARNINGS = [
  'SSRProvider',
  'is not a valid color or brush',
  'Invalid size is used for setting the map view',
  'Dependencies should only be used on the web',
];

// Suppress warnings in app UI (LogBox yellow boxes in development builds)
LogBox.ignoreLogs(IGNORED_WARNINGS);

// Suppress warnings in console output (LogBox.ignoreLogs has a bug and doesn't filter console)
const originalWarn = console.warn;
console.warn = (...args: any[]) => {
  const message = String(args[0] || '');
  if (IGNORED_WARNINGS.some(pattern => message.includes(pattern))) {
    return; // Suppress
  }
  originalWarn(...args);
};

enableFreeze(true);

Mapbox.setAccessToken(APP_CONFIG.mapboxAccessToken);

let persistedReduxState = loadPersistedReduxState();
if (persistedReduxState) {
  persistedReduxState = patchPersistedReduxState(persistedReduxState);
}
const store = createStore(persistedReduxState);

// If the backend server changed since the last launch, log out to flush
// data/tokens that belong to a different server. A first launch with nothing
// stored only records the baseline and does not log out. Runs before anything
// renders or syncs.
flushDataIfBackendChanged(store.dispatch);

// Opportunistic keep-last-N eviction of the local soil-image cache (§2f).
// Un-uploaded files are protected (still referenced by the upload queue), so
// this only ages out old *uploaded* bytes. Best-effort, fire-and-forget.
evictColorImages();

// Clear the expo-image-manipulator scratch dir on launch. It holds only
// transient crop/thumbnail outputs from the colour pipeline's manipulateAsync
// calls; nothing is in flight at startup, and expo never prunes it, so it grows
// unbounded (tens of MB) otherwise. Best-effort.
try {
  const manip = new Directory(Paths.cache, 'ImageManipulator');
  if (manip.exists) {
    manip.delete();
  }
} catch (err) {
  console.warn('[color] ImageManipulator cache clear failed', err);
}

// ===========================================================================
// ⚠️⚠️⚠️  TEMPORARY ONE-SHOT CLEANUP — PLEASE REMOVE THIS CODE  ⚠️⚠️⚠️
// ---------------------------------------------------------------------------
// Deletes obsolete soil-image cache directories left by pre-two-tier-store dev
// builds: `soilColorCaptures` (the unbounded capture-staging dir that grew to
// GBs), the dev raw-capture test dirs, and the legacy rawCaptureStore dir. None
// of this ever shipped, so there's nothing to migrate — this just reclaims the
// space on existing dev devices. Delete this whole block once dev devices are
// cleaned up. (Does NOT touch Caches/color-images — the live evictable tier.)
// ===========================================================================
(() => {
  console.warn(
    '⚠️⚠️⚠️ [obsolete-cache-cleanup] PLEASE REMOVE THIS TEMPORARY STARTUP ' +
      'CLEANUP CODE (src/App.tsx) ⚠️⚠️⚠️',
  );
  for (const name of [
    'soilColorCaptures',
    'rawCaptureTestShare',
    'rawAutoSaveTest',
    'raw-captures',
    // Accumulated regenerable caches (copies of picked files). Going forward,
    // fresh picks are cleaned on save/discard; this clears the existing backlog.
    'soilColorLoaded',
    'DocumentPicker',
    'ImagePicker',
  ]) {
    try {
      const dir = new Directory(Paths.cache, name);
      if (dir.exists) {
        dir.delete();
        console.warn(`[obsolete-cache-cleanup] deleted Caches/${name}`);
      }
    } catch (err) {
      console.warn(`[obsolete-cache-cleanup] failed to delete ${name}`, err);
    }
  }
})();
// ===========================================================================
// ⚠️⚠️⚠️  END TEMPORARY ONE-SHOT CLEANUP — PLEASE REMOVE  ⚠️⚠️⚠️
// ===========================================================================

// ===========================================================================
// ⚠️⚠️⚠️  TEMPORARY STORAGE REPORT — PLEASE REMOVE THIS CODE  ⚠️⚠️⚠️
// Logs the size of each top-level dir/file under Documents and Library so we can
// see what's filling "Documents & Data" (soil cache vs Mapbox tiles vs etc).
// ===========================================================================
(() => {
  const sizeOf = (dir: Directory): number => {
    let total = 0;
    try {
      for (const e of dir.list()) {
        total += e instanceof File ? (e.size ?? 0) : sizeOf(e);
      }
    } catch {
      // unreadable — skip
    }
    return total;
  };
  const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)}MB`;
  const report = (label: string, dir: Directory) => {
    if (!dir.exists) {
      console.warn(`[storage-report] ${label}: (missing)`);
      return;
    }
    const entries = dir
      .list()
      .map(e => ({
        name: e.name,
        kind: e instanceof File ? 'F' : 'D',
        size: e instanceof File ? (e.size ?? 0) : sizeOf(e),
      }))
      .sort((a, b) => b.size - a.size);
    console.warn(`[storage-report] ${label} = ${mb(sizeOf(dir))} (${dir.uri})`);
    for (const e of entries) {
      console.warn(`[storage-report]   ${e.kind} ${mb(e.size)}  ${e.name}`);
    }
  };
  console.warn('⚠️⚠️⚠️ [storage-report] PLEASE REMOVE THIS CODE (src/App.tsx)');
  // Library = parent of Library/Caches.
  const cacheUri = Paths.cache.uri.replace(/\/$/, '');
  const libraryUri = cacheUri.slice(0, cacheUri.lastIndexOf('/') + 1);
  report('Documents', Paths.document);
  report('Library', new Directory(libraryUri));
  report('Caches', Paths.cache);
})();
// ===========================================================================
// ⚠️⚠️⚠️  END TEMPORARY STORAGE REPORT — PLEASE REMOVE  ⚠️⚠️⚠️
// ===========================================================================

/* Developer FYI: To enable the Little Snitch tool to simulate offline mode without losing connection to Metro:
 * - Uncomment the code below
 * - import NetInfo from '@react-native-community/netinfo'
 * - See "Offline Debugging" section in Terraso Development Guide for more info
 */
// NetInfo.configure({
//   reachabilityUrl: 'https://connectivitycheck.gstatic.com/generate_204',
//   reachabilityTest: async response => response.status === 204,
//   reachabilityLongTimeout: 2000,
//   useNativeReachability: false,
// });

const App = () => {
  return (
    <AppWrappers store={store}>
      <DevKeepAwake />
      <AppContent />
    </AppWrappers>
  );
};

export default wrapSentry(App);

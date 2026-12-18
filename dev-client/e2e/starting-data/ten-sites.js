// Gives the test user 10 sites, enough that the sites list has to scroll. Runs after subflows/create-test-user.js and before signing in, so the app downloads the sites on its first sync. Creates them the way the app does, through pushUserData.
const SITE_COUNT = 10;
const SITES_PER_ROW = 5;
// In Nairobi, away from the simulators' default locations, so the sites don't crowd the map where flows tap.
const ORIGIN = {latitude: -1.28, longitude: 36.8};
const SPACING = 0.01;

const PUSH_SITES = `
  mutation PushSites($input: UserDataPushInput!) {
    pushUserData(input: $input) {
      errors
      siteResults {
        siteId
        result {
          __typename
          ... on SitePushEntryFailure { reason }
        }
      }
    }
  }`;

// The app makes site IDs on the device; the backend only checks they're UUIDs.
const uuid = () =>
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.floor(Math.random() * 16);
    // The "y" digit must be 8, 9, a or b.
    return (c === 'x' ? r : 8 + (r % 4)).toString(16);
  });

const siteEntries = [];
for (let i = 0; i < SITE_COUNT; i++) {
  const row = Math.floor(i / SITES_PER_ROW);
  const column = i % SITES_PER_ROW;
  siteEntries.push({
    siteId: uuid(),
    isNew: true,
    name: 'E2E site ' + String(i + 1).padStart(2, '0'),
    latitude: ORIGIN.latitude + row * SPACING,
    longitude: ORIGIN.longitude + column * SPACING,
    privacy: 'PRIVATE',
    newNotes: [],
    updatedNotes: [],
    deletedNoteIds: [],
  });
}

let response;
try {
  response = http.post(MAESTRO_E2E_BACKEND_URL + '/graphql/', {
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + output.testUser.accessToken,
    },
    body: JSON.stringify({query: PUSH_SITES, variables: {input: {siteEntries}}}),
  });
} catch {
  // The error itself would include the backend's address, which comes from the secrets file.
  throw new Error("Creating the starting sites failed: can't reach the backend at TERRASO_BACKEND.");
}
// Checked before parsing, since an error page isn't JSON.
if (response.status !== 200) {
  throw new Error('Creating the starting sites failed with HTTP ' + response.status + '.');
}
const result = json(response.body);
const push = result.data && result.data.pushUserData;
const failed = push && push.siteResults ? push.siteResults.filter(entry => entry.result.__typename !== 'SitePushEntrySuccess') : [];
if (!push || push.errors || failed.length > 0) {
  throw new Error('Creating the starting sites failed: ' + JSON.stringify(result.errors || (push && (push.errors || failed))));
}

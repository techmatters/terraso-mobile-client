// Gives the test user three sites whose order differs for every sort option, so a flow can tell each sort apart by the first two sites alone:
//   by name: Alpha, Bravo, Charlie
//   by distance from ORIGIN (nearest first): Bravo, Charlie, Alpha
//   by last modified (oldest first): Charlie, Alpha, Bravo
// Creates the sites through pushUserData. Distance sorting needs the device's location at ORIGIN; sort-sites.yaml sets it, so keep the two in step.
// Near Quito, away from the simulators' default locations and from the other starting data's sites.
const ORIGIN = {latitude: -0.2, longitude: -78.5};
// About 1.1 km of latitude.
const STEP = 0.01;

// Pushed one at a time, in this order, so each gets a later updatedAt than the one before.
// Steps used to set distance from origin
const SITES = [
  {name: 'E2E sort Charlie', steps: 2},
  {name: 'E2E sort Alpha', steps: 3},
  {name: 'E2E sort Bravo', steps: 1},
];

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

for (const {name, steps} of SITES) {
  const entry = {
    siteId: uuid(),
    isNew: true,
    name,
    latitude: ORIGIN.latitude + steps * STEP,
    longitude: ORIGIN.longitude,
    // Without one, the app looks up each site's elevation after its first sync and pushes it, which bumps the sites' updatedAt in whatever order the lookups finish.
    elevation: 2800,
    privacy: 'PRIVATE',
    newNotes: [],
    updatedNotes: [],
    deletedNoteIds: [],
  };

  let response;
  try {
    response = http.post(MAESTRO_E2E_BACKEND_URL + '/graphql/', {
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + output.testUser.accessToken,
      },
      body: JSON.stringify({
        query: PUSH_SITES,
        variables: {input: {siteEntries: [entry]}},
      }),
    });
  } catch {
    // The error itself would include the backend's address, which comes from the secrets file.
    throw new Error(
      "Creating the starting sites failed: can't reach the backend at TERRASO_BACKEND.",
    );
  }
  // Checked before parsing, since an error page isn't JSON.
  if (response.status !== 200) {
    throw new Error(
      'Creating the starting sites failed with HTTP ' + response.status + '.',
    );
  }
  const result = json(response.body);
  const push = result.data && result.data.pushUserData;
  const failed =
    push && push.siteResults
      ? push.siteResults.filter(
          item => item.result.__typename !== 'SitePushEntrySuccess',
        )
      : [];
  if (!push || push.errors || failed.length > 0) {
    throw new Error(
      'Creating the starting sites failed: ' +
        JSON.stringify(result.errors || (push && (push.errors || failed))),
    );
  }
}

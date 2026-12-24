// Gives the test user two sites outside any project: "E2E site to add", for add-and-delete-project.yaml to move into a project it creates, and "E2E other site", which stays out. Sets output.siteToAddId, since the move screen's checkboxes are identified by site ID. Creates them through pushUserData.
// In Nairobi, away from the simulators' default locations, so the sites don't crowd the map where flows tap.
const ORIGIN = {latitude: -1.28, longitude: 36.8};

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

const graphql = (what, query, variables) => {
  let response;
  try {
    response = http.post(MAESTRO_E2E_BACKEND_URL + '/graphql/', {
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + output.testUser.accessToken,
      },
      body: JSON.stringify({query, variables}),
    });
  } catch {
    // The error itself would include the backend's address, which comes from the secrets file.
    throw new Error(
      'Creating the starting ' +
        what +
        " failed: can't reach the backend at TERRASO_BACKEND.",
    );
  }
  // Checked before parsing, since an error page isn't JSON.
  if (response.status !== 200) {
    throw new Error(
      'Creating the starting ' +
        what +
        ' failed with HTTP ' +
        response.status +
        '.',
    );
  }
  const result = json(response.body);
  if (result.errors) {
    throw new Error(
      'Creating the starting ' +
        what +
        ' failed: ' +
        JSON.stringify(result.errors),
    );
  }
  return result.data;
};

const site = (name, latitudeOffset) => ({
  siteId: uuid(),
  isNew: true,
  name,
  latitude: ORIGIN.latitude + latitudeOffset,
  longitude: ORIGIN.longitude,
  privacy: 'PRIVATE',
  newNotes: [],
  updatedNotes: [],
  deletedNoteIds: [],
});

const siteToAdd = site('E2E site to add', 0);
const push = graphql('sites', PUSH_SITES, {
  input: {siteEntries: [siteToAdd, site('E2E other site', 0.01)]},
}).pushUserData;
const failed = push.siteResults
  ? push.siteResults.filter(
      entry => entry.result.__typename !== 'SitePushEntrySuccess',
    )
  : [];
if (push.errors || failed.length > 0) {
  throw new Error(
    'Creating the starting sites failed: ' +
      JSON.stringify(push.errors || failed),
  );
}
output.siteToAddId = siteToAdd.siteId;

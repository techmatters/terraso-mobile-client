// Helpers for the other starting-data scripts, saved in output.startingDataLib. Maestro scripts can't import each other, but functions saved on output stay callable from later scripts in the same flow, so sign-in-as-test-user.yaml runs this one first.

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

// Calls the GraphQL API as the test user and returns the response's data; `what` names what's being created, for error messages.
const graphql = (what, query, variables) => {
  const failure = 'Creating the starting ' + what + ' failed';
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
    throw new Error(failure + ": can't reach the backend at TERRASO_BACKEND.");
  }
  // Checked before parsing, since an error page isn't JSON.
  if (response.status !== 200) {
    throw new Error(failure + ' with HTTP ' + response.status + '.');
  }
  const result = json(response.body);
  if (result.errors) {
    throw new Error(failure + ': ' + JSON.stringify(result.errors));
  }
  return result.data;
};

// A new private site for pushSites, with a fresh ID; `fields` adds to or overrides its fields, e.g. projectId.
const site = (name, latitude, longitude, fields) =>
  Object.assign(
    {
      siteId: uuid(),
      isNew: true,
      name,
      latitude,
      longitude,
      privacy: 'PRIVATE',
      newNotes: [],
      updatedNotes: [],
      deletedNoteIds: [],
    },
    fields,
  );

// Creates the sites through pushUserData, the same mutation the app syncs new sites with.
const pushSites = sites => {
  const push = graphql('sites', PUSH_SITES, {
    input: {siteEntries: sites},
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
};

output.startingDataLib = {graphql, site, pushSites};

// Asks the backend for a new, empty user for this test, and saves its email and tokens in output.testUser. Maestro runs this on the computer, not the device, so it reaches the backend at TERRASO_BACKEND. See e2e/README.md, "Set up sign-in".
const backend =
  typeof MAESTRO_E2E_BACKEND_URL !== 'undefined' ? MAESTRO_E2E_BACKEND_URL : '';
const secret =
  typeof MAESTRO_E2E_FACTORY_SECRET !== 'undefined'
    ? MAESTRO_E2E_FACTORY_SECRET
    : '';
if (!backend || !secret) {
  throw new Error(
    'TERRASO_BACKEND and E2E_FACTORY_SECRET must be set in ~/secrets/terraso-mobile-client/.env, and flows run with npm run e2e. See e2e/README.md.',
  );
}

// Becomes the user's last name, so Django admin shows which test made each user.
const label =
  typeof MAESTRO_FILENAME !== 'undefined' && MAESTRO_FILENAME
    ? MAESTRO_FILENAME
    : 'maestro';

let response;
try {
  response = http.post(backend + '/e2e/users', {
    headers: {'Content-Type': 'application/json', 'X-E2E-Secret': secret},
    body: JSON.stringify({label: label}),
  });
} catch {
  // The error itself would include the backend's address, which comes from the secrets file.
  throw new Error(
    "Can't reach the backend at TERRASO_BACKEND. Is it running, and reachable from this computer at that address?",
  );
}

if (response.status === 404) {
  throw new Error(
    "The backend at TERRASO_BACKEND doesn't offer test users. It needs ENV=development and E2E_FACTORY_SECRET set, then a restart. See e2e/README.md.",
  );
}
if (response.status === 403) {
  throw new Error(
    "The backend rejected E2E_FACTORY_SECRET: it doesn't match the backend's. See e2e/README.md.",
  );
}
if (response.status !== 201) {
  // Shortened: if TERRASO_BACKEND points at something other than the backend, the body can be a whole web page.
  throw new Error(
    'Creating a test user failed with HTTP ' +
      response.status +
      ': ' +
      String(response.body).slice(0, 200),
  );
}

const user = json(response.body);
output.testUser = {
  email: user.email,
  accessToken: user.access_token,
  refreshToken: user.refresh_token,
};
console.log('Created test user ' + user.email);

// Creates the starting data named STARTING_DATA for the test user. All data sets live in this one file because Maestro needs every script's path when it reads a flow, so sign-in-as-test-user.yaml can't pick a file by name. See e2e/README.md, "Adding starting data".
const {graphql, site, pushSites} = output.startingDataLib;

// Away from the location start-fresh.yaml sets, so the sites don't crowd the map where flows tap.
const NAIROBI = {latitude: -1.28, longitude: 36.8};

const ADD_PROJECT = `
  mutation AddProject($input: ProjectAddMutationInput!) {
    addProject(input: $input) {
      errors
      project { id }
    }
  }`;

const DATA_SETS = {
  // One site outside any project, since a depth added to a site outside a project starts with every soil input turned on.
  'one-site': () => {
    pushSites([site('E2E soil site', NAIROBI.latitude, NAIROBI.longitude)]);
  },

  // "E2E site to add", for add-and-delete-project.yaml to move into a project it creates, and "E2E other site", which stays out; both outside any project. Sets output.siteToAddId, since the move screen's checkboxes are identified by site ID.
  'two-sites': () => {
    const siteToAdd = site(
      'E2E site to add',
      NAIROBI.latitude,
      NAIROBI.longitude,
    );
    pushSites([
      siteToAdd,
      site('E2E other site', NAIROBI.latitude + 0.01, NAIROBI.longitude),
    ]);
    output.siteToAddId = siteToAdd.siteId;
  },

  // Enough sites that the sites list has to scroll.
  'ten-sites': () => {
    const SITES_PER_ROW = 5;
    const SPACING = 0.01;
    const sites = [];
    for (let i = 0; i < 10; i++) {
      sites.push(
        site(
          'E2E site ' + String(i + 1).padStart(2, '0'),
          NAIROBI.latitude + Math.floor(i / SITES_PER_ROW) * SPACING,
          NAIROBI.longitude + (i % SITES_PER_ROW) * SPACING,
        ),
      );
    }
    pushSites(sites);
  },

  // A project, "E2E project", holding one site, "E2E project site", plus one site outside any project, "E2E site".
  'project-and-sites': () => {
    // Same fields the app's create-project form sends.
    const added = graphql('project', ADD_PROJECT, {
      input: {name: 'E2E project', description: '', privacy: 'PRIVATE'},
    }).addProject;
    if (added.errors || !added.project) {
      throw new Error(
        'Creating the starting project failed: ' + JSON.stringify(added.errors),
      );
    }
    pushSites([
      site('E2E project site', NAIROBI.latitude, NAIROBI.longitude, {
        projectId: added.project.id,
      }),
      site('E2E site', NAIROBI.latitude + 0.01, NAIROBI.longitude),
    ]);
  },

  // Three sites whose order differs for every sort option, so a flow can tell each sort apart by the first two sites alone: by name Alpha, Bravo, Charlie; by distance from ORIGIN (nearest first) Bravo, Charlie, Alpha; by last modified (oldest first) Charlie, Alpha, Bravo. Distance sorting needs the device's location at ORIGIN; sort-sites.yaml sets it, so keep the two in step.
  'sort-sites': () => {
    // Near Quito, away from the location start-fresh.yaml sets and from the other data sets' sites.
    const ORIGIN = {latitude: -0.2, longitude: -78.5};
    // About 1.1 km of latitude.
    const STEP = 0.01;
    // Pushed one at a time, in this order, so each gets a later updatedAt than the one before.
    const SITES = [
      {name: 'E2E sort Charlie', steps: 2},
      {name: 'E2E sort Alpha', steps: 3},
      {name: 'E2E sort Bravo', steps: 1},
    ];
    for (const {name, steps} of SITES) {
      pushSites([
        site(name, ORIGIN.latitude + steps * STEP, ORIGIN.longitude, {
          // Without one, the app looks up each site's elevation after its first sync and pushes it, which bumps the sites' updatedAt in whatever order the lookups finish.
          elevation: 2800,
        }),
      ]);
    }
  },
};

if (!Object.prototype.hasOwnProperty.call(DATA_SETS, STARTING_DATA)) {
  throw new Error(
    'No starting data named "' +
      STARTING_DATA +
      '". Add it to DATA_SETS in e2e/starting-data/data-sets.js.',
  );
}
// Goes to the run's maestro.log, since the step log only names this file, not which data set ran.
console.log('Creating starting data: ' + STARTING_DATA);
DATA_SETS[STARTING_DATA]();

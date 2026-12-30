// Gives the test user three sites whose order differs for every sort option, so a flow can tell each sort apart by the first two sites alone: by name Alpha, Bravo, Charlie; by distance from ORIGIN (nearest first) Bravo, Charlie, Alpha; by last modified (oldest first) Charlie, Alpha, Bravo. Distance sorting needs the device's location at ORIGIN; sort-sites.yaml sets it, so keep the two in step.
const {site, pushSites} = output.startingDataLib;

// Near Quito, away from the location start-fresh.yaml sets and from the other starting data's sites.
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

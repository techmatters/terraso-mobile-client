// Gives the test user two sites outside any project: "E2E site to add", for add-and-delete-project.yaml to move into a project it creates, and "E2E other site", which stays out. Sets output.siteToAddId, since the move screen's checkboxes are identified by site ID.
const {site, pushSites} = output.startingDataLib;

// In Nairobi, away from the location start-fresh.yaml sets, so the sites don't crowd the map where flows tap.
const ORIGIN = {latitude: -1.28, longitude: 36.8};

const siteToAdd = site('E2E site to add', ORIGIN.latitude, ORIGIN.longitude);
pushSites([
  siteToAdd,
  site('E2E other site', ORIGIN.latitude + 0.01, ORIGIN.longitude),
]);
output.siteToAddId = siteToAdd.siteId;

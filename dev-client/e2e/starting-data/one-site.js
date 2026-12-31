// Gives the test user one site outside any project, "E2E soil site", since a depth added to a site outside a project starts with every soil input turned on.
const {site, pushSites} = output.startingDataLib;

// In Nairobi, away from the location start-fresh.yaml sets, so the site doesn't crowd the map where flows tap.
pushSites([site('E2E soil site', -1.28, 36.8)]);

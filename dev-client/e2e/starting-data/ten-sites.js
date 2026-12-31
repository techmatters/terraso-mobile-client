// Gives the test user 10 sites, enough that the sites list has to scroll.
const {site, pushSites} = output.startingDataLib;

const SITE_COUNT = 10;
const SITES_PER_ROW = 5;
// In Nairobi, away from the location start-fresh.yaml sets, so the sites don't crowd the map where flows tap.
const ORIGIN = {latitude: -1.28, longitude: 36.8};
const SPACING = 0.01;

const sites = [];
for (let i = 0; i < SITE_COUNT; i++) {
  const row = Math.floor(i / SITES_PER_ROW);
  const column = i % SITES_PER_ROW;
  sites.push(
    site(
      'E2E site ' + String(i + 1).padStart(2, '0'),
      ORIGIN.latitude + row * SPACING,
      ORIGIN.longitude + column * SPACING,
    ),
  );
}
pushSites(sites);

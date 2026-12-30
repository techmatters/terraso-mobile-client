// Gives the test user a project, "E2E project", holding one site, "E2E project site", plus one site outside any project, "E2E site".
const {graphql, site, pushSites} = output.startingDataLib;

// In Nairobi, away from the location start-fresh.yaml sets, so the sites don't crowd the map where flows tap.
const ORIGIN = {latitude: -1.28, longitude: 36.8};

const ADD_PROJECT = `
  mutation AddProject($input: ProjectAddMutationInput!) {
    addProject(input: $input) {
      errors
      project { id }
    }
  }`;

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
  site('E2E project site', ORIGIN.latitude, ORIGIN.longitude, {
    projectId: added.project.id,
  }),
  site('E2E site', ORIGIN.latitude + 0.01, ORIGIN.longitude),
]);

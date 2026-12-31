module.exports = {
  root: true,
  extends: ['@react-native', 'prettier'],
  ignorePatterns: ['scripts/'],
  rules: {
    'react/jsx-uses-react': 'off',
    'react/react-in-jsx-scope': 'off',
    'react/jsx-curly-brace-presence': 'error',
    'react/no-unstable-nested-components': [
      'error',
      {
        allowAsProps: true,
      },
    ],
    'no-restricted-imports': 'off',
    '@typescript-eslint/no-restricted-imports': [
      'error',
      {
        paths: [
          {
            name: 'native-base',
            importNames: [
              'Box',
              'Column',
              'Row',
              'Row',
              'Column',
              'View',
              'Badge',
              'Text',
              'Heading',
            ],
          },
        ],
        patterns: ['./*', '../*'],
      },
    ],
  },
  overrides: [
    {
      // Maestro runs these on the computer during E2E flows, and provides these globals (plus MAESTRO_-prefixed env vars, checked with typeof).
      files: ['e2e/**/*.js'],
      globals: {
        http: 'readonly',
        json: 'readonly',
        output: 'writable',
        MAESTRO_E2E_BACKEND_URL: 'readonly',
        MAESTRO_E2E_FACTORY_SECRET: 'readonly',
        MAESTRO_FILENAME: 'readonly',
        // A flow env var, which sign-in-as-test-user.yaml only runs data-sets.js with.
        STARTING_DATA: 'readonly',
      },
    },
  ],
};

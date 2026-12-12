/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  transform: {
    '^.+\\.tsx?$': ['@swc/jest', {
      jsc: {
        parser: { syntax: 'typescript' },
        target: 'es2022'
      },
      module: { type: 'commonjs' }
    }]
  },
  setupFiles: ['<rootDir>/tests/setup/blockNetwork.ts'],
  testPathIgnorePatterns: [
    "/node_modules/",
    "/dist/"
  ],
  // Test helpers are not application code; keep coverage to src/.
  coveragePathIgnorePatterns: [
    "/node_modules/",
    "/tests/"
  ]
};

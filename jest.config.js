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
  ]
};

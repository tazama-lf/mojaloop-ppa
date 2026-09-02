import type { Config } from '@jest/types';

const config: Config.InitialOptions = {
  bail: 1,
  clearMocks: true,
  collectCoverage: true,
  collectCoverageFrom: ['src/**/*.ts'],
  coverageDirectory: '<rootDir>/coverage/',
  coveragePathIgnorePatterns: [
    '/node_modules/',
    './src/interfaces',
    './src/schemas',
    './__tests__',
    '.mock.ts',
    './src/index.ts',
    './jest.config.ts',
  ],
  coverageProvider: 'babel',
  coverageThreshold: {
    global: {
      branches: 0,
      functions: 95,
      lines: 92,
      statements: 92,
    },
  },
  errorOnDeprecated: false,
  extensionsToTreatAsEsm: ['.ts'],
  notify: false,
  preset: 'ts-jest/presets/default-esm',
  resetMocks: true,
  roots: ['<rootDir>/__tests__/'],
  // Deliberately NOT loading the developer's .env here - every config field
  // has a safe fallback (src/config.ts), so tests must be hermetic against
  // whatever happens to be in a local dev .env (e.g. DOCS_INSECURE_HTTP=true
  // would otherwise crash every test that imports config.ts, since Jest's
  // NODE_ENV is 'test', not 'dev').
  testEnvironment: 'node',
  testMatch: ['**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/'],
  transform: { '^.+\\.ts$': ['ts-jest', { useESM: true }] },
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  verbose: true,
};

export default config;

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
  setupFiles: ['dotenv/config'],
  testEnvironment: 'node',
  testMatch: ['**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/'],
  transform: { '^.+\\.ts$': ['ts-jest', { useESM: true }] },
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  verbose: true,
};

export default config;

import type { Config } from '@jest/types';

const config: Config.InitialOptions = {
  bail: 1,
  clearMocks: true,
  collectCoverage: true,
  collectCoverageFrom: ['src/logic.service.ts'],
  coverageDirectory: '<rootDir>/coverage/',
  coveragePathIgnorePatterns: [
    '/node_modules/',
    './src/interfaces',
    './src/models',
    './__tests__',
    'interfaces',
    '.module.ts',
    '.mock.ts',
    './src/index.ts',
    './router.ts',
    './jest.config.ts',
  ],
  coverageProvider: 'v8',
  coverageThreshold: {
    global: {
      branches: 0,
      functions: 95,
      lines: 92,
      statements: 92,
    },
  },
  errorOnDeprecated: false,
  moduleNameMapper: {
    '^ioredis$': '<rootDir>/__tests__/__mocks__/ioredis.js',
  },
  notify: false,
  preset: 'ts-jest',
  resetMocks: true,
  roots: ['<rootDir>/__tests__/'],
  setupFiles: ['dotenv/config'],
  testEnvironment: 'node',
  testMatch: ['**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/'],
  transform: { '^.+\\.ts$': 'ts-jest' },
  verbose: true,
};

export default config;

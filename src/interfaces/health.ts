export interface ReadinessResult {
  ready: boolean;
  checks: {
    writeAheadStore: boolean;
  };
}

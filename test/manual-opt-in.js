/**
 * Explicit opt-in guard for legacy/manual integration scripts.
 * These scripts may bind fixed ports, mutate test data, or start real runtimes.
 */
export function requireManualTestOptIn(scriptName = 'manual integration test') {
  if (process.env.HOUSE_RUN_MANUAL_TESTS !== '1') {
    throw new Error(
      `Refusing to run ${scriptName} without explicit opt-in. Set HOUSE_RUN_MANUAL_TESTS=1 to proceed.`,
    );
  }
}

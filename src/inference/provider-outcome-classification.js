/**
 * Classify legacy provider uncertainty without treating the schema migration's
 * default dispatch_state="unknown" as proof that every historical turn may
 * still be running.
 *
 * A completed House turn has consumed a provider terminal event. For older
 * turns without request-level journals, preserve uncertainty for interrupted
 * or still-running turns with unknown dispatch state, for explicit dispatch
 * boundary states, or when the turn error records unconfirmed cancellation.
 */
export function isLegacyProviderOutcomeUncertain(turn) {
  if (!turn || turn.status === 'completed') return false;

  const dispatchState = turn.dispatch_state || 'unknown';
  const status = turn.status;
  const error = String(turn.error || '');
  const explicitUncertainty = /backend cancellation could not be confirmed|provider outcome remains uncertain|inference_cancellation_unconfirmed|runtime outcome is uncertain|provider outcome could not be confirmed|cancellation could not be confirmed/i.test(error);
  if (explicitUncertainty) return true;

  if (['dispatching', 'in_flight'].includes(dispatchState)) return true;
  return ['running', 'interrupted'].includes(status) && dispatchState === 'unknown';
}

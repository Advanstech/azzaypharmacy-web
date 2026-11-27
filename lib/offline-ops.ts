export function shouldQueueOfflineMutation(err: unknown): boolean {
  const raw = typeof err === 'string'
    ? err
    : err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String(err.message)
        : String(err ?? '');
  const message = raw.toLowerCase();

  if (!message) return false;

  const looksNetworkish = /networkerror|failed to fetch|fetch failed|timeout|timed out|unreachable|premature|abort|econnrefused|connection reset|connection refused|signal timed out|offline|socket hang up|load failed|service unavailable|bad gateway|gateway timeout|too many requests/.test(message);
  const looksTransientHttp = /\b(?:http(?: error)?\s*|status(?: code)?\s*[:=]?\s*)(?:408|425|429|5\d\d)\b/.test(message);
  const looksAuth = /\b(?:401|403)\b|unauthorized|forbidden|invalid token|bad credentials|token expired/.test(message);
  const looksValidation = /validation failed|bad request|invalid|duplicate|already exists|required|must be|not found|not authorized|conflict/.test(message);

  return (looksNetworkish || looksTransientHttp) && !looksAuth && !looksValidation;
}

// Any signed-in user may drain the shared queue. Attribution is safe because
// the server records each sale against the cashier embedded in the mutation
// variables (requestedUserId), not the syncing session — critical on shared
// terminals where cashier A's offline sales sync while cashier B is signed in.
// Operations the current user's role can't perform fail authorization and stay
// queued (preserved, not killed) until someone with sufficient role syncs.
export function canSyncQueuedOperation(ownerUserId: string | undefined, currentUserId: string | null): boolean {
  return !!ownerUserId && !!currentUserId;
}

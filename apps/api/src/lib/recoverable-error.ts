/**
 * Report a failed best-effort operation without logging credentials, provider
 * payloads, or exception messages. The caller retains the recovery policy.
 */
export function reportRecoverableError(operation: string, error: unknown): void {
  console.warn("[whatfees] recoverable operation failed", {
    operation,
    errorType: error instanceof Error ? error.constructor.name : typeof error
  });
}

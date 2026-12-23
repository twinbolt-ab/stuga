import { t, interpolate } from '@/lib/i18n'

// Codes from HARequestError
const KNOWN_REASONS: Record<string, string> = {
  unauthorized: t.errors.notAdmin,
  not_connected: t.errors.noConnection,
  disconnected: t.errors.noConnection,
}

/** Add Home Assistant's reason to an error message, if the error carries one. */
export function withHAReason(message: string, error: unknown): string {
  if (!(error instanceof Error) || !('code' in error)) return message
  const reason = KNOWN_REASONS[String(error.code)] ?? error.message
  return reason ? interpolate(t.errors.withReason, { message, reason }) : message
}

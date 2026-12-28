/**
 * #1510 Part B — status.mistral.ai's email notifications as a TRIGGER.
 *
 * A notification carries the incident title, the status word and nothing else (no id, components,
 * impact or start time), so nothing from it is stored. Its arrival only sets `MISTRAL_WAKE_KEY` for the
 * `mistral-reader` Worker (#1851).
 *
 * Sender check: the From domain. It is not proof of origin — rootly.com publishes `p=quarantine`,
 * and Email Routing's docs do not say whether that mode is rejected.
 */
export const MISTRAL_WAKE_KEY = 'mistral:wake'
const MISTRAL_WAKE_TTL_S = 60 * 60

/** #2158 — when the `mistral-reader` last read because a mail woke it (ISO string). */
export const MISTRAL_WAKE_READ_KEY = 'mistral:wake-read'
export const MISTRAL_WAKE_READ_TTL_S = 2 * 60 * 60
export const MISTRAL_WAKE_WINDOW_MS = 60 * 60 * 1000

/**
 * #2158 — the new-incident alerts for Mistral that no mail-woken read preceded within
 * `MISTRAL_WAKE_WINDOW_MS`. `wakeReadAt` undefined = the marker could not be read: report nothing.
 */
export function mistralAlertsWithoutWake(
  alerts: { key: string; svcIds?: string[] }[],
  wakeReadAt: string | null | undefined,
  nowMs: number,
): string[] {
  if (wakeReadAt === undefined) return []
  const at = wakeReadAt === null ? NaN : Date.parse(wakeReadAt)
  if (Number.isFinite(at) && nowMs - at <= MISTRAL_WAKE_WINDOW_MS) return []
  return alerts
    .filter((a) => a.key.startsWith('alerted:new:') && (a.svcIds ?? []).includes('mistral'))
    .map((a) => a.key.slice('alerted:new:'.length))
}

const ROOTLY_DOMAIN = 'rootly.com'

/** The address inside `Name <addr>`, or the bare value. Lowercased. */
export function headerAddress(from: string | null): string | null {
  if (!from) return null
  const angled = /<([^<>\s]+@[^<>\s]+)>/.exec(from)
  const addr = (angled ? angled[1] : from).toLowerCase()
  return /^[^@\s]+@[^@\s]+$/.test(addr) ? addr : null
}

export function isMistralRootlyNotification(headers: Headers): boolean {
  const addr = headerAddress(headers.get('from'))
  return addr !== null && addr.slice(addr.lastIndexOf('@') + 1) === ROOTLY_DOMAIN
}

export interface MistralEmailEnv {
  STATUS_CACHE: KVNamespace
  /** Verified Email Routing destination; every mail is forwarded there, matched or not. */
  MISTRAL_EMAIL_FORWARD_TO?: string
}

export async function handleMistralEmail(
  message: ForwardableEmailMessage,
  env: MistralEmailEnv,
  ctx: ExecutionContext,
): Promise<void> {
  if (isMistralRootlyNotification(message.headers)) {
    ctx.waitUntil(env.STATUS_CACHE.put(MISTRAL_WAKE_KEY, '1', { expirationTtl: MISTRAL_WAKE_TTL_S })
      .catch((err) => console.warn('[email] wake flag write failed:', err instanceof Error ? err.message : err)))
  } else {
    console.warn(`[email] not a Mistral Rootly notification — forwarded only (from ${message.from})`)
  }
  if (!env.MISTRAL_EMAIL_FORWARD_TO) {
    console.warn('[email] MISTRAL_EMAIL_FORWARD_TO unset — mail not forwarded')
    return
  }
  try {
    await message.forward(env.MISTRAL_EMAIL_FORWARD_TO)
  } catch (err) {
    console.warn('[email] forward failed:', err instanceof Error ? err.message : err)
  }
}

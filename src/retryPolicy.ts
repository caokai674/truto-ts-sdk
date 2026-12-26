/**
 * When a failed call is sent again.
 *
 * A read is safe to send twice. A write is not: after a 502 or a broken
 * connection nobody knows whether the app made the record, and a second send
 * can make it twice. So a write goes out again only when the answer says it
 * was refused before it did anything (429, 425), or when the caller made a
 * second send safe.
 */

/** The statuses that are sent again when the call may be. */
const RETRY_STATUS_CODES = [408, 409, 425, 429, 502, 503, 504]

/** Refused before the call did anything: safe to send again, also a write. */
const REFUSED_STATUS_CODES = [425, 429]

/**
 * The longest `Retry-After` that is followed, in seconds. With a longer one
 * the error is thrown at once. (A timer over about 24.8 days fires at once.)
 */
const LONGEST_WAIT_AFTER_REFUSAL = 24 * 60 * 60
const LONGEST_WAIT_AFTER_FAILURE = 60

const LONGEST_BACKOFF = 30

/** Unified and Proxy API methods that only read, although they are a POST. */
const READ_METHODS = ['list', 'get', 'download']

export function isReadMethod(method: string): boolean {
  return READ_METHODS.includes(method)
}

/** What a resource knows about its call that the HTTP method does not say. */
export type CallTraits = {
  /** The call only reads, although it is a POST. */
  read?: boolean
  /** Its error never gets the unclear write text: it makes no record. */
  noRecord?: boolean
}

export type RetryRules = {
  read: boolean
  /** The caller said that a second send is safe. */
  safeToRetry: boolean
  /** Truto keeps the call's answer under its `Idempotency-Key`. */
  keyed: boolean
  noRetry: boolean
  statusCodes: number[]
  defaultRetryAfter: number
  maxTries: number
}

/** How one try failed. */
export type Failure = {
  /** Not set when no whole answer came back. */
  status?: number
  retryAfter?: string | null
  /** Truto's answer itself says that the write is unclear. */
  marked?: boolean
  /** Never sent again: it ran past its time limit, or its answer is no JSON. */
  final?: boolean
}

export function retryRules(
  endpoint: string,
  headers: Record<string, string>,
  options: {
    method?: unknown
    safeToRetry?: boolean
    noRetry?: boolean
    retryStatusCodes?: number[]
    defaultRetryAfter?: number
    maxRetries?: number
  },
  traits: CallTraits
): RetryRules {
  const method = String(options.method || 'GET').toUpperCase()
  return {
    read:
      options.safeToRetry ??
      traits.read ??
      ['GET', 'HEAD', 'OPTIONS'].includes(method),
    safeToRetry: options.safeToRetry === true,
    keyed: isKeyed(endpoint, method, headers),
    noRetry: !!options.noRetry,
    statusCodes: [...RETRY_STATUS_CODES, ...(options.retryStatusCodes || [])],
    defaultRetryAfter: options.defaultRetryAfter || 10,
    maxTries: options.maxRetries || 3,
  }
}

/** The calls whose `Idempotency-Key` Truto reads. It ignores one elsewhere. */
function isKeyed(
  endpoint: string,
  method: string,
  headers: Record<string, string>
): boolean {
  const hasKey = Object.entries(headers).some(
    ([name, value]) => name.toLowerCase() === 'idempotency-key' && !!value
  )
  if (!hasKey) return false
  const path = endpoint.replace(/^\/+/, '').split('?')[0]
  return (
    (['POST', 'PATCH'].includes(method) && /^(unified|proxy)\//.test(path)) ||
    (method === 'POST' && path === 'batch-request')
  )
}

/** Whether the failure leaves open what the call did. */
function isUnclear({ status, marked }: Failure): boolean {
  return status === undefined || status === 408 || status >= 500 || !!marked
}

/** Whether the failed try may have made or changed a record. */
export function mayHaveWritten(rules: RetryRules, failure: Failure): boolean {
  return isUnclear(failure) && (!rules.read || !!failure.marked)
}

/**
 * The seconds to wait before the call is sent again after its failed try
 * number `tries`, or null when it is not sent again.
 */
export function secondsUntilRetry(
  rules: RetryRules,
  failure: Failure,
  tries: number
): number | null {
  const { status } = failure
  if (rules.noRetry || failure.final || tries >= rules.maxTries) return null
  if (status !== undefined && !rules.statusCodes.includes(status)) return null

  const unclear = isUnclear(failure)
  if (unclear) {
    const safe =
      rules.safeToRetry || rules.keyed || (rules.read && !failure.marked)
    if (!safe) return null
  }

  const asked = parseRetryAfter(failure.retryAfter)
  if (status !== undefined && REFUSED_STATUS_CODES.includes(status)) {
    const wait = asked ?? rules.defaultRetryAfter
    return wait > LONGEST_WAIT_AFTER_REFUSAL ? null : wait
  }
  if (unclear) {
    if (asked === null) return backoff(tries)
    return asked > LONGEST_WAIT_AFTER_FAILURE ? null : asked
  }
  return 0
}

/** About 1 s, 2 s, 4 s and so on, a little longer at random. */
function backoff(tries: number): number {
  return Math.min(
    LONGEST_BACKOFF,
    2 ** (tries - 1) * (1 + Math.random() * 0.25)
  )
}

/** Seconds from a `Retry-After` of seconds or a date; null when it has none. */
function parseRetryAfter(header: string | null | undefined): number | null {
  const value = header?.trim()
  if (!value) return null
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value)
  const date = Date.parse(value)
  if (Number.isNaN(date)) return null
  return Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

/** Waits, or stops waiting when the caller cancels the call. */
export function wait(seconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, seconds * 1000)
    signal?.addEventListener('abort', done)
  })
}

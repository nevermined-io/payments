/**
 * Express middleware for Nevermined payment protection using the x402 protocol.
 *
 * This middleware provides a simple way to protect Express routes with
 * Nevermined payment verification and settlement.
 *
 * ## x402 HTTP Transport Headers
 *
 * Following the x402 spec (https://github.com/coinbase/x402/blob/main/specs/transports-v2/http.md):
 *
 * - **Client → Server**: `payment-signature` header with base64-encoded token
 * - **Server → Client (402)**: `payment-required` header with base64-encoded PaymentRequired
 * - **Server → Client (success)**: `payment-response` header with settlement receipt
 *
 * @example
 * ```typescript
 * import express from 'express'
 * import { Payments } from '@nevermined-io/payments'
 * import { paymentMiddleware } from '@nevermined-io/payments/express'
 *
 * const app = express()
 * const payments = Payments.getInstance({ nvmApiKey: '...', environment: 'testing' })
 *
 * // Protect routes with payment middleware
 * app.use(paymentMiddleware(payments, {
 *   'POST /ask': { planId: '123', credits: 1 },
 *   'POST /generate': { planId: '123', credits: 5 },
 * }))
 *
 * // Route handlers - no payment logic needed!
 * app.post('/ask', (req, res) => res.json({ answer: '...' }))
 * ```
 *
 * Route keys match case-insensitively, ignore repeated and trailing slashes, and
 * only accept literal or whole `:param` segments. For routes those keys cannot
 * express (wildcards, regex routes, routers mounted on a pattern), protect the route
 * itself with `paywall`, so Express decides which requests must pay:
 *
 * @example Per-route protection
 * ```typescript
 * import { paywall } from '@nevermined-io/payments/express'
 *
 * app.post('/ask', paywall(payments, { planId: '123', credits: 1 }), (req, res) =>
 *   res.json({ answer: '...' }),
 * )
 * ```
 *
 * @example Client usage
 * ```typescript
 * const token = await payments.x402.getX402AccessToken(planId)
 *
 * const response = await fetch('/ask', {
 *   method: 'POST',
 *   headers: {
 *     'Content-Type': 'application/json',
 *     'payment-signature': token.accessToken, // x402 header
 *   },
 *   body: JSON.stringify({ query: 'Hello!' }),
 * })
 * ```
 */

import type { Request, Response, NextFunction } from 'express'
import { METHODS } from 'http'

/**
 * Express middleware function type.
 * Using explicit signature instead of RequestHandler to avoid type resolution issues
 * when SDK's \@types/express version differs from consumer's.
 */
export type ExpressMiddleware = (req: Request, res: Response, next: NextFunction) => void
import type { Payments } from '../../payments.js'
import type { StartAgentRequest, X402SchemeType } from '../../common/types.js'
import {
  buildPaymentRequired,
  resolveNetwork,
  resolveScheme,
  type X402PaymentRequired,
  type VerifyPermissionsResult,
} from '../facilitator-api.js'
import {
  MPP_HEADERS,
  extractCredential,
  mppCredentialId,
  mppResource,
  mppVerb,
  resolveMppOption,
  type MppRouteOption,
} from './mpp-support.js'
import { computeBodyDigest, getRawBody } from './raw-body.js'
import { isAccessTokenAlreadyUsed, X402_TOKEN_ALREADY_USED_CODE } from '../token-version.js'
import {
  MppError,
  MppCredentialRejectedError,
  MppSettlementOutcomeUnknownError,
  isRetryableMppCode,
  type MppSettlementOutcomeUnknown,
} from '../../mpp/errors.js'
import { normalizeCredits } from '../../mpp/mpp-api.js'

/**
 * Configuration for a protected route
 */
export interface RouteConfig {
  /** The Nevermined plan ID that protects this route */
  planId: string
  /** Number of credits to charge for this route (default: 1) */
  credits?: number | ((req: Request, res: Response) => number | Promise<number>)
  /** Optional agent ID */
  agentId?: string
  /** Network identifier (default: auto-derived from scheme) */
  network?: string
  /** x402 scheme override (auto-detected from plan metadata if omitted) */
  scheme?: X402SchemeType
  /** Human-readable description of the protected resource */
  description?: string
  /** Expected response MIME type (e.g., "application/json") */
  mimeType?: string
  /**
   * Accept MPP (Machine Payments Protocol) on this route in addition to x402.
   * Default off. `{ bindBody: true }` additionally binds the challenge to the
   * request body, which requires `captureRawBody` on the body parser.
   */
  mpp?: MppRouteOption
}

/**
 * Route configuration map: "METHOD \/path" -> RouteConfig
 */
export type RouteConfigMap = Record<string, RouteConfig>

/**
 * x402 HTTP Transport header names (v2 spec)
 * @see https://github.com/coinbase/x402/blob/main/specs/transports-v2/http.md
 */
export const X402_HEADERS = {
  /** Client sends payment token in this header */
  PAYMENT_SIGNATURE: 'payment-signature',
  /** Server sends PaymentRequired in this header (base64-encoded) */
  PAYMENT_REQUIRED: 'payment-required',
  /** Server sends settlement receipt in this header (base64-encoded) */
  PAYMENT_RESPONSE: 'payment-response',
} as const

/**
 * Payment context attached to the request after verification.
 * Available as `req.paymentContext` in route handlers.
 */
export interface PaymentContext {
  /** The x402 access token */
  token: string
  /** The payment required object */
  paymentRequired: X402PaymentRequired
  /** Number of credits to settle */
  creditsToSettle: number
  /** Whether verification was successful */
  verified: boolean
  /** Agent request context for observability (from verification response) */
  agentRequest?: StartAgentRequest
  /** Agent request ID for observability tracking */
  agentRequestId?: string
  /** MPP framing details, present only when the route was paid over MPP. */
  mpp?: {
    /** The `Authorization: Payment …` value the buyer presented. */
    credential: string
    resource: string
    httpVerb: string
  }
}

/**
 * Options for the payment middleware
 */
export interface PaymentMiddlewareOptions {
  /**
   * Header name(s) to check for the x402 access token.
   * Default: 'payment-signature' (x402 v2 compliant)
   */
  tokenHeader?: string | string[]
  /**
   * Custom error handler for payment failures.
   *
   * The hook contract depends on the stage and protocol:
   *
   * - **x402 verification**: the hook TAKES OVER the response. It is called instead of the
   *   402 and nothing is written after it, so a handler that writes nothing
   *   leaves the request hanging.
   * - **x402 settlement**: the hook is awaited for definite denials, with a
   *   fallback 402 if it supplies no response or throws. Unknown outcomes are
   *   logged without calling this response-owning hook, so paid output is delivered.
   * - **MPP**: the hook only NOTIFIES. The middleware keeps ownership and
   *   still sends the fresh challenge the documented retry loop needs —
   *   guarded on `res.headersSent`, so a hook that answers the request itself
   *   still wins. It is NOT called for the credential-less opening request of
   *   a payment cycle, which is normal traffic on MPP rather than an error;
   *   it IS called when an `Authorization` header arrived but carried no
   *   `Payment` scheme, which means an intermediary rewrote it.
   *
   * An `async` handler is accepted (the `void` return type does not forbid
   * one) and its rejection is logged rather than left unhandled.
   */
  onPaymentError?: (error: Error, req: Request, res: Response) => void
  /** Hook called before verification */
  onBeforeVerify?: (req: Request, paymentRequired: X402PaymentRequired) => void | Promise<void>
  /**
   * Hook called after successful verification.
   * Use this to access agentRequest for observability configuration.
   */
  onAfterVerify?: (req: Request, verification: VerifyPermissionsResult) => void | Promise<void>
  /** Hook called after successful settlement */
  onAfterSettle?: (req: Request, creditsUsed: number, result: unknown) => void | Promise<void>
}

/**
 * Default header for token extraction (x402 v2 compliant)
 */
const DEFAULT_TOKEN_HEADERS = [X402_HEADERS.PAYMENT_SIGNATURE]

/**
 * Extract the x402 access token from the request headers.
 * Checks multiple headers in priority order.
 */
function extractToken(req: Request, headerNames: string | string[]): string | null {
  const headers = Array.isArray(headerNames) ? headerNames : [headerNames]

  for (const headerName of headers) {
    const header = req.headers[headerName.toLowerCase()]
    if (header && typeof header === 'string') {
      return header
    }
  }

  return null
}

/** A route key, parsed once when the middleware is created. */
interface CompiledRoute {
  key: string
  method: string
  /** Lower-cased literal segments, with {@link PARAM} for a `:param` segment. */
  segments: string[]
  hasParams: boolean
  handler: ExpressMiddleware
}

const ROUTE_KEY = /^([A-Za-z]+) (\/\S*)$/
const PARAM_SEGMENT = /^:[A-Za-z0-9_]+$/
// An allowlist, not a blocklist: Express 4 compiles `$`, `|`, `^` and `\` in a
// path as live regex, and Express 5 treats `\` as an escape, so any character
// outside this set could make Express serve paths the key never matches.
const LITERAL_SEGMENT = /^[\w\-.~%@&=,;]+$/
const PARAM = ':'

/**
 * Split a path into the segments the matcher compares: lower-cased, with empty
 * segments (repeated and trailing slashes) dropped.
 *
 * A request that misses every key reaches its handler unpaid, so the matcher
 * must match at least everything Express's router would send to a protected
 * handler. Express matches case-insensitively and ignores a trailing slash by
 * default, a router mounted at a prefix also swallows an extra slash after it
 * (`/v1//ask` reaches `router.post('/ask')`), and an app or a `Router` can
 * change these settings without this middleware seeing them. Matching broadly
 * is safe: settlement only runs on a delivered 2xx, so a path matched here that
 * Express then does not serve gets a 402 instead of a 404 and nobody is charged.
 */
function pathSegments(path: string): string[] {
  return path.toLowerCase().split('/').filter(Boolean)
}

function unsupportedRouteKey(key: string, reason: string): Error {
  return new Error(
    `paymentMiddleware: unsupported route key "${key}": ${reason}. Keys are "METHOD /path" ` +
      'whose segments are literals or whole ":param" segments. Protect this route with ' +
      'paywall(payments, config) on the route itself instead.',
  )
}

/**
 * Parse every route key, refusing any the matcher cannot match. A key it
 * cannot match would otherwise protect nothing, silently.
 */
function compileRoutes(
  routes: RouteConfigMap,
  toHandler: (config: RouteConfig) => ExpressMiddleware,
): CompiledRoute[] {
  const keysBySignature = new Map<string, string>()
  const compiled = Object.entries(routes).map(([key, config]): CompiledRoute => {
    const parsed = ROUTE_KEY.exec(key)
    if (!parsed) throw unsupportedRouteKey(key, 'expected a method, one space and a path')
    const method = parsed[1].toUpperCase()
    if (!METHODS.includes(method)) {
      throw unsupportedRouteKey(key, `"${parsed[1]}" is not an HTTP method`)
    }
    const segments = pathSegments(parsed[2]).map((segment) => {
      if (PARAM_SEGMENT.test(segment)) return PARAM
      if (!LITERAL_SEGMENT.test(segment)) {
        throw unsupportedRouteKey(key, `segment "${segment}" is not a literal or a whole :param`)
      }
      return segment
    })

    const signature = `${method} ${segments.join('/')}`
    const clash = keysBySignature.get(signature)
    if (clash) {
      throw new Error(
        `paymentMiddleware: route keys "${clash}" and "${key}" match the same requests ` +
          '(paths are compared case-insensitively, ignoring repeated and trailing slashes).',
      )
    }
    keysBySignature.set(signature, key)

    return {
      key,
      method,
      segments,
      hasParams: segments.includes(PARAM),
      handler: toHandler(config),
    }
  })
  // Literal keys win over parameter keys, whatever their declaration order.
  return [...compiled.filter((r) => !r.hasParams), ...compiled.filter((r) => r.hasParams)]
}

function segmentsMatch(route: string[], path: string[]): boolean {
  return (
    route.length === path.length &&
    route.every((segment, i) => segment === path[i] || segment === PARAM)
  )
}

/** Find the protected route a request belongs to, or null when it is unprotected. */
function findRoute(req: Request, compiled: CompiledRoute[]): CompiledRoute | null {
  const method = req.method.toUpperCase()
  // Express runs a GET handler for HEAD when the route has no HEAD handler.
  const methods = method === 'HEAD' ? ['HEAD', 'GET'] : [method]
  const segments = pathSegments(req.path)
  for (const candidate of methods) {
    const route = compiled.find(
      (r) => r.method === candidate && segmentsMatch(r.segments, segments),
    )
    if (route) return route
  }
  return null
}

/**
 * Whether a request carries a body, per RFC 9110 §6.4.1 / what `type-is`'s
 * `hasBody()` encodes: a `Transfer-Encoding` header (chunked, streamed —
 * never carries `Content-Length`), or a non-zero `Content-Length`.
 *
 * `bindBody`'s guard used to check `Content-Length` alone, so a chunked
 * request (no `Content-Length` at all) took neither the "captured" nor the
 * "refuse" branch: the challenge was minted unbound, silently. Both
 * `Content-Length` and `Transfer-Encoding` are the BUYER's choice, so a guard
 * that only recognizes one of the two shapes lets the buyer — not the seller
 * — decide whether the seller's opt-in body binding applies.
 */
function requestHasBody(req: Request): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true
  const contentLength = req.headers['content-length']
  return contentLength !== undefined && contentLength !== '0'
}

/**
 * Arms a probe that answers, at `res.end` time, whether this response is
 * actually being DELIVERED to the buyer.
 *
 * Must be called BEFORE the handler runs — it captures a baseline — and the
 * returned predicate read inside the `res.end` wrapper.
 *
 * Both payment paths in this file bill from that wrapper, and both get this
 * wrong in a different direction if they simply look at the status code or at
 * the socket:
 *
 * - **A status code is not a delivery.** An aborted request still carries
 *   `200`: after a client hangs up, `res.closed` and `res.destroyed` are true,
 *   `res.headersSent` is false, `res.statusCode` is still 200 — and `res.end()`
 *   still runs the wrapper. Billing on the status alone charges for a response
 *   that went into a dead socket.
 * - **A dead socket is not proof of non-delivery.** On a STREAMED response
 *   delivery happens at `res.write()`, while this is read in the `res.end`
 *   wrapper: an SSE or token-streaming endpoint — the shape an agent endpoint
 *   takes — hands the buyer the whole value and only then calls `end()`. A
 *   buyer who reads the payload and hangs up has been served in full.
 *
 * So delivery is: the socket is still alive (we are about to write), OR bytes
 * for THIS response already reached the wire.
 *
 * The DELTA is load-bearing — `socket.bytesWritten` alone is not a usable
 * signal. It is cumulative for the whole connection, so on a keep-alive socket
 * that already carried an earlier response it reads non-zero for a response
 * that has written nothing at all (measured: 249 bytes from the previous
 * request, delta 0 for this one). Keying on the raw value bills undelivered
 * buffered responses on every reused connection.
 *
 * The socket reference is HELD rather than re-read from `res.socket`, which is
 * allowed to be nulled once the response detaches.
 */
function armDeliveryProbe(res: Response): () => boolean {
  const socket = res.socket
  const bytesBeforeHandler = socket?.bytesWritten ?? 0

  return () => {
    const bytesFlushed = (socket?.bytesWritten ?? bytesBeforeHandler) - bytesBeforeHandler
    const alreadyDelivered = res.headersSent && bytesFlushed > 0
    const socketStillAlive = !res.destroyed && !res.closed
    return socketStillAlive || alreadyDelivered
  }
}

/**
 * Helper to send a 402 Payment Required response with proper x402 headers.
 */
function sendPaymentRequired(
  res: Response,
  paymentRequired: X402PaymentRequired,
  message: string,
): void {
  // Base64 encode the PaymentRequired object for the header (per x402 spec)
  const paymentRequiredBase64 = Buffer.from(JSON.stringify(paymentRequired)).toString('base64')

  res.status(402).setHeader(X402_HEADERS.PAYMENT_REQUIRED, paymentRequiredBase64).json({
    error: 'Payment Required',
    message,
  })
}

/**
 * Challenge ids of the credentials currently between "verified" and
 * "settled", shared across every `handleMppRequest` call in this process.
 *
 * Keyed on the id, never on the header bytes: the bytes are buyer-malleable
 * (scheme case, inner whitespace, JSON key order) while the backend collapses
 * every variant onto one burn, so a byte-keyed set is a guard a buyer walks
 * around by flipping one character. See {@link mppCredentialId}.
 *
 * `verifyCredential` burns nothing (its own docstring says so explicitly)
 * and `settleCredential` settling the SAME credential twice burns once —
 * that idempotency is what makes settlement safe to retry, and it is
 * exactly what makes concurrent delivery cheap: N concurrent requests
 * presenting the same credential would each pass verify, each get served,
 * and the N settles would collapse to a single burn. This set closes that
 * window WITHIN one Node process: a second request presenting a credential
 * already in this set is refused rather than served.
 *
 * What this does NOT close: multiple processes or horizontally-scaled
 * instances of this middleware, which do not share this in-memory set and
 * would need a shared store (e.g. Redis) this package does not provide.
 * Deployments that scale this middleware horizontally need an external
 * mitigation for the same race across instances.
 */
const inFlightMppCredentials = new Set<string>()

/** Digest of zero bytes — what a `bindBody` route binds when the request
 *  carries no body, so "no body" is a bound state rather than an unbound
 *  challenge the buyer can attach anything to later. */
const EMPTY_BODY_DIGEST = computeBodyDigest(Buffer.alloc(0))

/**
 * How long a settled credential stays refused. Matches the backend's
 * `MPP_CHALLENGE_TTL_SECONDS` (300): past it the challenge itself is
 * expired, so the credential is refused by the backend anyway and there is
 * nothing left for this set to protect.
 */
const SPENT_CREDENTIAL_TTL_MS = 300_000

/**
 * Challenge ids of the credentials whose settlement has already been started,
 * and the instant each stops being worth remembering. Keyed on the id for the
 * same reason as {@link inFlightMppCredentials}.
 *
 * {@link inFlightMppCredentials} closes only the OVERLAP window — it is
 * released when the response closes. Without this second set, a buyer who
 * simply REPEATS the same credential after the first response finished is
 * served again: `verifyCredential` burns nothing so it verifies clean, and
 * the backend's settle idempotency (the challenge id doubles as the burn
 * key) collapses the second settle onto the first burn instead of
 * rejecting it. The result is pay once, be served for the whole challenge
 * TTL — the backend cannot refuse it, because from its side a replayed
 * settle succeeding IS the idempotency contract working as designed.
 *
 * So single-use is the seller edge's job, and this is where it lives.
 *
 * Same process-local caveat as the in-flight set: this does not span
 * processes or horizontally-scaled instances, which need a shared store
 * this package does not provide.
 */
const spentMppCredentials = new Map<string, number>()

/**
 * Marks a credential spent, and drops the entries that have aged out.
 *
 * Every entry gets the same TTL, so `Map`'s insertion order IS expiry
 * order: the sweep can stop at the first entry still alive instead of
 * walking the whole map on every settlement.
 */
function markCredentialSpent(credentialId: string): void {
  const now = Date.now()
  for (const [spent, expiresAt] of spentMppCredentials) {
    if (expiresAt > now) break
    spentMppCredentials.delete(spent)
  }
  spentMppCredentials.set(credentialId, now + SPENT_CREDENTIAL_TTL_MS)
}

/** Whether this credential has already bought a response. */
function isCredentialSpent(credentialId: string): boolean {
  const expiresAt = spentMppCredentials.get(credentialId)
  if (expiresAt === undefined) return false
  if (expiresAt <= Date.now()) {
    spentMppCredentials.delete(credentialId)
    return false
  }
  return true
}

/**
 * How long a spent x402 access token stays refused.
 *
 * A v3 token has no expiry the seller can read, so this is a memory bound
 * rather than a semantic one: past it the backend still refuses the token with
 * `BCK.X402.0059`, and the only thing lost is this edge's ability to refuse it
 * BEFORE running the handler. An hour is far longer than any plausible replay
 * window and keeps the map small.
 */
const SPENT_X402_TOKEN_TTL_MS = 3_600_000

/**
 * Access tokens whose settlement was refused as already spent
 * (`BCK.X402.0059`), and the instant each stops being worth remembering.
 *
 * Single-use (v3) tokens turn a previously harmless swallow into free service.
 * `verify()` is a dry run the seller may repeat, so the backend deliberately
 * never consults the nonce there — only `settle` spends it. A buyer replaying a
 * spent token therefore verifies clean, the handler runs, and settlement throws
 * afterwards. Under v2 that cost the seller nothing (settle always burned); a
 * v3 replay would be served for free, repeatably, by anyone who has seen one
 * used token.
 *
 * So single-use is the seller edge's job here, exactly as it is for MPP
 * credentials — see {@link spentMppCredentials}, whose shape this mirrors.
 *
 * Same process-local caveat: this does not span processes or horizontally
 * scaled instances, which need a shared store this package does not provide.
 */
const spentX402Tokens = new Map<string, number>()

function markX402TokenSpent(token: string): void {
  const now = Date.now()
  for (const [spent, expiresAt] of spentX402Tokens) {
    if (expiresAt > now) break
    spentX402Tokens.delete(spent)
  }
  spentX402Tokens.set(token, now + SPENT_X402_TOKEN_TTL_MS)
}

/** Whether this access token has already been settled once at this edge. */
function isX402TokenSpent(token: string): boolean {
  const expiresAt = spentX402Tokens.get(token)
  if (expiresAt === undefined) return false
  if (expiresAt <= Date.now()) {
    spentX402Tokens.delete(token)
    return false
  }
  return true
}

/**
 * The MPP request path.
 *
 * Kept whole and separate from the x402 path so that with `mpp` unset nothing
 * here runs and the x402 behaviour is unchanged.
 */
async function handleMppRequest(args: {
  req: Request
  res: Response
  next: NextFunction
  payments: Payments
  routeConfig: RouteConfig
  paymentRequired: X402PaymentRequired
  bindBody: boolean
  hooks: {
    onPaymentError?: PaymentMiddlewareOptions['onPaymentError']
    onBeforeVerify?: PaymentMiddlewareOptions['onBeforeVerify']
    onAfterVerify?: PaymentMiddlewareOptions['onAfterVerify']
    onAfterSettle?: PaymentMiddlewareOptions['onAfterSettle']
  }
}): Promise<void> {
  const { req, res, payments, routeConfig, paymentRequired } = args
  const { planId, credits = 1, agentId, description } = routeConfig
  const resource = mppResource(req)
  const httpVerb = mppVerb(req)
  const { onPaymentError, onBeforeVerify, onAfterVerify, onAfterSettle } = args.hooks

  /**
   * One policy for `onPaymentError` on MPP routes: it NOTIFIES, and this
   * middleware keeps ownership of the response.
   *
   * The x402 branch lets the hook take over the response and returns. MPP
   * cannot copy that: the protocol only lets a buyer make progress if the
   * 402 carries a fresh `WWW-Authenticate` challenge, so a seller who wired
   * the hook for observability would silently strip the one thing the
   * documented retry loop needs — and, in the other direction, an unpaid
   * request sent a challenge but never notified the hook at all, so adding
   * `mpp: true` to a working route quietly stopped those events.
   *
   * The hook may still respond itself; every write on this path is guarded
   * on `res.headersSent`, so it wins if it does. A throwing hook is logged
   * rather than propagated — it must not turn into a buyer-visible 500 on
   * the path whose whole job is to hand back a challenge.
   *
   * The hook is INVOKED SYNCHRONOUSLY and only its result is deferred. The
   * sibling `runAfterSettleHook` wraps its call in `Promise.resolve().then()`,
   * which is right there (nothing downstream depends on when the hook runs)
   * and wrong here: the callers below write the response on the very next
   * synchronous line, so deferring the call would make every `res.headersSent`
   * guard read `false` and the middleware would win the race it is supposed
   * to lose. Calling directly inside `try/catch` keeps that ordering and
   * catches a synchronous throw; the `then` on whatever the hook returns
   * covers the async half — the declared return type is `void`, which happily
   * accepts an `async` function whose rejection would otherwise be unhandled
   * and process-fatal under Node's default.
   */
  const notifyPaymentError = (error: Error): void => {
    if (!onPaymentError) return
    const logHookFailure = (hookError: unknown): void => {
      console.error('MPP onPaymentError hook failed:', hookError)
    }
    try {
      const result = onPaymentError(error, req, res) as unknown
      if (typeof (result as PromiseLike<void> | undefined)?.then === 'function') {
        void Promise.resolve(result as PromiseLike<void>).then(() => undefined, logHookFailure)
      }
    } catch (hookError) {
      logHookFailure(hookError)
    }
  }

  // Credits are sealed into the challenge, so a credits function is evaluated
  // exactly once — here. MPP has no equivalent of the x402 re-evaluation at
  // settle time; the backend settles the amount the challenge carries.
  //
  // Wrapped for the same reason as the three sites below: `credits` is
  // caller-supplied and a throw in it (a DB lookup, a rate-table fetch) would
  // otherwise reject out of handleMppRequest, which is awaited outside any
  // try/catch, land in Express's default error handler, and hand the buyer a
  // 500 with a stack trace and no challenge — while a configured
  // onPaymentError never fired.
  let creditsToCharge: number
  try {
    creditsToCharge = typeof credits === 'function' ? await credits(req, res) : credits
  } catch (creditsError) {
    notifyPaymentError(creditsError as Error)
    console.error('MPP credits evaluation failed:', creditsError)
    if (!res.headersSent) {
      res.status(500).json({
        error: 'Internal Server Error',
        message: 'Unable to determine the price of this resource.',
      })
    }
    return
  }

  // A bound challenge must be minted, verified and settled against the SAME
  // digest. A request with no body binds nothing, which is correct: there
  // are no bytes to bind.
  //
  // The guard is intentionally FAIL CLOSED: `requestHasBody(req)` recognizes
  // both a non-zero Content-Length AND a bare Transfer-Encoding (chunked —
  // the shape a Content-Length-only check let straight through, unbound and
  // silent). Whenever the request has a body and the raw bytes were never
  // captured, we refuse rather than mint an unbound challenge — the buyer
  // must never get to decide whether the seller's bindBody applies.
  let bodyDigest: string | undefined
  let bindBodyRefusal: { status: number; message: string; loud: boolean } | undefined
  if (args.bindBody) {
    const raw = getRawBody(req)
    if (raw === undefined && requestHasBody(req)) {
      const contentType = req.headers['content-type'] ?? ''
      if (contentType.toLowerCase().startsWith('application/json')) {
        // The documented setup is express.json({ verify: captureRawBody }).
        // A JSON body with no captured bytes means that hook was never
        // wired — a seller configuration mistake, not the buyer's fault.
        bindBodyRefusal = {
          status: 500,
          loud: true,
          message:
            'paymentMiddleware: mpp.bindBody requires the raw request body. ' +
            "Mount the parser as express.json({ verify: captureRawBody }) — import { captureRawBody } from '@nevermined-io/payments/express'.",
        }
      } else {
        // captureRawBody only runs for content-types the mounted parser
        // matches. A buyer sending a content-type this route's parser was
        // never wired for is a client-side mismatch, not a server bug.
        bindBodyRefusal = {
          status: 400,
          loud: false,
          message: `paymentMiddleware: this route requires a captured request body, and Content-Type '${contentType || '(none)'}' is not supported here.`,
        }
      }
    } else if (raw) {
      bodyDigest = computeBodyDigest(raw)
    } else {
      // No captured bytes AND no body on the wire. Leaving `bodyDigest`
      // undefined here would mint an UNBOUND challenge on a route the seller
      // marked `bindBody: true`, and the backend's `assertBodyDigestMatches`
      // returns early when the challenge carries no digest — so the buyer
      // could mint with an empty request and then attach any body they liked
      // to the paid retry. That is the same "the buyer decides whether
      // bindBody applies" hole the guard above closes for chunked bodies,
      // one branch over.
      //
      // The digest of zero bytes is a well-defined value, so bind it: a
      // bodyless retry reproduces it and passes, and a retry that grew a
      // body computes a different digest and is refused by the backend
      // (BCK.MPP.0005). `captureRawBody` skipping zero-length buffers is
      // what makes "no body" and "empty body" indistinguishable here, and
      // both bind to the same digest, so the two stay equivalent.
      bodyDigest = EMPTY_BODY_DIGEST
    }
  }
  if (bindBodyRefusal) {
    notifyPaymentError(new Error(bindBodyRefusal.message))
    // Loud in the server-side log either way — a seller can act on both
    // causes — but never as an uncaught throw: that would skip a configured
    // onPaymentError and fall through to Express's default error handler,
    // leaking a stack trace to the client on every request the guard
    // rejects, exactly the failure sendChallenge below guards against too.
    if (bindBodyRefusal.loud) {
      console.error('MPP bindBody misconfiguration:', bindBodyRefusal.message)
    } else {
      console.warn('MPP bindBody could not capture the request body:', bindBodyRefusal.message)
    }
    if (!res.headersSent) {
      res.status(bindBodyRefusal.status).json({
        error: bindBodyRefusal.status >= 500 ? 'Internal Server Error' : 'Bad Request',
        message: bindBodyRefusal.message,
      })
    }
    return
  }

  const sendChallenge = async (message: string, code?: string): Promise<void> => {
    // issueChallenge itself can fail (e.g. MPP is turned off on this
    // environment: BCK.MPP.0002 -> MppNotConfiguredError). This call site is
    // reached from three places — no credential, rejected credential, and the
    // verifyCredential catch block — so a failure here must never propagate
    // out of handleMppRequest: unhandled it would skip a configured
    // onPaymentError and fall through to Express's default error handler,
    // which leaks a stack trace to the client on every unauthenticated
    // request to the route.
    let challenge: string
    try {
      const issued = await payments.mpp.issueChallenge({
        planId,
        // Normalized here (not left to MppAPI.issueChallenge) so the exact
        // wire shape is visible to a mocked payments.mpp in tests, matching
        // the decimal-string contract of IssueMppChallengeParams.credits —
        // and so a NaN/Infinity/non-integer credits function result is
        // rejected before a mocked payments.mpp in a test could hide the
        // defect by never validating it itself.
        credits: normalizeCredits(creditsToCharge),
        ...(agentId && { agentId }),
        resource,
        httpVerb,
        ...(bodyDigest && { digest: bodyDigest }),
        ...(description && { description }),
      })
      challenge = issued.challenge
    } catch (challengeError) {
      notifyPaymentError(challengeError as Error)
      console.error('MPP challenge issuance failed:', challengeError)
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Internal Server Error',
          message: 'Unable to issue an MPP payment challenge. Please try again later.',
        })
      }
      return
    }

    // An onPaymentError that answered the request itself owns it — see
    // notifyPaymentError. Writing the 402 on top would throw
    // ERR_HTTP_HEADERS_SENT out of an async handler.
    if (res.headersSent) return

    const paymentRequiredBase64 = Buffer.from(JSON.stringify(paymentRequired)).toString('base64')
    res
      .status(402)
      .setHeader(MPP_HEADERS.CHALLENGE, challenge)
      // Advertise x402 on the same 402 so an x402 buyer is unaffected.
      .setHeader(X402_HEADERS.PAYMENT_REQUIRED, paymentRequiredBase64)
      // The backend's own BCK.MPP.* code rides along when we have one, so a
      // buyer can tell "this credential was refused" (terminal — paying
      // again with a fresh one is pointless) from "here is a fresh challenge,
      // pay it" (retryable). This echoes a distinction the backend itself
      // already publishes on the wire; it adds no new detail and does not
      // reopen the "one rejection code" forgery-oracle discipline.
      //
      // `retryable` is carried alongside the code as an explicit wire signal
      // rather than leaving every buyer to hardcode which BCK.MPP.* codes are
      // exceptions to "code present means terminal": BCK.MPP.0004 (expired)
      // and BCK.MPP.0005 (body digest mismatch) are both retryable against
      // the fresh challenge on this same 402, while BCK.MPP.0003 (refused)
      // is not.
      .json({
        error: 'Payment Required',
        message,
        ...(code && { code, retryable: isRetryableMppCode(code) }),
      })
  }

  const credential = extractCredential(req)
  if (!credential) {
    // An ABSENT Authorization header is deliberately NOT routed through
    // onPaymentError, unlike the x402 branch which does notify for a missing
    // token.
    //
    // The two protocols make "unpaid" mean different things. An x402 access
    // token is reusable, so a request arriving without one is an anomaly —
    // a misconfigured client — and worth an error event. In MPP the mint /
    // redeem handshake makes the FIRST request of every payment cycle
    // credential-less by design: notifying there would fire onPaymentError on
    // every successful payment, drowning the rejections, expiries and
    // configuration failures the hook exists to surface.
    //
    // A PRESENT Authorization header that yielded no Payment scheme is the
    // opposite case, and extractCredential returns null for both. It means
    // something between the buyer and here rewrote the header — a gateway
    // injecting its own Bearer, a reverse proxy with its own auth — which
    // puts the buyer in a silent infinite loop: mint, pay, present, header
    // rewritten, fresh challenge, repeat. Every iteration costs the seller a
    // real issueChallenge round-trip, the buyer is never served, and the
    // failure is invisible on the only side that can fix it. So notify on
    // exactly that shape and never on the healthy opening request.
    //
    // Every genuine failure below does notify, and the challenge is sent
    // either way — see notifyPaymentError.
    if (req.headers[MPP_HEADERS.CREDENTIAL]) {
      notifyPaymentError(
        new Error(
          'An Authorization header was present but carried no MPP Payment scheme. ' +
            'An intermediary may be rewriting it; the buyer cannot make progress.',
        ),
      )
    }
    await sendChallenge('Payment required. Present the challenge credential in Authorization.')
    return
  }

  // The identity every guard below keys on. NOT the header bytes: those are
  // buyer-malleable — the scheme match is case-insensitive and returns its
  // slice verbatim, and the body is base64url of JSON the buyer assembles —
  // while the backend collapses every variant onto ONE burn, because its own
  // idempotency key is this same decoded id. Keyed on the bytes, single-use
  // and the in-flight guard both cost what a guard costs and guarantee
  // nothing: flip one byte of case and buy the response again.
  //
  // A credential that carries no usable id is refused here rather than
  // forwarded. The backend rejects it anyway, so this only saves the
  // round-trip — and the alternative, falling back to the raw string as a
  // key, is precisely the guard-shaped hole this replaces.
  const credentialId = mppCredentialId(credential)
  if (!credentialId) {
    const undecodable = new MppCredentialRejectedError('Credential rejected')
    notifyPaymentError(undecodable)
    console.error('MPP credential carries no decodable challenge id; refused at the edge')
    await sendChallenge(undecodable.message, undecodable.code)
    return
  }

  // Already bought a response. Checked before verifyCredential so a replay
  // costs no backend round-trip, and answered with a FRESH challenge rather
  // than a bare error so the buyer can make progress by paying again — the
  // same shape every other MPP rejection uses. The code is BCK.MPP.0003
  // (credential rejected, non-retryable): a replay is a client-side bug,
  // and a buyer that blindly retried it would loop.
  //
  // This is an optimisation, not the guard: three awaits follow before the
  // claim is taken, so the authoritative check is the one immediately before
  // the claim below.
  if (isCredentialSpent(credentialId)) {
    await sendChallenge(
      'Credential already used. Each credential buys exactly one response; pay the new challenge.',
      'BCK.MPP.0003',
    )
    return
  }

  let verification: VerifyPermissionsResult
  try {
    // Hook: before verification, mirroring the x402 path (middleware.ts's
    // x402 branch calls it in the same position). Dropped entirely here
    // before this fix: adding mpp: true to a working route silently
    // disabled a documented PaymentMiddlewareOptions hook.
    if (onBeforeVerify) {
      await onBeforeVerify(req, paymentRequired)
    }

    verification = await payments.mpp.verifyCredential({
      credential,
      resource,
      httpVerb,
      ...(bodyDigest && { bodyDigest }),
    })
  } catch (error) {
    notifyPaymentError(error as Error)
    // Every MPP rejection — expired, replayed, refused — is answered with a
    // fresh challenge, so a buyer can always make progress by paying again.
    // The backend's BCK.MPP.* code (when the failure carries one) rides
    // along so the buyer can tell which kind of rejection this was; it is
    // confined to BCK.MPP.* so an unrelated code (network_error, http_500,
    // a backend code from a different namespace) is never forwarded as if
    // it were one of ours.
    const code =
      error instanceof MppError && error.code?.startsWith('BCK.MPP.') ? error.code : undefined
    // Log the full detail — MppAPI.post folds a backend `hint` onto the
    // error's message — for the seller's own diagnostics. The buyer only
    // ever sees a fixed generic message plus the coarse code: forwarding
    // error.message verbatim would re-widen the anti-oracle discipline
    // src/mpp/errors.ts documents, handing a hint the backend deliberately
    // withheld straight back to the caller most likely to probe for it.
    console.error('MPP credential verification failed:', error)
    await sendChallenge('Credential rejected', code)
    return
  }

  if (!verification.isValid) {
    // This IS a credential rejection, even though VerifyPermissionsResult
    // carries no code of its own. The wire contract is positional, not
    // incidental: any 402 answering a request that presented a credential
    // must carry a code, or a buyer cannot tell this fresh-but-otherwise-
    // unmarked challenge apart from "you had not paid yet" and mints a
    // second credential for a rejection that already proved terminal.
    // 'BCK.MPP.0003' is the backend's own generic rejection code — nothing
    // new is invented or published beyond it.
    const rejectionError = new MppCredentialRejectedError(
      verification.invalidReason || 'Credential rejected',
    )
    // A seller who wires onPaymentError is notified of every rejected
    // payment, not just the ones where verifyCredential itself threw — and
    // the hook, being server-side, gets the full invalidReason.
    notifyPaymentError(rejectionError)
    // The BUYER gets the same fixed string the sibling rejection path sends,
    // for the same anti-oracle reason spelled out nineteen lines above:
    // forwarding invalidReason verbatim would hand a hint straight back to
    // the caller most likely to probe for it. Latent today — the backend
    // throws BCK.MPP.0003 with suppressReason rather than returning a soft
    // isValid:false — which is exactly why it must not sit here waiting to
    // un-sanitize itself the moment any backend softens that response.
    console.error(
      'MPP credential rejected:',
      verification.invalidReason ?? 'no invalidReason provided',
    )
    await sendChallenge('Credential rejected', rejectionError.code)
    return
  }

  // onAfterVerify runs OUTSIDE the verify try/catch above: a bug in the
  // seller's OWN hook, after the credential has already been proven valid,
  // must never be misreported as a payment rejection (no re-challenge) and
  // must never leak the hook's own exception text into the buyer-visible
  // 402 body the catch above would otherwise build from it.
  if (onAfterVerify) {
    try {
      await onAfterVerify(req, verification)
    } catch (hookError) {
      notifyPaymentError(hookError as Error)
      console.error('MPP onAfterVerify hook failed:', hookError)
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Internal Server Error',
          message: 'A server-side hook failed after payment verification.',
        })
      }
      return
    }
  }

  // The credential is now verified but not yet settled — exactly the window
  // where an idempotent settle makes concurrent delivery cheap: a second
  // request presenting this SAME credential right now would also pass
  // verify (verifyCredential burns nothing) and also get served, while the
  // two settles collapse into a single burn. Refuse it instead.
  //
  // CHECK AND CLAIM ARE ONE STEP, with no `await` between them — that is the
  // whole point of re-checking `isCredentialSpent` here rather than trusting
  // the early check. Three awaits separate the two (onBeforeVerify,
  // verifyCredential, onAfterVerify), and in that gap a concurrent request A
  // holding the same credential can complete, mark itself spent AND release
  // its in-flight claim on 'close'. B, which passed the early check while A
  // was still unspent, would then find both sets empty and be served: two
  // responses, one burn, from nothing more exotic than ordinary latency skew.
  // The window is widest on the streaming branch, where 'close' fires while
  // the settle is still detached.
  if (isCredentialSpent(credentialId)) {
    // A 402 with a fresh challenge, not the 409 below: this credential is
    // finished, so a conflict code would tell the buyer to retry the one
    // thing that can never work again. BCK.MPP.0003 marks it terminal for
    // THIS credential while the challenge on the same response gives them a
    // way forward.
    await sendChallenge(
      'Credential already used. Each credential buys exactly one response; pay the new challenge.',
      'BCK.MPP.0003',
    )
    return
  }
  if (inFlightMppCredentials.has(credentialId)) {
    const error = new MppCredentialRejectedError(
      'This credential is already being processed by a concurrent request.',
    )
    notifyPaymentError(error)
    if (!res.headersSent) {
      res.status(409).json({ error: 'Conflict', message: error.message })
    }
    return
  }
  inFlightMppCredentials.add(credentialId)
  // Released on 'close', not from inside the settlement promise: 'close'
  // fires whether this request ends in a successful settle, a failed one, a
  // non-2xx handler response that never reaches settlement at all, or the
  // connection simply dropping — the one event that reliably covers every
  // exit from here, so the credential can never be left claimed forever.
  res.on('close', () => {
    inFlightMppCredentials.delete(credentialId)
  })
  // This listener is registered AFTER three awaits (onBeforeVerify,
  // verifyCredential, onAfterVerify). A buyer who disconnected while those
  // were in flight has already made `res` emit 'close' — Node emits it once —
  // so the listener above would never fire and the credential would stay
  // claimed for the lifetime of the process. That is worse than a leak: the
  // credential was never settled, so the buyer still owns an unspent claim,
  // and every legitimate retry with it would 409 forever.
  if (res.closed) {
    inFlightMppCredentials.delete(credentialId)
  }

  const paymentContext: PaymentContext = {
    token: credential,
    paymentRequired,
    creditsToSettle: creditsToCharge,
    verified: true,
    agentRequest: verification.agentRequest,
    agentRequestId: verification.agentRequest?.agentRequestId || verification.agentRequestId,
    mpp: { credential, resource, httpVerb },
  }
  ;(req as Request & { paymentContext?: PaymentContext }).paymentContext = paymentContext

  const originalEnd = res.end.bind(res) as (...a: Parameters<Response['end']>) => Response
  let settlementStarted = false

  // Armed HERE, before next() hands control to the handler — it captures a
  // byte baseline, so it has to run first. See armDeliveryProbe.
  const hasBeenDelivered = armDeliveryProbe(res)

  // A seller's own onAfterSettle can throw, and where that lands differed by
  // branch: on the success path it rejected into the settlement .catch() and
  // was logged as "MPP settlement failed" (blaming the backend for a hook
  // bug), and on the timeout branch — which runs INSIDE that .catch(), with
  // nothing downstream — it escaped as an unhandled rejection, process-fatal
  // under Node's default. Both now log and continue: the settle has already
  // happened either way, and the worst moment to take the process down is
  // the branch where credits may have been burned and the seller most needs
  // the record.
  // `Promise.resolve().then(() => hook(...))` rather than
  // `Promise.resolve(hook(...))`: the latter CALLS the hook before any
  // promise wraps it, so a SYNCHRONOUS throw — the ordinary shape of a hook
  // bug — escapes past the rejection handler below entirely.
  const runAfterSettleHook = (credits: number, settlement: unknown): Promise<void> =>
    Promise.resolve()
      .then(() => onAfterSettle!(req, credits, settlement))
      .then(
        () => undefined,
        (hookError) => {
          console.error('MPP onAfterSettle hook failed:', hookError)
        },
      )

  const runSettlement = (): Promise<void> =>
    payments.mpp
      .settleCredential({
        credential,
        resource,
        httpVerb,
        ...(bodyDigest && { bodyDigest }),
      })
      .then((settlement) => {
        // Never call res.setHeader with an undefined value: MppSettleResult's
        // type says success: true implies a string paymentReceipt, but a
        // real backend response isn't statically checked, so this is
        // defensive too. Distinguishing the three cases matters: a genuine
        // settlement failure, a successful settle that (contrary to the
        // type) carried no receipt, and the normal success-with-receipt
        // path each get their own accurate log — collapsing them all into
        // "MPP settlement failed" pointed an on-call engineer at the wrong
        // system when the burn had actually succeeded.
        if (settlement.success && settlement.paymentReceipt) {
          if (!res.headersSent) {
            // Guarded because this is inside the SUCCESS branch of a call
            // that burns: res.setHeader throws ERR_INVALID_CHAR on a value
            // carrying CR/LF or a non-latin1 character, and an unguarded
            // throw here would fall into the terminal .catch() and log a
            // definitively-burned settlement as "MPP settlement failed",
            // skipping onAfterSettle for credits that are gone. A receipt we
            // cannot attach is a lost header; it is not a lost burn.
            try {
              res.setHeader(MPP_HEADERS.RECEIPT, settlement.paymentReceipt)
            } catch (headerError) {
              console.error(
                '[paymentMiddleware] MPP settlement succeeded but its receipt could not be attached as a header:',
                headerError,
              )
            }
          } else {
            console.warn(
              '[paymentMiddleware] headers already flushed; Payment-Receipt not attached',
            )
          }
        } else if (!settlement.success) {
          console.error(
            'MPP settlement failed:',
            settlement.errorReason ?? 'no errorReason provided',
          )
        } else {
          console.warn('[paymentMiddleware] MPP settlement succeeded but carried no paymentReceipt')
        }

        // The amount actually burned is whatever the challenge sealed on an
        // EARLIER request, reported back on the settlement — not
        // creditsToCharge, which is recomputed on THIS request and can
        // diverge from the minting request when `credits` is a function
        // (evaluated once per request, so at least twice per payment cycle).
        // A FAILED settle burned nothing, so it reports 0 rather than
        // falling back to creditsToCharge — a seller writing usage or
        // revenue records off this argument would otherwise over-report
        // every failed settlement at the full charge.
        //
        // `creditsRedeemed` is a decimal string precisely because the amount
        // can exceed what a JS number represents (see normalizeCredits).
        // `Number()` narrows it for PaymentContext.creditsToSettle and
        // onAfterSettle, which are typed `number` on the shared x402 path;
        // an unparseable value would otherwise hand `NaN` straight to the
        // seller's accounting hook with no signal, so it is treated as
        // "the backend did not report an amount" and logged.
        let creditsSettled: number
        if (!settlement.success) {
          creditsSettled = 0
        } else if (settlement.creditsRedeemed !== undefined) {
          const redeemed = Number(settlement.creditsRedeemed)
          if (Number.isFinite(redeemed)) {
            creditsSettled = redeemed
          } else {
            console.warn(
              `[paymentMiddleware] MPP settlement reported an unusable creditsRedeemed (${String(
                settlement.creditsRedeemed,
              )}); reporting the charged amount instead`,
            )
            creditsSettled = creditsToCharge
          }
        } else {
          // A successful settle that reported no amount at all. Falling back
          // to creditsToCharge is the best available answer — but it is a
          // GUESS, recomputed on this request and free to diverge from what
          // the challenge sealed whenever `credits` is a function, so the
          // seller's revenue record must not be told it is a measurement.
          // The sibling branch above warns for the same uncertainty.
          console.warn(
            '[paymentMiddleware] MPP settlement reported no creditsRedeemed; reporting the charged amount instead',
          )
          creditsSettled = creditsToCharge
        }
        paymentContext.creditsToSettle = creditsSettled

        if (onAfterSettle) {
          return runAfterSettleHook(creditsSettled, settlement)
        }
        return undefined
      })
      .catch((settleError) => {
        if (settleError instanceof MppSettlementOutcomeUnknownError) {
          // Settlement is the one MPP call that burns: this rejection means
          // OUR OWN deadline fired, not that the backend rejected anything —
          // the credits may already be burned even though this request
          // never heard back. Logging it through the same line as a genuine
          // failure would tell an on-call engineer nothing was charged when
          // it may well have been, and skipping onAfterSettle here would
          // make a real burn vanish from the seller's own accounting.
          console.warn(
            'MPP settlement outcome unknown (request timed out before the backend responded; credits may have been burned):',
            settleError.message,
          )
          if (onAfterSettle) {
            const outcome: MppSettlementOutcomeUnknown = {
              outcome: 'unknown',
              reason: settleError.message,
            }
            return runAfterSettleHook(creditsToCharge, outcome)
          }
          return undefined
        }
        // A DEFINITE failure: the resource has been served and the seller has
        // not been paid — the most expensive thing that can happen to them.
        // stdout was previously the only record of it. onPaymentError is
        // documented as the handler for payment failures, so notify through
        // it; this is the one MPP failure site that runs after the response,
        // so the hook cannot answer the request and is purely a signal.
        //
        // creditsToSettle is reset with it. It still held the optimistic
        // creditsToCharge from before the settle, so anything reading
        // paymentContext from res.on('finish') was told the full amount had
        // settled when nothing had — while the resolved-but-failed branch
        // above is scrupulous about reporting 0. The two now agree.
        paymentContext.creditsToSettle = 0
        notifyPaymentError(settleError as Error)
        console.error('MPP settlement failed:', settleError)
      })

  ;(res as unknown as { end: Response['end'] }).end = function (
    this: Response,
    ...endArgs: Parameters<Response['end']>
  ): Response {
    const isSuccess = res.statusCode >= 200 && res.statusCode < 300
    // MPP's stake in this: MppAPI exposes no void, refund or reversal, so a
    // burn for a response nobody received is permanent — and in the other
    // direction a streamed payload the buyer already read must still be paid
    // for, or the credential stays spendable for the rest of the 300s
    // challenge TTL. markdown/mpp-integration.md states the invariant as "a
    // credential is only marked spent when a 2xx is actually delivered for
    // it"; this is where that becomes true, in both directions.
    const isDelivered = hasBeenDelivered()
    if (settlementStarted || !isSuccess || !isDelivered) {
      if (isSuccess && !isDelivered && !settlementStarted) {
        console.warn(
          '[paymentMiddleware] MPP: the buyer disconnected before any of the response reached them; not settling, credential left unspent',
        )
      }
      return originalEnd(...endArgs)
    }
    settlementStarted = true
    // Spent at the moment a response is actually being delivered for this
    // credential, not when its settle resolves. Marking here rather than in
    // the settlement callback is what covers the streaming branch below,
    // where settlement is fired detached and the response closes (releasing
    // the in-flight claim) while the settle is still outstanding — a second
    // request arriving in that window would otherwise be served too, and
    // both settles would collapse onto one burn.
    //
    // Only reached on a 2xx: a non-2xx never settles, so its credential is
    // still unspent and the buyer can legitimately retry with it.
    markCredentialSpent(credentialId)

    if (res.headersSent) {
      void runSettlement()
      return originalEnd(...endArgs)
    }

    runSettlement().finally(() => {
      // The buffered branch holds the response until the settle resolves, and
      // REQUEST_TIMEOUT_MS is 30s — so a buyer whose own deadline is shorter
      // can hang up while the burn is in flight. The gate above cannot catch
      // that one: at the moment we decided to settle, the socket was alive.
      //
      // There is no reversal to call, so the honest handling is to make the
      // loss VISIBLE to the side that can compensate for it rather than let a
      // burn-without-delivery look like an ordinary completed request.
      if (res.destroyed || res.closed) {
        const undelivered = new Error(
          'MPP: the buyer disconnected while settlement was in flight. The credits may have been burned for a response they never received, and MPP has no reversal.',
        )
        console.error(undelivered.message)
        notifyPaymentError(undelivered)
      }
      originalEnd(...endArgs)
    })
    return res
  } as Response['end']

  args.next()
}

/**
 * Create an Express middleware that protects routes with Nevermined payments.
 *
 * @remarks
 * The middleware:
 * 1. Checks if the request matches a protected route
 * 2. Extracts the x402 token from headers
 * 3. Verifies the subscriber has sufficient credits
 * 4. Lets the route handler execute
 * 5. Settles (burns) the credits after successful response
 *
 * Route keys are `"METHOD /path"`, where METHOD is an HTTP method and each path
 * segment is a literal (letters, digits and `-._~%@&=,;`) or a whole `:param`.
 * Paths match case-insensitively and ignore repeated and trailing slashes, and
 * a `GET` key also covers `HEAD`, so every request Express's default routing
 * sends to the handler is checked. A key using any other syntax (`*`, `?`,
 * `(…)`, `{…}`, `$`, `:name.ext`, `ALL`) throws when the middleware is created;
 * protect those routes with {@link paywall} instead. The map is read once, when
 * the middleware is created: keys added to it later are not protected.
 *
 * @param payments - The Payments instance
 * @param routes - Map of routes to protect: \{ "METHOD \/path": \{ planId, credits \} \}
 * @param options - Optional middleware configuration
 * @returns Express middleware function
 * @throws Error if a route key uses unsupported syntax or two keys match the same requests
 *
 * @example
 * ```typescript
 * app.use(paymentMiddleware(payments, {
 *   'POST /ask': { planId: PLAN_ID, credits: 1 },
 *   'POST /generate': { planId: PLAN_ID, credits: 5 },
 *   'GET /status/:id': { planId: PLAN_ID, credits: 0 }, // Free but requires auth
 * }))
 * ```
 */
export function paymentMiddleware(
  payments: Payments,
  routes: RouteConfigMap,
  options: PaymentMiddlewareOptions = {},
): ExpressMiddleware {
  const compiled = compileRoutes(routes, (config) => paywall(payments, config, options))
  return (req: Request, res: Response, next: NextFunction): void => {
    const route = findRoute(req, compiled)
    if (!route) {
      // Route not protected - pass through
      next()
      return
    }
    route.handler(req, res, next)
  }
}

/**
 * Protect a single Express route with Nevermined payments.
 *
 * @remarks
 * Mount it on the route itself, in front of the handler. Express decides which
 * requests reach the route, so the payment check covers exactly the requests
 * the handler serves, whatever the app's or router's routing settings
 * (`case sensitive routing`, `strict routing`, mount paths, regex routes,
 * wildcards). Prefer it over the {@link paymentMiddleware} route map for any
 * route the map's key syntax cannot express.
 *
 * Runs the same verification and settlement flow as `paymentMiddleware`:
 * verify before the handler, settle after a delivered 2xx response, and
 * expose `req.paymentContext` to the handler.
 *
 * @param payments - The Payments instance
 * @param routeConfig - The plan and credits that protect this route
 * @param options - Optional middleware configuration
 * @returns Express middleware function
 *
 * @example
 * ```typescript
 * import { paywall } from '@nevermined-io/payments/express'
 *
 * app.post('/ask', paywall(payments, { planId: PLAN_ID, credits: 1 }), (req, res) => {
 *   res.json({ answer: '...' })
 * })
 * ```
 */
export function paywall(
  payments: Payments,
  routeConfig: RouteConfig,
  options: PaymentMiddlewareOptions = {},
): ExpressMiddleware {
  const {
    tokenHeader = DEFAULT_TOKEN_HEADERS,
    onPaymentError,
    onBeforeVerify,
    onAfterVerify,
    onAfterSettle,
  } = options

  return (req: Request, res: Response, next: NextFunction): void => {
    // Wrap async logic to handle promises properly
    const handleRequest = async (): Promise<void> => {
      const {
        planId,
        credits = 1,
        agentId,
        network,
        scheme: explicitScheme,
        description,
        mimeType,
      } = routeConfig

      // Resolve scheme and network from plan metadata (cached) or explicit overrides
      const scheme = await resolveScheme(payments, planId, explicitScheme)
      const resolvedNetwork = await resolveNetwork(payments, planId, network)

      // Build payment required object (needed for both error responses and verification)
      const paymentRequired = buildPaymentRequired(planId, {
        endpoint: req.originalUrl || req.url,
        agentId,
        httpVerb: req.method,
        network: resolvedNetwork,
        description,
        mimeType,
        scheme,
        environment: payments.getEnvironmentName(),
      })

      // Extract token from headers (x402 v2: payment-signature)
      const token = extractToken(req, tokenHeader)

      const mppOption = resolveMppOption(routeConfig.mpp)
      // The 402 an MPP-enabled route sends advertises both a WWW-Authenticate
      // challenge and the x402 payment-required header, so both protocols
      // must be payable, not just the one that minted the 402. An MPP
      // credential always takes the MPP path; with no MPP credential but a
      // valid x402 token present, fall through to the existing x402 flow
      // below unchanged. With neither present, handleMppRequest still runs so
      // the 402 keeps advertising both.
      if (mppOption.enabled && (extractCredential(req) || !token)) {
        await handleMppRequest({
          req,
          res,
          next,
          payments,
          routeConfig,
          paymentRequired,
          bindBody: mppOption.bindBody,
          hooks: { onPaymentError, onBeforeVerify, onAfterVerify, onAfterSettle },
        })
        return
      }
      if (!token) {
        const error = new Error('Payment required: missing x402 access token')
        if (onPaymentError) {
          onPaymentError(error, req, res)
          return
        }
        sendPaymentRequired(
          res,
          paymentRequired,
          `Missing x402 payment token. Send token in ${X402_HEADERS.PAYMENT_SIGNATURE} header.`,
        )
        return
      }

      // A token this edge already settled once is refused here, before the
      // handler runs. `verify` cannot catch it — the backend never consults the
      // nonce there — so without this the buyer is served and settlement fails
      // afterwards, which for a single-use token means free service.
      if (isX402TokenSpent(token)) {
        const error = new Error('Payment required: this x402 access token was already used')
        if (onPaymentError) {
          onPaymentError(error, req, res)
          return
        }
        sendPaymentRequired(
          res,
          paymentRequired,
          'This x402 access token was already used. Single-use (v3) tokens are consumed by their ' +
            'first settlement — mint a new token for this request.',
        )
        return
      }

      // Calculate credits to verify
      const creditsToVerify = typeof credits === 'function' ? await credits(req, res) : credits

      try {
        // Hook: before verification
        if (onBeforeVerify) {
          await onBeforeVerify(req, paymentRequired)
        }

        // Verify permissions
        const verification = await payments.facilitator.verifyPermissions({
          paymentRequired,
          x402AccessToken: token,
          maxAmount: BigInt(creditsToVerify),
        })

        if (!verification.isValid) {
          const error = new Error(verification.invalidReason || 'Payment verification failed')
          if (onPaymentError) {
            onPaymentError(error, req, res)
            return
          }
          sendPaymentRequired(
            res,
            paymentRequired,
            verification.invalidReason || 'Insufficient credits or invalid token',
          )
          return
        }

        // Hook: after verification (use for observability setup)
        if (onAfterVerify) {
          await onAfterVerify(req, verification)
        }

        // Store payment context for settlement and route handler access
        const paymentContext: PaymentContext = {
          token,
          paymentRequired,
          creditsToSettle: creditsToVerify,
          verified: true,
          agentRequest: verification.agentRequest,
          agentRequestId: verification.agentRequest?.agentRequestId || verification.agentRequestId,
        }

        // Attach to request for potential use by route handler
        ;(req as Request & { paymentContext?: PaymentContext }).paymentContext = paymentContext

        // Wrap res.end so settlement runs no matter how the handler responds
        // (res.json, res.send, res.sendFile, res.end, res.pipe → res.end).
        // Previously only res.json was intercepted, so any other response
        // method would deliver the resource without burning credits and
        // without emitting the payment-response receipt header (#1728).
        const originalEnd = res.end.bind(res) as (...args: Parameters<Response['end']>) => Response
        let settlementStarted = false
        let settlementFailure: unknown = null

        // Settlement hooks handle definite failures, including ones discovered
        // after a stream flushed. A broken observer must not release a buffered body.
        const reportSettlementFailure = async (error: unknown, definite = true): Promise<void> => {
          if (definite) {
            paymentContext.creditsToSettle = 0
            if (!res.headersSent) {
              res.statusCode = 402
              res.removeHeader('ETag')
              res.removeHeader(X402_HEADERS.PAYMENT_RESPONSE)
              res.removeHeader('Content-Length')
              res.removeHeader('Content-Encoding')
              res.removeHeader('Transfer-Encoding')
            }
            console.error('Payment settlement failed:', error)
          } else {
            console.warn('Payment settlement outcome unknown (payment may have completed):', error)
            // Existing hooks own the response and may send a denial. An unknown
            // outcome may already be paid, so preserve the handler's response.
            return
          }
          if (onPaymentError) {
            try {
              await onPaymentError(error as Error, req, res)
            } catch (hookError) {
              console.error('Payment settlement error hook failed:', hookError)
            }
          }
        }

        // Armed before next() for the same reason as the MPP path: it captures
        // a byte baseline. A route declared `{ planId, credits, mpp: true }`
        // advertises BOTH protocols on the same 402, so without this an MPP
        // buyer who disconnects before delivery is correctly not charged while
        // an x402 buyer doing exactly the same thing is — same route, same
        // disconnect, two different answers.
        const hasBeenDelivered = armDeliveryProbe(res)

        const runSettlement = (): Promise<void> => {
          return (
            typeof credits === 'function'
              ? Promise.resolve(credits(req, res))
              : Promise.resolve(creditsToVerify)
          )
            .then((creditsToSettle) => {
              paymentContext.creditsToSettle = creditsToSettle
              return payments.facilitator
                .settlePermissions({
                  paymentRequired,
                  x402AccessToken: token,
                  maxAmount: BigInt(creditsToSettle),
                  agentRequestId: paymentContext.agentRequestId,
                })
                .then((settlement) => {
                  if (settlement.success !== true) {
                    settlementFailure = new Error(
                      settlement.errorReason || 'Payment settlement was not completed',
                    )
                    return reportSettlementFailure(settlementFailure)
                  }
                  // Only attach the receipt header if headers haven't flushed
                  // yet — streaming responses fire writeHead on the first
                  // chunk and may have already sent them by the time we land
                  // here.
                  if (!res.headersSent) {
                    const settlementBase64 = Buffer.from(JSON.stringify(settlement)).toString(
                      'base64',
                    )
                    try {
                      res.setHeader(X402_HEADERS.PAYMENT_RESPONSE, settlementBase64)
                    } catch (receiptError) {
                      console.error(
                        'Payment settled but its receipt header could not be attached:',
                        receiptError,
                      )
                    }
                  } else {
                    console.warn(
                      '[paymentMiddleware] headers already flushed; payment-response receipt not attached',
                    )
                  }
                  if (onAfterSettle) {
                    return Promise.resolve()
                      .then(() => onAfterSettle(req, creditsToSettle, settlement))
                      .then(() => undefined)
                      .catch((hookError) => {
                        console.error(
                          'Payment after-settle hook failed after successful settlement:',
                          hookError,
                        )
                      })
                  }
                  return undefined
                })
            })
            .catch((settleError) => {
              // A settle refused as already-spent is not a transient failure:
              // the token bought a response once and must not buy another.
              // Remember it so the NEXT request is refused before the handler
              // runs, and tell the buffered path below to withhold this body.
              if (isAccessTokenAlreadyUsed(settleError)) {
                markX402TokenSpent(token)
                spentTokenRefusal = settleError
              }
              // Only explicit client refusals establish failure. Timeouts,
              // rate limits, 5xx and errors without a status can follow a charge.
              const status = (settleError as { httpStatus?: number })?.httpStatus
              const refused =
                !!spentTokenRefusal ||
                (typeof status === 'number' &&
                  status >= 400 &&
                  status < 500 &&
                  ![408, 425, 429].includes(status))
              if (refused) settlementFailure = settleError
              return reportSettlementFailure(settleError, refused)
            })
        }

        // Set when settlement was refused because the token had already been
        // spent, so the `end` wrapper can withhold a body that was never paid
        // for. Only reachable on a single-use (v3) token.
        let spentTokenRefusal: unknown = null

        ;(res as unknown as { end: Response['end'] }).end = function (
          this: Response,
          ...args: Parameters<Response['end']>
        ): Response {
          // Only bill on 2xx success. Skipping 3xx avoids charging when the
          // handler redirects (e.g. `res.redirect(...)`), 304 Not Modified,
          // etc. Skipping 4xx/5xx avoids charging when the handler signals
          // failure — including `sendPaymentRequired`'s 402 which lands here.
          const isSuccess = res.statusCode >= 200 && res.statusCode < 300
          // And only when the response is actually reaching the buyer — an
          // aborted request still carries 200 through this wrapper, so the
          // status alone would charge the card for bytes nobody received.
          const isDelivered = hasBeenDelivered()
          if (settlementStarted || !isSuccess || !isDelivered) {
            if (isSuccess && !isDelivered && !settlementStarted) {
              console.warn(
                '[paymentMiddleware] x402: the buyer disconnected before any of the response reached them; not settling',
              )
            }
            return originalEnd(...args)
          }
          settlementStarted = true

          // If the handler streamed before calling end, headers were already
          // flushed. Settle anyway (so we still charge the card) but accept
          // we cannot inject the receipt header.
          if (res.headersSent) {
            void runSettlement()
            return originalEnd(...args)
          }

          // Buffered response path: defer the real `end` until settlement
          // finishes so the receipt header makes it into the same response —
          // and so an explicit settlement denial can withhold the handler body.
          runSettlement().finally(() => {
            // An error hook may already have supplied a custom response.
            if (res.writableEnded) return
            if ((spentTokenRefusal || settlementFailure) && res.headersSent) {
              // Keep its response, but never append the withheld handler body.
              originalEnd('', 'utf8')
              return
            }
            if ((spentTokenRefusal || settlementFailure) && !res.headersSent) {
              // The handler already ran, so the work is done and wasted; what
              // must not happen is delivering it. Replace the body with a
              // safe payment error, retaining the already-used-token remedy.
              const payload = JSON.stringify(
                spentTokenRefusal
                  ? {
                      error:
                        'This x402 access token was already used. Single-use (v3) tokens are consumed ' +
                        'by their first settlement — mint a new token for this request.',
                      code: X402_TOKEN_ALREADY_USED_CODE,
                    }
                  : {
                      error: 'Payment settlement failed',
                      message:
                        'The protected response was withheld because payment could not settle.',
                    },
              )
              res.statusCode = 402
              res.removeHeader('ETag')
              res.removeHeader(X402_HEADERS.PAYMENT_RESPONSE)
              res.removeHeader('Content-Encoding')
              res.removeHeader('Transfer-Encoding')
              res.setHeader('Content-Type', 'application/json')
              res.setHeader('Content-Length', Buffer.byteLength(payload))
              // `originalEnd` is Express's overloaded `end`; the 3-arg form
              // (chunk, encoding, callback) is the one its type accepts here.
              originalEnd(payload, 'utf8')
              return
            }
            originalEnd(...args)
          })
          return res
        } as Response['end']

        // Continue to route handler
        next()
      } catch (error) {
        if (onPaymentError) {
          onPaymentError(error as Error, req, res)
          return
        }
        sendPaymentRequired(
          res,
          paymentRequired,
          error instanceof Error ? error.message : 'Payment verification failed',
        )
      }
    }

    // Execute async handler with error handling
    handleRequest().catch(next)
  }
}

export default paymentMiddleware

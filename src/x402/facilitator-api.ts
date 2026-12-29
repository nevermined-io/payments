/**
 * The FacilitatorAPI class provides methods to verify and settle AI agent permissions using X402 access tokens.
 * This allows AI agents to act as facilitators, verifying and settling credits on behalf of subscribers.
 *
 * @example
 * ```typescript
 * import { Payments, X402PaymentRequired } from '@nevermined-io/payments'
 *
 * // Initialize the Payments instance
 * const payments = Payments.getInstance({
 *   nvmApiKey: 'your-nvm-api-key',
 *   environment: 'sandbox'
 * })
 *
 * // The server's 402 PaymentRequired response
 * const paymentRequired: X402PaymentRequired = buildPaymentRequired('123456789', {
 *   endpoint: '/api/v1/agents/task',
 *   agentId: '987654321',
 *   httpVerb: 'POST'
 * })
 *
 * // Get X402 access token from subscriber (x402 v2: payment-signature header)
 * const x402Token = req.headers['payment-signature'] as string
 *
 * // Verify if subscriber has sufficient permissions/credits
 * const verification = await payments.facilitator.verifyPermissions({
 *   paymentRequired,
 *   x402AccessToken: x402Token,
 *   maxAmount: 2n
 * })
 *
 * if (verification.isValid) {
 *   const settlement = await payments.facilitator.settlePermissions({
 *     paymentRequired,
 *     x402AccessToken: x402Token,
 *     maxAmount: 2n
 *   })
 *
 *   // Read `billingModel` before reading the credit fields: on a pay-as-you-go
 *   // plan there is no balance, so `creditsRedeemed` is always the string "0"
 *   // even on a charge that succeeded. See `SettlePermissionsResult`.
 *   if (settlement.success) {
 *     if (settlement.billingModel === 'pay-as-you-go') {
 *       console.log(`Charged, reference: ${settlement.orderTx || settlement.transaction}`)
 *     } else {
 *       console.log(`Credits redeemed: ${settlement.creditsRedeemed}`)
 *     }
 *   }
 * }
 * ```
 */

import { BasePaymentsAPI, IDEMPOTENCY_KEY_HEADER } from '../api/base-payments.js'
import { API_URL_SETTLE_PERMISSIONS, API_URL_VERIFY_PERMISSIONS } from '../api/nvm-api.js'
import { PaymentsError } from '../common/payments.error.js'
import {
  PaymentOptions,
  StartAgentRequest,
  X402SchemeType,
  getDefaultNetwork,
} from '../common/types.js'
import type { EnvironmentName } from '../environments.js'
import type { Payments } from '../payments.js'
import { X402_TOKEN_ALREADY_USED_CODE } from './token-version.js'

/**
 * x402 Resource information
 */
export interface X402Resource {
  /** The protected resource URL */
  url: string
  /** Human-readable description */
  description?: string
  /** Expected response MIME type (e.g., "application/json") */
  mimeType?: string
}

/**
 * x402 Scheme extra fields for nvm:erc4337
 */
export interface X402SchemeExtra {
  /** Scheme version (e.g., "1") */
  version?: string
  /** Agent identifier */
  agentId?: string
  /** HTTP method for the endpoint */
  httpVerb?: string
}

/**
 * x402 Scheme definition (nvm:erc4337)
 */
export interface X402Scheme {
  /** Payment scheme identifier (e.g., "nvm:erc4337") */
  scheme: string
  /** Blockchain network in CAIP-2 format (e.g., "eip155:84532") */
  network: string
  /** 256-bit plan identifier */
  planId: string
  /** Scheme-specific extra fields */
  extra?: X402SchemeExtra
}

/**
 * x402 PaymentRequired response (402 response from server)
 */
export interface X402PaymentRequired {
  /** x402 protocol version (always 2) */
  x402Version: number
  /** Human-readable error message */
  error?: string
  /** Protected resource information */
  resource: X402Resource
  /** Array of accepted payment schemes */
  accepts: X402Scheme[]
  /** Extensions object (empty object for nvm:erc4337) */
  extensions: Record<string, unknown>
}

/**
 * x402 PaymentAccepted response (accepted payment scheme)
 */
export interface X402PaymentAccepted {
  /** The x402 version */
  x402Version: number
  /** The accepted payment scheme (nvm:erc4337) */
  accepted: X402Scheme
  /** The payload of the payment accepted */
  payload: {
    signature: string
    authorization: {
      from: string
      sessionKeysProvider: string
      sessionKeys: string[]
    }
  }
  extensions: Record<string, unknown>
}

/**
 * Parameters for verifying permissions
 */
export interface VerifyPermissionsParams {
  /** The server's 402 PaymentRequired response */
  paymentRequired: X402PaymentRequired
  /** The X402 access token (base64-encoded) */
  x402AccessToken: string
  /** Maximum credits to verify (optional) */
  maxAmount?: bigint
}

/**
 * x402 Verify Response - per x402 facilitator spec
 * @see https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md
 */
export interface VerifyPermissionsResult {
  /** Whether the payment authorization is valid */
  isValid: boolean
  /** Reason for invalidity (only present if isValid is false) */
  invalidReason?: string
  /** Address of the payer's wallet */
  payer?: string
  /** Network identifier (e.g., 'stripe', 'braintree', 'visa', 'eip155:84532') */
  network?: string
  /** Agent request ID for observability tracking (Nevermined extension) */
  agentRequestId?: string
  /** URL pattern that matched the endpoint (Nevermined extension) */
  urlMatching?: string
  /** Agent request context for observability (Nevermined extension) */
  agentRequest?: StartAgentRequest
}

/**
 * Parameters for settling permissions
 */
export interface SettlePermissionsParams {
  /** The server's 402 PaymentRequired response */
  paymentRequired: X402PaymentRequired
  /** The X402 access token (base64-encoded) */
  x402AccessToken: string
  /** Number of credits to burn (optional) */
  maxAmount?: bigint
  /**
   * Agent request ID for observability tracking. Returned by verifyPermissions. Also makes a card
   * settle safe to retry when there is no `idempotencyKey` and `batch` is not true.
   */
  agentRequestId?: string
  /**
   * Makes a card settle (`nvm:card-delegation`) safe to retry: repeat the call with the same key
   * and the first result comes back, with no second charge. Use a new value (a UUID) for each paid
   * operation, at most 256 characters. Defaults to `agentRequestId` unless `batch` is true.
   */
  idempotencyKey?: string
  /** Whether this is a batch request (multiple LLM calls under one agentRequestId) */
  batch?: boolean
  /** Margin percentage (0-10) for credit calculation. Mutually exclusive with maxAmount when agentRequestId provided. */
  marginPercent?: number
}

/**
 * How the settled request was priced (Nevermined extension).
 *
 * - `credits` — the plan holds a credit balance and this settle redeemed from it.
 * - `pay-as-you-go` — the plan holds no balance; the request is priced individually
 *   and charged directly (a card PSP on fiat rails, an on-chain order on crypto
 *   rails).
 */
export type X402BillingModel = 'credits' | 'pay-as-you-go'

/**
 * x402 Settle Response - per x402 facilitator spec
 * @see https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md
 *
 * ### Deciding whether the buyer was charged
 *
 * `success` alone tells you the settle worked. What to check *in addition*
 * depends on {@link SettlePermissionsResult.billingModel}:
 *
 * - `credits` — `success === true && Number(creditsRedeemed) > 0`.
 * - `pay-as-you-go` — `success === true` plus a non-empty `orderTx` (fiat rails)
 *   or `transaction` (crypto rails). `creditsRedeemed` and `remainingBalance` are
 *   always the string `'0'` on this billing model and carry no information.
 *
 * Do not gate on `creditsRedeemed` without reading `billingModel` first: on a
 * pay-as-you-go plan `creditsRedeemed > 0` can never hold, so a real charge reads
 * as a decline — and retrying a card charge that already succeeded is the one
 * thing to avoid, because repeated attempts feed issuer fraud scoring.
 *
 * Mind the type as well: these fields are **strings**. `'0'` is truthy while
 * `Number('0') > 0` is false, so two plausible-looking checks disagree.
 *
 * If `billingModel` is **absent**, you are talking to a Nevermined API that
 * predates the discriminator: apply the `credits` rule, and never read a missing
 * discriminator as pay-as-you-go.
 *
 * @example
 * ```typescript
 * const settled =
 *   settlement.success &&
 *   (settlement.billingModel === 'pay-as-you-go'
 *     ? Boolean(settlement.orderTx || settlement.transaction)
 *     : Number(settlement.creditsRedeemed ?? '0') > 0)
 * ```
 */
export interface SettlePermissionsResult {
  /** Whether settlement was successful */
  success: boolean
  /** Reason for settlement failure (only present if success is false) */
  errorReason?: string
  /** Address of the payer's wallet */
  payer?: string
  /**
   * Blockchain transaction hash (empty string if settlement failed). On crypto
   * `pay-as-you-go` plans this is also the reference for the per-request charge.
   */
  transaction: string
  /**
   * Network identifier. The discriminator is the rail, not the billing model: for
   * crypto rails (`nvm:erc4337`) it is the CAIP-2 chain id (`eip155:84532`) under
   * both billing models; for fiat card-delegation rails it is the settling payment
   * provider (`stripe`, `braintree`, `visa`), not a CAIP-2 value.
   */
  network: string
  /**
   * Which billing model this settle was priced under (Nevermined extension).
   *
   * Reported whether or not the settle succeeded — so check `success` before
   * treating it as evidence of a charge. It is absent entirely against a
   * Nevermined API that predates the discriminator, which is why it is optional;
   * treat that case as `credits`. Read it before `creditsRedeemed` /
   * `remainingBalance`: see the interface docs above for the per-model criterion.
   */
  billingModel?: X402BillingModel
  /**
   * Number of credits redeemed (Nevermined extension). Always the string `'0'` for
   * `billingModel: 'pay-as-you-go'` plans, which hold no credit balance — including
   * on a settle that charged the buyer successfully.
   */
  creditsRedeemed?: string
  /**
   * Subscriber's remaining credit balance (Nevermined extension). Always the string
   * `'0'` for `billingModel: 'pay-as-you-go'` plans — the per-request charge is
   * referenced by `orderTx` (fiat) or `transaction` (crypto), not here.
   */
  remainingBalance?: string
  /**
   * Reference for the order or per-request charge, if one occurred (Nevermined
   * extension). On fiat `pay-as-you-go` this is the per-request charge — the PSP
   * transaction id (a Stripe PaymentIntent `pi_…`, a Braintree transaction id);
   * crypto `pay-as-you-go` reports its on-chain order in `transaction` instead. On
   * `credits` plans it is set only when the settle had to order credits first
   * (auto top-up). Treat it as an opaque string and disambiguate by prefix if you
   * need to.
   */
  orderTx?: string
}

/**
 * Build an X402PaymentRequired object for verify/settle operations.
 *
 * This helper simplifies the creation of payment requirement objects
 * that are needed for the facilitator API.
 *
 * @param planId - The Nevermined plan identifier (required)
 * @param options - Optional configuration with endpoint, agentId, httpVerb, network, description
 * @returns X402PaymentRequired object ready to use with verifyPermissions/settlePermissions
 *
 * @example
 * ```typescript
 * import { buildPaymentRequired } from '@nevermined-io/payments'
 *
 * const paymentRequired = buildPaymentRequired('123456789', {
 *   endpoint: '/api/v1/agents/task',
 *   agentId: '987654321',
 *   httpVerb: 'POST'
 * })
 *
 * const result = await payments.facilitator.verifyPermissions({
 *   paymentRequired,
 *   x402AccessToken: token,
 *   maxAmount: 2n
 * })
 * ```
 */
export function buildPaymentRequired(
  planId: string,
  options?: {
    endpoint?: string
    agentId?: string
    httpVerb?: string
    network?: string
    description?: string
    mimeType?: string
    scheme?: X402SchemeType
    environment?: EnvironmentName
  },
): X402PaymentRequired {
  const {
    endpoint,
    agentId,
    httpVerb,
    scheme = 'nvm:erc4337',
    network,
    description,
    mimeType,
    environment,
  } = options || {}
  const resolvedNetwork = network ?? getDefaultNetwork(scheme, environment)

  // Build extra fields — always include version for scheme versioning
  const extra: X402SchemeExtra = {
    version: '1',
    ...(agentId && { agentId }),
    ...(httpVerb && { httpVerb }),
  }

  return {
    x402Version: 2,
    resource: {
      url: endpoint || '',
      ...(description && { description }),
      ...(mimeType && { mimeType }),
    },
    accepts: [
      {
        scheme,
        network: resolvedNetwork,
        planId,
        extra,
      },
    ],
    extensions: {},
  }
}

/**
 * Build an X402PaymentRequired object advertising one or more plans.
 *
 * Like {@link buildPaymentRequired} but produces one `accepts[]` entry per plan
 * id, so a payment-required response can advertise every plan that unlocks the
 * resource. For a single plan this is equivalent to {@link buildPaymentRequired}.
 *
 * @param planIds - The Nevermined plan identifiers (falls back to `['']` if empty)
 * @param options - Same options as {@link buildPaymentRequired}
 * @returns X402PaymentRequired object with one accepts entry per plan
 */
export function buildPaymentRequiredForPlans(
  planIds: string[],
  options?: {
    endpoint?: string
    agentId?: string
    httpVerb?: string
    network?: string
    description?: string
    mimeType?: string
    scheme?: X402SchemeType
    environment?: EnvironmentName
  },
): X402PaymentRequired {
  const ids = planIds.length > 0 ? planIds : ['']
  if (ids.length === 1) {
    return buildPaymentRequired(ids[0], options)
  }

  const {
    endpoint,
    agentId,
    httpVerb,
    scheme = 'nvm:erc4337',
    network,
    description,
    mimeType,
    environment,
  } = options || {}
  const resolvedNetwork = network ?? getDefaultNetwork(scheme, environment)

  const extra: X402SchemeExtra = {
    version: '1',
    ...(agentId && { agentId }),
    ...(httpVerb && { httpVerb }),
  }

  return {
    x402Version: 2,
    resource: {
      url: endpoint || '',
      ...(description && { description }),
      ...(mimeType && { mimeType }),
    },
    accepts: ids.map((planId) => ({
      scheme,
      network: resolvedNetwork,
      planId,
      extra,
    })),
    extensions: {},
  }
}

interface CachedPlanMetadata {
  scheme: X402SchemeType
  fiatProvider?: string
  cachedAt: number
}

const CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes
const planMetadataCache = new Map<string, CachedPlanMetadata>()

async function fetchPlanMetadata(
  payments: Payments,
  planId: string,
): Promise<{ scheme: X402SchemeType }> {
  const cached = planMetadataCache.get(planId)
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    return { scheme: cached.scheme }
  }
  try {
    const plan = await payments.plans.getPlan(planId)
    const isCrypto = plan.registry?.price?.isCrypto
    // fiatPaymentProvider is in plan.metadata.plan, not in registry.price
    const fiatProvider = (plan as any).metadata?.plan?.fiatPaymentProvider
    const scheme: X402SchemeType = isCrypto === false ? 'nvm:card-delegation' : 'nvm:erc4337'
    planMetadataCache.set(planId, { scheme, fiatProvider, cachedAt: Date.now() })
    return { scheme }
  } catch {
    return { scheme: 'nvm:erc4337' }
  }
}

/**
 * Resolve the network for a plan from its fiatPaymentProvider metadata.
 * For card-delegation plans, returns the provider ('stripe' or 'braintree').
 * Returns undefined for crypto plans.
 */
export async function resolveNetwork(
  payments: Payments,
  planId: string,
  explicitNetwork?: string,
): Promise<string | undefined> {
  if (explicitNetwork) return explicitNetwork
  await fetchPlanMetadata(payments, planId)
  const cached = planMetadataCache.get(planId)
  return cached?.fiatProvider
}

/**
 * Resolve the x402 scheme for a plan by fetching plan metadata (cached).
 * Used in callsites that don't have a token to extract scheme from
 * (402 responses and token generation).
 *
 * @param payments - The Payments instance for API access
 * @param planId - The plan identifier
 * @param explicitScheme - Optional explicit override; returned immediately if provided
 * @returns The resolved scheme type
 */
export async function resolveScheme(
  payments: Payments,
  planId: string,
  explicitScheme?: X402SchemeType,
): Promise<X402SchemeType> {
  if (explicitScheme) return explicitScheme
  const metadata = await fetchPlanMetadata(payments, planId)
  return metadata.scheme
}

/**
 * The FacilitatorAPI class provides methods to verify and settle AI agent permissions.
 * It enables AI agents to act as facilitators, managing credit verification and settlement
 * for subscribers using X402 access tokens.
 */
export class FacilitatorAPI extends BasePaymentsAPI {
  /**
   * Get a singleton instance of the FacilitatorAPI class.
   *
   * @param options - The options to initialize the payments class
   * @returns The instance of the FacilitatorAPI class
   */
  static getInstance(options: PaymentOptions): FacilitatorAPI {
    return new FacilitatorAPI(options)
  }

  /**
   * Verify if a subscriber has permission to use credits from a payment plan.
   * This method simulates the credit usage without actually burning credits,
   * checking if the subscriber has sufficient balance and permissions.
   *
   * The planId and subscriberAddress are extracted from the x402AccessToken.
   *
   * @param params - Verification parameters (see {@link VerifyPermissionsParams}).
   *   - paymentRequired: x402 PaymentRequired from 402 response (required, for validation)
   *   - x402AccessToken: X402 access token (contains planId, subscriberAddress, agentId)
   *   - maxAmount: maximum credits to verify (optional, bigint)
   * @returns A promise that resolves to a verification result with 'isValid' boolean
   *
   * @throws PaymentsError if verification fails
   */
  async verifyPermissions(params: VerifyPermissionsParams): Promise<VerifyPermissionsResult> {
    const { paymentRequired, x402AccessToken, maxAmount } = params

    const url = new URL(API_URL_VERIFY_PERMISSIONS, this.environment.backend)

    const body: Record<string, unknown> = {
      paymentRequired,
      x402AccessToken,
    }

    if (maxAmount !== undefined) {
      body.maxAmount = maxAmount.toString()
    }

    // Send the NVM API-key auth header (Authorization: Bearer <nvmApiKey>).
    // The backend /verify endpoint runs an OPTIONAL guard that tolerates the
    // header's absence today, so this is non-breaking; it pre-positions for
    // the later strict-guard flip. See nevermined-io/nvm-monorepo#1570.
    const options = this.getBackendHTTPOptions('POST', body)

    try {
      const response = await fetch(url, options)
      if (!response.ok) {
        let errorMessage = 'Permission verification failed'
        let errorCode = `http_${response.status}`
        try {
          const errorData = await response.json()
          if (errorData.message) errorMessage = errorData.message
          if (errorData.code) errorCode = errorData.code
          if (errorData.hint) errorMessage = `${errorMessage} — ${errorData.hint}`
        } catch {
          // Use default error message
        }
        throw PaymentsError.fromBackend(errorMessage, {
          message: errorMessage,
          code: errorCode,
        })
      }
      return await response.json()
    } catch (error) {
      if (error instanceof PaymentsError) {
        throw error
      }
      throw PaymentsError.fromBackend('Network error during permission verification', {
        message: error instanceof Error ? error.message : String(error),
        code: 'network_error',
      })
    }
  }

  /**
   * Settle (burn) credits from a subscriber's payment plan.
   * This method executes the actual credit consumption, burning the specified
   * number of credits from the subscriber's balance. If the subscriber doesn't
   * have enough credits, it will attempt to order more before settling.
   *
   * The planId and subscriberAddress are extracted from the x402AccessToken.
   *
   * @param params - Settlement parameters (see {@link SettlePermissionsParams}).
   *   - paymentRequired: x402 PaymentRequired from 402 response (required, for validation)
   *   - x402AccessToken: X402 access token (contains planId, subscriberAddress, agentId)
   *   - maxAmount: number of credits to burn (optional, bigint)
   *   - agentRequestId: Agent request ID for observability tracking (optional)
   *   - idempotencyKey: Makes a card settle safe to retry (optional)
   *   - batch: Whether this is a batch request (optional)
   *   - marginPercent: Margin percentage for credit calculation (optional)
   * @returns A promise that resolves to a settlement result with transaction details
   *
   * @throws PaymentsError if settlement fails
   */
  async settlePermissions(params: SettlePermissionsParams): Promise<SettlePermissionsResult> {
    const {
      paymentRequired,
      x402AccessToken,
      maxAmount,
      agentRequestId,
      idempotencyKey,
      batch,
      marginPercent,
    } = params

    const url = new URL(API_URL_SETTLE_PERMISSIONS, this.environment.backend)

    const body: Record<string, unknown> = {
      paymentRequired,
      x402AccessToken,
    }

    if (maxAmount !== undefined) {
      body.maxAmount = maxAmount.toString()
    }
    if (agentRequestId !== undefined) {
      body.agentRequestId = agentRequestId
    }
    if (batch !== undefined) {
      body.batch = batch
    }
    if (marginPercent !== undefined) {
      body.marginPercent = marginPercent
    }

    // Send the NVM API-key auth header (Authorization: Bearer <nvmApiKey>).
    // The backend /settle endpoint runs an OPTIONAL guard that tolerates the
    // header's absence today, so this is non-breaking; it pre-positions for
    // the later strict-guard flip. See nevermined-io/nvm-monorepo#1570.
    const options = this.getBackendHTTPOptions(
      'POST',
      body,
      // A quoted string (RFC 9651), so a key holding a comma is not read as two headers.
      idempotencyKey === undefined
        ? undefined
        : { [IDEMPOTENCY_KEY_HEADER]: `"${idempotencyKey.replace(/["\\]/g, '\\$&')}"` },
    )

    try {
      const response = await fetch(url, options)
      if (!response.ok) {
        let errorMessage = 'Permission settlement failed'
        let errorCode = `http_${response.status}`
        try {
          const errorData = await response.json()
          if (errorData.message) errorMessage = errorData.message
          if (errorData.code) errorCode = errorData.code
          if (errorData.hint) errorMessage = `${errorMessage} — ${errorData.hint}`
        } catch {
          // Use default error message
        }
        // A spent single-use (v3) token is not a decline and not a forgery: the
        // token was valid and has already been settled once. Say what to do
        // about it, because the wrong reaction — retrying with the same token —
        // is the one a generic settlement failure invites.
        //
        // This branch covers the THROWN shape, which is the one the backend
        // uses here: `BCK.X402.0059` is catalogued as `httpStatus: 402`, so it
        // arrives as a non-2xx and `isAccessTokenAlreadyUsed` fires on the
        // PaymentsError. Verified end-to-end against staging: a second settle
        // of the same v3 token rejects with that code. Settle can also report
        // failure as 200 + `success: false` (e.g. `errorReason: "Cannot order
        // plan"`), but a spent token is not one of those cases — read
        // `success`/`errorReason` on the returned result for those.
        if (errorCode === X402_TOKEN_ALREADY_USED_CODE) {
          throw PaymentsError.fromBackend(errorMessage, {
            message:
              'this x402 access token was already used. Single-use (v3) tokens are consumed by ' +
              'their first settlement — mint a new token for this request instead of retrying ' +
              'with the same one.',
            code: errorCode,
            httpStatus: response.status,
          })
        }
        throw PaymentsError.fromBackend(errorMessage, {
          message: errorMessage,
          code: errorCode,
          httpStatus: response.status,
        })
      }
      const result = (await response.json()) as SettlePermissionsResult
      // Settlement failure has two shapes. A refused settle (a spent v3 token,
      // a forged one) arrives as a non-2xx and throws above. A settle the
      // backend accepted but could not complete — no credits available and the
      // auto-order reverting, say — arrives as 200 with `success: false` and an
      // `errorReason`, and is returned verbatim because the reason, the billing
      // model and the credit fields are what the caller needs to react.
      //
      // Returned, but not unremarked. Every consumer must check `success`:
      // receiving a result does not establish a completed payment. This
      // warning helps callers that have not yet added that check.
      //
      // `!== true` rather than `=== false`: a 200 whose body has no `success`
      // at all is not a settlement either, and reading an absent field as a
      // success is the failure this warning exists to prevent.
      if (result?.success !== true) {
        // Deliberately claims nothing about what was charged. This layer reads
        // `success` and nothing else — it never inspects `creditsRedeemed` or
        // `orderTx` — and on a card rail an auto-order can have charged the
        // buyer before the burn failed. Saying "no credits were burned" here
        // would invite exactly the retry the SettlePermissionsResult docblock
        // warns against.
        console.warn(
          `[x402] settlePermissions did not settle (${result?.errorReason ?? 'no reason given'}). ` +
            'Do not treat the request as paid. ' +
            `creditsRedeemed=${result?.creditsRedeemed ?? 'unset'}, orderTx=${result?.orderTx ?? 'none'}, ` +
            `billingModel=${result?.billingModel ?? 'unset'} — read those before assuming nothing was charged.`,
        )
      }
      return result
    } catch (error) {
      if (error instanceof PaymentsError) {
        throw error
      }
      throw PaymentsError.fromBackend('Network error during permission settlement', {
        message: error instanceof Error ? error.message : String(error),
        code: 'network_error',
      })
    }
  }
}

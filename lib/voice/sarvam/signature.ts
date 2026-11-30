/**
 * Verifying that a webhook really came from Sarvam.
 *
 * Signed deliveries (those referencing a stored webhook config) carry:
 *
 *   Sarvam-Signature: sha256=<hex>   HMAC-SHA256 of "<timestamp>.<raw body>"
 *   Sarvam-Timestamp: <unix seconds>
 *
 * Two details that are easy to get wrong and both are silent failures:
 *
 *   1. The HMAC is over the RAW request bytes, not over re-serialised JSON. `JSON.stringify(JSON.parse(body))`
 *      changes key order and whitespace, so the signature never matches and every real delivery is
 *      rejected — which looks exactly like a broken integration.
 *   2. The timestamp is part of the signed payload, so it must be checked for freshness separately,
 *      otherwise a captured delivery can be replayed forever.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

/** Deliveries older than this are refused — the replay window Sarvam's docs specify. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export interface SignatureCheck {
  ok: boolean;
  /** Why it failed, in words a human can act on. */
  reason?: string;
  /** True when the request was signed at all (a missing header is a different problem). */
  signed: boolean;
}

/**
 * Verify one delivery.
 *
 * Returns a verdict rather than throwing: the caller decides whether an unsigned request is
 * acceptable (it is, when the deployment uses an inline URL and there is no secret to check).
 */
export function verifySarvamSignature(input: {
  signingSecret: string | null | undefined;
  signatureHeader: string | null | undefined;
  timestampHeader: string | null | undefined;
  rawBody: string;
  nowSeconds?: number;
}): SignatureCheck {
  const secret = String(input.signingSecret || '').trim();
  const signature = String(input.signatureHeader || '').trim();
  const timestamp = String(input.timestampHeader || '').trim();

  if (!signature && !timestamp) return { ok: false, signed: false, reason: 'no signature headers' };
  if (!secret) return { ok: false, signed: true, reason: 'delivery is signed but no signing secret is stored' };
  if (!signature) return { ok: false, signed: true, reason: 'missing Sarvam-Signature' };
  if (!timestamp) return { ok: false, signed: true, reason: 'missing Sarvam-Timestamp' };

  const age = Number(timestamp);
  if (!Number.isFinite(age)) return { ok: false, signed: true, reason: 'Sarvam-Timestamp is not a number' };
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - age) > SIGNATURE_TOLERANCE_SECONDS) {
    return { ok: false, signed: true, reason: `delivery is ${Math.abs(now - age)}s outside the replay window` };
  }

  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(input.rawBody, 'utf8').digest('hex')}`;

  // Constant-time compare, and same-length check first because timingSafeEqual throws on a mismatch.
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return { ok: false, signed: true, reason: 'signature does not match' };
  if (!timingSafeEqual(a, b)) return { ok: false, signed: true, reason: 'signature does not match' };

  return { ok: true, signed: true };
}

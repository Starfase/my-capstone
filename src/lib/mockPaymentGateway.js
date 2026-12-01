// src/lib/mockPaymentGateway.js
//
// Build 4 Step 2 — a stand-in for a card payment provider.
//
// Real payment integration is out of scope for this project: no card number
// ever enters the application. The caller sends one of two artificial tokens
// instead, and the gateway answers success or decline.
//
// This module knows nothing about HTTP, repositories or bookings. It only
// turns a token into a result, so the booking service decides what a decline
// means for the booking.
//
// A token that is not one of the two known values is a VALIDATION error. That
// includes anything that looks like a real card number, so a card number can
// never be "accepted" by accident. The rejected value is never echoed back,
// logged or stored.

import { DomainError, ErrorCode } from "../domain/errors.js";

const CARD_TOKENS = Object.freeze({
  SUCCESS: "tok_success",
  DECLINED: "tok_declined",
});

/**
 * Create a mock payment gateway.
 *
 * @returns {{ charge: (input: { amountCents?: number, cardToken?: string }) => Promise<{ success: boolean }> }}
 */
export function createMockPaymentGateway() {
  return {
    /**
     * Pretend to charge a card.
     *
     * amountCents is part of the interface a real gateway would need, but the
     * mock has nothing to do with it. Only the token decides the result.
     *
     * @param {{ amountCents?: number, cardToken?: string }} [input]
     * @returns {Promise<{ success: boolean }>}
     * @throws {DomainError} VALIDATION when the token is not recognised
     */
    async charge({ amountCents, cardToken } = {}) {
      // amountCents is intentionally unused: see the comment above.
      if (cardToken === CARD_TOKENS.SUCCESS) {
        return { success: true };
      }

      if (cardToken === CARD_TOKENS.DECLINED) {
        return { success: false };
      }

      // The message is fixed on purpose: the attempted token is not repeated,
      // so a card number sent by mistake cannot end up in a response or log.
      throw new DomainError(
        "card token is not recognised; use tok_success or tok_declined",
        ErrorCode.VALIDATION,
      );
    },
  };
}

// Kept apart from the payment code: refunds and reports read these while they load, and they import each other.

/** The Other Income category a tip paid with an invoice is recorded in. */
export const TIPS_CATEGORY = "Tips";

/** The Other Income category card rounding is recorded in (#523). */
export const CARD_ROUNDING_CATEGORY = "Card Rounding";

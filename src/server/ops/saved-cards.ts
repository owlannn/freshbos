/**
 * GET / DELETE /api/clients/:sourceId/saved-card: the client's saved cards and bank accounts for
 * AutoPay (see src/server/payments/saved-cards.ts). `data` is the default one (as before #1252) and
 * `methods` lists them all, the default first. DELETE removes the default one; removing it detaches
 * it from the Stripe customer too.
 *
 * DELETE /api/clients/:sourceId/saved-cards/:methodId removes one saved method, and
 * POST /api/clients/:sourceId/saved-cards/:methodId/default makes it the default (owners and admins).
 *
 * GET / POST /api/invoices/:sourceId/autopay: an invoice's automatic payment (charging, retrying,
 * declined) and Retry payment (owners and admins), see src/server/payments/autobill-retries.ts. It also
 * reports a Charge Card charge of the saved method that's still with Stripe (a bank debit clears in
 * days), so the invoice page shows it while it clears (#363).
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { autobillRetries, clients, invoices } from "../../db/schema";
import { retryAutoBillNow, RetryError } from "../payments/autobill-retries";
import { savedChargesPendingAt } from "../payments/saved-charge-reconcile";
import {
  autoBillStateOf,
  cardChargeStateOf,
  cardLabel,
  clientUsesAutoBill,
  deleteSavedCard,
  getSavedCard,
  getSavedCardById,
  listSavedCards,
  partialRetryAmount,
  savedCardDto,
  savedMethodForInvoice,
  setDefaultSavedCard,
} from "../payments/saved-cards";
import type { SavedCardRow } from "../payments/saved-cards";
import { hasVerifyingSetup } from "../payments/card-setup";
import { detachStripePaymentMethod } from "../stripe";
import { lastCardRequestAt } from "./card-setup";
import { currencyMinor } from "../../shared/money";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { sessionOf } from "./domain-shared";
import { getStripeCheckoutConfig, getStripeConfig, getStripeStatus } from "./public-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const SavedCardInput = z.object({ sourceId: z.string().min(1).max(200) });

function requireClient(ctx: OpContext, sourceId: string) {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
  if (!client) throw new OpError(404, "Client not found");
  // 404, like the other client endpoints, when the client is outside the member's records.
  assertVisible(ctx, "clients", client);
}

export const get = defineOp({
  access: "session",
  input: SavedCardInput,
  run: (ctx, { sourceId }) => {
    requireClient(ctx, sourceId);
    const methods = listSavedCards(ctx.db, sourceId);
    const card = methods.find((m) => m.isDefault) ?? methods[0] ?? null;
    const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
    return {
      ok: true as const,
      /** The default saved method (kept for older callers; see `methods`). */
      data: card ? savedCardDto(card) : null,
      /** Every saved card and bank account, the default first (#1252). */
      methods: methods.map(savedCardDto),
      autoBill: {
        enabled: clientUsesAutoBill(ctx.db, sourceId),
        stripeReady: getStripeStatus(ctx).ready,
      },
      cardRequest: {
        /** When "Request card details" was last emailed to the client. */
        requestedAt: lastCardRequestAt(ctx, sourceId),
        /** The client has an email address to send it to. */
        hasEmail: Boolean(client?.email?.trim()),
        /** A bank account the client added is waiting for Stripe to verify it. */
        verifying: hasVerifyingSetup(ctx.db, sourceId),
      },
    };
  },
});

function requireOwnerOrAdmin(ctx: OpContext, what: string) {
  const role = sessionOf(ctx).member.role;
  if (role !== "owner" && role !== "admin")
    throw new OpError(403, `Only owners and admins can ${what}`);
}

/** Detaches the method in Stripe, then forgets it here (the default moves to the newest other one). */
async function removeMethod(ctx: OpContext, sourceId: string, card: SavedCardRow) {
  const stripe = getStripeConfig(ctx);
  if (stripe) {
    try {
      await detachStripePaymentMethod(stripe, card.paymentMethodId);
    } catch (err) {
      throw new OpError(
        502,
        err instanceof Error ? err.message : "Stripe couldn't remove the card",
      );
    }
  }
  deleteSavedCard(ctx.db, card);
  ctx.services.recordEvent("clients.card_removed", "domain-api", {
    userSourceId: sessionOf(ctx).userSourceId,
    clientSourceId: sourceId,
    card: cardLabel(card),
    stripeDetached: Boolean(stripe),
  });
  return { ok: true as const, methods: listSavedCards(ctx.db, sourceId).map(savedCardDto) };
}

export const remove = defineOp({
  access: "session",
  input: SavedCardInput,
  run: async (ctx, { sourceId }) => {
    // Removing a card can turn off automatic billing for the client: owners and admins only.
    requireOwnerOrAdmin(ctx, "remove a saved card");
    requireClient(ctx, sourceId);
    const card = getSavedCard(ctx.db, sourceId);
    if (!card) throw new OpError(404, "No saved card");
    return removeMethod(ctx, sourceId, card);
  },
});

export const SavedMethodInput = SavedCardInput.extend({
  methodId: z.string().min(1).max(100),
});

/** DELETE /api/clients/:sourceId/saved-cards/:methodId. */
export const removeMethodOp = defineOp({
  access: "session",
  input: SavedMethodInput,
  run: async (ctx, { sourceId, methodId }) => {
    requireOwnerOrAdmin(ctx, "remove a saved card");
    requireClient(ctx, sourceId);
    const card = getSavedCardById(ctx.db, sourceId, methodId);
    if (!card) throw new OpError(404, "No saved card");
    return removeMethod(ctx, sourceId, card);
  },
});

/** POST /api/clients/:sourceId/saved-cards/:methodId/default. */
export const setDefault = defineOp({
  access: "session",
  input: SavedMethodInput,
  run: (ctx, { sourceId, methodId }) => {
    // Which card AutoPay charges is a billing change: owners and admins only.
    requireOwnerOrAdmin(ctx, "change the default saved card");
    requireClient(ctx, sourceId);
    const card = getSavedCardById(ctx.db, sourceId, methodId);
    if (!card) throw new OpError(404, "No saved card");
    setDefaultSavedCard(ctx.db, sourceId, card.id);
    ctx.services.recordEvent("clients.card_default_set", "domain-api", {
      userSourceId: sessionOf(ctx).userSourceId,
      clientSourceId: sourceId,
      card: cardLabel(card),
    });
    return { ok: true as const, methods: listSavedCards(ctx.db, sourceId).map(savedCardDto) };
  },
});

export const InvoiceAutoPayInput = z.object({ sourceId: z.string().min(1).max(200) });

function requireInvoice(ctx: OpContext, sourceId: string) {
  const inv = ctx.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
  if (!inv || (inv.visibilityState ?? 0) === 1) throw new OpError(404, "Invoice not found");
  assertVisible(ctx, "invoices", inv);
  return inv;
}

function autoPayDto(ctx: OpContext, sourceId: string) {
  const inv = requireInvoice(ctx, sourceId);
  const state = autoBillStateOf(inv);
  // Charge Card on the saved method, still with Stripe: shown like AutoPay's charge while it clears.
  const charge = cardChargeStateOf(inv);
  if (charge?.status === "pending" && state?.status !== "pending")
    return {
      kind: "charge" as const,
      status: "pending" as const,
      method: charge.method,
      paymentMethod: charge.card,
      amount: charge.amount,
      message: null,
      attempt: 1,
      retryAt: null,
      at: charge.at,
      canRetry: false,
      savedMethod: null,
      usedDefault: false,
      retryWontCharge: null,
      retryAmount: null,
    };
  if (!state) return null;
  const scheduled = ctx.db
    .select()
    .from(autobillRetries)
    .where(
      and(eq(autobillRetries.invoiceSourceId, sourceId), eq(autobillRetries.status, "scheduled")),
    )
    .get();
  return {
    kind: "autopay" as const,
    status: state.status,
    method: state.method ?? "card",
    paymentMethod: state.card ?? null,
    message: state.message ?? null,
    attempt: state.attempt ?? 1,
    retryAt: state.status === "retrying" ? (scheduled?.dueAt ?? state.retryAt ?? null) : null,
    at: state.at,
    canRetry: state.status === "failed" || state.status === "retrying",
    // What Retry payment charges now: the template's saved card, else the client's default, which
    // may have changed since.
    savedMethod: (() => {
      const { card } = savedMethodForInvoice(ctx.db, inv);
      return card ? cardLabel(card) : null;
    })(),
    /** The template's chosen card was removed, so the client's default was charged (#1252). */
    usedDefault: state.usedDefault === true,
    ...scheduledRetryLimits(ctx, inv, state.status === "retrying" ? scheduled : undefined),
  };
}

/**
 * What the scheduled retry will do (src/server/payments/autobill-retries.ts): nothing, when the
 * invoice was moved to another client (or currency) since the charge was declined, or was paid since
 * (whether or not that payment was refunded); at most the amount declined, less what was paid since,
 * when the invoice now asks for more.
 */
function scheduledRetryLimits(
  ctx: OpContext,
  inv: typeof invoices.$inferSelect,
  scheduled: typeof autobillRetries.$inferSelect | undefined,
): { retryWontCharge: "client" | "currency" | "paid" | null; retryAmount: string | null } {
  if (scheduled?.amountMinor === 0) return { retryWontCharge: "paid", retryAmount: null };
  if (!scheduled?.clientSourceId || !scheduled.currency || scheduled.amountMinor === null)
    return { retryWontCharge: null, retryAmount: null };
  if (scheduled.clientSourceId !== inv.clientSourceId)
    return { retryWontCharge: "client", retryAmount: null };
  const currency = (inv.currencyCode || loadReportBusinessInfo(ctx.db).baseCurrency).toUpperCase();
  if (scheduled.currency.toUpperCase() !== currency)
    return { retryWontCharge: "currency", retryAmount: null };
  const balance = currencyMinor(
    inv.outstanding !== null && inv.outstanding !== "" ? inv.outstanding : (inv.amount ?? 0),
    currency,
  );
  return {
    retryWontCharge: null,
    retryAmount:
      scheduled.amountMinor < balance ? partialRetryAmount(scheduled.amountMinor, currency) : null,
  };
}

export const autoPay = defineOp({
  access: "session",
  input: InvoiceAutoPayInput,
  run: (ctx, { sourceId }) => ({ ok: true as const, data: autoPayDto(ctx, sourceId) }),
});

export const retryAutoPay = defineOp({
  access: "session",
  input: InvoiceAutoPayInput,
  run: async (ctx, { sourceId }) => {
    const role = sessionOf(ctx).member.role;
    if (role !== "owner" && role !== "admin")
      throw new OpError(403, "Only owners and admins can retry a payment");
    requireInvoice(ctx, sourceId);
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) throw new OpError(409, "Stripe isn't set up. Turn it on in Settings → Payments.");
    let outcome;
    try {
      outcome = await retryAutoBillNow(
        { db: ctx.db, sqlite: ctx.sqlite, stripe, recordEvent: ctx.services.recordEvent },
        sourceId,
      );
    } catch (err) {
      if (err instanceof RetryError) throw new OpError(err.status, err.message);
      throw new OpError(
        502,
        err instanceof Error ? err.message : "The payment couldn't be retried",
      );
    }
    // A charge whose answer was lost: the alarm asks Stripe about it (saved-charge-reconcile.ts).
    const reconcileAt = savedChargesPendingAt(ctx.db);
    if (reconcileAt !== null) await ctx.services.scheduleAlarm?.(reconcileAt);
    ctx.services.recordEvent("invoice.autobill_retry_requested", "domain-api", {
      userSourceId: sessionOf(ctx).userSourceId,
      invoiceSourceId: sourceId,
      outcome: outcome.status === "charged" ? outcome.result.status : "skipped",
    });
    if (outcome.status === "skipped") throw new OpError(409, outcome.reason);
    return { ok: true as const, result: outcome.result, data: autoPayDto(ctx, sourceId) };
  },
});

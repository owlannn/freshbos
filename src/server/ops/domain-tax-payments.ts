/**
 * Sales tax payments (/api/tax-payments): record what was paid to, or refunded by, the tax agency.
 * Business logic lives in repositories/tax-payments.ts. Access is the accounting rule in
 * src/shared/api-permissions.ts: Accounting to read, Post Journal Entries to change.
 */
import { z } from "zod";
import { CLIENT_REQUEST_ID_KEY } from "../../shared/record-version";
import {
  createTaxPayment,
  deleteTaxPayment,
  getTaxPayment,
  listTaxPayments,
  updateTaxPayment,
} from "../repositories/tax-payments";
import type { TaxPayment } from "../repositories/tax-payments";
import { inTransaction } from "../repositories/resources";
import { auditSnapshot, recordAudit, recordHistory } from "../audit/record-changes";
import { normalizeRequestId, withMoneySaveReceipt } from "../request-receipts";
import { actorOf, asClientError, PathId } from "./domain-shared";
import { defineOp, OpError } from "./types";

const OptionalDate = z.string().max(32).nullable().optional();

export const TaxPaymentBody = z.object({
  taxName: z.string().max(100).optional(),
  date: z.string().max(32).optional(),
  amount: z.union([z.number(), z.string().max(32)]).optional(),
  currencyCode: z.string().max(3).optional(),
  periodStart: OptionalDate,
  periodEnd: OptionalDate,
  dueDate: OptionalDate,
  reference: z.string().max(200).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

export const CreateTaxPaymentBody = TaxPaymentBody.extend({
  [CLIENT_REQUEST_ID_KEY]: z.unknown().optional(),
});

export const list = defineOp({
  access: "session",
  run: (ctx) => asClientError(() => ({ taxPayments: listTaxPayments(ctx.db) })),
});

const IdInput = z.object({ sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: IdInput,
  run: (ctx, { sourceId }) => asClientError(() => getTaxPayment(ctx.db, sourceId)),
});

/** GET /api/tax-payments/:sourceId/history: its audited changes, oldest first (#171). */
export const history = defineOp({
  access: "session",
  input: IdInput,
  run: (ctx, { sourceId }) => ({
    data: recordHistory(ctx.sqlite, ctx.db, "taxPayments", sourceId),
  }),
});

export const create = defineOp({
  access: "session",
  input: CreateTaxPaymentBody,
  run: async (ctx, input) => {
    const { [CLIENT_REQUEST_ID_KEY]: rawBodyId, ...body } = input;
    const requestId = normalizeRequestId(rawBodyId);
    const scope = [ctx.session?.userSourceId ?? "", "create", "taxPayments"];
    return withMoneySaveReceipt(ctx.db, scope, requestId, body, {
      replay: (stored) => {
        const { sourceId } = stored as { sourceId: string };
        let row: TaxPayment;
        try {
          row = getTaxPayment(ctx.db, sourceId);
        } catch (err) {
          if ((err as { status?: number })?.status === 404)
            throw new OpError(
              409,
              "This request was already saved, and the original tax payment was deleted.",
            );
          throw err;
        }
        ctx.setStatus(201);
        return { ...row, replayed: true };
      },
      create: async (save) => {
        const result = await asClientError(() =>
          inTransaction(ctx.db, () => {
            const row = createTaxPayment(ctx.db, body, actorOf(ctx));
            save({ sourceId: row.sourceId });
            return row;
          }),
        );
        ctx.services.recordEvent("tax_payment.create", "tax-payments-api", {
          userSourceId: ctx.session?.userSourceId ?? null,
          sourceId: result.sourceId,
          taxName: result.taxName,
          amount: result.amount,
          currencyCode: result.currencyCode,
          ...recordAudit(ctx.db, "taxPayments", result.sourceId, null),
        });
        ctx.setStatus(201);
        return result;
      },
    });
  },
});

export const update = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: TaxPaymentBody }),
  run: async (ctx, { sourceId, body }) => {
    const before = auditSnapshot(ctx.db, "taxPayments", sourceId);
    const result = await asClientError(() => updateTaxPayment(ctx.db, sourceId, body));
    ctx.services.recordEvent("tax_payment.update", "tax-payments-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
      amount: result.amount,
      ...recordAudit(ctx.db, "taxPayments", sourceId, before),
    });
    return result;
  },
});

export const remove = defineOp({
  access: "session",
  input: IdInput,
  run: async (ctx, { sourceId }) => {
    const before = auditSnapshot(ctx.db, "taxPayments", sourceId);
    const result = await asClientError(() => deleteTaxPayment(ctx.db, sourceId));
    ctx.services.recordEvent("tax_payment.delete", "tax-payments-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
      ...recordAudit(ctx.db, "taxPayments", sourceId, before, "delete"),
    });
    return result;
  },
});

/**
 * Bills the schedule could lose without a word: a retainer period whose invoice failed once, and a
 * recurring or retainer invoice cut off while it was being emailed.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { deliverNotificationEmails } from "../notifications/notification-emails";
import { createTypedResource, getResource } from "../repositories/resources";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  vi.useRealTimers();
  configureEmailBinding(null);
});

const any = (v: unknown) => v as Record<string, any>;
const HOUR = 60 * 60 * 1000;

async function setup() {
  const t = createTestApp();
  apps.push(t);
  await t.request("POST", "/api/setup", {
    business: { ...TEST_BUSINESS, timezone: "UTC" },
    owner: TEST_OWNER,
  });
  const sent: Array<{ to: string[]; subject: string; text: string }> = [];
  const mail = { answer: async () => {} };
  const binding: EmailBinding = {
    send: async (m) => {
      sent.push({ to: m.to, subject: m.subject, text: String(m.text ?? "") });
      await mail.answer();
      return { messageId: `<m${sent.length}@example.com>` };
    },
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  const client = any(
    createTypedResource(t.db, "clients", { organization: "Globex", email: "ap@example.com" }),
  );
  const deps = { db: t.db, sqlite: t.sqlite, recordEvent: t.services.recordEvent };
  const bell = async () =>
    (await t.request("GET", "/api/notifications")).json.data.map(
      (n: { title: string; message: string }) => `${n.title}: ${n.message}`,
    ) as string[];
  const ownerMail = async () => {
    sent.length = 0;
    mail.answer = async () => {};
    await deliverNotificationEmails({ db: t.db, sqlite: t.sqlite } as never);
    return sent.map((m) => `${m.subject}\n${m.text}`);
  };
  /** The code as it starts after the Worker was restarted: nothing kept in memory. */
  const restarted = async () => {
    vi.resetModules();
    (await import("../services/email-service")).configureEmailBinding(binding);
    return {
      ...(await import("./recurring")),
      ...(await import("./retainers")),
    };
  };
  return { t, deps, client, sent, mail, bell, ownerMail, restarted };
}

const today = () => new Date().toISOString().slice(0, 10);

describe("a retainer period whose invoice fails once", () => {
  it("is billed the next day, and the owner is told", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-03-01T12:00:00Z") });
    const { t, deps, client, bell, ownerMail } = await setup();
    const { runRetainersStep, retainersPendingAt } = await import("./retainers");
    t.sqlite
      .prepare(
        "CREATE TRIGGER fail_once BEFORE INSERT ON invoices BEGIN SELECT RAISE(ABORT, 'disk full'); END",
      )
      .run();
    // Saving a retainer that starts today runs the scheduler inside the owner's request.
    const saved = await t.request("POST", "/api/resources/retainers", {
      clientSourceId: client.sourceId,
      title: "Monthly support",
      startDate: today(),
      frequency: "Monthly",
      amount: 1500,
    });
    expect(saved.status).toBe(201);
    const retainer = saved.json.data;
    t.sqlite.prepare("DROP TRIGGER fail_once").run();
    const invoices = () => t.db.select().from(schema.invoices).all();
    expect(invoices()).toHaveLength(0);
    // Not every few seconds: tomorrow.
    await runRetainersStep(deps);
    expect(invoices()).toHaveLength(0);
    expect(retainersPendingAt(t.db)).toBeGreaterThan(Date.now() + HOUR);
    expect((await bell()).join("\n")).toMatch(
      /A retainer invoice for Globex couldn't be created: .*tried again tomorrow/,
    );
    expect((await ownerMail()).join("\n")).toMatch(
      /retainer invoice for Globex couldn't be created/,
    );

    vi.setSystemTime(new Date("2027-03-02T12:00:00Z"));
    await runRetainersStep(deps);
    expect(invoices().map((i) => [i.createDate, i.amount])).toEqual([["2027-03-01", "1500.00"]]);
    const after = any(getResource(t.db, "retainers", retainer.sourceId));
    expect(after.nextIssueDate).toBe("2027-04-01");
    await runRetainersStep(deps);
    expect(invoices()).toHaveLength(1);
  });
});

describe("an invoice cut off while it was being emailed", () => {
  for (const kind of ["recurring", "retainer"] as const) {
    it.each([
      { count: 1, recovery: "alarm" },
      { count: 2, recovery: "alarm" },
      { count: 1, recovery: "manual" },
    ])(
      `${kind} $recovery recovery counts the batch ($count) and reports the interrupted email once`,
      async ({ count, recovery }) => {
        vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-02-28T12:00:00Z") });
        const { t, deps, client, sent, mail, bell, ownerMail, restarted } = await setup();
        const now = await restarted();
        const start = count === 1 ? "2027-03-01" : today();
        if (kind === "recurring")
          createTypedResource(t.db, "recurringProfiles", {
            clientSourceId: client.sourceId,
            frequency: "d",
            nextDate: start,
            totalOccurrences: count,
            sendEmail: true,
            lines: [{ name: "Hosting", qty: 1, unitCost: 40 }],
          });
        else
          createTypedResource(t.db, "retainers", {
            clientSourceId: client.sourceId,
            title: "Daily support",
            startDate: start,
            totalOccurrences: count,
            frequency: "Daily",
            amount: 40,
            sendEmail: true,
          });
        vi.setSystemTime(new Date("2027-03-01T12:00:00Z"));
        const step = (code: typeof now) =>
          kind === "recurring" ? code.runRecurringStep(deps) : code.runRetainersStep(deps);
        // The email never answers.
        let release = () => {};
        mail.answer = () => new Promise<void>((resolve) => (release = resolve));
        const first = step(now);
        await vi.waitFor(() => expect(sent).toHaveLength(1));

        // The Worker stopped there. The owner may try again before the next alarm.
        const later = await restarted();
        const table = kind === "recurring" ? schema.recurringProfiles : schema.retainers;
        if (recovery === "manual") {
          const id = t.db.select().from(table).get()!.sourceId;
          const action =
            kind === "recurring"
              ? `recurringProfiles/${id}/actions/generate_now`
              : `retainers/${id}/actions/generate_invoice`;
          const res = await t.request("POST", `/api/resources/${action}`, {});
          expect(res.json.error).toMatch(/already (issued|invoiced)/);
        }
        await step(later);
        await step(later);
        const invoices = t.db.select().from(schema.invoices).all();
        const invoice = invoices.find((i) => i.createDate === today())!;
        expect(invoices).toHaveLength(count);
        expect(sent).toHaveLength(1);
        // It counts toward the number of invoices the template or retainer makes.
        expect(
          any(t.db.select().from(table).get()!.rawJson)[
            kind === "recurring" ? "occurrences_to_date" : "occurrences"
          ],
        ).toBe(count);
        vi.setSystemTime(new Date("2027-03-02T12:00:00Z"));
        await step(later);
        expect(t.db.select().from(schema.invoices).all()).toHaveLength(count);
        const told = (await bell()).filter((n) => n.includes("interrupted"));
        expect(told).toHaveLength(1);
        expect(told[0]).toContain(String(invoice.invoiceNumber));
        const mails = (await ownerMail()).filter((m) => m.includes("interrupted"));
        expect(mails).toHaveLength(1);
        expect(mails[0]).toContain("Ask Globex whether they got it");
        expect(mails[0]).not.toContain("Check the client's email address");
        release();
        await first;
      },
    );
  }

  it("says nothing while the email is still going out", async () => {
    const { t, deps, client, sent, mail, bell, restarted } = await setup();
    const now = await restarted();
    createTypedResource(t.db, "recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      nextDate: today(),
      sendEmail: true,
      lines: [{ name: "Hosting", qty: 1, unitCost: 40 }],
    });
    let release = () => {};
    mail.answer = () => new Promise<void>((resolve) => (release = resolve));
    const first = now.runRecurringStep(deps);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await now.runRecurringStep(deps);
    expect((await bell()).join("\n")).not.toContain("interrupted");
    release();
    await first;
    expect(t.db.select().from(schema.invoices).all()).toHaveLength(1);
  });

  it("says nothing about an invoice that was emailed, or left a draft on purpose", async () => {
    const { t, deps, client, bell, restarted } = await setup();
    const now = await restarted();
    for (const sendEmail of [true, false])
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: client.sourceId,
        frequency: "m",
        nextDate: today(),
        sendEmail,
        lines: [{ name: "Hosting", qty: 1, unitCost: 40 }],
      });
    await now.runRecurringStep(deps);
    t.db.update(schema.recurringProfiles).set({ nextDate: today() }).run();
    await (await restarted()).runRecurringStep(deps);
    expect(t.db.select().from(schema.invoices).all()).toHaveLength(2);
    expect((await bell()).join("\n")).not.toContain("interrupted");
  });
});

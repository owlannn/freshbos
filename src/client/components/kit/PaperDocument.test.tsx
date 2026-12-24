// The read-only document sheet the client portal shows, in the client's language.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  editorDepositAmount,
  moveItem,
  PaperDocumentEditor,
  PaperDocumentSheet,
  switchDepositMode,
  trackSave,
} from "./PaperDocument";
import { mapClientRowToPaperClient } from "../../pages/forms";
import { defaultLateFee } from "../../../shared/late-payments";
import type { PaperDocumentData } from "./PaperDocument";
import type { DocumentLocale } from "../../../shared/document-i18n";

const data: PaperDocumentData = {
  type: "invoice",
  documentNumber: "0041",
  issueDate: "2026-03-05",
  dueDate: "2026-04-04",
  currencyCode: "EUR",
  client: { organization: "Client Co" },
  company: { name: "Acme Inc.", street: "", cityProvincePostal: "", country: "" },
  lines: [{ name: "Consulting", rate: 1234.5, qty: 1 }],
  notes: "Merci",
};

function render(documentLocale?: DocumentLocale) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <PaperDocumentSheet data={data} documentLocale={documentLocale} />
    </QueryClientProvider>,
  );
}

describe("PaperDocumentSheet language", () => {
  it("shows a French client's invoice in French, with French dates and numbers", () => {
    const html = render({ language: "fr", locale: "fr-FR" });
    expect(html).toContain("Facturé à");
    expect(html).toContain("Date d&#x27;échéance");
    expect(html).toContain("Numéro de facture");
    expect(html).toContain("Montant dû (EUR)");
    expect(html).toContain("Sous-total");
    expect(html).toContain("05/03/2026");
    expect(html).toMatch(/1\s234,50\s€/u);
    expect(html).not.toContain("Billed To");
  });

  it("keeps English labels without a client language", () => {
    const html = render();
    expect(html).toContain("Billed To");
    expect(html).toContain("Amount Due (EUR)");
  });
});

describe("PaperDocumentSheet taxes", () => {
  it("prints the client's tax ID and each tax's registration number (FreshBooks)", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentSheet
          data={{
            ...data,
            client: { organization: "Client Co", vatName: "VAT", vatNumber: "VAT-CLIENT-1" },
            taxes: [{ name: "GST", percent: 5, registrationNumber: "GST-0001", amount: 61.73 }],
          }}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("<div>VAT: VAT-CLIENT-1</div>");
    expect(html).toContain("GST (5% #GST-0001)");
  });

  it("reads the client's tax ID from the document, with its name", () => {
    const client = mapClientRowToPaperClient(undefined, {
      organization: "Client Co",
      vat_name: "GST",
      vat_number: "GST-CLIENT-2",
    });
    expect([client?.vatName, client?.vatNumber]).toEqual(["GST", "GST-CLIENT-2"]);
  });
});

describe("PaperDocumentEditor late-payment settings", () => {
  const renderEditor = (client: PaperDocumentData["client"]) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentEditor
          type="invoice"
          initialData={{ client }}
          onCancel={() => {}}
          onSaveDraft={() => {}}
          onSend={() => {}}
        />
      </QueryClientProvider>,
    );

  it("shows the client's own reminders and late fee as On when the invoice doesn't set them", () => {
    const html = renderEditor({
      organization: "Client Co",
      lateReminders: [{ position: 1, enabled: true, delay: 3, when: "after", body: "" }],
      lateFee: { ...defaultLateFee(), enabled: true, value: "5" },
    });
    expect(html).toContain("Client&#x27;s settings: ");
    expect(html).not.toContain(">Off<");
  });

  it("offers the template, a custom color and the font in the style panel", () => {
    const html = renderEditor({ organization: "Client Co" });
    expect(html).toContain("Template Style");
    expect(html).toContain(">Modern<");
    expect(html).toContain(">Classic<");
    expect(html).toContain(">Simple<");
    expect(html).toContain('aria-label="Custom accent color"');
    expect(html).toContain('aria-label="Accent color hex value"');
    expect(html).toContain("Sans (Helvetica / System)");
    expect(html).toContain("Serif (Georgia / Times)");
    expect(html).toContain("Trebuchet MS (Sans)");
    expect(html).toContain("Monospace (Courier / System)");
  });
});

describe("PaperDocumentEditor lines", () => {
  const twoLines = [
    { id: "a", name: "Design", rate: 100, qty: 1 },
    { id: "b", name: "Hosting", rate: 20, qty: 1 },
  ];
  const renderEditor = (linesLockedReason?: string) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentEditor
          type="estimate"
          mode="edit"
          initialData={{ client: { organization: "Acme Inc." }, lines: twoLines }}
          linesLockedReason={linesLockedReason}
          onCancel={() => {}}
          onSaveDraft={() => {}}
          onSend={() => {}}
        />
      </QueryClientProvider>,
    );

  it("gives each line a keyboard-usable reorder handle (#518)", () => {
    const html = renderEditor();
    expect(html).toContain('aria-label="Reorder line 1 (Design)"');
    expect(html).toContain('aria-label="Reorder line 2 (Hosting)"');
    expect(html).toContain("Press the Up or Down arrow to move the line.");
    expect(html).toContain('draggable="true"');
    expect(html).not.toMatch(/<fieldset[^>]*disabled/);
  });

  it("makes a converted estimate's lines, discount and deposit read-only, saying why (#528)", () => {
    const html = renderEditor("This estimate was converted to an invoice.");
    expect(html).toMatch(/<fieldset[^>]*disabled/);
    expect(html).toContain('aria-describedby="ui-paper-lines-locked"');
    expect(html).toContain("This estimate was converted to an invoice.");
    expect(html).toContain('draggable="false"');
    // Add a Line and Add a Discount are inside the disabled fieldset; Notes are not.
    const fieldset = html.slice(html.indexOf("<fieldset"), html.indexOf("</fieldset>"));
    expect(fieldset).toContain("+ Add a Line");
    expect(fieldset).toContain("Add a Discount");
    expect(fieldset).not.toContain("Notes");
  });
});

describe("moveItem", () => {
  it("moves an item up or down, keeping the rest in order", () => {
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
  });
});

describe("mapClientRowToPaperClient", () => {
  it("carries the client's currency and late-payment settings to the editor", () => {
    const c = mapClientRowToPaperClient({
      id: 1,
      sourceId: "1",
      organization: "Client Co",
      firstName: null,
      lastName: null,
      email: null,
      phone: null,
      currencyCode: "EUR",
      visibilityState: 0,
      updatedAt: null,
      lateRemindersJson: [{ enabled: true, delay: 1, when: "after" }],
      lateFeeJson: null,
    });
    expect(c?.currencyCode).toBe("EUR");
    expect(c?.lateReminders?.[0]).toMatchObject({ enabled: true, delay: 1 });
    expect(c?.lateFee).toBeNull();
  });

  it("shows an issued document's own client name, as the PDF and the client portal do", () => {
    const row = {
      id: 1,
      sourceId: "1",
      organization: "Acme Inc. (renamed)",
      firstName: "Jane",
      lastName: "Doe",
      email: null,
      phone: null,
      currencyCode: "USD",
      visibilityState: 0,
      updatedAt: null,
    };
    const doc = { organization: "Acme Inc.", fname: "Jane", lname: "Roe", customerid: 1 };
    expect(mapClientRowToPaperClient(row, doc, { issued: true })).toMatchObject({
      organization: "Acme Inc.",
      contactName: "Jane Roe",
    });
    // The editor (picking a client fills the document in) still shows the client's record.
    expect(mapClientRowToPaperClient(row, doc)?.organization).toBe("Acme Inc. (renamed)");
    // An imported document without its own copy falls back to the client.
    expect(mapClientRowToPaperClient(row, { customerid: 1 }, { issued: true })?.organization).toBe(
      "Acme Inc. (renamed)",
    );
  });
});

describe("switchDepositMode", () => {
  it("keeps the deposit when switching between a percent and a flat amount", () => {
    // 25% of 792.45 = 198.11; no flat amount typed yet.
    const pct = { mode: "percent" as const, percent: 25, flat: 0, amount: 198.11, base: 792.45 };
    expect(switchDepositMode(pct, "amount")).toEqual({ mode: "amount", percent: 25, flat: 198.11 });
    // A flat 100 of 400 becomes 25%.
    const flat = { mode: "amount" as const, percent: 0, flat: 100, amount: 100, base: 400 };
    expect(switchDepositMode(flat, "percent")).toEqual({ mode: "percent", percent: 25, flat: 100 });
    // A value already typed for the new type wins.
    expect(switchDepositMode({ ...pct, flat: 50 }, "amount").flat).toBe(50);
  });
});

describe("trackSave (unsaved changes, follow-up on #540)", () => {
  it("keeps changes unsaved until success, then lets the save navigate away", async () => {
    const saved = { current: "a" as string | null };
    let onLeave: string | null = null;
    const current = { current: "b" };
    await trackSave(saved, current, async () => {
      expect(saved.current).toBe("a");
      // A tax created just before the save arrives during it.
      current.current = "c";
      return () => {
        onLeave = saved.current;
      };
    });
    expect(onLeave).toBe("c");
    expect(saved.current).toBe("c");
  });

  it("keeps the changes unsaved when the save fails and the handler returns false", async () => {
    const saved = { current: "a" as string | null };
    // The page's handler caught a 500, showed "Couldn't save the invoice" and stayed.
    await trackSave(saved, { current: "b" }, async () => false);
    expect(saved.current).toBe("a");
  });

  it("keeps the changes unsaved when the save throws", async () => {
    const saved = { current: null as string | null };
    await expect(
      trackSave(saved, { current: "b" }, async () => {
        throw new Error("500");
      }),
    ).rejects.toThrow("500");
    expect(saved.current).toBeNull();
  });
});

describe("PaperDocumentSheet statement payment links (#968)", () => {
  it("links the payment Document label when the payment has a note, while keeping the note as text", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentSheet
          data={{
            type: "statement",
            documentNumber: "Acme Inc.",
            issueDate: "2026-03-31",
            currencyCode: "USD",
            company: { name: "Acme Inc.", street: "", cityProvincePostal: "", country: "" },
            lines: [],
            statementInvoiceLink: (id, children) => <a href={`/invoices/${id}`}>{children}</a>,
            statement: {
              currency: "USD",
              start: null,
              end: null,
              openingMinor: 0,
              invoicedMinor: 10000,
              paidMinor: 10000,
              refundedMinor: 2500,
              creditedMinor: 0,
              closingMinor: 2500,
              creditBalanceMinor: 0,
              rows: [
                {
                  date: "2026-03-01",
                  kind: "invoice",
                  number: "0001",
                  invoiceSourceId: "inv-1",
                  dueDate: "2026-03-31",
                  method: null,
                  description: "",
                  chargeMinor: 10000,
                  creditMinor: 0,
                  infoMinor: 0,
                  balanceMinor: 10000,
                },
                {
                  date: "2026-03-05",
                  kind: "payment",
                  number: "0001",
                  invoiceSourceId: "inv-1",
                  dueDate: null,
                  method: "Bank Transfer",
                  description: "Marked as paid",
                  chargeMinor: 0,
                  creditMinor: 6000,
                  infoMinor: 0,
                  balanceMinor: 4000,
                },
                {
                  date: "2026-03-06",
                  kind: "payment",
                  number: "0001",
                  invoiceSourceId: "inv-1",
                  dueDate: null,
                  method: "Check",
                  description: "",
                  chargeMinor: 0,
                  creditMinor: 4000,
                  infoMinor: 0,
                  balanceMinor: 0,
                },
                {
                  date: "2026-03-07",
                  kind: "payment",
                  number: "0002",
                  invoiceSourceId: null,
                  dueDate: null,
                  method: "Cash",
                  description: "Deleted invoice payment",
                  chargeMinor: 0,
                  creditMinor: 0,
                  infoMinor: 0,
                  balanceMinor: 0,
                },
                {
                  date: "2026-03-20",
                  kind: "payment_refund",
                  number: "0001",
                  invoiceSourceId: "inv-1",
                  dueDate: null,
                  method: null,
                  description: "",
                  chargeMinor: 2500,
                  creditMinor: 0,
                  infoMinor: 0,
                  balanceMinor: 2500,
                },
              ],
            },
          }}
        />
      </QueryClientProvider>,
    );
    // Invoice row links its Document label.
    expect(html).toContain('<a href="/invoices/inv-1">Invoice #0001</a>');
    // Payment with a note ("Marked as paid") links its Document label and keeps the note as text.
    expect(html).toContain('<a href="/invoices/inv-1">Payment (Bank Transfer)</a>');
    expect(html).toContain('<div class="ui-paper-line-desc">Marked as paid</div>');
    // Payment without a note links "Applied to invoice #0001" in Description.
    expect(html).toContain('<div class="ui-paper-line-title">Payment (Check)</div>');
    expect(html).toContain('<a href="/invoices/inv-1">Applied to invoice #0001</a>');
    // Payment without a live invoiceSourceId is not linked.
    expect(html).toContain('<div class="ui-paper-line-title">Payment (Cash)</div>');
    expect(html).toContain('<div class="ui-paper-line-desc">Deleted invoice payment</div>');
    // A refund links the invoice it was paid on, and has its own total under the payments.
    expect(html).toContain('<div class="ui-paper-line-title">Refund</div>');
    expect(html).toContain(
      '<div class="ui-paper-line-desc"><a href="/invoices/inv-1">Invoice #0001</a></div>',
    );
    expect(html).toMatch(/Total Payments Received<.*?>\$100\.00<.*?>Refunds<.*?>\$25\.00</);
    // Zero credit balance is omitted from the summary.
    expect(html).not.toContain("Credit Balance");
  });

  it("shows Credits Issued (Net) and standalone Credit Balance in the statement summary (#1022)", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentSheet
          data={{
            type: "statement",
            documentNumber: "Acme Inc.",
            issueDate: "2026-03-31",
            currencyCode: "USD",
            company: { name: "Acme Inc.", street: "", cityProvincePostal: "", country: "" },
            lines: [],
            statement: {
              currency: "USD",
              start: "2026-01-01",
              end: "2026-03-31",
              openingMinor: 0,
              invoicedMinor: 20000,
              paidMinor: 10000,
              refundedMinor: 0,
              creditedMinor: 4500,
              closingMinor: 5500,
              creditBalanceMinor: 4500,
              rows: [],
            },
          }}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("Credits Issued (Net)");
    expect(html).not.toContain("Refunds");
    expect(html).toContain("Credit Balance (USD)");
    expect(html).toContain("$45.00");
    expect(html).toContain("Balance Due (USD)");
    expect(html).toContain("$55.00");
  });
});

describe("editorDepositAmount", () => {
  it("matches saving and Checkout for percentage and flat deposits", () => {
    expect(
      editorDepositAmount({
        mode: "percent",
        percent: 50,
        flat: 0,
        depositBase: 2.01,
        currencyCode: "USD",
      }),
    ).toBe(1.01);
    expect(
      editorDepositAmount({
        mode: "percent",
        percent: 50,
        flat: 0,
        depositBase: 131,
        currencyCode: "JPY",
      }),
    ).toBe(66);
    expect(
      editorDepositAmount({
        mode: "percent",
        percent: 50,
        flat: 0,
        depositBase: 10.005,
        currencyCode: "KWD",
      }),
    ).toBe(5.003);
    expect(
      editorDepositAmount({
        mode: "amount",
        percent: 0,
        flat: 1.005,
        depositBase: 100,
        currencyCode: "USD",
      }),
    ).toBe(1.01);
    expect(
      editorDepositAmount({
        mode: "amount",
        percent: 0,
        flat: 50.55,
        depositBase: 200,
        currencyCode: "JPY",
      }),
    ).toBe(51);
  });

  it("shows a yen deposit as it was saved until its percent or total changes", () => {
    const deposit = (percent: number, depositBase: number) =>
      editorDepositAmount({
        mode: "percent",
        percent,
        flat: 0,
        depositBase,
        currencyCode: "JPY",
        saved: { percent: 1.5, amount: 169 },
      });
    expect(deposit(1.5, 11233)).toBe(169);
    expect(deposit(1.5, 11200)).toBe(168);
    expect(deposit(1.4, 11233)).toBe(157);
  });
});

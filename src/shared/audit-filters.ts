/**
 * The Audit Log's filters and columns (#976), as FreshBooks' Audit Log report
 * (https://support.freshbooks.com/hc/en-us/articles/25756416565901): each event's Change Type
 * (Create, Delete, Edit, Settings Update, Status Change, Undelete) and Entry Type (Invoice,
 * Expense, Bank Account, Setting…), worked out from the event's type and its record audit.
 */
import type { ModuleKey } from "./roles";

export const AUDIT_CHANGE_TYPES = [
  { value: "create", label: "Create" },
  { value: "delete", label: "Delete" },
  { value: "edit", label: "Edit" },
  { value: "settings", label: "Settings Update" },
  { value: "status", label: "Status Change" },
  { value: "undelete", label: "Undelete" },
] as const;
export type AuditChangeType = (typeof AUDIT_CHANGE_TYPES)[number]["value"] | "other";

export const AUDIT_CHANGE_LABELS: Record<AuditChangeType, string> = {
  ...(Object.fromEntries(AUDIT_CHANGE_TYPES.map((c) => [c.value, c.label])) as Record<
    Exclude<AuditChangeType, "other">,
    string
  >),
  other: "Other",
};

/** Entry types, each with the module a member needs to see its events. */
export const AUDIT_ENTRY_TYPES = [
  { value: "agreement", label: "Agreement", module: "estimates" },
  { value: "app", label: "App", module: "apps" },
  { value: "bank-account", label: "Bank Account", module: "banking" },
  { value: "bill", label: "Bill", module: "bills" },
  { value: "client", label: "Client", module: "clients" },
  { value: "credit", label: "Credit", module: "payments" },
  { value: "document", label: "Document", module: "invoices" },
  { value: "email", label: "Email", module: "invoices" },
  { value: "estimate", label: "Estimate", module: "estimates" },
  { value: "expense", label: "Expense", module: "expenses" },
  { value: "invoice", label: "Invoice", module: "invoices" },
  { value: "item", label: "Item", module: "itemsAndServices" },
  { value: "journal-entry", label: "Journal Entry", module: "accounting" },
  { value: "other-income", label: "Other Income", module: "payments" },
  { value: "payment", label: "Payment", module: "payments" },
  { value: "project", label: "Project", module: "projects" },
  { value: "recurring", label: "Recurring Template", module: "invoices" },
  { value: "report", label: "Report", module: "reports" },
  { value: "retainer", label: "Retainer", module: "invoices" },
  { value: "service", label: "Service", module: "timeTracking" },
  { value: "setting", label: "Setting", module: "settings" },
  { value: "tax-payment", label: "Tax Payment", module: "accounting" },
  { value: "team-member", label: "Team Member", module: "teamMembers" },
  { value: "time-entry", label: "Time Entry", module: "timeTracking" },
  { value: "vendor", label: "Vendor", module: "vendors" },
  // Anything else: only for members who see every module (#1012 review).
  { value: "other", label: "Other", module: null },
] as const satisfies ReadonlyArray<{ value: string; label: string; module: ModuleKey | null }>;
export type AuditEntryType = (typeof AUDIT_ENTRY_TYPES)[number]["value"];

export const AUDIT_ENTRY_LABELS = Object.fromEntries(
  AUDIT_ENTRY_TYPES.map((e) => [e.value, e.label]),
) as Record<AuditEntryType, string>;

/** The first part of an event type (or an audit's resource), by entry type. */
const PREFIXES: Record<string, AuditEntryType> = {
  invoice: "invoice",
  invoices: "invoice",
  invoicelines: "invoice",
  estimate: "estimate",
  estimates: "estimate",
  estimatelines: "estimate",
  payment: "payment",
  payments: "payment",
  paypal: "payment",
  stripe: "payment",
  checkout_link: "payment",
  checkoutlinks: "payment",
  checkout: "payment",
  onlinepaymentorders: "payment",
  invoiceprofiles: "invoice",
  reminders: "invoice",
  clientcontacts: "client",
  services: "service",
  projectservices: "service",
  taxes: "item",
  agreements: "agreement",
  agreement: "agreement",
  agreement_templates: "agreement",
  apps: "app",
  ai: "app",
  backups: "setting",
  backup: "setting",
  webhooks: "setting",
  integrations: "setting",
  freshbooks: "setting",
  security: "setting",
  auth: "team-member",
  emails: "email",
  reports: "report",
  document: "document",
  files: "document",
  creditnotes: "credit",
  creditnotelines: "credit",
  expenses: "expense",
  expense: "expense",
  expensetaxes: "expense",
  receipts: "expense",
  recurring_expenses: "expense",
  recurring_expense: "expense",
  bill: "bill",
  bills: "bill",
  billlines: "bill",
  billpayments: "bill",
  billvendors: "vendor",
  banking: "bank-account",
  bankconnections: "bank-account",
  banktransactions: "bank-account",
  settings: "setting",
  business_profile: "setting",
  business: "setting",
  team_members: "team-member",
  clients: "client",
  client: "client",
  client_portal: "client",
  projects: "project",
  project: "project",
  timeentries: "time-entry",
  manualjournalentries: "journal-entry",
  journalentrydetails: "journal-entry",
  otherincomes: "other-income",
  otherincome: "other-income",
  taxpayments: "tax-payment",
  tax_payment: "tax-payment",
  recurringprofiles: "recurring",
  recurring: "recurring",
  retainers: "retainer",
  retainer: "retainer",
  items: "item",
};

/** An event's entry type, from its audit's resource or the first part of its type. */
export function auditEntryType(resourceOrType: string): AuditEntryType {
  const head = resourceOrType.split(".")[0].toLowerCase();
  return PREFIXES[head] ?? "other";
}

/**
 * An event's change type. A record audit says it (an edit that changed the status is a Status
 * Change); any other event is read from its type: "settings.*" is a Settings Update,
 * "invoices.send_reminder" a Status Change, "clients.merged" an Edit…
 */
export function auditChangeType(
  type: string,
  audit?: { action: string; changes: Array<{ field: string }> } | null,
): AuditChangeType {
  if (audit) {
    if (audit.action === "create") return "create";
    if (audit.action === "delete") return "delete";
    if (audit.action === "restore") return "undelete";
    return audit.changes.some((c) => c.field === "status") ? "status" : "edit";
  }
  const [head, ...rest] = type.toLowerCase().split(".");
  const change = actionChangeType(rest.join("."));
  // A setting changed is a Settings Update; one created or removed (a webhook) says so (#1012 review).
  if (
    auditEntryType(head) === "setting" &&
    (change === "edit" || change === "other" || change === "status")
  )
    return "settings";
  return change;
}

function actionChangeType(action: string): AuditChangeType {
  if (!action) return "other";
  if (/(^|\.)(restore|restored|undelete|undeleted)$/.test(action)) return "undelete";
  if (/delete|remove|disconnect|discard|revoke|unmatch|undo/.test(action)) return "delete";
  if (
    /send|sent|paid|mark|accept|declin|void|sign|viewed|overdue|status|approve|complete|refund|match|reconcil|restored|broken|expired|start|charge|convert|remind|sync/.test(
      action,
    )
  )
    return "status";
  if (
    /create|add|import|connect|exchange|upload|invite|issued|generate|scan|copy|link/.test(action)
  )
    return "create";
  if (/update|edit|change|rates|permissions|merge|dismiss|categoriz|set|save/.test(action))
    return "edit";
  return "other";
}

/**
 * The entry types a member may see: those of the modules they have. "Other" (an event no entry
 * type names) only for members who have every module, so a new kind of event is hidden from a
 * limited role until it's mapped (#1012 review). No modules given: everything.
 */
export function auditVisibleEntryTypes(
  modules: Partial<Record<ModuleKey, boolean>> | null,
): Set<AuditEntryType> {
  const all = new Set(AUDIT_ENTRY_TYPES.map((e) => e.value as AuditEntryType));
  if (!modules) return all;
  const limited = AUDIT_ENTRY_TYPES.some((e) => e.module && !modules[e.module]);
  return new Set(
    AUDIT_ENTRY_TYPES.filter((e) => (e.module ? modules[e.module] : !limited)).map(
      (e) => e.value as AuditEntryType,
    ),
  );
}

/** The event-type prefixes (lower case) of these entry types, for leaving the rest out in SQL. */
export function auditPrefixesOf(types: Set<AuditEntryType>): string[] {
  return Object.entries(PREFIXES)
    .filter(([, type]) => types.has(type))
    .map(([prefix]) => prefix);
}

/** The Entry Type filter's choices a member may see (their modules). */
export function auditEntryOptions(
  modules: Partial<Record<ModuleKey, boolean>> | null,
): Array<{ value: AuditEntryType; label: string }> {
  const visible = auditVisibleEntryTypes(modules);
  return AUDIT_ENTRY_TYPES.filter((e) => visible.has(e.value)).map(({ value, label }) => ({
    value,
    label,
  }));
}

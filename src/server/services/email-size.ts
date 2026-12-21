import { EMAIL_PROVIDER_NAMES } from "../../shared/email-providers";
import type { EmailProvider } from "../../shared/email-providers";

const MiB = 1024 * 1024;

/**
 * The largest whole message each provider accepts, attachments base64-encoded (#912):
 * - Postmark: "10 MB max per email. Content, headers, and attachments combined."
 *   (postmarkapp.com/support/article/1056-what-are-the-attachment-and-email-size-limits)
 * - Cloudflare Email Service: "Total message size 25 MiB, including attachments"
 *   (developers.cloudflare.com/email-service/platform/limits/)
 * - Resend: "Emails can be no larger than 40MB (including attachments after Base64 encoding)"
 *   (resend.com/docs/dashboard/emails/attachments)
 * - SMTP: the server decides; 25 MB is what most accept (Gmail, Microsoft 365's default).
 */
export const EMAIL_MESSAGE_LIMITS: Record<EmailProvider, number> = {
  postmark: 10 * MiB,
  cloudflare: 25 * MiB,
  resend: 40 * MiB,
  smtp: 25 * MiB,
};

/**
 * The most a message's attachments may add up to before encoding, whatever the provider (#899).
 * They're read into memory and base64-encoded (a third more) in a Worker with 128 MB.
 */
export const MAX_EMAIL_ATTACHMENT_BYTES = 15 * MiB;

/** Room kept for the headers, the text and the MIME or JSON around the attachments. */
const MESSAGE_HEADROOM = 64 * 1024;

/** Bytes once base64-encoded: four characters for every three bytes. */
export function encodedSize(bytes: number): number {
  return 4 * Math.ceil(Math.max(0, bytes) / 3);
}

/**
 * How many bytes of attachments (before encoding) fit in one email through `provider`, with
 * `otherBytes` of the message already used (the text, as sent). Never more than
 * MAX_EMAIL_ATTACHMENT_BYTES.
 */
export function emailAttachmentAllowance(provider: EmailProvider, otherBytes = 0): number {
  const room = EMAIL_MESSAGE_LIMITS[provider] - MESSAGE_HEADROOM - Math.max(0, otherBytes);
  return Math.max(0, Math.min(MAX_EMAIL_ATTACHMENT_BYTES, Math.floor(room / 4) * 3));
}

const megabytes = (bytes: number) => `${(bytes / MiB).toFixed(1).replace(/\.0$/, "")} MB`;

/** The 413 for a message too big for the provider. Routes keep its status and details. */
export class EmailTooLargeError extends Error {
  readonly status = 413;
  readonly details: Record<string, unknown>;
  constructor(message: string, details: Record<string, unknown>) {
    super(message);
    this.name = "EmailTooLargeError";
    this.details = details;
  }
}

/**
 * "This invoice's attachments add up to 8 MB, more than the 7.4 MB Postmark can take in one email
 * (…)". `kind`: the document ("invoice"), or null for another email. `withPdf`: the total counts
 * the document PDF. `hasFiles`: there are attachments to leave out.
 */
export function emailTooLarge(opts: {
  provider: EmailProvider;
  kind: string | null;
  totalBytes: number;
  maxBytes: number;
  withPdf: boolean;
  hasFiles: boolean;
}): EmailTooLargeError {
  const { provider, kind, totalBytes, maxBytes, withPdf, hasFiles } = opts;
  const name = EMAIL_PROVIDER_NAMES[provider];
  const limit = EMAIL_MESSAGE_LIMITS[provider];
  // Bound by the provider rather than by memory: say whose limit it is and why it's less.
  const byProvider = maxBytes < MAX_EMAIL_ATTACHMENT_BYTES;
  const whose = byProvider
    ? `${name} can take in one email (it accepts ${megabytes(limit)} a message, and files grow by about a third when they're encoded for sending)`
    : "one email can carry";
  const subject = kind ? `This ${kind}'s attachments` : "This email's attachments";
  const fix = hasFiles
    ? kind
      ? `Send it without the attachments (the client can still download them from the ${kind}), or remove some.`
      : "Send it without some of the attachments."
    : "Send it without the PDF attached.";
  return new EmailTooLargeError(
    `${subject} add up to ${megabytes(totalBytes)}${withPdf ? " with the PDF" : ""}, more than the ${megabytes(maxBytes)} ${whose}. ${fix}`,
    {
      code: "attachments_too_large",
      provider,
      totalBytes,
      maxBytes,
      messageLimitBytes: limit,
    },
  );
}

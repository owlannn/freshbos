/**
 * More Actions → Send… (#962): emails the report as it is on screen (its period, filters and sort)
 * as a PDF or CSV attachment, through Settings → Email. FreshBooks: "Send…" on every report
 * (https://support.freshbooks.com/hc/en-us/articles/227478548-How-do-I-export-my-reports). Anyone
 * who may view the report may send it (POST /api/reports/<id>/send has the report's permission).
 */
import { useState } from "react";
import { Send } from "lucide-react";
import { apiSend } from "../../lib/api";
import { useToast } from "../../components/toast";
import { Field, Modal } from "../../components/form-bits";
import { assertEmailDelivered, emailErrorMessage } from "../../components/kit/SendEmailModal";

export type ReportSendFormat = "pdf" | "csv";

export function ReportSendModal({
  reportId,
  title,
  companyName,
  periodLabel,
  query,
  onClose,
}: {
  reportId: string;
  title: string;
  companyName: string;
  /** "For Jan 1, 2026 - Dec 31, 2026" / "As of Dec 20, 2026". */
  periodLabel: string;
  /** The report's query (period, method, currency, filters, sort), as it is on screen. */
  query: URLSearchParams;
  onClose: () => void;
}) {
  const toast = useToast();
  const [to, setTo] = useState("");
  const [cc, setCc] = useState("");
  const [subject, setSubject] = useState(
    [companyName, `${title} ${periodLabel.replace(/^For /, "for ")}`].filter(Boolean).join(" - "),
  );
  const [message, setMessage] = useState(
    `Hi,\n\nThe ${title} report ${periodLabel.replace(/^For /, "for ").replace(/^As of /, "as of ")} is attached.\n\nThanks,\n${companyName}`.trim(),
  );
  const [format, setFormat] = useState<ReportSendFormat>("pdf");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    if (!to.trim()) {
      setError("Enter who to send it to.");
      return;
    }
    setSending(true);
    setError(null);
    try {
      const res = await apiSend(`/api/reports/${encodeURIComponent(reportId)}/send`, "POST", {
        ...Object.fromEntries(query),
        to,
        cc,
        subject,
        message,
        format,
      });
      assertEmailDelivered(res);
      toast(`${title} sent to ${to.trim()}`, "success");
      onClose();
    } catch (err) {
      setError(emailErrorMessage(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      title={`Send ${title}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => void send()}
            disabled={sending}
          >
            <Send size={15} aria-hidden="true" /> {sending ? "Sending…" : "Send Report"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Field label="To" required hint="Separate several addresses with commas." error={error}>
          <input
            className="input"
            type="text"
            inputMode="email"
            autoComplete="email"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </Field>
        <Field label="Cc">
          <input
            className="input"
            type="text"
            inputMode="email"
            value={cc}
            onChange={(e) => setCc(e.target.value)}
          />
        </Field>
        <Field label="Subject">
          <input className="input" value={subject} onChange={(e) => setSubject(e.target.value)} />
        </Field>
        <Field label="Message">
          <textarea
            className="input"
            rows={6}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </Field>
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>Attach as</legend>
          <div style={{ display: "flex", gap: 18 }}>
            <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <input
                type="radio"
                name="report-send-format"
                checked={format === "pdf"}
                onChange={() => setFormat("pdf")}
              />
              PDF
            </label>
            <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <input
                type="radio"
                name="report-send-format"
                checked={format === "csv"}
                onChange={() => setFormat("csv")}
              />
              CSV (Excel)
            </label>
          </div>
        </fieldset>
      </div>
    </Modal>
  );
}

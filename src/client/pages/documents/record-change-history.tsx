// A financial record's audited changes (#171): who created, edited, deleted or restored it, when,
// and each accounting field's value before and after.
import {
  AUDIT_ACTION_LABELS,
  auditChangeValues,
  auditFieldLabel,
  NO_TRACKED_CHANGES,
} from "../../../shared/audit-changes";
import type { AuditFieldChange, AuditValue } from "../../../shared/audit-changes";
import { recordChangeDate, useRecordChanges } from "./history";

/** What an edit changed, a field to a line. Of a long text, the part that changed, then all of it. */
export function AuditChangeList({ changes }: { changes: AuditFieldChange[] }) {
  const whole = (value: AuditValue) => (value === null || value === "" ? "(none)" : String(value));
  return (
    <ul className="audit-changes">
      {changes.map((c) => {
        const { from, to, shortened } = auditChangeValues(c);
        return (
          <li key={c.field}>
            <span className="audit-field">{auditFieldLabel(c.field)}:</span> {from} → {to}
            {shortened ? (
              <details>
                <summary>Show full text</summary>
                <div className="audit-field">Before</div>
                <div className="audit-text">{whole(c.from)}</div>
                <div className="audit-field">After</div>
                <div className="audit-text">{whole(c.to)}</div>
              </details>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function RecordChangeHistory({
  resource,
  sourceId,
  version,
}: {
  resource: string;
  sourceId: string;
  /** Changes when the record does (its amount, its updated time): refetches the history. */
  version?: unknown;
}) {
  const changes = useRecordChanges(resource, sourceId, version);
  if (changes.length === 0) return null;
  return (
    <details className="field" data-testid="record-change-history">
      <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13 }}>
        Change history ({changes.length})
      </summary>
      <ol style={{ listStyle: "none", padding: 0, margin: "8px 0 0", display: "grid", gap: 10 }}>
        {[...changes].reverse().map((c) => (
          <li
            key={c.id}
            style={{
              fontSize: 12.5,
              borderBottom: "1px solid var(--border-subtle)",
              paddingBottom: 8,
            }}
          >
            <div>
              <strong>{AUDIT_ACTION_LABELS[c.action]}</strong> by {c.actor} ·{" "}
              <span style={{ color: "var(--text-muted)" }} title={c.timeZone}>
                {recordChangeDate(c)}
              </span>
            </div>
            {c.action === "update" && c.changes.length === 0 ? (
              <div style={{ color: "var(--text-muted)" }}>{NO_TRACKED_CHANGES}</div>
            ) : c.action === "update" || c.action === "restore" || c.action === "delete" ? (
              <AuditChangeList changes={c.changes} />
            ) : null}
          </li>
        ))}
      </ol>
    </details>
  );
}

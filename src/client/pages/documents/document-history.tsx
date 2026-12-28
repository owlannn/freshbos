// "History and Comments" under an invoice or estimate: what happened to it, and the team's comments.
import { ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import { useState } from "react";
import { MAX_LENGTH } from "./comments";
import type { HistoryEvent } from "./history";
import { AuditChangeList } from "./record-change-history";

export function DocumentHistory({
  kind,
  events,
  open,
  onToggle,
  saving,
  onAddComment,
}: {
  kind: "invoice" | "estimate";
  events: HistoryEvent[];
  open: boolean;
  onToggle: () => void;
  saving: boolean;
  /** Saves a comment; false when it couldn't, so what was typed stays. */
  onAddComment: (text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const text = draft.trim();
  const tooLong = text.length > MAX_LENGTH;
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (text && !tooLong && (await onAddComment(text))) setDraft("");
  };
  return (
    <section id={`${kind}-history-section`} className="card" style={{ marginBottom: 40 }}>
      {/* A real button (WCAG 4.1.2): it says whether the section is open. */}
      <h2 className="card-head" style={{ margin: 0, fontSize: 18 }}>
        <button
          type="button"
          className="section-toggle"
          aria-expanded={open}
          aria-controls={`${kind}-history-body`}
          onClick={onToggle}
        >
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {open ? (
              <ChevronDown size={18} aria-hidden="true" />
            ) : (
              <ChevronRight size={18} aria-hidden="true" />
            )}
            History and Comments ({events.length})
          </span>
          <span className="muted" style={{ fontSize: 12, fontWeight: 400 }} aria-hidden="true">
            {open ? "Hide" : "Show"}
          </span>
        </button>
      </h2>

      {open && (
        <div id={`${kind}-history-body`} style={{ padding: "16px 24px 24px" }}>
          <form onSubmit={add} style={{ marginBottom: 20 }}>
            <textarea
              className="textarea"
              aria-label="Comment"
              aria-invalid={tooLong || undefined}
              rows={3}
              placeholder="Write a comment..."
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            {tooLong ? (
              <div role="alert" className="field-error">
                Comments can be up to {MAX_LENGTH.toLocaleString()} characters. This one is{" "}
                {(text.length - MAX_LENGTH).toLocaleString()} over.
              </div>
            ) : null}
            <button
              type="submit"
              className="btn primary sm"
              style={{ marginTop: 8 }}
              disabled={!text || tooLong || saving}
            >
              Add Comment
            </button>
          </form>

          <div className="history-list">
            {events.map((ev, idx) => (
              <div key={idx} className="history-row">
                <span className="history-date">{ev.date}</span>
                <span className="history-actor">{ev.actor}</span>
                {ev.comment ? (
                  <div className="history-comment">
                    <div className="history-comment-label">
                      <MessageSquare size={13} aria-hidden="true" /> Comment
                    </div>
                    <span style={{ whiteSpace: "pre-wrap" }}>{ev.text}</span>
                  </div>
                ) : (
                  <div>
                    <span style={{ whiteSpace: "pre-wrap" }}>{ev.text}</span>
                    {ev.changes ? <AuditChangeList changes={ev.changes} /> : null}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

// "Match several records" in Reconcile: ticks the records one bank transaction is made of (a payout is
// payments less fees, one deposit is several cheques) until they add up to it.
// Server: matchBankTransactionToSeveral in reconciliation-service.ts.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { fromMinor, toMinor } from "../../../shared/business";
import { Modal } from "../../components/form-bits";
import { apiGet, errorMessage } from "../../lib/api";
import { formatDate, money } from "../../lib/format";
import { useDebouncedValue } from "../../lib/use-debounced-value";
import type { Candidate, Tx } from "./reconciliation";

const keyOf = (r: { type: string; sourceId: string }) => `${r.type}-${r.sourceId}`;
/** The most the server lists (findMatchCandidates). */
const SEVERAL_LIMIT = 200;
/** Thousandths, money in positive, so every currency adds up exactly. */
const signed = (c: Candidate) => (c.moneyIn ? 1 : -1) * toMinor(c.amount, 3);

export function MatchSeveralModal({
  tx,
  multiple,
  busy,
  onBack,
  onMatch,
}: {
  tx: Tx;
  multiple: boolean;
  busy: boolean;
  onBack: () => void;
  onMatch: (
    records: Array<{ type: string; sourceId: string }>,
    additionalTransactionIds: string[],
  ) => void;
}) {
  const url = `/api/banking/transactions/${encodeURIComponent(tx.sourceId)}/match?several=1`;
  const q = useQuery({
    queryKey: ["bank-tx-candidates", tx.sourceId, "several"],
    queryFn: () =>
      apiGet<{ candidates: Candidate[]; bankTransactions?: Omit<Candidate, "type">[] }>(url),
  });
  const all = q.data?.candidates ?? [];
  const lines = q.data?.bankTransactions ?? [];
  const [selected, setSelected] = useState<string[]>([]);
  const [bankSearch, setBankSearch] = useState("");
  // The records it is matched to now are ticked, until the first change.
  const [changed, setChanged] = useState<Map<string, Candidate> | null>(null);
  const now = new Set(
    tx.match?.records?.map(keyOf) ??
      (tx.match?.sourceId ? [`${tx.match.type}-${tx.match.sourceId}`] : []),
  );
  const chosen =
    changed ?? new Map(all.flatMap((c) => (now.has(keyOf(c)) ? [[keyOf(c), c] as const] : [])));
  const [search, setSearch] = useState("");
  const text = search.trim().toLowerCase();
  // With more records than are listed, the search asks the server for the others.
  const typed = useDebouncedValue(text, 250);
  const more = useQuery({
    queryKey: ["bank-tx-candidates", tx.sourceId, "several", typed],
    queryFn: () => apiGet<{ candidates: Candidate[] }>(`${url}&q=${encodeURIComponent(typed)}`),
    enabled: all.length >= SEVERAL_LIMIT && typed !== "",
  });
  const toggle = (c: Candidate) => {
    if (multiple) {
      setChanged(new Map([[keyOf(c), c]]));
      return;
    }
    const next = new Map(chosen);
    if (!next.delete(keyOf(c))) next.set(keyOf(c), c);
    setChanged(next);
  };

  const wanted = lines.reduce(
    (sum, t) => (selected.includes(t.sourceId) ? sum - toMinor(t.amount, 3) : sum),
    -toMinor(tx.amount, 3),
  );
  const total = [...chosen.values()].reduce((sum, c) => sum + signed(c), 0);
  const left = wanted - total;
  const listed = new Map(all.map((c) => [keyOf(c), c]));
  const fits = (c: Candidate) =>
    !text || `${c.label} ${c.amount} ${formatDate(c.date)}`.toLowerCase().includes(text);
  const found = text && typed === text ? (more.data?.candidates ?? []) : [];
  // A ticked record stays listed, so it can be unticked whatever the search says.
  const shown = [
    ...new Map(
      [...[...chosen.values()].filter((c) => !listed.has(keyOf(c))), ...all]
        .filter((c) => chosen.has(keyOf(c)) || fits(c))
        .concat(found)
        .map((c) => [keyOf(c), c]),
    ).values(),
  ];
  const figure = (minor: number) => money(fromMinor(minor, 3), tx.currencyCode);
  // Shown as the bank does: a withdrawal of $50 is made of $30 and $20, not of -$30 and -$20.
  const way = wanted < 0 ? -1 : 1;
  const isOver = left * way < 0;

  return (
    <Modal
      title={
        multiple
          ? "Match multiple transactions"
          : `Match ${tx.merchant || "transaction"} to several records`
      }
      onClose={onBack}
      footer={
        <>
          <button type="button" className="btn" onClick={onBack}>
            Back
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={
              busy ||
              !wanted ||
              (multiple ? !selected.length || chosen.size !== 1 : chosen.size < 2) ||
              left !== 0
            }
            onClick={() =>
              onMatch(
                [...chosen.values()].map(({ type, sourceId }) => ({ type, sourceId })),
                selected,
              )
            }
          >
            Match
          </button>
        </>
      }
    >
      {multiple ? (
        <>
          <h4 style={{ margin: "0 0 8px" }}>Bank account transactions</h4>
          {lines.length > 5 && (
            <input
              type="search"
              className="input"
              aria-label="Search bank transactions"
              placeholder="Search by description, date or amount"
              value={bankSearch}
              onChange={(e) => setBankSearch(e.target.value)}
            />
          )}
          <div style={{ maxHeight: 170, overflow: "auto" }}>
            {[{ ...tx, label: tx.merchant || "Bank transaction" }, ...lines].map((t) => {
              const fixed = t.sourceId === tx.sourceId;
              const checked = fixed || selected.includes(t.sourceId);
              if (
                !checked &&
                !`${t.label} ${formatDate(t.date)} ${t.amount}`
                  .toLowerCase()
                  .includes(bankSearch.trim().toLowerCase())
              )
                return null;
              return (
                <label
                  key={t.sourceId}
                  style={{
                    display: "flex",
                    gap: 10,
                    alignItems: "center",
                    padding: "6px 0",
                    borderBottom: "1px solid var(--border)",
                  }}
                >
                  <input
                    type="checkbox"
                    disabled={fixed}
                    checked={checked}
                    onChange={() =>
                      setSelected(
                        checked
                          ? selected.filter((id) => id !== t.sourceId)
                          : [...selected, t.sourceId],
                      )
                    }
                  />
                  <span style={{ flex: 1, overflowWrap: "anywhere" }}>
                    {t.label}
                    <span className="muted" style={{ display: "block", fontSize: 13 }}>
                      {formatDate(t.date)}
                    </span>
                  </span>
                  <span>{figure(-toMinor(t.amount, 3))}</span>
                </label>
              );
            })}
          </div>
          {!q.isLoading && !lines.length ? (
            <p className="muted">No other unmatched transactions in this account and currency.</p>
          ) : null}
          <h4 style={{ margin: "12px 0 8px" }}>Choose one record</h4>
        </>
      ) : (
        <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
          {formatDate(tx.date)} · Money {wanted < 0 ? "out" : "in"} {figure(wanted * way)}. Choose
          the records it is made of.
          {wanted < 0 ? "" : " Expenses, like a processing fee, are taken off."}
        </p>
      )}
      {q.isLoading ? (
        <div className="muted">Looking for records…</div>
      ) : q.isError ? (
        <div role="alert">{errorMessage(q.error)}</div>
      ) : all.length === 0 ? (
        <div className="muted" style={{ fontSize: 13 }}>
          No unmatched records within 90 days. Record them first, then match them here.
        </div>
      ) : (
        <>
          <input
            className="input"
            type="search"
            aria-label="Search records"
            placeholder="Search by name, invoice or amount"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ marginBottom: 8 }}
          />
          <div style={{ maxHeight: multiple ? 190 : 320, overflow: "auto" }}>
            <table className="tbl" style={{ width: "100%" }}>
              <thead>
                <tr>
                  <th aria-label="Chosen" />
                  <th>Record</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => (
                  <tr key={keyOf(c)} onClick={() => toggle(c)} style={{ cursor: "pointer" }}>
                    <td style={{ width: 28 }}>
                      <input
                        type={multiple ? "radio" : "checkbox"}
                        name={multiple ? "record" : undefined}
                        aria-label={`${c.label}, ${formatDate(c.date)}, ${figure(signed(c) * way)}`}
                        checked={chosen.has(keyOf(c))}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggle(c)}
                      />
                    </td>
                    <td style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
                      {c.label}
                      <div className="muted" style={{ fontSize: 13 }}>
                        {formatDate(c.date)}
                      </div>
                    </td>
                    <td className="num">{figure(signed(c) * (multiple ? 1 : way))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {shown.length === 0 ? (
            <div className="muted" style={{ fontSize: 13 }}>
              {more.isFetching || typed !== text ? "Looking for records…" : "No records found."}
            </div>
          ) : null}
          {all.length >= SEVERAL_LIMIT ? (
            <p className="muted" style={{ margin: "8px 0 0", fontSize: 13 }}>
              These are the {SEVERAL_LIMIT} records closest in date. Search to find others.
            </p>
          ) : null}
        </>
      )}
      {multiple ? (
        <p aria-live="polite" style={{ margin: "12px 0 0", fontWeight: 600 }}>
          {selected.length + 1} transactions · {figure(wanted)}
          <br />
          {chosen.size
            ? `Difference ${figure(left)}`
            : "Choose the record these transactions add up to."}
        </p>
      ) : all.length > 0 ? (
        <p aria-live="polite" style={{ margin: "12px 0 0", fontWeight: 600 }}>
          {chosen.size} chosen: {figure(total * way)} of {figure(wanted * way)}
          {left === 0 ? "" : ` (${figure(Math.abs(left))} ${isOver ? "over" : "left"})`}
        </p>
      ) : null}
    </Modal>
  );
}

// A number field whose text can't be saved says so on the element, so Save, Send and Charge stop
// there (src/client/lib/refused-amount.ts, #717).
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { DecimalInput } from "./decimal-input";

const html = (props: Partial<Parameters<typeof DecimalInput>[0]>) =>
  renderToStaticMarkup(<DecimalInput value="" onValueChange={() => {}} {...props} />);

describe("DecimalInput quantity", () => {
  it("shows a time line's hours to four decimals, and other quantities as they are", () => {
    const shown = (value: number | string) =>
      /value="([^"]*)"/.exec(html({ value, quantity: true, maxDecimals: 6 }))?.[1];
    expect(shown(0.016667)).toBe("0.0167");
    expect(shown(0.783333)).toBe("0.7833");
    expect(shown(2)).toBe("2");
    expect(shown("1.50")).toBe("1.50");
    expect(shown("")).toBe("");
    // Not a money field or a rate: those keep their own decimals.
    expect(html({ value: 0.016667, maxDecimals: 6 })).toContain('value="0.016667"');
  });
});

describe("DecimalInput validity (#717)", () => {
  it("marks text with too many decimals as refused, with the reason", () => {
    const out = html({ value: "77.777", maxDecimals: 2 });
    expect(out).toContain('data-refused="Up to 2 decimals."');
    expect(out).toContain('aria-invalid="true"');
  });

  it("leaves a good amount alone", () => {
    const out = html({ value: "77.77", maxDecimals: 2 });
    expect(out).not.toContain("data-refused");
    expect(out).not.toContain("aria-invalid");
  });

  it("takes a money field's decimals from its currency", () => {
    expect(html({ value: "1.250", currency: "KWD" })).not.toContain("data-refused");
    expect(html({ value: "1.2505", currency: "KWD" })).toContain(
      'data-refused="Up to 3 decimals."',
    );
    expect(html({ value: "1.5", currency: "JPY" })).toContain("data-refused");
  });
});

import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { ExpenseCategoryIcon } from "./expense-category-icon";
import { ExpenseCategoryPicker, normalizeExpenseCategoryRows } from "./expense-category-picker";
import { RecentReceiptCard } from "./kit/RecentCards";

const SAMPLE = [
  { id: "1", name: "Travel", isCogs: false },
  { id: "2", name: "Airfare", parentSourceId: "1", isCogs: false },
  { id: "3", name: "Other Expenses", isCogs: false },
  { id: "4", name: "Other Expenses", isCogs: true },
  { id: "5", name: "Cost of Goods Sold", isCogs: true },
  { id: "6", name: "Hidden Legacy", isCogs: false, visibilityState: 2 },
];

describe("ExpenseCategoryIcon", () => {
  it("renders FreshBooks colors and dark-mode-safe CSS variable for COGS icons", () => {
    const travelHtml = renderToStaticMarkup(<ExpenseCategoryIcon category="Travel" />);
    expect(travelHtml).toContain('aria-hidden="true"');
    expect(travelHtml).toContain("#CBC540");

    const opOtherHtml = renderToStaticMarkup(
      <ExpenseCategoryIcon category="Other Expenses" isCogs={false} />,
    );
    expect(opOtherHtml).toContain("#F1A858");

    const cogsOtherHtml = renderToStaticMarkup(
      <ExpenseCategoryIcon category="Other Expenses" isCogs={true} />,
    );
    expect(cogsOtherHtml).toContain("var(--cat-cogs-icon)");
  });

  it.each([
    ["Travel", {}, "#CBC540"],
    ["Meals & Entertainment", {}, "#4E7CD5"],
    ["Other Expenses", { isCogs: false }, "#F1A858"],
    ["Other Expenses", { isCogs: true }, "var(--cat-cogs-icon)"],
    ["Rail Pass", { parentCategory: "Travel" }, "#CBC540"],
    ["Our own category", {}, "var(--text-muted)"],
  ])("gives the receipt card of %s %j a stripe in its icon's color", (category, group, color) => {
    const html = renderToStaticMarkup(
      <RecentReceiptCard
        category={category}
        {...group}
        merchant="Airline"
        date="Dec 21, 2026"
        amountFormatted="$10.00"
      />,
    );
    expect(html).toContain(`class="ui-portrait-topbar" style="background:${color}"`);
    expect(html).toContain(`style="color:${color};flex:none"`);
  });
});

describe("ExpenseCategoryPicker", () => {
  it("shows a colored icon in the trigger for a selected main category and no icon for a subcategory", () => {
    const mainHtml = renderToStaticMarkup(
      <ExpenseCategoryPicker categories={SAMPLE} value="1" onChange={() => {}} />,
    );
    expect(mainHtml).toContain("Travel");
    expect(mainHtml).toContain("#CBC540");
    expect(mainHtml).toContain('aria-haspopup="listbox"');

    const subHtml = renderToStaticMarkup(
      <ExpenseCategoryPicker categories={SAMPLE} value="2" onChange={() => {}} />,
    );
    expect(subHtml).toContain("Airfare");
    expect(subHtml).not.toContain("cat-opt-icon");
  });

  it("keeps an edited record's hidden category displayed in the trigger", () => {
    const hiddenHtml = renderToStaticMarkup(
      <ExpenseCategoryPicker categories={SAMPLE} value="6" keepHiddenId="6" onChange={() => {}} />,
    );
    expect(hiddenHtml).toContain("Hidden Legacy");
  });

  it("normalizes API rows with parentid, is_cogs, and vis_state from rawJson", () => {
    const items = normalizeExpenseCategoryRows([
      {
        sourceId: "42",
        title: "Airfare",
        rawJson: { parentid: 10, is_cogs: false, vis_state: 0 },
      },
      {
        sourceId: "43",
        title: "Cost of Billed Expenses",
        parentSourceId: "11",
        isCogs: true,
        visibilityState: 2,
        rawJson: {},
      },
    ]);
    expect(items).toEqual([
      { id: "42", name: "Airfare", parentSourceId: "10", isCogs: false, visibilityState: 0 },
      {
        id: "43",
        name: "Cost of Billed Expenses",
        parentSourceId: "11",
        isCogs: true,
        visibilityState: 2,
      },
    ]);
  });
});

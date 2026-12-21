import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useMediaQuery } from "../../lib/use-media-query";

/** The width of an invoice on its own page (`.ui-paper-sheet` in styles.css). */
const SHEET_WIDTH = 860;

/**
 * Shows the Brand Appearance sample invoice at its real width, scaled down to fit the column: in a
 * narrow column the sheet would switch to its phone layout. On a phone, where invoices use that
 * layout too, the sheet is left as it is.
 */
export function BrandPreviewFrame({ children }: { children: ReactNode }) {
  const phone = useMediaQuery("(max-width: 640px)");
  const frameRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: SHEET_WIDTH, height: 0 });

  // Before the first paint, so the sheet doesn't show at full size and then shrink.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const sheet = sheetRef.current;
    if (phone || !frame || !sheet) return;
    const measure = () => setSize({ width: frame.clientWidth, height: sheet.offsetHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    observer.observe(sheet);
    return () => observer.disconnect();
  }, [phone]);

  if (phone) return children;
  const scale = Math.min(1, size.width / SHEET_WIDTH);
  return (
    <div ref={frameRef} style={{ position: "relative", height: size.height * scale }}>
      <div
        ref={sheetRef}
        style={{
          position: "absolute",
          width: SHEET_WIDTH,
          transform: `scale(${scale})`,
          transformOrigin: "0 0",
        }}
      >
        {children}
      </div>
    </div>
  );
}

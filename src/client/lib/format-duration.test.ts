import { describe, expect, it } from "vite-plus/test";
import { formatDuration, formatHMM } from "./format";

// One rounding for logged time on every screen: Time Tracking's H:MM and the "2h 30m" of Projects,
// Clients, the Dashboard and Generate Invoice.
describe("durations", () => {
  it("round to the nearest minute, in both looks", () => {
    // 0.78 h is 2808 s: Time Tracking showed 0:47 while Projects cut it to 0h 46m.
    expect(formatHMM(2808)).toBe("0:47");
    expect(formatDuration(2808)).toBe("0h 47m");
    expect(formatDuration(9000)).toBe("2h 30m");
    expect(formatHMM(3599)).toBe("1:00");
    expect(formatDuration(3599)).toBe("1h 00m");
    expect(formatHMM(207315)).toBe("57:35");
    expect(formatDuration(207315)).toBe("57h 35m");
  });

  it("show logged time under a minute as a minute, and no time as zero", () => {
    // 15 s showed 0:01 in Time Tracking but 0h 00m in Generate Invoice.
    expect(formatHMM(15)).toBe("0:01");
    expect(formatDuration(15)).toBe("0h 01m");
    expect(formatHMM(0)).toBe("0:00");
    expect(formatDuration(0)).toBe("0h 00m");
    expect(formatDuration(null)).toBe("0h 00m");
  });
});

import { describe, expect, it } from "vitest";
import { calendarDay, dayRange, isPastDay, shortDate } from "./dates";

describe("dates", () => {
  it("shows a calendar day without shifting it by time zone", () => {
    expect(calendarDay("2026-12-19")).toMatch(/19/);
    expect(calendarDay("2026-12-19T00:00:00Z")).toMatch(/19.*2026|2026.*19/);
    expect(calendarDay("not a date")).toBe("not a date");
  });
  it("leaves the first year out of a range within one year, and keeps both across years", () => {
    expect(dayRange("2026-12-07", "2026-12-20").match(/2026/g)).toHaveLength(1);
    expect(dayRange("2026-12-21", "2027-01-03")).toMatch(/2026.*2027/);
  });
  it("knows a past day from today and a future day", () => {
    const now = new Date("2026-12-07T15:00:00Z");
    expect(isPastDay("2026-11-30T00:00:00Z", now)).toBe(true);
    expect(isPastDay("2026-12-07", now)).toBe(false);
    expect(isPastDay("2026-12-19", now)).toBe(false);
  });
  it("gives the input back when it is not a date", () => {
    expect(shortDate("soon")).toBe("soon");
  });
});

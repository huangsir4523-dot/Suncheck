import { describe, expect, it } from "vitest";
import { formatHour, formatTime } from "./formatters";

describe("cached date/time formatters", () => {
  const sample = new Date("2026-09-30T04:15:00.000Z");

  it("formats times and hours for valid timezones", () => {
    expect(formatTime(sample, "en", "UTC")).toBe("04:15");
    expect(formatTime(sample, "zh", "Asia/Shanghai")).toBe("12:15");
    expect(formatTime(sample, "en", "UTC", true)).toContain("04:15");
    expect(formatHour(sample, "zh", "Asia/Shanghai")).toContain("12");
  });

  it("falls back safely instead of throwing on invalid timezones", () => {
    expect(() => formatTime(sample, "en", "Not/AZone")).not.toThrow();
    expect(() => formatHour(sample, "zh", "Invalid/Zone")).not.toThrow();
    expect(formatTime(sample, "en", "Not/AZone")).toMatch(/^\d{2}:\d{2}$/);
  });

  it("returns placeholder for invalid Date instances", () => {
    expect(formatTime(new Date("invalid"), "en", "UTC")).toBe("--");
    expect(formatHour(new Date("invalid"), "zh", "UTC")).toBe("--");
  });

  it("reuses cached Intl.DateTimeFormat instances across repeated calls", () => {
    const Original = Intl.DateTimeFormat;
    let constructions = 0;
    const Spy = function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      constructions += 1;
      return new Original(...args);
    } as unknown as typeof Intl.DateTimeFormat;
    Intl.DateTimeFormat = Spy;
    try {
      const first = formatTime(sample, "en", "America/New_York");
      const second = formatTime(new Date("2026-09-30T05:15:00.000Z"), "en", "America/New_York");
      expect(first).toBe("00:15");
      expect(second).toBe("01:15");
      expect(constructions).toBe(1);
    } finally {
      Intl.DateTimeFormat = Original;
    }
  });
});

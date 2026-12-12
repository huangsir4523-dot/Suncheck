import type { Language } from "../types";

const MAX_FORMATTER_CACHE_SIZE = 64;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getCachedFormatter(
  locale: string,
  options: Intl.DateTimeFormatOptions,
  cacheKey: string
): Intl.DateTimeFormat {
  const cached = formatterCache.get(cacheKey);
  if (cached) return cached;

  const formatter = new Intl.DateTimeFormat(locale, options);
  if (formatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = formatterCache.keys().next().value;
    if (oldestKey !== undefined) formatterCache.delete(oldestKey);
  }
  formatterCache.set(cacheKey, formatter);
  return formatter;
}

function formatWithFallback(
  date: Date,
  language: Language,
  baseOptions: Intl.DateTimeFormatOptions,
  variant: string,
  timeZone?: string
): string {
  if (Number.isNaN(date.getTime())) return "--";
  const locale = language === "zh" ? "zh-CN" : "en-US";
  if (timeZone) {
    try {
      const formatter = getCachedFormatter(locale, { ...baseOptions, timeZone }, `${locale}|${variant}|${timeZone}`);
      return formatter.format(date);
    } catch {
      // Fall back to the browser's local timezone when an unrecognized zone is provided.
    }
  }
  const formatter = getCachedFormatter(locale, baseOptions, `${locale}|${variant}|local`);
  return formatter.format(date);
}

const TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
};

const WEEKDAY_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
};

const HOUR_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: "2-digit"
};

export function formatTime(date: Date, language: Language, timeZone?: string, includeWeekday = false): string {
  return formatWithFallback(
    date,
    language,
    includeWeekday ? WEEKDAY_TIME_OPTIONS : TIME_OPTIONS,
    includeWeekday ? "weekday-time" : "time",
    timeZone
  );
}

export function formatHour(date: Date, language: Language, timeZone?: string): string {
  return formatWithFallback(date, language, HOUR_OPTIONS, "hour", timeZone);
}

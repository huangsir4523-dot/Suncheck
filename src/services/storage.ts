import { detectLanguage } from "../i18n";
import { getUsableWeather } from "../domain/weather";
import {
  sanitizeDailyLog,
  sanitizeExposure,
  sanitizeLocation,
  sanitizeSettings,
  sanitizeStoredWeather,
  sanitizeWeatherSnapshot
} from "../security/validation";
import type { DailySunscreenLog, ExposureContext, SavedLocation, SunscreenEvent, UserSettings, WeatherSnapshot } from "../types";

export const STORAGE_KEYS = {
  settings: "suncheck:settings",
  exposure: "suncheck:exposure",
  favorites: "suncheck:favorites",
  location: "suncheck:last-location",
  logPrefix: "suncheck:log:",
  weather: "suncheck:weather"
} as const;

const MAX_CACHED_WEATHER_PLACES = 6;
const LOG_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

let eventIdSeq = 0;

interface CachedWeatherEntry {
  key: string;
  snapshot: WeatherSnapshot;
}

export const defaultSettings: UserSettings = {
  language: detectLanguage(),
  theme: "light",
  sensitivity: "normal",
  sunscreenType: "unsure"
};

export const defaultExposure: ExposureContext = {
  place: "outdoor",
  nearWindow: false,
  expectedOutdoorMinutes: 30,
  sweatingOrSwimming: false
};

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage may be disabled or full; keep the current session usable.
  }
}

function parseDateKeyMs(dateKey: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const [year, month, day] = dateKey.split("-").map(Number);
  const utc = Date.UTC(year, month - 1, day);
  return Number.isFinite(utc) ? utc : null;
}

function pruneOldLogs(referenceDateKey: string): void {
  const referenceMs = parseDateKeyMs(referenceDateKey);
  if (referenceMs === null) return;
  try {
    const staleKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(STORAGE_KEYS.logPrefix)) continue;
      const datePart = key.slice(STORAGE_KEYS.logPrefix.length);
      const entryMs = parseDateKeyMs(datePart);
      if (entryMs !== null && referenceMs - entryMs > LOG_RETENTION_DAYS * DAY_MS) {
        staleKeys.push(key);
      }
    }
    for (const key of staleKeys) {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

function nextEventId(timestampMs: number): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  eventIdSeq += 1;
  return `${timestampMs}-${eventIdSeq}`;
}

export function todayKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function loadSettings(): UserSettings {
  return sanitizeSettings(readJson(STORAGE_KEYS.settings), defaultSettings);
}

export function saveSettings(settings: UserSettings): void {
  writeJson(STORAGE_KEYS.settings, sanitizeSettings(settings, defaultSettings));
}

export function loadExposure(): ExposureContext {
  return sanitizeExposure(readJson(STORAGE_KEYS.exposure), defaultExposure);
}

export function saveExposure(exposure: ExposureContext): void {
  writeJson(STORAGE_KEYS.exposure, sanitizeExposure(exposure, defaultExposure));
}

export function loadFavorites(): SavedLocation[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.favorites) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.map(sanitizeLocation).filter((location): location is SavedLocation => Boolean(location)).slice(0, 3);
  } catch {
    return [];
  }
}

export function saveFavorites(favorites: SavedLocation[]): void {
  writeJson(
    STORAGE_KEYS.favorites,
    favorites.map(sanitizeLocation).filter((location): location is SavedLocation => Boolean(location)).slice(0, 3)
  );
}

export function loadLastLocation(): SavedLocation | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.location);
    return raw ? sanitizeLocation(JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

export function saveLastLocation(location: SavedLocation): void {
  const safeLocation = sanitizeLocation(location);
  if (safeLocation) writeJson(STORAGE_KEYS.location, safeLocation);
}

export function loadTodayLog(date = new Date()): DailySunscreenLog {
  const key = todayKey(date);
  const fallback = { date: key, events: [] };
  try {
    const raw = localStorage.getItem(`${STORAGE_KEYS.logPrefix}${key}`);
    return raw ? sanitizeDailyLog(JSON.parse(raw) as unknown, fallback) : fallback;
  } catch {
    return fallback;
  }
}

export function saveTodayLog(log: DailySunscreenLog): void {
  const safeLog = sanitizeDailyLog(log, { date: log.date, events: [] });
  writeJson(`${STORAGE_KEYS.logPrefix}${safeLog.date}`, safeLog);
  pruneOldLogs(safeLog.date);
}

export function addSunscreenEvent(date = new Date(), currentLog?: DailySunscreenLog): DailySunscreenLog {
  const stored = loadTodayLog(date);
  // Preserve in-session events if storage writes are blocked or full.
  const base =
    currentLog && currentLog.date === stored.date && currentLog.events.length > stored.events.length
      ? sanitizeDailyLog(currentLog, stored)
      : stored;
  const event: SunscreenEvent = {
    id: nextEventId(date.getTime()),
    timestamp: date.toISOString(),
    type: base.events.length === 0 ? "applied" : "reapplied"
  };
  const nextLog = { ...base, events: [...base.events, event] };
  saveTodayLog(nextLog);
  return nextLog;
}

export function clearTodayLog(date = new Date()): DailySunscreenLog {
  const log = { date: todayKey(date), events: [] };
  saveTodayLog(log);
  return log;
}

/** Weather is cached per place; coordinates are rounded so a renamed GPS fix keeps its cache. */
export function weatherKey(location: Pick<SavedLocation, "latitude" | "longitude">): string {
  return `${location.latitude.toFixed(2)},${location.longitude.toFixed(2)}`;
}

function readCachedWeatherEntries(): CachedWeatherEntry[] {
  const raw = readJson(STORAGE_KEYS.weather);
  if (typeof raw !== "object" || raw === null) return [];

  const record = raw as { key?: unknown; snapshot?: unknown; entries?: unknown };
  const candidates: Array<{ key?: unknown; snapshot?: unknown }> = Array.isArray(record.entries)
    ? record.entries.filter((entry): entry is { key?: unknown; snapshot?: unknown } => typeof entry === "object" && entry !== null)
    : [{ key: record.key, snapshot: record.snapshot }];

  const entries: CachedWeatherEntry[] = [];
  const seenKeys = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate.key !== "string" || !candidate.key || seenKeys.has(candidate.key)) continue;
    const snapshot = sanitizeStoredWeather(candidate.snapshot);
    if (!snapshot) continue;
    seenKeys.add(candidate.key);
    entries.push({ key: candidate.key, snapshot });
  }
  return entries;
}

export function loadCachedWeather(location: SavedLocation, now = new Date()): WeatherSnapshot | null {
  const targetKey = weatherKey(location);
  const entry = readCachedWeatherEntries().find((candidate) => candidate.key === targetKey);
  if (!entry) return null;
  return getUsableWeather(entry.snapshot, now);
}

export function saveCachedWeather(location: SavedLocation, snapshot: WeatherSnapshot): void {
  const key = weatherKey(location);
  const safeSnapshot = sanitizeWeatherSnapshot(snapshot);
  const refDate = new Date(safeSnapshot.fetchedAt);
  const referenceNow = Number.isNaN(refDate.getTime()) ? new Date() : refDate;
  const previous = readCachedWeatherEntries().filter(
    (entry) => entry.key !== key && getUsableWeather(entry.snapshot, referenceNow) !== null
  );
  const nextEntries = [{ key, snapshot: safeSnapshot }, ...previous].slice(0, MAX_CACHED_WEATHER_PLACES);
  writeJson(STORAGE_KEYS.weather, { version: 2, entries: nextEntries });
}

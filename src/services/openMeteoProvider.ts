import type { Language, SavedLocation, SearchResult, UvPoint, WeatherSnapshot } from "../types";
import { getUvAt } from "../domain/uvForecast";
import { safeCityInput, safeDisplayText } from "../security/sanitize";
import { isValidLatitude, isValidLongitude, safeTimeZone, sanitizeLocation, sanitizeUvValue, sanitizeWeatherSnapshot } from "../security/validation";

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
// Primary Open-Meteo UV host (ECMWF CAMS model): instant timestamps with aerosol, ozone, elevation, and cloud attenuation.
const AIR_QUALITY_URL = "https://air-quality-api.open-meteo.com/v1/air-quality";
const GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const REVERSE_GEOCODING_URL = "https://api.bigdatacloud.net/data/reverse-geocode-client";
// One timeout per attempt: a quick first try, then a more patient retry for slow mobile networks.
export const WEATHER_ATTEMPT_TIMEOUTS_MS = [8_000, 12_000] as const;
export const FALLBACK_TIMEOUT_MS = 10_000;
export const RETRY_DELAY_MS = 700;
const MAX_RETRY_AFTER_MS = 5_000;
const REVERSE_GEOCODING_TIMEOUT_MS = 8_000;
const HOUR_MS = 60 * 60 * 1000;
/** Tolerate small device clock lag relative to remote server time without accepting future readings. */
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const CITY_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CITY_CACHE_ENTRIES = 24;

interface CityCacheEntry {
  cachedAt: number;
  results: SearchResult[];
}

const citySearchCache = new Map<string, CityCacheEntry>();

export function clearProviderCaches(): void {
  citySearchCache.clear();
}

interface ForecastResponse {
  timezone?: string;
  utc_offset_seconds?: number;
  current?: {
    time?: string | number;
    temperature_2m?: number;
    weather_code?: number;
    uv_index?: number;
  };
  hourly?: {
    time?: Array<string | number>;
    uv_index?: Array<number | null>;
  };
}

interface GeocodingResponse {
  results?: Array<{
    id?: number | string;
    name?: string;
    country?: string;
    admin1?: string;
    latitude?: number;
    longitude?: number;
    population?: number;
  }>;
}

interface ReverseGeocodingResponse {
  city?: string;
  locality?: string;
  principalSubdivision?: string;
  countryName?: string;
  latitude?: number;
  longitude?: number;
  lookupSource?: string;
}

interface AirQualityResponse {
  timezone?: string;
  current?: {
    time?: string | number;
    uv_index?: number;
  };
  hourly?: {
    time?: Array<string | number>;
    uv_index?: Array<number | null>;
  };
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(`Request failed: ${status}`);
    this.name = "HttpError";
  }
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError")
  );
}

function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  }
  return undefined;
}

function isRetryable(error: unknown): boolean {
  // Network errors and timeouts are worth another try; most 4xx responses are not.
  if (error instanceof HttpError) return error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500;
  return true;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchJson(url: URL, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) throw createAbortError();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
      throw new HttpError(response.status, retryAfterMs);
    }
    return await response.json();
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function fetchJsonWithRetry(
  url: URL,
  timeouts: readonly number[] = WEATHER_ATTEMPT_TIMEOUTS_MS,
  signal?: AbortSignal
): Promise<unknown> {
  let lastError: unknown = new Error("Request was not attempted");
  for (let attempt = 0; attempt < timeouts.length; attempt++) {
    if (signal?.aborted) throw createAbortError();
    if (attempt > 0) {
      const baseDelay = RETRY_DELAY_MS * attempt;
      const retryAfterMs = lastError instanceof HttpError ? lastError.retryAfterMs : undefined;
      const delay = retryAfterMs !== undefined ? Math.max(baseDelay, retryAfterMs) : baseDelay;
      await wait(delay, signal);
    }
    try {
      return await fetchJson(url, timeouts[attempt], signal);
    } catch (error) {
      if (signal?.aborted) throw createAbortError();
      lastError = error;
      console.warn(`[Suncheck] Request attempt ${attempt + 1}/${timeouts.length} failed`, url.hostname, error);
      if (!isRetryable(error)) break;
    }
  }
  throw lastError;
}

function parseHourlyUv(
  hourly: { time?: Array<string | number>; uv_index?: Array<number | null> } | undefined,
  timeOffsetMs = 0
): UvPoint[] {
  const times = Array.isArray(hourly?.time) ? hourly.time : [];
  const uvValues = Array.isArray(hourly?.uv_index) ? hourly.uv_index : [];
  return times
    .map((time, index) => ({
      time: forecastTime(time, timeOffsetMs),
      uvIndex: sanitizeUvValue(uvValues[index])
    }))
    .filter((point): point is UvPoint => point.time !== null);
}

function hasUv(points: UvPoint[]): boolean {
  return points.some((point) => point.uvIndex !== null);
}

function assertValidLocation(location: SavedLocation): void {
  if (!isValidLatitude(location.latitude) || !isValidLongitude(location.longitude)) {
    throw new Error("Invalid location coordinates");
  }
}

function freshCurrentUv(current: { time?: string | number; uv_index?: number } | undefined, now: Date): number | null {
  const currentTime = forecastTime(current?.time);
  const currentAge = currentTime ? now.getTime() - new Date(currentTime).getTime() : Number.POSITIVE_INFINITY;
  return currentAge >= -CLOCK_SKEW_TOLERANCE_MS && currentAge < HOUR_MS ? sanitizeUvValue(current?.uv_index) : null;
}

function forecastTime(value: unknown, offsetMs = 0): string | null {
  // Unix seconds are requested; ISO strings must carry a timezone to be unambiguous.
  if (typeof value !== "number" &&
      (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value))) return null;
  const parsed = new Date(typeof value === "number" ? value * 1000 : value);
  if (!Number.isFinite(parsed.getTime())) return null;
  const shifted = new Date(parsed.getTime() + offsetMs);
  return Number.isFinite(shifted.getTime()) ? shifted.toISOString() : null;
}

function locationUrl(base: string, location: SavedLocation): URL {
  const url = new URL(base);
  url.searchParams.set("latitude", String(location.latitude));
  url.searchParams.set("longitude", String(location.longitude));
  url.searchParams.set("forecast_days", "3");
  url.searchParams.set("timezone", "auto");
  url.searchParams.set("timeformat", "unixtime");
  return url;
}

export async function fetchWeather(location: SavedLocation, signal?: AbortSignal): Promise<WeatherSnapshot> {
  assertValidLocation(location);
  if (signal?.aborted) throw createAbortError();
  const camsUrl = locationUrl(AIR_QUALITY_URL, location);
  camsUrl.searchParams.set("current", "uv_index");
  camsUrl.searchParams.set("hourly", "uv_index");

  const forecastUrl = locationUrl(FORECAST_URL, location);
  forecastUrl.searchParams.set("current", "temperature_2m,weather_code,uv_index");
  forecastUrl.searchParams.set("hourly", "uv_index");

  const [camsOutcome, forecastOutcome] = await Promise.allSettled([
    fetchJsonWithRetry(camsUrl, WEATHER_ATTEMPT_TIMEOUTS_MS, signal),
    fetchJsonWithRetry(forecastUrl, WEATHER_ATTEMPT_TIMEOUTS_MS, signal)
  ]);
  if (signal?.aborted) throw createAbortError();
  if (camsOutcome.status === "rejected" && forecastOutcome.status === "rejected") {
    throw camsOutcome.reason;
  }

  const camsData =
    camsOutcome.status === "fulfilled" && typeof camsOutcome.value === "object" && camsOutcome.value !== null
      ? (camsOutcome.value as AirQualityResponse)
      : null;
  const forecastData =
    forecastOutcome.status === "fulfilled" && typeof forecastOutcome.value === "object" && forecastOutcome.value !== null
      ? (forecastOutcome.value as ForecastResponse)
      : null;

  const now = new Date();
  const camsHourlyUv = parseHourlyUv(camsData?.hourly, 0);
  const camsCurrentUv = freshCurrentUv(camsData?.current, now);
  // Open-Meteo /v1/forecast hourly UV is a preceding-hour mean [T - 1h, T], so shift timestamps back 1 hour.
  const forecastHourlyUv = parseHourlyUv(forecastData?.hourly, -HOUR_MS);
  const forecastCurrentUv = freshCurrentUv(forecastData?.current, now);

  const camsNowUv = sanitizeUvValue(getUvAt(camsHourlyUv, now)) ?? camsCurrentUv;
  const forecastNowUv = forecastCurrentUv ?? sanitizeUvValue(getUvAt(forecastHourlyUv, now));
  const useCamsUv = camsNowUv !== null || (hasUv(camsHourlyUv) && forecastNowUv === null);
  const useForecastUv = !useCamsUv && (forecastNowUv !== null || hasUv(forecastHourlyUv));
  if (!useCamsUv && !useForecastUv) {
    if (camsOutcome.status === "rejected") throw camsOutcome.reason;
    if (forecastOutcome.status === "rejected") throw forecastOutcome.reason;
  }

  const uvSource: WeatherSnapshot["uvSource"] = useForecastUv ? "forecast" : "airQuality";
  const hourlyUv = useForecastUv ? forecastHourlyUv : camsHourlyUv.length > 0 ? camsHourlyUv : forecastHourlyUv;
  const uvIndex = useForecastUv ? forecastNowUv : camsNowUv;
  const timezone = safeTimeZone(safeDisplayText(forecastData?.timezone)) ?? safeTimeZone(safeDisplayText(camsData?.timezone));

  return sanitizeWeatherSnapshot({
    uvIndex,
    weatherCode: forecastData?.current?.weather_code ?? null,
    temperatureC: forecastData?.current?.temperature_2m ?? null,
    fetchedAt: now.toISOString(),
    timezone,
    uvSource,
    hourlyUv
  });
}

function geocodingUrl(name: string, language: Language): URL {
  const url = new URL(GEOCODING_URL);
  url.searchParams.set("name", name);
  url.searchParams.set("count", "8");
  url.searchParams.set("language", language);
  url.searchParams.set("format", "json");
  return url;
}

export async function searchCities(query: string, language: Language, signal?: AbortSignal): Promise<SearchResult[]> {
  const cityInput = safeCityInput(query);
  if (!cityInput) return [];
  if (signal?.aborted) throw createAbortError();

  const cacheKey = `${language}:${cityInput.toLowerCase()}`;
  const cached = citySearchCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < CITY_CACHE_TTL_MS) {
    // Move to most-recently-used position.
    citySearchCache.delete(cacheKey);
    citySearchCache.set(cacheKey, cached);
    return cached.results.map((item) => ({ ...item }));
  }

  // Open-Meteo Geocoding exact-matches bare 2–4 character Chinese names while GeoNames stores many cities with a trailing 市.
  const queryCitySuffix = /^[\p{Script=Han}]{2,4}$/u.test(cityInput) && !/[市区县州省镇乡旗盟]$/u.test(cityInput);
  let rawResults: NonNullable<GeocodingResponse["results"]> = [];
  if (queryCitySuffix) {
    const outcomes = await Promise.allSettled([
      fetchJsonWithRetry(geocodingUrl(cityInput, language), WEATHER_ATTEMPT_TIMEOUTS_MS, signal),
      fetchJsonWithRetry(geocodingUrl(`${cityInput}市`, language), WEATHER_ATTEMPT_TIMEOUTS_MS, signal)
    ]);
    if (signal?.aborted) throw createAbortError();
    const fulfilled = outcomes.filter((outcome): outcome is PromiseFulfilledResult<unknown> => outcome.status === "fulfilled");
    if (fulfilled.length === 0) {
      throw (outcomes[0] as PromiseRejectedResult).reason;
    }
    for (const outcome of fulfilled) {
      const data = typeof outcome.value === "object" && outcome.value !== null ? (outcome.value as GeocodingResponse) : null;
      if (Array.isArray(data?.results)) rawResults.push(...data.results);
    }
  } else {
    const raw = await fetchJsonWithRetry(geocodingUrl(cityInput, language), WEATHER_ATTEMPT_TIMEOUTS_MS, signal);
    const data = typeof raw === "object" && raw !== null ? (raw as GeocodingResponse) : null;
    rawResults = Array.isArray(data?.results) ? data.results : [];
  }

  const ranked: Array<{ item: SearchResult; population: number }> = [];
  const seenIds = new Set<string>();

  for (const result of rawResults) {
    if (typeof result !== "object" || result === null) continue;
    const latitude = result.latitude;
    const longitude = result.longitude;
    if (!isValidLatitude(latitude) || !isValidLongitude(longitude)) continue;
    const name = safeDisplayText(result.name);
    if (!name) continue;
    const id = safeDisplayText(result.id) || `${latitude}:${longitude}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const country = safeDisplayText(result.country);
    const admin1 = safeDisplayText(result.admin1);
    const population = typeof result.population === "number" && Number.isFinite(result.population) ? result.population : -1;

    ranked.push({
      item: {
        id,
        name,
        ...(country ? { country } : {}),
        ...(admin1 ? { admin1 } : {}),
        latitude,
        longitude
      },
      population
    });
  }

  if (queryCitySuffix) {
    ranked.sort((left, right) => right.population - left.population);
  }
  const results = ranked.slice(0, 8).map((entry) => entry.item);

  if (citySearchCache.size >= MAX_CITY_CACHE_ENTRIES) {
    const oldestKey = citySearchCache.keys().next().value;
    if (oldestKey !== undefined) citySearchCache.delete(oldestKey);
  }
  citySearchCache.set(cacheKey, { cachedAt: Date.now(), results });

  return results.map((item) => ({ ...item }));
}

export async function reverseGeocodeLocation(
  location: SavedLocation,
  language: Language,
  signal?: AbortSignal
): Promise<SavedLocation | null> {
  assertValidLocation(location);
  if (signal?.aborted) throw createAbortError();
  const url = new URL(REVERSE_GEOCODING_URL);
  url.searchParams.set("latitude", String(location.latitude));
  url.searchParams.set("longitude", String(location.longitude));
  url.searchParams.set("localityLanguage", language === "zh" ? "zh" : "en");

  const raw = await fetchJson(url, REVERSE_GEOCODING_TIMEOUT_MS, signal);
  const data = typeof raw === "object" && raw !== null ? (raw as ReverseGeocodingResponse) : {};
  const cityName = safeDisplayText(data.city || data.locality || data.principalSubdivision);

  if (!cityName) return null;

  return sanitizeLocation({
    ...location,
    name: cityName,
    admin1: safeDisplayText(data.principalSubdivision) || undefined,
    country: safeDisplayText(data.countryName) || undefined,
    source: "gps"
  });
}

export function locationFromGeolocation(position: GeolocationPosition): SavedLocation {
  const location = sanitizeLocation({
    id: `gps:${Math.round(position.coords.latitude * 1000)}:${Math.round(position.coords.longitude * 1000)}`,
    name: "GPS",
    latitude: position.coords.latitude,
    longitude: position.coords.longitude,
    source: "gps"
  });
  if (!location) throw new Error("Invalid browser geolocation coordinates");
  return location;
}

export function savedLocationFromSearch(result: SearchResult): SavedLocation {
  const location = sanitizeLocation({
    ...result,
    source: "manual"
  });
  if (!location) throw new Error("Invalid city search result");
  return location;
}

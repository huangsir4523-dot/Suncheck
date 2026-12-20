import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearProviderCaches, fetchWeather, isAbortError, searchCities } from "./openMeteoProvider";
import type { SavedLocation } from "../types";

function jsonResponse(data: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => data
  } as Response;
}

describe("Open-Meteo provider hardening", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    clearProviderCaches();
    vi.restoreAllMocks();
  });

  it("encodes and limits city search input before calling the API", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ results: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await searchCities(' New York<script>bad</script> "><img src=x onerror=alert(1)>'.repeat(8), "en");

    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get("name")).toHaveLength(80);
    expect(String(fetchMock.mock.calls[0][0])).toContain("name=");
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("<script>");
  });

  it("sanitizes HTML-like API city names and filters invalid coordinates", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          results: [
            {
              id: 1,
              name: "New York<script>bad</script>",
              admin1: "<svg onload=alert(1)>",
              country: "US",
              latitude: 40.7128,
              longitude: -74.006
            },
            {
              id: 2,
              name: "Bad",
              latitude: Number.NaN,
              longitude: 10
            },
            {
              id: 3,
              name: "Outside",
              latitude: 91,
              longitude: 10
            }
          ]
        })
      )
    );

    const results = await searchCities("New York", "en");
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe("New York‹script›bad‹/script›");
    expect(results[0].admin1).toBe("‹svg onload＝alert(1)›");
  });

  it("rejects invalid location coordinates before weather fetch", async () => {
    const location = {
      id: "bad",
      name: "Bad",
      latitude: Number.POSITIVE_INFINITY,
      longitude: 0,
      source: "manual"
    } as SavedLocation;

    await expect(fetchWeather(location)).rejects.toThrow("Invalid location coordinates");
  });

  it("returns fallback UV data instead of crashing on malformed weather response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          current: {
            temperature_2m: Number.NaN,
            weather_code: Number.POSITIVE_INFINITY,
            uv_index: "bad"
          },
          hourly: {
            time: ["2026-07-09T12:00:00Z"],
            uv_index: [Number.NaN]
          }
        })
      )
    );

    const weather = await fetchWeather({
      id: "nyc",
      name: "New York",
      latitude: 40.7128,
      longitude: -74.006,
      source: "manual"
    });

    expect(weather.uvIndex).toBeNull();
    expect(weather.weatherCode).toBeNull();
    expect(weather.temperatureC).toBeNull();
    expect(weather.hourlyUv[0].uvIndex).toBeNull();
  });

  it("requests timezone-safe timestamps and converts them to ISO instants", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        timezone: "Asia/Shanghai",
        current: { uv_index: 5.2 },
        hourly: { time: [1784649600], uv_index: [4.8] }
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const weather = await fetchWeather({
      id: "beijing",
      name: "Beijing",
      latitude: 39.9042,
      longitude: 116.4074,
      source: "manual"
    });

    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get("timeformat")).toBe("unixtime");
    expect(weather.timezone).toBe("Asia/Shanghai");
    expect(weather.hourlyUv[0].time).toBe("2026-07-21T16:00:00.000Z");
  });

  it("does not substitute stale or future UV for the current hour", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T04:30:00Z"));
    const city: SavedLocation = { id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" };
    vi.stubGlobal("fetch", vi.fn(async (url: URL) =>
      String(url).includes("air-quality")
        ? jsonResponse({
            current: { time: "2026-09-30T02:00:00Z", uv_index: 9 },
            hourly: { time: ["2026-09-30T03:00:00Z", "2026-09-30T05:00:00Z"], uv_index: [8, 7] }
          })
        : jsonResponse({
            // Forecast timestamps are preceding-hour means, so 04:00Z is [03:00Z, 04:00Z) and 06:00Z is [05:00Z, 06:00Z).
            current: { time: "2026-09-30T02:00:00Z", uv_index: 9 },
            hourly: { time: ["2026-09-30T04:00:00Z", "2026-09-30T06:00:00Z"], uv_index: [8, 7] }
          })
    ));
    expect((await fetchWeather(city)).uvIndex).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      hourly: { time: ["2026-09-30T04:00:00Z"], uv_index: [4.2] }
    })));
    expect((await fetchWeather(city)).uvIndex).toBe(4.2);
  });

  it("drops invalid timestamps without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      hourly: { time: [Infinity, 1e30, "bad", "2026-09-30T04:00", "2026-09-30T04:00:00Z"], uv_index: [1, 2, 3, 4, 5] }
    })));
    const weather = await fetchWeather({ id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" });
    expect(weather.hourlyUv).toEqual([{ time: "2026-09-30T04:00:00.000Z", uvIndex: 5 }]);
  });

  it("retries stalled parallel weather and CAMS requests before giving up", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: URL, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    vi.stubGlobal("fetch", fetchMock);
    const request = fetchWeather({ id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" });
    const assertion = expect(request).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(8_000 + 700 + 12_000);
    await assertion;
    const hosts = fetchMock.mock.calls.map((call) => new URL(String(call[0])).hostname);
    expect(hosts.filter((host) => host === "air-quality-api.open-meteo.com")).toHaveLength(2);
    expect(hosts.filter((host) => host === "api.open-meteo.com")).toHaveLength(2);
  });

  it("recovers when the first CAMS UV attempt fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T04:30:00Z"));
    let airQualityCalls = 0;
    const fetchMock = vi.fn(async (url: URL) => {
      if (String(url).includes("air-quality")) {
        airQualityCalls += 1;
        if (airQualityCalls === 1) throw new TypeError("Failed to fetch");
        return jsonResponse({ hourly: { time: ["2026-09-30T04:00:00Z"], uv_index: [6.1] } });
      }
      return jsonResponse({ current: { temperature_2m: 20, weather_code: 0 } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const request = fetchWeather({ id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" });
    await vi.advanceTimersByTimeAsync(700);
    const weather = await request;
    expect(airQualityCalls).toBe(2);
    expect(weather.uvIndex).toBe(6.1);
    expect(weather.uvSource).toBe("airQuality");
  });

  it("does not retry a request the server rejected as invalid", async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({}) }) as Response);
    vi.stubGlobal("fetch", fetchMock);
    await expect(searchCities("Paris", "en")).rejects.toThrow("Request failed: 400");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses the air-quality UV forecast when the main forecast is down", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T04:30:00Z"));
    const fetchMock = vi.fn(async (url: URL) =>
      String(url).includes("air-quality")
        ? jsonResponse({ timezone: "Asia/Shanghai", hourly: { time: ["2026-09-30T04:00:00Z"], uv_index: [7.3] } })
        : ({ ok: false, status: 503, json: async () => ({}) } as Response)
    );
    vi.stubGlobal("fetch", fetchMock);
    const request = fetchWeather({ id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" });
    await vi.advanceTimersByTimeAsync(700);
    const weather = await request;
    expect(weather.uvIndex).toBe(7.3);
    expect(weather.uvSource).toBe("airQuality");
    expect(weather.timezone).toBe("Asia/Shanghai");
    expect(weather.weatherCode).toBeNull();
  });

  it("fills missing forecast UV from the air-quality endpoint", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T04:30:00Z"));
    vi.stubGlobal("fetch", vi.fn(async (url: URL) =>
      String(url).includes("air-quality")
        ? jsonResponse({ hourly: { time: ["2026-09-30T04:00:00Z"], uv_index: [3.4] } })
        : jsonResponse({ current: { temperature_2m: 21, weather_code: 1 }, hourly: { time: ["2026-09-30T04:00:00Z"], uv_index: [null] } })
    ));
    const weather = await fetchWeather({ id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" });
    expect(weather.uvIndex).toBe(3.4);
    expect(weather.temperatureC).toBe(21);
    expect(weather.uvSource).toBe("airQuality");
  });

  it("ignores a time zone the browser cannot use", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ timezone: "Not/AZone", hourly: { time: [], uv_index: [] } })));
    const weather = await fetchWeather({ id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" });
    expect(weather.timezone).toBeUndefined();
  });

  it("aborts in-flight weather requests immediately without retrying or calling fallback", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(
      (_url: URL, options: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchWeather(
      { id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" },
      controller.signal
    );
    controller.abort();

    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(isAbortError(caught)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("tolerates small server clock skew while still rejecting far-future current readings", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T04:30:00Z"));
    const city: SavedLocation = { id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" };

    // 2 minutes ahead (small client clock lag): accepted.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          current: { time: "2026-09-30T04:32:00Z", uv_index: 5.5 },
          hourly: { time: ["2026-09-30T05:00:00Z"], uv_index: [6] }
        })
      )
    );
    expect((await fetchWeather(city)).uvIndex).toBe(5.5);

    // 1 hour ahead (genuinely future): still rejected.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) =>
        String(url).includes("air-quality")
          ? jsonResponse({
              current: { time: "2026-09-30T05:30:00Z", uv_index: 9.0 },
              hourly: { time: ["2026-09-30T05:00:00Z"], uv_index: [6] }
            })
          : jsonResponse({
              // Preceding-hour mean at 06:00Z represents [05:00Z, 06:00Z), still in the future at 04:30Z.
              current: { time: "2026-09-30T05:30:00Z", uv_index: 9.0 },
              hourly: { time: ["2026-09-30T06:00:00Z"], uv_index: [6] }
            })
      )
    );
    expect((await fetchWeather(city)).uvIndex).toBeNull();
  });

  it("caches successful city searches briefly, deduplicates IDs, and handles non-array results", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        results: [
          { id: 10, name: "Tokyo", country: "Japan", latitude: 35.68, longitude: 139.69 },
          { id: 10, name: "Tokyo Duplicate", country: "Japan", latitude: 35.68, longitude: 139.69 }
        ]
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = await searchCities("Tokyo", "en");
    const second = await searchCities("tokyo", "en");
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ results: "unexpected" })));
    expect(await searchCities("Malformia", "en")).toEqual([]);
  });

  it("respects numeric Retry-After headers on 429 responses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T04:30:00Z"));
    let airQualityCalls = 0;
    const fetchMock = vi.fn(async (url: URL) => {
      if (String(url).includes("air-quality")) {
        airQualityCalls += 1;
        if (airQualityCalls === 1) {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ "retry-after": "2" }),
            json: async () => ({})
          } as Response;
        }
        return jsonResponse({ hourly: { time: ["2026-09-30T04:00:00Z"], uv_index: [4.4] } });
      }
      return jsonResponse({ current: { temperature_2m: 19, weather_code: 1 } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchWeather({ id: "test", name: "Test", latitude: 1, longitude: 1, source: "manual" });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(airQualityCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    const weather = await pending;
    expect(airQualityCalls).toBe(2);
    expect(weather.uvIndex).toBe(4.4);
  });

  it("prefers interpolated CAMS UV over inflated forecast UV while keeping forecast weather", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T05:30:00Z"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) =>
        String(url).includes("air-quality")
          ? jsonResponse({
              timezone: "Asia/Shanghai",
              current: { time: "2026-12-20T05:00:00Z", uv_index: 1.5 },
              hourly: { time: ["2026-12-20T05:00:00Z", "2026-12-20T06:00:00Z"], uv_index: [1.5, 0.9] }
            })
          : jsonResponse({
              timezone: "Asia/Shanghai",
              current: { time: "2026-12-20T05:00:00Z", temperature_2m: 6.4, weather_code: 0, uv_index: 3.8 },
              hourly: { time: ["2026-12-20T05:00:00Z", "2026-12-20T06:00:00Z"], uv_index: [3.8, 3.1] }
            })
      )
    );

    const weather = await fetchWeather({ id: "sh", name: "Shanghai", latitude: 31.23, longitude: 121.47, source: "manual" });
    expect(weather.uvSource).toBe("airQuality");
    expect(weather.uvIndex).toBeCloseTo(1.2, 5);
    expect(weather.temperatureC).toBe(6.4);
    expect(weather.weatherCode).toBe(0);
    expect(weather.timezone).toBe("Asia/Shanghai");
  });

  it("falls back to forecast UV and shifts preceding-hour timestamps back 1 hour when CAMS is unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T04:30:00Z"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) =>
        String(url).includes("air-quality")
          ? ({ ok: false, status: 503, json: async () => ({}) } as Response)
          : jsonResponse({
              timezone: "Asia/Shanghai",
              hourly: { time: ["2026-09-30T05:00:00Z"], uv_index: [3.4] }
            })
      )
    );

    const request = fetchWeather({ id: "test", name: "Test", latitude: 31.23, longitude: 121.47, source: "manual" });
    await vi.advanceTimersByTimeAsync(700);
    const weather = await request;
    expect(weather.uvSource).toBe("forecast");
    expect(weather.uvIndex).toBe(3.4);
    expect(weather.hourlyUv[0].time).toBe("2026-09-30T04:00:00.000Z");
  });

  it("falls back to forecast UV when CAMS has only future hours and misses the current hour", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T04:30:00Z"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) =>
        String(url).includes("air-quality")
          ? jsonResponse({
              timezone: "Asia/Shanghai",
              hourly: { time: ["2026-09-30T06:00:00Z"], uv_index: [4.5] }
            })
          : jsonResponse({
              timezone: "Asia/Shanghai",
              current: { time: "2026-09-30T04:30:00Z", temperature_2m: 24, weather_code: 1, uv_index: 5.1 },
              hourly: { time: ["2026-09-30T05:00:00Z"], uv_index: [5.1] }
            })
      )
    );

    const weather = await fetchWeather({ id: "test", name: "Test", latitude: 21.27, longitude: 110.36, source: "manual" });
    expect(weather.uvSource).toBe("forecast");
    expect(weather.uvIndex).toBe(5.1);
  });

  it("queries both bare and 市-suffixed Chinese city names and ranks merged results by population", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        const name = new URL(String(url)).searchParams.get("name");
        if (name === "珠海") {
          return jsonResponse({
            results: [{ id: 1, name: "珠海", admin1: "山东", country: "中国", latitude: 35.87, longitude: 119.99 }]
          });
        }
        if (name === "珠海市") {
          return jsonResponse({
            results: [
              { id: 2, name: "珠海市", admin1: "广东", country: "中国", latitude: 22.27, longitude: 113.56, population: 2207090 }
            ]
          });
        }
        if (name === "湛江") return jsonResponse({ results: [] });
        if (name === "湛江市") {
          return jsonResponse({
            results: [
              { id: 3, name: "湛江市", admin1: "广东", country: "中国", latitude: 21.23, longitude: 110.38, population: 1392493 }
            ]
          });
        }
        return jsonResponse({ results: [] });
      })
    );

    const zhuhai = await searchCities("珠海", "zh");
    expect(zhuhai[0].id).toBe("2");
    expect(zhuhai[0].name).toBe("珠海市");

    const zhanjiang = await searchCities("湛江", "zh");
    expect(zhanjiang[0].name).toBe("湛江市");
  });
});

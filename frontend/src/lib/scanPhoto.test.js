// Tests lib/scanPhoto.js: the photo is re-encoded in the browser BEFORE it is sent,
// and what is sent is the re-encoded JPEG (never the original file), as a multipart
// upload with the access token; an undecodable photo never reaches the network.
// A slow scan (Gemini reading a photo) never raises the "waking up the server"
// banner, while a slow ordinary call still does.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "./apiClient.js";
import { COLD_START_THRESHOLD_MS, onColdStartChange } from "./coldStart.js";
import { scanPhoto } from "./scanPhoto.js";

vi.mock("./apiClient.js", () => ({ apiFetch: vi.fn() }));

const { apiFetch: realApiFetch } = await vi.importActual("./apiClient.js");

beforeEach(() => vi.clearAllMocks());

describe("scanPhoto", () => {
  it("sends the re-encoded JPEG, not the original, as multipart with the token, and returns the reply", async () => {
    const original = new File([new Uint8Array(5000)], "IMG_1.heic", { type: "image/heic" });
    const jpeg = new Blob([new Uint8Array(100)], { type: "image/jpeg" });
    const encode = vi.fn().mockResolvedValue(jpeg);
    apiFetch.mockResolvedValue({ readable: true, odometer_km: 84610 });

    const result = await scanPhoto("/fuel-log/scan-odometer", original, "tok-1", { encode });

    expect(result).toEqual({ readable: true, odometer_km: 84610 });
    expect(encode).toHaveBeenCalledWith(original);
    const [path, options] = apiFetch.mock.calls[0];
    expect(path).toBe("/fuel-log/scan-odometer");
    expect(options).toMatchObject({ method: "POST", accessToken: "tok-1", trackColdStart: false });
    const sent = options.body.get("file");
    expect(sent.name).toBe("photo.jpg");
    expect(sent.type).toBe("image/jpeg");
    expect(sent.size).toBe(100);
  });

  it("never calls the network when the photo can't be decoded", async () => {
    const encode = vi.fn().mockRejectedValue(new Error("Couldn't read that photo. Please try another one."));

    await expect(scanPhoto("/fuel-log/scan-pump", new File(["x"], "a.jpg", { type: "image/jpeg" }), "t", { encode })).rejects.toThrow(
      "Couldn't read that photo.",
    );
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe("scanPhoto - cold-start banner", () => {
  /** A fetch that stays pending until the test settles it with `settle(response)`. */
  function slowFetch() {
    let settle;
    fetch.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    return (response) => settle(response);
  }

  const encode = () => Promise.resolve(new Blob(["x"], { type: "image/jpeg" }));
  const photo = () => new File(["x"], "a.jpg", { type: "image/jpeg" });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn());
    apiFetch.mockImplementation(realApiFetch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // Fuel Log pump, Fuel Log + Maintenance odometer, AI Advisor photo.
  it.each(["/fuel-log/scan-pump", "/fuel-log/scan-odometer", "/ai-advisor/scan-photo"])(
    "a slow scan to %s never raises the banner",
    async (path) => {
      const listener = vi.fn();
      const unsubscribe = onColdStartChange(listener);
      const settle = slowFetch();

      const promise = scanPhoto(path, photo(), "t", { encode });
      await vi.advanceTimersByTimeAsync(COLD_START_THRESHOLD_MS * 3);
      settle({ ok: true, json: () => Promise.resolve({ readable: true }) });

      await expect(promise).resolves.toEqual({ readable: true });
      expect(listener).not.toHaveBeenCalled();
      unsubscribe();
    },
  );

  it("a slow scan that fails still rejects with the backend's own message, and no banner", async () => {
    const listener = vi.fn();
    const unsubscribe = onColdStartChange(listener);
    const settle = slowFetch();

    const promise = scanPhoto("/fuel-log/scan-pump", photo(), "t", { encode });
    const outcome = expect(promise).rejects.toThrow("The photo reader is busy. Please try again in a minute.");
    await vi.advanceTimersByTimeAsync(COLD_START_THRESHOLD_MS * 3);
    settle({ ok: false, json: () => Promise.resolve({ detail: "The photo reader is busy. Please try again in a minute." }) });

    await outcome;
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it.each([
    ["/trip-planner/estimate", { method: "POST", body: { destination: "Byblos" } }],
    ["/ai-advisor/classify", { method: "POST", body: { description: "squeak" } }],
  ])("a slow ordinary call to %s still raises the banner", async (path, options) => {
    const listener = vi.fn();
    const unsubscribe = onColdStartChange(listener);
    const settle = slowFetch();

    const promise = realApiFetch(path, options);
    await vi.advanceTimersByTimeAsync(COLD_START_THRESHOLD_MS);
    expect(listener).toHaveBeenCalledWith(true);

    settle({ ok: true, json: () => Promise.resolve({}) });
    await promise;
    expect(listener).toHaveBeenLastCalledWith(false);
    unsubscribe();
  });
});

// Shared fakes for the photo scan component tests (PhotoScan, OdometerScanButton): only the
// browser edges are faked (image decoding, the canvas re-encode, fetch), so the real scanPhoto,
// photoReencode and apiFetch run. jsdom has no createImageBitmap or canvas encoder.

import { render } from "@testing-library/react";
import { vi } from "vitest";
import { AuthContext } from "../auth/useAuth.js";

export const TOKEN = "test-token";

/**
 * Fakes the browser's image decoder and canvas JPEG encoder (jsdom has neither).
 * @param {{ decodeFails?: boolean }} [options] decodeFails: createImageBitmap rejects, like a corrupt file.
 * @returns {void}
 */
export function fakeBrowserImaging({ decodeFails = false } = {}) {
  vi.stubGlobal(
    "createImageBitmap",
    decodeFails ? vi.fn().mockRejectedValue(new Error("bad image")) : vi.fn().mockResolvedValue({ width: 4000, height: 3000, close() {} }),
  );
  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation((tag, options) => {
    if (tag !== "canvas") return realCreate(tag, options);
    return {
      getContext: () => ({ drawImage() {} }),
      toBlob: (resolve, type) => resolve(new Blob([new Uint8Array(1000)], { type })),
    };
  });
}

/**
 * Replaces fetch with a fake backend.
 * @param {...(object | Error)} replies each call takes the next one: `{ status, body }` or an Error (network failure).
 * @returns {import("vitest").Mock} the fetch mock, to inspect what was sent.
 */
export function fakeBackend(...replies) {
  const fetchMock = vi.fn(async () => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** A pending fake backend: the call stays open until `release(reply)` is called. */
export function slowBackend() {
  let release;
  const fetchMock = vi.fn(
    () =>
      new Promise((resolve) => {
        release = ({ status = 200, body }) =>
          resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, release: (reply) => release(reply) };
}

/** Renders `ui` for a signed-in user (the components only read the session token). */
export function renderSignedIn(ui) {
  return render(<AuthContext.Provider value={{ session: { access_token: TOKEN } }}>{ui}</AuthContext.Provider>);
}

/** A small JPEG-typed file. */
export function photo(name = "dash.jpg", type = "image/jpeg") {
  return new File([new Uint8Array(500)], name, { type });
}

// Tests the "Scan odometer" button (OdometerScanButton.jsx): a readable photo gives the km as raw digits
// to onReading, an unreadable result shows a plain message, a wrong file type or a huge one is refused
// before any request, a 429 / network failure shows plain text, the button is busy during the call and
// usable again after, the same file can be chosen twice, and the Google privacy notice is on screen.
// Only the browser edges and fetch are faked (see test/photoScanFakes.jsx).

import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OdometerScanButton from "./OdometerScanButton.jsx";
import { GEMINI_PRIVACY_NOTICE } from "../lib/geminiPrivacyNotice.js";
import { NETWORK_ERROR_MESSAGE } from "../lib/limits.js";
import { PHOTO_FILE_ERRORS } from "../lib/photoReencode.js";
import { fakeBackend, fakeBrowserImaging, photo, renderSignedIn, slowBackend, TOKEN } from "../test/photoScanFakes.jsx";

const UNREADABLE = "Couldn't read that as an odometer display. Try a clearer photo, or enter it manually.";
const LIMIT = "You've reached today's limit of 20 for this feature. It resets at midnight Beirut time.";

// applyAccept false: the file picker's "All files" choice lets a user pick a non-image despite accept="image/*".
const setup = () => userEvent.setup({ applyAccept: false });
const scanInput = () => screen.getByLabelText("Scan odometer for Mark as done");
const renderButton = (onReading = vi.fn()) => {
  renderSignedIn(<OdometerScanButton id="done-km-scan" label="Mark as done" onReading={onReading} />);
  return onReading;
};

beforeEach(() => fakeBrowserImaging());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OdometerScanButton", () => {
  it("sends the re-encoded photo with the user's token and hands the km, as digits, to onReading", async () => {
    const fetchMock = fakeBackend({ body: { readable: true, odometer_km: 84610 } });
    const onReading = renderButton();

    await setup().upload(scanInput(), photo("odo.heic", "image/heic"));

    await waitFor(() => expect(onReading).toHaveBeenCalledWith("84610"));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url.endsWith("/fuel-log/scan-odometer")).toBe(true);
    expect(init).toMatchObject({ method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(init.body.get("file")).toMatchObject({ name: "photo.jpg", type: "image/jpeg" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says the photo is unreadable when the server can't read the display", async () => {
    fakeBackend({ body: { readable: false, odometer_km: null } });
    const onReading = renderButton();

    await setup().upload(scanInput(), photo());

    expect(await screen.findByRole("alert")).toHaveTextContent(UNREADABLE);
    expect(onReading).not.toHaveBeenCalled();
  });

  it("says the photo is unreadable when it claims readable but gives no number", async () => {
    fakeBackend({ body: { readable: true, odometer_km: null } });
    const onReading = renderButton();

    await setup().upload(scanInput(), photo());

    expect(await screen.findByRole("alert")).toHaveTextContent(UNREADABLE);
    expect(onReading).not.toHaveBeenCalled();
  });

  it("refuses a file that is not an image, without sending any request", async () => {
    const fetchMock = fakeBackend();
    const onReading = renderButton();

    await setup().upload(scanInput(), new File(["%PDF"], "manual.pdf", { type: "application/pdf" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(PHOTO_FILE_ERRORS.notImage);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onReading).not.toHaveBeenCalled();
  });

  it("refuses an oversized photo without sending any request", async () => {
    const fetchMock = fakeBackend();
    const huge = photo();
    Object.defineProperty(huge, "size", { value: 26 * 1024 * 1024 }); // avoids allocating 26 MB
    renderButton();

    await setup().upload(scanInput(), huge);

    expect(await screen.findByRole("alert")).toHaveTextContent(PHOTO_FILE_ERRORS.tooBig);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a photo the browser can't decode, without sending any request", async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fakeBrowserImaging({ decodeFails: true });
    const fetchMock = fakeBackend();
    renderButton();

    await setup().upload(scanInput(), photo());

    expect(await screen.findByRole("alert")).toHaveTextContent(PHOTO_FILE_ERRORS.unreadable);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the daily limit message when the server answers 429", async () => {
    fakeBackend({ status: 429, body: { detail: LIMIT } });
    const onReading = renderButton();

    await setup().upload(scanInput(), photo());

    expect(await screen.findByRole("alert")).toHaveTextContent(LIMIT);
    expect(onReading).not.toHaveBeenCalled();
  });

  it("shows a plain message when the network fails, and works again afterwards", async () => {
    fakeBackend(new TypeError("Failed to fetch"), { body: { readable: true, odometer_km: 51200 } });
    const onReading = renderButton();
    const user = setup();

    await user.upload(scanInput(), photo());
    expect(await screen.findByRole("alert")).toHaveTextContent(NETWORK_ERROR_MESSAGE);
    expect(scanInput()).toBeEnabled();

    await user.upload(scanInput(), photo());
    await waitFor(() => expect(onReading).toHaveBeenCalledWith("51200"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument(); // the old error is cleared
  });

  it("is busy while the request is open, then usable again", async () => {
    const { release } = slowBackend();
    renderButton();

    await setup().upload(scanInput(), photo());

    expect(await screen.findByText("Reading odometer photo...")).toBeInTheDocument();
    expect(scanInput()).toBeDisabled();
    expect(screen.getByText("Reading...")).toBeInTheDocument();

    release({ body: { readable: true, odometer_km: 1000 } });
    await waitFor(() => expect(scanInput()).toBeEnabled());
    expect(screen.queryByText("Reading odometer photo...")).not.toBeInTheDocument();
    expect(screen.getByText("Scan odometer")).toBeInTheDocument();
  });

  it("accepts the same file twice in a row (the picker is cleared after each choice)", async () => {
    const fetchMock = fakeBackend({ body: { readable: true, odometer_km: 100 } }, { body: { readable: true, odometer_km: 100 } });
    const onReading = renderButton();
    const user = setup();
    const file = photo();

    await user.upload(scanInput(), file);
    await waitFor(() => expect(onReading).toHaveBeenCalledTimes(1));
    await user.upload(scanInput(), file);

    await waitFor(() => expect(onReading).toHaveBeenCalledTimes(2));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never calls onReading after the button is unmounted mid-scan", async () => {
    const { release } = slowBackend();
    const onReading = vi.fn();
    const { unmount } = renderSignedIn(<OdometerScanButton id="done-km-scan" label="Mark as done" onReading={onReading} />);

    await setup().upload(scanInput(), photo());
    await screen.findByText("Reading odometer photo...");
    unmount();
    release({ body: { readable: true, odometer_km: 84610 } });
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the reply settle

    expect(onReading).not.toHaveBeenCalled();
  });

  it("shows the Google privacy notice, identical to the shared text", () => {
    renderButton();

    expect(screen.getByText(GEMINI_PRIVACY_NOTICE)).toBeInTheDocument();
  });

  it("names the control with its visible words first (WCAG 2.5.3) and links it to the notice", () => {
    renderButton();

    // The visible label is "Scan odometer"; the accessible name must start with it (it adds what the reading is for).
    expect(scanInput()).toHaveAccessibleName("Scan odometer for Mark as done");
    expect(scanInput()).toHaveAccessibleDescription(GEMINI_PRIVACY_NOTICE);
  });
});

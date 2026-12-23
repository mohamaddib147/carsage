// Tests the AI Advisor's "Scan a photo" button (PhotoScan.jsx): a readable finding goes to onFinding
// (low confidence adds a warning), the server's plain message is shown for a photo it can't use, a wrong
// file type or a huge one is refused before any request, a 429 / network failure shows plain text, the
// button is busy during the call and usable again after, the same file can be chosen twice, and the
// Google privacy notice is on screen. Only the browser edges and fetch are faked (see test/photoScanFakes.jsx).

import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PhotoScan from "./PhotoScan.jsx";
import { GEMINI_PRIVACY_NOTICE } from "../lib/geminiPrivacyNotice.js";
import { NETWORK_ERROR_MESSAGE } from "../lib/limits.js";
import { PHOTO_FILE_ERRORS } from "../lib/photoReencode.js";
import { fakeBackend, fakeBrowserImaging, photo, renderSignedIn, slowBackend, TOKEN } from "../test/photoScanFakes.jsx";

const PHOTO_SCAN_HINT = "Photograph only the part with the problem: no people, license plates, VINs or documents.";
const PHOTO_SCAN_GUESS_NOTE = "The result is a guess. Edit it before you send.";
const LOW_CONFIDENCE_NOTE = "Low confidence: check this sentence carefully before you send it.";

const LISTED = { kind: "listed", key: "battery_light", sentence: "The battery warning light is on.", confidence: "high" };
const LIMIT = "You've reached today's limit of 20 for this feature. It resets at midnight Beirut time.";

// applyAccept false: the file picker's "All files" choice lets a user pick a non-image despite accept="image/*".
const setup = () => userEvent.setup({ applyAccept: false });
const scanInput = () => screen.getByLabelText("Scan a photo");

beforeEach(() => fakeBrowserImaging());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PhotoScan", () => {
  it("sends the re-encoded photo with the user's token and hands a readable finding to onFinding", async () => {
    const fetchMock = fakeBackend({ body: LISTED });
    const onFinding = vi.fn();
    renderSignedIn(<PhotoScan onFinding={onFinding} />);

    await setup().upload(scanInput(), photo("IMG_1.heic", "image/heic"));

    await waitFor(() => expect(onFinding).toHaveBeenCalledWith({ sentence: LISTED.sentence, kind: "listed", confidence: "high" }));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url.endsWith("/ai-advisor/scan-photo")).toBe(true);
    expect(init).toMatchObject({ method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(init.body.get("file")).toMatchObject({ name: "photo.jpg", type: "image/jpeg" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(LOW_CONFIDENCE_NOTE)).not.toBeInTheDocument();
  });

  it("warns to check the sentence when the finding has low confidence", async () => {
    fakeBackend({ body: { kind: "other", sentence: "There is a stain under the car.", confidence: "low" } });
    const onFinding = vi.fn();
    renderSignedIn(<PhotoScan onFinding={onFinding} />);

    await setup().upload(scanInput(), photo());

    expect(await screen.findByText(LOW_CONFIDENCE_NOTE)).toBeInTheDocument();
    expect(onFinding).toHaveBeenCalledTimes(1);
  });

  it("shows the server's message and gives nothing to onFinding when the photo can't be used", async () => {
    fakeBackend({ body: { kind: "sensitive", message: "That photo shows a person or a license plate, so it was not used." } });
    const onFinding = vi.fn();
    renderSignedIn(<PhotoScan onFinding={onFinding} />);

    await setup().upload(scanInput(), photo());

    expect(await screen.findByText("That photo shows a person or a license plate, so it was not used.")).toBeInTheDocument();
    expect(onFinding).not.toHaveBeenCalled();
  });

  it("falls back to a plain sentence when the server gives neither a finding nor a message", async () => {
    fakeBackend({ body: { kind: "unknown" } });
    renderSignedIn(<PhotoScan onFinding={vi.fn()} />);

    await setup().upload(scanInput(), photo());

    expect(await screen.findByText("Couldn't tell what that is. Describe it in words instead.")).toBeInTheDocument();
  });

  it("refuses a file that is not an image, without sending any request", async () => {
    const fetchMock = fakeBackend();
    const onFinding = vi.fn();
    renderSignedIn(<PhotoScan onFinding={onFinding} />);

    await setup().upload(scanInput(), new File(["%PDF"], "manual.pdf", { type: "application/pdf" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(PHOTO_FILE_ERRORS.notImage);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onFinding).not.toHaveBeenCalled();
  });

  it("refuses an oversized photo without sending any request", async () => {
    const fetchMock = fakeBackend();
    const huge = photo();
    Object.defineProperty(huge, "size", { value: 26 * 1024 * 1024 }); // avoids allocating 26 MB
    renderSignedIn(<PhotoScan onFinding={vi.fn()} />);

    await setup().upload(scanInput(), huge);

    expect(await screen.findByRole("alert")).toHaveTextContent(PHOTO_FILE_ERRORS.tooBig);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a photo the browser can't decode, without sending any request", async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fakeBrowserImaging({ decodeFails: true });
    const fetchMock = fakeBackend();
    renderSignedIn(<PhotoScan onFinding={vi.fn()} />);

    await setup().upload(scanInput(), photo());

    expect(await screen.findByRole("alert")).toHaveTextContent(PHOTO_FILE_ERRORS.unreadable);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the daily limit message when the server answers 429", async () => {
    fakeBackend({ status: 429, body: { detail: LIMIT } });
    const onFinding = vi.fn();
    renderSignedIn(<PhotoScan onFinding={onFinding} />);

    await setup().upload(scanInput(), photo());

    expect(await screen.findByRole("alert")).toHaveTextContent(LIMIT);
    expect(onFinding).not.toHaveBeenCalled();
  });

  it("shows a plain message when the network fails, and works again afterwards", async () => {
    fakeBackend(new TypeError("Failed to fetch"), { body: LISTED });
    const onFinding = vi.fn();
    renderSignedIn(<PhotoScan onFinding={onFinding} />);
    const user = setup();

    await user.upload(scanInput(), photo());
    expect(await screen.findByRole("alert")).toHaveTextContent(NETWORK_ERROR_MESSAGE);
    expect(scanInput()).toBeEnabled();

    await user.upload(scanInput(), photo());
    await waitFor(() => expect(onFinding).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument(); // the old error is cleared
  });

  it("is busy while the request is open, then usable again", async () => {
    const { release } = slowBackend();
    renderSignedIn(<PhotoScan onFinding={vi.fn()} />);

    await setup().upload(scanInput(), photo());

    const busy = await screen.findByLabelText("Reading...");
    expect(busy).toBeDisabled();
    expect(screen.getByText("Reading the photo...")).toBeInTheDocument();

    release({ body: LISTED });
    await waitFor(() => expect(scanInput()).toBeEnabled());
    expect(screen.queryByText("Reading the photo...")).not.toBeInTheDocument();
  });

  it("stays disabled when the parent disables it", () => {
    renderSignedIn(<PhotoScan onFinding={vi.fn()} disabled />);

    expect(scanInput()).toBeDisabled();
  });

  it("accepts the same file twice in a row (the picker is cleared after each choice)", async () => {
    const fetchMock = fakeBackend({ body: LISTED }, { body: LISTED });
    const onFinding = vi.fn();
    renderSignedIn(<PhotoScan onFinding={onFinding} />);
    const user = setup();
    const file = photo();

    await user.upload(scanInput(), file);
    await waitFor(() => expect(onFinding).toHaveBeenCalledTimes(1));
    await user.upload(scanInput(), file);

    await waitFor(() => expect(onFinding).toHaveBeenCalledTimes(2));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never calls onFinding after the button is unmounted mid-scan", async () => {
    const { release } = slowBackend();
    const onFinding = vi.fn();
    const { unmount } = renderSignedIn(<PhotoScan onFinding={onFinding} />);

    await setup().upload(scanInput(), photo());
    await screen.findByText("Reading the photo...");
    unmount();
    release({ body: LISTED });
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the reply settle

    expect(onFinding).not.toHaveBeenCalled();
  });

  it("clears the previous note when a new scan starts", async () => {
    fakeBackend({ body: { kind: "other", sentence: "A stain.", confidence: "low" } }, { body: LISTED });
    renderSignedIn(<PhotoScan onFinding={vi.fn()} />);
    const user = setup();

    await user.upload(scanInput(), photo());
    expect(await screen.findByText(LOW_CONFIDENCE_NOTE)).toBeInTheDocument();
    await user.upload(scanInput(), photo());

    await waitFor(() => expect(screen.queryByText(LOW_CONFIDENCE_NOTE)).not.toBeInTheDocument());
  });

  it("shows the Google privacy notice, the hint and the guess note, identical to the shared text", () => {
    renderSignedIn(<PhotoScan onFinding={vi.fn()} />);

    expect(screen.getByText(GEMINI_PRIVACY_NOTICE)).toBeInTheDocument();
    expect(screen.getByText(PHOTO_SCAN_HINT)).toBeInTheDocument();
    expect(screen.getByText(PHOTO_SCAN_GUESS_NOTE)).toBeInTheDocument();
  });
});

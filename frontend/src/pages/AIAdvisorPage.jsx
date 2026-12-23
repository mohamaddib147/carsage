// AI Advisor screen (core feature) — chat-style interface for describing
// a car issue and getting a DIY-vs-mechanic recommendation (CAR-20).
// Loads all of the logged-in user's cars and, with more than one, shows
// a selector (same pattern as Trip Planner's CAR-37 fix) so the right
// car's context is sent — picking the wrong car silently here would be
// the same class of bug CAR-37 fixed.
// Conversation persistence (CAR-21): loads the selected car's most
// recent advisor_conversations row (if any) and its advisor_messages,
// hydrating the transcript so returning to this screen (or switching
// cars) picks up where you left off with that specific car — history
// is scoped by car_id, not just user_id, so switching the car selector
// re-loads that car's own thread instead of always showing whichever
// conversation happens to be most recent overall. The backend creates
// a new conversation tied to the selected car on the first message
// (returning its id) and every later message in the same page session
// passes that id back to append to it. Reading history is done
// directly against Supabase (RLS-protected, same pattern as the
// Dashboard's car list) rather than via a backend endpoint, since it's
// a plain read already scoped to the caller.
// DIY video suggestions (CAR-40): a 'diy' response may come back with a
// video_title/video_url (a backend-side YouTube search, skipped for
// 'mechanic' recommendations); when present it's shown as a thumbnail +
// title linking out to YouTube in a new tab, below the numbered steps.
// The thumbnail URL is derived from the video id in video_url (YouTube's
// predictable img.youtube.com pattern) rather than stored, since only
// video_title/video_url are persisted columns.
// Find a mechanic (CAR-65): a 'mechanic' reply (live or reloaded from
// history) ends with a "Find a mechanic near me" link that opens a Google
// Maps search in a new tab, so the advice has a next step. It is a plain
// public Maps URL built from one fixed query (no API key, no billing, no
// location permission asked by CarSage; Maps uses the visitor's own
// location), never from user or AI text. A search link, not a booking or
// marketplace feature.
// Layout matches docs/stitch_carsage_landing_page/carsage_ai_advisor for
// the in-scope parts (chat bubbles, quick-start prompt chips, verdict +
// numbered steps on a DIY response); its left sidebar nav, "telemetry"
// framing, acoustic/audio analysis, per-step cost-benchmark cards, and
// "logged to your service diary" messaging are out of scope (no voice/
// audio input, no cost-estimate data, no maintenance log) and are
// omitted.

import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import PageShell from "../components/PageShell.jsx";
import PhotoScan from "../components/PhotoScan.jsx";
import { useAuth } from "../auth/useAuth.js";
import { apiFetch } from "../lib/apiClient.js";
import { isStillFromPhoto, mergeFlag, toRequestFlag } from "../lib/advisorPhoto.js";
import { supabase } from "../lib/supabaseClient.js";
import { useActiveCar } from "../theme/useActiveCar.js";
import { Check } from "../components/icons.jsx";
import { MapPin, Play, TriangleAlert, Wrench } from "../components/iconsMore.jsx";
import { keepOrder, language, rich, t } from "../i18n/index.js";

const EXAMPLE_PROMPTS = [
  t("Squeaking brakes at low speed"),
  t("Check engine light is on"),
  t("AC is blowing warm air"),
  t("Steering wheel vibrates at highway speed"),
];

/** The two verdicts a reply can carry. Any other saved value (the column may be null) shows no verdict at all. */
const VERDICTS = {
  diy: { label: t("DIY fixable"), VerdictIcon: Wrench },
  mechanic: { label: t("See a mechanic"), VerdictIcon: TriangleAlert },
};

/**
 * Looks up a reply's verdict. Own keys only, so a value like "constructor" is no verdict either.
 * @param {string | null | undefined} recommendation
 * @returns {{ label: string, VerdictIcon: Function } | null}
 */
function verdictFor(recommendation) {
  return Object.hasOwn(VERDICTS, recommendation) ? VERDICTS[recommendation] : null;
}

/**
 * The verdict banner at the top of a reply (PLAN-23): an icon plus the words, so it never relies on colour alone.
 * @param {{ recommendation: string | null | undefined }} props
 * @returns {JSX.Element | null} null when the reply has no known verdict.
 */
function VerdictBanner({ recommendation }) {
  const verdict = verdictFor(recommendation);
  if (!verdict) return null;
  return (
    <p className={`advisor-badge advisor-badge--${recommendation}`}>
      <verdict.VerdictIcon size={24} />
      {verdict.label}
    </p>
  );
}

/**
 * Splits a guidance string into short steps, one per sentence or line. The list draws the numbers, so the AI's own
 * "1." "2." are dropped, but only where they count up in order and do not follow "no." or "cyl.": "Use fuse no. 1." keeps its 1.
 * @param {string} guidance
 * @returns {string[]}
 */
function guidanceSteps(guidance) {
  let next = 1;
  return guidance
    .replace(/(^|(?<!\b(?:no|cyl))[.!?:]\s+|\n\s*)(\d{1,2})[.)]\s+/gi, (match, before, number) => {
      if (Number(number) !== next) return match;
      next += 1;
      return `${before}\n`;
    })
    .split(/(?<=[.!?؟])\s+|\s*\n\s*/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * A DIY reply's numbered steps, then the "(Note: NHTSA ...)" the backend may append (ai_advisor.py) as plain text,
 * because it is not a step to follow.
 * @param {{ guidance: string }} props
 * @returns {JSX.Element}
 */
function DiyGuidance({ guidance }) {
  const [advice, ...notes] = guidance.split(/\s+(?=\((?:Note: NHTSA|ملاحظة:) )/);
  return (
    <>
      <ol className="advisor-steps" dir="auto">
        {guidanceSteps(advice).map((step, index) => (
          <li key={index}>{step}</li>
        ))}
      </ol>
      {notes.length > 0 && <p className="advisor-guidance-text" dir="auto">{notes.join(" ")}</p>}
    </>
  );
}

// The whole URL is fixed at build time: nothing the user typed or the AI
// returned is ever put into it (CAR-65), so it can't be steered elsewhere.
const FIND_MECHANIC_URL = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
  "car mechanic near me",
)}`;

/**
 * Small map-pin icon for the "Find a mechanic near me" link (decorative).
 * @returns {JSX.Element}
 */
function PinIcon() {
  return <MapPin size={14} />;
}

const YOUTUBE_HOSTS = new Set(["www.youtube.com", "youtube.com", "m.youtube.com"]);

/**
 * The video id of a saved YouTube watch URL, or null if it isn't one. Only
 * https youtube.com/watch?v=<id> with a well-formed id qualifies (CAR-23):
 * the stored value is rendered as a link, so anything else — a `javascript:`
 * URL, another host, a path-tricking id — is never turned into a link. (The
 * database also only allows youtube.com/watch links; this doesn't rely on it.)
 * @param {string | null | undefined} videoUrl
 * @returns {string | null}
 */
function youtubeVideoId(videoUrl) {
  try {
    const url = new URL(videoUrl);
    if (url.protocol !== "https:" || !YOUTUBE_HOSTS.has(url.hostname)) return null;
    if (url.pathname !== "/watch") return null;
    const id = url.searchParams.get("v");
    return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * AI Advisor screen: a text-only chat where each user message is sent to
 * the backend's classifier and answered with a DIY/mechanic banner plus
 * guidance (numbered steps for DIY, plain guidance for mechanic).
 * @returns {JSX.Element}
 */
function AIAdvisorPage() {
  const { user, session } = useAuth();
  const { setActiveCarId, selectInitialCar } = useActiveCar();

  const [cars, setCars] = useState([]);
  const [loadingCars, setLoadingCars] = useState(true);
  const [selectedCarId, setSelectedCarId] = useState("");

  const [messages, setMessages] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [description, setDescription] = useState("");
  // Set while the input holds text that came from a photo scan: {kind, confidence, sentences}.
  const [photoFlag, setPhotoFlag] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  // Read out by screen readers when a sent message is answered. Never set by loading history or by an error.
  const [announcement, setAnnouncement] = useState("");

  const nextMessageId = useRef(0);
  const conversationIdRef = useRef(null);
  // The car on screen now, for a reply that comes back after a login change in another tab moved the page to another car.
  const shownCarIdRef = useRef("");
  const transcriptRef = useRef(null);
  const inputRef = useRef(null);

  // The photo scan only FILLS the input (after anything already typed); the user edits it and
  // presses Send. Nothing is sent automatically. The flag marks the text as photo-derived so the
  // backend can be more cautious about it.
  function handleFinding(finding) {
    setDescription((previous) => (previous.trim() ? `${previous.trim()} ${finding.sentence}` : finding.sentence).slice(0, 1000));
    setPhotoFlag((previous) => mergeFlag(previous, finding));
    inputRef.current?.focus();
  }

  // Typing keeps the flag while the scanned sentence is still (mostly) there; emptying the box or
  // replacing the text entirely clears it.
  function handleDescriptionChange(value) {
    setDescription(value);
    setPhotoFlag((previous) => (previous && isStillFromPhoto(value, previous.sentences) ? previous : null));
  }

  useEffect(() => {
    if (!user) return;

    let cancelled = false;

    async function loadCars() {
      setLoadingCars(true);
      const { data } = await supabase
        .from("cars")
        .select("id, make, model, year")
        .eq("user_id", user.id)
        .order("created_at", { ascending: true });

      if (cancelled) return;
      const loadedCars = data ?? [];
      setCars(loadedCars);
      // CAR-70: start on the active car (else the first) and report it, so the theme matches.
      setSelectedCarId(selectInitialCar(loadedCars));
      setLoadingCars(false);
    }

    loadCars();
    return () => {
      cancelled = true;
    };
  }, [user, selectInitialCar]);

  useEffect(() => {
    shownCarIdRef.current = selectedCarId;
    if (!user || !selectedCarId) return;

    let cancelled = false;

    async function loadHistory() {
      setLoadingHistory(true);
      setMessages([]);
      setError("");
      setAnnouncement("");
      conversationIdRef.current = null;

      const { data: conversation } = await supabase
        .from("advisor_conversations")
        .select("id")
        .eq("user_id", user.id)
        .eq("car_id", selectedCarId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (cancelled) return;

      if (!conversation) {
        setLoadingHistory(false);
        return;
      }

      conversationIdRef.current = conversation.id;

      const { data: rows } = await supabase
        .from("advisor_messages")
        .select("id, sender, message_text, recommendation, video_title, video_url, marked_fixed")
        .eq("conversation_id", conversation.id)
        .order("created_at", { ascending: true });

      if (cancelled) return;

      setMessages(
        (rows ?? []).map((row) =>
          row.sender === "user"
            ? { id: nextMessageId.current++, role: "user", text: row.message_text }
            : {
                id: nextMessageId.current++,
                dbId: row.id,
                role: "assistant",
                recommendation: row.recommendation,
                guidance: row.message_text,
                videoTitle: row.video_title,
                videoUrl: row.video_url,
                markedFixed: row.marked_fixed,
              },
        ),
      );
      setLoadingHistory(false);
    }

    loadHistory();
    return () => {
      cancelled = true;
    };
  }, [user, selectedCarId]);

  useEffect(() => {
    // Shows the last item whole above the composer. A reply too tall for that is then shown from its top, by its first
    // child, the verdict ("nearest" alone does nothing when a tall reply already covers the screen).
    // Instant, so there is no motion to reduce. Optional calls: jsdom has no scrollIntoView.
    const last = transcriptRef.current?.lastElementChild;
    last?.scrollIntoView?.({ block: "nearest" });
    last?.firstElementChild?.scrollIntoView?.({ block: "nearest" });
  }, [messages.length, submitting, error]);

  /** @param {string} text */
  async function sendMessage(text, { photo } = {}) {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;

    setError("");
    setAnnouncement("");
    setMessages((previous) => [
      ...previous,
      { id: nextMessageId.current++, role: "user", text: trimmed },
    ]);
    setDescription("");
    setPhotoFlag(null);
    setSubmitting(true);

    try {
      const result = await apiFetch("/ai-advisor/classify", {
        method: "POST",
        accessToken: session.access_token,
        body: {
          car_id: selectedCarId,
          description: trimmed,
          conversation_id: conversationIdRef.current ?? undefined,
          photo,
          language: language === "ar" ? "ar" : undefined,
        },
      });
      if (shownCarIdRef.current !== selectedCarId) return;
      conversationIdRef.current = result.conversation_id;
      setMessages((previous) => [
        ...previous,
        {
          id: nextMessageId.current++,
          dbId: result.message_id,
          role: "assistant",
          recommendation: result.recommendation,
          guidance: result.guidance,
          videoTitle: result.video_title,
          videoUrl: result.video_url,
          markedFixed: null,
        },
      ]);
      const verdict = verdictFor(result.recommendation);
      setAnnouncement(verdict ? t`Advisor replied: ${verdict.label}.` : t("Advisor replied."));
    } catch (submitError) {
      if (shownCarIdRef.current === selectedCarId) setError(submitError.message);
    } finally {
      setSubmitting(false);
    }
  }

  /** @param {import('react').FormEvent} event */
  function handleSubmit(event) {
    event.preventDefault();
    sendMessage(description, { photo: toRequestFlag(photoFlag) });
  }

  /**
   * Records whether a DIY suggestion actually fixed the issue (optional —
   * the user isn't required to answer before continuing the conversation).
   * Updates only the `marked_fixed` column (the database grants nothing
   * broader to a signed-in user), scoped by RLS to the caller's own message.
   * @param {number} messageId - the message's local (not database) id.
   * @param {string} dbId - the message's advisor_messages row id.
   * @param {boolean} fixed
   */
  async function handleMarkFixed(messageId, dbId, fixed) {
    setMessages((previous) =>
      previous.map((message) =>
        message.id === messageId
          ? { ...message, markingFixed: true, markFixedError: "" }
          : message,
      ),
    );

    const { error: updateError } = await supabase
      .from("advisor_messages")
      .update({ marked_fixed: fixed })
      .eq("id", dbId);

    setMessages((previous) =>
      previous.map((message) =>
        message.id === messageId
          ? {
              ...message,
              markingFixed: false,
              editingFixed: false,
              markedFixed: updateError ? message.markedFixed : fixed,
              markFixedError: updateError ? t("Couldn't save that, try again.") : "",
            }
          : message,
      ),
    );
  }

  /** Reopens the Yes/No buttons on an already-answered "Did this fix it?" so the user can change their answer. */
  function handleEditMarkFixed(messageId) {
    setMessages((previous) =>
      previous.map((message) =>
        message.id === messageId ? { ...message, editingFixed: true } : message,
      ),
    );
  }

  /**
   * Starts a fresh conversation with the selected car (professional-polish
   * pass, no Jira task): clears the local transcript and forgets the
   * current conversation id, so the next sendMessage() call omits
   * conversation_id and the backend creates a brand-new
   * advisor_conversations row (see ai_advisor.py's _get_or_create_conversation).
   * The old conversation isn't deleted — it's just no longer the most
   * recent for this car, so the history loader won't pick it up next visit.
   */
  function handleNewConversation() {
    setMessages([]);
    conversationIdRef.current = null;
    setError("");
    setAnnouncement("");
  }

  if (loadingCars) {
    return (
      <PageShell art="09-advisor">
        <p role="status" className="sr-only">{t("Loading your car...")}</p>
        <div className="skeleton-stack" aria-hidden="true">
          <div className="skeleton-bar skeleton-bar--w-40 skeleton-bar--h-md" />
          <div className="skeleton-bar skeleton-bar--card" />
        </div>
      </PageShell>
    );
  }

  if (cars.length === 0) {
    return (
      <PageShell art="09-advisor" description={t("Add a car before describing an issue. Guidance is tailored to your vehicle.")}>
        <Link className="btn-primary" to="/cars/new">
          {t("Add Your Car")}
        </Link>
      </PageShell>
    );
  }

  return (
    <PageShell art="09-advisor">
    <div className="advisor-page">
      <div className="advisor-header">
        {/* Blueprint remodel: the hero carries the h1 and the intro; this row keeps the car and chat controls. */}
        <div className="advisor-header__actions">
          {cars.length > 1 && (
            <div className="form-field advisor-header__car-select">
              <label htmlFor="advisorCarId">{t("Car")}</label>
              <select
                id="advisorCarId"
                value={selectedCarId}
                // The pending reply belongs to this car, so the car can't change under it.
                disabled={submitting}
                onChange={(event) => {
                  setSelectedCarId(event.target.value);
                  setActiveCarId(event.target.value, cars.find((car) => car.id === event.target.value)?.make);
                }}
              >
                {cars.map((car) => (
                  <option key={car.id} value={car.id}>
                    {keepOrder([car.year, car.make, car.model].filter(Boolean).join(" "))}
                  </option>
                ))}
              </select>
            </div>
          )}
          {!loadingHistory && messages.length > 0 && (
            <button
              type="button"
              className="btn-secondary advisor-header__new-btn"
              onClick={handleNewConversation}
              disabled={submitting}
            >
              {t("+ New Conversation")}
            </button>
          )}
        </div>
      </div>

      {loadingHistory && (
        <p className="advisor-header__subtitle">{t("Loading this car's conversation...")}</p>
      )}

      {!loadingHistory && messages.length === 0 && (
        <div className="advisor-welcome">
          <p>
            {t("Describe any noise, warning light, or issue in plain language. We'll tell you whether it's safe to check yourself or worth a mechanic's visit.")}
          </p>
          <div className="advisor-examples">
            {EXAMPLE_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="advisor-example-chip"
                onClick={() => sendMessage(prompt)}
              >
                {prompt}
              </button>
            ))}
          </div>
        </div>
      )}

      <p role="status" className="sr-only">{announcement}</p>
      <div className="advisor-transcript" ref={transcriptRef}>
        {messages.map((message) =>
          message.role === "user" ? (
            <div
              key={message.id}
              className="advisor-bubble advisor-bubble--user"
              dir="auto"
            >
              {message.text}
            </div>
          ) : (
            <div
              key={message.id}
              className="advisor-bubble advisor-bubble--assistant"
            >
              <VerdictBanner recommendation={message.recommendation} />
              {message.recommendation === "diy" ? (
                <DiyGuidance guidance={message.guidance} />
              ) : (
                <p className="advisor-guidance-text" dir="auto">{message.guidance}</p>
              )}
              {message.recommendation === "mechanic" && (
                <a
                  className="advisor-mechanic-link"
                  href={FIND_MECHANIC_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <PinIcon />
                  {t("Find a mechanic near me")}
                </a>
              )}
              {youtubeVideoId(message.videoUrl) && (
                <a
                  className="advisor-video-card"
                  href={`https://www.youtube.com/watch?v=${youtubeVideoId(message.videoUrl)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span className="advisor-video-card__thumbnail-wrap">
                    <img
                      className="advisor-video-card__thumbnail"
                      src={`https://img.youtube.com/vi/${youtubeVideoId(message.videoUrl)}/hqdefault.jpg`}
                      alt=""
                    />
                    <span className="advisor-video-card__play" aria-hidden="true">
                      <Play size={14} />
                    </span>
                  </span>
                  <span className="advisor-video-card__body">
                    <span className="advisor-video-card__title">
                      {message.videoTitle}
                    </span>
                    <span className="advisor-video-card__cta">
                      <Play size={12} />
                      {t("Watch on YouTube")}
                    </span>
                  </span>
                </a>
              )}
              {message.recommendation === "diy" && message.dbId && (
                <div className="advisor-fix-feedback">
                  {message.markedFixed == null || message.editingFixed ? (
                    <>
                      <span className="advisor-fix-feedback__prompt">
                        {t("Did this fix it?")}
                      </span>
                      <button
                        type="button"
                        className="advisor-fix-feedback__btn"
                        disabled={message.markingFixed}
                        onClick={() => handleMarkFixed(message.id, message.dbId, true)}
                      >
                        {t("Yes")}
                      </button>
                      <button
                        type="button"
                        className="advisor-fix-feedback__btn"
                        disabled={message.markingFixed}
                        onClick={() => handleMarkFixed(message.id, message.dbId, false)}
                      >
                        {t("No")}
                      </button>
                    </>
                  ) : (
                    <span className="advisor-fix-feedback__answered">
                      {message.markedFixed ? (
                        <>
                          <Check size={14} /> {t("You said this fixed it")}
                        </>
                      ) : (
                        t("You said this didn't fix it")
                      )}{" "}
                      <button
                        type="button"
                        className="advisor-fix-feedback__change"
                        onClick={() => handleEditMarkFixed(message.id)}
                      >
                        {t("Change")}
                      </button>
                    </span>
                  )}
                  {message.markFixedError && (
                    <p role="alert" className="auth-form__error advisor-fix-feedback__error">
                      {message.markFixedError}
                    </p>
                  )}
                </div>
              )}
            </div>
          ),
        )}
        {submitting && (
          <div className="advisor-bubble advisor-bubble--assistant advisor-bubble--loading">{rich("{0}Thinking…", <span className="advisor-typing" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>)}
          </div>
        )}
        {error && (
          <p role="alert" className="auth-form__error">
            {error}
          </p>
        )}
      </div>

      <form onSubmit={handleSubmit} className="advisor-input-row">
        <input
          ref={inputRef}
          type="text"
          placeholder={t("Describe your issue, e.g. grinding noise when braking")}
          // Same cap as the backend (MAX_DESCRIPTION_CHARS in ai_advisor.py).
          maxLength={1000}
          value={description}
          onChange={(event) => handleDescriptionChange(event.target.value)}
          disabled={submitting}
          aria-describedby="advisorInputHint"
        />
        <button
          className="btn-primary"
          type="submit"
          disabled={submitting || !description.trim()}
        >
          {t("Send")}
        </button>
      </form>
      <p id="advisorInputHint" className="form-hint">
        {t("Don't include personal details such as names, license plates or phone numbers.")}
      </p>
      <PhotoScan onFinding={handleFinding} disabled={submitting} />
      <p className="advisor-disclaimer">
        {t("AI-generated guidance, not a substitute for a professional inspection.")}
      </p>
    </div>
    </PageShell>
  );
}

export default AIAdvisorPage;

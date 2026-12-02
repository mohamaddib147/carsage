# Best-effort YouTube DIY video lookup for AI Advisor (CAR-40): searches
# YouTube Data API v3 for a tutorial matching the car + issue, used only
# when the recommendation is 'diy' (mechanic recommendations don't need
# a video, conserving quota), and only returns a video whose title shares
# a meaningful word with the problem (PLAN-12). Isolated in one function
# so a failure, quota exhaustion, or no-key-configured case can never
# break or block the classification response it's attached to.

import re

import httpx

from app.config import YOUTUBE_API_KEY

YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search"

# Keep the query focused — a long full issue description dilutes search
# relevance more than it helps.
MAX_DESCRIPTION_CHARS = 100

# A search costs the same quota whatever maxResults is, so fetch a few
# candidates to check instead of trusting the first.
MAX_RESULTS = 5
AUTOS_AND_VEHICLES_CATEGORY = "2"

# Words that say nothing about WHICH problem a video covers: common
# English words plus generic how-to/repair vocabulary found in almost
# every DIY title. Words of three letters or fewer are ignored anyway.
IGNORED_WORDS = frozenset(
    {
        "about", "after", "again", "also", "before", "been", "being", "best",
        "could", "does", "doesn", "doing", "done", "easy", "every", "from",
        "have", "here", "into", "just", "keeps", "like", "made", "make",
        "more", "most", "much", "only", "other", "over", "really", "should",
        "some", "something", "still", "than", "that", "their", "them", "then",
        "there", "these", "they", "thing", "this", "very", "what", "when",
        "where", "which", "while", "will", "with", "without", "would", "your",
        "yours", "fixed", "fixes", "fixing", "repair", "repaired",
        "repairing", "repairs", "replace", "replaced", "replacement",
        "replacing", "problem", "problems", "issue", "issues", "solved",
        "solution", "guide", "tutorial", "video", "step", "steps", "quick",
        "simple", "minutes", "cars", "vehicle", "vehicles", "work", "working",
        "works", "need", "needs",
        # Arabic: car, the car, my car, problem, the problem, repair, method
        "سيارة", "السيارة", "سيارتي", "مشكلة", "المشكلة", "اصلاح", "إصلاح",
        "تصليح", "طريقة",
    }
)

# Car words too short to pass the length rule but specific enough to
# identify a problem ("oil change", "ABS light").
SHORT_CAR_WORDS = frozenset({"oil", "gas", "fan", "cap", "abs"})

_WORD = re.compile(r"\w+")


def _words(text) -> set[str]:
    """Splits text into lowercase words longer than three characters,
    keeping the short car words in SHORT_CAR_WORDS.

    Args:
        text: Any value; it is converted with str() (a year may be an int).

    Returns:
        The set of lowercase words of four or more characters, plus any
        SHORT_CAR_WORDS present.
    """
    return {
        w
        for w in _WORD.findall(str(text).lower())
        if len(w) > 3 or w in SHORT_CAR_WORDS
    }


def _build_query(car_context: dict, description: str) -> str:
    """Builds a search query from the car's year/make/model plus the
    issue description, e.g. "2005 Mercedes-Benz C230 squeaking brakes
    when cold fix"."""
    car_line = " ".join(
        str(value)
        for value in (
            car_context.get("year"),
            car_context.get("make"),
            car_context.get("model"),
        )
        if value
    )
    issue = description.strip()[:MAX_DESCRIPTION_CHARS]
    return f"{car_line} {issue} fix".strip()


def _pick_relevant(items, car_context: dict, description: str) -> dict | None:
    """Picks the search result whose title is most plausibly about the problem.

    A title qualifies only if it shares a meaningful word with the
    description; the car's make, model and year never count, since the
    query itself contains them. Among qualifying titles, the one sharing
    the most problem words wins; an equal count goes to the title naming
    the make or model (never the year), then to YouTube's order.

    shortcut: exact word match, no stemming ("brake" won't match
    "Brakes") — misses mean no video, the safe side; add stemming if
    too many good videos are dropped.

    Args:
        items: The "items" list from the YouTube search response.
        car_context: A dict with any of "make", "model", "year".
        description: The owner's issue description.

    Returns:
        {"video_title": str, "video_url": str}, or None if no title qualifies.
    """
    car_words = _words(f"{car_context.get('make') or ''} {car_context.get('model') or ''}")
    year_words = _words(car_context.get("year") or "")
    problem_words = _words(description) - IGNORED_WORDS - car_words - year_words
    if not problem_words or not isinstance(items, list):
        return None

    best, best_score = None, (0, False)
    for item in items:
        try:
            video_id = item["id"]["videoId"]
            title = item["snippet"]["title"]
        except (KeyError, TypeError):
            continue  # one malformed item must not hide the others
        if not video_id or not isinstance(title, str) or not title:
            continue
        title_words = _words(title)
        # (shared problem words, names make/model); strict > keeps YouTube's order on ties
        score = (len(title_words & problem_words), bool(title_words & car_words))
        if score[0] and score > best_score:
            best, best_score = {
                "video_title": title,
                "video_url": f"https://www.youtube.com/watch?v={video_id}",
            }, score
    return best


def search_diy_video(car_context: dict, description: str) -> dict | None:
    """
    Searches YouTube for a DIY tutorial video matching the car and issue.

    Asks for up to five Autos & Vehicles results and accepts only one
    whose title shares a meaningful word with the description (see
    _pick_relevant).

    Args:
        car_context: A dict with any of "make", "model", "year".
        description: The owner's issue description.

    Returns:
        {"video_title": str, "video_url": str} for the chosen result, or
        None if YOUTUBE_API_KEY isn't configured, the API call fails or
        hits its quota, or no result is plausibly about the problem —
        never raises, since a missing video must never block or break the
        AI Advisor response.
    """
    if not YOUTUBE_API_KEY:
        return None

    try:
        response = httpx.get(
            YOUTUBE_SEARCH_URL,
            params={
                "part": "snippet",
                "q": _build_query(car_context, description),
                "type": "video",  # required by the API with videoCategoryId
                "videoCategoryId": AUTOS_AND_VEHICLES_CATEGORY,
                "maxResults": MAX_RESULTS,
                "safeSearch": "strict",
                "key": YOUTUBE_API_KEY,
            },
            timeout=10.0,
        )
        response.raise_for_status()
        data = response.json()
    except (httpx.HTTPError, ValueError):
        # ValueError: a 200 whose body isn't JSON (e.g. an HTML error page).
        return None

    if not isinstance(data, dict):
        return None
    return _pick_relevant(data.get("items"), car_context, description)

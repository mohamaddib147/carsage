# IPT Lebanon publishes a dated price table. Only accept a complete bulletin
# from the current window. Try LBCI, then L'Orient Today with the same date rule.
# All quote 20 L. Store LBP per liter and convert only for display.
# L'Orient Today scraping approach (documented because it WILL break if the site changes;
# every step degrades to "no result" -> the cached price is used):
#   1. There is no fixed "current prices" URL, so fetch the site's keyword
#      listing pages (KEYWORD_LISTING_URLS — /keyword/<id>-fuel-prices and
#      /keyword/<id>-gasoline; the plain /tag/... paths 404). They are
#      server-rendered, newest article first, and include unrelated news.
#   2. Collect the article links (/article/<numeric id>/<slug>.html), keep
#      those whose slug looks fuel-related, and try the newest first
#      (highest numeric id), up to MAX_ARTICLES_TO_TRY. The site rejects
#      obvious bot user agents, so a browser-like User-Agent is sent, and
#      pages are fetched with the standard library (urllib) rather than
#      httpx: the site is behind Cloudflare, which answers 403 to httpx's
#      TLS handshake even with an identical browser User-Agent but lets
#      urllib through. If that ever stops working, the failure is graceful
#      (last cached price is used) — see _fetch_text.
#   3. In an article's text, the prices appear as lines such as
#         "20 liters of 95-octane gasoline: LL 2,810,000, an increase of ..."
#         "20 liters of 98-octane gasoline: LL 2,828,000, ..."
#         "20 liters of diesel (for vehicles): LL 2,768,000, ..."
#      Regexes below pull the LL figure; the first article in which all
#      three parse (and pass a sanity range) wins, and its URL is stored as
#      the row's source_label.
#   4. The site quotes 20-liter canister totals, so divide by 20 to store
#      LBP per liter.
#
# USD figures shown alongside LBP (e.g. on the fuel-prices endpoint) use
# the LBP_PER_USD deployment setting in app.config.

import asyncio
import logging
import http.client
from threading import Lock
from time import monotonic
import re
import urllib.request
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, unquote, urljoin

from bs4 import BeautifulSoup

from app.config import LBP_PER_USD
from app.services.beirut_time import BEIRUT
from app.supabase_client import supabase

IPT_URL = "https://www.iptgroup.com.lb/ipt/en/our-stations/fuel-prices"

LBCI_URL = "https://www.lbcgroup.tv/news/lebanon-news/en"
SITE_URL = "https://today.lorientlejour.com"
KEYWORD_LISTING_URLS = (
    f"{SITE_URL}/keyword/23993-fuel-prices",
    f"{SITE_URL}/keyword/25091-gasoline",
)
MAX_ARTICLES_TO_TRY = 8
REQUEST_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    ),
    "Accept-Language": "en",
}
LITERS_PER_PRICED_UNIT = 20
# Tuesday and Friday, 10:15 UTC (12:15 or 13:15 in Beirut).
_refresh_lock = Lock()
_retry_after = 0.0
logger = logging.getLogger(__name__)


def publication_window(now: datetime) -> datetime:
    utc = now.astimezone(timezone.utc)
    cutoff = utc.replace(hour=10, minute=15, second=0, microsecond=0)
    if utc < cutoff:
        cutoff -= timedelta(days=1)
    return cutoff - timedelta(days=min((cutoff.weekday() - day) % 7 for day in (1, 4)))


async def refresh_schedule():
    """Catch up after sleep, then check at the next publication or retry a late article."""
    while True:
        try:
            await asyncio.to_thread(get_current_fuel_prices)
        except Exception:
            logger.warning("Fuel price refresh unavailable. Retrying in one hour.")
            await asyncio.sleep(3600)
            continue
        now = datetime.now(timezone.utc)
        window = publication_window(now)
        following = window + timedelta(days=3 if window.weekday() == 1 else 4)
        delay = (following - now).total_seconds()
        if _retry_after:
            delay = min(delay, max(1, _retry_after - monotonic()))
        await asyncio.sleep(delay)


# Rows scraped from the retired, stale source are never treated as fresh,
# so the next request re-scrapes even if they are only a few days old.
RETIRED_SOURCE_MARKER = "dgo.gov.lb"

# Sanity range for a per-liter price in LBP. Real prices are ~1e5 today;
# this only exists to reject a mis-parsed figure (e.g. a 10x error, or a
# USD amount picked up by mistake) instead of storing it.
MIN_PLAUSIBLE_LBP_PER_LITER = 10_000
MAX_PLAUSIBLE_LBP_PER_LITER = 1_000_000




FUEL_TYPES = ("95_octane", "98_octane", "diesel")

_LL = r"(?:LL|L\.L\.)\s*(\d[\d,\.]*)"
_PRICE_PATTERNS = {
    "95_octane": re.compile(
        r"20\s*liters?\s+of\s+95[-\s]?octane(?:\s+gasoline)?\s*:\s*" + _LL, re.I
    ),
    "98_octane": re.compile(
        r"20\s*liters?\s+of\s+98[-\s]?octane(?:\s+gasoline)?\s*:\s*" + _LL, re.I
    ),
    "diesel": re.compile(
        r"20\s*liters?\s+of\s+diesel(?:\s*\(for vehicles\))?\s*:\s*" + _LL, re.I
    ),
}
_ARTICLE_HREF = re.compile(r"/article/(\d+)/([a-z0-9-]+)\.html", re.I)
_FUEL_SLUG_WORDS = (
    "fuel",
    "gasoline",
    "gas",
    "petrol",
    "diesel",
    "mazout",
    "price",
    "octane",
)


class FuelPriceError(Exception):
    """Raised when a current fuel price genuinely can't be determined —
    the scrape failed AND there's no cached price to fall back to. Its
    message is safe to show to the end user."""


def _fetch_text(url: str) -> str:
    """GETs a page and returns its text. Raises OSError / HTTPException on
    any network or HTTP-status failure (callers treat all of those as "this
    page isn't available")."""
    request = urllib.request.Request(url, headers=REQUEST_HEADERS)
    with urllib.request.urlopen(request, timeout=6.0) as response:
        return response.read().decode("utf-8", errors="replace")


_FETCH_ERRORS = (OSError, http.client.HTTPException)


def _article_id(url: str) -> int:
    return int(_ARTICLE_HREF.search(url).group(1))


def _find_article_urls(listing_html: str) -> list[str]:
    """Returns fuel-related article URLs from a keyword listing page,
    newest (highest article id) first, without duplicates."""
    soup = BeautifulSoup(listing_html, "html.parser")
    found: dict[int, str] = {}
    for link in soup.find_all("a", href=True):
        match = _ARTICLE_HREF.search(link["href"])
        if not match:
            continue
        article_id, slug = int(match.group(1)), match.group(2).lower()
        if any(word in slug for word in _FUEL_SLUG_WORDS):
            found.setdefault(article_id, urljoin(SITE_URL, link["href"]))
    return [found[article_id] for article_id in sorted(found, reverse=True)]


def _parse_prices_from_article(html: str) -> dict[str, float] | None:
    """Returns {fuel_type: price_per_liter_lbp} if the article states all
    three 20-liter prices and they look plausible, else None."""
    text = BeautifulSoup(html, "html.parser").get_text(" ")
    text = re.sub(r"\s+", " ", text.replace("\xa0", " "))

    prices = {}
    for fuel_type, pattern in _PRICE_PATTERNS.items():
        match = pattern.search(text)
        if match is None:
            return None
        try:
            total = float(match.group(1).replace(",", "").rstrip("."))
        except ValueError:
            return None
        per_liter = round(total / LITERS_PER_PRICED_UNIT, 2)
        if not MIN_PLAUSIBLE_LBP_PER_LITER <= per_liter <= MAX_PLAUSIBLE_LBP_PER_LITER:
            return None
        prices[fuel_type] = per_liter
    return prices


def _parse_ipt(html: str, now: datetime) -> tuple[dict[str, float], str] | None:
    text = BeautifulSoup(html, "html.parser").get_text(" ", strip=True)
    heading = re.search(r"Weekly Fuel Prices\s+(\d{1,2})\s*/\s*(\d{1,2})\s*/\s*(\d{4})", text, re.I)
    if not heading:
        return None
    day, month, year = map(int, heading.groups())
    try:
        issued = datetime(year, month, day).date()
    except ValueError:
        return None
    if not publication_window(now).date() <= issued <= now.astimezone(BEIRUT).date():
        return None
    prices = {}
    for grade, label in (("95_octane", "UNL 95"), ("98_octane", "UNL 98"), ("diesel", "Diesel")):
        match = re.search(label + r"\s+([0-9]{1,3}(?:,[0-9]{3})+)\s*L\.L\.", text[heading.end():], re.I)
        if not match:
            return None
        price = int(match[1].replace(",", "")) / LITERS_PER_PRICED_UNIT
        if not MIN_PLAUSIBLE_LBP_PER_LITER <= price <= MAX_PLAUSIBLE_LBP_PER_LITER:
            return None
        prices[grade] = price
    return prices, f"{IPT_URL}#{issued.isoformat()}"


def _current_article(meta, now: datetime) -> bool:
    if not meta:
        return False
    try:
        issued = datetime.fromisoformat(meta.get("content", ""))
    except (ValueError, TypeError):
        return False
    return (
        issued.tzinfo is not None
        and issued <= now
        and issued.astimezone(BEIRUT).date() >= publication_window(now).date()
    )


def _parse_lbci(html: str, now: datetime) -> dict[str, float] | None:
    """Read only the Arabic article body, excluding related stories and LPG."""
    page = BeautifulSoup(html, "html.parser")
    if not _current_article(page.find("meta", itemprop="datePublished"), now):
        return None
    body = page.select_one(".LongDesc")
    if not body:
        return None
    text = body.get_text(" ", strip=True)
    prices = {}
    for grade, label in (
        ("95_octane", r"بنزين\s*95(?:\s*[أا]وكتان)?"),
        ("98_octane", r"بنزين\s*98(?:\s*[أا]وكتان)?"),
        ("diesel", "مازوت"),
    ):
        amounts = re.findall(label + r"\s*[:：]\s*([0-9]{1,3}(?:,[0-9]{3}){1,2})\s*ليرة", text)
        if len(amounts) != 1:
            return None
        price = int(amounts[0].replace(",", "")) / LITERS_PER_PRICED_UNIT
        if not MIN_PLAUSIBLE_LBP_PER_LITER <= price <= MAX_PLAUSIBLE_LBP_PER_LITER:
            return None
        prices[grade] = price
    return prices


def _lbci_bulletin(now: datetime) -> tuple[dict[str, float], str] | None:
    try:
        page = BeautifulSoup(_fetch_text(LBCI_URL), "html.parser")
    except _FETCH_ERRORS:
        return None
    articles = {}
    for link in page.select("a[href]"):
        path = unquote(link["href"])
        match = re.fullmatch(r"/news/[a-z-]+/([0-9]{1,10})/([^/]+)/ar", path)
        if match and re.search("محروقات|بنزين|مازوت", match[2]):
            articles[int(match[1])] = urljoin(LBCI_URL, quote(path))
    for number in sorted(articles, reverse=True)[:3]:
        url = articles[number]
        try:
            prices = _parse_lbci(_fetch_text(url), now)
        except _FETCH_ERRORS:
            continue
        if prices:
            return prices, url
    return None


def scrape_fuel_prices() -> tuple[dict[str, float], str]:
    """Get three prices in LBP/L and a source URL, or raise FuelPriceError."""
    now = datetime.now(timezone.utc)
    try:
        bulletin = _parse_ipt(_fetch_text(IPT_URL), now)
        if bulletin:
            return bulletin
    except _FETCH_ERRORS:
        pass

    bulletin = _lbci_bulletin(now)
    if bulletin:
        return bulletin

    article_urls: list[str] = []
    listing_fetched = False
    for listing_url in KEYWORD_LISTING_URLS:
        try:
            listing_html = _fetch_text(listing_url)
        except _FETCH_ERRORS:
            continue
        listing_fetched = True
        for url in _find_article_urls(listing_html):
            if url not in article_urls:
                article_urls.append(url)

    if not listing_fetched:
        raise FuelPriceError("Could not reach the fuel price source.")

    # Newest first across all listings (article ids grow over time).
    article_urls.sort(key=_article_id, reverse=True)

    for url in article_urls[:MAX_ARTICLES_TO_TRY]:
        try:
            article_html = _fetch_text(url)
        except _FETCH_ERRORS:
            continue
        meta = BeautifulSoup(article_html, "html.parser").find("meta", property="article:published_time")
        if not _current_article(meta, now):
            continue
        prices = _parse_prices_from_article(article_html)
        if prices is not None:
            return prices, url

    raise FuelPriceError("Could not find a current fuel price on the source page.")


def _get_cached_prices() -> dict[str, dict]:
    """Returns the most recent cached price per fuel type (only for
    types that have ever been cached — may be a partial dict)."""
    cached = {}
    for fuel_type in FUEL_TYPES:
        result = (
            supabase.table("fuel_prices")
            .select("price_per_liter_lbp, scraped_at, source_label")
            .eq("fuel_type", fuel_type)
            .order("scraped_at", desc=True)
            .limit(1)
            .execute()
        )
        if result.data:
            cached[fuel_type] = result.data[0]
    return cached


def _validated_price(row: dict, now: datetime):
    try:
        price = float(row["price_per_liter_lbp"])
        updated = datetime.fromisoformat(row["scraped_at"])
    except (TypeError, ValueError, KeyError):
        return None
    if not MIN_PLAUSIBLE_LBP_PER_LITER <= price <= MAX_PLAUSIBLE_LBP_PER_LITER:
        return None
    if updated.tzinfo is None or updated > now + timedelta(minutes=1):
        return None
    label = row.get("source_label") or ""
    source = next((name for prefix, name in (
        (IPT_URL, "IPT Lebanon"),
        ("https://www.lbcgroup.tv/", "LBCI"),
        (SITE_URL + "/", "L'Orient Today"),
    ) if label.startswith(prefix)), None)
    return price, {
        "source": source or "Saved price",
        "updated_at": updated.isoformat(),
        "stale": not source or updated < publication_window(now),
    }


def read_price_history() -> dict[str, list[dict]]:
    """One observed price per Beirut day and grade. Keep the last sample of each day."""
    now = datetime.now(timezone.utc)
    result = (
        supabase.table("fuel_prices")
        .select("fuel_type, price_per_liter_lbp, scraped_at, source_label")
        .gte("scraped_at", (now - timedelta(days=370)).isoformat())
        .order("scraped_at", desc=True)
        .limit(1000)
        .execute()
    )
    days = {grade: {} for grade in FUEL_TYPES}
    for row in result.data or []:
        grade = row.get("fuel_type")
        record = _validated_price(row, now)
        if grade not in days or not record:
            continue
        price, info = record
        if info["source"] == "Saved price":
            continue
        date = datetime.fromisoformat(info["updated_at"]).astimezone(BEIRUT).date().isoformat()
        days[grade].setdefault(date, {"date": date, "lbp_per_liter": price, "source": info["source"]})
    return {grade: list(reversed(values.values())) for grade, values in days.items()}


def read_price_snapshot() -> tuple[dict[str, float], dict[str, dict]]:
    """Only the scheduler contacts publishers. Requests never wait on its lock."""
    try:
        rows = _get_cached_prices()
    except Exception as exc:
        raise FuelPriceError("Saved prices are unavailable. Enter a price manually.") from exc
    now = datetime.now(timezone.utc)
    prices, details = {}, {}
    for grade, row in rows.items():
        record = _validated_price(row, now)
        if record:
            prices[grade], details[grade] = record
    if not prices:
        raise FuelPriceError("No saved fuel prices yet. Enter a price manually or try again shortly.")
    return prices, details


def get_current_fuel_prices() -> dict[str, float]:
    # Serialize cold starts and concurrent requests on the single Render worker.
    with _refresh_lock:
        return _refresh_prices()


def _refresh_prices() -> dict[str, float]:
    """
    Returns the current price per liter (LBP) for each fuel type, using
    the cache if it's fresh (checked since the most recent publication window, and not from
    the retired dgo.gov.lb source), otherwise scraping and re-caching.
    Falls back to the last cached price (of any age) if a fresh scrape
    fails.

    Returns:
        {fuel_type: price_per_liter_lbp} for "95_octane", "98_octane", "diesel".

    Raises:
        FuelPriceError: if the scrape fails and there is no cached price
            at all yet (only possible before the very first successful scrape).
    """
    global _retry_after
    cached = _get_cached_prices()
    now = datetime.now(timezone.utc)

    is_fresh = len(cached) == len(FUEL_TYPES) and all(
        publication_window(now) <= datetime.fromisoformat(row["scraped_at"]) <= now
        and RETIRED_SOURCE_MARKER not in (row.get("source_label") or "")
        for row in cached.values()
    )
    if is_fresh:
        _retry_after = 0.0
    if is_fresh or (cached and monotonic() < _retry_after):
        return {ft: row["price_per_liter_lbp"] for ft, row in cached.items()}

    try:
        fresh_prices, source_url = scrape_fuel_prices()
        previous = [int(match.group(1)) for row in cached.values()
                    if (match := _ARTICLE_HREF.search(row.get("source_label") or ""))]
        if previous and _ARTICLE_HREF.search(source_url) and _article_id(source_url) <= max(previous):
            raise FuelPriceError("No newer price bulletin yet.")
    except FuelPriceError:
        _retry_after = monotonic() + 3600
        logger.warning("No fresh fuel bulletin. Keeping the last prices and retrying.")
        if cached:
            return {ft: row["price_per_liter_lbp"] for ft, row in cached.items()}
        raise

    supabase.table("fuel_prices").insert(
        [
            {
                "fuel_type": fuel_type,
                "price_per_liter_lbp": price,
                "source_label": source_url,
            }
            for fuel_type, price in fresh_prices.items()
        ]
    ).execute()

    _retry_after = 0.0
    return fresh_prices


def lbp_to_usd(amount_lbp: float) -> float:
    """Converts an LBP amount to USD using the fixed rate above."""
    return round(amount_lbp / LBP_PER_USD, 2)

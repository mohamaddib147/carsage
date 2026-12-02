# Tests the YouTube DIY video lookup: the normal case, the relevance
# check on titles (PLAN-12), the search request parameters, and no
# results, no configured key, a simulated API failure or a malformed
# response all falling back to None cleanly. All outbound httpx calls
# are mocked so these never hit the real API.

from unittest.mock import MagicMock, patch

import httpx
import pytest

from app.services.youtube_client import _build_query, search_diy_video


def _mock_response(json_body, status_code=200):
    response = MagicMock()
    response.status_code = status_code
    response.json.return_value = json_body
    response.raise_for_status.side_effect = (
        None
        if status_code < 400
        else httpx.HTTPStatusError("error", request=MagicMock(), response=response)
    )
    return response


SEARCH_RESULT = {
    "items": [
        {
            "id": {"videoId": "abc123"},
            "snippet": {"title": "How to Fix Squeaking Brakes"},
        }
    ]
}


def test_build_query_combines_car_context_and_the_issue_description():
    query = _build_query(
        {"year": 2005, "make": "Mercedes-Benz", "model": "C230"},
        "Squeaking brakes when cold",
    )
    assert query == "2005 Mercedes-Benz C230 Squeaking brakes when cold fix"


def test_build_query_truncates_a_very_long_description():
    query = _build_query({"make": "Honda"}, "x" * 500)
    # "Honda " (6 chars) + 100-char truncated description + " fix" (4 chars)
    assert len(query) == 6 + 100 + 4


def test_search_diy_video_returns_the_top_result_on_the_normal_path(monkeypatch):
    monkeypatch.setattr("app.services.youtube_client.YOUTUBE_API_KEY", "test-key")

    with patch(
        "app.services.youtube_client.httpx.get",
        return_value=_mock_response(SEARCH_RESULT),
    ) as mock_get:
        result = search_diy_video({"make": "Honda", "model": "Civic"}, "Squeaking brakes")

    assert result == {
        "video_title": "How to Fix Squeaking Brakes",
        "video_url": "https://www.youtube.com/watch?v=abc123",
    }
    mock_get.assert_called_once()


def test_search_diy_video_returns_none_with_no_results(monkeypatch):
    monkeypatch.setattr("app.services.youtube_client.YOUTUBE_API_KEY", "test-key")

    with patch(
        "app.services.youtube_client.httpx.get",
        return_value=_mock_response({"items": []}),
    ):
        result = search_diy_video({"make": "Honda"}, "A very obscure issue")

    assert result is None


def test_search_diy_video_returns_none_without_a_configured_key(monkeypatch):
    monkeypatch.setattr("app.services.youtube_client.YOUTUBE_API_KEY", "")

    with patch("app.services.youtube_client.httpx.get") as mock_get:
        result = search_diy_video({"make": "Honda"}, "Squeaking brakes")

    assert result is None
    mock_get.assert_not_called()


def test_search_diy_video_returns_none_on_a_quota_exceeded_style_failure(monkeypatch):
    monkeypatch.setattr("app.services.youtube_client.YOUTUBE_API_KEY", "test-key")

    with patch(
        "app.services.youtube_client.httpx.get",
        return_value=_mock_response({"error": "quota exceeded"}, status_code=403),
    ):
        result = search_diy_video({"make": "Honda"}, "Squeaking brakes")

    assert result is None


def test_search_diy_video_returns_none_on_a_network_failure(monkeypatch):
    monkeypatch.setattr("app.services.youtube_client.YOUTUBE_API_KEY", "test-key")

    with patch(
        "app.services.youtube_client.httpx.get",
        side_effect=httpx.ConnectError("boom"),
    ):
        result = search_diy_video({"make": "Honda"}, "Squeaking brakes")

    assert result is None


# --- PLAN-12: only accept a video whose title is plausibly about the problem --


def _items(*titles):
    """Builds a YouTube search response body with one video per title.

    Args:
        titles: Video titles, in result order; video ids are v0, v1, ...

    Returns:
        A dict shaped like the search.list JSON body.
    """
    return {
        "items": [
            {"id": {"videoId": f"v{i}"}, "snippet": {"title": title}}
            for i, title in enumerate(titles)
        ]
    }


def _search(monkeypatch, body, car, description):
    """Runs search_diy_video against a mocked YouTube response.

    Args:
        monkeypatch: The pytest monkeypatch fixture (sets a fake key).
        body: The JSON body the mocked search returns.
        car: The car_context dict.
        description: The owner's issue description.

    Returns:
        A (result, mock_get) pair.
    """
    monkeypatch.setattr("app.services.youtube_client.YOUTUBE_API_KEY", "test-key")
    with patch(
        "app.services.youtube_client.httpx.get", return_value=_mock_response(body)
    ) as mock_get:
        return search_diy_video(car, description), mock_get


def test_skips_unrelated_titles_and_returns_the_third_that_matches(monkeypatch):
    """The first matching title wins even when it is not the top result."""
    result, _ = _search(
        monkeypatch,
        _items(
            "Toyota Corolla full review",
            "Top 10 cars of 2024",
            "How to replace the cabin air filter",
            "Cabin filter change in 5 minutes",
        ),
        {"make": "Toyota", "model": "Corolla", "year": 2015},
        "Cabin air filter is dirty",
    )
    assert result == {
        "video_title": "How to replace the cabin air filter",
        "video_url": "https://www.youtube.com/watch?v=v2",
    }


def test_search_asks_for_five_autos_and_vehicles_videos_with_safe_search(monkeypatch):
    """The request asks for 5 Autos & Vehicles videos with safe search on."""
    _, mock_get = _search(monkeypatch, _items(), {"make": "Honda"}, "Squeaking brakes")

    params = mock_get.call_args.kwargs["params"]
    assert params["maxResults"] == 5
    assert params["videoCategoryId"] == "2"
    assert params["type"] == "video"
    assert params["safeSearch"] == "strict"


def test_returns_none_when_no_title_shares_a_problem_word(monkeypatch):
    """No video is attached when no title shares a problem word."""
    result, _ = _search(
        monkeypatch,
        _items("Honda Civic review", "Best road trip songs", "Car wash ASMR"),
        {"make": "Honda", "model": "Civic"},
        "Squeaking brakes",
    )
    assert result is None


@pytest.mark.parametrize(
    "description",
    [
        "refill washer fluid",
        "refill washer fluid on my mercedes",  # make typed by the user proves nothing either
    ],
)
def test_a_title_matching_only_the_make_or_model_is_rejected(monkeypatch, description):
    """A title sharing only the make or model never qualifies."""
    # QA regression: an unrelated Mercedes video was attached to a washer-fluid question.
    result, _ = _search(
        monkeypatch,
        _items("Mercedes w221 S550 electrical problems solved"),
        {"make": "Mercedes-Benz", "model": "S550", "year": 2008},
        description,
    )
    assert result is None


def test_make_or_model_only_breaks_a_tie_between_matching_titles(monkeypatch):
    """Among matching titles, one naming the make or model is preferred."""
    result, _ = _search(
        monkeypatch,
        _items(
            "Washer fluid refill on any car",
            "Mercedes S550 electrical problems solved",  # make only: never qualifies
            "Mercedes S550 washer fluid refill",
        ),
        {"make": "Mercedes-Benz", "model": "S550"},
        "refill washer fluid",
    )
    assert result["video_url"] == "https://www.youtube.com/watch?v=v2"


def test_the_year_does_not_break_a_tie(monkeypatch):
    """Only make or model may break a tie; a year in the title must not."""
    result, _ = _search(
        monkeypatch,
        _items("Squeaking brakes fix", "2015 squeaking brakes"),
        {"make": "Honda", "year": 2015},
        "Squeaking brakes",
    )
    assert result["video_url"] == "https://www.youtube.com/watch?v=v0"


def test_the_title_sharing_the_most_problem_words_wins(monkeypatch):
    """"oil change" prefers the oil video over an earlier "change" one."""
    result, _ = _search(
        monkeypatch,
        _items("Change your wiper blades", "Top 10 cars", "How to change your oil"),
        {"make": "Toyota"},
        "oil change",
    )
    assert result["video_url"] == "https://www.youtube.com/watch?v=v2"


def test_more_shared_words_beat_naming_the_make(monkeypatch):
    """Overlap counts first; make or model only breaks an equal count."""
    result, _ = _search(
        monkeypatch,
        _items(
            "Honda squeaking door",
            "Squeaking brakes when cold",
            "Honda squeaking brakes",
        ),
        {"make": "Honda"},
        "squeaking brakes cold",
    )
    assert result["video_url"] == "https://www.youtube.com/watch?v=v1"


@pytest.mark.parametrize(
    "description, title",
    [
        ("low oil", "Oil drip under the engine"),
        ("out of gas", "Gas gauge reads empty"),
        ("noisy fan", "Fan noise at idle"),
        ("lost fuel cap", "Cap won't close"),
        ("abs light", "ABS sensor"),
        ("flat tyre", "Tyre puncture plug"),
        ("flat tire", "Tire puncture plug"),
    ],
)
def test_short_car_words_alone_can_qualify_a_title(monkeypatch, description, title):
    """oil, gas, fan, cap, abs (and tyre/tire) count despite being short."""
    result, _ = _search(monkeypatch, _items(title), {"make": "Kia"}, description)
    assert result is not None and result["video_title"] == title


@pytest.mark.parametrize(
    "titles, expected",
    [
        (("How to fix squeaking brakes", "Brake pad change"), None),
        (("صوت صرير الفرامل عند التوقف", "Brake pad change"), "v0"),
        # "the car" is shared but says nothing about the problem
        (("مشكلة كهرباء السيارة", "Brake pad change"), None),
    ],
)
def test_a_non_english_description_needs_a_genuinely_shared_word(monkeypatch, titles, expected):
    """An Arabic description only matches titles sharing a real problem word."""
    result, _ = _search(
        monkeypatch, _items(*titles), {"make": "Kia"}, "صوت صرير في الفرامل في السيارة"
    )
    if expected is None:
        assert result is None
    else:
        assert result["video_url"].endswith(expected)


def test_a_malformed_item_is_skipped_not_fatal(monkeypatch):
    """A malformed result is skipped and a later valid one still returned."""
    body = _items("Dead battery jump start")
    body["items"].insert(0, {"id": "broken"})
    result, _ = _search(monkeypatch, body, {"make": "Toyota"}, "dead battery")
    assert result["video_title"] == "Dead battery jump start"


# --- CAR-22: malformed responses must mean "no video", never a crash --------


def _fake_response(json_value=None, json_error=False):
    response = MagicMock()
    response.raise_for_status.return_value = None
    if json_error:
        response.json.side_effect = ValueError("not json")
    else:
        response.json.return_value = json_value
    return response


@pytest.mark.parametrize(
    "response",
    [
        _fake_response(json_error=True),  # 200 with an HTML/non-JSON body
        _fake_response([]),  # a list instead of an object
        _fake_response(None),
        _fake_response({"items": None}),
        _fake_response({"items": ["oops"]}),  # item is not an object
        # Titles mention "battery" so these fail on shape, not on relevance.
        _fake_response({"items": [{"id": "abc", "snippet": {"title": "battery"}}]}),  # id is a string
        _fake_response({"items": [{"id": {"videoId": "x"}}]}),  # snippet missing
        _fake_response({"items": [{"id": {}, "snippet": {"title": "battery"}}]}),  # no videoId
        _fake_response({"items": [{"id": {"videoId": ""}, "snippet": {"title": "battery"}}]}),  # empty id
        _fake_response({"items": [{"id": {"videoId": "x"}, "snippet": {"title": 7}}]}),  # title not a string
        _fake_response({"items": [{"id": {"videoId": "x"}, "snippet": {"title": ""}}]}),  # empty title
    ],
)
def test_search_diy_video_returns_none_for_a_malformed_response(monkeypatch, response):
    monkeypatch.setattr("app.services.youtube_client.YOUTUBE_API_KEY", "test-key")

    with patch("app.services.youtube_client.httpx.get", return_value=response):
        assert search_diy_video({"make": "Toyota"}, "dead battery") is None

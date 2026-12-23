# Tests POST /ai-advisor/classify: the normal flow (car ownership check,
# a new conversation + both messages persisted, LLM classification),
# appending to an existing conversation, a conversation that isn't the
# caller's own, a car that isn't the caller's own, the user's message
# still being saved when the LLM service fails (surfacing a clear 503),
# missing/empty description validation, missing authentication, the
# CAR-40 YouTube video wiring (saved + returned on a 'diy' match, absent
# on no match, and never even looked up for 'mechanic'), and the CAR-36
# NHTSA safety-data wiring (a recall/complaint match skips the LLM and
# forces 'mechanic', a vehicle NHTSA doesn't recognize gets a disclaimer
# appended to the normal LLM guidance, and an unreachable NHTSA API
# falls back to the normal LLM path unchanged).
#
# check_safety_data is auto-mocked to "no_match" for every test in this
# file except TestNHTSASafetyWiring, so the pre-CAR-36 tests exercise
# exactly the same path they did before that task — the NHTSA check
# simply wasn't there yet.

from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import get_current_user_id
from app.main import app
from app.services.llm_client import LLMError
from app.services.usage_limiter import UsageCheckFailed, UsageLimitExceeded

client = TestClient(app)


@pytest.fixture(autouse=True)
def _default_no_safety_match():
    with patch(
        "app.routers.ai_advisor.check_safety_data", return_value={"status": "no_match"}
    ):
        yield


@pytest.fixture(autouse=True)
def _default_no_usage_limiting():
    """Every test in this file except TestAdvisorUsageLimiting runs as
    though the AI-usage-limit check always passes, so the rest of this
    file's tests exercise exactly the same path they did before that
    wiring existed."""
    with patch("app.routers.ai_advisor.enforce_usage"):
        yield


def _build_mock_supabase(
    car_data, conversation_lookup_data=None, new_conversation_id="00000000-0000-4000-8000-000000000c01"
):
    """
    Mocks supabase.table(...) for "cars" (ownership check),
    "advisor_conversations" (lookup-by-id for an existing conversation,
    or insert for a new one), and "advisor_messages" (insert and update,
    each capturing every row). Matches supabase-py's real behavior where
    maybe_single().execute() returns None outright (not a response
    object with .data=None) when nothing matches.

    Returns (mock_supabase, captured_inserts, captured_updates) — each
    captured_updates entry is {"id": <message id>, **update_fields}.
    """
    mock_supabase = MagicMock()

    cars_table = MagicMock()
    cars_table.select.return_value.eq.return_value.eq.return_value.maybe_single.return_value.execute.return_value = (
        MagicMock(data=car_data) if car_data is not None else None
    )

    conversations_table = MagicMock()
    conversations_table.select.return_value.eq.return_value.eq.return_value.maybe_single.return_value.execute.return_value = (
        MagicMock(data=conversation_lookup_data)
        if conversation_lookup_data is not None
        else None
    )
    conversations_table.insert.return_value.execute.return_value = MagicMock(
        data=[{"id": new_conversation_id}]
    )

    messages_table = MagicMock()
    captured_inserts = []
    captured_updates = []
    counter = {"n": 0}

    def insert_message(row):
        captured_inserts.append(row)
        counter["n"] += 1
        message_id = f"msg-{counter['n']}"
        result = MagicMock()
        result.execute.return_value = MagicMock(data=[{"id": message_id, **row}])
        return result

    messages_table.insert.side_effect = insert_message

    def update_message(row):
        update_builder = MagicMock()

        def eq(_field, message_id):
            captured_updates.append({"id": message_id, **row})
            eq_builder = MagicMock()
            eq_builder.execute.return_value = MagicMock(
                data=[{"id": message_id, **row}]
            )
            return eq_builder

        update_builder.eq.side_effect = eq
        return update_builder

    messages_table.update.side_effect = update_message

    mock_supabase.table.side_effect = lambda name: {
        "cars": cars_table,
        "advisor_conversations": conversations_table,
        "advisor_messages": messages_table,
    }[name]

    return mock_supabase, captured_inserts, captured_updates


class TestPostClassify:
    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def test_returns_the_classification_and_persists_both_messages_in_a_new_conversation(
        self,
    ):
        mock_supabase, captured, _ = _build_mock_supabase(
            {"make": "Toyota", "model": "Corolla", "year": 2020}
        )
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue"
        ) as mock_classify, patch(
            "app.routers.ai_advisor.search_diy_video", return_value=None
        ):
            mock_classify.return_value = {
                "recommendation": "diy",
                "guidance": "Top up the washer fluid.",
            }

            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Washer fluid light is on"},
            )

        assert response.status_code == 200
        assert response.json() == {
            "conversation_id": "00000000-0000-4000-8000-000000000c01",
            "message_id": "msg-2",
            "recommendation": "diy",
            "guidance": "Top up the washer fluid.",
            "video_title": None,
            "video_url": None,
        }
        mock_classify.assert_called_once_with(
            "Washer fluid light is on",
            {"make": "Toyota", "model": "Corolla", "year": 2020},
        )
        assert captured == [
            {
                "conversation_id": "00000000-0000-4000-8000-000000000c01",
                "sender": "user",
                "message_text": "Washer fluid light is on",
            },
            {
                "conversation_id": "00000000-0000-4000-8000-000000000c01",
                "sender": "ai",
                "message_text": "Top up the washer fluid.",
                "recommendation": "diy",
            },
        ]

    def test_appends_to_an_existing_conversation_when_conversation_id_is_provided(self):
        mock_supabase, captured, _ = _build_mock_supabase(
            {"make": "Honda"}, conversation_lookup_data={"id": "00000000-0000-4000-8000-000000000c02"}
        )
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue"
        ) as mock_classify:
            mock_classify.return_value = {
                "recommendation": "mechanic",
                "guidance": "See a mechanic.",
            }

            response = client.post(
                "/ai-advisor/classify",
                json={
                    "car_id": "00000000-0000-4000-8000-000000000001",
                    "description": "Still squeaking",
                    "conversation_id": "00000000-0000-4000-8000-000000000c02",
                },
            )

        assert response.status_code == 200
        assert response.json()["conversation_id"] == "00000000-0000-4000-8000-000000000c02"
        assert all(row["conversation_id"] == "00000000-0000-4000-8000-000000000c02" for row in captured)
        # No new conversation was created — only the two message inserts.
        mock_supabase.table("advisor_conversations").insert.assert_not_called()

    def test_returns_404_for_a_conversation_that_is_not_the_callers_own(self):
        mock_supabase, _, _ = _build_mock_supabase(
            {"make": "Honda"}, conversation_lookup_data=None
        )
        with patch("app.routers.ai_advisor.supabase", mock_supabase):
            response = client.post(
                "/ai-advisor/classify",
                json={
                    "car_id": "00000000-0000-4000-8000-000000000001",
                    "description": "Engine noise",
                    "conversation_id": "00000000-0000-4000-8000-000000000c03",
                },
            )

        assert response.status_code == 404

    def test_returns_404_for_a_car_that_is_not_the_callers_own(self):
        mock_supabase, _, _ = _build_mock_supabase(None)
        with patch("app.routers.ai_advisor.supabase", mock_supabase):
            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000002", "description": "Engine noise"},
            )

        assert response.status_code == 404

    def test_saves_the_user_message_even_when_the_llm_service_fails(self):
        mock_supabase, captured, _ = _build_mock_supabase({"make": "Toyota"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue"
        ) as mock_classify:
            mock_classify.side_effect = LLMError(
                "Could not get advice right now. Please try again."
            )

            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Engine noise"},
            )

        assert response.status_code == 503
        assert response.json() == {
            "detail": "Could not get advice right now. Please try again."
        }
        # The user's message was saved even though no AI reply followed.
        assert len(captured) == 1
        assert captured[0]["sender"] == "user"

    def test_rejects_an_empty_description(self):
        response = client.post(
            "/ai-advisor/classify",
            json={"car_id": "00000000-0000-4000-8000-000000000001", "description": ""},
        )

        assert response.status_code == 422


class TestAuthorizationScoping:
    """CAR-22: the backend uses the service-role key (which bypasses RLS),
    so ownership is enforced by explicit filters. These pin that every
    lookup is scoped to the CALLER's user id — a different caller's id must
    produce different filters, never a lookup by id alone."""

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-B"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def test_the_car_lookup_is_filtered_by_the_callers_user_id(self):
        mock_supabase, _, _ = _build_mock_supabase(None)  # not found for this caller
        with patch("app.routers.ai_advisor.supabase", mock_supabase):
            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-0000000000a0", "description": "squeaky brakes"},
            )

        assert response.status_code == 404
        cars = mock_supabase.table("cars")
        first_eq = cars.select.return_value.eq
        first_eq.assert_called_once_with("id", "00000000-0000-4000-8000-0000000000a0")
        first_eq.return_value.eq.assert_called_once_with("user_id", "user-B")

    def test_the_conversation_lookup_is_filtered_by_the_callers_user_id(self):
        mock_supabase, captured, _ = _build_mock_supabase(
            {"make": "Toyota", "model": "Camry", "year": 2016}, conversation_lookup_data=None
        )
        with patch("app.routers.ai_advisor.supabase", mock_supabase):
            response = client.post(
                "/ai-advisor/classify",
                json={
                    "car_id": "00000000-0000-4000-8000-00000000000b",
                    "description": "squeaky brakes",
                    "conversation_id": "00000000-0000-4000-8000-000000000ca0",
                },
            )

        assert response.status_code == 404
        conversations = mock_supabase.table("advisor_conversations")
        first_eq = conversations.select.return_value.eq
        first_eq.assert_called_once_with("id", "00000000-0000-4000-8000-000000000ca0")
        first_eq.return_value.eq.assert_called_once_with("user_id", "user-B")
        # Nothing was written into someone else's conversation.
        assert captured == []
        conversations.insert.assert_not_called()

    def test_a_new_conversation_is_created_for_the_caller_not_anyone_else(self):
        mock_supabase, _, _ = _build_mock_supabase({"make": "Toyota", "model": "Camry", "year": 2016})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue",
            return_value={"recommendation": "mechanic", "guidance": "See a mechanic."},
        ):
            client.post("/ai-advisor/classify", json={"car_id": "00000000-0000-4000-8000-00000000000b", "description": "squeaky brakes"})

        inserted = mock_supabase.table("advisor_conversations").insert.call_args.args[0]
        assert inserted == {"user_id": "user-B", "car_id": "00000000-0000-4000-8000-00000000000b"}


class TestDescriptionValidation:
    """CAR-22: invalid input is rejected up front with a clear message —
    blank / symbol-only text, and text over the length cap — before any
    database, NHTSA or LLM work happens. Gibberish made of letters can't be
    told apart from real text by rules, so it still goes to the LLM (which
    is prompted to ask for detail / prefer a mechanic)."""

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def _post(self, description):
        mock_supabase, captured, _ = _build_mock_supabase({"make": "Toyota", "model": "Camry", "year": 2016})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue"
        ) as mock_classify, patch("app.routers.ai_advisor.search_diy_video", return_value=None):
            mock_classify.return_value = {"recommendation": "mechanic", "guidance": "See a mechanic."}
            response = client.post(
                "/ai-advisor/classify", json={"car_id": "00000000-0000-4000-8000-000000000001", "description": description}
            )
        return response, mock_supabase, captured, mock_classify

    @pytest.mark.parametrize("description", ["   ", "\n\t  ", "!!!??? ###", "12345 67890", "🚗🚗🚗", "a b"])
    def test_rejects_blank_or_symbol_only_text_with_a_clear_message(self, description):
        response, mock_supabase, captured, mock_classify = self._post(description)

        assert response.status_code == 422
        assert response.json() == {"detail": "Please describe the problem in a few words."}
        # Nothing was touched: no DB access, no saved message, no LLM call.
        mock_supabase.table.assert_not_called()
        assert captured == []
        mock_classify.assert_not_called()

    def test_rejects_text_over_the_length_cap_without_touching_anything(self):
        response, mock_supabase, captured, mock_classify = self._post("engine noise " * 200)

        assert response.status_code == 422
        assert response.json() == {"detail": "Please keep your description under 1000 characters."}
        mock_supabase.table.assert_not_called()
        assert captured == []
        mock_classify.assert_not_called()

    def test_accepts_text_exactly_at_the_length_cap(self):
        text = ("brake noise " * 100)[:1000]
        assert len(text) == 1000

        response, _, captured, mock_classify = self._post(text)

        assert response.status_code == 200
        mock_classify.assert_called_once()
        assert captured[0]["message_text"] == text

    def test_saves_and_forwards_the_trimmed_description(self):
        response, _, captured, mock_classify = self._post("   squeaking brakes   ")

        assert response.status_code == 200
        assert captured[0]["message_text"] == "squeaking brakes"
        assert mock_classify.call_args.args[0] == "squeaking brakes"

    def test_accepts_non_english_text(self):
        response, _, _, mock_classify = self._post("صوت غريب من الفرامل")

        assert response.status_code == 200
        mock_classify.assert_called_once()

    def test_gibberish_made_of_letters_still_goes_to_the_llm(self):
        response, _, _, mock_classify = self._post("asdkjh qwpoei zxcmnb lkjhgf")

        assert response.status_code == 200
        mock_classify.assert_called_once()


class TestYouTubeVideoWiring:
    """CAR-40: a matching video is saved onto the AI message row and
    returned, a diy recommendation with no match returns no video
    fields, and a mechanic recommendation never triggers the lookup."""

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def test_saves_and_returns_a_video_when_diy_and_a_match_is_found(self):
        mock_supabase, _, updates = _build_mock_supabase({"make": "Honda"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue"
        ) as mock_classify, patch(
            "app.routers.ai_advisor.search_diy_video"
        ) as mock_search:
            mock_classify.return_value = {
                "recommendation": "diy",
                "guidance": "Top up the washer fluid.",
            }
            mock_search.return_value = {
                "video_title": "How to Top Up Washer Fluid",
                "video_url": "https://www.youtube.com/watch?v=abc123",
            }

            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Washer fluid light is on"},
            )

        assert response.status_code == 200
        body = response.json()
        assert body["video_title"] == "How to Top Up Washer Fluid"
        assert body["video_url"] == "https://www.youtube.com/watch?v=abc123"
        mock_search.assert_called_once_with(
            {"make": "Honda"}, "Washer fluid light is on"
        )
        # The video was saved onto the AI message row (the 2nd insert).
        assert len(updates) == 1
        assert updates[0] == {
            "id": "msg-2",
            "video_title": "How to Top Up Washer Fluid",
            "video_url": "https://www.youtube.com/watch?v=abc123",
        }

    def test_returns_no_video_fields_when_diy_and_no_match_is_found(self):
        mock_supabase, _, updates = _build_mock_supabase({"make": "Honda"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue"
        ) as mock_classify, patch(
            "app.routers.ai_advisor.search_diy_video", return_value=None
        ):
            mock_classify.return_value = {
                "recommendation": "diy",
                "guidance": "Top up the washer fluid.",
            }

            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Washer fluid light is on"},
            )

        assert response.status_code == 200
        body = response.json()
        assert body["video_title"] is None
        assert body["video_url"] is None
        assert updates == []

    def test_does_not_look_up_a_video_for_a_mechanic_recommendation(self):
        mock_supabase, _, updates = _build_mock_supabase({"make": "Honda"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue"
        ) as mock_classify, patch(
            "app.routers.ai_advisor.search_diy_video"
        ) as mock_search:
            mock_classify.return_value = {
                "recommendation": "mechanic",
                "guidance": "See a mechanic.",
            }

            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Brakes are grinding"},
            )

        assert response.status_code == 200
        body = response.json()
        assert body["video_title"] is None
        assert body["video_url"] is None
        mock_search.assert_not_called()
        assert updates == []


class TestYouTubeFailureNeverBreaksTheAnswer:
    """CAR-22: a DIY answer is already saved before the video step, so no
    failure while finding or saving a video may turn it into an error."""

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def _post_diy(self, mock_supabase, **patches):
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue",
            return_value={"recommendation": "diy", "guidance": "Top up the washer fluid."},
        ), patch("app.routers.ai_advisor.search_diy_video", **patches):
            return client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Washer fluid light is on"},
            )

    def test_an_unexpected_error_in_the_video_lookup_still_returns_the_answer(self):
        mock_supabase, _, updates = _build_mock_supabase({"make": "Honda"})

        response = self._post_diy(mock_supabase, side_effect=RuntimeError("boom"))

        assert response.status_code == 200
        body = response.json()
        assert body["recommendation"] == "diy"
        assert body["guidance"] == "Top up the washer fluid."
        assert body["video_title"] is None and body["video_url"] is None
        assert updates == []

    def test_failing_to_save_the_video_still_returns_the_answer_and_the_video(self):
        mock_supabase, _, _ = _build_mock_supabase({"make": "Honda"})
        video = {"video_title": "Top Up Washer Fluid", "video_url": "https://www.youtube.com/watch?v=abc"}
        # Make only the message UPDATE (saving the video) blow up.
        original_table = mock_supabase.table.side_effect

        def table(name):
            t = original_table(name)
            if name == "advisor_messages":
                t.update.side_effect = RuntimeError("db hiccup")
            return t

        mock_supabase.table.side_effect = table

        response = self._post_diy(mock_supabase, return_value=video)

        assert response.status_code == 200
        assert response.json()["guidance"] == "Top up the washer fluid."
        assert response.json()["video_url"] == video["video_url"]


class TestNHTSASafetyWiring:
    """CAR-36: a matching recall/complaint pattern skips the LLM and
    forces 'mechanic' with an NHTSA-grounded explanation, a vehicle
    NHTSA doesn't recognize gets a disclaimer appended to the normal LLM
    guidance, and an unreachable NHTSA API falls back to the normal LLM
    path unchanged."""

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def test_a_recall_match_forces_mechanic_and_skips_the_llm(self):
        mock_supabase, _, _ = _build_mock_supabase({"make": "Honda", "model": "Civic"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.check_safety_data",
            return_value={
                "status": "recall_match",
                "summary": "Steering may fail unexpectedly.",
            },
        ), patch("app.routers.ai_advisor.classify_issue") as mock_classify:
            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Steering locks up"},
            )

        assert response.status_code == 200
        body = response.json()
        assert body["recommendation"] == "mechanic"
        assert "open recall" in body["guidance"]
        assert "Steering may fail unexpectedly." in body["guidance"]
        # The LLM is never called — the recall is authoritative on its own.
        mock_classify.assert_not_called()

    def test_a_recall_match_names_the_system_without_claiming_an_exact_match(self):
        mock_supabase, _, _ = _build_mock_supabase({"make": "Ford", "model": "F-150"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.check_safety_data",
            return_value={
                "status": "recall_match",
                "summary": "Brake fluid may leak.",
                "system": "brakes",
            },
        ), patch("app.routers.ai_advisor.classify_issue"):
            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Brakes squeak a little"},
            )

        guidance = response.json()["guidance"]
        assert "same system as this issue (brakes)" in guidance
        assert "exact issue" not in guidance

    def test_a_complaint_pattern_forces_mechanic_and_skips_the_llm(self):
        mock_supabase, _, _ = _build_mock_supabase({"make": "Honda", "model": "Civic"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.check_safety_data",
            return_value={"status": "complaint_pattern", "count": 7, "summary": "..."},
        ), patch("app.routers.ai_advisor.classify_issue") as mock_classify:
            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Brakes are grinding"},
            )

        assert response.status_code == 200
        body = response.json()
        assert body["recommendation"] == "mechanic"
        assert "7 similar owner complaints" in body["guidance"]
        mock_classify.assert_not_called()

    def test_not_found_still_calls_the_llm_with_a_disclaimer_appended(self):
        mock_supabase, _, _ = _build_mock_supabase({"make": "Mercedes-Benz", "model": "C230"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.check_safety_data",
            return_value={"status": "not_found"},
        ), patch("app.routers.ai_advisor.classify_issue") as mock_classify, patch(
            "app.routers.ai_advisor.search_diy_video", return_value=None
        ):
            mock_classify.return_value = {
                "recommendation": "diy",
                "guidance": "Top up the washer fluid.",
            }

            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Washer fluid light is on"},
            )

        assert response.status_code == 200
        body = response.json()
        # The LLM's own recommendation still stands — only a note is added.
        assert body["recommendation"] == "diy"
        assert body["guidance"].startswith("Top up the washer fluid.")
        assert "NHTSA safety data isn't available" in body["guidance"]
        mock_classify.assert_called_once()

    def test_an_unavailable_nhtsa_api_falls_back_to_the_llm_unchanged(self):
        mock_supabase, _, _ = _build_mock_supabase({"make": "Honda", "model": "Civic"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.check_safety_data",
            return_value={"status": "unavailable"},
        ), patch("app.routers.ai_advisor.classify_issue") as mock_classify:
            mock_classify.return_value = {
                "recommendation": "mechanic",
                "guidance": "See a mechanic.",
            }

            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Engine noise"},
            )

        assert response.status_code == 200
        assert response.json() == {
            "conversation_id": "00000000-0000-4000-8000-000000000c01",
            "message_id": "msg-2",
            "recommendation": "mechanic",
            "guidance": "See a mechanic.",
            "video_title": None,
            "video_url": None,
        }
        mock_classify.assert_called_once()


def test_classify_requires_authentication():
    # No dependency override here — hits the real get_current_user_id,
    # which requires a valid Authorization header.
    response = client.post(
        "/ai-advisor/classify",
        json={"car_id": "00000000-0000-4000-8000-000000000001", "description": "Engine noise"},
    )

    assert response.status_code == 401


class TestIdAndStorageValidation:
    """CAR-23: ids must be UUIDs (malformed = clean 422, previously a 500
    from Postgres), and a very long AI reply is capped so saving it can
    never violate the database limit."""

    VALID = "00000000-0000-4000-8000-000000000001"

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    @pytest.mark.parametrize("bad", ["not-a-uuid", "zzz", "", "1", "' OR '1'='1", "../../etc/passwd"])
    @pytest.mark.parametrize("field", ["car_id", "conversation_id"])
    def test_a_malformed_id_is_a_422_before_any_database_work(self, field, bad):
        body = {"car_id": self.VALID, "description": "squeaky brakes"}
        body[field] = bad
        mock_supabase, captured, _ = _build_mock_supabase({"make": "Toyota", "model": "Camry", "year": 2016})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue"
        ) as mock_classify:
            response = client.post("/ai-advisor/classify", json=body)

        assert response.status_code == 422
        mock_supabase.table.assert_not_called()
        mock_classify.assert_not_called()
        assert captured == []

    def test_a_very_long_ai_reply_is_capped_to_the_database_limit(self):
        mock_supabase, captured, _ = _build_mock_supabase({"make": "Toyota", "model": "Camry", "year": 2016})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.classify_issue",
            return_value={"recommendation": "mechanic", "guidance": "G" * 20_000},
        ):
            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": self.VALID, "description": "squeaky brakes"},
            )

        assert response.status_code == 200
        saved_ai_message = [row for row in captured if row["sender"] == "ai"][0]
        assert len(saved_ai_message["message_text"]) == 8000


class TestAdvisorUsageLimiting:
    """The Advisor shares its Gemini quota with the fuel-log camera
    (app/services/usage_limiter.py). A genuine limit hit is a 429 like
    everywhere else; unlike the camera, any OTHER usage
    check failure FAILS OPEN here -- it's logged, and classification still
    goes ahead, since blocking car-safety advice over a usage-counter
    hiccup is worse than under-counting it."""

    VALID = "00000000-0000-4000-8000-000000000001"

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def test_a_genuine_limit_hit_is_a_429_and_never_reaches_the_llm(self):
        mock_supabase, _, _ = _build_mock_supabase({"make": "Toyota"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.enforce_usage",
            side_effect=UsageLimitExceeded("You've reached today's limit of 60 for this feature. It resets at midnight Beirut time."),
        ), patch("app.routers.ai_advisor.classify_issue") as mock_classify:
            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": self.VALID, "description": "squeaky brakes"},
            )

        assert response.status_code == 429
        assert "resets at midnight Beirut time" in response.json()["detail"]
        mock_classify.assert_not_called()

    def test_the_usage_check_itself_failing_does_not_block_a_classification_FAILS_OPEN(self):
        mock_supabase, captured, _ = _build_mock_supabase({"make": "Toyota"})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.enforce_usage", side_effect=UsageCheckFailed("network blip")
        ), patch(
            "app.routers.ai_advisor.classify_issue",
            return_value={"recommendation": "mechanic", "guidance": "See a mechanic."},
        ) as mock_classify:
            response = client.post(
                "/ai-advisor/classify",
                json={"car_id": self.VALID, "description": "squeaky brakes"},
            )

        assert response.status_code == 200
        mock_classify.assert_called_once()
        assert response.json()["recommendation"] == "mechanic"


class TestPhotoFlag:
    """The page attaches {"source": "photo", "confidence", "kind"} to a message that came from
    a photo scan. Only EXACT values count (anything else is no flag, never a 422), the recall
    check still runs first, free-text ("other") or low-confidence photo text is never answered
    DIY, other photo text tells the classifier to prefer a mechanic, and the flag can only make
    the Advisor MORE cautious, never less."""

    CAR = "00000000-0000-4000-8000-000000000001"
    DESC = "A headlight is not working."

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def _post(self, photo, *, classify_returns=None, safety=None):
        mock_supabase, captured, _ = _build_mock_supabase({"make": "Toyota", "model": "Camry", "year": 2016})
        body = {"car_id": self.CAR, "description": self.DESC}
        if photo is not _MISSING:
            body["photo"] = photo
        classify_returns = classify_returns or {"recommendation": "diy", "guidance": "Replace the bulb."}
        patches = [
            patch("app.routers.ai_advisor.supabase", mock_supabase),
            patch("app.routers.ai_advisor.classify_issue", return_value=classify_returns),
            patch("app.routers.ai_advisor.search_diy_video", return_value=None),
        ]
        if safety is not None:
            patches.append(patch("app.routers.ai_advisor.check_safety_data", return_value=safety))
        with patches[0], patches[1] as mock_classify, patches[2] as mock_video:
            if safety is not None:
                with patches[3]:
                    response = client.post("/ai-advisor/classify", json=body)
            else:
                response = client.post("/ai-advisor/classify", json=body)
        return response, mock_classify, mock_video, captured

    def test_no_flag_is_the_ordinary_path(self):
        response, classify, _, _ = self._post(_MISSING)

        assert response.status_code == 200
        assert response.json()["recommendation"] == "diy"
        classify.assert_called_once_with(self.DESC, {"make": "Toyota", "model": "Camry", "year": 2016})

    @pytest.mark.parametrize(
        "photo",
        [
            None, "photo", 1, True, [], {}, [{"source": "photo"}],
            {"source": "photo"}, {"source": "photo", "confidence": "low"}, {"source": "photo", "kind": "other"},
            {"source": "Photo", "confidence": "low", "kind": "other"},
            {"source": "camera", "confidence": "low", "kind": "other"},
            {"source": "photo", "confidence": "LOW", "kind": "other"},
            {"source": "photo", "confidence": "certain", "kind": "other"},
            {"source": "photo", "confidence": "low", "kind": "free"},
            {"source": "photo", "confidence": ["low"], "kind": "other"},
            {"source": "photo", "confidence": "low", "kind": None},
        ],
    )
    def test_a_garbage_flag_is_no_flag_the_ordinary_path_and_never_a_422(self, photo):
        response, classify, _, _ = self._post(photo)

        assert response.status_code == 200
        assert response.json()["recommendation"] == "diy"
        classify.assert_called_once_with(self.DESC, {"make": "Toyota", "model": "Camry", "year": 2016})

    @pytest.mark.parametrize("confidence", ["low", "medium", "high"])
    def test_other_is_never_answered_diy_and_skips_the_classifier(self, confidence):
        response, classify, video, captured = self._post({"source": "photo", "confidence": confidence, "kind": "other"})

        assert response.status_code == 200
        body = response.json()
        assert body["recommendation"] == "mechanic"
        assert "photo" in body["guidance"] and "mechanic" in body["guidance"]
        classify.assert_not_called()
        video.assert_not_called()  # a mechanic answer never looks up a DIY video
        assert [row["sender"] for row in captured] == ["user", "ai"]  # still saved like any answer

    def test_a_listed_lamp_key_with_low_confidence_is_never_answered_diy(self):
        response, classify, video, _ = self._post({"source": "photo", "confidence": "low", "kind": "listed"})

        assert response.json()["recommendation"] == "mechanic"
        classify.assert_not_called()
        video.assert_not_called()

    @pytest.mark.parametrize("confidence", ["medium", "high"])
    def test_a_listed_key_with_medium_or_high_confidence_goes_to_the_classifier_with_the_photo_caution(self, confidence):
        response, classify, _, _ = self._post({"source": "photo", "confidence": confidence, "kind": "listed"})

        assert response.json()["recommendation"] == "diy"  # clearly low-risk: DIY is still allowed
        classify.assert_called_once_with(self.DESC, {"make": "Toyota", "model": "Camry", "year": 2016}, from_photo=True)

    def test_the_flag_never_makes_the_answer_less_cautious(self):
        mechanic = {"recommendation": "mechanic", "guidance": "See a mechanic."}
        response, classify, _, _ = self._post({"source": "photo", "confidence": "high", "kind": "listed"}, classify_returns=mechanic)

        assert response.json()["recommendation"] == "mechanic"
        assert response.json()["guidance"] == "See a mechanic."

    def test_the_recall_check_still_runs_first_and_wins_whatever_the_flag(self):
        recall = {"status": "recall_match", "summary": "Headlamp may fail.", "system": "lighting"}
        for kind, confidence in (("other", "low"), ("listed", "high")):
            response, classify, _, _ = self._post({"source": "photo", "confidence": confidence, "kind": kind}, safety=recall)

            body = response.json()
            assert body["recommendation"] == "mechanic"
            assert "open recall" in body["guidance"] and "Headlamp may fail." in body["guidance"]
            assert "started from a photo" not in body["guidance"]
            classify.assert_not_called()

    def test_extra_keys_on_a_valid_flag_cannot_loosen_anything(self):
        response, classify, _, _ = self._post(
            {"source": "photo", "confidence": "low", "kind": "other", "recommendation": "diy", "force": False}
        )

        assert response.json()["recommendation"] == "mechanic"
        classify.assert_not_called()


_MISSING = object()


class TestArabic:
    """language "ar": the guidance and the fixed notes are in Arabic, and the recall check and the video search,
    which only know English words, use the English description the model returns with its answer."""

    DIY = {"recommendation": "diy", "guidance": "نظّف الفرامل.", "issue_en": "Brakes squeak"}

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def _post(self, safety, answer=None, **extra):
        mock_supabase, saved, _ = _build_mock_supabase({"make": "Honda", "model": "Civic", "year": 2019})
        with patch("app.routers.ai_advisor.supabase", mock_supabase), patch(
            "app.routers.ai_advisor.check_safety_data", side_effect=safety
        ) as check, patch(
            "app.routers.ai_advisor.classify_issue", return_value=dict(answer or self.DIY)
        ) as classify, patch("app.routers.ai_advisor.search_diy_video", return_value=None) as video:
            response = client.post(
                "/ai-advisor/classify",
                json={
                    "car_id": "00000000-0000-4000-8000-000000000001",
                    "description": "الفرامل تصدر صريرًا",
                    "language": "ar",
                    **extra,
                },
            )
        return response, saved, check, classify, video

    def test_the_answer_is_arabic_and_the_checks_read_english(self):
        response, saved, check, classify, video = self._post([{"status": "no_match"}, {"status": "no_match"}])

        assert response.status_code == 200
        assert response.json()["guidance"] == "نظّف الفرامل."
        assert "issue_en" not in response.json()
        assert saved[0]["message_text"] == "الفرامل تصدر صريرًا"  # the user's own words are what is stored
        assert classify.call_args.kwargs == {"language": "ar"}
        assert check.call_args_list[1].args[3] == "Brakes squeak"
        assert video.call_args.args[1] == "Brakes squeak"

    def test_a_recall_found_through_the_english_description_overrides_diy(self):
        recall = {"status": "recall_match", "summary": "Brakes may fail.", "system": "brakes"}
        response, _, _, _, video = self._post([{"status": "no_match"}, recall])

        assert response.json()["recommendation"] == "mechanic"
        assert "Brakes may fail." in response.json()["guidance"]
        assert "استدعاء" in response.json()["guidance"]
        video.assert_not_called()

    def test_without_an_english_description_diy_becomes_mechanic(self):
        response, saved, check, _, video = self._post([{"status": "no_match"}], {**self.DIY, "issue_en": None})

        assert response.json()["recommendation"] == "mechanic"  # recalls could not be checked
        assert "ميكانيكي" in response.json()["guidance"]
        assert saved[1]["recommendation"] == "mechanic"
        check.assert_called_once()
        video.assert_not_called()

    def test_a_car_nhtsa_does_not_know_gets_the_note_in_arabic_and_no_second_lookup(self):
        response, _, check, _, _ = self._post([{"status": "not_found"}])

        assert "ملاحظة" in response.json()["guidance"]
        check.assert_called_once()

    def test_an_unknown_language_is_rejected(self):
        response, *_ = self._post([{"status": "no_match"}], language="fr")
        assert response.status_code == 422

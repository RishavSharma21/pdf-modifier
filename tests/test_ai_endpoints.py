"""Regression tests for AI suggestion parsing and endpoint validation."""
import asyncio
import json

import fitz
import pytest
from fastapi import HTTPException

from backend.app.api import endpoints
from backend.app.api.endpoints import (
    AIReviewRequest,
    ApplyEditsRequest,
    BatchEditItem,
    SuggestRequest,
    _parse_ai_review_edits,
    _parse_suggestions,
    ai_review_pdf,
    apply_approved_edits,
    suggest_text_rewrites,
)
from backend.app.services.pdf_service import PDFService


def test_parse_suggestions_filters_original_duplicates_and_prefixes():
    raw = json.dumps({
        "suggestions": [
            "We are writing to inform you about the delay.",
            "1. Please note there is a brief delay.",
            '"There has been a slight delay."',
            "Please note there is a brief delay.",
            "- An unexpected delay has occurred.",
            "Extra fourth option",
        ]
    })
    parsed = _parse_suggestions(raw, "We are writing to inform you about the delay.")
    assert parsed == [
        "Please note there is a brief delay.",
        "There has been a slight delay.",
        "An unexpected delay has occurred.",
    ]


def test_parse_suggestions_handles_fallback_text_format():
    raw = "Here are 3 options:\n1. Option Alpha\n2. Option Beta\n3. Option Gamma"
    parsed = _parse_suggestions(raw, "Original phrase")
    assert parsed == ["Option Alpha", "Option Beta", "Option Gamma"]


def test_suggest_rejects_invalid_session():
    req = SuggestRequest(sessionId="../invalid", text="Sample text")
    with pytest.raises(HTTPException) as err:
        asyncio.run(suggest_text_rewrites(req))
    assert err.value.status_code == 404


def test_suggest_rejects_empty_text(tmp_path, monkeypatch):
    pdf_service = PDFService(storage_dir=str(tmp_path / "sessions"))
    doc = fitz.open()
    doc.new_page()
    pdf_bytes = doc.tobytes()
    doc.close()
    session_info = pdf_service.create_session("sample.pdf", pdf_bytes)
    monkeypatch.setattr(endpoints, "service", pdf_service)

    req = SuggestRequest(sessionId=session_info["sessionId"], text="   ")
    with pytest.raises(HTTPException) as err:
        asyncio.run(suggest_text_rewrites(req))
    assert err.value.status_code == 400


def test_suggest_falls_back_when_preferred_model_missing(tmp_path, monkeypatch):
    pdf_service = PDFService(storage_dir=str(tmp_path / "sessions"))
    doc = fitz.open()
    doc.new_page()
    pdf_bytes = doc.tobytes()
    doc.close()
    session_info = pdf_service.create_session("sample.pdf", pdf_bytes)
    monkeypatch.setattr(endpoints, "service", pdf_service)

    class FakeResponse:
        def __init__(self, status_code, payload):
            self.status_code = status_code
            self._payload = payload

        def json(self):
            return self._payload

    class FakeAsyncClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, json=None, timeout=None):
            if json["model"] == "missing-model":
                return FakeResponse(404, {})
            return FakeResponse(
                200,
                {
                    "message": {
                        "content": '{"suggestions": ["Clearer copy", "Polished version", "Concise phrasing"]}'
                    }
                },
            )

        async def get(self, url, timeout=None):
            return FakeResponse(200, {"models": [{"name": "llama3.2:1b"}]})

    monkeypatch.setattr(endpoints.httpx, "AsyncClient", FakeAsyncClient)

    req = SuggestRequest(sessionId=session_info["sessionId"], text="Old copy", model="missing-model")
    result = asyncio.run(suggest_text_rewrites(req))
    assert result["model"] == "llama3.2:1b"
    assert result["suggestions"] == ["Clearer copy", "Polished version", "Concise phrasing"]


def test_parse_ai_review_edits_filters_unchanged_and_out_of_bounds():
    candidates = [
        {"id": "line-1-0-0", "page": 1, "text": "Original title", "boundingBox": None, "origin": None},
        {"id": "line-1-1-0", "page": 1, "text": "The team are working hard.", "boundingBox": None, "origin": None},
    ]
    raw = json.dumps({
        "edits": [
            {"index": 0, "newText": "Original title"},
            {"index": 1, "newText": "The team is working hard."},
            {"index": 99, "newText": "Should be ignored"},
        ]
    })
    parsed = _parse_ai_review_edits(raw, candidates)
    assert len(parsed) == 1
    assert parsed[0]["id"] == "line-1-1-0"
    assert parsed[0]["suggestedText"] == "The team is working hard."


def test_ai_review_and_apply_approved_edits_rewrites_pdf_with_undo(tmp_path, monkeypatch):
    pdf_service = PDFService(storage_dir=str(tmp_path / "sessions"))
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((50, 80), "We are writing to inform you about the delay.", fontsize=12)
    page.insert_text((50, 110), "The team are working very hardly on it.", fontsize=12)
    pdf_bytes = doc.tobytes()
    doc.close()

    session_info = pdf_service.create_session("review.pdf", pdf_bytes)
    session_id = session_info["sessionId"]
    monkeypatch.setattr(endpoints, "service", pdf_service)

    class FakeResponse:
        status_code = 200

        def json(self):
            return {
                "message": {
                    "content": json.dumps({
                        "edits": [
                            {"index": 0, "newText": "We are writing to update you on the delay."},
                            {"index": 1, "newText": "The team is working diligently on it."},
                        ]
                    })
                }
            }

    class FakeAsyncClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, json=None, timeout=None):
            return FakeResponse()

    monkeypatch.setattr(endpoints.httpx, "AsyncClient", FakeAsyncClient)

    review = asyncio.run(ai_review_pdf(AIReviewRequest(sessionId=session_id, page=1)))
    assert review["scannedLines"] == 2
    assert len(review["proposals"]) == 2

    # Generating proposals must NOT mutate the PDF yet
    before_text = pdf_service.get_pdf_text(session_id)
    assert "The team are working very hardly on it." in before_text

    # Applying approved edits rewrites the PDF
    apply_req = ApplyEditsRequest(
        sessionId=session_id,
        edits=[
            BatchEditItem(
                page=p["page"],
                originalText=p["originalText"],
                newText=p["suggestedText"],
                targetTextId=p["id"],
                boundingBox=p["boundingBox"],
                origin=p["origin"],
            )
            for p in review["proposals"]
        ],
    )
    applied = asyncio.run(apply_approved_edits(apply_req))
    assert applied["success"] is True
    assert applied["appliedCount"] == 2

    after_text = pdf_service.get_pdf_text(session_id)
    assert "We are writing to update you on the delay." in after_text
    assert "The team is working diligently on it." in after_text

    # Single Undo reverts the approved AI rewrite
    assert pdf_service.undo_edit(session_id) is True
    reverted_text = pdf_service.get_pdf_text(session_id)
    assert "The team are working very hardly on it." in reverted_text


def test_compute_line_layout_profile_respects_sibling_column_width():
    page_objs = [
        {
            "id": "line-1-0-0",
            "text": "Status: Delayed",
            "boundingBox": {"x": 50.0, "y": 90.0, "width": 85.0, "height": 14.0},
            "origin": [50.0, 100.0],
            "font": {"family": "Helvetica", "size": 11.0, "weight": "bold", "style": "normal"},
        },
        {
            "id": "line-1-0-1",
            "text": "Owner: Engineering",
            "boundingBox": {"x": 200.0, "y": 90.0, "width": 110.0, "height": 14.0},
            "origin": [200.0, 100.0],
            "font": {"family": "Helvetica", "size": 11.0, "weight": "normal", "style": "normal"},
        },
    ]
    profile = PDFService.compute_line_layout_profile(595.28, page_objs, page_objs[0])
    assert profile["fontSize"] == 11.0
    assert profile["fontWeight"] == "bold"
    assert profile["role"] == "heading"
    # Available width stops before the sibling column at x=200
    assert profile["availWidthPt"] == pytest.approx(146.0, abs=0.5)
    assert profile["maxChars"] >= len("Status: Delayed")


def test_suggest_ranks_fitting_suggestions_before_overflowing_ones(tmp_path, monkeypatch):
    pdf_service = PDFService(storage_dir=str(tmp_path / "sessions"))
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((50, 100), "Short note", fontsize=11)
    page.insert_text((150, 100), "Right column", fontsize=11)
    pdf_bytes = doc.tobytes()
    doc.close()

    session_info = pdf_service.create_session("cols.pdf", pdf_bytes)
    session_id = session_info["sessionId"]
    monkeypatch.setattr(endpoints, "service", pdf_service)

    class FakeResponse:
        status_code = 200

        def json(self):
            return {
                "message": {
                    "content": json.dumps({
                        "suggestions": [
                            "This is a way too long replacement sentence that overflows the column",
                            "Brief update",
                            "Quick note",
                        ]
                    })
                }
            }

    class FakeAsyncClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, json=None, timeout=None):
            return FakeResponse()

    monkeypatch.setattr(endpoints.httpx, "AsyncClient", FakeAsyncClient)

    analysis = pdf_service.analyze_session_page(session_id, 1)
    target_id = analysis["textObjects"][0]["id"]
    res = asyncio.run(
        suggest_text_rewrites(
            SuggestRequest(sessionId=session_id, text="Short note", page=1, targetTextId=target_id)
        )
    )
    assert res["suggestions"][0] in ("Brief update", "Quick note")
    assert res["suggestions"][1] in ("Brief update", "Quick note")


def test_ai_review_preserves_exact_font_size_on_pdf_rewrite(tmp_path, monkeypatch):
    pdf_service = PDFService(storage_dir=str(tmp_path / "sessions"))
    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((50, 90), "Project Status Report", fontsize=16)
    page.insert_text((50, 120), "The team are working very hardly on it.", fontsize=10.5)
    pdf_bytes = doc.tobytes()
    doc.close()

    session_info = pdf_service.create_session("preserve_size.pdf", pdf_bytes)
    session_id = session_info["sessionId"]
    monkeypatch.setattr(endpoints, "service", pdf_service)

    class FakeResponse:
        status_code = 200

        def json(self):
            return {
                "message": {
                    "content": json.dumps({
                        "edits": [
                            {"index": 1, "newText": "The team is working hard on it."}
                        ]
                    })
                }
            }

    class FakeAsyncClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, json=None, timeout=None):
            return FakeResponse()

    monkeypatch.setattr(endpoints.httpx, "AsyncClient", FakeAsyncClient)

    review = asyncio.run(ai_review_pdf(AIReviewRequest(sessionId=session_id, page=1)))
    assert len(review["proposals"]) == 1
    prop = review["proposals"][0]
    assert prop["font"]["size"] == pytest.approx(10.5, abs=0.1)
    assert prop["fitsFormat"] is True

    applied = asyncio.run(
        apply_approved_edits(
            ApplyEditsRequest(
                sessionId=session_id,
                edits=[
                    BatchEditItem(
                        page=prop["page"],
                        originalText=prop["originalText"],
                        newText=prop["suggestedText"],
                        targetTextId=prop["id"],
                        boundingBox=prop["boundingBox"],
                        origin=prop["origin"],
                    )
                ],
            )
        )
    )
    assert applied["success"] is True

    out_doc = fitz.open(pdf_service.get_session_file_path(session_id))
    try:
        spans = [
            s
            for b in out_doc[0].get_text("dict")["blocks"]
            if b.get("type") == 0
            for l in b.get("lines", [])
            for s in l.get("spans", [])
        ]
        rewritten = [s for s in spans if "working hard" in s.get("text", "")]
        assert rewritten
        assert rewritten[0]["size"] == pytest.approx(10.5, abs=0.2)
    finally:
        out_doc.close()


def test_insert_text_wraps_long_ai_text_to_page_width(tmp_path):
    pdf_service = PDFService(storage_dir=str(tmp_path / "sessions"))
    doc = fitz.open()
    doc.new_page(width=400, height=500)
    pdf_bytes = doc.tobytes()
    doc.close()

    session_info = pdf_service.create_session("wrap.pdf", pdf_bytes)
    session_id = session_info["sessionId"]

    long_sentence = (
        "This is a long AI-generated paragraph that should wrap cleanly inside the page margin "
        "without shrinking the text size or overflowing off the right side."
    )
    res = pdf_service.insert_text(
        session_id=session_id,
        page_number=1,
        text=long_sentence,
        x=40.0,
        y=60.0,
        font_size=12.0,
    )
    assert res["success"] is True

    out_doc = fitz.open(pdf_service.get_session_file_path(session_id))
    try:
        lines = [
            l
            for b in out_doc[0].get_text("dict")["blocks"]
            if b.get("type") == 0
            for l in b.get("lines", [])
        ]
        assert len(lines) >= 2
        for line in lines:
            assert line["bbox"][2] <= 385.0
            for span in line.get("spans", []):
                assert span["size"] == pytest.approx(12.0, abs=0.1)
    finally:
        out_doc.close()


def test_bullet_isolation_keeps_bullet_separate_and_aligned_on_edit(tmp_path):
    from core.pdf.analyzer import PDFAnalyzer

    pdf_path = tmp_path / "bullet.pdf"
    doc = fitz.open()
    page = doc.new_page()
    # Single span combining bullet symbol + spaces + body text, plus wrapped continuation line at x=60
    page.insert_text((45.8, 100.0), "•   Built an Android app that manages shop inventory.", fontsize=10.9)
    page.insert_text((60.2, 114.0), "sales, and tracks daily revenue.", fontsize=10.9)
    doc.save(str(pdf_path))
    doc.close()

    analyzer = PDFAnalyzer(str(pdf_path))
    objs = analyzer.analyze_page(0)
    assert len(objs) >= 3
    bullet_obj = objs[0]
    body_obj = objs[1]
    assert bullet_obj.text.strip() == "•"
    assert not body_obj.text.startswith("•")
    assert body_obj.origin[0] > bullet_obj.bounding_box.x + 10.0

    # Applying an edit to body text leaves the standalone bullet untouched
    pdf_service = PDFService(storage_dir=str(tmp_path / "sessions"))
    with open(pdf_path, "rb") as f:
        sinfo = pdf_service.create_session("bullet.pdf", f.read())
    sid = sinfo["sessionId"]
    page_objs = pdf_service.analyze_session_page(sid, 1)["textObjects"]
    target_body = next(o for o in page_objs if "Built an Android" in o["text"])
    res = pdf_service.apply_batch_edits(
        sid,
        [
            {
                "page": 1,
                "originalText": target_body["text"],
                "newText": "Built an Android app that tracks shop inventory.",
                "targetTextId": target_body["id"],
                "boundingBox": target_body["boundingBox"],
                "origin": target_body["origin"],
            }
        ],
    )
    assert res["success"] is True

    out_doc = fitz.open(pdf_service.get_session_file_path(sid))
    try:
        spans = [
            s
            for b in out_doc[0].get_text("dict")["blocks"]
            if b.get("type") == 0
            for l in b.get("lines", [])
            for s in l.get("spans", [])
        ]
        bullet_spans = [s for s in spans if s["text"].strip() in ("•", "·")]
        rewritten_spans = [s for s in spans if "tracks shop inventory" in s["text"]]
        assert bullet_spans
        assert rewritten_spans
        assert bullet_spans[0]["bbox"][0] == pytest.approx(45.8, abs=1.0)
        assert rewritten_spans[0]["bbox"][0] >= bullet_spans[0]["bbox"][2] + 3.0
        assert rewritten_spans[0]["size"] == pytest.approx(10.9, abs=0.2)
    finally:
        out_doc.close()


def test_ai_review_groups_wrapped_bullet_drops_overflow_and_strips_markup(tmp_path, monkeypatch):
    pdf_service = PDFService(storage_dir=str(tmp_path / "sessions"))
    doc = fitz.open()
    page = doc.new_page(width=595.28, height=841.89)
    # Two consecutive wrapped lines near doc_right_margin (~550pt)
    page.insert_text(
        (60.0, 100.0),
        "Implemented text replacement inside PDF content streams using Python libraries cleanly",
        fontsize=10.9,
    )
    page.insert_text(
        (60.0, 114.0),
        "while preserving surrounding layout and styling.",
        fontsize=10.9,
    )
    page.insert_text(
        (60.0, 145.0),
        "The team are working very hardly on testing every feature right now.",
        fontsize=10.9,
    )
    pdf_bytes = doc.tobytes()
    doc.close()

    session_info = pdf_service.create_session("wrapped.pdf", pdf_bytes)
    session_id = session_info["sessionId"]
    monkeypatch.setattr(endpoints, "service", pdf_service)

    call_count = {"n": 0}

    class FakeResponse:
        status_code = 200

        def __init__(self, payload):
            self._payload = payload

        def json(self):
            return self._payload

    class FakeAsyncClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, json=None, timeout=None):
            call_count["n"] += 1
            if call_count["n"] == 1:
                content = {
                    "edits": [
                        {
                            "index": 0,
                            "newText": (
                                "<font face='Arial' size='5'>Built clean PDF text replacement using Python "
                                "libraries while keeping original page styling and margins intact.</font>"
                            ),
                        },
                        {
                            "index": 1,
                            "newText": "The team is working diligently on testing every feature " * 5,
                        },
                    ]
                }
            else:
                # Compact retry still overflows index 1, so backend must drop index 1 instead of shrinking font
                content = {
                    "edits": [
                        {"index": 1, "newText": "The team is working diligently on testing every feature " * 4}
                    ]
                }
            return FakeResponse({"message": {"content": endpoints.json.dumps(content)}})

    monkeypatch.setattr(endpoints.httpx, "AsyncClient", FakeAsyncClient)

    review = asyncio.run(ai_review_pdf(AIReviewRequest(sessionId=session_id, page=1)))
    assert review["scannedLines"] == 2
    assert len(review["proposals"]) == 1
    prop = review["proposals"][0]
    assert "<font" not in prop["suggestedText"]
    assert "</font>" not in prop["suggestedText"]
    assert prop["fitsFormat"] is True
    assert len(prop["slots"]) == 2

    applied = asyncio.run(
        apply_approved_edits(
            ApplyEditsRequest(
                sessionId=session_id,
                edits=[
                    BatchEditItem(
                        page=prop["page"],
                        originalText=prop["originalText"],
                        newText=prop["suggestedText"],
                        targetTextId=prop["id"],
                        boundingBox=prop["boundingBox"],
                        origin=prop["origin"],
                        slots=prop["slots"],
                    )
                ],
            )
        )
    )
    assert applied["success"] is True

    out_doc = fitz.open(pdf_service.get_session_file_path(session_id))
    try:
        lines = [
            l
            for b in out_doc[0].get_text("dict")["blocks"]
            if b.get("type") == 0
            for l in b.get("lines", [])
        ]
        line_texts = [" ".join(s["text"] for s in l["spans"]) for l in lines]
        joined = " ".join(line_texts)
        assert "Built clean PDF text replacement" in joined
        assert "margins intact." in joined
        for l in lines:
            for s in l["spans"]:
                assert s["size"] == pytest.approx(10.9, abs=0.2)
    finally:
        out_doc.close()


def test_parse_ai_review_edits_rejects_cross_line_copy_and_duplicates():
    candidates = [
        {"id": "l0", "page": 1, "text": "Developed Spring Boot REST APIs.", "boundingBox": None, "origin": None},
        {"id": "l1", "page": 1, "text": "Stored sales records in PostgreSQL.", "boundingBox": None, "origin": None},
        {"id": "l2", "page": 1, "text": "Added find-and-replace and redaction.", "boundingBox": None, "origin": None},
    ]
    all_orig_norms = {" ".join(c["text"].split()).casefold() for c in candidates}
    raw = json.dumps({
        "edits": [
            {"index": 0, "newText": "Stored sales records in PostgreSQL."},
            {"index": 1, "newText": "Managed sales records in PostgreSQL."},
            {"index": 2, "newText": "Managed sales records in PostgreSQL."},
        ]
    })
    parsed = _parse_ai_review_edits(raw, candidates, all_original_norms=all_orig_norms)
    assert len(parsed) == 1
    assert parsed[0]["id"] == "l1"


def test_rank_suggestions_rejects_short_single_word_fragments_for_long_sentence():
    from backend.app.api.endpoints import _rank_suggestions_by_fit

    profile = {
        "fontFamily": "Helvetica",
        "fontSize": 10.9,
        "fontWeight": "normal",
        "fontStyle": "normal",
        "strictMaxWidthPt": 484.0,
        "availWidthPt": 491.0,
        "scaleFactor": 1.0,
        "minChars": 75,
        "maxChars": 97,
    }
    src = "Stored sales records in PostgreSQL with Spring Data JPA and Hibernate for revenue analytics."
    ranked, any_fit = _rank_suggestions_by_fit(
        [
            "database",
            "management",
            "Saved sales records in PostgreSQL via Spring Data JPA and Hibernate for analytics.",
        ],
        profile,
        src,
    )
    assert any_fit is True
    assert ranked == ["Saved sales records in PostgreSQL via Spring Data JPA and Hibernate for analytics."]

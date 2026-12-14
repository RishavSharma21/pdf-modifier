"""REST API Endpoints for PDF Operations."""
import json
import os
import re
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

import httpx
from fastapi import Depends
from backend.app.api import private_ai
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

from backend.app.services.pdf_service import PDFService

router = APIRouter(prefix="/api/pdf", tags=["PDF Operations"])
router.websocket("/private-worker")(private_ai.connect)
router.post("/access")(private_ai.check_access)
service = PDFService()
MAX_UPLOAD_SIZE_BYTES = 50 * 1024 * 1024
OLLAMA_BASE_URL = os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434").rstrip("/")
DEFAULT_OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "llama3.2:3b")


class AnalyzeRequest(BaseModel):
    sessionId: str
    page: int = 1


class EditRequest(BaseModel):
    sessionId: str
    page: int = 1
    originalText: str
    newText: str
    color: Optional[str] = None
    targetTextId: Optional[str] = None
    boundingBox: Optional[dict] = None
    origin: Optional[list] = None
    underlined: Optional[bool] = None
    fontSize: Optional[float] = None
    fontFamily: Optional[str] = None
    fontWeight: Optional[str] = None


class UndoRequest(BaseModel):
    sessionId: str


class RedoRequest(BaseModel):
    sessionId: str


class InsertTextRequest(BaseModel):
    sessionId: str
    page: int = 1
    text: str
    x: float
    y: float
    fontSize: float = 14.0
    fontWeight: str = "normal"
    fontFamily: str = "Helvetica"
    color: Optional[str] = None
    underlined: Optional[bool] = None


class DeleteImageRequest(BaseModel):
    sessionId: str
    page: int = 1
    boundingBox: dict


class RotatePageRequest(BaseModel):
    sessionId: str
    page: int = 1
    angle: int = 90


class DeletePageRequest(BaseModel):
    sessionId: str
    page: int = 1


class RedactRequest(BaseModel):
    sessionId: str
    page: int = 1
    boundingBox: dict
    fillColor: Optional[str] = "#000000"


class ChatMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    sessionId: str
    messages: List[ChatMessage]
    model: str = DEFAULT_OLLAMA_MODEL
    mode: str = "chat"


class SuggestRequest(BaseModel):
    sessionId: str
    text: str
    model: str = DEFAULT_OLLAMA_MODEL
    page: Optional[int] = None
    targetTextId: Optional[str] = None
    fontSize: Optional[float] = None
    fontFamily: Optional[str] = None
    fontWeight: Optional[str] = None
    maxWidthPt: Optional[float] = None


class AIReviewRequest(BaseModel):
    sessionId: str
    instruction: str = "Improve grammar, clarity, and professionalism while keeping the original meaning and concise length."
    page: Optional[int] = None
    model: str = DEFAULT_OLLAMA_MODEL


class BatchEditItem(BaseModel):
    page: int = 1
    originalText: str
    newText: str
    targetTextId: Optional[str] = None
    boundingBox: Optional[dict] = None
    origin: Optional[list] = None
    slots: Optional[List[Dict[str, Any]]] = None


class ApplyEditsRequest(BaseModel):
    sessionId: str
    edits: List[BatchEditItem]


async def _find_available_ollama_model(client: httpx.AsyncClient, preferred: str) -> Optional[str]:
    """Return an installed Ollama model name, preferring `preferred` when present."""
    try:
        resp = await client.get(f"{OLLAMA_BASE_URL}/api/tags", timeout=5.0)
        if resp.status_code != 200:
            return None
        models = [str(m["name"]) for m in resp.json().get("models", []) if isinstance(m, dict) and m.get("name")]
        if not models:
            return None
        if preferred in models:
            return preferred
        return models[0]
    except Exception:
        return None


_LIGATURE_MAP = str.maketrans({
    "\ufb00": "ff",
    "\ufb01": "fi",
    "\ufb02": "fl",
    "\ufb03": "ffi",
    "\ufb04": "ffl",
})


def _normalize_ligatures(text: str) -> str:
    """Fold Unicode typographic ligatures to ASCII for comparison and LLM prompts."""
    return (text or "").translate(_LIGATURE_MAP)


def _strip_markup(raw: str) -> str:
    """Remove HTML tags and markdown emphasis markers while normalizing whitespace."""
    text = re.sub(
        r"</?(?:font|span|div|p|b|strong|i|em|u|br|h[1-6])\b[^>]*>",
        "",
        raw or "",
        flags=re.I,
    )
    text = re.sub(r"(\*\*|__)(.*?)\1", r"\2", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    return " ".join(text.split())


def _clean_suggestion_item(raw: str) -> str:
    """Strip markup, list markers, and outer quotation marks from AI text."""
    text = _strip_markup(raw)
    item = re.sub(r"^\s*(?:[-*•]+|\d+[.)\]])\s*", "", text).strip()
    if len(item) >= 2 and ((item[0] == '"' and item[-1] == '"') or (item[0] == "'" and item[-1] == "'")):
        item = item[1:-1].strip()
    return item


def _parse_suggestions(raw_content: str, original_text: str, limit: int = 3) -> List[str]:
    """Parse structured JSON or line-separated suggestions while excluding duplicates."""
    candidates: List[str] = []
    content = (raw_content or "").strip()
    if content:
        try:
            parsed = json.loads(content)
            if isinstance(parsed, dict) and isinstance(parsed.get("suggestions"), list):
                candidates = [str(item) for item in parsed["suggestions"]]
            elif isinstance(parsed, list):
                candidates = [str(item) for item in parsed]
        except Exception:
            if "|||" in content:
                candidates = content.split("|||")
            else:
                candidates = [
                    line for line in content.splitlines()
                    if line.strip() and not re.match(r"^(here are|suggestions?:|options?:)\b", line.strip(), re.I)
                ]

    orig_norm = " ".join(original_text.split()).casefold()
    seen = set()
    results: List[str] = []
    for cand in candidates:
        cleaned = _clean_suggestion_item(cand)
        if not cleaned:
            continue
        norm = " ".join(cleaned.split()).casefold()
        if norm == orig_norm or norm in seen:
            continue
        seen.add(norm)
        results.append(cleaned)
        if len(results) >= limit:
            break
    return results


@router.post("/upload")
async def upload_pdf(file: UploadFile = File(...)):
    """Upload a PDF file and initialize a working session."""
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported.")

    file_bytes = await file.read(MAX_UPLOAD_SIZE_BYTES + 1)
    if len(file_bytes) > MAX_UPLOAD_SIZE_BYTES:
        raise HTTPException(status_code=413, detail="PDF uploads must be 50 MiB or smaller.")
    if len(file_bytes) == 0:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    try:
        session_info = service.create_session(file.filename, file_bytes)
        try:
            session_info["initialAnalysis"] = service.analyze_session_page(session_info["sessionId"], 1)
        except Exception as e:
            print(f"Initial page 1 analysis warning: {e}")
        return session_info
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to process PDF: {e}")


@router.get("/session/{session_id}")
async def get_session(session_id: str):
    """Retrieve existing session info to resume editing after page refresh."""
    try:
        return service.get_session_info(session_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to retrieve session: {e}")


@router.post("/analyze")
async def analyze_page(req: AnalyzeRequest):
    """Analyze a page in the current PDF session."""
    try:
        return service.analyze_session_page(req.sessionId, req.page)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to analyze page: {e}")


@router.post("/edit")
async def edit_text(req: EditRequest):
    """Surgically modify text in the active PDF session."""
    safe_search = req.originalText.encode('ascii', errors='backslashreplace').decode('ascii')
    safe_replace = req.newText.encode('ascii', errors='backslashreplace').decode('ascii')
    print(f"[EDIT REQUEST] page={req.page}, search='{safe_search}', replace='{safe_replace}', color={req.color}, targetId={req.targetTextId}")
    try:
        result = service.apply_edit(
            session_id=req.sessionId,
            page_number=req.page,
            search_text=req.originalText,
            replace_text=req.newText,
            color=req.color,
            target_text_id=req.targetTextId,
            bounding_box=req.boundingBox,
            origin=req.origin,
            underlined=req.underlined,
            font_size=req.fontSize,
            font_family=req.fontFamily,
            font_weight=req.fontWeight,
        )
        print(f"[EDIT RESULT] success={result.get('success')}, error={result.get('error')}, strategy={result.get('strategy')}")
        if not result["success"]:
            raise HTTPException(status_code=422, detail=result.get("error", "Edit failed"))
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        print(f"[EDIT EXCEPTION] {e}")
        raise HTTPException(status_code=500, detail=f"Error executing edit: {e}")


@router.post("/undo")
async def undo_edit(req: UndoRequest):
    """Revert the most recent edit in the PDF session."""
    try:
        reverted = service.undo_edit(req.sessionId)
        return {"success": reverted, "reverted": reverted}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error performing undo: {e}")


@router.post("/redo")
async def redo_edit(req: RedoRequest):
    """Re-apply the most recently undone edit in the PDF session."""
    try:
        reapplied = service.redo_edit(req.sessionId)
        return {"success": reapplied, "reapplied": reapplied}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error performing redo: {e}")



@router.post("/insert-text")
async def insert_text(req: InsertTextRequest):
    """Insert new text at specific (x, y) coordinates."""
    try:
        result = service.insert_text(
            session_id=req.sessionId,
            page_number=req.page,
            text=req.text,
            x=req.x,
            y=req.y,
            font_size=req.fontSize,
            font_weight=req.fontWeight,
            font_family=req.fontFamily,
            color=req.color,
            underlined=req.underlined
        )
        if not result.get("success"):
            raise HTTPException(status_code=422, detail=result.get("error", "Insert text failed"))
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error inserting text: {e}")


@router.post("/delete-image")
async def delete_image(req: DeleteImageRequest):
    """Delete an image at the specified bounding box."""
    try:
        result = service.delete_image(
            session_id=req.sessionId,
            page_number=req.page,
            bounding_box=req.boundingBox
        )
        if not result.get("success"):
            raise HTTPException(status_code=422, detail=result.get("error", "Delete image failed"))
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error deleting image: {e}")


@router.post("/replace-image")
@router.post("/adjust-image")
async def adjust_or_replace_image(
    sessionId: Optional[str] = Form(None),
    page: int = Form(1),
    boundingBox: Optional[str] = Form(None),
    originalBoundingBox: Optional[str] = Form(None),
    newBoundingBox: Optional[str] = Form(None),
    file: Optional[UploadFile] = File(None),
    cropBox: Optional[str] = Form(None)
):
    """Replace, move, resize, or crop an image at bounding box."""
    if not sessionId:
        raise HTTPException(status_code=400, detail="Missing required field: sessionId")

    raw_orig = originalBoundingBox or boundingBox
    if not raw_orig or raw_orig in ("undefined", "null", "{}"):
        raise HTTPException(status_code=400, detail="Missing required field: boundingBox")

    try:
        try:
            orig_bbox = json.loads(raw_orig) if isinstance(raw_orig, str) else raw_orig
            target_bbox = orig_bbox
            if newBoundingBox and newBoundingBox not in ("undefined", "null"):
                target_bbox = json.loads(newBoundingBox) if isinstance(newBoundingBox, str) else newBoundingBox

            crop_data = None
            if cropBox and cropBox not in ("undefined", "null"):
                crop_data = json.loads(cropBox) if isinstance(cropBox, str) else cropBox
        except json.JSONDecodeError:
            raise HTTPException(status_code=400, detail="Invalid JSON in boundingBox or cropBox")

        image_bytes = None
        if file:
            try:
                image_bytes = await file.read(MAX_UPLOAD_SIZE_BYTES + 1)
                if len(image_bytes) > MAX_UPLOAD_SIZE_BYTES:
                    raise HTTPException(status_code=413, detail="Uploads must be 50 MiB or smaller.")
                if len(image_bytes) == 0:
                    image_bytes = None
            except HTTPException:
                raise
            except Exception:
                image_bytes = None

        result = service.adjust_image(
            session_id=sessionId,
            page_number=page,
            original_bounding_box=orig_bbox,
            new_bounding_box=target_bbox,
            image_bytes=image_bytes,
            crop_box=crop_data
        )
        if not result.get("success"):
            raise HTTPException(status_code=422, detail=result.get("error", "Replace/adjust image failed"))
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error replacing/adjusting image: {e}")


@router.post("/rotate-page")
async def rotate_page(req: RotatePageRequest):
    """Rotate a page in the active PDF session."""
    try:
        result = service.rotate_page(
            session_id=req.sessionId,
            page_number=req.page,
            angle=req.angle
        )
        if not result.get("success"):
            raise HTTPException(status_code=422, detail=result.get("error", "Rotate page failed"))
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error rotating page: {e}")


@router.post("/delete-page")
async def delete_page(req: DeletePageRequest):
    """Delete a page from the active PDF session."""
    try:
        result = service.delete_page(
            session_id=req.sessionId,
            page_number=req.page
        )
        if not result.get("success"):
            raise HTTPException(status_code=422, detail=result.get("error", "Delete page failed"))
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error deleting page: {e}")


@router.post("/redact")
async def redact_content(req: RedactRequest):
    """Permanently redact (blackout) an area from the PDF."""
    try:
        result = service.redact_area(
            session_id=req.sessionId,
            page_number=req.page,
            bounding_box=req.boundingBox,
            fill_color=req.fillColor
        )
        if not result.get("success"):
            raise HTTPException(status_code=422, detail=result.get("error", "Redact failed"))
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error executing redaction: {e}")


@router.get("/image/{session_id}/{page_number}/{xref}")
async def get_embedded_image(
    session_id: str,
    page_number: int,
    xref: int,
    x: Optional[float] = None,
    y: Optional[float] = None,
    width: Optional[float] = None,
    height: Optional[float] = None,
):
    """Return a clean high-resolution PNG of an embedded page image for editing/cropping."""
    try:
        bbox = None
        if x is not None and y is not None and width is not None and height is not None:
            bbox = {"x": x, "y": y, "width": width, "height": height}
        img_bytes = service.get_embedded_image(session_id, page_number, xref, bbox)
        return Response(
            content=img_bytes,
            media_type="image/png",
            headers={"Cache-Control": "no-store"},
        )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except ValueError as ve:
        raise HTTPException(status_code=404, detail=str(ve))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error extracting image: {e}")


@router.post("/insert-image")
async def insert_image(
    sessionId: str = Form(...),
    page: int = Form(1),
    boundingBox: str = Form(...),
    file: UploadFile = File(...),
):
    """Insert a new uploaded image onto a PDF page at boundingBox."""
    try:
        import json
        box_data = json.loads(boundingBox)
        file_bytes = await file.read()
        result = service.insert_image(sessionId, page, box_data, file_bytes)
        if not result.get("success"):
            raise HTTPException(status_code=400, detail=result.get("error", "Failed to insert image"))
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error inserting image: {e}")


@router.get("/download/{session_id}")
async def download_pdf(session_id: str):
    """Download the current PDF for a session."""
    try:
        path = service.get_session_file_path(session_id)
        return FileResponse(
            path=path,
            media_type="application/pdf",
            filename=f"modified_{session_id[:8]}.pdf"
        )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")


async def _post_ollama_chat_json(payload: Dict[str, Any], timeout: float = 45.0) -> Tuple[str, str]:
    if os.getenv("AI_OWNER_HASH"):
        return await private_ai.generate(payload, timeout)
    """Send a non-streaming Ollama chat request with automatic 404 model fallback."""
    requested_model = str(payload.get("model") or DEFAULT_OLLAMA_MODEL)
    try:
        async with httpx.AsyncClient() as client:
            response = await client.post(f"{OLLAMA_BASE_URL}/api/chat", json=payload, timeout=timeout)
            used_model = requested_model
            if response.status_code == 404:
                fallback = await _find_available_ollama_model(client, requested_model)
                if fallback and fallback != requested_model:
                    used_model = fallback
                    payload["model"] = fallback
                    response = await client.post(f"{OLLAMA_BASE_URL}/api/chat", json=payload, timeout=timeout)

            if response.status_code != 200:
                raise HTTPException(
                    status_code=502,
                    detail=f"Ollama returned status {response.status_code}. Ensure model '{used_model}' is installed.",
                )

            data = response.json()
            return data.get("message", {}).get("content", ""), used_model
    except HTTPException:
        raise
    except httpx.ConnectError:
        raise HTTPException(
            status_code=503,
            detail=f"Could not connect to Ollama at {OLLAMA_BASE_URL}. Start Ollama and try again.",
        )
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Ollama timed out while processing the request.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error communicating with Ollama: {e}")


def _is_prose_review_candidate(text: str) -> bool:
    """Return True for prose lines/bullets suitable for AI grammar/clarity rewrites."""
    cleaned = _normalize_ligatures(text).strip()
    lower = cleaned.casefold()
    words = cleaned.split()
    if len(words) < 2:
        return False
    if "@" in cleaned or "http://" in lower or "https://" in lower or "github.com" in lower or "linkedin.com" in lower:
        return False
    if re.search(r"\+\d[\d\s\-]{6,}", cleaned) or re.match(r"^(?:cgpa|gpa)\s*:", lower):
        return False
    if cleaned.endswith("%") and len(words) <= 2:
        return False
    if re.match(r"^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{4})\b", lower) and len(words) <= 3:
        return False
    if cleaned.count(",") >= 2 and not cleaned.endswith((".", "!", "?")) and len(words) <= 10:
        return False
    if len(words) <= 2 and len(cleaned) < 22 and not cleaned.endswith((".", "!", "?")):
        return False
    return True


def _parse_ai_review_edits(
    raw_content: str,
    batch_candidates: List[Dict[str, Any]],
    all_original_norms: Optional[set] = None,
) -> List[Dict[str, Any]]:
    """Map Ollama JSON edit proposals back onto verified PDF slots with strict fit checks."""
    try:
        parsed = json.loads((raw_content or "").strip())
    except Exception:
        return []

    raw_edits = parsed.get("edits") if isinstance(parsed, dict) else parsed
    if not isinstance(raw_edits, list):
        return []

    ignored_placeholders = {
        "unchanged", "no change", "no changes", "no changes needed",
        "same", "keep as is", "n/a", "none",
    }
    proposals: List[Dict[str, Any]] = []
    seen_indices = set()
    batch_seen_new = set()
    for item in raw_edits:
        if not isinstance(item, dict):
            continue
        idx = item.get("index")
        new_text = item.get("newText")
        if (
            not isinstance(idx, int)
            or isinstance(idx, bool)
            or idx < 0
            or idx >= len(batch_candidates)
            or idx in seen_indices
        ):
            continue
        if not isinstance(new_text, str):
            continue

        cleaned_new = _clean_suggestion_item(new_text)
        candidate = batch_candidates[idx]
        orig_text = candidate["text"]
        if not cleaned_new:
            continue

        orig_norm = " ".join(_normalize_ligatures(orig_text).split()).casefold()
        new_norm = " ".join(_normalize_ligatures(cleaned_new).split()).casefold()
        if new_norm == orig_norm or new_norm in ignored_placeholders:
            continue
        if all_original_norms is not None and new_norm in all_original_norms:
            continue
        if new_norm in batch_seen_new:
            continue

        profile = candidate.get("profile") or {}
        slots = candidate.get("slots") or []
        font_family = str(profile.get("fontFamily") or "Helvetica")
        font_size = float(profile.get("fontSize") or 11.0)
        font_weight = str(profile.get("fontWeight") or "normal")
        font_style = str(profile.get("fontStyle") or "normal")
        scale_factor = float(profile.get("scaleFactor") or 1.0)

        if slots:
            wrapped_lines, fits_width = PDFService.wrap_text_to_slots(cleaned_new, slots)
            avail_w = sum(
                float(
                    s.get("slotMaxWidthPt")
                    or (s.get("profile") or {}).get("strictMaxWidthPt")
                    or (s.get("profile") or {}).get("availWidthPt")
                    or 400.0
                )
                for s in slots
            )
            if wrapped_lines:
                est_w = sum(
                    PDFService.estimate_text_width_pt(
                        w_line,
                        str((s.get("profile") or {}).get("fontFamily") or font_family),
                        float((s.get("profile") or {}).get("fontSize") or font_size),
                        str((s.get("profile") or {}).get("fontWeight") or font_weight),
                        str((s.get("profile") or {}).get("fontStyle") or font_style),
                        float((s.get("profile") or {}).get("scaleFactor") or scale_factor),
                    )
                    for s, w_line in zip(slots, wrapped_lines)
                )
            else:
                est_w = PDFService.estimate_text_width_pt(
                    cleaned_new, font_family, font_size, font_weight, font_style, scale_factor
                )
        else:
            est_w = PDFService.estimate_text_width_pt(
                cleaned_new, font_family, font_size, font_weight, font_style, scale_factor
            )
            avail_w = float(profile.get("strictMaxWidthPt") or profile.get("availWidthPt") or 500.0)
            fits_width = est_w <= (avail_w * 1.01)

        seen_indices.add(idx)
        batch_seen_new.add(new_norm)
        proposal: Dict[str, Any] = {
            "id": candidate["id"],
            "page": candidate["page"],
            "originalText": orig_text,
            "suggestedText": cleaned_new,
            "boundingBox": candidate.get("boundingBox"),
            "origin": candidate.get("origin"),
            "font": {
                "family": font_family,
                "size": font_size,
                "weight": font_weight,
                "style": font_style,
            },
            "role": profile.get("role") or "body line",
            "maxChars": profile.get("maxChars") or max(len(orig_text), 20),
            "availWidthPt": round(avail_w, 1),
            "estimatedWidthPt": round(est_w, 1),
            "fitsFormat": fits_width,
        }
        if slots:
            proposal["slots"] = slots
        proposals.append(proposal)
    return proposals


def _resolve_suggest_profile(req: SuggestRequest, session_info: Dict[str, Any]) -> Dict[str, Any]:
    """Resolve exact PDF line format and non-shrinking width budget for single-line suggestions."""
    source_text = req.text.strip()
    pages_meta = session_info.get("pages") or []
    page_num = req.page or 1
    page_width = 595.28
    for pm in pages_meta:
        if pm.get("page") == page_num:
            page_width = float(pm.get("width") or 595.28)
            break

    if req.page is not None:
        try:
            analysis = service.analyze_session_page(req.sessionId, req.page)
            page_objs = analysis.get("textObjects") or []
            matched = None
            if req.targetTextId:
                matched = next((o for o in page_objs if o.get("id") == req.targetTextId), None)
            if not matched:
                norm_src = " ".join(source_text.split())
                matched = next(
                    (o for o in page_objs if " ".join((o.get("text") or "").split()) == norm_src),
                    None,
                )
            if matched:
                return PDFService.compute_line_layout_profile(page_width, page_objs, matched)
        except Exception:
            pass

    font_family = req.fontFamily or "Helvetica"
    font_size = req.fontSize if req.fontSize is not None else 11.0
    font_weight = req.fontWeight or "normal"
    orig_w = PDFService.estimate_text_width_pt(source_text, font_family, font_size, font_weight, "normal", 1.0)
    avail_w = req.maxWidthPt if (req.maxWidthPt is not None and req.maxWidthPt > 20) else max(page_width - 72.0, orig_w + 40.0)
    avg_char_w = max(orig_w / max(len(source_text), 1), font_size * 0.45)
    hard_max = max(6, int(avail_w / avg_char_w))
    visual_max = max(len(source_text) + 6, int(len(source_text) * 1.15))
    max_chars = min(hard_max, visual_max) if hard_max >= len(source_text) else hard_max
    min_chars = min(max_chars, max(3, int(len(source_text) * 0.75)))
    role = "heading" if (font_weight == "bold" or font_size >= 13.0) else "body line"
    strict_w = min(avail_w, orig_w * 1.04 + 4.0) if orig_w >= 140.0 else min(avail_w, max(orig_w * 1.15, orig_w + 18.0))
    return {
        "fontFamily": font_family,
        "fontSize": round(font_size, 1),
        "fontWeight": font_weight,
        "fontStyle": "normal",
        "role": role,
        "origWidthPt": round(orig_w, 1),
        "availWidthPt": round(avail_w, 1),
        "strictMaxWidthPt": round(strict_w, 1),
        "scaleFactor": 1.0,
        "minChars": min_chars,
        "maxChars": max_chars,
    }


def _rank_suggestions_by_fit(
    suggestions: List[str],
    profile: Dict[str, Any],
    source_text: str = "",
) -> Tuple[List[str], bool]:
    """Keep complete rewrites that fit at 100% font size, preferring the tightest box match first."""
    avail_w = float(profile.get("availWidthPt") or 500.0)
    strict_w = float(profile.get("strictMaxWidthPt") or avail_w)
    min_chars = int(profile.get("minChars") or 3)
    src_words = (source_text or "").split()
    min_len = max(4, int(min_chars * 0.55)) if min_chars >= 15 else 1
    min_words = max(2, int(len(src_words) * 0.45)) if len(src_words) >= 4 else 1

    font_family = str(profile.get("fontFamily") or "Helvetica")
    font_size = float(profile.get("fontSize") or 11.0)
    font_weight = str(profile.get("fontWeight") or "normal")
    font_style = str(profile.get("fontStyle") or "normal")
    scale_factor = float(profile.get("scaleFactor") or 1.0)

    strict_fit: List[str] = []
    margin_fit: List[str] = []
    overflowing: List[str] = []
    too_short: List[str] = []
    for sug in suggestions:
        if len(sug.strip()) < min_len or len(sug.split()) < min_words:
            too_short.append(sug)
            continue
        w = PDFService.estimate_text_width_pt(sug, font_family, font_size, font_weight, font_style, scale_factor)
        if w <= (strict_w * 1.01):
            strict_fit.append(sug)
        elif w <= avail_w:
            margin_fit.append(sug)
        else:
            overflowing.append(sug)

    fitting = strict_fit + margin_fit
    if fitting:
        return fitting[:3], True
    if overflowing:
        return overflowing[:3], False
    return too_short[:3], False


@router.post("/suggest", dependencies=[Depends(private_ai.owner)])
async def suggest_text_rewrites(req: SuggestRequest):
    """Generate concise rewrite suggestions fitted to the PDF line's font format and width."""
    try:
        session_info = service.get_session_info(req.sessionId)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")

    source_text = req.text.strip()
    if not source_text:
        raise HTTPException(status_code=400, detail="Text is empty. Please type something first.")

    profile = _resolve_suggest_profile(req, session_info)
    min_chars = int(profile["minChars"])
    max_chars = int(profile["maxChars"])
    strict_w = float(profile.get("strictMaxWidthPt") or profile["availWidthPt"])

    system_prompt = (
        "You are a writing assistant inside a PDF editor. Rewrite the given text into 3 distinct, "
        "complete plain-text rewrites preserving its full meaning, tone, and role. "
        f"Format role: {profile['role']}. "
        f"Length requirement: keep EVERY suggestion between {min_chars} and {max_chars} characters "
        f"(strictly <= {max_chars} chars, fitting {strict_w:.0f}pt without changing font size). "
        "Never return single-word keywords, fragments, HTML tags, markdown, or bullets. Never repeat the input verbatim. "
        'Return valid JSON only: {"suggestions": ["...", "...", "..."]}.'
    )
    json_format = {
        "type": "object",
        "properties": {
            "suggestions": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["suggestions"],
    }
    payload: Dict[str, Any] = {
        "model": req.model,
        "stream": False,
        "options": {"temperature": 0.35, "num_predict": 240},
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": f"Original text ({len(source_text)} chars):\n{source_text}"},
        ],
        "format": json_format,
    }

    raw_content, used_model = await _post_ollama_chat_json(payload, timeout=60.0)
    suggestions = _parse_suggestions(raw_content, source_text, limit=4)
    ranked, any_fit = _rank_suggestions_by_fit(suggestions, profile, source_text)

    # If all returned candidates would force font shrinking on the PDF, tighten once
    if suggestions and not any_fit:
        tighten_payload: Dict[str, Any] = {
            "model": used_model,
            "stream": False,
            "options": {"temperature": 0.25, "num_predict": 240},
            "messages": [
                {"role": "system", "content": system_prompt},
                {
                    "role": "user",
                    "content": (
                        f"Your earlier options did not fit {min_chars}-{max_chars} characters ({strict_w:.0f}pt). "
                        f"Rewrite \"{source_text}\" as 3 COMPLETE sentences keeping full meaning, "
                        f"each between {min_chars} and {max_chars} characters."
                    ),
                },
            ],
            "format": json_format,
        }
        try:
            tight_raw, _ = await _post_ollama_chat_json(tighten_payload, timeout=60.0)
            tight_sugs = _parse_suggestions(tight_raw, source_text, limit=4)
            if tight_sugs:
                combined = tight_sugs + [s for s in suggestions if s not in tight_sugs]
                ranked, _ = _rank_suggestions_by_fit(combined, profile, source_text)
        except Exception:
            pass

    return {"suggestions": ranked[:3], "model": used_model, "format": profile}


@router.post("/ai-review", dependencies=[Depends(private_ai.owner)])
async def ai_review_pdf(req: AIReviewRequest):
    """Read extracted PDF lines with font/size metadata and propose layout-fitted rewrites."""
    try:
        session_info = service.get_session_info(req.sessionId)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")

    pages_meta = session_info.get("pages") or []
    page_widths = {int(p.get("page", 1)): float(p.get("width") or 595.28) for p in pages_meta}
    page_count = max(int(session_info.get("pageCount", 1)), 1)
    if req.page is not None:
        if req.page < 1 or req.page > page_count:
            raise HTTPException(status_code=400, detail=f"Page must be between 1 and {page_count}.")
        target_pages = [req.page]
    else:
        target_pages = list(range(1, page_count + 1))

    candidates: List[Dict[str, Any]] = []
    max_lines = 45
    for page_num in target_pages:
        analysis = service.analyze_session_page(req.sessionId, page_num)
        page_objs = analysis.get("textObjects", [])
        page_w = page_widths.get(page_num, 595.28)
        for grp in PDFService.group_paragraph_slots(page_w, page_objs, page_num):
            candidates.append(grp)
            if len(candidates) >= max_lines:
                break
        if len(candidates) >= max_lines:
            break

    if not candidates:
        return {"proposals": [], "scannedLines": 0, "model": req.model}

    instruction = (req.instruction or "").strip() or (
        "Improve grammar, clarity, and professionalism while keeping the original meaning and concise length."
    )
    system_prompt = (
        "You proofread PDF text blocks and return concise plain-text improvements only where grammar, clarity, "
        "or flow actually needs fixing. Reference each edited block by its exact integer index. "
        "CRITICAL: Keep newText plain text only — NO HTML tags (<font>, <b>), NO markdown (**, *), NO bullet symbols. "
        "Keep character count strictly between minChars and maxChars so font size and line count never shrink or wrap. "
        "Never copy another block's text and never repeat the original text unchanged. "
        'Return valid JSON only: {"edits": [{"index": 0, "newText": "..."}]}.'
    )
    review_schema = {
        "type": "object",
        "properties": {
            "edits": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "index": {"type": "integer"},
                        "newText": {"type": "string"},
                    },
                    "required": ["index", "newText"],
                },
            }
        },
        "required": ["edits"],
    }

    all_original_norms = {
        " ".join(_normalize_ligatures(c["text"]).split()).casefold()
        for c in candidates
    }
    all_proposals: List[Dict[str, Any]] = []
    seen_targets = set()
    seen_new_norms = set()
    used_model = req.model
    review_candidates = [c for c in candidates if _is_prose_review_candidate(c["text"])]
    if not review_candidates:
        review_candidates = candidates
    batch_size = 10

    for start in range(0, len(review_candidates), batch_size):
        batch = review_candidates[start:start + batch_size]
        batch_input = [
            {
                "index": i,
                "minChars": item["profile"]["minChars"],
                "maxChars": item["profile"]["maxChars"],
                "text": _normalize_ligatures(item["text"]),
            }
            for i, item in enumerate(batch)
        ]
        payload: Dict[str, Any] = {
            "model": used_model,
            "stream": False,
            "options": {"temperature": 0.2, "num_predict": 480},
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": f"Instruction: {instruction}\n\nPDF Blocks JSON:\n{json.dumps(batch_input, indent=2)}"},
            ],
            "format": review_schema,
        }
        raw_content, used_model = await _post_ollama_chat_json(payload, timeout=120.0)
        batch_props = _parse_ai_review_edits(raw_content, batch, all_original_norms)

        # Tighten overflowing proposals once so font size stays at 100% without excessive latency
        overflow_indices = [i for i, p in enumerate(batch_props) if not p["fitsFormat"]]
        if overflow_indices:
            tight_items = []
            prop_by_target = {(p["page"], p["id"]): i for i, p in enumerate(batch_props)}
            for b_idx, item in enumerate(batch):
                p_idx = prop_by_target.get((item["page"], item["id"]))
                if p_idx is not None and not batch_props[p_idx]["fitsFormat"]:
                    tight_items.append({
                        "index": b_idx,
                        "minChars": item["profile"]["minChars"],
                        "maxChars": item["profile"]["maxChars"],
                        "text": _normalize_ligatures(item["text"]),
                    })
                    if len(tight_items) >= 4:
                        break
            if tight_items:
                tight_payload: Dict[str, Any] = {
                    "model": used_model,
                    "stream": False,
                    "options": {"temperature": 0.15, "num_predict": 260},
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {
                            "role": "user",
                            "content": (
                                f"Instruction: {instruction}. Shorten each rewrite strictly <= maxChars with plain text only.\n\n"
                                f"PDF Blocks JSON:\n{json.dumps(tight_items, indent=2)}"
                            ),
                        },
                    ],
                    "format": review_schema,
                }
                try:
                    tight_raw, _ = await _post_ollama_chat_json(tight_payload, timeout=90.0)
                    for tightened in _parse_ai_review_edits(tight_raw, batch, all_original_norms):
                        p_idx = prop_by_target.get((tightened["page"], tightened["id"]))
                        if p_idx is not None and (
                            tightened["fitsFormat"] or tightened["estimatedWidthPt"] < batch_props[p_idx]["estimatedWidthPt"]
                        ):
                            batch_props[p_idx] = tightened
                except Exception:
                    pass

        for prop in batch_props:
            if not prop.get("fitsFormat"):
                continue
            key = (prop["page"], prop["id"])
            new_norm = " ".join(_normalize_ligatures(prop["suggestedText"]).split()).casefold()
            if key in seen_targets or new_norm in seen_new_norms:
                continue
            seen_targets.add(key)
            seen_new_norms.add(new_norm)
            all_proposals.append(prop)

    return {"proposals": all_proposals, "scannedLines": len(candidates), "model": used_model}


@router.post("/apply-edits")
async def apply_approved_edits(req: ApplyEditsRequest):
    """Apply user-approved rewrite suggestions to rewrite the active PDF."""
    if not req.edits:
        raise HTTPException(status_code=400, detail="No approved edits were provided.")

    edit_dicts: List[Dict[str, Any]] = []
    for item in req.edits:
        cleaned_text = _strip_markup(item.newText)
        if not cleaned_text:
            continue
        if item.slots:
            wrapped_lines, fits_all = PDFService.wrap_text_to_slots(cleaned_text, item.slots)
            if not fits_all:
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"Edit for '{item.originalText[:45]}' exceeds the available PDF line width at its "
                        "original font size. Please shorten it so formatting remains unchanged."
                    ),
                )
            for slot, slot_text in zip(item.slots, wrapped_lines):
                slot_orig = str(slot.get("text") or "")
                if " ".join(slot_text.split()) == " ".join(slot_orig.split()):
                    continue
                edit_dicts.append({
                    "page": int(slot.get("page") or item.page),
                    "originalText": slot_orig,
                    "newText": slot_text,
                    "targetTextId": slot.get("id") or item.targetTextId,
                    "boundingBox": slot.get("boundingBox") or item.boundingBox,
                    "origin": slot.get("origin") or item.origin,
                })
        else:
            edit_dicts.append({
                "page": item.page,
                "originalText": item.originalText,
                "newText": cleaned_text,
                "targetTextId": item.targetTextId,
                "boundingBox": item.boundingBox,
                "origin": item.origin,
            })

    if not edit_dicts:
        raise HTTPException(status_code=400, detail="No changes to apply.")

    try:
        result = service.apply_batch_edits(req.sessionId, edit_dicts)
        if not result.get("success"):
            detail = "Failed to apply approved edits to PDF."
            if result.get("errors"):
                detail = result["errors"][0].get("error", detail)
            raise HTTPException(status_code=422, detail=detail)
        return result
    except HTTPException:
        raise
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error rewriting PDF: {e}")


async def _stream_ollama_chat(
    client: httpx.AsyncClient,
    payload: Dict[str, Any],
) -> AsyncIterator[Tuple[int, Optional[str]]]:
    """Stream content chunks from Ollama `/api/chat`, returning status or text chunks."""
    async with client.stream("POST", f"{OLLAMA_BASE_URL}/api/chat", json=payload, timeout=60.0) as response:
        if response.status_code != 200:
            yield response.status_code, None
            return
        async for chunk in response.aiter_lines():
            if not chunk.strip():
                continue
            try:
                data = json.loads(chunk)
                content = data.get("message", {}).get("content")
                if content:
                    yield 200, content
            except Exception:
                continue


@router.post("/chat", dependencies=[Depends(private_ai.owner)])
async def chat_with_pdf(req: ChatRequest):
    """Chat with local AI using PDF text as context."""
    try:
        pdf_text = service.get_pdf_text(req.sessionId)

        if req.mode == "insert":
            try:
                style_info = service.get_document_style_summary(req.sessionId, 1)
                style_hint = (
                    f"Document style: {style_info['fontSize']}pt {style_info['fontFamily']}, "
                    f"keep lines concise around {style_info['avgLineChars']} characters per line so they fit cleanly. "
                )
            except Exception:
                style_hint = ""
            system_content = (
                "You are a writing assistant inside a PDF editor. Generate only the requested text "
                "ready to place directly onto the PDF. "
                f"{style_hint}"
                "Write clean plain text only: no markdown asterisks (* or **), "
                "no hash symbols (#), no code comments (//), no surrounding quotes, and no intro or closing remarks. "
                "Use the PDF content below for context when helpful:\n\n"
                f"{pdf_text[:15000]}"
            )
        else:
            system_content = (
                "You are a concise, professional AI document assistant inside a PDF editor. "
                "Answer directly and clearly based on the PDF content below. "
                "Formatting rules: write in clean, neat plain text using short paragraphs or numbered items (1., 2., 3.) when listing points. "
                "Never use markdown stars (* or **), hash symbols (# or ###), backticks (`), or code-style comments (// or /*). "
                "Do not add unnecessary filler commentary.\n\n"
                f"PDF Content:\n{pdf_text[:30000]}"
            )

        payload: Dict[str, Any] = {
            "model": req.model,
            "messages": [{"role": "system", "content": system_content}]
            + [{"role": m.role, "content": m.content} for m in req.messages],
            "stream": True,
        }

        async def stream_generator():
            if os.getenv("AI_OWNER_HASH"):
                try:
                    answer, _ = await private_ai.generate(payload, 90)
                    yield answer
                except HTTPException as error:
                    yield f"[ERROR: {error.detail}]"
                return
            try:
                async with httpx.AsyncClient() as client:
                    not_found = False
                    async for status, content in _stream_ollama_chat(client, payload):
                        if status == 404:
                            not_found = True
                            break
                        if status != 200:
                            yield f"[ERROR: Ollama returned status {status}. Is the model '{payload['model']}' installed?]"
                            return
                        if content:
                            yield content

                    if not_found:
                        retry_model = await _find_available_ollama_model(client, str(payload["model"]))
                        if not retry_model or retry_model == payload["model"]:
                            yield f"[ERROR: Ollama model '{payload['model']}' is not installed.]"
                            return
                        payload["model"] = retry_model
                        async for status, content in _stream_ollama_chat(client, payload):
                            if status != 200:
                                yield f"[ERROR: Ollama returned status {status}. Is the model '{retry_model}' installed?]"
                                return
                            if content:
                                yield content
            except httpx.ConnectError:
                yield f"[ERROR: Could not connect to Ollama at {OLLAMA_BASE_URL}. Please ensure Ollama is running.]"
            except Exception as e:
                yield f"[ERROR: Connection to Ollama failed: {str(e)}]"

        return StreamingResponse(stream_generator(), media_type="text/plain")
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Session not found.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error chatting: {e}")

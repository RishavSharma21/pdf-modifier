"""PDF Service managing file sessions, analysis, and modifications."""
import base64
import os
import re
import uuid
import shutil
import json
from typing import Dict, Any, Optional, List, Tuple
import fitz

_PDF_REDACT_IMAGE_REMOVE: int = int(getattr(fitz, "PDF_REDACT_IMAGE_REMOVE", 1))

from core.pdf.analyzer import PDFAnalyzer
from core.fonts.inspector import FontInspector
from core.modification.engine import PDFModificationEngine
from core.models.operation import ModificationResult


class PDFService:
    """Manages uploaded PDF files and orchestrates core engine operations."""

    def __init__(self, storage_dir: str = "experiments/sessions"):
        self.storage_dir = os.path.abspath(storage_dir)
        os.makedirs(self.storage_dir, exist_ok=True)
        self.engine = PDFModificationEngine()

    def create_session(self, filename: str, file_bytes: bytes) -> Dict[str, Any]:
        """Save an uploaded PDF to a unique session directory."""
        session_id = str(uuid.uuid4())
        session_folder = os.path.join(self.storage_dir, session_id)
        os.makedirs(session_folder, exist_ok=True)

        original_path = os.path.join(session_folder, "current.pdf")
        with open(original_path, "wb") as f:
            f.write(file_bytes)

        # Inspect page count and dimensions
        doc = fitz.open(original_path)
        page_count = len(doc)
        pages_meta = []
        for i in range(page_count):
            p = doc[i]
            pages_meta.append({
                "page": i + 1,
                "width": round(p.rect.width, 2),
                "height": round(p.rect.height, 2),
                "rotation": p.rotation,
            })
        doc.close()

        session_info = {
            "sessionId": session_id,
            "filename": filename,
            "pageCount": page_count,
            "pages": pages_meta,
        }

        # Persist session metadata for seamless restoration on page reload
        try:
            meta_path = os.path.join(session_folder, "meta.json")
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump(session_info, f)
        except Exception:
            pass

        return session_info

    def get_session_info(self, session_id: str) -> Dict[str, Any]:
        """Load session metadata or reconstruct it from current.pdf."""
        path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(path)
        meta_path = os.path.join(session_folder, "meta.json")

        if os.path.exists(meta_path):
            try:
                with open(meta_path, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception:
                pass

        # If meta.json is absent, reconstruct from current.pdf
        doc = fitz.open(path)
        page_count = len(doc)
        pages_meta = []
        for i in range(page_count):
            p = doc[i]
            pages_meta.append({
                "page": i + 1,
                "width": round(p.rect.width, 2),
                "height": round(p.rect.height, 2),
                "rotation": p.rotation,
            })
        doc.close()

        return {
            "sessionId": session_id,
            "filename": "document.pdf",
            "pageCount": page_count,
            "pages": pages_meta,
        }

    def _refresh_session_meta(self, session_id: str) -> Dict[str, Any]:
        """Re-scan current.pdf and update meta.json with latest pages and rotation."""
        path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(path)
        meta_path = os.path.join(session_folder, "meta.json")
        orig_filename = "document.pdf"
        if os.path.exists(meta_path):
            try:
                with open(meta_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    orig_filename = data.get("filename", orig_filename)
            except Exception:
                pass

        doc = fitz.open(path)
        page_count = len(doc)
        pages_meta = []
        for i in range(page_count):
            p = doc[i]
            pages_meta.append({
                "page": i + 1,
                "width": round(p.rect.width, 2),
                "height": round(p.rect.height, 2),
                "rotation": p.rotation,
            })
        doc.close()

        updated_info = {
            "sessionId": session_id,
            "filename": orig_filename,
            "pageCount": page_count,
            "pages": pages_meta,
        }
        try:
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump(updated_info, f)
        except Exception:
            pass
        return updated_info

    def _push_undo(self, session_id: str, current_path: str, temp_output_path: str) -> None:
        """Push current state to undo stack, clear redo stack, and commit temp file."""
        if not hasattr(self, "undo_stacks"):
            self.undo_stacks = {}
        if not hasattr(self, "redo_stacks"):
            self.redo_stacks = {}
        self.undo_stacks.setdefault(session_id, [])
        if session_id in self.redo_stacks:
            for f in self.redo_stacks[session_id]:
                try:
                    if os.path.exists(f):
                        os.remove(f)
                except OSError:
                    pass
            self.redo_stacks[session_id].clear()

        session_folder = os.path.dirname(current_path)
        backup_name = f"backup_undo_{len(self.undo_stacks[session_id])}.pdf"
        backup_path = os.path.join(session_folder, backup_name)
        shutil.copy2(current_path, backup_path)
        self.undo_stacks[session_id].append(backup_path)
        shutil.move(temp_output_path, current_path)

    def get_session_file_path(self, session_id: str) -> str:
        """Get the current working PDF path for a session."""
        try:
            session_id = str(uuid.UUID(session_id))
        except (AttributeError, TypeError, ValueError):
            raise FileNotFoundError(f"Session '{session_id}' not found.") from None

        path = os.path.join(self.storage_dir, session_id, "current.pdf")
        if not os.path.exists(path):
            raise FileNotFoundError(f"Session '{session_id}' not found.")
        return path

    def get_pdf_text(self, session_id: str) -> str:
        """Extract all text from the current session PDF for AI context."""
        path = self.get_session_file_path(session_id)
        doc = fitz.open(path)
        try:
            return "\n".join(str(page.get_text()) for page in doc)
        finally:
            doc.close()

    @staticmethod
    def _base14_font_name(font_family: str, weight: str = "normal", style: str = "normal") -> str:
        """Map an arbitrary PDF font name and weight/style to a standard PyMuPDF Base-14 font."""
        fam = (font_family or "").lower()
        is_bold = (weight == "bold") or any(tok in fam for tok in ("bold", "black", "heavy", "demi"))
        is_italic = (style == "italic") or any(tok in fam for tok in ("italic", "oblique"))
        if any(tok in fam for tok in ("times", "serif", "georgia", "garamond", "cambria")):
            if is_bold and is_italic:
                return "tibi"
            if is_bold:
                return "tibo"
            if is_italic:
                return "tiit"
            return "tiro"
        if any(tok in fam for tok in ("cour", "mono", "consolas", "menlo")):
            if is_bold and is_italic:
                return "cobi"
            if is_bold:
                return "cobo"
            if is_italic:
                return "coit"
            return "cour"
        if is_bold and is_italic:
            return "hebi"
        if is_bold:
            return "hebo"
        if is_italic:
            return "heit"
        return "helv"

    @classmethod
    def estimate_text_width_pt(
        cls,
        text: str,
        font_family: str,
        font_size: float,
        weight: str = "normal",
        style: str = "normal",
        scale_factor: float = 1.0,
    ) -> float:
        """Estimate horizontal text width in PDF points at the given font size and style."""
        if not text:
            return 0.0
        base_fn = cls._base14_font_name(font_family, weight, style)
        try:
            return float(fitz.get_text_length(text, fontname=base_fn, fontsize=font_size)) * scale_factor
        except Exception:
            return len(text) * font_size * 0.52 * scale_factor

    @staticmethod
    def _detect_doc_right_margin(page_width: float, page_objects: List[Dict[str, Any]]) -> float:
        """Detect the document's right content margin from full-width lines on the page."""
        default_margin = max(page_width - 18.0, 100.0)
        right_edges: List[float] = []
        for obj in page_objects:
            bb = obj.get("boundingBox") or {}
            x0 = float(bb.get("x", 0.0))
            x1 = x0 + float(bb.get("width", 0.0))
            if x0 < page_width * 0.65 and x1 > page_width * 0.65 and x1 < page_width - 8.0:
                right_edges.append(x1)
        if not right_edges:
            return default_margin
        return min(default_margin, max(right_edges) + 2.0)

    @classmethod
    def compute_line_layout_profile(
        cls,
        page_width: float,
        page_objects: List[Dict[str, Any]],
        obj: Dict[str, Any],
        doc_right_margin: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Compute exact format metadata and non-shrinking character/width budget for a PDF line."""
        orig_text = obj.get("text") or ""
        bbox = obj.get("boundingBox") or {}
        x = float(bbox.get("x", 0.0))
        y = float(bbox.get("y", 0.0))
        orig_w = float(bbox.get("width", 0.0))

        font = obj.get("font") or {}
        font_family = str(font.get("family") or "Helvetica")
        font_size = float(font.get("size") or 11.0)
        weight = str(font.get("weight") or "normal")
        style = str(font.get("style") or "normal")

        origin = obj.get("origin")
        baseline_y = (
            float(origin[1])
            if isinstance(origin, (list, tuple)) and len(origin) == 2
            else (y + font_size * 0.85)
        )
        line_threshold = max(font_size * 0.60, 5.0)
        if doc_right_margin is None:
            doc_right_margin = cls._detect_doc_right_margin(page_width, page_objects)

        # Match TrueContentModificationStrategy's sibling column boundary detection
        sibling_right_x0: Optional[float] = None
        for other in page_objects:
            if other is obj or (obj.get("id") and other.get("id") == obj.get("id")):
                continue
            ob = other.get("boundingBox") or {}
            ox = float(ob.get("x", 0.0))
            oy = float(ob.get("y", 0.0))
            o_orig = other.get("origin")
            o_font_sz = float((other.get("font") or {}).get("size") or font_size)
            o_base_y = (
                float(o_orig[1])
                if isinstance(o_orig, (list, tuple)) and len(o_orig) == 2
                else (oy + o_font_sz * 0.85)
            )
            if abs(o_base_y - baseline_y) <= line_threshold and ox > (x + orig_w) - 2.0:
                if sibling_right_x0 is None or ox < sibling_right_x0:
                    sibling_right_x0 = ox

        avail_width_pt = max(
            (sibling_right_x0 - x - 4.0) if sibling_right_x0 is not None else (doc_right_margin - x),
            20.0,
        )

        # Keep existing lines inside their original visual box/margin without shrinking font size
        if sibling_right_x0 is not None or (x + orig_w >= doc_right_margin - 20.0):
            strict_max_width_pt = min(avail_width_pt, max(orig_w + 2.0, 20.0))
        elif orig_w >= 140.0:
            strict_max_width_pt = min(avail_width_pt, orig_w * 1.04 + 4.0)
        else:
            strict_max_width_pt = min(avail_width_pt, max(orig_w * 1.15, orig_w + 18.0))

        base_orig_w = cls.estimate_text_width_pt(orig_text, font_family, font_size, weight, style, 1.0)
        scale_factor = (orig_w / base_orig_w) if (orig_w > 0 and base_orig_w > 0) else 1.0
        scale_factor = min(max(scale_factor, 0.75), 1.35)

        avg_char_w = max(orig_w / max(len(orig_text), 1), font_size * 0.42)
        hard_max_chars = max(4, int(strict_max_width_pt / avg_char_w))

        stripped = orig_text.strip()
        if re.match(r"^[•\-\*]\s+", stripped):
            role = "bullet item"
        elif re.match(r"^\d+[.)]\s+", stripped):
            role = "numbered item"
        elif weight == "bold" or font_size >= 13.0:
            role = "heading"
        else:
            role = "body line"

        if len(stripped) <= 30 and strict_max_width_pt > orig_w * 1.25:
            visual_max_chars = max(len(stripped) + 5, int(len(stripped) * 1.18))
        else:
            visual_max_chars = max(len(stripped) + 3, int(len(stripped) * 1.05))

        max_chars = min(hard_max_chars, visual_max_chars)
        if hard_max_chars >= len(stripped):
            max_chars = max(max_chars, len(stripped))
        min_chars = min(max_chars, max(3, int(len(stripped) * 0.78)))

        return {
            "fontFamily": font_family,
            "fontSize": round(font_size, 1),
            "fontWeight": weight,
            "fontStyle": style,
            "color": font.get("color"),
            "role": role,
            "origWidthPt": round(orig_w, 1),
            "availWidthPt": round(avail_width_pt, 1),
            "strictMaxWidthPt": round(strict_max_width_pt, 1),
            "scaleFactor": round(scale_factor, 4),
            "minChars": min_chars,
            "maxChars": max_chars,
        }

    @classmethod
    def group_paragraph_slots(
        cls,
        page_width: float,
        page_objects: List[Dict[str, Any]],
        page_num: int,
    ) -> List[Dict[str, Any]]:
        """Group consecutive wrapped lines of a bullet/paragraph into unified AI review units."""
        doc_right_margin = cls._detect_doc_right_margin(page_width, page_objects)
        filtered: List[Dict[str, Any]] = []
        for obj in page_objects:
            txt = (obj.get("text") or "").strip()
            if len(txt) < 2:
                continue
            filtered.append(obj)

        def _row_has_sibling(target_obj: Dict[str, Any]) -> bool:
            tb = target_obj.get("boundingBox") or {}
            tx = float(tb.get("x", 0.0))
            ty = float(tb.get("y", 0.0))
            tf = target_obj.get("font") or {}
            tsz = float(tf.get("size") or 11.0)
            to = target_obj.get("origin")
            t_by = float(to[1]) if isinstance(to, (list, tuple)) and len(to) == 2 else (ty + tsz * 0.85)
            thresh = max(tsz * 0.60, 5.0)
            for other in page_objects:
                if other is target_obj or (target_obj.get("id") and other.get("id") == target_obj.get("id")):
                    continue
                ot = (other.get("text") or "").strip()
                if len(ot) < 2:
                    continue
                ob = other.get("boundingBox") or {}
                oy = float(ob.get("y", 0.0))
                oo = other.get("origin")
                osz = float((other.get("font") or {}).get("size") or tsz)
                o_by = float(oo[1]) if isinstance(oo, (list, tuple)) and len(oo) == 2 else (oy + osz * 0.85)
                if abs(o_by - t_by) <= thresh:
                    return True
            return False

        def _has_bullet_prefix(target_obj: Dict[str, Any]) -> bool:
            tb = target_obj.get("boundingBox") or {}
            tx = float(tb.get("x", 0.0))
            ty = float(tb.get("y", 0.0))
            for other in page_objects:
                ot = (other.get("text") or "").strip()
                if len(ot) == 1 and ot in PDFAnalyzer.BULLET_CHARS:
                    ob = other.get("boundingBox") or {}
                    ox = float(ob.get("x", 0.0))
                    oy = float(ob.get("y", 0.0))
                    if abs(oy - ty) <= 4.0 and ox < tx:
                        return True
            return False

        groups: List[Dict[str, Any]] = []
        i = 0
        while i < len(filtered):
            curr = filtered[i]
            curr_profile = cls.compute_line_layout_profile(page_width, page_objects, curr, doc_right_margin)
            slots: List[Dict[str, Any]] = [
                {
                    "id": str(curr.get("id") or f"line-{page_num}-{i}"),
                    "page": page_num,
                    "text": curr.get("text", ""),
                    "boundingBox": curr.get("boundingBox"),
                    "origin": curr.get("origin"),
                    "profile": curr_profile,
                }
            ]

            curr_font = curr.get("font") or {}
            curr_weight = str(curr_font.get("weight") or "normal")
            curr_size = float(curr_font.get("size") or 11.0)
            curr_family = str(curr_font.get("family") or "")

            # Merge wrapped continuation lines of the same body/bullet paragraph
            while (
                i + 1 < len(filtered)
                and len(slots) < 4
                and curr_weight == "normal"
                and curr_size < 13.0
                and not _row_has_sibling(filtered[i])
            ):
                prev_obj = filtered[i]
                next_obj = filtered[i + 1]
                prev_bb = prev_obj.get("boundingBox") or {}
                next_bb = next_obj.get("boundingBox") or {}
                prev_x = float(prev_bb.get("x", 0.0))
                prev_x1 = prev_x + float(prev_bb.get("width", 0.0))
                next_x = float(next_bb.get("x", 0.0))
                prev_y = float(prev_bb.get("y", 0.0))
                next_y = float(next_bb.get("y", 0.0))

                next_font = next_obj.get("font") or {}
                next_weight = str(next_font.get("weight") or "normal")
                next_size = float(next_font.get("size") or 11.0)
                next_family = str(next_font.get("family") or "")
                dy = next_y - prev_y

                prev_wrapped_near_right = prev_x1 >= (doc_right_margin - 95.0)
                same_font = (
                    next_weight == "normal"
                    and next_family == curr_family
                    and abs(next_size - curr_size) <= 0.3
                )
                aligned_x = abs(next_x - prev_x) <= 8.0
                good_dy = (curr_size * 0.8) <= dy <= (curr_size * 1.85)
                next_is_new_item = _has_bullet_prefix(next_obj) or bool(
                    re.match(r"^(?:[•\-\*]|\d+[.)])\s+", (next_obj.get("text") or "").strip())
                )

                if (
                    prev_wrapped_near_right
                    and same_font
                    and aligned_x
                    and good_dy
                    and not next_is_new_item
                    and not _row_has_sibling(next_obj)
                ):
                    next_profile = cls.compute_line_layout_profile(page_width, page_objects, next_obj, doc_right_margin)
                    slots.append({
                        "id": str(next_obj.get("id") or f"line-{page_num}-{i + 1}"),
                        "page": page_num,
                        "text": next_obj.get("text", ""),
                        "boundingBox": next_obj.get("boundingBox"),
                        "origin": next_obj.get("origin"),
                        "profile": next_profile,
                    })
                    i += 1
                else:
                    break

            if len(slots) == 1:
                combined_text = slots[0]["text"]
                min_chars = curr_profile["minChars"]
                max_chars = curr_profile["maxChars"]
                total_avail_w = curr_profile["strictMaxWidthPt"]
            else:
                combined_text = " ".join(s["text"].strip() for s in slots)
                # Last slot can fill comfortably up to doc_right_margin, while earlier slots fill to their line width
                for s in slots[:-1]:
                    s["slotMaxWidthPt"] = s["profile"]["strictMaxWidthPt"]
                last_s = slots[-1]
                last_bb_raw = last_s.get("boundingBox")
                last_bb: Dict[str, Any] = last_bb_raw if isinstance(last_bb_raw, dict) else {}
                last_x = float(last_bb.get("x", 0.0))
                last_avail = max(doc_right_margin - last_x - 2.0, last_s["profile"]["origWidthPt"])
                last_s["slotMaxWidthPt"] = min(last_s["profile"]["availWidthPt"], last_avail)

                total_avail_w = sum(float(s.get("slotMaxWidthPt") or s["profile"]["strictMaxWidthPt"]) for s in slots)
                prefix_chars = sum(len(s["text"].strip()) for s in slots[:-1])
                min_chars = max(prefix_chars + 4, int(len(combined_text) * 0.80))
                max_chars = max(len(combined_text), int(len(combined_text) * 1.05))
                if min_chars > max_chars:
                    min_chars = max(4, int(max_chars * 0.85))

            if len(slots) == 1:
                slots[0]["slotMaxWidthPt"] = curr_profile["strictMaxWidthPt"]

            groups.append({
                "id": slots[0]["id"],
                "page": page_num,
                "text": combined_text,
                "boundingBox": slots[0]["boundingBox"],
                "origin": slots[0]["origin"],
                "profile": {
                    **curr_profile,
                    "minChars": min_chars,
                    "maxChars": max_chars,
                    "availWidthPt": round(total_avail_w, 1),
                    "strictMaxWidthPt": round(total_avail_w, 1),
                },
                "slots": slots,
            })
            i += 1

        return groups

    @classmethod
    def wrap_text_to_slots(
        cls,
        new_text: str,
        slots: List[Dict[str, Any]],
    ) -> Tuple[List[str], bool]:
        """Wrap rewritten text across fixed PDF line slots at 100% original font size."""
        words = (new_text or "").strip().split()
        if not words or not slots:
            return [], False

        if len(slots) == 1:
            slot = slots[0]
            prof = slot.get("profile") or {}
            max_w = float(slot.get("slotMaxWidthPt") or prof.get("strictMaxWidthPt") or prof.get("availWidthPt") or 400.0)
            est_w = cls.estimate_text_width_pt(
                " ".join(words),
                str(prof.get("fontFamily") or "Helvetica"),
                float(prof.get("fontSize") or 11.0),
                str(prof.get("fontWeight") or "normal"),
                str(prof.get("fontStyle") or "normal"),
                float(prof.get("scaleFactor") or 1.0),
            )
            return [" ".join(words)], est_w <= (max_w * 1.01)

        wrapped: List[str] = []
        w_idx = 0
        for s_idx, slot in enumerate(slots):
            prof = slot.get("profile") or {}
            max_w = float(slot.get("slotMaxWidthPt") or prof.get("strictMaxWidthPt") or prof.get("availWidthPt") or 400.0)
            fam = str(prof.get("fontFamily") or "Helvetica")
            sz = float(prof.get("fontSize") or 11.0)
            wgt = str(prof.get("fontWeight") or "normal")
            sty = str(prof.get("fontStyle") or "normal")
            sf = float(prof.get("scaleFactor") or 1.0)

            curr_line = ""
            while w_idx < len(words):
                cand = f"{curr_line} {words[w_idx]}".strip() if curr_line else words[w_idx]
                est_w = cls.estimate_text_width_pt(cand, fam, sz, wgt, sty, sf)
                # Leave at least 1 word for each remaining slot when possible
                remaining_slots = len(slots) - s_idx - 1
                remaining_words_after = len(words) - (w_idx + 1)
                if curr_line and remaining_slots > 0 and remaining_words_after < remaining_slots:
                    break
                if not curr_line or est_w <= (max_w * 0.99):
                    curr_line = cand
                    w_idx += 1
                else:
                    break
            if not curr_line:
                return [], False
            # Verify even single-word slot fits within max_w
            if cls.estimate_text_width_pt(curr_line, fam, sz, wgt, sty, sf) > (max_w * 1.01):
                return [], False
            wrapped.append(curr_line)

        fits_all = (w_idx == len(words)) and (len(wrapped) == len(slots))
        return wrapped, fits_all

    def get_document_style_summary(self, session_id: str, page_number: int = 1) -> Dict[str, Any]:
        """Return dominant body font family, size, and average line length for the PDF."""
        info = self.get_session_info(session_id)
        analysis = self.analyze_session_page(session_id, page_number)
        objs = analysis.get("textObjects", [])
        if not objs:
            return {"fontFamily": "Helvetica", "fontSize": 11.0, "avgLineChars": 65}

        size_counts: Dict[float, int] = {}
        family_counts: Dict[str, int] = {}
        line_lengths: List[int] = []
        for obj in objs:
            txt = (obj.get("text") or "").strip()
            if len(txt) < 4:
                continue
            line_lengths.append(len(txt))
            font = obj.get("font") or {}
            sz = round(float(font.get("size") or 11.0), 1)
            fam = str(font.get("family") or "Helvetica")
            weight = len(txt)
            size_counts[sz] = size_counts.get(sz, 0) + weight
            family_counts[fam] = family_counts.get(fam, 0) + weight

        dominant_size = max(size_counts.items(), key=lambda kv: kv[1])[0] if size_counts else 11.0
        dominant_family = max(family_counts.items(), key=lambda kv: kv[1])[0] if family_counts else "Helvetica"
        avg_chars = int(sum(line_lengths) / len(line_lengths)) if line_lengths else 65
        page_meta = (info.get("pages") or [{}])[0]
        return {
            "fontFamily": dominant_family,
            "fontSize": dominant_size,
            "avgLineChars": max(30, min(avg_chars, 95)),
            "pageWidth": float(page_meta.get("width") or 595.28),
        }

    def analyze_session_page(self, session_id: str, page_number: int) -> Dict[str, Any]:
        """Analyze a page in a session and return text blocks and fonts."""
        file_path = self.get_session_file_path(session_id)
        analyzer = PDFAnalyzer(file_path)

        page_idx = page_number - 1
        page_objects = analyzer.analyze_page(page_idx)
        page_images = analyzer.extract_images(page_idx)

        return {
            "page": page_number,
            "fonts": {},
            "textObjects": [obj.to_dict() for obj in page_objects],
            "imageObjects": page_images,
        }

    def _push_undo_snapshot(self, session_id: str, current_path: str) -> None:
        """Save a backup of current_path onto the undo stack and clear redo history."""
        if not hasattr(self, "undo_stacks"):
            self.undo_stacks = {}
        if not hasattr(self, "redo_stacks"):
            self.redo_stacks = {}
        self.undo_stacks.setdefault(session_id, [])
        redo_stack = self.redo_stacks.setdefault(session_id, [])

        for f in redo_stack:
            try:
                if os.path.exists(f):
                    os.remove(f)
            except OSError:
                pass
        redo_stack.clear()

        session_folder = os.path.dirname(current_path)
        backup_name = f"backup_undo_{len(self.undo_stacks[session_id])}.pdf"
        backup_path = os.path.join(session_folder, backup_name)
        shutil.copy2(current_path, backup_path)
        self.undo_stacks[session_id].append(backup_path)

    def apply_edit(
        self,
        session_id: str,
        page_number: int,
        search_text: str,
        replace_text: str,
        color: Optional[str] = None,
        target_text_id: Optional[str] = None,
        bounding_box: Optional[Dict[str, float]] = None,
        origin: Optional[List[float]] = None,
        underlined: Optional[bool] = None,
        font_size: Optional[float] = None,
        font_family: Optional[str] = None,
        font_weight: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Apply surgical text replacement to the session's PDF."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        # Parse color hex if provided
        rgb_color = None
        if color:
            c = color.lstrip('#')
            if len(c) == 6:
                try:
                    rgb_color = (
                        int(c[0:2], 16) / 255.0,
                        int(c[2:4], 16) / 255.0,
                        int(c[4:6], 16) / 255.0
                    )
                except ValueError:
                    pass

        # Parse BoundingBox
        from core.models.text_object import BoundingBox
        bbox_obj = None
        if bounding_box:
            bbox_obj = BoundingBox(
                x=float(bounding_box.get("x", 0.0)),
                y=float(bounding_box.get("y", 0.0)),
                width=float(bounding_box.get("width", 0.0)),
                height=float(bounding_box.get("height", 0.0))
            )

        orig_tuple = (float(origin[0]), float(origin[1])) if origin and len(origin) == 2 else None

        result: ModificationResult = self.engine.modify_text(
            input_pdf_path=current_path,
            output_pdf_path=temp_output_path,
            search_text=search_text,
            replacement_text=replace_text,
            page_number=page_number,
            color=rgb_color,
            target_text_id=target_text_id,
            bounding_box=bbox_obj,
            origin=orig_tuple,
            underlined=underlined,
            font_size=font_size,
            font_family=font_family,
            font_weight=font_weight,
        )

        if result.success:
            self._push_undo_snapshot(session_id, current_path)
            # Overwrite current with modified version
            shutil.move(temp_output_path, current_path)

        res_dict = result.to_dict()
        if result.success:
            try:
                # High-speed re-analysis: directly extract updated text objects without redundant image extraction
                analyzer = PDFAnalyzer(current_path)
                page_idx = page_number - 1
                page_objects = analyzer.analyze_page(page_idx, fast=True)
                res_dict["textObjects"] = [obj.to_dict() for obj in page_objects]
            except Exception:
                pass
            try:
                if os.path.getsize(current_path) <= 12 * 1024 * 1024:
                    with open(current_path, "rb") as pdf_f:
                        res_dict["pdfBase64"] = base64.b64encode(pdf_f.read()).decode("ascii")
            except Exception:
                pass

        return res_dict

    def apply_batch_edits(self, session_id: str, edits: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Apply multiple approved text edits sequentially as a single undoable snapshot."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        work_path = os.path.join(session_folder, f"batch_work_{uuid.uuid4().hex}.pdf")
        next_path = os.path.join(session_folder, f"batch_next_{uuid.uuid4().hex}.pdf")
        shutil.copy2(current_path, work_path)

        from core.models.text_object import BoundingBox

        applied_count = 0
        errors: List[Dict[str, Any]] = []

        try:
            for item in edits:
                orig_text = item.get("originalText", "")
                new_text = item.get("newText", "")
                if not orig_text or orig_text == new_text:
                    continue

                bbox_data = item.get("boundingBox")
                bbox_obj = None
                if isinstance(bbox_data, dict):
                    bbox_obj = BoundingBox(
                        x=float(bbox_data.get("x", 0.0)),
                        y=float(bbox_data.get("y", 0.0)),
                        width=float(bbox_data.get("width", 0.0)),
                        height=float(bbox_data.get("height", 0.0)),
                    )

                origin_data = item.get("origin")
                orig_tuple = (
                    (float(origin_data[0]), float(origin_data[1]))
                    if isinstance(origin_data, (list, tuple)) and len(origin_data) == 2
                    else None
                )

                result = self.engine.modify_text(
                    input_pdf_path=work_path,
                    output_pdf_path=next_path,
                    search_text=orig_text,
                    replacement_text=new_text,
                    page_number=int(item.get("page", 1)),
                    target_text_id=item.get("targetTextId"),
                    bounding_box=bbox_obj,
                    origin=orig_tuple,
                )

                if result.success and os.path.exists(next_path):
                    shutil.move(next_path, work_path)
                    applied_count += 1
                else:
                    if os.path.exists(next_path):
                        try:
                            os.remove(next_path)
                        except OSError:
                            pass
                    errors.append({
                        "page": int(item.get("page", 1)),
                        "originalText": orig_text,
                        "error": result.error or "Failed to apply edit",
                    })

            if applied_count > 0:
                self._push_undo_snapshot(session_id, current_path)
                shutil.move(work_path, current_path)

            return {
                "success": applied_count > 0,
                "appliedCount": applied_count,
                "failedCount": len(errors),
                "errors": errors,
            }
        finally:
            for temp_file in (work_path, next_path):
                if os.path.exists(temp_file):
                    try:
                        os.remove(temp_file)
                    except OSError:
                        pass

    def undo_edit(self, session_id: str) -> bool:
        """Revert the most recent edit for a session."""
        if not hasattr(self, "undo_stacks"):
            self.undo_stacks = {}
        if not hasattr(self, "redo_stacks"):
            self.redo_stacks = {}

        stack = self.undo_stacks.get(session_id, [])
        if not stack:
            return False

        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)

        # Save current state to redo stack
        redo_stack = self.redo_stacks.setdefault(session_id, [])
        redo_backup_name = f"backup_redo_{len(redo_stack)}.pdf"
        redo_backup_path = os.path.join(session_folder, redo_backup_name)
        shutil.copy2(current_path, redo_backup_path)
        redo_stack.append(redo_backup_path)

        # Restore from undo stack
        last_undo = stack.pop()
        if os.path.exists(last_undo):
            shutil.copy2(last_undo, current_path)
            try:
                os.remove(last_undo)
            except OSError:
                pass
            self._refresh_session_meta(session_id)
            return True
        return False

    def redo_edit(self, session_id: str) -> bool:
        """Re-apply the most recently undone edit for a session."""
        if not hasattr(self, "undo_stacks"):
            self.undo_stacks = {}
        if not hasattr(self, "redo_stacks"):
            self.redo_stacks = {}

        redo_stack = self.redo_stacks.get(session_id, [])
        if not redo_stack:
            return False

        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)

        # Save current state back to undo stack
        undo_stack = self.undo_stacks.setdefault(session_id, [])
        undo_backup_name = f"backup_undo_{len(undo_stack)}.pdf"
        undo_backup_path = os.path.join(session_folder, undo_backup_name)
        shutil.copy2(current_path, undo_backup_path)
        undo_stack.append(undo_backup_path)

        # Restore from redo stack
        last_redo = redo_stack.pop()
        if os.path.exists(last_redo):
            shutil.copy2(last_redo, current_path)
            try:
                os.remove(last_redo)
            except OSError:
                pass
            self._refresh_session_meta(session_id)
            return True
        return False

    def rotate_page(self, session_id: str, page_number: int, angle: int = 90) -> Dict[str, Any]:
        """Rotate a page clockwise by angle (typically 90, 180, 270)."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        doc = fitz.open(current_path)
        page_idx = page_number - 1
        if 0 <= page_idx < len(doc):
            page = doc[page_idx]
            page.set_rotation((page.rotation + angle) % 360)
            doc.save(temp_output_path)
            doc.close()

            self._push_undo(session_id, current_path, temp_output_path)
            meta = self._refresh_session_meta(session_id)
            analysis = self.analyze_session_page(session_id, page_number)
            return {
                "success": True,
                "session": meta,
                "textObjects": analysis.get("textObjects", []),
                "imageObjects": analysis.get("imageObjects", [])
            }
        else:
            doc.close()
            return {"success": False, "error": f"Invalid page number: {page_number}"}

    def delete_page(self, session_id: str, page_number: int) -> Dict[str, Any]:
        """Delete a page from the document (prevents deleting the only page)."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        doc = fitz.open(current_path)
        if len(doc) <= 1:
            doc.close()
            return {"success": False, "error": "Cannot delete the only page in the document."}

        page_idx = page_number - 1
        if 0 <= page_idx < len(doc):
            doc.delete_page(page_idx)
            doc.save(temp_output_path)
            doc.close()

            self._push_undo(session_id, current_path, temp_output_path)
            meta = self._refresh_session_meta(session_id)
            new_page = min(page_number, meta["pageCount"])
            analysis = self.analyze_session_page(session_id, new_page)
            return {
                "success": True,
                "session": meta,
                "newPage": new_page,
                "textObjects": analysis.get("textObjects", []),
                "imageObjects": analysis.get("imageObjects", [])
            }
        else:
            doc.close()
            return {"success": False, "error": f"Invalid page number: {page_number}"}

    def redact_area(
        self,
        session_id: str,
        page_number: int,
        bounding_box: Dict[str, Any],
        fill_color: Optional[str] = "#000000"
    ) -> Dict[str, Any]:
        """True stream redaction: removes underlying vector text and covers with fill_color."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        rgb = (0.0, 0.0, 0.0)
        if fill_color:
            c = fill_color.lstrip("#")
            if len(c) == 6:
                try:
                    rgb = (
                        int(c[0:2], 16) / 255.0,
                        int(c[2:4], 16) / 255.0,
                        int(c[4:6], 16) / 255.0
                    )
                except ValueError:
                    pass

        doc = fitz.open(current_path)
        page_idx = page_number - 1
        if 0 <= page_idx < len(doc):
            page = doc[page_idx]
            x = float(bounding_box.get("x", 0.0))
            y = float(bounding_box.get("y", 0.0))
            w = float(bounding_box.get("width", 0.0))
            h = float(bounding_box.get("height", 0.0))
            rect = fitz.Rect(x, y, x + w, y + h)

            # PyMuPDF permanent stream scrubbing
            page.add_redact_annot(rect, fill=rgb)
            page.apply_redactions()

            doc.save(temp_output_path)
            doc.close()

            self._push_undo(session_id, current_path, temp_output_path)
            analysis = self.analyze_session_page(session_id, page_number)
            return {
                "success": True,
                "textObjects": analysis.get("textObjects", []),
                "imageObjects": analysis.get("imageObjects", [])
            }
        else:
            doc.close()
            return {"success": False, "error": f"Invalid page number: {page_number}"}

    def insert_text(
        self,
        session_id: str,
        page_number: int,
        text: str,
        x: float,
        y: float,
        font_size: float = 14.0,
        font_weight: str = "normal",
        font_family: str = "Helvetica",
        color: Optional[str] = None,
        underlined: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Insert brand-new text directly into the page at (x, y)."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        # Parse color
        rgb = (0.0, 0.0, 0.0)
        if color:
            c = color.lstrip("#")
            if len(c) == 6:
                try:
                    rgb = (
                        int(c[0:2], 16) / 255.0,
                        int(c[2:4], 16) / 255.0,
                        int(c[4:6], 16) / 255.0
                    )
                except ValueError:
                    pass

        # Pick font with Unicode support
        f_fam = font_family.lower()
        is_bold = (font_weight == "bold")

        doc = fitz.open(current_path)
        page_idx = page_number - 1
        if 0 <= page_idx < len(doc):
            page = doc[page_idx]

            # Resolve TrueType font if available (essential for ₹ and full Unicode coverage)
            bundled_font_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", "core", "fonts", "assets"))
            fonts_dirs = [
                bundled_font_dir,
                os.environ.get('WINDIR', 'C:\\Windows') + '\\Fonts',
                '/usr/share/fonts/truetype',
                '/usr/share/fonts/truetype/liberation',
                '/usr/share/fonts/truetype/dejavu',
                '/usr/share/fonts',
            ]
            f_cand = 'arialbd.ttf' if is_bold else 'arial.ttf'
            if "times" in f_fam or "serif" in f_fam:
                f_cand = 'timesbd.ttf' if is_bold else 'times.ttf'
            elif "courier" in f_fam or "mono" in f_fam:
                f_cand = 'courbd.ttf' if is_bold else 'cour.ttf'

            matched_file = None
            for d in fonts_dirs:
                if os.path.exists(d):
                    p = os.path.join(d, f_cand)
                    if os.path.exists(p):
                        matched_file = p
                        break

            fname = "helv"
            if matched_file:
                font_alias = f"F_INS_{abs(hash(matched_file)) % 10000}"
                try:
                    is_simple = all(ord(c) < 256 for c in text)
                    page.insert_font(fontfile=matched_file, fontname=font_alias, set_simple=is_simple)
                    fname = font_alias
                except Exception:
                    matched_file = None

            if not matched_file:
                if "times" in f_fam or "serif" in f_fam:
                    fname = "tibo" if is_bold else "tiro"
                elif "courier" in f_fam or "mono" in f_fam:
                    fname = "cobo" if is_bold else "cour"
                else:
                    fname = "hebo" if is_bold else "helv"

            # Support multi-line insertion and word-wrap to stay within the PDF right margin
            font_obj_for_measure = None
            if matched_file:
                try:
                    font_obj_for_measure = fitz.Font(fontfile=matched_file)
                except Exception:
                    font_obj_for_measure = None

            def _measure_insert_w(sample: str) -> float:
                if not sample:
                    return 0.0
                try:
                    if font_obj_for_measure is not None:
                        return float(getattr(font_obj_for_measure, "text_length")(sample, fontsize=font_size))
                    return float(fitz.get_text_length(sample, fontname=fname, fontsize=font_size))
                except Exception:
                    return font_size * len(sample) * 0.55

            max_line_width = max(float(page.rect.width) - x - 24.0, 60.0)
            wrapped_lines: List[str] = []
            for raw_line in text.split("\n"):
                if not raw_line.strip():
                    wrapped_lines.append("")
                    continue
                if _measure_insert_w(raw_line) <= max_line_width:
                    wrapped_lines.append(raw_line)
                    continue
                words = raw_line.split(" ")
                curr = ""
                for word in words:
                    candidate = f"{curr} {word}".strip() if curr else word
                    if not curr or _measure_insert_w(candidate) <= max_line_width:
                        curr = candidate
                    else:
                        wrapped_lines.append(curr)
                        curr = word
                if curr:
                    wrapped_lines.append(curr)

            line_height = font_size * 1.25
            for i, line_text in enumerate(wrapped_lines):
                line_baseline = y + (font_size * 0.85) + (i * line_height)
                if line_text:
                    page.insert_text(
                        fitz.Point(x, line_baseline),
                        line_text,
                        fontsize=font_size,
                        fontname=fname,
                        color=rgb
                    )

                    # Draw underline if requested
                    if underlined:
                        text_w = _measure_insert_w(line_text)
                        page.draw_line(
                            fitz.Point(x, line_baseline + 1.2),
                            fitz.Point(x + text_w, line_baseline + 1.2),
                            color=rgb,
                            width=0.75
                        )

            doc.save(temp_output_path, garbage=3, deflate=True)
            doc.close()

            # Manage undo stack
            if not hasattr(self, "undo_stacks"):
                self.undo_stacks = {}
            if not hasattr(self, "redo_stacks"):
                self.redo_stacks = {}
            self.undo_stacks.setdefault(session_id, [])
            self.redo_stacks[session_id] = []

            backup_name = f"backup_undo_{len(self.undo_stacks[session_id])}.pdf"
            backup_path = os.path.join(session_folder, backup_name)
            shutil.copy2(current_path, backup_path)
            self.undo_stacks[session_id].append(backup_path)

            shutil.move(temp_output_path, current_path)

            text_objects = []
            try:
                analyzer = PDFAnalyzer(current_path)
                page_idx = page_number - 1
                page_objects = analyzer.analyze_page(page_idx, fast=True)
                text_objects = [obj.to_dict() for obj in page_objects]
            except Exception:
                pass

            resp: Dict[str, Any] = {
                "success": True,
                "textObjects": text_objects,
            }
            try:
                if os.path.getsize(current_path) <= 12 * 1024 * 1024:
                    with open(current_path, "rb") as pdf_f:
                        resp["pdfBase64"] = base64.b64encode(pdf_f.read()).decode("ascii")
            except Exception:
                pass
            return resp
        else:
            doc.close()
            return {"success": False, "error": f"Invalid page number: {page_number}"}

    def delete_image(
        self,
        session_id: str,
        page_number: int,
        bounding_box: Dict[str, float]
    ) -> Dict[str, Any]:
        """Delete/redact an image at bounding_box from the page."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        doc = fitz.open(current_path)
        page_idx = page_number - 1
        if 0 <= page_idx < len(doc):
            page = doc[page_idx]
            bx = bounding_box.get("x", 0.0)
            by = bounding_box.get("y", 0.0)
            bw = bounding_box.get("width", 0.0)
            bh = bounding_box.get("height", 0.0)
            rect = fitz.Rect(bx - 0.5, by - 0.2, bx + bw + 0.5, by + bh + 0.2)

            # Clamp vertical bounds to protect adjacent lines in multi-line paragraphs
            def_font_size = bh * 0.75
            baseline_y = by + (bh * 0.82)
            all_page_lines = []
            text_dict = page.get_text("dict")
            blocks = text_dict.get("blocks", []) if isinstance(text_dict, dict) else []
            for b in blocks:
                if b.get("type") == 0:
                    for l in b.get("lines", []):
                        spans = l.get("spans", [])
                        if spans:
                            l_bbox = fitz.Rect(l.get("bbox", spans[0]["bbox"]))
                            l_origin_y = spans[0]["origin"][1]
                            if (l_bbox.x0 < rect.x1) and (l_bbox.x1 > rect.x0):
                                all_page_lines.append((l_bbox, l_origin_y, spans[0].get("size", def_font_size)))

            b_above = None
            sz_above = def_font_size
            b_below = None
            sz_below = def_font_size

            for l_bbox, l_origin_y, l_size in all_page_lines:
                if l_origin_y < baseline_y - 2.0:
                    if b_above is None or l_origin_y > b_above:
                        b_above = l_origin_y
                        sz_above = l_size
                elif l_origin_y > baseline_y + 2.0:
                    if b_below is None or l_origin_y < b_below:
                        b_below = l_origin_y
                        sz_below = l_size

            if b_above is not None and (baseline_y - b_above <= def_font_size * 2.5):
                safe_y0 = max(rect.y0, b_above + (0.32 * sz_above))
            else:
                safe_y0 = rect.y0 - 0.2

            if b_below is not None and (b_below - baseline_y <= def_font_size * 2.5):
                safe_y1 = min(rect.y1, b_below - (1.08 * sz_below))
            else:
                safe_y1 = rect.y1 + 0.2

            if safe_y0 < safe_y1:
                rect = fitz.Rect(rect.x0, safe_y0, rect.x1, safe_y1)

            # Detect background color behind rect
            bg_color = (1.0, 1.0, 1.0)
            all_drawings = page.get_drawings()
            for d in all_drawings:
                f = d.get("fill")
                if f and fitz.Rect(d["rect"]).contains(fitz.Point(rect.x0 + 1.0, rect.y0 + 1.0)):
                    bg_color = tuple(float(c) for c in f[:3])
                    break

            lines_to_restore = []
            for d in all_drawings:
                dr = fitz.Rect(d.get("rect"))
                if dr and (dr.height <= 3.5 or dr.width <= 3.5):
                    if dr.intersects(rect):
                        lines_to_restore.append(d)

            page.add_redact_annot(rect, fill=bg_color)
            page.apply_redactions(images=_PDF_REDACT_IMAGE_REMOVE, graphics=0)
            page.draw_rect(rect, color=None, fill=bg_color, width=0)

            for d in lines_to_restore:
                c = d.get("color") or (0, 0, 0)
                w = d.get("width") or 1.0
                dsh = d.get("dashes")
                items = d.get("items", [])
                if items:
                    for item in items:
                        if item[0] == 'l':
                            page.draw_line(item[1], item[2], color=c, width=w, dashes=dsh)
                        elif item[0] == 're':
                            page.draw_rect(item[1], color=c, fill=d.get("fill"), width=w, dashes=dsh)
                else:
                    dr = fitz.Rect(d["rect"])
                    if dr.height <= 2.0:
                        page.draw_line(fitz.Point(dr.x0, (dr.y0 + dr.y1) / 2.0), fitz.Point(dr.x1, (dr.y0 + dr.y1) / 2.0), color=c, width=w, dashes=dsh)
                    elif dr.width <= 2.0:
                        page.draw_line(fitz.Point((dr.x0 + dr.x1) / 2.0, dr.y0), fitz.Point((dr.x0 + dr.x1) / 2.0, dr.y1), color=c, width=w, dashes=dsh)

            doc.save(temp_output_path, deflate=True)
            doc.close()

            # Manage undo stack
            if not hasattr(self, "undo_stacks"):
                self.undo_stacks = {}
            if not hasattr(self, "redo_stacks"):
                self.redo_stacks = {}
            self.undo_stacks.setdefault(session_id, [])
            self.redo_stacks[session_id] = []

            backup_name = f"backup_undo_{len(self.undo_stacks[session_id])}.pdf"
            backup_path = os.path.join(session_folder, backup_name)
            shutil.copy2(current_path, backup_path)
            self.undo_stacks[session_id].append(backup_path)

            shutil.move(temp_output_path, current_path)

            analysis = self.analyze_session_page(session_id, page_number)
            resp = {
                "success": True,
                "textObjects": analysis.get("textObjects", []),
                "imageObjects": analysis.get("imageObjects", [])
            }
            try:
                if os.path.getsize(current_path) <= 12 * 1024 * 1024:
                    with open(current_path, "rb") as pdf_f:
                        resp["pdfBase64"] = base64.b64encode(pdf_f.read()).decode("ascii")
            except Exception:
                pass
            return resp
        else:
            doc.close()
            return {"success": False, "error": f"Invalid page number: {page_number}"}

    def replace_image(
        self,
        session_id: str,
        page_number: int,
        bounding_box: Dict[str, float],
        image_bytes: bytes
    ) -> Dict[str, Any]:
        """Replace an image at bounding_box with new image content."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        doc = fitz.open(current_path)
        page_idx = page_number - 1
        if 0 <= page_idx < len(doc):
            page = doc[page_idx]
            bx = bounding_box.get("x", 0.0)
            by = bounding_box.get("y", 0.0)
            bw = bounding_box.get("width", 0.0)
            bh = bounding_box.get("height", 0.0)
            rect = fitz.Rect(bx, by, bx + bw, by + bh)

            self._remove_image_preserving_content(page, rect)
            safe_bytes = self._normalize_image_bytes(image_bytes)
            page.wrap_contents()
            page.insert_image(rect, stream=safe_bytes, keep_proportion=True)
            return self._commit_image_doc(doc, session_id, page_number, current_path, temp_output_path, session_folder)
        else:
            doc.close()
            return {"success": False, "error": f"Invalid page number: {page_number}"}

    @staticmethod
    def _normalize_image_bytes(image_bytes: bytes) -> bytes:
        """Normalize uploaded image bytes (including WebP, EXIF-rotated JPEG, CMYK, 1-bit) into fast PyMuPDF-safe PNG/JPEG."""
        import io
        from PIL import Image as PILImage, ImageOps

        with PILImage.open(io.BytesIO(image_bytes)) as raw_im:
            exif_orient = raw_im.getexif().get(274, 1) if hasattr(raw_im, "getexif") else 1
            im = ImageOps.exif_transpose(raw_im)
            fmt = (raw_im.format or "").upper()
            if fmt in ("PNG", "JPEG") and exif_orient in (None, 1) and im.mode in ("RGB", "RGBA", "L", "LA", "P"):
                # Still re-encode huge opaque PNGs (>1.5MB) to compact JPEG so pdfBase64 stays fast
                if not (fmt == "PNG" and len(image_bytes) > 1_500_000 and im.mode in ("RGB", "L")):
                    return image_bytes

            has_alpha = im.mode in ("PA", "LA", "RGBA") or "transparency" in im.info
            if has_alpha:
                rgba = im.convert("RGBA") if im.mode != "RGBA" else im
                extrema = rgba.getextrema()
                # If alpha channel is completely opaque, drop alpha to allow compact JPEG/RGB
                if extrema and len(extrema) == 4 and extrema[3][0] == 255:
                    im = rgba.convert("RGB")
                    has_alpha = False
                else:
                    im = rgba
            elif im.mode not in ("RGB", "L"):
                im = im.convert("RGB")

            out = io.BytesIO()
            if not has_alpha and (im.width * im.height > 600_000):
                if im.mode != "RGB":
                    im = im.convert("RGB")
                im.save(out, format="JPEG", quality=92, optimize=True)
            else:
                if im.mode == "1":
                    im = im.convert("L")
                im.save(out, format="PNG")
            return out.getvalue()

    @staticmethod
    def _remove_image_preserving_content(page: fitz.Page, rect: fitz.Rect) -> None:
        """Remove image objects intersecting rect without erasing overlapping text or vector graphics."""
        # PyMuPDF expects False at runtime to skip drawing an opaque redaction fill
        no_fill: Any = False
        page.add_redact_annot(rect, fill=no_fill)
        try:
            page.apply_redactions(
                images=_PDF_REDACT_IMAGE_REMOVE,
                graphics=getattr(fitz, "PDF_REDACT_LINE_ART_NONE", 0),
                text=getattr(fitz, "PDF_REDACT_TEXT_NONE", 0),
            )
        except TypeError:
            page.apply_redactions(images=_PDF_REDACT_IMAGE_REMOVE, graphics=0)

    @staticmethod
    def _extract_page_image_png(
        doc: fitz.Document,
        page: fitz.Page,
        target_xref: Optional[int],
        orig_rect: Optional[fitz.Rect] = None,
    ) -> bytes:
        """Extract an embedded image at native resolution with soft-mask transparency and display rotation."""
        import io
        from PIL import Image as PILImage

        transform = None
        if target_xref and int(target_xref) > 0:
            for info in page.get_image_info(xrefs=True):
                if info.get("xref") != int(target_xref):
                    continue
                if orig_rect is not None and info.get("bbox"):
                    ir = fitz.Rect(info["bbox"])
                    if not (ir.intersects(orig_rect) or (abs(ir.x0 - orig_rect.x0) < 5 and abs(ir.y0 - orig_rect.y0) < 5)):
                        continue
                transform = info.get("transform")
                break

            try:
                ext_info = doc.extract_image(int(target_xref)) or {}
                smask = ext_info.get("smask") or 0
                pix = fitz.Pixmap(doc, int(target_xref))
                if pix.n - pix.alpha > 3:
                    pix = fitz.Pixmap(fitz.csRGB, pix)
                if smask:
                    mask = fitz.Pixmap(doc, int(smask))
                    if pix.colorspace != fitz.csRGB:
                        pix = fitz.Pixmap(fitz.csRGB, pix)
                    if pix.alpha:
                        pix = fitz.Pixmap(pix, 0)
                    if mask.width == pix.width and mask.height == pix.height:
                        pix = fitz.Pixmap(pix, mask)
                png_bytes = pix.tobytes("png")
                if transform and len(transform) >= 4:
                    a, b, c, d = transform[:4]
                    rot_deg = 0
                    if abs(a) < 1e-3 and abs(d) < 1e-3:
                        if b < 0 and c > 0:
                            rot_deg = 90
                        elif b > 0 and c < 0:
                            rot_deg = 270
                    elif a < 0 and d < 0:
                        rot_deg = 180
                    if rot_deg:
                        with PILImage.open(io.BytesIO(png_bytes)) as im:
                            buf = io.BytesIO()
                            im.rotate(rot_deg, expand=True).save(buf, format="PNG")
                            png_bytes = buf.getvalue()
                return png_bytes
            except Exception as e:
                print(f"Error extracting image xref {target_xref}: {e}")

        if orig_rect is not None and not orig_rect.is_empty:
            pix = page.get_pixmap(clip=orig_rect, dpi=200, alpha=True)
            return pix.tobytes("png")
        raise ValueError("Unable to extract image pixels from page")

    def _commit_image_doc(
        self,
        doc: fitz.Document,
        session_id: str,
        page_number: int,
        current_path: str,
        temp_output_path: str,
        session_folder: str,
        include_text: bool = True,
    ) -> Dict[str, Any]:
        """Save edited PDF, push undo snapshot, re-analyze page, and embed pdfBase64."""
        pdf_bytes = doc.tobytes(deflate=True)
        doc.close()
        with open(temp_output_path, "wb") as out_f:
            out_f.write(pdf_bytes)

        if not hasattr(self, "undo_stacks"):
            self.undo_stacks = {}
        if not hasattr(self, "redo_stacks"):
            self.redo_stacks = {}
        self.undo_stacks.setdefault(session_id, [])
        self.redo_stacks[session_id] = []

        backup_name = f"backup_undo_{len(self.undo_stacks[session_id])}.pdf"
        backup_path = os.path.join(session_folder, backup_name)
        shutil.copy2(current_path, backup_path)
        self.undo_stacks[session_id].append(backup_path)

        shutil.move(temp_output_path, current_path)

        if include_text:
            analysis = self.analyze_session_page(session_id, page_number)
            resp: Dict[str, Any] = {
                "success": True,
                "textObjects": analysis.get("textObjects", []),
                "imageObjects": analysis.get("imageObjects", []),
            }
        else:
            from core.pdf.analyzer import PDFAnalyzer
            img_objs = PDFAnalyzer(current_path).extract_images(page_number - 1)
            for im in img_objs:
                im["pageNumber"] = page_number
            resp = {
                "success": True,
                "imageObjects": img_objs,
            }

        if len(pdf_bytes) <= 12 * 1024 * 1024:
            resp["pdfBase64"] = base64.b64encode(pdf_bytes).decode("ascii")
        return resp

    def get_embedded_image(
        self,
        session_id: str,
        page_number: int,
        xref: int,
        bounding_box: Optional[Dict[str, float]] = None,
    ) -> bytes:
        """Extract a high-resolution PNG for an image object on a session page."""
        current_path = self.get_session_file_path(session_id)
        doc = fitz.open(current_path)
        try:
            page_idx = page_number - 1
            if not (0 <= page_idx < len(doc)):
                raise ValueError(f"Invalid page number: {page_number}")
            page = doc[page_idx]
            rect = None
            if bounding_box:
                rect = fitz.Rect(
                    bounding_box.get("x", 0.0),
                    bounding_box.get("y", 0.0),
                    bounding_box.get("x", 0.0) + bounding_box.get("width", 0.0),
                    bounding_box.get("y", 0.0) + bounding_box.get("height", 0.0),
                )
            return self._extract_page_image_png(doc, page, xref, rect)
        finally:
            doc.close()

    def insert_image(
        self,
        session_id: str,
        page_number: int,
        bounding_box: Dict[str, float],
        image_bytes: bytes,
    ) -> Dict[str, Any]:
        """Insert a new uploaded image onto a PDF page at the requested bounding box."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        doc = fitz.open(current_path)
        try:
            page_idx = page_number - 1
            if not (0 <= page_idx < len(doc)):
                doc.close()
                return {"success": False, "error": f"Invalid page number: {page_number}"}

            page = doc[page_idx]
            nx = float(bounding_box.get("x", 72.0))
            ny = float(bounding_box.get("y", 72.0))
            nw = max(4.0, float(bounding_box.get("width", 120.0)))
            nh = max(4.0, float(bounding_box.get("height", 120.0)))
            rect = fitz.Rect(nx, ny, nx + nw, ny + nh) & page.rect
            if rect.is_empty or rect.width < 2.0 or rect.height < 2.0:
                doc.close()
                return {"success": False, "error": "Image placement box is outside page bounds"}

            safe_bytes = self._normalize_image_bytes(image_bytes)
            page.wrap_contents()
            page.insert_image(rect, stream=safe_bytes, keep_proportion=True)
            return self._commit_image_doc(
                doc, session_id, page_number, current_path, temp_output_path, session_folder, include_text=False
            )
        except Exception as exc:
            try:
                doc.close()
            except Exception:
                pass
            try:
                if os.path.exists(temp_output_path):
                    os.remove(temp_output_path)
            except Exception:
                pass
            raise exc

    def adjust_image(
        self,
        session_id: str,
        page_number: int,
        original_bounding_box: Dict[str, float],
        new_bounding_box: Dict[str, float],
        image_bytes: Optional[bytes] = None,
        crop_box: Optional[Dict[str, float]] = None
    ) -> Dict[str, Any]:
        """Drag, resize, crop, or replace an image/logo on a page."""
        current_path = self.get_session_file_path(session_id)
        session_folder = os.path.dirname(current_path)
        temp_output_path = os.path.join(session_folder, "next.pdf")

        doc = fitz.open(current_path)
        try:
            page_idx = page_number - 1
            if 0 <= page_idx < len(doc):
                page = doc[page_idx]
                ox = original_bounding_box.get("x", 0.0)
                oy = original_bounding_box.get("y", 0.0)
                ow = original_bounding_box.get("width", 0.0)
                oh = original_bounding_box.get("height", 0.0)
                orig_rect = fitz.Rect(ox, oy, ox + ow, oy + oh)

                extracted_from_page = False
                if not image_bytes:
                    extracted_from_page = True
                    target_xref = None
                    for info in page.get_image_info(xrefs=True):
                        ibbox = info.get("bbox")
                        if ibbox:
                            ir = fitz.Rect(ibbox)
                            if ir.intersects(orig_rect) or (abs(ir.x0 - orig_rect.x0) < 5 and abs(ir.y0 - orig_rect.y0) < 5):
                                target_xref = info.get("xref")
                                break
                    image_bytes = self._extract_page_image_png(doc, page, target_xref, orig_rect)
                else:
                    image_bytes = self._normalize_image_bytes(image_bytes)

                # Optional crop handling via PIL when crop_box applies to page-extracted image
                if crop_box and image_bytes and extracted_from_page:
                    try:
                        import io
                        from PIL import Image as PILImage
                        im = PILImage.open(io.BytesIO(image_bytes))
                        im_w, im_h = im.size
                        cx = float(crop_box.get("x", 0.0))
                        cy = float(crop_box.get("y", 0.0))
                        cw = float(crop_box.get("width", 1.0))
                        ch = float(crop_box.get("height", 1.0))
                        unit = crop_box.get("unit")

                        is_norm = unit == "normalized" or (
                            unit not in ("percent", "px")
                            and 0.0 <= cx <= 1.0
                            and 0.0 <= cy <= 1.0
                            and 0.0 < cw <= 1.0
                            and 0.0 < ch <= 1.0
                        )
                        is_percent = unit == "percent" or (
                            not is_norm
                            and unit != "px"
                            and 0.0 <= cx
                            and 0.0 <= cy
                            and cx + cw <= 100.01
                            and cy + ch <= 100.01
                        )

                        if is_norm:
                            left = max(0, int(round(cx * im_w)))
                            top = max(0, int(round(cy * im_h)))
                            right = min(im_w, int(round((cx + cw) * im_w)))
                            bottom = min(im_h, int(round((cy + ch) * im_h)))
                        elif is_percent:
                            left = max(0, int(round((cx / 100.0) * im_w)))
                            top = max(0, int(round((cy / 100.0) * im_h)))
                            right = min(im_w, int(round(((cx + cw) / 100.0) * im_w)))
                            bottom = min(im_h, int(round(((cy + ch) / 100.0) * im_h)))
                        else:
                            left = max(0, int(round(cx)))
                            top = max(0, int(round(cy)))
                            right = min(im_w, int(round(cx + cw)))
                            bottom = min(im_h, int(round(cy + ch)))

                        if right > left and bottom > top:
                            cropped = im.crop((left, top, right, bottom))
                            buf = io.BytesIO()
                            cropped.save(buf, format="PNG")
                            image_bytes = buf.getvalue()
                    except Exception as crop_err:
                        print(f"Crop processing skipped: {crop_err}")

                self._remove_image_preserving_content(page, orig_rect)

                nx = new_bounding_box.get("x", ox)
                ny = new_bounding_box.get("y", oy)
                nw = new_bounding_box.get("width", ow)
                nh = new_bounding_box.get("height", oh)
                new_rect = fitz.Rect(nx, ny, nx + nw, ny + nh)

                page.wrap_contents()
                page.insert_image(new_rect, stream=image_bytes, keep_proportion=True)
                return self._commit_image_doc(doc, session_id, page_number, current_path, temp_output_path, session_folder)
            else:
                doc.close()
                return {"success": False, "error": f"Invalid page number: {page_number}"}
        except Exception as exc:
            try:
                doc.close()
            except Exception:
                pass
            # Clean up partial temp file if it exists
            try:
                if os.path.exists(temp_output_path):
                    os.remove(temp_output_path)
            except Exception:
                pass
            raise exc

"""PDF Service managing file sessions, analysis, and modifications."""
import base64
import os
import uuid
import shutil
import json
from typing import Dict, Any, Optional, List
import fitz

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
            # Backup current state for undo before overwriting
            if not hasattr(self, "undo_stacks"):
                self.undo_stacks = {}
            if not hasattr(self, "redo_stacks"):
                self.redo_stacks = {}
            if session_id not in self.undo_stacks:
                self.undo_stacks[session_id] = []
            if session_id not in self.redo_stacks:
                self.redo_stacks[session_id] = []

            # Clear redo stack on new edit
            for f in self.redo_stacks[session_id]:
                try:
                    if os.path.exists(f):
                        os.remove(f)
                except OSError:
                    pass
            self.redo_stacks[session_id].clear()

            backup_name = f"backup_undo_{len(self.undo_stacks[session_id])}.pdf"
            backup_path = os.path.join(session_folder, backup_name)
            shutil.copy2(current_path, backup_path)
            self.undo_stacks[session_id].append(backup_path)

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

            # Support multi-line insertion with exact line height
            lines = text.split("\n")
            line_height = font_size * 1.25
            for i, line_text in enumerate(lines):
                line_baseline = y + (font_size * 0.85) + (i * line_height)
                page.insert_text(
                    fitz.Point(x, line_baseline),
                    line_text,
                    fontsize=font_size,
                    fontname=fname,
                    color=rgb
                )

                # Draw underline if requested
                if underlined:
                    try:
                        text_w = fitz.get_text_length(line_text, fontname=fname, fontsize=font_size)
                    except Exception:
                        text_w = font_size * len(line_text) * 0.55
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

            resp = {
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
            for b in page.get_text("dict").get("blocks", []):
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
            page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_REMOVE, graphics=0)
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
        page.add_redact_annot(rect, fill=False)
        try:
            page.apply_redactions(
                images=fitz.PDF_REDACT_IMAGE_REMOVE,
                graphics=fitz.PDF_REDACT_LINE_ART_NONE,
                text=fitz.PDF_REDACT_TEXT_NONE,
            )
        except TypeError:
            page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_REMOVE, graphics=0)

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

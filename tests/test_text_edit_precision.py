import fitz
from core.pdf.analyzer import PDFAnalyzer
from core.modification.engine import PDFModificationEngine
from backend.app.services.pdf_service import PDFService


def test_short_text_near_margin_preserves_font_size(tmp_path):
    """Short labels/page numbers near the margin must not shrink unexpectedly."""
    pdf_path = str(tmp_path / "margin_short.pdf")
    out_path = str(tmp_path / "margin_short_out.pdf")

    doc = fitz.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text(fitz.Point(565, 740), "1", fontsize=12, fontname="tiro")
    doc.save(pdf_path)
    doc.close()

    analyzer = PDFAnalyzer(pdf_path)
    target = analyzer.analyze_page(0)[0]

    engine = PDFModificationEngine()
    res = engine.modify_text(
        input_pdf_path=pdf_path,
        output_pdf_path=out_path,
        search_text=target.text,
        replacement_text="12",
        page_number=1,
        target_text_id=target.id,
        bounding_box=target.bounding_box,
        origin=target.origin,
    )
    assert res.success is True

    after = PDFAnalyzer(out_path).analyze_page(0)
    edited = next(o for o in after if "12" in o.text)
    assert edited.font.size == 12.0


def test_double_underscore_identifier_not_stripped(tmp_path):
    """Normal text containing '__' (e.g. __init__) must not be treated as a signature blank."""
    pdf_path = str(tmp_path / "dunder.pdf")
    out_path = str(tmp_path / "dunder_out.pdf")

    doc = fitz.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text(fitz.Point(72, 120), "def __init__ method", fontsize=11, fontname="helv")
    doc.save(pdf_path)
    doc.close()

    target = PDFAnalyzer(pdf_path).analyze_page(0)[0]
    engine = PDFModificationEngine()
    res = engine.modify_text(
        input_pdf_path=pdf_path,
        output_pdf_path=out_path,
        search_text=target.text,
        replacement_text="def __repr__ method",
        page_number=1,
        target_text_id=target.id,
        bounding_box=target.bounding_box,
        origin=target.origin,
    )
    assert res.success is True

    after = PDFAnalyzer(out_path).analyze_page(0)
    assert any("__repr__" in o.text for o in after)


def test_apply_edit_and_insert_return_pdf_base64(tmp_path):
    """PDFService edit and insert should return pdfBase64 to avoid a second download roundtrip."""
    pdf_path = str(tmp_path / "src.pdf")
    doc = fitz.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text(fitz.Point(72, 100), "Original Header", fontsize=14, fontname="helv")
    doc.save(pdf_path)
    doc.close()

    svc = PDFService(storage_dir=str(tmp_path / "sessions"))
    with open(pdf_path, "rb") as f:
        sess = svc.create_session("src.pdf", f.read())

    an = svc.analyze_session_page(sess["sessionId"], 1)
    t = an["textObjects"][0]

    edit_res = svc.apply_edit(
        session_id=sess["sessionId"],
        page_number=1,
        search_text=t["text"],
        replace_text="Updated Header",
        target_text_id=t["id"],
        bounding_box=t["boundingBox"],
        origin=t["origin"],
    )
    assert edit_res["success"] is True
    assert isinstance(edit_res.get("pdfBase64"), str) and len(edit_res["pdfBase64"]) > 100

    ins_res = svc.insert_text(
        session_id=sess["sessionId"],
        page_number=1,
        text="Added Note",
        x=72,
        y=160,
        font_size=12,
    )
    assert ins_res["success"] is True
    assert isinstance(ins_res.get("pdfBase64"), str) and len(ins_res["pdfBase64"]) > 100


def test_edit_preserves_all_other_page_glyphs(tmp_path):
    """Editing one line must never strip glyphs from untouched text on the page."""
    pdf_path = str(tmp_path / "multi_glyphs.pdf")
    doc = fitz.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text(fitz.Point(50, 100), "This Agreement defines milestones", fontsize=11, fontname="helv")
    page.insert_text(fitz.Point(50, 130), "Engineering Milestones & Payment Schedule", fontsize=14, fontname="hebo")
    page.insert_text(fitz.Point(50, 160), "BUDGET TOTAL: $85,000 USD | Jan 31, 2027", fontsize=10, fontname="helv")
    page.insert_text(fitz.Point(50, 190), "Security Audit, Load Testing & Launch", fontsize=10, fontname="helv")
    doc.save(pdf_path)
    doc.close()

    svc = PDFService(storage_dir=str(tmp_path / "sessions"))
    with open(pdf_path, "rb") as f:
        sess = svc.create_session("multi_glyphs.pdf", f.read())

    an = svc.analyze_session_page(sess["sessionId"], 1)
    first_line = next(o for o in an["textObjects"] if "This Agreement" in o["text"])
    res = svc.apply_edit(
        session_id=sess["sessionId"],
        page_number=1,
        search_text=first_line["text"],
        replace_text="Agreement defines milestones",
        target_text_id=first_line["id"],
        bounding_box=first_line["boundingBox"],
        origin=first_line["origin"],
    )
    assert res["success"] is True

    out_doc = fitz.open(svc.get_session_file_path(sess["sessionId"]))
    full_text = out_doc[0].get_text("text")
    out_doc.close()

    for expected in [
        "Agreement defines milestones",
        "Engineering Milestones & Payment Schedule",
        "BUDGET TOTAL: $85,000 USD | Jan 31, 2027",
        "Security Audit, Load Testing & Launch",
    ]:
        assert expected in full_text, f"Missing {expected!r} in:\n{full_text}"


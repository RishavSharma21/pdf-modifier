import base64
import io
import os
import shutil

import fitz
import pytest
from PIL import Image

from backend.app.services.pdf_service import PDFService
from core.pdf.analyzer import PDFAnalyzer


def _make_image_bytes(color=(220, 40, 40, 255), size=(120, 60), fmt="PNG") -> bytes:
    im = Image.new("RGBA", size, color)
    buf = io.BytesIO()
    im.save(buf, format=fmt)
    return buf.getvalue()


@pytest.fixture
def sample_service_session():
    svc = PDFService()
    with open("frontend/public/sample.pdf", "rb") as f:
        pdf_bytes = f.read()
    sess = svc.create_session("sample.pdf", pdf_bytes)
    sid = sess["sessionId"]
    analysis = svc.analyze_session_page(sid, 1)
    yield svc, sid, analysis
    session_dir = os.path.dirname(svc.get_session_file_path(sid))
    shutil.rmtree(session_dir, ignore_errors=True)


def test_extract_images_deduplicates_identical_stacks():
    skill_pdf = os.path.join("test-pdfs", "real-world", "skill_lens.pdf")
    if not os.path.exists(skill_pdf):
        pytest.skip("skill_lens.pdf fixture missing")

    analyzer = PDFAnalyzer(skill_pdf)
    imgs = analyzer.extract_images(0)
    keys = [
        (
            im["xref"],
            round(im["boundingBox"]["x"], 2),
            round(im["boundingBox"]["y"], 2),
            round(im["boundingBox"]["width"], 2),
            round(im["boundingBox"]["height"], 2),
        )
        for im in imgs
    ]
    assert len(keys) == len(set(keys))
    assert len(imgs) < 7


def test_get_embedded_image_preserves_alpha_and_rotation(sample_service_session):
    svc, sid, analysis = sample_service_session
    img0 = analysis["imageObjects"][0]

    png_bytes = svc.get_embedded_image(sid, 1, img0["xref"], img0["boundingBox"])
    extracted = Image.open(io.BytesIO(png_bytes))
    assert extracted.size == (img0["width"], img0["height"])
    assert "A" in extracted.mode

    # Rotated embedded image (90 degrees CCW) should extract upright matching visual box
    doc = fitz.open()
    page = doc.new_page(width=400, height=400)
    src_im = Image.new("RGB", (80, 40), (255, 0, 0))
    src_im.paste((0, 0, 255), (0, 20, 80, 40))
    buf = io.BytesIO()
    src_im.save(buf, format="PNG")
    page.insert_image(fitz.Rect(50, 50, 150, 150), stream=buf.getvalue(), rotate=90)
    rot_sess = svc.create_session("rotated.pdf", doc.tobytes())
    rot_sid = rot_sess["sessionId"]
    try:
        r_img = svc.analyze_session_page(rot_sid, 1)["imageObjects"][0]
        r_bytes = svc.get_embedded_image(rot_sid, 1, r_img["xref"], r_img["boundingBox"])
        r_pil = Image.open(io.BytesIO(r_bytes))
        assert r_pil.size == (40, 80)
        assert r_pil.getpixel((5, 5))[:3] == (255, 0, 0)
        assert r_pil.getpixel((35, 5))[:3] == (0, 0, 255)
    finally:
        shutil.rmtree(os.path.dirname(svc.get_session_file_path(rot_sid)), ignore_errors=True)


def test_adjust_and_replace_preserve_overlapping_text_and_vector_bg(sample_service_session):
    svc, sid, analysis = sample_service_session
    img0 = analysis["imageObjects"][0]

    rep_png = _make_image_bytes((30, 100, 220, 255), size=(120, 60), fmt="PNG")
    res_rep = svc.replace_image(sid, 1, img0["boundingBox"], rep_png)
    assert res_rep["success"] is True
    assert any("MERIDIAN" in t.get("text", "") for t in res_rep["textObjects"])

    # Vector banner behind an adjusted image must not be painted white on adjust
    doc = fitz.open()
    page = doc.new_page()
    page.draw_rect(fitz.Rect(30, 30, 250, 130), fill=(0.1, 0.25, 0.55), color=None)
    page.insert_image(fitz.Rect(60, 50, 120, 90), stream=_make_image_bytes((255, 0, 0, 255), (60, 40), "PNG"))
    b_sess = svc.create_session("banner.pdf", doc.tobytes())
    b_sid = b_sess["sessionId"]
    try:
        b_img = svc.analyze_session_page(b_sid, 1)["imageObjects"][0]
        moved_box = {"x": 140.0, "y": 50.0, "width": 60.0, "height": 40.0}
        res_adj = svc.adjust_image(b_sid, 1, b_img["boundingBox"], moved_box)
        assert res_adj["success"] is True
        pdf_after = fitz.open("pdf", base64.b64decode(res_adj["pdfBase64"]))
        px = pdf_after[0].get_pixmap(clip=fitz.Rect(80, 68, 82, 70))
        r, g, b = px.samples[0], px.samples[1], px.samples[2]
        assert r < 60 and b > 100
    finally:
        shutil.rmtree(os.path.dirname(svc.get_session_file_path(b_sid)), ignore_errors=True)


def test_crop_percent_and_webp_upload_and_insert_image(sample_service_session):
    svc, sid, analysis = sample_service_session
    img0 = analysis["imageObjects"][0]

    # Backend crop_box with percent units (50% width of 240x72 -> 120x72)
    res_crop = svc.adjust_image(
        sid,
        1,
        img0["boundingBox"],
        {"x": 48.0, "y": 34.0, "width": 60.0, "height": 36.0},
        image_bytes=None,
        crop_box={"x": 0, "y": 0, "width": 50, "height": 100, "unit": "percent"},
    )
    assert res_crop["success"] is True
    cropped_imgs = res_crop["imageObjects"]
    assert len(cropped_imgs) == 1
    assert cropped_imgs[0]["width"] == 120
    assert cropped_imgs[0]["height"] == 72

    # Insert a brand new WEBP image
    webp_bytes = _make_image_bytes((15, 180, 90, 220), size=(90, 45), fmt="WEBP")
    res_ins = svc.insert_image(
        sid,
        1,
        {"x": 200.0, "y": 300.0, "width": 90.0, "height": 45.0},
        webp_bytes,
    )
    assert res_ins["success"] is True
    assert len(res_ins["imageObjects"]) == 2
    assert res_ins.get("pdfBase64")

    # Undo & redo support
    assert svc.undo_edit(sid) is True
    assert len(svc.analyze_session_page(sid, 1)["imageObjects"]) == 1

    assert svc.redo_edit(sid) is True
    assert len(svc.analyze_session_page(sid, 1)["imageObjects"]) == 2

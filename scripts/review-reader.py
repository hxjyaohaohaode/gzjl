"""Bounded text extraction. Run with an isolated venv, no inherited service credentials."""
import io
import json
import sys
import zipfile
import re
import stat
import unicodedata

data = sys.stdin.buffer.read(8_388_609)
if len(data) > 8_388_608:
    raise ValueError("size")
parts = []
engine = None

def recognize(im, page):
    global engine
    import numpy as np
    from rapidocr_onnxruntime import RapidOCR
    if im.width * im.height > 12_000_000:
        raise ValueError("resolution")
    if engine is None:
        engine = RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1)
    result, _ = engine(np.asarray(im.convert("RGB"))[:, :, ::-1])
    if not result:
        raise ValueError("no text")
    for box, text, score in result:
        parts.append(dict(at=page, text=text, box=box, score=round(score, 4)))

def picture(content, label):
    from PIL import Image, ImageOps
    with Image.open(io.BytesIO(content)) as image:
        if getattr(image, "n_frames", 1) != 1 or image.width * image.height > 12_000_000:
            raise ValueError("frames or resolution")
        recognize(ImageOps.exif_transpose(image), label)

def pdf_pages(content, label, remaining):
    import pypdfium2 as pdf
    if not content.startswith(b"%PDF-"):
        raise ValueError("invalid pdf")
    with pdf.PdfDocument(content) as doc:
        if not 1 <= len(doc) <= remaining:
            raise ValueError("page count")
        for n in range(len(doc)):
            page = doc[n]
            try:
                text = page.get_textpage().get_text_bounded().strip()
                location = label + str(n + 1)
                if text:
                    parts.append(dict(at=location, text=text))
                else:
                    if page.get_width() * page.get_height() > 3_000_000:
                        raise ValueError("page size")
                    recognize(page.render(scale=2).to_pil(), location)
            finally:
                page.close()
        return remaining - len(doc)


def bundle_members(doc, nested, budget):
    """Validate the entire directory before opening any member. No extraction."""
    rows = []
    seen = set()
    if len(doc.infolist()) > (48 if nested else 500):
        raise ValueError("bundle limits")
    for item in doc.infolist():
        name = unicodedata.normalize("NFKC", item.orig_filename)
        key = name.removesuffix("/").casefold()
        mode = stat.S_IFMT(item.external_attr >> 16)
        if (not key or len(name) > 240 or key in seen or "\\" in name or ":" in name
                or any(p in ("", ".", "..") for p in key.split("/"))
                or any(unicodedata.category(c).startswith("C") for c in name)
                or item.flag_bits & 1 or mode not in (0, stat.S_IFDIR if item.is_dir() else stat.S_IFREG)
                or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
            raise ValueError("unsafe archive entry")
        seen.add(key)
        if item.is_dir():
            if item.file_size:
                raise ValueError("directory payload")
            continue
        ext = key.split("/")[-1].rpartition(".")[2]
        image = ext in {"jpg", "jpeg", "png", "webp"}
        text = ext in {"txt", "log", "md", "csv", "json", "jsonl", "diff", "patch"}
        if not text and (nested or not (image or ext in {"pdf", "zip"})):
            raise ValueError("unsupported member")
        budget["images"] += int(image)
        budget["archives"] += int(ext == "zip")
        budget["bytes"] += item.file_size
        budget["members"] += 1
        # A zero-byte stdout/stderr log carries no information. It still
        # consumes a slot and keeps its ordinal. Empty documents are invalid.
        limit = 200_000 if text else 1_000_000 if ext == "zip" else 8_388_608
        if ((not item.file_size and ext not in {"txt", "log"}) or item.file_size > limit
                or len(rows) >= (16 if nested else 32) or budget["members"] > 64
                or budget["bytes"] > 16_000_000 or budget["images"] > 8 or budget["archives"] > 4):
            raise ValueError("bundle limits")
        rows.append((item, ext, image))
    return rows


def evidence_bundle(doc, prefix="", budget=None):
    """Allow one layer of exported text bundles, with shared recursion limits."""
    if budget is None:
        budget = {"members": 0, "images": 0, "archives": 0, "bytes": 0}
    rows = bundle_members(doc, bool(prefix), budget)
    before = len(parts)
    remaining_pages = 25
    for index, (item, ext, image) in enumerate(rows, 1):
        content = doc.read(item)
        if len(content) != item.file_size:
            raise ValueError("unreadable member")
        label = f"{prefix}压缩包第 {index} 项 · {ext}"
        if not content:
            continue
        if ext == "zip":
            if not content.startswith(b"PK\x03\x04"):
                raise ValueError("invalid nested archive")
            with zipfile.ZipFile(io.BytesIO(content)) as export:
                evidence_bundle(export, label + " · ", budget)
        elif ext == "pdf":
            remaining_pages = pdf_pages(content, label + " · 页 ", remaining_pages)
        elif image:
            if not content.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")) and not (
                    content.startswith(b"RIFF") and content[8:12] == b"WEBP"):
                raise ValueError("invalid picture")
            picture(content, label)
        else:
            text = content.decode("utf-8-sig")
            if not text.strip() or "\0" in text or content.startswith(b"PK\x03\x04"):
                raise ValueError("unreadable member")
            # Keep line numbers stable even when empty lines are removed.
            for line, value in enumerate(text.splitlines(), 1):
                if len(value) >= 50000:
                    raise ValueError("single line length")
                if value.strip():
                    parts.append(dict(at=f"{label} · 第 {line} 行", text=value))
                    if len(parts) > 6000:
                        raise ValueError("coverage")
        if sum(len(v["text"]) for v in parts) > 180000:
            raise ValueError("coverage")
    if len(parts) == before:
        raise ValueError("empty bundle")


if data.startswith(b"%PDF-"):
    pdf_pages(data, "p", 25)
elif data.startswith(b"PK"):
    doc = zipfile.ZipFile(io.BytesIO(data))
    if len(doc.infolist()) > 500 or sum(f.file_size for f in doc.infolist()) > 16_000_000:
        raise ValueError("archive")
    paths = doc.namelist()
    if len(set(paths)) != len(paths) or any("vbaproject" in p.lower() or "/externallinks/" in p.lower()
           or "/embeddings/" in p.lower() or "../" in p for p in paths):
        raise ValueError("unsupported")
    office = any(name in paths for name in ("word/document.xml", "ppt/presentation.xml", "xl/workbook.xml"))
    if office:
        from defusedxml.ElementTree import fromstring
    if "xl/workbook.xml" in doc.namelist():
        sheets = fromstring(doc.read("xl/workbook.xml")).iterfind(".//{*}sheet")
        if any(sheet.get("state", "visible") != "visible" for sheet in sheets):
            raise ValueError("hidden sheet")
    if not office:
        evidence_bundle(doc)
    elif "word/document.xml" in doc.namelist():
        document = fromstring(doc.read("word/document.xml"))
        if any(t.tag.split("}")[-1] in ("vanish", "webHidden", "del", "ins", "instrText") for t in document.iter()):
            raise ValueError("hidden, computed or tracked changes")
        for i,p in enumerate(document.iterfind(".//{*}p")):
            parts.append(dict(at="paragraph "+str(i+1), text="".join(t.text or "" for t in p.iterfind(".//{*}t"))))
    elif "ppt/presentation.xml" in doc.namelist():
        slides = [(int(m[1]), name) for name in doc.namelist() if (m := re.fullmatch(r"ppt/slides/slide([0-9]+)\.xml", name))]
        if not 1 <= len(slides) <= 100:
            raise ValueError("slide count")
        for number, name in sorted(slides):
            slide = fromstring(doc.read(name))
            if slide.get("show", "1") in ("0", "false"):
                raise ValueError("hidden slide")
            for i, paragraph in enumerate(slide.iterfind(".//{*}p")):
                text = "".join(t.text or "" for t in paragraph.iterfind(".//{*}t")).strip()
                if text:
                    parts.append(dict(at=f"slide {number} paragraph {i+1}", text=text))
    else:
        strings = ["".join(c.itertext()) for c in fromstring(doc.read("xl/sharedStrings.xml"))] if "xl/sharedStrings.xml" in doc.namelist() else []
        for name in doc.namelist():
            if not re.fullmatch(r"xl/worksheets/sheet[0-9]+\.xml", name):
                continue
            sheet = fromstring(doc.read(name))
            if any(t.get("hidden") in ("1", "true") for t in sheet.iter()):
                raise ValueError("hidden cells")
            for c in sheet.iterfind(".//{*}c"):
                if c.find("{*}f") is not None:
                    raise ValueError("formula")
                value = "".join(c.itertext())
                if c.get("t") == "s":
                    value = strings[int(value)]
                parts.append(dict(at=name+"!"+c.get("r",""), text=value))
    # Extract only bounded embedded media. Relationships, linked resources
    # and printed URLs never cause navigation or additional network requests.
    media = sorted(p for p in paths if office and re.fullmatch(r"(word|ppt|xl)/media/[^/]+", p))
    if len(media) > 12:
        raise ValueError("media count")
    for index, name in enumerate(media):
        picture(doc.read(name), f"embedded image {index+1}")
elif data.startswith((b"\x89PNG", b"\xff\xd8", b"RIFF", b"GIF8", b"BM")):
    picture(data, "image")
else:
    text = data.decode("utf-8-sig")
    if "\0" in text:
        raise ValueError("binary")
    parts.append(dict(at="text", text=text))
parts = [p for p in parts if p["text"].strip()]
bundle = data.startswith(b"PK") and not office
if not parts or len(parts) > (6000 if bundle else 2000) or sum(len(v["text"]) for v in parts) > (180000 if bundle else 50000):
    raise ValueError("coverage")
print(json.dumps(parts, ensure_ascii=True))

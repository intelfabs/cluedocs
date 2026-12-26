#!/usr/bin/env python3
"""Generates ClueDocs' entirely synthetic demo library and special-case fixtures.

No real research, private documents, or personal paths are used. The PDF text
writer is deliberately tiny and self-contained; pypdf (BSD-3-Clause) is used
only to password-encrypt one synthetic PDF.
"""

from __future__ import annotations

import io
import sys
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parents[1] / "synthetic-library"


# ---------------------------------------------------------------------------
# Minimal standards-compliant PDF writer (Helvetica, text only, ASCII)
# ---------------------------------------------------------------------------


def _pdf_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def make_pdf(pages: list[list[str]]) -> bytes:
    if not pages:
        pages = [[]]
    objects: list[bytes] = []

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    catalog_id = add(b"")  # filled later
    pages_id = add(b"")  # filled later
    font_id = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    page_ids: list[int] = []
    for lines in pages:
        commands = ["BT", "/F1 11 Tf", "15 TL", "54 750 Td"]
        for index, line in enumerate(lines):
            if index:
                commands.append("T*")
            commands.append(f"({_pdf_escape(line)}) Tj")
        commands.append("ET")
        stream = "\n".join(commands).encode("latin-1")
        content_id = add(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii")
            + stream
            + b"\nendstream"
        )
        page_ids.append(
            add(
                f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 612 792] "
                f"/Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {content_id} 0 R >>".encode(
                    "ascii"
                )
            )
        )
    objects[catalog_id - 1] = f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode("ascii")
    kids = " ".join(f"{page_id} 0 R" for page_id in page_ids)
    objects[pages_id - 1] = (
        f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")
    )
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for index, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{index} 0 obj\n".encode("ascii") + body + b"\nendobj\n"
    xref_at = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode("ascii")
    out += b"0000000000 65535 f \n"
    for offset in offsets[1:]:
        out += f"{offset:010d} 00000 n \n".encode("ascii")
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R >>\n"
        f"startxref\n{xref_at}\n%%EOF\n"
    ).encode("ascii")
    return bytes(out)


def encrypt_pdf(pdf_bytes: bytes, password: str) -> bytes:
    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(io.BytesIO(pdf_bytes))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.encrypt(user_password=password, owner_password=password + "-owner", algorithm="RC4-128")
    target = io.BytesIO()
    writer.write(target)
    return target.getvalue()


# ---------------------------------------------------------------------------
# Minimal DOCX writer with explicit runs, headings, empty paragraphs & tables
# ---------------------------------------------------------------------------

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _run(text: str) -> str:
    space = ' xml:space="preserve"' if text[:1].isspace() or text[-1:].isspace() else ""
    return f"<w:r><w:t{space}>{escape(text)}</w:t></w:r>"


def paragraph(runs: list[str] | str, style: str | None = None) -> str:
    if isinstance(runs, str):
        runs = [runs]
    props = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
    return f"<w:p>{props}{''.join(_run(run) for run in runs if run)}</w:p>"


def table(rows: list[list[str]]) -> str:
    out = ["<w:tbl><w:tblPr><w:tblW w:w=\"0\" w:type=\"auto\"/></w:tblPr>"]
    for row in rows:
        out.append("<w:tr>")
        for cell in row:
            out.append(f"<w:tc><w:tcPr><w:tcW w:w=\"0\" w:type=\"auto\"/></w:tcPr>{paragraph(cell)}</w:tc>")
        out.append("</w:tr>")
    out.append("</w:tbl>")
    return "".join(out)


def make_docx(body_xml: str, styles: dict[str, str] | None = None) -> bytes:
    styles = styles or {"Heading1": "heading 1", "Heading2": "heading 2"}
    styles_xml = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<w:styles xmlns:w="{W_NS}">',
    ]
    for style_id, name in styles.items():
        styles_xml.append(
            f'<w:style w:type="paragraph" w:styleId="{style_id}"><w:name w:val="{escape(name)}"/>'
            f'<w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>'
        )
    styles_xml.append("</w:styles>")
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document xmlns:w="{W_NS}" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f"<w:body>{body_xml}<w:sectPr><w:pgSz w:w=\"12240\" w:h=\"15840\"/></w:sectPr></w:body></w:document>"
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        "</Types>"
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        "</Relationships>"
    )
    doc_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        "</Relationships>"
    )
    target = io.BytesIO()
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types)
        archive.writestr("_rels/.rels", rels)
        archive.writestr("word/document.xml", document)
        archive.writestr("word/styles.xml", "".join(styles_xml))
        archive.writestr("word/_rels/document.xml.rels", doc_rels)
    return target.getvalue()


def write(path: Path, data: bytes | str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        path.write_text(data, encoding="utf-8", newline="")
    else:
        path.write_bytes(data)


def build() -> None:
    if ROOT.exists():
        import shutil

        shutil.rmtree(ROOT)
    root = ROOT / "Harborlight Research"

    # --- PDFs -------------------------------------------------------------
    northstar_pages = [
        [
            "HARBORLIGHT RESEARCH / Field briefing 01",
            "Northstar engagement review",
            "Prepared for the civic programmes team | January 2026",
            "",
            "A social media post can introduce the consultation, but a short post",
            "cannot replace the full briefing.",
            "",
            "This synthetic document demonstrates successive narrowing in ClueDocs.",
        ],
        [
            "FIELD BRIEFING / channels",
            "",
            "Each social media post should link to the full evidence note and a",
            "plain-language summary.",
            "",
            "The community team should invite partner groups before the first",
            "public meeting. Use one invitation checklist for every event.",
            "",
            "Keep the message measurable and human. An online notice is useful,",
            "but do not rely on a single channel.",
        ],
        [
            "FOLLOW-UP / editorial and outreach",
            "",
            "Send a letter to the editor after the meeting, and include the main",
            "finding in the first two sentences.",
            "",
            "Residents who were invited to the workshop should receive the notes",
            "within five working days. Inviting a local teacher to review the",
            "draft is recommended.",
            "",
            "The final invitation should name the venue and the accessibility",
            "contact. An invisible barrier can be as simple as a poorly labelled",
            "entrance.",
        ],
    ]
    write(root / "briefings" / "northstar-engagement.pdf", make_pdf(northstar_pages))

    civic_pages = [
        [
            "CIVIC DIALOGUE BRIEF",
            "Designing a public conversation",
            "",
            "A social media post is the starting signal, not the whole conversation.",
            "Three small roundtables will test the draft framework with residents.",
        ],
        [
            "WHAT WE HEARD",
            "",
            "Participants wanted clearer examples and shorter agendas.",
            "The room agreed that follow-up matters more than volume.",
        ],
    ]
    write(root / "briefings" / "civic-dialogue-brief.pdf", make_pdf(civic_pages))

    media_pages = [
        [
            "MEDIA NOTES / decoy briefing",
            "",
            "A letter to the editor can frame the issue, and local groups may",
            "invite speakers from nearby schools.",
            "",
            "This page intentionally never uses the exact three-word phrase",
            "about a social media posting workflow. It must not re-enter a",
            "narrowed trail that started with the singular exact phrase.",
        ]
    ]
    write(root / "briefings" / "media-notes.pdf", make_pdf(media_pages))

    # --- DOCX -------------------------------------------------------------
    planning_body = "".join(
        [
            paragraph("Editorial planning", "Heading1"),
            paragraph("Campaign objective: explain the consultation in plain language."),
            paragraph(
                "Publish one social media post on Thursday, then send a letter to the editor."
            ),
            paragraph(""),
            paragraph(
                [
                    "The community ",
                    "invite",
                    " should go out after the ",
                    "social media ",
                    "post",
                    " is approved.",
                ]
            ),
            paragraph(
                "The invitation list is owned by the outreach lead. An invisible issue would be an unread label."
            ),
            paragraph("Review notes", "Heading2"),
            paragraph("Ask a resident to review the draft before publication."),
            table(
                [
                    ["Channel", "Owner", "Status"],
                    ["Community invite", "Outreach lead", "Draft"],
                    ["Print notice", "Programme team", "Ready"],
                ]
            ),
            paragraph("Next steps", "Heading2"),
            paragraph("Share the final note with partners."),
        ]
    )
    write(root / "notes" / "editorial-planning.docx", make_docx(planning_body))

    interview_body = "".join(
        [
            paragraph("Interview notes", "Heading1"),
            paragraph("Participants wanted a short summary before each roundtable."),
            paragraph("They said a social media post is useful only when it links to the evidence."),
            paragraph("One participant asked for a glossary of consultation terms."),
        ]
    )
    write(root / "notes" / "interview-notes.docx", make_docx(interview_body))

    image_only_body = (
        "<w:p><w:r><w:drawing><wp:inline xmlns:wp=\"http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing\">"
        "<wp:docPr id=\"1\" name=\"Synthetic diagram\"/></wp:inline></w:drawing></w:r></w:p>"
    )
    write(root / "archive" / "image-only-memo.docx", make_docx(image_only_body))

    # --- Markdown and plain text -----------------------------------------
    reading_notes = (
        "# Reading notes: public engagement\n"
        "\n"
        "## Editorial checklist\n"
        "Draft a social media post that points readers to the letter to the editor.\n"
        "Keep the paragraph short and the claim specific.\n"
        "\n"
        "## Follow-up\n"
        "A second letter to the editor would repeat the same argument.\n"
        "Confirm who owns the next revision and file the source note.\n"
        "\n"
        "## Tone\n"
        "Prefer plain wording and concrete examples.\n"
    )
    write(root / "notes" / "reading-notes.md", reading_notes)

    contact_log = (
        "Community contact log\r\n"
        "Called the library about the listening session.\r\n"
        "Confirmed the venue has step-free access.\r\n"
        "\r\n"
        "Follow up with the venue coordinator on Monday.\r\n"
    )
    write(root / "notes" / "contact-log.txt", contact_log)

    # Windows-1252 fallback example (curly apostrophe is 0x92).
    mailbox_summary = (
        b"Mailbox summary\r\n"
        b"Three social media posts are scheduled for next week.\r\n"
        b"The social-media post workflow is still being reviewed.\r\n"
        b"One draft mentions social media posting as a future task.\r\n"
        b"Editor\x92s note: none of those drafts uses the exact singular phrase.\r\n"
    )
    write(root / "notes" / "mailbox-summary.txt", mailbox_summary)

    # --- Deliberately non-searchable and special cases --------------------
    write(root / "archive" / "scanned-poster.pdf", make_pdf([[]]))
    write(
        root / "archive" / "damaged-brief.pdf",
        b"%PDF-1.4\nThis synthetic file is deliberately damaged and has no valid objects.\n",
    )
    protected = encrypt_pdf(
        make_pdf(
            [
                [
                    "PROTECTED SYNTHETIC BRIEF",
                    "This text should never be extracted without the password.",
                ]
            ]
        ),
        "synthetic-password",
    )
    write(root / "archive" / "protected-brief.pdf", protected)

    write(root / "archive" / "volunteer-roster.xlsx", b"Synthetic unsupported spreadsheet placeholder.\n")
    write(root / "archive" / "campaign-deck.pptx", b"Synthetic unsupported presentation placeholder.\n")
    write(root / "archive" / "~$editorial-planning.docx", b"temporary Office lock placeholder")

    # A UTF-16LE text file with BOM, to exercise BOM decoding.
    utf16_text = "Unicode sample\r\nCafé and naïve résumé — invite? No, just evidence.\r\n"
    write(
        root / "notes" / "unicode-sample.txt",
        b"\xff\xfe" + utf16_text.encode("utf-16-le"),
    )
    print(f"Generated synthetic library at {ROOT}")


if __name__ == "__main__":
    try:
        build()
    except Exception as exc:  # pragma: no cover - developer helper
        print(f"Fixture generation failed: {exc}", file=sys.stderr)
        raise

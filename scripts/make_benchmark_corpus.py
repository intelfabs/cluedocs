#!/usr/bin/env python3
"""Generates a deterministic synthetic mixed-format benchmark corpus.

Usage: python scripts/make_benchmark_corpus.py <empty-output-folder> [document-count]
The corpus contains no real-world material and is not committed to the repository.
"""

from __future__ import annotations

import importlib.util
import random
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "generate_synthetic", ROOT / "fixtures" / "tools" / "generate_synthetic.py"
)
gen = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(gen)

WORDS = (
    "research evidence briefing community programme survey draft review meeting outline "
    "summary method sample finding table figure appendix note context outcome local public "
    "service design delivery measure timeline budget partner resident session workshop "
    "guide report annual regional policy practice"
).split()


def filler(rng: random.Random, lines: int) -> list[str]:
    rows = []
    for _ in range(lines):
        words = [rng.choice(WORDS) for _ in range(rng.randint(9, 13))]
        rows.append(" ".join(words).capitalize() + ".")
    return rows


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("Usage: make_benchmark_corpus.py <empty-output-folder> [document-count]")
    output = Path(sys.argv[1]).resolve()
    count = int(sys.argv[2]) if len(sys.argv) > 2 else 1200
    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)
    rng = random.Random(20261226)
    supported = 0

    for index in range(count):
        bucket = index % 10
        want_post = index % 3 == 0
        want_letter = index % 6 in (0, 4)
        want_invite = index % 12 in (0, 5)
        if bucket in (0, 1, 2, 3):
            supported += 1
            pages: list[list[str]] = []
            for page_number in range(1, 4):
                lines = filler(rng, 48)
                lines.insert(2, f"Synthetic benchmark briefing {index} / page {page_number}")
                if page_number == 1 and want_post:
                    lines.insert(8, "The draft describes one social media post for the launch week.")
                    if index % 9 == 0:
                        lines.insert(20, "A second social media post should follow the public meeting.")
                if page_number == 2 and want_letter:
                    lines.insert(9, "Please send a letter to the editor before the end of the month.")
                if page_number == 3 and want_invite:
                    lines.insert(8, "We invite readers, and residents were invited to comment.")
                    lines.insert(14, "Inviting questions now supports one final invitation.")
                    lines.insert(21, "An invisible label is not an invitation to participate.")
                pages.append(lines)
            path = output / "briefings" / f"briefing-{index:04d}.pdf"
            gen.write(path, gen.make_pdf(pages))
        elif bucket in (4, 5, 6):
            supported += 1
            body = []
            for paragraph in range(1, 121):
                text = " ".join(rng.choice(WORDS) for _ in range(rng.randint(9, 13))).capitalize() + "."
                if paragraph == 1:
                    text = f"Synthetic benchmark note {index}"
                if paragraph == 12 and want_post:
                    text += " Publish a social media post after the review."
                    if index % 9 == 0:
                        text += " Another social media post can follow later."
                if paragraph == 44 and want_letter:
                    text += " A letter to the editor is ready for review."
                if paragraph == 73 and want_invite:
                    text += " We invite partners and those who were invited to attend."
                if paragraph == 74 and want_invite:
                    text += " Inviting new voices is the aim; bring the invitation with you."
                    text += " Ignore any invisible marker that is unrelated to this."
                body.append(gen.paragraph(text))
            if index % 3 == 0:
                body.append(
                    gen.table(
                        [
                            ["Item", "Owner"],
                            ["Synthetic row", "Benchmark"],
                        ]
                    )
                )
            gen.write(
                output / "notes" / f"note-{index:04d}.docx",
                gen.make_docx("".join(body)),
            )
        elif bucket in (7, 8):
            supported += 1
            lines = [f"Synthetic text log {index}", ""]
            for block in range(1, 16):
                lines.append(f"## Block {block}" if bucket == 8 else f"Section {block}")
                lines.extend(filler(rng, 3))
                if block == 4 and want_post:
                    lines.append("Record one social media post in the weekly log.")
                    if index % 9 == 0:
                        lines.append("The follow-up social media post is logged separately.")
                if block == 7 and want_letter:
                    lines.append("Draft a letter to the editor for the next edition.")
                if block == 10 and want_invite:
                    lines.append("Invite the panel; invited guests should confirm.")
                    lines.append("Inviting observers and sharing the invitation comes next.")
                lines.append("")
            extension = ".md" if bucket == 8 else ".txt"
            gen.write(
                output / "logs" / f"log-{index:04d}{extension}",
                "\n".join(lines),
            )
        else:
            gen.write(
                output / "other" / f"unsupported-{index:04d}.xlsx",
                b"Synthetic unsupported benchmark placeholder.",
            )

    # Decoys matching later-stage wording but not the initial exact phrase.
    for decoy in range(20):
        gen.write(
            output / "decoys" / f"decoy-{decoy:02d}.txt",
            (
                f"Decoy {decoy}: a letter to the editor and an invitation to review the draft.\n"
                "We invite comments, and invited readers may share the invitation.\n"
            ),
        )
    print(f"Generated {supported} supported synthetic documents (+20 decoys) at {output}")


if __name__ == "__main__":
    main()

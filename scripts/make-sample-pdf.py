#!/usr/bin/env python3
"""Write a small, valid multi-page PDF (no dependencies) for tests and load tests.

    python3 scripts/make-sample-pdf.py scripts/fixtures/sample.pdf 3
    python3 scripts/make-sample-pdf.py scripts/fixtures/large.pdf 3 300   # padded to ~300 KB
"""
import random
import sys

def make_pdf(pages: int, pad_kb: int = 0) -> bytes:
    objects = []  # object bodies, numbered from 1
    font_id = 3
    page_ids = [4 + 2 * i for i in range(pages)]
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    kids = " ".join(f"{p} 0 R" for p in page_ids)
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {pages} >>".encode())
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    for i, pid in enumerate(page_ids):
        text = f"BT /F1 36 Tf 72 700 Td (SYNpdf sample) Tj 0 -60 Td /F1 24 Tf (Page {i + 1} of {pages}) Tj ET"
        stream = text.encode()
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {pid + 1} 0 R >>".encode()
        )
        objects.append(b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream")

    if pad_kb:
        # An unreferenced stream of random bytes: valid PDF, realistic size,
        # incompressible (so it really occupies pad_kb in caches).
        rnd = random.Random(42)
        filler = bytes(rnd.getrandbits(8) for _ in range(pad_kb * 1024))
        objects.append(b"<< /Length " + str(len(filler)).encode() + b" >>\nstream\n" + filler + b"\nendstream")

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for n, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{n} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)

if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else "sample.pdf"
    pages = int(sys.argv[2]) if len(sys.argv) > 2 else 3
    pad_kb = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    with open(path, "wb") as f:
        f.write(make_pdf(pages, pad_kb))
    print(f"wrote {path} ({pages} pages)")

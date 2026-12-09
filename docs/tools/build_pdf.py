"""Rebuild docs/Design_Document.pdf from docs/DESIGN.md (A4, 11 pt).
Needs: pandoc, and Python playwright with Chrome (pip install playwright && playwright install chromium).
Usage (from the repo root):  python docs/tools/build_pdf.py docs/DESIGN.md docs/Design_Document.pdf
If you do not want to install these, open DESIGN.md in VS Code and use a "Markdown PDF" extension,
or paste it into a doc editor, using an 11 pt font, and export a PDF. Keep it to 3 pages."""
import subprocess, sys, pathlib
from playwright.sync_api import sync_playwright
src = pathlib.Path(sys.argv[1]); out = pathlib.Path(sys.argv[2])
body = subprocess.run(["pandoc", str(src), "-f", "gfm", "-t", "html"], capture_output=True, text=True, check=True).stdout
css = """
@page { size: A4; margin: 1.5cm 1.6cm; }
body { font-family: 'Liberation Serif', 'Times New Roman', serif; font-size: 11pt; line-height: 1.22; color: #000; }
h1 { font-size: 15pt; margin: 0 0 4pt; }
h2 { font-size: 12pt; margin: 8pt 0 3pt; border-bottom: 0.6pt solid #888; padding-bottom: 1pt; }
p { margin: 3pt 0; }
ul { margin: 2pt 0 3pt; padding-left: 15pt; }
ul ul { margin: 0; }
li { margin: 0 0 1.5pt; }
table { border-collapse: collapse; margin: 3pt 0 4pt; font-size: 11pt; }
th, td { border: 0.6pt solid #777; padding: 1pt 5pt; text-align: left; }
th { background: #eee; }
code { font-family: 'Liberation Mono', monospace; font-size: 11pt; }
strong { font-weight: 700; }
"""
html = f"<!DOCTYPE html><html><head><meta charset='utf-8'><style>{css}</style></head><body>{body}</body></html>"
tmp = out.with_suffix('.html'); tmp.write_text(html)
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(); pg.goto(tmp.resolve().as_uri())
    pg.pdf(path=str(out), format="A4", print_background=True, prefer_css_page_size=True)
    b.close()
tmp.unlink()

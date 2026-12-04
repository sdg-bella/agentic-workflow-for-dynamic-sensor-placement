"""Build the single-file page (dist/index.html) from the multi-file sources in src/.
The multi-file version (src/index.html + css + js) is what the Claude artifact and
GitHub Pages serve; the single file is for emailing or opening offline."""
import pathlib, re
here = pathlib.Path(__file__).parent
src = here
html = (src / 'index.html').read_text()
html = html.replace('<link rel="stylesheet" href="style.css">', '<style>\n' + (src / 'style.css').read_text() + '\n</style>')
def inline(m):
    name, attrs = m.group(1), m.group(2) or ''
    return '<script' + attrs + '>\n' + (src / name).read_text() + '\n</script>'
html = re.sub(r'<script src="([\w.]+\.js)"( id="[^"]+")?></script>', inline, html)
out = here / "dist"; out.mkdir(exist_ok=True)
(out / 'index.html').write_text(html)
print('dist/index.html', len(html), 'bytes')

import asyncio, os
from playwright.async_api import async_playwright
HERE = os.path.dirname(os.path.abspath(__file__))
async def main():
    async with async_playwright() as p:
        kw = {'executable_path': os.environ['CHROME']} if os.environ.get('CHROME') else {}
        b = await p.chromium.launch(args=['--no-sandbox', '--allow-file-access-from-files'], **kw)
        pg = await b.new_page(viewport={'width': 1920, 'height': 1080})
        for i in (1, 2, 3):
            await pg.goto(f'file://{HERE}/s{i}.html'); await pg.wait_for_timeout(700)
            await pg.screenshot(path=f'{HERE}/slide{i}.png')
            await pg.pdf(path=f'{HERE}/s{i}.pdf', width='1920px', height='1080px', print_background=True)
        await b.close()
asyncio.run(main())
from pypdf import PdfWriter
w = PdfWriter()
for i in (1, 2, 3): w.append(f'{HERE}/s{i}.pdf')
w.write(f'{HERE}/agent_slides.pdf')
for i in (1, 2, 3): os.remove(f'{HERE}/s{i}.pdf')

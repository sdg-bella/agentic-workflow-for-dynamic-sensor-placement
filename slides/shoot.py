import asyncio
from playwright.async_api import async_playwright
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--no-sandbox','--allow-file-access-from-files'])
        pg = await b.new_page(viewport={'width':1920,'height':1080})
        for i in (1,2,3):
            await pg.goto(f'file://' + __import__("os").path.dirname(__import__("os").path.abspath(__file__)) + '/s{i}.html'); await pg.wait_for_timeout(600)
            await pg.screenshot(path=f'slide{i}.png')
            await pg.pdf(path=f's{i}.pdf', width='1920px', height='1080px', print_background=True)
        await b.close()
asyncio.run(main())

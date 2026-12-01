"""Runs the whole agent pipeline in a headless browser with mock agents (no model calls).
Usage, from the repo root:  python webapp/build.py && python tests/agents_mock.py
Set CHROME=/path/to/chrome to use a system browser instead of Playwright's."""
import asyncio, json, os, subprocess, sys, time
os.makedirs('tests/shots', exist_ok=True)
SERVER = subprocess.Popen([sys.executable, '-m', 'http.server', '8765', '--directory', 'webapp'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
from playwright.async_api import async_playwright
MOCK = r"""
window.__mockCalls = [];
window.__agentMock = async (role, prompt, opts) => {
  window.__mockCalls.push(role);
  await new Promise(r => setTimeout(r, 150));
  const facts = JSON.parse(prompt.split('FACTS (JSON):\n')[1]?.split('\n')[0] || 'null');
  const ra = facts && facts.retrospective.all_sampled;
  if (role === 'intake') return { text: JSON.stringify({ data_type: 'freeway speed detectors, 5-minute', suggested: { zero_is_missing: true, q: 48 }, warnings: ['Exact zeros look like dropouts.'], explanation: 'Looks like loop detectors.' }) };
  if (role === 'supervisor') {
    if (prompt.includes('Write the Highlights')) {
      const bad = !prompt.includes('YOUR PREVIOUS VERSION');
      return { text: JSON.stringify({ headline: `The certificate applied to ${ra.eligible_pct}% of transitions with ${ra.violations} violations.`, summary: 'Summary text ' + (bad ? 'with an invented 77.7% share.' : 'with only checked numbers.'), highlights: [{ title: 'Eligible often', detail: `${ra.eligible} of ${ra.transitions} transitions were eligible.`, kind: 'guarantee' }, { title: 'Moves are rare', detail: `${ra.moved_any} transitions moved.`, kind: 'observation' }], caveats: ['Synthetic data.'], next_steps: ['Run METR-LA.'] }) };
    }
    return { text: '```json\n' + JSON.stringify({ data_type: 'traffic', focus: 'Certificates apply often; forecasts rarely certify.', questions: { certificate: ['How often eligible?'], forecast: ['Why none issued?'], data: ['Is the graph meaningful?'] }, personal_angle: 'answer the movement question', experts: [{ persona: 'traffic engineer', why: 'operations' }, { persona: 'statistician', why: 'calibration' }, { persona: 'design mathematician', why: 'theory' }], library_queries: ['conformal time series', 'traffic forecasting'], risks: ['synthetic'] }) + '\n```' };
  }
  if (['certificate','forecast','data','personal'].includes(role)) return { text: `**Answer.** ${ra.eligible} of ${ra.transitions} transitions were eligible (${ra.eligible_pct}%). A made-up figure: 123.45 here.\n\n- Violations: ${ra.violations}\n- Moved: ${ra.moved_any}\n\nCaveat: synthetic data.` };
  if (role === 'librarian') {
    const r1 = await opts.tools[0].execute({ query: 'conformal time series' });
    const r2 = await opts.tools[1].execute({ id: r1[0].id });
    return { text: JSON.stringify({ sources: [{ id: r2.id, use: 'calibration on dependent data' }, { id: 'dcrnn', use: 'baseline' }, { id: 'made-up-2027', use: 'fake' }], gaps: ['mobile sensor cost models'] }) };
  }
  if (role === 'experts') return { text: JSON.stringify({ panel: [{ persona: 'traffic engineer', comment: 'Useful.', agrees_with: 'a', disagrees_with: 'b' }, { persona: 'statistician', comment: 'Coverage is observed.', agrees_with: 'a', disagrees_with: 'b' }, { persona: 'design mathematician', comment: 'Bound is loose.', agrees_with: 'a', disagrees_with: 'b' }], consensus: 'Promising.' }) };
  if (role === 'critic') return { text: JSON.stringify({ overclaims: [{ claim: 'coverage is guaranteed', where: 'forecast', why: 'not exchangeable', fix: 'observed frequency' }], missed_opportunities: [{ title: 'Try the one-sided buffer', why: 'none issued', how: 'Buffer setting', effort: 'minutes' }], future_work: [{ title: 'Real data', what_it_would_show: 'transfer', effort: 'days' }], questions_for_authors: ['Which buffer?'], verdict: 'Trust the retrospective part.' }) };
  return { text: '{}' };
};
"""
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(**({'executable_path': os.environ['CHROME']} if os.environ.get('CHROME') else {}), args=['--no-sandbox'])
        for url in ['http://localhost:8765/index.html', 'file://' + __import__('os').path.abspath('webapp/dist/index.html') + '']:
            pg = await b.new_page(viewport={'width':1440,'height':1000})
            errs=[]; pg.on('pageerror', lambda e: errs.append(str(e))); pg.on('console', lambda m: errs.append(m.text) if m.type=='error' else None)
            await pg.add_init_script(MOCK)
            await pg.goto(url); await pg.wait_for_timeout(1000)
            await pg.click('#intake-go'); await pg.wait_for_timeout(800)
            print(url, 'INTAKE:', (await pg.inner_text('#intake-out')).replace('\n',' | ')[:200])
            await pg.click('#intake-apply'); await pg.wait_for_timeout(500)
            print('zeromiss now', await pg.is_checked('#zeromiss'))
            await pg.uncheck('#zeromiss'); await pg.wait_for_timeout(300)
            await pg.click('#run'); await pg.wait_for_function("document.querySelector('#status').textContent.startsWith('Done')", timeout=120000)
            await pg.click('button[data-rtab=agents]'); await pg.wait_for_timeout(300)
            await pg.fill('#ag-goal', 'Where should two mobile counters go?')
            await pg.click('#ag-run')
            await pg.wait_for_function("!document.querySelector('#ag-run').disabled", timeout=60000)
            print('worker:', await pg.evaluate('typeof window.__certApp.state.worker === "object" && !!window.__certApp.state.worker'))
            calls = await pg.evaluate('window.__mockCalls')
            print('calls', len(calls), calls)
            print('LOG:\n ', (await pg.inner_text('#ag-log')).replace('\n','\n  ')[:1800])
            for tab in ['highlights','analysis','experts','sources','future']:
                await pg.click(f'button[data-rtab={tab}]'); await pg.wait_for_timeout(200)
                txt = await pg.inner_text(f'#view-{tab}')
                print(f'[{tab}]', txt.replace('\n',' | ')[:330])
                if url.startswith('http'): await (await pg.query_selector(f'section[data-view={tab}]')).screenshot(path=f'tests/shots/ag_{tab}.png')
            await pg.click('button[data-rtab=agents]'); await pg.wait_for_timeout(200)
            if url.startswith('http'): await (await pg.query_selector('#view-agents')).screenshot(path='tests/shots/ag_agents.png')
            # Second run: the large team (three agents per slice, three critics, two librarians, five voices)
            await pg.select_option('#ag-preset', 'large'); await pg.wait_for_timeout(200)
            print('estimate:', await pg.inner_text('#ag-est'))
            before = len(await pg.evaluate('window.__mockCalls'))
            await pg.click('#ag-run')
            await pg.wait_for_function("!document.querySelector('#ag-run').disabled", timeout=60000)
            calls2 = (await pg.evaluate('window.__mockCalls'))[before:]
            from collections import Counter
            print('large-team calls', len(calls2), dict(Counter(calls2)))
            assert len(calls2) == 20, calls2
            ncards = await pg.evaluate("document.querySelectorAll('#view-analysis .ag-card').length")
            print('analysis cards', ncards)
            assert ncards == 11
            await pg.click('button[data-rtab=future]'); await pg.wait_for_timeout(200)
            print('[future, large]', (await pg.inner_text('#view-future')).replace('\n',' | ')[:300])
            if url.startswith('http'):
                await (await pg.query_selector('section[data-view=future]')).screenshot(path='tests/shots/ag_future_large.png')
                await pg.click('button[data-rtab=analysis]'); await pg.wait_for_timeout(200)
                await (await pg.query_selector('section[data-view=analysis]')).screenshot(path='tests/shots/ag_analysis_large.png')
                await pg.click('button[data-rtab=agents]'); await pg.wait_for_timeout(200)
                await (await pg.query_selector('#view-agents')).screenshot(path='tests/shots/ag_agents_large.png')
            marks = await pg.evaluate("document.querySelectorAll('mark.unverified').length")
            print('unverified marks:', marks, 'ERRS', errs[:5])
            assert len(calls) == 11 and marks > 0, 'agent pipeline did not complete'
            assert [e for e in errs if '404' not in e] == [], errs
            await pg.close()
        await b.close()
try:
    asyncio.run(main())
finally:
    SERVER.terminate()

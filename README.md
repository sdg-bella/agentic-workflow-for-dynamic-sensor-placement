# An agentic workflow for dynamic sensor placement

Isabella Yin and Laura P. Schaposnik

A web tool that answers two questions for any spatiotemporal dataset:

- How far can a D-optimal sensor set move from one time window to the next? This is the movement certificate of Paper 1.
- Can that movement be certified *before* the data arrive? This is the forecast-assisted certificate of Paper 2.

Agents are part of the tool itself:

- After the engine computes the numbers, a team of agents reads them and writes the analysis.
- The agents run on different models, each picked for what its role needs.
- A script checks every number the agents write.

## The agent team

| Agent | Model | Job |
| --- | --- | --- |
| Intake | Claude Haiku 5.5 | Reads the uploaded file's profile and suggests settings. The user applies them with one click. |
| Supervisor | Claude Opus 5.5 | Plans the run, briefs the others, and writes *Highlights & summary*. If the proofreader flags a number, it gets one chance to fix it. |
| Certificate, forecast, and data & geometry analysts | Claude Sonnet 5.5 | Each covers one part of the results (*Analysis* tab). |
| Personal analyst | Claude Sonnet 5.5 | Answers the user's own stated goal. |
| Librarian | Claude Haiku 5.5 with tools | Searches a checked library of sources (*Sources* tab). It cannot cite outside it. |
| Expert panel | Claude Opus 5.5 | Three domain experts chosen for the data, writing as simulated voices (*Expert commentary* tab). |
| Critic | Claude Fable 5.2, high effort | Finds overclaims, missed opportunities and future work (*Future work* tab). |
| Proofreader | none (script) | Checks every number against the facts sheet the engine produced. |

On the *Agents* tab the user can set how big the team is: from one agent per role up to five per analyst slice, five critics, three librarians and six expert voices. Each extra agent takes a different angle (skeptic, practitioner, theorist, and so on) and, by default, a different model. Every draft is proofread, and critics' and librarians' lists are merged.

The agents never see raw data. They see only a facts sheet of computed results, and the *Agents* tab shows every prompt.

Where the agents run:

- **Opened as a Claude artifact:** they run on the viewer's own Claude account, after the viewer agrees.
- **Opened anywhere else** (GitHub Pages, a local file): they use the viewer's Anthropic key or an OpenAI-compatible key. The OpenAI-compatible option can give each role a model from another company.

## Contents

| Path | What it is |
| --- | --- |
| `webapp/` | The page: `index.html`, `style.css`, `engine.js` (all mathematics, in a Web Worker), `app.js` (interface), `agents.js` (agent team). `python webapp/build.py` makes a single-file copy in `webapp/dist/`. |
| `python/certify_forecast.py` | Offline pipeline: loaders for `.h5`/`.csv`/`.npy`, movement graph, spatiotemporal transformer, calibration, certificates, and a forecast CSV the page accepts. |
| `python/test_certificate.py` | Reference checks of the theorem and distance margin. |
| `tests/` | `paper_numbers.js` (paper tables), `crosscheck.js` (browser versus Python), `agents_mock.py` (agent pipeline with mock agents), demo data. |
| `paper/` | LaTeX source of the paper. |
| `slides/` | Figures for talks. |
| `CLAUDE.md` | How Claude builds and publishes the artifact from this repo. |

## Run it

```bash
cd webapp && python -m http.server 8000      # then open http://localhost:8000
```

Or run `python webapp/build.py` and open `webapp/dist/index.html` directly (one self-contained file).

GitHub Pages: in *Settings → Pages*, choose *GitHub Actions*. The included workflow then deploys `webapp/` on every push to `main`.

## Tests

```bash
node tests/paper_numbers.js
python python/test_certificate.py
python webapp/build.py && pip install playwright && playwright install chromium && python tests/agents_mock.py
python python/certify_forecast.py --data tests/data/traffic_demo.csv --coords tests/data/traffic_demo_coords.csv --K 4 --out tests/run_traffic
node tests/crosscheck.js tests/run_traffic/transitions.csv
```

## Python pipeline

```bash
pip install -r python/requirements.txt
python python/certify_forecast.py --data metr-la.h5 --dist distances_la_2012.csv --zero-missing --out runs/metr-la
```

Options:

- `--buffer direct`: uses the one-sided buffer. This is a proposal, not yet in Paper 2.
- `--graph-mask`
- `--max-transitions N`
- `--epochs`, `--history`, `--d-model`

## Status

- All numbers in the paper are from synthetic series. The METR-LA and PEMS-BAY rows are marked TODO.
- The agent evaluation protocol in the paper is planned; it has not been run.

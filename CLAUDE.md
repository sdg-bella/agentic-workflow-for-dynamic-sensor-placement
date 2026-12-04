# Notes for Claude working in this repo

This repo is the source of the **Movement certificates** web tool and its paper.
The Claude artifact is built from `webapp/` exactly as it sits in the repo:
no bundler, no framework, five static files.

## Layout

- `webapp/index.html`, `style.css`, `engine.js`, `app.js`, `agents.js`: the page.
  - `engine.js` does all the mathematics. It runs in a Web Worker and is also a CommonJS module for the Node tests.
  - `app.js` holds the interface, parsers and charts. It exposes `window.__certApp` for `agents.js`.
  - `agents.js` holds the in-page agent team: roster, prompts, providers, the proofreader, and the result tabs.
- `webapp/build.py` builds `webapp/dist/index.html`, a single file for offline use or email. Never edit `dist/` by hand.
- `python/` has the offline pipeline and the transformer forecaster (`certify_forecast.py`), plus `test_certificate.py`.
- `tests/`:
  - `paper_numbers.js` reproduces the numbers in the paper.
  - `crosscheck.js` checks that the browser engine matches the Python pipeline.
  - `agents_mock.py` runs the agent pipeline headless with mock agents.
- `paper/` holds the LaTeX paper (`latexmk -pdf main.tex`). `slides/` holds the figures for talks.

## Publishing the artifact

1. Run the checks:
   `node tests/paper_numbers.js`, `python python/test_certificate.py`, `python webapp/build.py && python tests/agents_mock.py`.
2. Declare the capabilities the page uses before publishing code that uses them:
   - `sample`: the agents call Claude on the viewer's account.
   - `downloads`: CSV, JSON and Markdown exports.
3. Publish with `publish_files`, mapping each file to the same path at the root of the artifact:
   - `webapp/index.html` → `index.html`
   - `webapp/style.css` → `style.css`
   - `webapp/engine.js` → `engine.js`
   - `webapp/app.js` → `app.js`
   - `webapp/agents.js` → `agents.js`

   The current artifact is `65d35478-eaff-4266-86f7-0fa0eea4e0d4`. Republish to it rather than creating a new one. Take `base_version` from `get_artifact`. The artifact is shared publicly, so also pass `shared_live: "public"` and `artifact_title` set to its current title from `get_artifact`.
4. GitHub Pages serves the same `webapp/` folder through `.github/workflows/pages.yml`. There, the agents use the viewer's own API key instead of `sample`.

## Rules that keep the science honest

- **Numbers come from `engine.js` only.** Agents receive a facts sheet built by `buildFacts()` and must not compute new figures.
- **Every agent-written number goes through `proofread()`.** Unverified numbers are marked on the page and are never silently dropped.
- **Sources come from `LIBRARY` in `agents.js`.** The librarian cannot cite anything outside it, and the page removes unknown ids. To add a source, add a checked entry.
- **Keep three kinds of claim apart:** guarantee, guarantee on an event, and observation.
- **The one-sided ("direct") buffer is not yet approved by the authors' mentor.** Keep it labelled as a proposal.
- **Do not change model names or roles in `ROLES` without updating the paper's agent table** (`paper/main.tex`, Table "Agents").

## Git

Work on a branch and open a pull request. Do not push to `main`.

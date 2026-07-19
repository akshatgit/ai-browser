# ai-browser

Installed-browser computer-use harness. Drives real Chrome (Playwright) or Firefox (Selenium) with OpenAI computer-use or an Ollama goal agent.

## Setup

```bash
npm install
cp .env.example .env
# edit .env with your keys
```

```bash
OLLAMA_API_KEY=your_ollama_api_key
OPENAI_API_KEY=your_openai_api_key
```

## Run

OpenAI computer-use:

```bash
npm start -- --url https://example.com --task "Summarize the page."
```

Ollama interactive shell:

```bash
npm start -- \
  --provider ollama \
  --model minimax-m3:cloud \
  --browser chrome \
  --url https://example.com
```

```text
browser> /goal summarize this page
browser> /open https://www.wikipedia.org
browser> /quit
```

One-shot goal:

```bash
npm start -- \
  --provider ollama \
  --model minimax-m3:cloud \
  --url https://example.com \
  --goal "Summarize the public page."
```

Headless / no display (Linux):

```bash
xvfb-run -a npm start -- --provider ollama --url https://example.com --goal "..."
```

## E2E

```bash
# Wikipedia multi-step
npm run e2e:wikipedia

# AliExpress cheapest watch under $20 (needs display or xvfb)
xvfb-run -a npm run e2e:aliexpress

# VH31 parts build: movement + hands + case + dial
xvfb-run -a npm run e2e:vh31
```

## Options

| Flag | Description |
|------|-------------|
| `--url` | Start URL |
| `--task` / `--goal` | One-shot task |
| `--provider` | `openai` or `ollama` |
| `--model` | Model id |
| `--browser` | `chrome` (default) or `firefox` |
| `--headless` | No visible window |
| `--max-steps` | Max agent turns |
| `--allowed-hosts` | Comma-separated host allowlist |
| `--user-data-dir` | Persistent browser profile |
| `--trace-file` | JSONL observation/decision log |
| `--result-file` | Final answer output path |

## Notes

- Chrome is recommended. Ollama mode uses the accessibility tree + product DOM scrape + optional screenshots (vision models).
- AliExpress e2e uses humanized slide-CAPTCHA solving, stealth Chrome flags, and cookie warm-up.
- Do not commit `.env`. Copy from `.env.example`.
- Keep a human in the loop for purchases, credentials, and destructive actions.

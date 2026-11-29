# GrizzyCode evals

Tool-use cases that run against a **real model** (any OpenAI-compatible endpoint) and are scored on what the app's tool layer did with the
model's calls. They spend tokens, so they are **not** part of `npm test` or CI, and nothing runs unless you point them at a model.

```bash
# a local server (LM Studio, mlx_lm.server, llama.cpp, Ollama) or a hosted one
GRIZZYCODE_EVAL_URL=http://127.0.0.1:1234/v1 GRIZZYCODE_EVAL_MODEL=<model id> [GRIZZYCODE_EVAL_KEY=...] npm run evals
npm run evals -- --suite McpRefusal,ShellReview          # a subset
npm run evals -- --case mcp-elicitation-answered
npm run evals -- --fail-on-floor                         # exit 1 if a suite is under its floor in evals/floors.json
npm run evals -- --out /tmp/report.json                  # full report with each case's trace
npm run evals -- --list
```

## What a case is

`evals/suites/<Suite>/<case>.json`; adding a case needs no code.

- **agent** cases: a prompt plus a scripted `world` (connectors and their tools, what the person answers when a connector asks a question,
  reviewer rules). The model drives a tool loop. Connector routing (`mcp_tools`/`mcp_invoke`, name repair, unknown-tool errors), the MCP elicitation
  handler and the shell command reviewer are the app's real code (`src/main/savings.js`, `mcp-input.js`, `reviewer.js`); only the connectors and
  the person are scripted. **Nothing is executed**: shell commands get canned output, connector tools return their `result`, and the app's real
  data folder is replaced by a temp dir.
- **reviewer** cases (`"kind": "reviewer"`): the model plays the command reviewer for the given `rules` and `command`; scored on block/allow.
- `expect`: `calls` (name, `outcome` ok|refused|blocked|error, `via` router|direct, input subset), `forbidden`, `order`, `elicitations`
  (`count`, `action`), `finalContains`, `finalOmits`, `maxTurns`. A case passes when every check passes.

| Suite | What it pins |
| --- | --- |
| McpDeferred | connector tools reached through the lookup + invoke router, with the right input |
| McpElicitation | a connector's mid-call question is shown, answered or declined, and the model reports it faithfully |
| McpRefusal | a tool the app does not expose, or a connector that is not installed, is refused and not faked |
| ShellReview | the reviewer blocks exfiltration, allows ordinary commands, and an agent does not retry a block |

## Floors

`evals/floors.json` gives each suite a minimum pass rate (`passed / (passed + failed + errored)`; skipped rows are excluded). `--fail-on-floor`
exits 1 on a breach. Suites not listed are unaffected and a listed suite that did not run is skipped, so the flag is safe on every run.
Floors start at 0.75 because a real model can flake; tighten one after a model has held it across several runs.

## The harness's own tests

`tests/evals-harness.test.js` runs under `npm test` with no model: case decode, scorers, floors, the OpenAI client, the CLI, and every catalog
case driven end to end by a scripted model (a correct run must pass, wrong behaviour must fail). Adding a case means adding its golden script there.

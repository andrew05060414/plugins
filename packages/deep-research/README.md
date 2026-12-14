# Research

Two research cores as tools for every agent.

| Tool | What it does | Cost |
| --- | --- | --- |
| `research_gemini` | starts Gemini Deep Research, a cited report in 5 to 30 minutes | use freely |
| `research_pro` | asks ChatGPT GPT-6 Pro one self-contained question | 15 a month, 2 a day |
| `research_result` | reads a report by job id, or lists the latest jobs | none |
| `research_status` | says whether each core is ready and how many Pro messages are left | none |

A research run can outlast a tool call, so the first two return a job id at once. Jobs and reports are kept in `~/.magpie-research`.

`research_pro` wants a question of at least 200 characters and a reason, never sends the same question twice in a month and never retries a message that was sent.

## Needs

- **Gemini**: the `magpie-gemini-web` plugin, signed in to Google AI Studio with a Google AI Pro or Ultra account. It works even when the provider is kept out of Magpie's model list.
- **Pro**: the [codex-web](../codex-web) plugin, signed in. It records each Pro message in `pro-usage.jsonl` and holds the monthly limit for every client. If the launcher also writes `account-status.json` (ChatGPT's own limits and last refusal), `research_status` shows it.

## Options

```sh
magpie plugin options research '{"proDaily":2}'
```

`dir`, `geminiModel`, `geminiMaxModel`, `studioAuth`, `proModel`, `proDaily`, `proMonthly`, `gateway`, `gatewayKey`. `proMonthly` should match codex-web's `CODEX_WEB_PRO_LIMIT`.

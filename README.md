# auto-retry

When a model request fails with a rate limit, an exhausted usage window, an overloaded API or a server error, auto-retry waits, shows a countdown in the row above the prompt and in the Auto-retry pane, then resumes the main conversation with a short prompt. Subagents that stopped on the same limit get one wait and are continued by id. Use /retry status, cancel, now, on, off, open or demo [seconds]. After the short backoff attempts run out, it checks the usage windows once more and waits for a nearly full one to reset; otherwise it keeps retrying once a minute, a dropped connection included, until the longest wait (6 hours by default) has passed. Fatal errors such as authentication or billing are never retried.

## Install

```bash
claude plugin marketplace add flaviomartil/auto-retry
claude plugin install auto-retry@ai-harness-auto-retry
```

## Resuming and the harness plugin

auto-retry owns resuming. When a request fails on a usage limit, a rate limit, an overloaded API or a server error, it waits and then resumes the main conversation or the subagent itself, so the harness plugin must not resume the same failure. Keep the harness option `autoResume` off. auto-retry yields to any other plugin that resumes the main conversation first: its wait closes with the outcome "resumed by <plugin>" and nothing is sent.

# Workflow

Workflow is a local task board and session operations layer for Paseo. It turns Paseo agent sessions into a trackable workflow: tasks with owners and dependencies, goals with turn budgets and milestones, agent-to-agent messages with delivery receipts, and automatic follow-up when a turn fails silently.

## How it works

All workflow state is appended to `~/.paseo/workflow/events.jsonl`. A snapshot plus tail reader keeps the board fast without replaying the whole log, and every other file (tasks, jobs, goals, relay audit) is a projection or configuration on top of that log. Nothing is sent to an external service.

## Setup

Requires Paseo 0.15.3 or newer. No account is needed. Optional balance and summary cards read provider API keys from `~/.paseo/secrets.json` (`keys.deepseek`, `keys.kimi`, `keys.glm`); leaving them empty only disables those cards. On Windows, `bin/secure-paseo.ps1` limits `config.json`, `usage-widget.json`, `secrets.json`, `agents/`, and `workflow/` to the current user and SYSTEM.

## What you get

- Task board tools for agents: create, claim, update, finish, deliver, and leave messages (`wf_task_*`).
- Goal tracking with turn budgets, milestones, ETA, optional auto-drive, and unattended mode switching.
- A sidebar monitor, session export (Markdown, HTML, JSON), and a board view.
- Relay: when a turn ends with no output or a provider error, the task can be handed to a healthy provider with a cooldown and attempt limit.
- Watchdog: detects sessions stuck in `running` outside a turn; dry-run by default.
- Provider health circuit breaker by provider and model, with CLI inspection and reset.
- State and compatibility self-checks: `node bin/wf.mjs state status|map|check`, `node bin/wf.mjs compat`, and `npm run verify`.

## Limits

Relay and watchdog act on local Paseo data only; watchdog interventions require explicit configuration and are off by default. Cost figures are estimates from provider APIs. The plugin is designed for a single local user; the Windows ACL helper is not part of the shared board logic.

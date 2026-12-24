# AgentFlow 3.0

[![npm version](https://img.shields.io/npm/v/@argustech/agentflow.svg?label=npm&color=D97706)](https://www.npmjs.com/package/@argustech/agentflow)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![CI](https://github.com/harun-yardimci/agentflow/actions/workflows/ci.yml/badge.svg)](https://github.com/harun-yardimci/agentflow/actions/workflows/ci.yml)
[![Node.js Version](https://img.shields.io/node/v/@argustech/agentflow.svg)](https://nodejs.org)

**Autonomous AI Project Generation Factory.** AgentFlow 3.0 orchestrates parallel teams of CLI coding agents (Claude Code, Codex CLI, Gemini CLI, and Antigravity CLI) through frozen specification contracts, hard verification gates, self-healing loops, crash-resilient durable execution, live AST dependency graphs, Docker sandboxing, and closed-loop GitHub PR automation — monitored from the **Obsidian Energy Reactor HUD** or programmatically over **MCP**.

## Run It

```bash
npx @argustech/agentflow
```

Open [http://localhost:3100](http://localhost:3100). No external broker or cloud lock-in — SQLite persistence, git worktrees, and the full dashboard start on port `3100`.

## What's New in AgentFlow 3.0

### Autonomous Engine & Reliability
- **SQLite Durable Execution Queue:** Worker leases, periodic heartbeats, live stale-lease watchdog, and automatic crash/restart recovery preserving existing git worktrees and CLI sessions.
- **Cross-Provider Auto-Failover & Adaptive Model Router:** Complexity + budget-aware model tiering (`fast` / `balanced` / `deep`), empirical `pass@1` telemetry tracking, provider cooldown isolation, and automatic cross-provider failover on rate-limits, auth expiry, or terminal errors.
- **Wave-End Dynamic Re-Planner:** After each stage completes, inspects actual git diffs, `.agentflow/REPO_MAP.md`, and Blackboard entries to refine, add, or cancel remaining queued tasks before the next wave starts.
- **Conflict-Aware Scheduler & Strict Scope Guard:** Automatically serializes sibling tasks with overlapping `ownedPaths`, audits post-run git diffs against pre-run `HEAD`, and triggers scope self-healing in `strict` mode.
- **Mid-Run Interrupt & Steer + Live Worktree Diff:** Inspect uncommitted git diffs while an agent is running and interrupt/redirect it cleanly on the same worktree/session without losing valid progress.
- **Worktree retention** keeps task branches and checks local worktrees on startup and daily. For completed tasks in completed pipelines the review window is 24 hours from the last recorded run completion. Archived tasks retain the five-day window from archival. Automatic removal requires the expected checkout and a task branch merged into the configured local base branch. Locked, detached and locally modified checkouts are preserved, including ignored files except the project's shared dependency symlink. Cherry-picked changes alone do not establish a merge.

### Code Intelligence, QA & Security
- **TypeScript AST Repo-Map & Bidirectional Import Graph:** Extracts exact exported signatures, API routes, `imports`, and reverse callers (`importedBy`) into `.agentflow/REPO_MAP.md`, injecting 1-hop caller awareness into task prompts.
- **BM25 Semantic Retrieval:** Ranks cross-project Playbook lessons and Blackboard entries by semantic relevance.
- **Live Stream Guardrail Policy Watcher:** Inspects live Claude, Codex, and Gemini `stream-json` tool calls in real time and immediately aborts `block`-severity actions (e.g., `git push --force`, destructive resets, protected secret paths).
- **Agent-Level Docker Sandbox (`docker/Dockerfile.sandbox`):** Runs coding CLIs inside hardened ephemeral containers (`--cap-drop ALL`, `no-new-privileges`, CPU/RAM/PID limits, allowlisted API key names without argv leakage, safe git worktree mounts). Build locally with `npm run sandbox:build` or directly from **Settings → Autonomy & Guardrails**.
- **Worktree-Isolated E2E QA, Interactive Flows & Vision Self-Heal:** Boots each worktree on a free loopback port, executes multi-step `SPEC.md` E2E user journeys (`goto`, `fill`, `click`, `assert_url`, `assert_text`) via Playwright (with graceful HTTP fallback), and feeds failure screenshots into Vision Self-Heal prompts.
- **Remote Server Security:** Optional constant-time Bearer / `HttpOnly` cookie session authentication (`AGENTFLOW_API_TOKEN` or Settings token rotation) and configurable `remote_allowed_origins` for safe VPS/LAN deployment.

### Delivery & Evaluation
- **Zero-to-Deploy Factory Bootstrap:** Scaffolds new projects with `.agentflow/SPEC.md`, stack-matched `.github/workflows/ci.yml`, and one-click `gh repo create` + Auto-Merge Train + PR creation.
- **Closed-Loop PR Review & CI Feedback:** Listens to GitHub `pull_request_review`, `pull_request_review_comment`, `check_run`, and `workflow_run` webhooks (or local `gh` sync), spawns bounded fixer tasks, merges back, and pushes fixes to the PR branch.
- **Factory Eval Harness & Live LLM Benchmark Runner:** Includes a zero-cost deterministic 7-case core autonomy suite plus reproducible isolated git benchmarks (`bench-invoice-calc`, `bench-lru-cache`, `bench-bugfix-race`) to compare real CLI models empirically.

### Obsidian Energy Reactor HUD
- **Reactor + Flow Graph (DAG):** Live energy-stream workspace with role-aware kinetic cards, one-click Flow Graph view, unified Obsidian modals, and a docked bottom **Logs** console.
- **4 Focused Modes:** `Reactor`, `Spec & Gates`, `Delivery` (Live Preview + GitHub/Merge Train), and `All Factories` (multi-factory command deck + live SSE stream).

## Install

### Requirements
- Node.js `^20.19.0` or `>=22.12.0`
- Git
- At least one supported AI CLI (`claude`, `codex`, `gemini`, or `agy`)
- Optional: Docker Desktop / OrbStack (for container sandboxing), `gh` CLI (for GitHub repo/PR automation), Playwright Chromium (`npm i -D playwright && npx playwright install chromium`) for interactive screenshots & E2E flows.

### From npm

```bash
npx @argustech/agentflow

# Or install globally
npm install -g @argustech/agentflow
agentflow
```

### From source

```bash
git clone https://github.com/harun-yardimci/agentflow.git
cd agentflow
npm install
npm run dev
```

### Development Commands

```bash
npm run dev           # Frontend + backend with hot reload
npm run lint          # ESLint + strict client/server TypeScript checks
npm test              # Full Vitest suite
npm run build         # Production client + runtime bundle
npm run sandbox:build # Build hardened CLI Agent Docker Sandbox image
npm run mcp           # MCP server over stdio
npm start             # Production server (from source)
```

### Authenticate Docker agents

Build the agent image with `npm run sandbox:build`, then enable **Agent-Level Container Sandbox** in **Settings → Autonomy & Guardrails**. Select CLI mode for the provider. Enable the separate gate sandbox to run verification commands in Docker too.

For API authentication, set the selected CLI's environment variables before starting AgentFlow. Codex uses `CODEX_API_KEY` or `OPENAI_API_KEY`. Claude Code uses `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. Explicit credentials take priority over login sharing.

For trusted local Claude Code projects on macOS, use the default Claude profile and a local Docker socket. After building AgentFlow, run the following from the server account.

```bash
claude auth status
AGENTFLOW_DOCKER_CLAUDE_LOGIN=1 npm start
```

This opt-in mode reads the current Claude Code login from macOS Keychain at each Claude agent launch. AgentFlow sends only the short-lived access token over standard input to the local `agentflow-sandbox:3.0` image. The refresh token stays on the Mac. **Processes in the container can read the access token.** Use only trusted projects, images and users. For an expired login, renew it on the Mac and retry. If your CLI stores credentials differently or you use a custom `CLAUDE_CONFIG_DIR`, use [Claude Code's documented setup-token flow](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token) and set `CLAUDE_CODE_OAUTH_TOKEN` instead.

For trusted local Codex projects, you can opt into sharing a file-based ChatGPT login. After building AgentFlow, run the following from the server account.

```bash
codex login status
AGENTFLOW_DOCKER_CODEX_LOGIN=1 npm start
```

This mounts only `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) read-only into Codex containers using the local `agentflow-sandbox:3.0` image. **Processes inside the agent can read the credentials.** Use this only with a trusted Docker daemon, image, projects and users. Login sharing is off by default and API keys take priority. Verification containers receive no login mount. If the login expires, renew it on the host with `codex login` and retry the task.

## Supported Agent CLIs

- **Claude Code:** `npm install -g @anthropic-ai/claude-code`
- **Codex CLI:** `npm install -g @openai/codex`
- **Gemini CLI:** `npm install -g @google/gemini-cli`
- **Antigravity CLI (`agy`):** Google's CLI agent runtime

## MCP Usage

```bash
claude mcp add agentflow --env AGENTFLOW_PORT=3100 -- npx @argustech/agentflow mcp
```

### Key MCP Tools

| Tool | Description |
|------|-------------|
| `list_pipelines` / `get_pipeline` / `create_pipeline` / `run_pipeline` | Manage and execute factories |
| `add_task` / `approve_task` / `reject_task` / `move_task` / `complete_task` | Task lifecycle control |
| `steer_task` | Interrupt an active task cleanly mid-run and resume with a steering directive |
| `get_durable_queue_status` | Inspect SQLite Durable Execution Queue leases and counts |
| `get_repo_map` | Generate/read the live AST symbol & dependency Repo-Map |
| `trigger_dynamic_replan` | Run Wave-End Dynamic Re-Planner against downstream queued tasks |
| `get_eval_scorecard` | Inspect empirical `pass@1` stats or run the core Eval Harness |
| `sync_pr_feedback` / `provision_github_repo` | Sync PR review/CI failures or provision a GitHub repo + CI workflow |
| `deliver_pull_request` / `get_delivery` / `set_delivery_follow_up` | Open the delivery PR, then let AgentFlow fix its CI and merge it |
| `list_deployments` | Read the latest deployments, their result and output |
| `send_director_directive` / `list_blackboard` / `upsert_blackboard` | Steer factories and share cross-agent blackboard memory |
| `list_playbooks` / `record_playbook` / `list_task_checkpoints` / `fork_task_checkpoint` | Episodic playbooks and git checkpoint time-travel |

## Remote VPS / LAN Configuration

By default AgentFlow binds strictly to `127.0.0.1`. To expose AgentFlow on a LAN or VPS over HTTPS:

```bash
export AGENTFLOW_HOST=0.0.0.0
export AGENTFLOW_API_TOKEN="af_live_replace_with_strong_random_secret"
export AGENTFLOW_ALLOWED_ORIGINS="https://factory.yourdomain.com"
agentflow
```

All `/api/*` and `/mcp/*` routes require `Authorization: Bearer <token>`, `X-AgentFlow-Token`, or an authenticated `HttpOnly` dashboard session cookie (except `/api/health`, `/api/auth/*`, and HMAC-verified `/api/webhooks/*`).

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3100` | AgentFlow app port |
| `AGENTFLOW_HOST` | `127.0.0.1` | Bind host (`0.0.0.0` requires API token auth) |
| `AGENTFLOW_API_TOKEN` | — | Static API token (overrides encrypted DB token) |
| `AGENTFLOW_ALLOWED_ORIGINS` | — | Comma-separated remote CORS origins |
| `AGENTFLOW_PORT` | `3100` | App port hint for MCP clients |
| `AGENTFLOW_DB_PATH` | `~/.agentflow/agentflow.db` | SQLite database path |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | — | Telegram notifications |
| `SLACK_WEBHOOK_URL` / `SLACK_BOT_TOKEN` / `SLACK_CHANNEL` | — | Slack notifications |

## License

AgentFlow core is licensed under [Apache-2.0](LICENSE).

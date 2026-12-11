---
name: codex-overseer
description: >-
  On-demand overseer workflow for delegating coding, refactoring, debugging,
  testing, or read-only code review tasks to the official OpenAI Codex CLI via
  this plugin's MCP proxy and sidebar monitor. Trigger ONLY when the user
  explicitly asks to use Codex, delegate/assign work to Codex, whip/follow up
  on a Codex job, open the Codex monitor panel.
---

# Codex Overseer Workflow

Use this skill only when the user explicitly asks to delegate work to Codex,
follow up on an existing Codex task, run a Codex-assisted review, open the
Codex monitor panel.

Use this plugin's mounted MCP tools by the tool names below. Antigravity
automatically namespaces the server using the plugin's install directory name,
so locate the tools in the current tool list whether the directory is named
`codex-under-antigravity`, `agy-whip-codex`, or something else. The plugin proxies the
official native `codex app-server --stdio` runtime, applies the user's saved
settings (initially `gpt-6.2-sol` with `high` reasoning effort), enforces the
sidebar sandbox ceiling on every turn, and streams live progress into the side
pane.

## Mounted MCP Tools

- Pass `session_id` from the current Antigravity `Conversation ID` in `<user_information>` when opening the monitor, dispatching, listing jobs, or looking up an individual job. This scopes the monitor and job lookups to the current conversation.
- `open_codex_monitor` opens or refreshes the sidebar monitor (`Codex CLI`) bound to `session_id`.
  - Call `open_codex_monitor(session_id=<Conversation ID>)` before composing the first `codex_dispatch` prompt in a conversation. This binds the side pane. If the user requests live monitoring for a running job, call it with the same Conversation ID.
- `codex_dispatch`: Starts a new Codex thread and turn. Along with `prompt` and `session_id`, accepts `title`, `cwd`, `sandbox`, `model`, `reasoning_effort`, `developer_instructions`, `wait_seconds`, `agent_name`, and `worktree`.
  - Omit `model` and `reasoning_effort` unless the user asks for a one-off override.
  - Pass `sandbox: "read-only"` for research or Code Review requests.
- `codex_whip`: Sends a follow-up turn on an existing Codex thread (`job_id`, `session_id`, `prompt`, optional `model`, `reasoning_effort`, `wait_seconds`), reapplies the current sandbox ceiling, and increments the whip counter.
- `codex_status`: Reads the job status, final Codex response, and frozen `git diff --stat`. Omit `job_id` to list jobs.
- `codex_trace(job_id, ...)` reads timestamped execution events on demand. When you need to verify what Codex executed, pass `types: ["cmd", "patch", "tool", "search", "error"]` to inspect commands, exit codes, touched file paths, tool calls, and errors. Pass the returned `next_offset` as `offset` to read the next page. The default `limit` is 30 and the maximum is 100.
- `codex_abort`: Sends a native `turn/interrupt` signal to stop a running job.
- `codex_worktree_cleanup(job_id, session_id, force?)` removes a terminal job's detached worktree. Use `force` only when the user has authorized discarding any remaining changes.

## Parallel Delegation

1. Identify independent work, assign file ownership, and include the shared interfaces and required checks in each prompt.
2. Dispatch each slice with the same `session_id`, a distinct `agent_name`, and `wait_seconds: 0`. Set `worktree: true` for concurrent Git writers. Each writer starts at the repository's committed `HEAD` in a detached worktree. Include any required uncommitted context in the task specification. Read-only jobs and non-Git directories skip worktree creation.
3. Wait on all current turns in one command. Use `--mode any` to review whichever finishes first or `--mode all` for a shared checkpoint.

   ```text
   node <waiter-path> --data-dir <data-dir> --jobs cx_backend:0,cx_frontend:0 --mode any
   ```

   Reuse the waiter path and data directory from the dispatch response.
4. Inspect each worktree's changes, integrate them into the original repository, and verify the combined result. Run `codex_worktree_cleanup` after merging. Git refuses to remove a dirty worktree by default.

## Wait for Completion

1. If `codex_dispatch` or `codex_whip` returns `status: running`, copy the complete `node .../scripts/wait-job.mjs --data-dir ... --job ... --whip ...` command from the reply. The whip number selects the current turn's completion signal. The waiter defaults to `--timeout 1800` (30 min); append `--timeout <sec>` (or `--timeout 0` for no wall-clock timeout) for longer jobs, and optional `--stall-timeout <sec>` to wake early if a job emits no events for that long.
2. Run the command in the background with Antigravity's `run_command`, using `WaitMsBeforeAsync=500` and `NotificationTimeoutSeconds=1800` (matching the waiter timeout instead of frequent mid-run idle wakeups, which waste context and add transient upstream API failure surface while Codex is working normally).
3. Stop calling tools and wait for Antigravity's reactive completion notification.
4. The waiter exits cleanly with code `0` and prints a JSON payload on stdout for every non-fatal outcome:
   - Terminal status (`completed`, `failed`, `aborted`) or multi-job completion: call `codex_status(job_id, session_id)` once to read the final result.
   - `trigger: "timeout"` (`stillRunning: true`), `trigger: "stalled"`, `trigger: "owner_exited"`, or `trigger: "superseded"`: call `codex_status(job_id, session_id)` (and `codex_trace` if stalled) once; if the job is still legitimately running, start a new waiter (with a higher `--timeout` if needed). Only invalid arguments or fatal I/O errors exit with code `1`.

## Choose the Right Track

### Track A: Read-Only Code Review / Investigation
1. Frame the review scope clearly (`cwd`, exact files to inspect, focus areas, and explicit instruction NOT to modify files).
2. Call `codex_dispatch` with `sandbox: "read-only"`.
3. If the job is still running, use the completion waiter above.
4. Verify key findings yourself against the code, then present a concise prioritized summary to the user. **Stop here unless the user asks you to fix the findings.**

### Track B: Implementation / Refactoring / Bug Fixing
1. **Frame before dispatching**: Read the relevant files yourself first and write a crisp spec (Goal, Scope/Files, Constraints, Verification commands).
   - **Sandbox & Heavy-Execution Split**: When a task relies on outside-workspace binaries/venvs (such as WindowsApps/external Python or FFmpeg paths restricted inside `workspace-write`) or long CPU-heavy renders/builds, let Codex focus on code implementation plus a fast smoke/preview check, and run the heavy external-binary execution yourself outside the sandbox (or state exact sandbox-safe commands up front).
2. **Dispatch.** Call `codex_dispatch` with a clear `title` and absolute `cwd`. If the job is still running, use the completion waiter above.
3. **Independent Verification**: Never blindly trust Codex's self-report. Inspect `git diff`, read modified files, and run tests/build/lint yourself.
4. **Bounded Whip Loop.** If verification finds bugs, missing edge cases, or failing tests, call `codex_whip(job_id, session_id, prompt)` with concrete evidence (exact file/line issues, error output, acceptance criteria). Use the completion waiter for each round that runs in the background.
   - **Stop-loss**: At most **2–3 rework rounds** (`whip_count <= 3`). If still stuck after 3 rounds, stop whipping and either take over directly or report the blocker to the user.
5. **Handoff**: Summarize what changed, how many whip rounds were used, and your verification results.

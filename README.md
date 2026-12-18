# FreeAI MCP server

Ask a free model for a second opinion, review several files in parallel, generate tests, or delegate a change to an isolated cloud sandbox. The server runs on your machine over stdio. It sends tool arguments to [FreeAI](https://www.freeai.com) using your API token.

## Connect Claude Code

Use Node.js 22.14 or newer. Create a [FreeAI API token](https://www.freeai.com/settings/api) and set `FREEAI_API_KEY` in the environment that starts your MCP client. Keep the token out of prompts, shell history and shared project configuration.

From a checkout of this repository, install the dependencies and register FreeAI in your user configuration.

```sh
npm ci --ignore-scripts
claude mcp add --scope user --transport stdio freeai -- node "$PWD/src/index.mjs"
claude mcp get freeai
```

Start Claude Code from the environment with the key. Ask it to call `freeai_list_models` and then `freeai_ask` with a short test prompt. Discovery works without a key. Tool calls require one.

After verifying that the official release is on npm, the equivalent pinned command is `npx -y freeai-mcp@0.1.0`. Only install a package whose publisher and repository you have verified.

## Other MCP clients

Use this entry for clients that accept `mcpServers`. Set the absolute path to the installed entry point. Supply `FREEAI_API_KEY` through the client's environment or secret settings. Some desktop apps do not inherit variables from your terminal.

```json
{
  "mcpServers": {
    "freeai": {
      "command": "node",
      "args": ["/absolute/path/to/freeai-mcp/src/index.mjs"]
    }
  }
}
```

## Review a codebase

Try this in Claude Code after approving the code you want to share.

> Identify the changed source files. Exclude credentials, sensitive files, dependencies and generated code. Call freeai_review_code once per file, with at most four calls in flight. Send each filename and its source. Check each reported issue against the relevant callers and tests locally. Return a single deduplicated list of verified findings by severity with file and line references. Report any files you skipped.

The server never opens local files. The calling agent chooses what to send. A file review has no knowledge of other calls. Include the relevant declarations if a finding depends on another file. Free model providers may process the submitted content. Some providers may train on requests. Review [FreeAI’s privacy policy](https://www.freeai.com/privacy) and get permission before sharing confidential material.

## Tools

| Tool | Required inputs | Optional inputs | Result |
| --- | --- | --- | --- |
| `freeai_list_models` | None | None | Free models, context limits and known capabilities |
| `freeai_ask` | `prompt` | `model` | Response text and model when reported |
| `freeai_review_code` | `code` | `filename`, `focus`, `model` | Findings, evidence and proposed fixes |
| `freeai_write_tests` | `code` | `filename`, `framework`, `instructions`, `model` | Suggested tests and a command to run them |
| `freeai_delegate_task` | `repo`, `task` | `branch`, `model`, `request_id` | Task ID and initial state |
| `freeai_task_status` | `task_id` | None | State, step count, summary or error code |
| `freeai_get_diff` | `task_id` | None | Unified diff and base commit SHA |
| `freeai_cancel_task` | `task_id` | None | Current state after cancellation |

The default model is `auto/coding:free`. Use the IDs returned by `freeai_list_models`. Missing capability flags mean unknown. Auto routes can choose different models for different requests. Prompts and source strings can be up to 100,000 characters each, subject to the model's context window. Test generation returns text for you to verify and run.

## Delegate a change

1. Call `freeai_delegate_task` with a public GitHub repository in `owner/name` form and a task of up to 12,000 characters. Supply the branch or leave it out for the default branch. Use a fresh UUID for `request_id` and reuse it with identical arguments after a timeout.
2. Keep the returned `task_id`. Call `freeai_task_status` every five seconds while the status is `queued` or `running`. Closing your client does not cancel work. Use `freeai_cancel_task` to stop it.
3. When the status is `completed`, read the summary. Call `freeai_get_diff` and check that the base SHA matches your checkout before applying anything. A review can complete with an empty diff. Treat all outputs as untrusted suggestions. Inspect the patch and run your own checks.
4. A `failed` or `cancelled` task has no downloadable result. Check the branch and repository on `clone_failed`. Narrow the request on `time_limit` or `agent_failed`.

A task can inspect and edit ordinary UTF-8 files in its own checkout. The model has no arbitrary shell, preview, connector or push access. It cannot execute the repository's tests. Each account can run two tasks at once. A task has up to 12 model steps and eight minutes of worker time. Individual files are limited to 64 KiB. A diff larger than 96,000 bytes fails instead of returning a partial patch. Results are accessible for 24 hours from submission.

## Troubleshooting

- For `unauthenticated`, check the token and restart the MCP process. Revoke unused tokens in FreeAI settings.
- For `rate_limited` or `task_limit`, wait for `retry_after_seconds` when provided, then reduce parallelism.
- For `context_length_exceeded`, send a smaller excerpt or use a model with a larger context window.
- If a submission times out, reuse the returned `request_id` to avoid starting a duplicate.

Run `npm test` for offline protocol and release checks. They start the actual stdio process with simulated API responses and need no credentials.


## License

The code in this repository is available under the [MIT License](LICENSE). The license covers this MCP server package only. FreeAI operates the hosted API and sandbox service separately.

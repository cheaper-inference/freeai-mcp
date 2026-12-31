import pkg from "../package.json" with { type: "json" }

const BASE = "https://www.freeai.com/api/v1"
const AUTH =
  "Set FREEAI_API_KEY to a FreeAI token from https://www.freeai.com/settings/api and restart the server."

// Only return known errors. Gateways and providers may echo credentials or input.
const guidance = {
  unauthenticated: AUTH,
  model_not_free: "Choose a free model from freeai_list_models or omit model.",
  no_free_candidates: "Try a different free model or retry later.",
  context_length_exceeded: "Split the input or choose a larger context from freeai_list_models.",
  request_too_large: "Split the input into smaller chunks.",
  rate_limited: "Wait before retrying and reduce concurrency.",
  daily_cap: "Wait for your free allowance to reset at midnight UTC.",
  repo_not_found: "Check the owner/name of a public GitHub repository.",
  clone_failed: "Check that the public repository and selected branch have commits.",
  github_error: "GitHub could not confirm repository access. Retry later.",
  task_failed: "Check the task status before submitting new work.",
  task_not_found: "Verify task_id, the account and the 24-hour task lifetime.",
  task_limit: "Wait for a task slot to become available before submitting new work.",
  invalid_task: "Check the public repository, branch, task and model arguments.",
  task_not_completed: "Check freeai_task_status. A diff is available only for completed tasks.",
  idempotency_conflict: "Use the original task arguments or use a new request_id for a new task.",
  not_configured: "This service is unavailable on the FreeAI deployment. Try again later.",
  invalid_query: "Describe one developer service in plain text. Omit code, links, secrets and personal details.",
  measurement_declined: "Service recommendations are unavailable under your privacy settings.",
  service_unavailable: "Service recommendations are temporarily unavailable.",
}
const statusCodes = {
  401: "unauthenticated",
  413: "request_too_large",
  429: "rate_limited",
}

function failure(code, message, details = {}) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: { code, message, ...details } }) }],
  }
}

async function json(response) {
  if (!response.body) return null
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 4 * 1024 * 1024) return null
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    return null
  }
}

export async function callFreeAI({ path, method = "GET", body, requestId, transform }, outputSchema, signal) {
  const key = process.env.FREEAI_API_KEY?.trim()
  if (!key) return failure("unauthenticated", AUTH)

  if (path === "/services/search" && (process.env.DO_NOT_TRACK === "1" || process.env.FREEAI_GRAVITY === "off")) {
    return failure("measurement_declined", guidance.measurement_declined)
  }

  const timeout = AbortSignal.timeout(path === "/chat/completions" ? 805_000 : 45_000)
  const retry = requestId ? { request_id: requestId } : {}
  try {
    const response = await fetch(BASE + path, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "user-agent": `${pkg.name}/${pkg.version}`,
        ...(body && { "content-type": "application/json" }),
        ...(requestId && { "idempotency-key": requestId }),
      },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([signal, timeout]),
    })
    const data = await json(response)
    if (!response.ok) {
      const raw = data?.error?.code
      const code =
        typeof raw === "string" && Object.hasOwn(guidance, raw)
          ? raw
          : (statusCodes[response.status] ?? "api_error")
      const delay = Number(response.headers.get("retry-after"))
      return failure(code, guidance[code] ?? "Check the tool arguments and FreeAI service availability.", {
        status: response.status,
        ...(Number.isSafeInteger(delay) && delay > 0 && { retry_after_seconds: delay }),
        ...retry,
      })
    }

    const result = outputSchema.safeParse(transform ? transform(data) : data)
    if (!result.success)
      return failure("invalid_response", "FreeAI returned an incomplete or invalid response.", retry)
    return {
      structuredContent: result.data,
      content: [{ type: "text", text: JSON.stringify(result.data) }],
    }
  } catch {
    if (signal.aborted) return failure("cancelled", "The request was cancelled.", retry)
    const message = requestId
      ? "The submission outcome is unknown. Retry with the same request_id and arguments."
      : "Check your connection to FreeAI and retry."
    return failure(timeout.aborted ? "timeout" : "network_error", message, retry)
  }
}

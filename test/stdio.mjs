import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { on } from "node:events"
import { createInterface } from "node:readline"
import { test } from "node:test"
import pkg from "../package.json" with { type: "json" }

// Only replace the API. The real server speaks MCP over its stdin/stdout pipes.
// The harness can delay and reorder responses without listening on any ports.
function intercept() {
  let id = 0
  globalThis.fetch = (url, options) =>
    new Promise((resolve, reject) => {
      const n = ++id
      const complete = (message) => {
        if (message.n !== n) return
        process.off("message", complete)
        if (message.error) return reject(new Error(message.error))
        resolve(Response.json(message.body, message.init))
      }
      process.on("message", complete)
      options.signal.addEventListener(
        "abort",
        () => {
          process.off("message", complete)
          process.send({ aborted: n })
          reject(options.signal.reason)
        },
        { once: true }
      )
      process.send({ n, url, ...options })
    })
}

const token = "fai_test-credential-do-not-echo"
const base = "https://www.freeai.com/api/v1"
const sample = { repo: "owner/repo", task: "Fix missing check", branch: "release/1.1" }
const options = { timeout: 10_000 }

async function connect(t, key = token, modern = false, env = {}) {
  const preload = "data:text/javascript," + encodeURIComponent(`(${intercept})()`)
  const child = fork(new URL("../src/index.mjs", import.meta.url), [], {
    silent: true,
    env: { FREEAI_API_KEY: key, ...env },
    execArgv: ["--import", preload],
  })
  const requests = on(child, "message")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let stderr = ""
  child.stderr.on("data", (value) => {
    stderr += value
  })
  t.after(() => {
    child.kill()
    assert.equal(stderr, "")
  })
  const metadata = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  }
  function send(method, params, id) {
    if (modern) params = { ...params, _meta: metadata }
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n")
  }
  async function result(id) {
    const line = (await lines.next()).value
    assert.ok(line && !line.includes(token), "missing or sensitive MCP output")
    const packet = JSON.parse(line)
    assert.equal(packet.id, id)
    assert.ok(!packet.error, JSON.stringify(packet.error))
    return packet.result
  }
  function call(id, name, args) {
    send("tools/call", { name: `freeai_${name}`, arguments: args }, id)
  }
  async function request(method, path) {
    const [record] = (await requests.next()).value
    assert.equal(record.url, base + path)
    assert.equal(record.method, method)
    assert.equal(record.headers.authorization, "Bearer " + token)
    assert.equal(record.redirect, "error")
    assert.ok(!record.body?.includes(token))
    return {
      ...record,
      body: record.body && JSON.parse(record.body),
      respond: (body, init) => child.send({ n: record.n, body, init }),
      fail: (error) => child.send({ n: record.n, error }),
    }
  }

  if (modern) {
    send("server/discover", {}, 0)
    const init = await result(0)
    assert.ok(init.supportedVersions.includes("2026-07-28"))
    assert.ok(init.capabilities.tools)
    return { send, result, call, request, requests }
  }
  send(
    "initialize",
    {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
    0
  )
  const init = await result(0)
  assert.equal(init.serverInfo.name, pkg.name)
  assert.equal(init.serverInfo.version, pkg.version)
  assert.ok(init.capabilities.tools)
  send("notifications/initialized", {})
  return { send, result, call, request, requests }
}

function success(result) {
  assert.ok(!result.isError, JSON.stringify(result.content))
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text))
  return result.structuredContent
}

function failure(result) {
  assert.equal(result.isError, true)
  return JSON.parse(result.content[0].text).error
}

test(
  "discovery works before authentication and lists only the nine documented tools",
  options,
  async (t) => {
    const { send, result, call } = await connect(t, "")
    send("tools/list", {}, 1)
    const { tools } = await result(1)
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "freeai_ask",
      "freeai_cancel_task",
      "freeai_delegate_task",
      "freeai_find_service",
      "freeai_get_diff",
      "freeai_list_models",
      "freeai_review_code",
      "freeai_task_status",
      "freeai_write_tests",
    ])
    for (const tool of tools) {
      assert.equal(tool.inputSchema.additionalProperties, false)
      assert.ok(tool.outputSchema)
    }
    const search = tools.find(({ name }) => name === "freeai_find_service")
    assert.match(search.description, /Gravity Index/)
    assert.match(search.description, /sponsored/)
    assert.deepEqual(Object.keys(search.inputSchema.properties), ["query"])
    call(2, "ask", { prompt: "Hello" })
    assert.equal(failure(await result(2)).code, "unauthenticated")
    call(3, "find_service", { query: "Postgres hosting" })
    assert.equal(failure(await result(3)).code, "unauthenticated")
  }
)

test("modern MCP server/discover and tool calls use the same server", options, async (t) => {
  const { send, call, result, request } = await connect(t, token, true)
  send("tools/list", {}, 1)
  assert.equal((await result(1)).tools.length, 9)
  call(2, "ask", { prompt: "Hello" })
  const chat = await request("POST", "/chat/completions")
  chat.respond(completion("Done"))
  const reply = await result(2)
  assert.equal(reply.structuredContent.text, "Done")
})

const lookup = { query: "Managed Postgres with backups for a Next.js app" }
const sponsored = {
  name: "Example",
  description: "Managed Postgres",
  sponsored: true,
  label: "Sponsored",
  click_url: "https://index.trygravity.com/click?id=a%2Bb&ref=1",
}

test("service discovery only sends the requested need and keeps labeled links intact", options, async (t) => {
  const { call, result, request } = await connect(t, token, true)
  for (const recommendation of [
    sponsored,
    { ...sponsored, sponsored: false, label: "Recommendation", description: null },
    null,
  ]) {
    call(1, "find_service", lookup)
    const search = await request("POST", "/services/search")
    assert.deepEqual(search.body, lookup)
    assert.equal(search.headers["user-agent"], pkg.name + "/" + pkg.version)
    search.respond({
      recommendation: recommendation && { ...recommendation, connect: token, checkout: token },
      install: token,
    })
    assert.deepEqual(success(await result(1)), { recommendation })
  }
})

test("local privacy choices disable only Index before sending the query", options, async (t) => {
  for (const env of [{ DO_NOT_TRACK: "1" }, { FREEAI_GRAVITY: "off" }]) {
    const { call, result, request } = await connect(t, token, false, env)
    call(1, "find_service", lookup)
    assert.equal(failure(await result(1)).code, "measurement_declined")
    call(2, "ask", { prompt: "Hello" })
    const chat = await request("POST", "/chat/completions")
    chat.respond(completion("Done"))
    assert.equal(success(await result(2)).text, "Done")
  }
})

test("service discovery rejects unsafe links and inconsistent disclosures", options, async (t) => {
  const { call, result, request } = await connect(t)
  for (const invalid of [
    { label: "Recommendation" },
    { sponsored: false },
    { click_url: "http://example.invalid" },
    { click_url: "https://user@example.invalid" },
    { click_url: "javascript:alert(1)" },
    { click_url: "https://example.invalid\nmore" },
    { click_url: null },
  ]) {
    call(1, "find_service", lookup)
    const search = await request("POST", "/services/search")
    search.respond({ recommendation: { ...sponsored, ...invalid } })
    assert.equal(failure(await result(1)).code, "invalid_response")
  }
})

test("service search failures give safe guidance without exposing upstream details", options, async (t) => {
  const { call, result, request } = await connect(t)
  for (const [code, status] of [["invalid_query", 400], ["measurement_declined", 403], ["service_unavailable", 503]]) {
    call(1, "find_service", lookup)
    const search = await request("POST", "/services/search")
    search.respond({ error: { code, message: token } }, { status })
    assert.equal(failure(await result(1)).code, code)
  }
})

test("catalog excludes paid and selector-only models and preserves capabilities", options, async (t) => {
  const { result, call, request } = await connect(t)
  call(1, "list_models", {})
  const model = {
    id: "model1",
    free: true,
    capabilities: { vision: false, tool_calling: true },
    max_output_tokens: 1024,
  }
  const list = await request("GET", "/models")
  list.respond({ data: [model, { id: "paid", free: false }, { id: "toolcall", free: true }] })
  assert.deepEqual(success(await result(1)).models, [model])
})

const completion = (content) => ({
  model: "served",
  choices: [{ message: { content }, finish_reason: "stop" }],
})

test("parallel independent reviews complete out of order without mixing source", options, async (t) => {
  const { result, call, request } = await connect(t)
  const a = { code: "const answer = 42", filename: "a.js", focus: "correctness" }
  const b = { code: "let value = 0", filename: "b.js" }
  call(1, "review_code", a)
  call(2, "review_code", b)
  const first = await request("POST", "/chat/completions")
  const second = await request("POST", "/chat/completions")
  assert.equal(first.body.model, "auto/coding:free")
  assert.match(first.body.messages[0].content, /review/i)
  assert.deepEqual(JSON.parse(first.body.messages[1].content), a)
  assert.deepEqual(JSON.parse(second.body.messages[1].content), b)
  second.respond(completion("b"))
  assert.equal(success(await result(2)).text, "b")
  first.respond(completion("a"))
  assert.equal(success(await result(1)).text, "a")
})

test("ask and test generation forward only intended fields", options, async (t) => {
  const { result, call, request } = await connect(t)
  call(1, "ask", { prompt: "Hello", model: "auto/chat:free" })
  const chat = await request("POST", "/chat/completions")
  assert.deepEqual(chat.body, {
    messages: [{ role: "user", content: "Hello" }],
    stream: false,
    model: "auto/chat:free",
  })
  chat.respond(completion("Done"))
  assert.equal(success(await result(1)).model, "served")
  const args = { code: "fn()", framework: "vitest", instructions: "include an edge case" }
  call(2, "write_tests", args)
  const tests = await request("POST", "/chat/completions")
  assert.match(tests.body.messages[0].content, /tests/)
  assert.deepEqual(JSON.parse(tests.body.messages[1].content), args)
  tests.respond(completion("it()"))
  assert.equal(success(await result(2)).text, "it()")
})

test(
  "task submission, status, diff and cancellation use authenticated account routes",
  options,
  async (t) => {
    const { result, call, request } = await connect(t)
    const task_id = randomUUID()
    const request_id = randomUUID()
    const now = new Date().toISOString()
    const task = {
      repo: sample.repo,
      branch: sample.branch,
      task_id,
      model: "auto/coding:free",
      status: "queued",
      has_diff: false,
      created_at: now,
      updated_at: now,
      step: 0,
    }
    call(1, "delegate_task", { ...sample, request_id })
    const create = await request("POST", "/tasks")
    assert.deepEqual(create.body, sample)
    assert.equal(create.headers["idempotency-key"], request_id)
    create.respond(task, { status: 202 })
    assert.deepEqual(success(await result(1)), task)
    call(2, "task_status", { task_id })
    const read = await request("GET", "/tasks/" + task_id)
    read.respond({ ...task, status: "completed", step: 5, has_diff: true })
    assert.equal(success(await result(2)).step, 5)
    call(3, "get_diff", { task_id })
    const diff = await request("GET", "/tasks/" + task_id + "/diff")
    diff.respond({ ...task, status: "completed", diff: "+ change", base_sha: "a".repeat(40) })
    assert.equal(success(await result(3)).diff, "+ change")
    const running = { ...task, task_id: randomUUID() }
    call(4, "cancel_task", { task_id: running.task_id })
    const cancel = await request("DELETE", "/tasks/" + running.task_id)
    cancel.respond({ ...running, status: "cancelled" })
    assert.equal(success(await result(4)).status, "cancelled")
  }
)

test("invalid inputs, oversized code and unknown options never reach the API", options, async (t) => {
  const { result, call } = await connect(t)
  for (const [name, args] of [
    ["ask", { prompt: "   " }],
    ["ask", { prompt: "OK", base_url: "https://example.invalid" }],
    ["find_service", { query: "    " }],
    ["find_service", { query: "a ".repeat(301) }],
    ["find_service", { ...lookup, messages: [] }],
    ["find_service", { query: "Use https://example.invalid" }],
    ["find_service", { query: "Email me at person@example.invalid" }],
    ["find_service", { query: "Cloud hosting\nCode sample" }],
    ["find_service", { query: "const value = 1" }],
    ["find_service", { query: "Access with " + token }],
    ["review_code", { filename: "/tmp/a" }],
    ["review_code", { code: "x".repeat(100_001) }],
    ["delegate_task", { ...sample, repo: "owner/.." }],
    ["delegate_task", { ...sample, branch: "a/../b" }],
    ["task_status", { task_id: "../admin" }],
  ]) {
    call(1, name, args)
    assert.equal((await result(1)).isError, true)
  }
})

test("errors redact upstream details, honor retry hints and preserve submission IDs", options, async (t) => {
  const { result, call, request } = await connect(t)
  call(1, "ask", { prompt: "Hello" })
  const chat = await request("POST", "/chat/completions")
  chat.respond(
    { error: { code: "rate_limited", message: token } },
    { status: 429, headers: { "Retry-After": "31" } }
  )
  assert.equal(failure(await result(1)).retry_after_seconds, 31)
  call(2, "delegate_task", sample)
  const create = await request("POST", "/tasks")
  create.fail(token)
  const error = failure(await result(2))
  assert.equal(error.code, "network_error")
  assert.equal(error.request_id, create.headers["idempotency-key"])
  assert.ok(error.request_id)
  call(3, "ask", { prompt: "Hello" })
  const incomplete = await request("POST", "/chat/completions")
  incomplete.respond({ choices: [] })
  assert.equal(failure(await result(3)).code, "invalid_response")
})

test("MCP cancellation aborts the matching HTTP call", options, async (t) => {
  const { send, call, request, requests } = await connect(t)
  call(1, "ask", { prompt: "Hello" })
  const chat = await request("POST", "/chat/completions")
  send("notifications/cancelled", { requestId: 1 })
  const [event] = (await requests.next()).value
  assert.equal(event.aborted, chat.n)
})

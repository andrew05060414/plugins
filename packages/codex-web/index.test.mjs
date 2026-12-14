import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "./opencode.mjs"
import adapter from "./opencode2.mjs"

const originalHome = process.env.CODEX_CHATGPT_WEB_HOME
const url = "http://127.0.0.1:17841/v1/responses"
const health = { service: "codex-chatgpt-web", status: "ok", accepting_turns: true }
const sol = "gpt-6.2-sol"
let home

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "codex-web-test-"))
  process.env.CODEX_CHATGPT_WEB_HOME = home
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.CODEX_CHATGPT_WEB_HOME
  else process.env.CODEX_CHATGPT_WEB_HOME = originalHome
  await rm(home, { recursive: true, force: true })
})

function configure(options = {}) {
  return writeFile(join(home, "config.json"), JSON.stringify({ solAvailable: true, ...options }))
}

async function loader(fetchImpl) {
  const hooks = await plugin({ fetchImpl })
  return (await hooks.auth.loader()).fetch
}

function post(body, options = {}) {
  return { method: "POST", body: JSON.stringify({ model: sol, input: "你好", ...body }), ...options }
}

test("package entries, registry, provider and keyless local registration agree", async () => {
  const hooks = await plugin()
  const config = {}
  await hooks.config(config)
  const entry = config.provider[hooks.auth.provider]
  expect(entry.npm).toBe("@ai-sdk/openai")
  expect(entry.api).toBe("http://127.0.0.1:17841/v1")
  expect(hooks.provider.id).toBe("codex-web")
  expect(hooks.auth.methods[0].keyless).toBe(true)
  expect((await hooks.auth.methods[0].authorize()).key).toBe((await hooks.auth.loader()).apiKey)
  const registry = JSON.parse(await readFile(new URL("../../registry.json", import.meta.url), "utf8"))
  expect(registry.plugins.find((item) => item.package === adapter.id)?.providers).toEqual([hooks.provider.id])
  expect(typeof adapter.setup).toBe("function")
})

test("capabilities are reloaded without asking for a native Codex bearer", async () => {
  const hooks = await plugin({ fetchImpl: () => { throw new Error("no network") } })
  await configure()
  const available = await hooks.provider.models()
  expect(Object.keys(available)).toHaveLength(6)
  expect(available[sol].api.id).toBe(`chatgpt-web/${sol}`)
  expect(Object.keys(available[sol].variants)).toEqual(["medium", "high"])
  expect(available[sol].limit.context).toBe(90000)
  expect(available["gpt-6-pro"]).toBeUndefined()
  await configure({ proAvailable: true, extraHighAvailable: true, experimentalBiggerContext: true })
  const pro = await hooks.provider.models()
  expect(Object.keys(pro)).toHaveLength(8)
  expect(pro["gpt-6-pro"].api.id).toBe("chatgpt-web/gpt-6-pro")
  expect(pro[sol].variants.xhigh.reasoningEffort).toBe("xhigh")
  expect(pro[sol].limit.context).toBe(240000)
  await configure({ solAvailable: false })
  expect(Object.keys(await hooks.provider.models())).toEqual(["gpt-5.6-luna"])
})

test("forwards native Responses SSE before completion and propagates cancellation", async () => {
  await configure()
  const controller = new AbortController()
  let upstreamSignal
  let streamController
  const first = "event: response.output_text.delta\ndata: {\"delta\":\"你\"}\n\n"
  const stream = new ReadableStream({
    start(control) {
      streamController = control
      control.enqueue(new TextEncoder().encode(first))
    },
  })
  const upstream = new Response(stream, { headers: { "content-type": "text/event-stream" } })
  const send = await loader(async (target, options) => {
    if (target.endsWith("/healthz")) return Response.json(health)
    upstreamSignal = options.signal
    return upstream
  })
  const response = await send(url, post({ stream: true }, { signal: controller.signal }))
  expect(response).toBe(upstream)
  const reader = response.body.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(first)
  controller.abort()
  expect(upstreamSignal.aborted).toBe(true)
  streamController.close()
})

test("real loopback only receives Web slugs, no client credentials, and fixed Pro effort", async () => {
  const seen = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      seen.push({ path, authorization: request.headers.get("authorization"), cookie: request.headers.get("cookie") })
      if (path === "/healthz") return Response.json(health)
      return Response.json(await request.json())
    },
  })
  try {
    await configure({ port: server.port, proAvailable: true, host: "example.invalid" })
    const send = await loader()
    const body = { model: "chatgpt-web/gpt-6-pro", reasoning: { effort: "high", summary: "auto" }, previous_response_id: "resp_1", stream: false }
    const request = new Request("https://example.invalid/v1/responses?key=ignored", post(body, { headers: { authorization: "unused", cookie: "unused" } }))
    const response = await send(request)
    expect(await response.json()).toMatchObject({ ...body, reasoning: { effort: "max", summary: "auto" } })
    expect(seen).toEqual(["/healthz", "/v1/responses"].map((path) => ({ path, authorization: null, cookie: null })))
  } finally {
    server.stop(true)
  }
})

test("maps short ids, preserves Sol effort and upstream HTTP errors without retries", async () => {
  await configure()
  const received = []
  const upstream = Response.json({ error: { message: "busy" } }, { status: 429 })
  const send = await loader(async (target, options) => {
    if (target.endsWith("/healthz")) return Response.json(health)
    received.push([target, options.redirect, JSON.parse(options.body)])
    return upstream
  })
  const reasoning = { effort: "medium" }
  expect(await send(url, post({ reasoning, stream: true }))).toBe(upstream)
  expect(received).toHaveLength(1)
  expect(received[0].slice(0, 2)).toEqual([url, "error"])
  expect(received[0][2]).toMatchObject({ model: `chatgpt-web/${sol}`, reasoning, stream: true })
})

test("adds the turn identity the launcher requires and keeps the one Codex sends", async () => {
  await configure()
  const received = []
  const send = await loader(async (target, options) => {
    if (target.endsWith("/healthz")) return Response.json(health)
    received.push(JSON.parse(options.body))
    return Response.json({})
  })
  const key = "x-codex-turn-metadata"
  await send(url, post())
  await send(url, post({ input: [{ role: "user", content: "一" }, { role: "assistant", content: "二" }, { role: "user", content: "三" }] }))
  const native = { input: [{ type: "message", role: "user", content: "四" }], client_metadata: { [key]: JSON.stringify({ thread_id: "t", turn_id: "u" }) } }
  await send(url, post(native))
  const turns = received.map((body) => JSON.parse(body.client_metadata[key]))
  const tag = (index) => ({ turn_id: turns[index].turn_id })
  expect(received[0].input).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "你好" }], internal_chat_message_metadata_passthrough: tag(0) }])
  expect(received[1].input[0].internal_chat_message_metadata_passthrough).toBeUndefined()
  expect(received[1].input[2]).toEqual({ type: "message", role: "user", content: "三", internal_chat_message_metadata_passthrough: tag(1) })
  expect(turns[0].thread_id).not.toBe(turns[1].thread_id)
  expect(received[2]).toMatchObject(native)
  expect(received[2].input).toEqual(native.input)
})

test("a failed Pro request is answered as not retryable", async () => {
  await configure({ proAvailable: true })
  let sent = 0
  const send = await loader(async (target) => {
    if (target.endsWith("/healthz")) return Response.json(health)
    sent++
    return Response.json({ error: { message: "limit" } }, { status: 429 })
  })
  const response = await send(url, post({ model: "gpt-6-pro" }))
  expect(response.status).toBe(400)
  expect((await response.json()).error.message).toBe("limit")
  expect(sent).toBe(1)
})

test("missing setup, invalid config and manual mode fail without network access", async () => {
  let calls = 0
  const send = await loader(() => { calls++ })
  expect((await (await send(url, post())).json()).error.message).toContain("内置浏览器")
  await writeFile(join(home, "config.json"), "broken private data")
  const broken = await send(url, post())
  expect(broken.status).toBe(503)
  expect(await broken.text()).not.toContain("private data")
  await configure({ port: "17841@example.invalid" })
  expect((await send(url, post())).status).toBe(503)
  await configure({ browserInteractionMode: "manual" })
  expect((await send(url, post())).status).toBe(503)
  expect(calls).toBe(0)
})

test("a missing configuration clears the model list rather than falling back to cached Pro", async () => {
  const hooks = await plugin()
  await configure({ proAvailable: true })
  const previous = await hooks.provider.models()
  expect(previous["gpt-6-pro"]).toBeDefined()
  process.env.CODEX_CHATGPT_WEB_HOME = join(home, "not-set-up")
  expect(await hooks.provider.models({ models: previous })).toEqual({})
})

test("rejects unsupported routes, unavailable models and malformed requests locally", async () => {
  await configure()
  let calls = 0
  const send = await loader(() => { calls++ })
  expect((await send(url, post({ model: "gpt-6-pro" }))).status).toBe(400)
  expect((await send(url, post({ model: "constructor" }))).status).toBe(400)
  expect((await send(url, post({}, { body: "{" }))).status).toBe(400)
  expect((await send(url.replace("responses", "chat/completions"), post())).status).toBe(400)
  expect(calls).toBe(0)
})

test("unreachable daemon, wrong service or draining state never receives a prompt", async () => {
  await configure()
  for (const state of [null, { status: "ok" }, { ...health, accepting_turns: false }]) {
    const calls = []
    const send = await loader(async (target, options) => {
      calls.push([target, options.body, options.redirect])
      if (!state) throw new Error("ECONNREFUSED")
      return Response.json(state)
    })
    const response = await send(url, post())
    expect(response.status).toBe(503)
    expect((await response.json()).error.message).toContain("Codex Web GPT")
    expect(calls).toEqual([["http://127.0.0.1:17841/healthz", undefined, "error"]])
  }
})

test("Pro messages are counted before sending and stop at the configured monthly limit", async () => {
  process.env.CODEX_WEB_PRO_LIMIT = "15"
  try {
    await configure({ proAvailable: true })
    const ledger = join(home, "pro-usage.jsonl")
    await writeFile(ledger, `${JSON.stringify({ at: "2020-01-01T00:00:00Z", model: "gpt-6-pro" })}\n`.repeat(20))
    let sent = 0
    const send = await loader(async (target) => {
      if (target.endsWith("/healthz")) return Response.json(health)
      sent++
      return Response.json({})
    })
    for (let i = 0; i < 15; i++) expect((await send(url, post({ model: "gpt-6-pro" }))).status).toBe(200)
    const refused = await send(url, post({ model: "gpt-5.6-pro" }))
    expect(refused.status).toBe(400)
    expect((await refused.json()).error.message).toContain("上限 15")
    expect((await send(url, post())).status).toBe(200)
    expect(sent).toBe(16)
    expect((await readFile(ledger, "utf8")).trim().split("\n")).toHaveLength(35)
  } finally {
    delete process.env.CODEX_WEB_PRO_LIMIT
  }
})

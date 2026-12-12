import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const ID = "codex-web"
const SDK = "@ai-sdk/openai"
const PREFIX = "chatgpt-web/"
const LOCAL = "codex-web-local"
const DEFAULT_PORT = 17841
const baseURL = (port) => `http://127.0.0.1:${port}/v1`
const setup = "请打开 Codex Web GPT，在内置浏览器登录 ChatGPT，完成测试并启动本地服务。"

async function settings() {
  const home = process.env.CODEX_CHATGPT_WEB_HOME?.trim() || join(homedir(), ".codex-chatgpt-web")
  let config
  try {
    config = JSON.parse((await readFile(join(home, "config.json"), "utf8")).replace(/^\uFEFF/, ""))
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`未找到 Codex Web GPT 配置（默认 127.0.0.1:${DEFAULT_PORT}）。${setup}`)
    throw new Error("无法读取 Codex Web GPT 的 config.json，请检查启动器配置。")
  }
  const { port = DEFAULT_PORT, solAvailable, proAvailable, extraHighAvailable, browserInteractionMode, experimentalBiggerContext } = config ?? {}
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Codex Web GPT 的本地端口无效。")
  if (browserInteractionMode === "manual") throw new Error("Codex Web GPT 处于手动模式，不接受自动路由。")
  if (typeof solAvailable !== "boolean") throw new Error(`Codex Web GPT 尚未检测账号的可用模型。${setup}`)
  return {
    port,
    solAvailable,
    proAvailable: proAvailable === true,
    extraHighAvailable: extraHighAvailable === true,
    experimentalBiggerContext: experimentalBiggerContext === true,
  }
}

function models({ port, solAvailable, proAvailable, extraHighAvailable, experimentalBiggerContext }) {
  const result = {}
  function add(id, name, context, efforts) {
    result[id] = {
      id,
      name: `${name} (Web)`,
      api: { id: PREFIX + id, npm: SDK, url: baseURL(port) },
      limit: { context, output: 8192 },
      reasoning: efforts.length > 1 || efforts[0] === "max",
      variants: Object.fromEntries(efforts.map((reasoningEffort) => [reasoningEffort, { reasoningEffort }])),
      temperature: false,
      tool_call: false,
      attachment: true,
      modalities: { input: ["text", "image"], output: ["text"] },
    }
  }
  if (!solAvailable) {
    add("gpt-5.6-luna", "Luna", experimentalBiggerContext ? 84000 : 1050000, ["low", "medium"])
    return result
  }
  const efforts = extraHighAvailable ? ["medium", "high", "xhigh"] : ["medium", "high"]
  for (const version of ["6.2", "6", "5.6"]) {
    const older = version === "5.6"
    const scale = experimentalBiggerContext && older ? 3 : 1
    const instant = (proAvailable ? 111193 : 41000) * scale
    let context = (proAvailable ? 111193 : 90000) * scale
    if (experimentalBiggerContext && !older) context = proAvailable ? 240000 : 120000
    add(`gpt-${version}-sol-instant`, `GPT-${version} Sol Instant`, instant, ["low"])
    add(`gpt-${version}-sol`, `GPT-${version} Sol`, context, efforts)
    if (proAvailable && version !== "6.2") {
      add(`gpt-${version}-pro`, `GPT-${version} Pro`, experimentalBiggerContext ? 336579 : 112193, ["max"])
    }
  }
  return result
}

function failure(status, message) {
  return Response.json({ error: { type: status === 400 ? "invalid_request_error" : "server_error", message } }, { status })
}

async function forward(fetchImpl, request, config) {
  const { signal } = request
  const path = new URL(request.url).pathname
  if (request.method !== "POST" || !/\/responses(?:\/compact)?$/.test(path)) {
    return failure(400, "Codex Web GPT 仅支持 Responses 请求。")
  }
  const body = await request.json().catch(() => null)
  signal.throwIfAborted()
  if (typeof body?.model !== "string") return failure(400, "请指定 Codex Web GPT 模型。")
  const id = body.model.startsWith(PREFIX) ? body.model.slice(PREFIX.length) : body.model
  const catalog = models(config)
  if (!Object.hasOwn(catalog, id)) return failure(400, "当前账号不提供此网页版模型，请刷新模型列表。")
  const model = catalog[id]
  body.model = model.api.id
  const efforts = Object.keys(model.variants)
  if (efforts.length === 1) body.reasoning = { ...body.reasoning, effort: efforts[0] }

  const origin = `http://127.0.0.1:${config.port}`
  try {
    const response = await fetchImpl(`${origin}/healthz`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      redirect: "error",
    })
    const health = response.ok && await response.json().catch(() => null)
    signal.throwIfAborted()
    if (health?.service !== "codex-chatgpt-web" || health.status !== "ok") {
      return failure(503, `${origin} 未返回有效的 Codex Web GPT 状态。`)
    }
    if (health.accepting_turns === false) return failure(503, "Codex Web GPT 正在停止接收请求，请稍后再试。")
    const endpoint = path.endsWith("/compact") ? "responses/compact" : "responses"
    return await fetchImpl(`${origin}/v1/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: body.stream ? "text/event-stream" : "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    })
  } catch {
    signal.throwIfAborted()
    return failure(503, `无法连接 Codex Web GPT（${origin}）。${setup}`)
  }
}

export default async function CodexWeb({ fetchImpl = globalThis.fetch } = {}) {
  return {
    async config(config) {
      config.provider ??= {}
      config.provider[ID] = { name: "Codex Web GPT", npm: SDK, api: baseURL(DEFAULT_PORT), models: {}, ...config.provider[ID] }
    },
    provider: {
      id: ID,
      async models() {
        try {
          return models(await settings())
        } catch (error) {
          console.warn(error.message)
          return {}
        }
      },
    },
    auth: {
      provider: ID,
      single: true,
      methods: [{
        type: "api",
        keyless: true,
        label: "连接本机 Codex Web GPT（在启动器内登录）",
        async authorize() {
          return { type: "success", key: LOCAL }
        },
      }],
      async loader() {
        return {
          baseURL: baseURL(DEFAULT_PORT),
          apiKey: LOCAL,
          async fetch(input, init = {}) {
            const request = new Request(input, init)
            request.signal.throwIfAborted()
            let config
            try {
              config = await settings()
            } catch (error) {
              return failure(503, error.message)
            }
            return forward(fetchImpl, request, config)
          },
        }
      },
    },
  }
}

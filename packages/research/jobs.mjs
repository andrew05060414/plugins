import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export function settings(options = {}) {
  return {
    dir: join(homedir(), ".magpie-research"),
    gateway: `http://${process.env.MAGPIE_ADDR || "127.0.0.1:3267"}`,
    gatewayKey: "magpie",
    geminiModel: "ai-studio/deep-research-preview-04-2026",
    geminiMaxModel: "ai-studio/deep-research-max-preview-04-2026",
    studioAuth: join(homedir(), ".local", "share", "magpie-ai-studio", "auth"),
    proModel: "codex-web/gpt-6-pro",
    proMonthly: 15,
    proDaily: 2,
    launcher: process.env.CODEX_CHATGPT_WEB_HOME?.trim() || join(homedir(), ".codex-chatgpt-web"),
    fetch: globalThis.fetch,
    ...options,
  }
}

const read = (file) => {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return ""
    throw error
  }
}

// What a patched launcher saved of ChatGPT's own limits and last refusal.
export function accountStatus(cfg) {
  const raw = read(join(cfg.launcher, "account-status.json"))
  return raw ? JSON.parse(raw) : null
}

// What codex-web has recorded: every Pro message sent through this computer.
export function proUsage(cfg, now = new Date()) {
  const sent = read(join(cfg.launcher, "pro-usage.jsonl"))
    .split("\n")
    .filter(Boolean)
    .map((line) => new Date(JSON.parse(line).at))
    .filter((at) => at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth())
  return { month: sent.length, today: sent.filter((at) => at.getDate() === now.getDate()).length }
}

// The Google accounts AIStudio2API holds, a folder each. Magpie's model list does
// not tell: a provider the user keeps out of the list still answers.
export function studioAccounts(cfg) {
  try {
    return readdirSync(cfg.studioAuth).filter((name) => name.includes("@")).length
  } catch (error) {
    if (error.code === "ENOENT") return 0
    throw error
  }
}

// The launcher opens a browser-only answer with a notice about local tools.
export const withoutNotice = (text) =>
  text.replace(/^\s*> \*\*Local tools unavailable\*\*[\s\S]*?model access to local tools\.\s*/, "").trim()

export async function ask(cfg, model, question) {
  const response = await cfg.fetch(`${cfg.gateway}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.gatewayKey}` },
    body: JSON.stringify({ model, stream: true, input: question }),
    timeout: false, // Bun ends a silent request after 5 minutes; both cores take longer
  })
  if (!response.ok) throw new Error((await response.text()).slice(0, 1000))
  let buffer = ""
  let text = ""
  let done = false
  const decoder = new TextDecoder()
  const take = (line) => {
    if (!line.startsWith("data:") || line.includes("[DONE]")) return
    const event = JSON.parse(line.slice(5))
    if (event.type === "response.output_text.delta") text += event.delta
    if (event.type === "response.completed") done = true
    if (["response.failed", "response.incomplete", "error"].includes(event.type))
      throw new Error(event.response?.error?.message ?? event.error?.message ?? event.message ?? event.type)
  }
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop()
    lines.forEach(take)
  }
  if (buffer) take(buffer)
  if (!done) throw new Error("the answer ended early")
  return withoutNotice(text)
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

// Jobs live on disk, so a report outlives the agent that asked for it. Magpie can
// have several plugin hosts at once, and one that was replaced finishes what it
// began: a job is lost only when the process that runs it is gone.
export class Jobs {
  constructor(dir) {
    this.dir = dir
  }

  save(job) {
    mkdirSync(this.dir, { recursive: true })
    const file = join(this.dir, `${job.id}.json`)
    writeFileSync(`${file}.tmp`, JSON.stringify(job, null, 2))
    renameSync(`${file}.tmp`, file) // another host may be reading it
  }

  get(id) {
    if (!/^(gemini|pro)-[0-9a-f]{12}$/.test(id)) return null
    const raw = read(join(this.dir, `${id}.json`))
    if (!raw) return null
    const job = JSON.parse(raw)
    if (job.status !== "running" || alive(job.pid)) return job
    return { ...job, status: "lost", error: "Magpie stopped while this ran" }
  }

  list() {
    mkdirSync(this.dir, { recursive: true })
    return readdirSync(this.dir)
      .map((name) => this.get(name.replace(/\.json$/, "")))
      .filter(Boolean)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  // The same question in the same month is the same job.
  static id(core, question, now = new Date()) {
    const month = `${now.getFullYear()}-${now.getMonth() + 1}`
    return `${core}-${createHash("sha256").update(`${month}\n${question}`).digest("hex").slice(0, 12)}`
  }

  start(job, work) {
    const full = { ...job, status: "running", pid: process.pid, startedAt: new Date().toISOString() }
    this.save(full)
    const end = (result) => this.save({ ...full, ...result, endedAt: new Date().toISOString() })
    work()
      .then((report) => {
        if (!report) throw new Error("the answer was empty")
        end({ status: "done", report })
      })
      .catch((error) => end({ status: "failed", error: error.message, unspent: error.unspent }))
  }

  async wait(id, seconds) {
    const until = Date.now() + seconds * 1000
    let job = this.get(id)
    while (job?.status === "running" && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      job = this.get(id)
    }
    return job
  }
}

import { afterEach, beforeEach, expect, test } from "bun:test"
import { appendFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ResearchTools } from "./index.mjs"
import { withoutNotice } from "./jobs.mjs"

const question = "为什么这个证明的第三步不成立？".repeat(20)
const why_pro = "自己推了三遍，两个模型的结论互相矛盾，无法定论，需要更强的推理来裁决这一步是否成立。"
const sse = (...events) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""))
const delta = (value) => ({ type: "response.output_text.delta", delta: value })
let dir

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "research-test-"))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const tools = async (options) => (await ResearchTools({}, { dir: join(dir, "jobs"), launcher: dir, studioAuth: join(dir, "auth"), ...options })).tool
const spend = (count) => appendFileSync(join(dir, "pro-usage.jsonl"), `${JSON.stringify({ at: new Date().toISOString() })}\n`.repeat(count))
const idOf = (message) => message.match(/(?:pro|gemini)-[0-9a-f]{12}/)[0]

test("Pro sends once, strips the launcher's notice and never repeats a question", async () => {
  const bodies = []
  const notice = "> **Local tools unavailable**\n>\n> **Action:** Open `MCP` to give the selected ChatGPT Web model access to local tools.\n\n"
  const t = await tools({
    fetch: async (_url, init) => (spend(1), bodies.push(JSON.parse(init.body)), sse(delta(notice), delta("结论"), { type: "response.completed" })),
  })
  const id = idOf(await t.pro.execute({ question, why_pro }))
  expect(await t.result.execute({ id })).toBe("结论")
  expect(await t.pro.execute({ question, why_pro })).toContain("nothing more was spent")
  expect(bodies).toEqual([{ model: "codex-web/gpt-6-pro", stream: true, input: question }])
  expect(withoutNotice("> 引用\n正文")).toBe("> 引用\n正文")
})

test("Pro refuses thin questions, missing reasons and spent quotas without sending", async () => {
  let sent = 0
  const t = await tools({ fetch: async () => (sent++, sse()) })
  await expect(t.pro.execute({ question: "最新版本？", why_pro })).rejects.toThrow("200")
  await expect(t.pro.execute({ question })).rejects.toThrow("why_pro")
  spend(2)
  await expect(t.pro.execute({ question, why_pro })).rejects.toThrow("daily limit")
  spend(13)
  await expect(t.pro.execute({ question, why_pro })).rejects.toThrow("are spent")
  expect(sent).toBe(0)
  expect(await t.result.execute({})).toEqual([])
})

test("a cut-off Pro answer is spent and not sent again; one refused before sending may be", async () => {
  let sent = 0
  const t = await tools({
    fetch: async () => {
      if (++sent === 1) return new Response("启动器没有运行", { status: 503 })
      spend(1)
      return sse(delta("半句"))
    },
  })
  const id = idOf(await t.pro.execute({ question, why_pro }))
  expect(await t.result.execute({ id })).toContain("No Pro message was spent")
  await t.pro.execute({ question, why_pro })
  expect(await t.result.execute({ id })).toContain("ended early")
  expect(await t.pro.execute({ question, why_pro })).toContain("already asked")
  expect(sent).toBe(2)
})

test("Gemini asks the model of the wanted depth and the report outlives the host", async () => {
  const bodies = []
  const fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return sse(delta("报告"), { type: "response.completed" })
  }
  const t = await tools({ fetch })
  const question = "比较三种本地模型网关方案"
  await expect(t.gemini.execute({ question })).rejects.toThrow("not signed in")
  await mkdir(join(dir, "auth", "a@example.com"), { recursive: true })
  const id = idOf(await t.gemini.execute({ question, depth: "max" }))
  expect(await t.result.execute({ id })).toBe("报告")
  expect(bodies).toEqual([{ model: "ai-studio/deep-research-max-preview-04-2026", stream: true, input: question }])
  expect(await (await tools({ fetch })).result.execute({ id })).toBe("报告")
})

test("status reports both cores and what ChatGPT said of the account", async () => {
  const fetch = async () => Response.json({ status: "ok", accepting_turns: true })
  const t = await tools({ fetch })
  await writeFile(join(dir, "config.json"), JSON.stringify({ proAvailable: true }))
  await writeFile(join(dir, "account-status.json"), JSON.stringify({ last_error: { code: "chatgpt_security_check" } }))
  spend(1)
  expect(await t.status.execute({})).toMatchObject({
    gemini: { ready: false, accounts: 0 },
    pro: { ready: true, used_this_month: 1, left_this_month: 14, left_today: 1, chatgpt_says: { last_error: { code: "chatgpt_security_check" } } },
  })
  await expect(t.result.execute({ id: "../config" })).rejects.toThrow("no such job")
})

test("another host sees a job as running while its process lives, lost after", async () => {
  let finish
  const t = await tools({ fetch: () => new Promise((resolve) => (finish = resolve)) })
  const id = idOf(await t.pro.execute({ question, why_pro }))
  const other = await tools({ fetch: () => { throw new Error("sent") } })
  expect(await other.result.execute({ id, wait_seconds: 0 })).toContain("still running")
  await expect(other.pro.execute({ question: `${question}？`, why_pro })).rejects.toThrow("another Pro question is running")
  finish(sse(delta("结论"), { type: "response.completed" }))
  expect(await other.result.execute({ id })).toBe("结论")
  const file = join(dir, "jobs", `${id}.json`)
  const job = JSON.parse(await readFile(file, "utf8"))
  await writeFile(file, JSON.stringify({ ...job, status: "running", pid: 2 ** 30 }))
  expect(await other.result.execute({ id })).toContain("lost")
})

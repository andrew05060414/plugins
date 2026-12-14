import { afterEach, beforeEach, expect, test } from "bun:test"
import { appendFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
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

const tools = async (options) => (await ResearchTools({}, { dir: join(dir, "jobs"), launcher: dir, ...options })).tool
const spend = (count) => appendFileSync(join(dir, "pro-usage.jsonl"), `${JSON.stringify({ at: new Date().toISOString() })}\n`.repeat(count))
const fake = async (code) => {
  const file = join(dir, "fake.mjs")
  await writeFile(file, code)
  return [process.execPath, file]
}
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

test("Gemini gets the question as one argument and the report outlives the host", async () => {
  const gemini = await fake("if (!process.argv.includes('--check')) console.log(JSON.stringify(process.argv.slice(2)))")
  const t = await tools({ gemini })
  const asked = '--out "x" & 比较三种方案'
  const id = idOf(await t.gemini.execute({ question: asked, depth: "max" }))
  expect(JSON.parse(await t.result.execute({ id }))).toEqual(["--model", "max", "--timeout", "3600", "--", asked])
  expect(await (await tools({ gemini })).result.execute({ id })).toContain("比较三种方案")
})

test("an unready Gemini starts nothing, and status reports both cores", async () => {
  const t = await tools({
    gemini: await fake("console.log('WAIT'); process.exit(1)"),
    fetch: async () => Response.json({ status: "ok", accepting_turns: true }),
  })
  await writeFile(join(dir, "config.json"), JSON.stringify({ proAvailable: true }))
  spend(1)
  await expect(t.gemini.execute({ question: "比较三种本地网关方案的优劣" })).rejects.toThrow("not ready")
  expect(await t.status.execute({})).toMatchObject({
    gemini: { ready: false, detail: "WAIT" },
    pro: { ready: true, used_this_month: 1, left_this_month: 14, left_today: 1 },
  })
  await expect(t.result.execute({ id: "../config" })).rejects.toThrow("no such job")
})

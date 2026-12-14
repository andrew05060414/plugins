import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { accountStatus, ask, Jobs, proUsage, settings, studioAccounts } from "./jobs.mjs"

const text = (value, name, min) => {
  if (typeof value !== "string" || value.trim().length < min) throw new Error(`${name} must be at least ${min} characters`)
  return value.trim()
}
const signIn =
  "Gemini Deep Research is not signed in. Tell the user to sign in to Google AI Studio in Magpie (plugin magpie-gemini-web) with a Google AI Pro or Ultra account."
const later = (id) => `Started ${id}. Go on with other work, then call result with this id. Do not start it again.`

export const DeepResearchTools = async (_input, options) => {
  const cfg = settings(options)
  const jobs = new Jobs(cfg.dir)
  const proLimitText = cfg.proMonthly > 0 ? `${cfg.proMonthly} messages a month, at most ${cfg.proDaily} a day.` : "No local quota cap (usage is logged)."
  return {
    tool: {
      gemini: {
        description:
          "Starts Gemini Deep Research: reads many web pages and writes a cited report in 5 to 30 minutes. " +
          "The default for broad research: surveys, comparisons, market or literature scans. Use it freely when a few searches would not do. " +
          "Returns a job id at once; read the report with result.",
        args: {
          type: "object",
          properties: {
            question: { type: "string", description: "what to research, with scope and the form of report wanted" },
            depth: { type: "string", enum: ["standard", "max"], description: "max is slower and more thorough (default standard)" },
          },
          required: ["question"],
        },
        async execute(args) {
          const question = text(args.question, "question", 10)
          if (question.length > 20000) throw new Error("question is at most 20000 characters")
          const depth = args.depth === "max" ? "max" : "standard"
          const id = Jobs.id("gemini", `${depth}\n${question}`)
          const known = jobs.get(id)
          if (known && ["running", "done"].includes(known.status)) return `${id} already exists (${known.status}). Call result.`
          const model = depth === "max" ? cfg.geminiMaxModel : cfg.geminiModel
          if (!studioAccounts(cfg)) throw new Error(signIn)
          jobs.start({ id, core: "gemini", question }, () => ask(cfg, model, question))
          return later(id)
        },
      },
      pro: {
        description:
          `ChatGPT GPT-6 Pro for hard, high-stakes questions: proofs, subtle design or research reviews, architecture trade-offs, and deep synthesis. ${proLimitText} ` +
          "It sees nothing but `question`: put all context, data, what was tried and the exact answer wanted into that one message. Returns a job id; read the answer with result.",
        args: {
          type: "object",
          properties: {
            question: { type: "string", description: "one self-contained message, at least 20 characters" },
            why_pro: { type: "string", description: "optional note on why Pro is helpful here" },
          },
          required: ["question"],
        },
        async execute(args) {
          const question = text(args.question, "question", 20)
          const why = typeof args.why_pro === "string" ? args.why_pro.trim() : ""
          const id = Jobs.id("pro", question)
          const known = jobs.get(id)
          if (known && !known.unspent) return `${id} was already asked this month (${known.status}); nothing more was spent. Call result.`
          if (jobs.list().some((job) => job.core === "pro" && job.status === "running")) throw new Error("another Pro question is running; nothing was spent")
          const used = proUsage(cfg)
          if (cfg.proMonthly > 0 && used.month >= cfg.proMonthly) throw new Error(`all ${cfg.proMonthly} Pro messages of this month are spent`)
          if (cfg.proDaily > 0 && used.today >= cfg.proDaily) throw new Error(`the daily limit of ${cfg.proDaily} Pro messages is reached; only the user may go past it`)
          const job = { id, core: "pro", question, why }
          jobs.start(job, async () => {
            try {
              return await ask(cfg, cfg.proModel, question)
            } catch (error) {
              // codex-web records a message before it sends one, so no new line means none was sent.
              if (proUsage(cfg).month === used.month) throw Object.assign(error, { unspent: true })
              throw error
            }
          })
          const countNote = cfg.proMonthly > 0 ? ` This spends message ${used.month + 1} of ${cfg.proMonthly} this month.` : ` Logged as Pro message #${used.month + 1} this month.`
          return `${later(id)}${countNote}`
        },
      },
      result: {
        description: "Reads a report started with gemini or pro, waiting up to wait_seconds for it. Costs nothing. Without an id, lists the latest jobs.",
        args: {
          type: "object",
          properties: {
            id: { type: "string", description: "the job id" },
            wait_seconds: { type: "number", description: "0 to 50 (default 45)" },
          },
        },
        async execute(args) {
          if (!args.id) return jobs.list().slice(0, 10).map(({ id, status, startedAt, question }) => ({ id, status, startedAt, question: question.slice(0, 120) }))
          const job = await jobs.wait(args.id, Math.min(50, Math.max(0, Number(args.wait_seconds ?? 45) || 0)))
          if (!job) throw new Error("no such job")
          if (job.status === "done") return job.report
          if (job.status === "running") return `${job.id} is still running (since ${job.startedAt}). Call result again later.`
          const cost = job.core !== "pro" ? "" : job.unspent ? " No Pro message was spent." : " The message counts as spent; do not ask again unless the user says so."
          return `${job.id} ${job.status}: ${job.error}.${cost}`
        },
      },
      status: {
        description: "Says whether each research core is ready and how many Pro messages are left. Costs nothing.",
        args: { type: "object", properties: {} },
        async execute() {
          const used = proUsage(cfg)
          const config = await readFile(join(cfg.launcher, "config.json"), "utf8").then(JSON.parse).catch(() => ({}))
          const health = await cfg
            .fetch(`http://127.0.0.1:${config.port ?? 17841}/healthz`, { signal: AbortSignal.timeout(3000) })
            .then((response) => response.json())
            .catch(() => null)
          const accounts = studioAccounts(cfg)
          const account = accountStatus(cfg)
          const failed = jobs.list().find((job) => job.core === "pro" && job.status === "failed")
          const left = cfg.proMonthly > 0 ? Math.max(0, cfg.proMonthly - used.month) : null
          const leftToday = cfg.proDaily > 0 ? Math.max(0, cfg.proDaily - used.today) : null
          return {
            gemini: { ready: accounts > 0, accounts, ...(!accounts && { detail: signIn }) },
            pro: {
              ready: health?.accepting_turns === true && config.proAvailable === true,
              launcher_running: health !== null,
              account_has_pro: config.proAvailable === true,
              used_this_month: used.month,
              ...(left !== null ? { left_this_month: left } : { limit: "unlimited" }),
              ...(leftToday !== null && { left_today: left !== null ? Math.min(left, leftToday) : leftToday }),
              note: "counted on this computer; messages typed on chatgpt.com are not included",
              ...(account && { chatgpt_says: account }),
              ...(failed && { last_failure: { at: failed.endedAt, error: failed.error } }),
            },
          }
        },
      },
    },
  }
}

export const ResearchTools = DeepResearchTools

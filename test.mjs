// Self-test for weneed.middleware.js — no magpie needed.
//
// Runs the real onRequest against bodies shaped like each protocol's, and
// checks where the seed lands, that it is byte-stable, that a second pass
// changes nothing, and that the host's refusals (tools, model and stream must
// not change) hold.
import { deepEqual, strictEqual } from "node:assert"
import { readFileSync } from "node:fs"
import { SEED } from "./seed.js"
import { onRequest } from "./weneed.middleware.js"

// The human copy beside the code must still say what the module carries.
strictEqual(
  readFileSync(new URL("./seed.txt", import.meta.url), "utf8").replace(/^\uFEFF/, "").trim(),
  SEED,
  "seed.txt and seed.js disagree"
)

// The middleware reports through console.log (a sandbox has no fs), so the
// audit checks read what it logged instead of a file.
let logged = []
const realLog = console.log
console.log = (...args) => {
  logged.push(args.join(" "))
  realLog(...args)
}
const audit = () => logged.filter((l) => l.startsWith("[weneed] ")).map((l) => JSON.parse(l.slice(9)))

// The shape checks below are about where the seed lands, so they switch the
// directive off; a separate group checks the directive itself (it is on by
// default in the shipped options).
const opts = (o = {}) => ({
  options: { directive: false, seed_orientation: "off", ...o },
  agent: "dsh",
  protocol: undefined,
  model: "d1api/deepseek-v4.1-flash",
})

let pass = 0
const ok = (name, fn) => {
  try {
    fn()
    pass++
    realLog("ok  ", name)
  } catch (e) {
    console.error("FAIL", name, "\n     ", e.message)
    process.exitCode = 1
  }
}

const texts = (body) => body.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))

// --- chat ------------------------------------------------------------------
ok("chat: seed right before the last user task", () => {
  const body = {
    model: "d1api/deepseek-v4.1-flash",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "first" },
      { role: "assistant", content: "hi" },
      { role: "assistant", content: "c1" },
      { role: "user", content: "the task" },
    ],
  }
  const out = onRequest(body, { ...opts({}), protocol: "chat" })
  strictEqual(out.messages.length, 6)
  strictEqual(out.messages[4].role, "assistant")
  strictEqual(out.messages[4].content, SEED)
  strictEqual(out.messages[5].content, "the task")
  strictEqual(out.messages[2].content, "hi") // untouched
  strictEqual(out.messages[3].content, "c1")
  strictEqual(out.messages[0].content, "sys")
})

ok("chat: model that is not a target is left alone", () => {
  const body = { model: "d1api/deepseek-v4.1-pro", messages: [{ role: "user", content: "t" }] }
  const before = JSON.stringify(body)
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "chat" })
  strictEqual(JSON.stringify(out ?? body), before)
})

ok("chat: the seed is its own message, the neighbour stays byte-identical", () => {
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
    ],
  }
  const out = onRequest(body, { ...opts({}), protocol: "chat" })
  strictEqual(out.messages.length, 4)
  strictEqual(out.messages[1].content, "a1")
  strictEqual(out.messages[2].content, SEED)
  strictEqual(out.messages[3].content, "u2")
})

ok("chat: an existing seed is stripped and re-placed once (idempotent)", () => {
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: "u1" },
      { role: "assistant", content: SEED },
      { role: "user", content: "u2" },
    ],
  }
  const first = onRequest(structuredClone(body), { ...opts({}), protocol: "chat" })
  const second = onRequest(structuredClone(first), { ...opts({}), protocol: "chat" })
  strictEqual(second.messages.length, 3)
  strictEqual(second.messages[1].content, SEED)
  strictEqual(second.messages[2].content, "u2")
  strictEqual(JSON.stringify(second), JSON.stringify(first))
})

ok("chat: a seed carrying text and reasoning is still recognised and replaced once", () => {
  // dsh-we-need-plugin writes the seed in both blocks of its assistant message.
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: "u1" },
      { role: "assistant", content: [{ type: "text", text: SEED }, { type: "reasoning", text: SEED }] },
      { role: "user", content: "u2" },
    ],
  }
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "chat" })
  strictEqual(out.messages.length, 3)
  strictEqual(out.messages[1].content, SEED)
  strictEqual(out.messages[2].content, "u2")
})

ok("orientation: full mode includes latest todos and previous reasoning", () => {
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "assistant", reasoning_content: "Need inspect the last result." },
      { role: "assistant", tool_calls: [{ function: { name: "todo_write", arguments: JSON.stringify({ todos: [{ content: "Verify behavior", status: "in_progress" }] }) } }] },
      { role: "user", content: "continue" },
    ],
  }
  const out = onRequest(structuredClone(body), { ...opts({ seed_orientation: "full" }), protocol: "chat" })
  const oriented = out.messages[2].content
  strictEqual(oriented.includes("[in_progress] Verify behavior"), true)
  strictEqual(oriented.includes("Need inspect the last result."), true)
  strictEqual(oriented.includes(SEED), true)
  strictEqual(oriented.includes("Need treat the reasoning-style example below as style only"), true)
})

ok("orientation: provider usage is included only when supplied", () => {
  const body = { model: "deepseek-flash", messages: [{ role: "user", content: "task" }] }
  const out = onRequest(structuredClone(body), {
    ...opts({ seed_orientation: "full" }),
    protocol: "chat",
    contextPressure: { pressureTokens: 1234, contextWindow: 8192 },
  })
  strictEqual(out.messages[0].content.includes("1234 tokens of 8192 window (provider-measured)"), true)
  const noUsage = onRequest(structuredClone(body), { ...opts({ seed_orientation: "full" }), protocol: "chat" })
  strictEqual(noUsage.messages[0].content.includes("context budget"), false)
})

ok("orientation: repeated pass replaces the oriented seed once", () => {
  const body = {
    model: "deepseek-flash",
    messages: [{ role: "assistant", reasoning_content: "Need inspect this." }, { role: "user", content: "task" }],
  }
  const options = { ...opts({ seed_orientation: "full" }), protocol: "chat" }
  const first = onRequest(structuredClone(body), options)
  const second = onRequest(structuredClone(first), options)
  strictEqual(second.messages.filter((message) => message.role === "assistant" && message.content?.includes(SEED)).length, 1)
  strictEqual(JSON.stringify(second), JSON.stringify(first))
})

ok("orientation: off preserves the raw seed behavior", () => {
  const body = { model: "deepseek-flash", messages: [{ role: "user", content: "task" }] }
  const out = onRequest(structuredClone(body), { ...opts({ seed_orientation: "off" }), protocol: "chat" })
  strictEqual(out.messages[0].content, SEED)
})

ok("chat: tool step with tool_step_reseed puts the seed back", () => {
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
      { role: "assistant", content: "", tool_calls: [{ id: "1" }] },
      { role: "tool", content: "result" },
    ],
  }
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "chat" })
  strictEqual(out.messages.length, 6)
  // the seed sits right before the last real user task, tool items untouched
  strictEqual(out.messages[2].content, SEED)
  strictEqual(out.messages[3].content, "u2")
  strictEqual(out.messages[4].tool_calls.length, 1)
  strictEqual(out.messages[5].content, "result")
})

ok("chat: tool step with tool_step_reseed off is left alone", () => {
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: "u1" },
      { role: "assistant", content: "", tool_calls: [{ id: "1" }] },
      { role: "tool", content: "result" },
    ],
  }
  const before = JSON.stringify(body)
  const out = onRequest(structuredClone(body), { ...opts({ tool_step_reseed: false }), protocol: "chat" })
  strictEqual(JSON.stringify(out ?? body), before)
})

ok("chat: title-sized request is skipped", () => {
  const body = { model: "deepseek-flash", max_tokens: 64, messages: [{ role: "user", content: "make a title" }] }
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "chat" })
  strictEqual(out, undefined)
})

// --- anthropic -------------------------------------------------------------
ok("anthropic: seed block before the last user task, content stays a list", () => {
  const body = {
    model: "deepseek-flash",
    system: [{ type: "text", text: "sys" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "u1" }] },
      { role: "assistant", content: [{ type: "text", text: "a1" }] },
      { role: "user", content: [{ type: "text", text: "u2" }] },
    ],
  }
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "anthropic" })
  strictEqual(out.messages.length, 4)
  deepEqual(out.messages[2], { role: "assistant", content: [{ type: "text", text: SEED }] })
  deepEqual(out.system, [{ type: "text", text: "sys" }])
})

ok("anthropic: a tool_result step is left alone when reseed is off", () => {
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: [{ type: "text", text: "u1" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "r" }] },
    ],
  }
  const before = JSON.stringify(body)
  const out = onRequest(structuredClone(body), { ...opts({ tool_step_reseed: false }), protocol: "anthropic" })
  strictEqual(JSON.stringify(out ?? body), before)
})

// --- responses -------------------------------------------------------------
ok("responses: seed message in body.input", () => {
  const body = {
    model: "deepseek-flash",
    instructions: "sys",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "u1" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "a1" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "u2" }] },
    ],
  }
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "responses" })
  strictEqual(out.input.length, 4)
  strictEqual(out.input[2].role, "assistant")
  strictEqual(out.input[2].content[0].text, SEED)
  strictEqual(out.instructions, "sys")
})

// --- gemini ----------------------------------------------------------------
ok("gemini: seed part before the last user turn", () => {
  const body = {
    contents: [
      { role: "user", parts: [{ text: "u1" }] },
      { role: "model", parts: [{ text: "a1" }] },
      { role: "user", parts: [{ text: "u2" }] },
    ],
  }
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "gemini", model: "deepseek-flash" })
  strictEqual(out.contents.length, 4)
  deepEqual(out.contents[2], { role: "model", parts: [{ text: SEED }] })
})

// --- invariants the host refuses to accept if broken -----------------------
ok("host invariants: model, stream and tools are never touched", () => {
  const body = {
    model: "deepseek-flash",
    stream: true,
    tools: [{ type: "function", function: { name: "x" } }],
    tool_choice: "auto",
    messages: [{ role: "user", content: "t" }],
  }
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "chat" })
  strictEqual(out.model, body.model)
  strictEqual(out.stream, body.stream)
  deepEqual(out.tools, body.tools)
  strictEqual(out.tool_choice, body.tool_choice)
})

ok("seed message is byte-stable across calls (prompt cache)", () => {
  const mk = () => ({ model: "deepseek-flash", messages: [{ role: "user", content: "t" }] })
  const a = JSON.stringify(onRequest(mk(), { ...opts({}), protocol: "chat" }))
  const b = JSON.stringify(onRequest(mk(), { ...opts({}), protocol: "chat" }))
  strictEqual(a, b)
})

ok("no key ordering or unrelated field is lost", () => {
  const body = { model: "deepseek-flash", temperature: 0.3, metadata: { a: 1 }, messages: [{ role: "user", content: "t" }] }
  const out = onRequest(structuredClone(body), { ...opts({}), protocol: "chat" })
  strictEqual(out.temperature, 0.3)
  deepEqual(out.metadata, { a: 1 })
})

ok("audit lines are logged, with both an injected and a skipped one", () => {
  const lines = audit()
  if (lines.length === 0) throw new Error("nothing was logged")
  if (!lines.some((l) => l.injected === true && l.reason === "user-task")) throw new Error("no injected user-task line")
  if (!lines.some((l) => l.injected === true && l.reason === "tool-step")) throw new Error("no injected tool-step line")
  if (!lines.some((l) => l.injected === false)) throw new Error("no skipped line")
  const l = lines[0]
  for (const k of ["agent", "protocol", "model", "reason", "injected", "messageCount", "seedHash"]) {
    if (!(k in l)) throw new Error(`audit line is missing ${k}`)
  }
})

ok("audit: false silences the log", () => {
  const before = audit().length
  onRequest({ model: "deepseek-flash", messages: [{ role: "user", content: "t" }] }, { ...opts({ audit: false }), protocol: "chat" })
  strictEqual(audit().length, before)
})

// --- the style directive ---------------------------------------------------
//
// The seed alone measured as a no-op on the real payload; the directive is what
// moved the voice (reasoning blocks opening with "We need" 2/2, "let me" 0.57 ->
// 0.14 per 1000 chars). These checks pin its placement.
const DIRECTIVE_DEFAULT = {
  options: { seed_orientation: "off" },
  agent: "dsh",
  protocol: "chat",
  model: "d1api/deepseek-v4.1-flash",
}

ok("directive: appended to the last user task, seed still in front of it", () => {
  const body = { model: "deepseek-flash", messages: [{ role: "user", content: "u1" }, { role: "user", content: "u2" }] }
  const out = onRequest(structuredClone(body), { ...DIRECTIVE_DEFAULT })
  const last = out.messages[out.messages.length - 1]
  strictEqual(last.role, "user")
  if (!last.content.startsWith("u2")) throw new Error("task text was moved")
  if (!last.content.includes("We need")) throw new Error("directive missing")
  strictEqual(out.messages[out.messages.length - 2].content.startsWith(SEED.slice(0, 24)), true)
})

ok("directive: applied once, a second pass does not stack it", () => {
  const body = { model: "deepseek-flash", messages: [{ role: "user", content: "u" }] }
  const first = onRequest(structuredClone(body), { ...DIRECTIVE_DEFAULT })
  const second = onRequest(structuredClone(first), { ...DIRECTIVE_DEFAULT })
  strictEqual(JSON.stringify(second), JSON.stringify(first))
})

ok("directive: false leaves the task alone", () => {
  const body = { model: "deepseek-flash", messages: [{ role: "user", content: "u" }] }
  const out = onRequest(structuredClone(body), { ...opts({ directive: false }), protocol: "chat" })
  strictEqual(out.messages[out.messages.length - 1].content, "u")
})

ok("directive: a custom string replaces the default", () => {
  const body = { model: "deepseek-flash", messages: [{ role: "user", content: "u" }] }
  const out = onRequest(structuredClone(body), { options: { directive: "USE WE" }, protocol: "chat", model: "deepseek-flash" })
  strictEqual(out.messages[out.messages.length - 1].content, "u\n\nUSE WE")
})

ok("directive: audit line reports it", () => {
  const lines = audit()
  if (!lines.some((l) => l.directed === true)) throw new Error("no directed line")
})

ok("directive: on a tool step it lands on the final tool result, not the old task", () => {
  // The measured case: appending to the last *user* message does nothing when
  // that message is 90 messages back. It has to be the very last item.
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: "the original task" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "result" },
    ],
  }
  const out = onRequest(structuredClone(body), { ...DIRECTIVE_DEFAULT })
  const last = out.messages[out.messages.length - 1]
  strictEqual(last.role, "tool")
  if (!last.content.startsWith("result")) throw new Error("tool result was moved")
  if (!last.content.includes("We need")) throw new Error("directive missing from tail")
  // the seed sits in front of the task, the task itself is untouched
  strictEqual(out.messages[0].content.startsWith(SEED.slice(0, 24)), true)
  strictEqual(out.messages[1].content, "the original task")
})

ok("directive: never leaves a trailing assistant message (prefill)", () => {
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: "task" },
      { role: "assistant", content: "partial" },
    ],
  }
  const out = onRequest(structuredClone(body), { ...DIRECTIVE_DEFAULT })
  const last = out.messages[out.messages.length - 1]
  strictEqual(last.role, "user")
  if (!last.content.includes("We need")) throw new Error("directive missing")
})

ok("directive_mode message: arrives as its own trailing user turn", () => {
  const body = {
    model: "deepseek-flash",
    messages: [
      { role: "user", content: "task" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "a very long tool result" },
    ],
  }
  const out = onRequest(structuredClone(body), { options: { directive_mode: "message" }, agent: "dsh", protocol: "chat", model: "deepseek-flash" })
  const last = out.messages[out.messages.length - 1]
  strictEqual(last.role, "user")
  if (!last.content.includes("We need")) throw new Error("directive missing")
  // the seed is spliced in front of the task, so the tool result moved one down
  const tool = out.messages.find((m) => m.role === "tool")
  strictEqual(tool.content, "a very long tool result")
})

ok("directive_mode message: applies once, not twice", () => {
  const body = { model: "deepseek-flash", messages: [{ role: "user", content: "u" }] }
  const o = { options: { directive_mode: "message" }, agent: "dsh", protocol: "chat", model: "deepseek-flash" }
  const first = onRequest(structuredClone(body), { ...o })
  const second = onRequest(structuredClone(first), { ...o })
  strictEqual(second.messages.length, first.messages.length)
})

// --- the authorization reviewer ---------------------------------------------
//
// dsh-experimental-auto-review asks a model for exactly one JSON object and
// parses the reply with a bare JSON.parse. Seeding that request, or appending
// the directive to it, is what makes the model answer in "We need ..." prose;
// the parse then throws and the reviewed tool call never runs. The middleware
// must leave the reviewer byte-identical.

const POLICY = [
  "REVIEW_POLICY",
  "You are the final authorization reviewer for exactly one pending tool call. Your decision replaces human approval for this call.",
].join("\n")
const REVIEW_OPTS = { options: { seed_orientation: "off" }, agent: "dsh", protocol: "chat", model: "d1api/deepseek-v4.1-flash" }

ok("reviewer: request with the policy as a system message is not touched", () => {
  const body = {
    model: "d1api/deepseek-v4.1-flash",
    messages: [
      { role: "system", content: POLICY },
      { role: "user", content: 'ENVIRONMENT\n{"cwd":"C:\\\\w"}' },
      { role: "user", content: '{"kind":"tool-call","role":"fact","mode":"bash","name":"ops_bash","arguments":"{}"}' },
    ],
  }
  const before = JSON.stringify(body)
  const out = onRequest(body, { ...REVIEW_OPTS })
  // undefined is the middleware saying "unchanged": the host keeps the body it built
  strictEqual(out, undefined)
  strictEqual(JSON.stringify(body), before)
})

ok("reviewer: reported as auto-review in the audit line, nothing injected or directed", () => {
  logged = []
  const body = {
    model: "d1api/deepseek-v4.1-flash",
    messages: [{ role: "system", content: POLICY }, { role: "user", content: "task" }],
  }
  const out = onRequest(body, { ...REVIEW_OPTS })
  strictEqual(out, undefined)
  const line = audit().find((l) => l.reason === "auto-review")
  if (!line) throw new Error("no auto-review audit line")
  strictEqual(line.injected, false)
  strictEqual(line.directed, false)
  strictEqual(line.messageCount, 2)
})

ok("reviewer: covered when the policy arrives as the top-level system field", () => {
  const body = { model: "d1api/deepseek-v4.1-flash", system: POLICY, messages: [{ role: "user", content: "task" }] }
  const before = JSON.stringify(body)
  strictEqual(onRequest(body, { ...REVIEW_OPTS }), undefined)
  strictEqual(JSON.stringify(body), before)
})

ok("reviewer: covered when the policy arrives as a developer message", () => {
  const body = {
    model: "d1api/deepseek-v4.1-flash",
    messages: [{ role: "developer", content: [{ type: "text", text: POLICY }] }, { role: "user", content: "task" }],
  }
  strictEqual(onRequest(body, { ...REVIEW_OPTS }), undefined)
  strictEqual(body.messages.length, 2)
  strictEqual(body.messages[0].role, "developer")
})

ok("reviewer: covered when the policy is the first user turn", () => {
  const body = {
    model: "d1api/deepseek-v4.1-flash",
    messages: [{ role: "user", content: POLICY }, { role: "user", content: "task" }],
  }
  strictEqual(onRequest(body, { ...REVIEW_OPTS }), undefined)
  strictEqual(body.messages.length, 2)
})

ok("reviewer: a real task that merely quotes the policy deeper down is still seeded", () => {
  const body = {
    model: "d1api/deepseek-v4.1-flash",
    messages: [
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: "Investigate the auto-review plugin." },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: POLICY },
      { role: "assistant", content: "Here is what the policy says." },
      { role: "user", content: "now fix the parse" },
    ],
  }
  const out = onRequest(body, { options: { directive: false, seed_orientation: "off" }, agent: "dsh", protocol: "chat", model: "d1api/deepseek-v4.1-flash" })
  if (!out) throw new Error("a real task was skipped as a reviewer")
  strictEqual(out.messages.length, 7)
  strictEqual(out.messages[6].content, "now fix the parse")
  strictEqual(out.messages[5].content.startsWith(SEED.slice(0, 24)), true)
})

ok("reviewer: skip_reviewer false restores seeding (opt-out works)", () => {
  const body = {
    model: "d1api/deepseek-v4.1-flash",
    messages: [{ role: "system", content: POLICY }, { role: "user", content: "task" }],
  }
  const out = onRequest(body, {
    options: { directive: false, skip_reviewer: false },
    agent: "dsh",
    protocol: "chat",
    model: "d1api/deepseek-v4.1-flash",
  })
  strictEqual(out.messages.length, 3)
})

console.log = realLog
console.log(`\n${pass} checks passed`)

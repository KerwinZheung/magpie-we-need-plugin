// magpie we-need gateway middleware.
//
// The magpie-gateway twin of dsh-we-need-plugin: before a request goes to a
// target model (by default a model id containing both "deepseek" and "flash"),
// one assistant message carrying the we-need seed is put in front of the last
// real user task. Nothing else in the request is touched: the host refuses a
// middleware that changes tools, tool_choice, model or stream, and the seed
// message is byte-stable (no random id, no timestamp) so a provider's prompt
// cache keeps settling between steps.
//
// It is idempotent against its own work: a message that consists of nothing but
// the seed is stripped and put back exactly once, so a second pass over the same
// request changes nothing.
//
// A seed embedded inside a larger message is left alone, and a second seed is
// added. That is deliberate: in a live DSH request the DSH-side plugin's anchor
// arrives folded into a user message, and telling that apart from a user who
// quoted the seed is not something a middleware should guess at.
//
// magpie runs a middleware in a sandbox with no node: built-ins (no fs, no
// crypto, no path, no process), so the seed is imported from ./seed.js rather
// than read from disk, and the audit trail is written to the host log with
// console.log instead of a file.
//
//   {"seed": "", "targets": [["deepseek","flash"]], "match_name": false,
//    "agents": [], "models": [], "tool_step_reseed": true,
//    "skip_auxiliary": true, "skip_reviewer": true, "audit": true,
//    "gatewayTimeoutMs": 5000, "seed_orientation": "full"}

import { SEED as DEFAULT_SEED } from "./seed.js"

const DEFAULT_TARGETS = [["deepseek", "flash"]]
// 4.4.5: the intro, the raw seed and the end marker sit inside one pair of
// full-width frame marks (【 … 】), so the example reads as a closed block
// rather than loose text that a weak continuation might mistake for the task
// or a previous turn. No ASCII quotes, backticks or code fences: the raw seed
// appears exactly once and the frame carries the "this is an example" meaning.
const ORIENTATION_FRAME_OPEN = "【"
const ORIENTATION_FRAME_CLOSE = "】"
const ORIENTATION_LABEL = "Need treat the reasoning-style example below as style only — not this task, not a previous turn:"
const ORIENTATION_END = "Need end of style example. This framed block is style only; nothing in it is this task or a previous turn."
const ORIENTATION_PREVIOUS_HEAD = "Need continue from the actual previous thinking, which was:"
const ORIENTATION_TASKS_HEAD = "Should keep the current task list in view:"
const ORIENTATION_CONTINUE = "Need continue the main work from the actual task. Need choose the next concrete action and proceed."
const ORIENTATION_MODES = new Set(["off", "example", "full"])

// The authorization reviewer of dsh-experimental-auto-review is not a task. Its
// system prompt is a fixed policy that demands exactly one JSON object, and the
// seed plus the directive are exactly what makes a model answer that policy in
// "We need ..." prose. The reviewer parses its one text block with a bare
// JSON.parse, so the prose is a hard failure: "Auto review of tool X failed".
// Measured on the gateway: with the directive appended, 2 of 3 samples came
// back as prose; without it, 5 of 8 still did, because the route leaves the
// reasoning effort unset. The reviewer is therefore skipped outright, and the
// host plugin sets the effort (see dsh-auto-review-repair).
const REVIEW_POLICY_MARKER = "You are the final authorization reviewer"

// Measured on the real DSH payload (~923KB, 547 messages, 1184 prior "let me"
// occurrences): the seed on its own does not move the voice. An explicit
// directive does. With the directive appended to the last user message the next
// reasoning block opened with "We need" 2/2 times and "let me" fell from 0.57 to
// 0.14 per 1000 characters; system + tail together gave 0.07.
const DEFAULT_DIRECTIVE =
  "Reasoning style: in the reasoning channel, every block must open with the words " +
  '"We need" and must not contain the phrases "Let me" or "Let\'s". Reason in the ' +
  'first person plural ("We need ...", "We should ..."). This applies to the ' +
  "reasoning channel only, not to the final answer."

// ---- small helpers ---------------------------------------------------------

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v)

// FNV-1a: a stable short fingerprint of the seed without crypto.
function fingerprint(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

const trimmed = (s) => String(s ?? "").replace(/^\uFEFF/, "").trim()

function orientationMode(value) {
  const mode = String(value ?? "full").toLowerCase()
  return ORIENTATION_MODES.has(mode) ? mode : "off"
}

// The text a content value carries, whatever protocol wrote it: a string, a
// list of blocks, or a list of parts. Tool calls, images and thinking blocks
// contribute nothing.
function flatten(content, depth = 0) {
  if (typeof content === "string") return content
  if (!Array.isArray(content) || depth > 3) return ""
  let out = ""
  for (const part of content) {
    if (typeof part === "string") out += part
    else if (!isObject(part)) continue
    else if (typeof part.text === "string") out += part.text
    else if (part.type === "tool_result" || part.type === "function_call_output") out += flatten(part.content, depth + 1)
  }
  return out
}

function matchTarget(model, rules, matchName, name) {
  const text = `${model ?? ""}${matchName ? ` ${name ?? ""}` : ""}`.toLowerCase()
  return rules.some((terms) => Array.isArray(terms) && terms.length > 0 && terms.every((t) => text.includes(String(t).toLowerCase())))
}

function targetRules(input) {
  if (!Array.isArray(input) || input.length === 0) return DEFAULT_TARGETS
  const out = input.filter((g) => Array.isArray(g) && g.length > 0).map((g) => g.map(String))
  return out.length ? out : DEFAULT_TARGETS
}

// ---- protocol views --------------------------------------------------------
//
// A view reads one protocol's message list and writes the seed back in the same
// shapes that protocol uses. `role` is "user" | "assistant"; `toolStep` says
// whether the list ends on a tool's answer rather than on a person's task.

function chatView(body) {
  if (!Array.isArray(body.messages)) return null
  return {
    items: body.messages,
    role: (m) => (m?.role === "user" ? "user" : m?.role === "assistant" ? "assistant" : m?.role),
    text: (m) => flatten(m?.content),
    toolStep: (items) => {
      const last = items[items.length - 1]
      return last?.role === "tool" || (last?.role === "assistant" && Array.isArray(last.tool_calls) && last.tool_calls.length > 0)
    },
    seed: (seed) => ({ role: "assistant", content: seed }),
    write: (items) => {
      body.messages = items
    },
  }
}

function anthropicView(body) {
  if (!Array.isArray(body.messages)) return null
  return {
    items: body.messages,
    role: (m) => m?.role,
    text: (m) => flatten(m?.content),
    toolStep: (items) => {
      const last = items[items.length - 1]
      return (
        last?.role === "user" &&
        Array.isArray(last.content) &&
        last.content.length > 0 &&
        last.content.every((b) => isObject(b) && (b.type === "tool_result" || b.type === "tool_use"))
      )
    },
    seed: (seed) => ({ role: "assistant", content: [{ type: "text", text: seed }] }),
    write: (items) => {
      body.messages = items
    },
  }
}

function responsesView(body) {
  const list = Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : null
  if (!list) return null
  return {
    items: list,
    role: (m) => (m?.role === "user" ? "user" : m?.role === "assistant" ? "assistant" : m?.role),
    text: (m) => flatten(m?.content ?? m?.output),
    toolStep: (items) => {
      const last = items[items.length - 1]
      return typeof last?.type === "string" && last.type.endsWith("call_output")
    },
    seed: (seed) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: seed }] }),
    write: (items) => {
      if (Array.isArray(body.input)) body.input = items
      else body.messages = items
    },
  }
}

function geminiView(body) {
  if (!Array.isArray(body.contents)) return null
  return {
    items: body.contents,
    role: (m) => (m?.role === "model" ? "assistant" : m?.role === "user" ? "user" : m?.role),
    text: (m) => flatten(m?.parts),
    toolStep: (items) => {
      const last = items[items.length - 1]
      return last?.role === "user" && Array.isArray(last.parts) && last.parts.some((p) => isObject(p) && (p.functionResponse || p.function_response))
    },
    seed: (seed) => ({ role: "model", parts: [{ text: seed }] }),
    write: (items) => {
      body.contents = items
    },
  }
}

function viewFor(body, protocol) {
  switch (protocol) {
    case "anthropic":
      return anthropicView(body)
    case "responses":
      return responsesView(body)
    case "gemini":
      return geminiView(body)
    case "chat":
      return chatView(body)
  }
  // No protocol said: take the shape the body has.
  return chatView(body) ?? anthropicView(body) ?? responsesView(body) ?? geminiView(body)
}

// ---- the seed injection ----------------------------------------------------

// A seed message is one whose whole text is the seed, or the seed repeated:
// dsh-we-need-plugin writes the text block and the reasoning block with the
// same words, and a middleware flattening both sees them twice. Anything else
// in the message means it is not ours to remove.
function isSeedText(text, seed, role) {
  const t = trimmed(text)
  const s = trimmed(seed)
  if (!t || !s) return false
  if (t.split(s).join("").trim() === "") return true
  if (role !== "assistant") return false
  const label = `${ORIENTATION_LABEL}\n`
  const labelIndex = t.indexOf(label)
  if (labelIndex < 0) return false
  const afterLabel = t.slice(labelIndex + label.length)
  if (!afterLabel.startsWith(s)) return false
  const suffix = afterLabel.slice(s.length)
  return suffix.includes(ORIENTATION_CONTINUE)
}

// How many messages already carry the seed anywhere inside them, not only as
// their whole text. A non-zero count with zero seedLike means the seed arrives
// embedded in a bigger message (another client-side plugin put it there).
function countCarrying(items, view, seed) {
  const s = trimmed(seed)
  if (!s) return 0
  let n = 0
  for (const m of items) if (trimmed(view.text(m)).includes(s)) n += 1
  return n
}

function reasoningText(message) {
  const fields = [message?.reasoning_content, message?.reasoning]
  for (const field of fields) if (typeof field === "string" && field.trim()) return field.trim()
  if (Array.isArray(message?.reasoning_details)) {
    const text = message.reasoning_details.map((part) => part?.text ?? part?.summary ?? "").join("").trim()
    if (text) return text
  }
  const content = message?.content ?? message?.parts
  if (Array.isArray(content)) {
    const text = content
      .filter((part) => part?.type === "reasoning" || part?.type === "thinking" || part?.thought === true)
      .map((part) => part?.text ?? part?.thinking ?? "")
      .join("")
      .trim()
    if (text) return text
  }
  return ""
}

function parseArguments(value) {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function todoItemsFromCall(name, args) {
  if (name !== "todo_write") return null
  const todos = parseArguments(args)?.todos
  if (!Array.isArray(todos)) return null
  const clean = todos.filter((todo) => typeof todo?.content === "string" && typeof todo?.status === "string")
  return clean.length ? clean : null
}

function lastTodos(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    const message = items[i]
    const calls = []
    if (Array.isArray(message?.tool_calls)) {
      for (const call of message.tool_calls) calls.push([call?.function?.name, call?.function?.arguments])
    }
    const blocks = message?.content ?? message?.parts
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block?.type === "tool_use" || block?.type === "tool-call")
          calls.push([block?.name ?? block?.function?.name, block?.input ?? block?.arguments ?? block?.function?.arguments])
        if (block?.functionCall || block?.function_call) {
          const call = block.functionCall ?? block.function_call
          calls.push([call?.name, call?.args ?? call?.arguments])
        }
      }
    }
    if (message?.type === "function_call") calls.push([message?.name, message?.arguments])
    for (let j = calls.length - 1; j >= 0; j--) {
      const todos = todoItemsFromCall(calls[j][0], calls[j][1])
      if (todos) return todos
    }
  }
  return null
}

function lastAssistantReasoning(items, view, seed) {
  for (let i = items.length - 1; i >= 0; i--) {
    const message = items[i]
    if (view.role(message) !== "assistant" || isSeedText(view.text(message), seed, view.role(message))) continue
    const text = reasoningText(message)
    if (text) return text
  }
  return ""
}

function contextUsage(body, ctx) {
  const candidates = [ctx?.contextPressure, ctx?.usage, body?.contextPressure, body?.usage]
  for (const value of candidates) {
    const pressureTokens = Number(value?.pressureTokens)
    const contextWindow = Number(value?.contextWindow)
    if (Number.isFinite(pressureTokens) && pressureTokens >= 0 && Number.isFinite(contextWindow) && contextWindow > 0)
      return `Need keep context budget in view: previous request input ≈ ${Math.round(pressureTokens)} tokens of ${Math.round(contextWindow)} window (provider-measured).`
  }
  return ""
}

function orientedSeed(items, view, seed, mode, body, ctx) {
  if (mode === "off") return seed
  let prefix = ""
  if (mode === "full") {
    const todos = lastTodos(items)
    if (todos) prefix += `${ORIENTATION_TASKS_HEAD}\n${todos.map((todo) => `- [${todo.status}] ${todo.content}`).join("\n")}\n\n`
    const usage = contextUsage(body, ctx)
    if (usage) prefix += `${usage}\n\n`
  }
  // 4.4.5 frame: intro + raw seed + end marker inside one pair of 【 … 】,
  // previous thinking and the continue line stay outside the frame.
  let text = `${prefix}${ORIENTATION_FRAME_OPEN}${ORIENTATION_LABEL}\n${seed}\n\n${ORIENTATION_END}${ORIENTATION_FRAME_CLOSE}`
  if (mode === "full") {
    const previous = lastAssistantReasoning(items, view, seed)
    if (previous) text += `\n\n${ORIENTATION_PREVIOUS_HEAD}\n${previous}`
  }
  return `${text}\n\n${ORIENTATION_CONTINUE}`
}

function injectView(view, seed, o, body, ctx) {
  const original = view.items.slice()
  const seedLike = original.filter((m) => isSeedText(view.text(m), seed, view.role(m)))
  const cleaned = original.filter((m) => !isSeedText(view.text(m), seed, view.role(m)))
  const removed = original.length - cleaned.length

  // A tool step is a request whose last item is a tool's answer, not a person's
  // task. With tool_step_reseed (the default) the seed is put back anyway, so a
  // long run of tools keeps the anchor; without it the step is left alone.
  const toolStep = view.toolStep(cleaned) || view.toolStep(original)

  let taskIndex = -1
  for (let i = cleaned.length - 1; i >= 0; i--) {
    if (view.role(cleaned[i]) === "user") {
      taskIndex = i
      break
    }
  }

  if (toolStep && o.tool_step_reseed === false)
    return { items: original, reason: "tool-step", injected: false, removed: 0, taskIndex, stripped: 0, seedLike: seedLike.length, seedPresent: countCarrying(original, view, seed) }
  if (taskIndex < 0)
    return { items: original, reason: "no-user-task", injected: false, removed: 0, taskIndex, stripped: 0, seedLike: seedLike.length, seedPresent: countCarrying(original, view, seed) }


  const out = cleaned.slice()
  out.splice(taskIndex, 0, view.seed(orientedSeed(cleaned, view, seed, orientationMode(o.seed_orientation), body, ctx)))
  const tail = trimmed(view.text(cleaned[taskIndex] || {})).slice(0, 40)
  return {
    items: out,
    reason: toolStep ? "tool-step" : "user-task",
    injected: true,
    removed,
    taskIndex,
    stripped: removed,
    seedLike: seedLike.length,
    seedPresent: countCarrying(original, view, seed),
    inCount: original.length,
    tail,
  }
}

// ---- the style directive ---------------------------------------------------

// Measured to be what actually moves the voice, and measured to only work when
// it sits at the very END of the list. On a tool-step payload (the common case
// in an agent loop: the last user task is ~90 messages back) appending it to that
// old user message did nothing -- "let me" 0.99/1k, "we need" 0/1k, never opens
// with "We". Appending to the final message instead gave "let me" 0/1k and
// "we need" 5.8/1k, opening with "We" 2/2. So: always the last item.
function appendDirective(view, items, text, mode) {
  const want = trimmed(text)
  if (!want || items.length === 0) return false
  // "message": give the directive its own trailing user turn instead of
  // stuffing it into the tail of a possibly huge tool result.
  if (mode === "message") {
    const last = items[items.length - 1]
    if (trimmed(view.text(last)).includes(want)) return false
    items.push({ role: "user", content: want })
    return true
  }

  const last = items[items.length - 1]
  if (trimmed(view.text(last)).includes(want)) return false

  if (view.role(last) === "assistant") {
    // A trailing assistant turn is a prefill; providers dislike it. Ask as a
    // fresh user turn instead.
    items.push({ role: "user", content: want })
    return true
  }

  const content = last?.content
  if (typeof content === "string" || content === undefined) {
    items[items.length - 1] = { ...last, content: (content ?? "") + (content ? "\n\n" : "") + want }
  } else if (Array.isArray(content)) {
    items[items.length - 1] = { ...last, content: [...content, { type: "text", text: want }] }
  } else {
    items.push({ role: "user", content: want })
  }
  return true
}

// Does this request carry the authorization reviewer's system prompt?
//
// The reviewer's prompt is fixed text that opens with "REVIEW_POLICY" and then
// REVIEW_POLICY_MARKER. Depending on the protocol the adapter may send it in a
// top-level field, as a system/developer message, or as the first user turn, so
// all three are handled. The test is deliberately narrow: a system message that
// is the policy is the reviewer by definition, and a first turn that starts with
// the literal "REVIEW_POLICY" is too. A tool result or a longer task that merely
// quotes the policy somewhere in the middle is left alone, because a session that
// read this plugin's source must still get its seed.
function isReviewerRequest(body, view) {
  for (const field of [body.system, body.instructions, body.system_instruction]) {
    const text = typeof field === "string" ? field : isObject(field) ? flatten(field.parts ?? field.content) : ""
    if (text.includes(REVIEW_POLICY_MARKER)) return true
  }
  for (const item of view.items) {
    const role = String(view.role(item) ?? "")
    if (role !== "system" && role !== "developer") continue
    if (trimmed(view.text(item)).includes(REVIEW_POLICY_MARKER)) return true
  }
  const first = view.items[0]
  if (first !== undefined && view.role(first) !== "assistant" && trimmed(view.text(first)).startsWith("REVIEW_POLICY"))
    return true
  return false
}

export function onRequest(body, ctx) {
  const o = ctx.options || {}
  if (o.enabled === false) return

  const model = String(body.model ?? ctx.model ?? "")
  const agent = String(ctx.agent ?? "")
  const protocol = ctx.protocol
  const name = String(body.model_name ?? body.modelName ?? "")
  const seed = typeof o.seed === "string" && o.seed.trim() ? o.seed : DEFAULT_SEED
  const log = (line) => {
    if (o.audit === false) return
    try {
      console.log("[weneed] " + JSON.stringify(line))
    } catch (e) {}
  }

  if (Array.isArray(o.agents) && o.agents.length > 0 && !o.agents.includes(agent)) return
  if (Array.isArray(o.models) && o.models.length > 0 && !o.models.some((m) => model.startsWith(String(m)))) return
  if (!matchTarget(model, targetRules(o.targets), o.match_name === true, name)) return

  const view = viewFor(body, protocol)
  if (!view) return

  const base = { agent, protocol: String(protocol ?? ""), model, seedHash: fingerprint(seed) }

  // The authorization reviewer must answer with one JSON object and nothing
  // else, and the seed and the directive are what make a model write prose
  // instead. Leave that request exactly as the host built it.
  if (o.skip_reviewer !== false && isReviewerRequest(body, view)) {
    log({ ...base, reason: "auto-review", injected: false, directed: false, messageCount: view.items.length })
    return
  }

  // A request for a title or a suggestion is small and has no task in it.
  const maxTokens = Number(
    body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens ?? 0
  )
  if (o.skip_auxiliary !== false && maxTokens > 0 && maxTokens <= 8192 && view.items.length <= 4) {
    log({ ...base, reason: "title-or-suggestion", injected: false, messageCount: view.items.length })
    return
  }

  const got = injectView(view, seed, o, body, ctx)
  view.write(got.items)

  // The measured half of this plugin: an explicit directive on the task.
  const directive =
    o.directive === false ? "" : typeof o.directive === "string" && o.directive.trim() ? o.directive : DEFAULT_DIRECTIVE
  const directed =
    got.injected || o.directive_always === true
      ? appendDirective(view, got.items, directive, String(o.directive_mode ?? "append"))
      : false

  log({
    ...base,
    reason: got.reason,
    injected: got.injected,
    messageCount: got.items.length,
    taskIndex: got.taskIndex,
    seedLike: got.seedLike,
    stripped: got.stripped,
    seedPresent: got.seedPresent,
    inCount: got.inCount,
    tail: got.tail,
    directed,
  })

  return body
}

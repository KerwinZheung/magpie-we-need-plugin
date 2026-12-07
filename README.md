# magpie-we-need-plugin

A we-need seed injector for the **magpie** gateway. Version 4.4.5 tracks the
`seedOrientation` flow from
[`dsh-we-need-plugin`](https://github.com/Lichadai/dsh-we-need-plugin) v4.4.5.

`dsh-we-need-plugin` hooks DSH's own `llm/stream` event. That only covers traffic
DSH creates itself. Everything else that leaves this machine through the magpie
gateway — codex, other agents, anything not going through DSH — never sees the
seed. This middleware sits in the gateway instead, so it runs once for every
request magpie forwards, whoever produced it.

## How it works

magpie loads a gateway middleware and hands it each request body before the
request goes upstream. Returning a body replaces the request; returning
`undefined` leaves it alone.

```
magpie plugin add github:KerwinZheung/magpie-we-need-plugin
```

Install by the GitHub spec, not by a local path: magpie then owns the files and
can update them. Every management command below uses the plugin's short name
`magpie-we-need-plugin`, which is the same on Windows, macOS and Linux — no
user directory or drive letter is involved.

On each request the middleware:

1. picks a protocol view — `chat`, `anthropic`, `responses`, `gemini`;
2. bails out if the model is not a target (`deepseek` **and** `flash`, by default);
3. bails out on title/suggestion-sized requests, and on auxiliary calls;
4. removes any seed already present (a previous run of itself, or the
   DSH-side plugin's own seed), so the result is idempotent;
5. inserts **one** assistant message holding the oriented seed, immediately before the
   last real user task.

With `seed_orientation: "full"` (the default), the seed message includes the
latest `todo_write` list when present, then a framed raw seed example
(`【 … 】` — 4.4.5), the latest assistant reasoning when present, and a
continuation cue. Provider-measured context usage is included only when Magpie
supplies `contextPressure` with `pressureTokens` and `contextWindow`; otherwise
that section is omitted. The `example` mode omits current-state and
previous-reasoning sections, while `off` keeps the raw seed with no frame or
labels.

The seed message is a separate message. Neighbouring messages are not touched,
so their bytes stay identical to what the client sent. The seed text itself is
also byte-stable across calls, which keeps prompt caching effective.

### Tool steps

A tool step is a request whose last message is a tool result. `dsh-we-need-plugin`
v3 re-injects the seed on tool steps (`toolStepReseed`) because without it long
tool runs drift away from the task. This middleware does the same by default
(`tool_step_reseed: true`), which is the v3 behaviour rather than the v2 one.

## The directive: what actually changes the voice

The seed is an *example*, not an instruction. Measured against the real DSH
payload (621 messages, ~923KB, 1184 prior `let me` occurrences in history), the
seed on its own did **not** move the voice: `let me` stayed at 0.43-0.44 per
1000 reasoning characters, and the block never opened with `We need`.

An explicit directive does. Same payload, next reasoning block:

| arm | `let me` / 1k chars | `we need` / 1k chars | opens with `We` |
| --- | --- | --- | --- |
| no seed | 0.43 | 0.10 | 0/2 |
| seed only (v1 behaviour) | 0.44 | 0.29 | 0/2 |
| directive only, no seed | 0.39 | 0.42 | 1/2 |
| seed + directive | 0.50 | 0.30 | 2/2 |

Why: the seed is 921 characters against a 1,062,449-character payload — 0.081%
— while 225 of 278 assistant messages already contain `let me`. The model is
imitating the far more massive in-context demonstration, so a single example
loses. A directive is a rule, not an example, and rules survive the noise.

Placement was measured too, and it is the difference between working and not.
A tool step is the common case in an agent loop, and there the last user task sits
~90 messages back. Appending the directive to **that** message did nothing
(`let me` 0.99/1k, `we need` 0/1k, never opens with `We`). Appending it to the
**final** message — the tool result — gave `let me` 0/1k and `we need` 5.8/1k,
opening with `We` 2/2. A fresh trailing user message worked as well (5.8/1k).
The system message, measured the same way, produced empty reasoning.

So the default is: **append to the last item of the list**, whatever it is. If
that item is an assistant message (a prefill, which providers dislike), a fresh
user turn carrying the directive is appended instead.

So the plugin ships two halves: an oriented seed example (adapted to the
`dsh-we-need-plugin` v4.4.5 flow, but kept compact for gateway requests) and the
directive (measured to work). Either can be disabled.

```
magpie plugin options magpie-we-need-plugin '{"directive": false}'
magpie plugin options magpie-we-need-plugin '{"directive": "Always open reasoning with We need."}'
```

## Options

Read the package's own suggestions:

```
magpie plugin options magpie-we-need-plugin
```

Set them by the plugin name (a local path works too, but then magpie cannot
update the plugin):

```
magpie plugin options magpie-we-need-plugin '{"tool_step_reseed": false}'
```

| key | default | meaning |
| --- | --- | --- |
| `targets` | `[["deepseek","flash"]]` | groups of substrings; a model matches when it contains **all** terms of any group, case-insensitively |
| `match_name` | `false` | also match against `ctx`'s display name |
| `tool_step_reseed` | `true` | inject again on tool steps (v3 behaviour) |
| `skip_auxiliary` | `true` | skip title/suggestion-sized requests (`max_completion_tokens` ≤ 8192 and ≤ 4 messages) |
| `skip_reviewer` | `true` | skip DSH's auto-review reviewer (a request whose system prompt is the reviewer policy). The reviewer must answer with one bare JSON object, and the directive makes it answer in prose instead |
| `audit` | `true` | write one log line per decision |
| `agents` | — | optional allow-list, e.g. `["dsh","codex"]` |
| `models` | — | optional allow-list of full model ids |
| `seed` | — | override the seed text |
| `seed_orientation` | `full` | `off`, `example` or `full`; the full mode follows the v4.4.5 orientation order (framed seed example) and omits unavailable context |
| `directive` | built-in English text | `false` disables it; a string replaces it. Appended to the last user task |
| `gatewayTimeoutMs` | `5000` | magpie clamps this to 100–30000 |

## Auditing

magpie's middleware sandbox has **no filesystem**: no `node:fs`, no `process`,
no `fetch`, no timers. It can only import files that sit beside it. So there is
no `~/.config/magpie/weneed-audit.jsonl` here — the audit goes to magpie's own
log:

```
grep -a "\[weneed\]" "%LOCALAPPDATA%\magpie\logs\app.log"
```

Each line is one JSON object:

```json
{"agent":"dsh","protocol":"chat","model":"d1api/deepseek-v4.1-flash","seedHash":"27dac521","reason":"tool-step","injected":true,"messageCount":48,"taskIndex":30,"seedLike":0,"stripped":0,"seedPresent":2,"inCount":48,"tail":"...","directed":true}
```

- `reason` — `user-task`, `tool-step`, `not-target`, `no-user-task`, `title-or-suggestion`, `auxiliary`
- `injected` — whether this middleware added a seed to this request
- `seedLike` — messages that consist *only* of the seed (these get removed and re-placed)
- `stripped` — how many were removed
- `seedPresent` — messages that *contain* the seed anywhere, even embedded in a
  bigger message. Non-zero with `seedLike: 0` means someone else's copy arrived
  and this middleware added a second one.
- `inCount` / `messageCount` — message count before and after
- `seedHash` — FNV-1a of the seed, to confirm which seed is in force
- `directed` — whether the style directive was appended on this request

## Layout

| file | role |
| --- | --- |
| `weneed.middleware.js` | the middleware; zero `node:` imports |
| `seed.js` | the seed as a JS string, because the sandbox cannot read `seed.txt` |
| `seed.txt` | human-readable copy; `test.mjs` asserts it equals `seed.js` |
| `test.mjs` | 37 checks, run with `node test.mjs` |

## Tests

```
node test.mjs
```

Covers all four protocol shapes, target matching, the seed being its own message
with untouched neighbours, idempotency (a second pass changes nothing), tool-step
re-injection in both modes, title skipping, magpie's host invariants
(`model`/`stream`/`tools`/`tool_choice` are never modified), the directive's
placement and idempotency, and the audit lines.

## Relationship to the DSH-side plugin

Both plugins can be installed at once, and both will fire on DSH traffic: DSH's
plugin injects into `llm/stream`, then magpie's middleware sees the assembled
body and injects again. That means a DSH request carries **two** seed messages.

This is measurable rather than theoretical: `seedPresent` counts messages that
contain the seed anywhere, and in a live DSH request it reads `2` — one is
DSH's own seed message, the other is this middleware's. A single seed costs
about 860 bytes against requests that are already hundreds of kilobytes, so the
duplicate is a rounding error, and it is not stripped because telling a real
assistant message apart from a seed that happens to be quoted in one is not
something a middleware should guess at.

Use this middleware on its own if you want exactly one seed. It exists for the
traffic DSH's plugin cannot reach: codex, and any other agent magpie forwards.

## Caveats

- The seed is injected **per request**, in the request body only. It is not
  written into any session transcript, so you cannot find it in session logs.
- `magpie plugin options`, `plugin rm`, `plugin on` and `plugin off` all take
  the plugin name `magpie-we-need-plugin`; no filesystem path is needed.
- To reload after editing: `magpie plugin off magpie-we-need-plugin` then
  `magpie plugin on magpie-we-need-plugin`.
- The reviewer skip matters most: DSH's auto-review asks the same model for one
  bare JSON object and parses it with `JSON.parse`. With the directive appended
  to the reviewer's last message the model answers "We need evaluate ...", and
  every reviewed tool call dies with
  `Auto review of tool "<name>" failed ... Unexpected token 'W'`. The reviewer
  request sends no `max_tokens` (it inherits the route's 384000), so
  `skip_auxiliary` cannot catch it; `skip_reviewer` keys on the policy text
  instead. Set `skip_reviewer: false` only to reproduce the old behaviour.

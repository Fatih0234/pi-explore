# pi-explore

A [pi](https://github.com/badlogic/pi-mono) extension that turns a single prompt into **parallel multi-model explorations** — either headless (background agents) or as an interactive **Ghostty grid** of live terminals, each running a different model with a different analytical lens.

> **Platform note:** The interactive Ghostty grid mode is **macOS + Ghostty only**. Headless mode works on any platform that runs pi.

---

## What it does

When you're stuck on a hard problem or want to see a question from every angle, `pi-explore` fans out your prompt to multiple free-tier models simultaneously. Each agent inherits the full conversation history and tackles the problem through a unique role and analytical lens.

| Feature | What you get |
|---|---|
| **Multi-model** | Cycles through free OpenRouter models (ling, Nemotron, Hy3) |
| **Multi-role** | Deep-reasoner, creative-divergent, precise-reviewer, tester, integrator, fast-explorer |
| **Multi-lens** | Security, Performance, Simplicity, Architecture, Creative alternatives, Testing |
| **Headless mode** | Runs agents in background, injects results directly into your context |
| **Ghostty grid** | Opens a visual grid of terminals — watch each model think in real time |
| **Session inheritance** | Child sessions get the parent's full conversation history |
| **Synthesis** | `/gather --synthesize` distills multiple outputs into a single consensus report |

### Why use this?

- **Break local maxima** — One model can get stuck in a loop; six models with different personalities won't.
- **Surface blind spots** — The "Security" lens will catch things the "Simplicity" lens misses.
- **No manual copy-paste** — Results are automatically gathered and injected back into your session.
- **Free models only** — Uses `openrouter/...:free` endpoints so exploration costs nothing.

---

## Requirements

- [pi](https://github.com/badlogic/pi-mono) — the coding agent
- For **headless mode**: any platform pi runs on
- For **grid mode**: **macOS** + [Ghostty](https://ghostty.org/) terminal (uses native AppleScript automation)

---

## Install

### As a pi package (recommended)

Global install:

```bash
pi install git:github.com/<your-username>/pi-explore
```

Project-local install:

```bash
pi install -l git:github.com/<your-username>/pi-explore
```

pi will clone the repo, install dependencies, and load the extension from the `pi` manifest in `package.json`.

### Pin to a release

```bash
pi install git:github.com/<your-username>/pi-explore@v1.0.0
```

### Local development / manual install

```bash
git clone https://github.com/<your-username>/pi-explore.git
cd pi-explore
bun install
```

Then add to your pi `settings.json`:

```json
{
  "extensions": ["/path/to/pi-explore/src/index.ts"]
}
```

Or test directly:

```bash
pi -e /path/to/pi-explore/src/index.ts
```

---

## Commands

### `/explore <prompt> [count|layout]`

Spawn parallel child sessions.

**Headless** (default 3 agents):
```
/explore How should I refactor this auth middleware?
/explore How should I refactor this auth middleware? 5
```

**Ghostty grid** (macOS + Ghostty only):
```
/explore How should I refactor this auth middleware? 2x3
```

The last token determines the mode:
- **Number** (e.g. `5`) → headless with that many agents
- **Layout** (e.g. `2x3`) → Ghostty grid with rows×cols panes (max 12 panes)

Each pane/agent gets:
- A random model from the pool
- A random role (personality)
- A random analytical lens applied to the prompt
- The full parent conversation history as context

### `/status`

Show live status of all child exploration sessions.

```
/status
```

Reports per child:
- Model name
- Status (running / done / error / length / tool-use / aborted)
- Token usage
- Time elapsed
- Preview of last assistant message

The full status table is injected into your context so pi can reason about it.

### `/gather [--synthesize]`

Pull all child session outputs back into your context.

```
/gather
```

Injects the last assistant message from each child as a single message.

**With synthesis:**
```
/gather --synthesize
```

Spawns a synthesis agent that reads all outputs and produces a consolidated report covering:
1. **Consensus** — What do most agents agree on?
2. **Divergences** — Where do opinions conflict?
3. **Blind spots** — What seems under-explored?
4. **Actionable recommendations** — What should you do next?

---

## Tool

### `spawn_exploration_grid`

An agent-callable tool that opens a Ghostty grid. The AI can invoke this itself when it decides parallel exploration would help.

**Parameters:**
- `layout` — Grid layout like `"2x3"` (default: `"2x3"`)
- `task_descriptions` — Optional array of specific prompts for each pane. If omitted, tasks are auto-generated from conversation context.

**Example agent invocation:**
```
spawn_exploration_grid({
  layout: "2x2",
  task_descriptions: [
    "Security audit: what are the vulnerabilities?",
    "Performance review: where are the bottlenecks?",
    "Refactoring plan: how to simplify this?",
    "Testing strategy: what coverage is missing?"
  ]
})
```

---

## Models & Lenses

### Models (free tier)

| Model | Strength |
|---|---|
| `openrouter/inclusionai/ling-2.6-1t:free` | Strong reasoning, long context |
| `openrouter/nvidia/nemotron-3-super-120b-a12b:free` | NVIDIA optimized, good at coding |
| `openrouter/tencent/hy3-preview:free` | Tencent model, creative problem solving |

Models are shuffled and assigned randomly per pane/agent.

### Roles

1. **Deep-reasoning specialist** — Step-by-step analysis, edge cases, correctness
2. **Fast-exploration specialist** — Breadth, quick prototypes, many alternatives
3. **Creative-divergent thinker** — Unconventional approaches, lateral thinking
4. **Precise-reviewer** — Tight constraints, minimal changes, standards
5. **Integration-focused engineer** — System fit, APIs, dependencies
6. **Testing-oriented developer** — Correctness verification, edge-case coverage

### Lenses

1. **Security & Robustness** — Attack vectors, failure modes, hardening
2. **Performance & Scalability** — Bottlenecks, latency, resource usage
3. **Simplicity & Minimalism** — Smallest viable solution
4. **Architecture & Maintainability** — Long-term health, patterns, tech debt
5. **Creative Alternatives** — Challenge assumptions, radically different approaches
6. **Testing & Verification** — Test strategies, invariants, validation

---

## Example workflow

```
# 1. Ask your normal coding question
> I'm building a real-time chat API with WebSockets. Any concerns?

# 2. Explore from multiple angles
/explore What are the hidden risks and best patterns for WebSocket auth and message delivery? 2x3

# Ghostty opens with 6 panes, each model exploring a different lens.
# Watch them work, or switch back to your main session.

# 3. Check progress
/status

# 4. Pull everything back
/gather --synthesize

# 5. Continue the conversation with synthesized consensus
> Based on the synthesis, implement the retry logic with exponential backoff.
```

### Headless example (non-macOS or quick background run)

```
/explore Review this PR diff for bugs and style issues. 4

# ...wait a moment...

/gather

# All 4 model outputs are now in your context.
```

---

## Platform limitations

| Feature | macOS + Ghostty | Linux / Other |
|---|---|---|
| Headless `/explore N` | ✅ | ✅ |
| Ghostty grid `/explore ... 2x3` | ✅ | ❌ |
| `spawn_exploration_grid` tool | ✅ | ❌ |
| `/status` | ✅ | ✅ |
| `/gather` | ✅ | ✅ |

The grid mode uses macOS-native AppleScript to drive Ghostty's split-pane API. There is no Linux equivalent because Ghostty's split automation is exposed via AppleScript on macOS only.

---

## Data & Privacy

- **No network calls** in the extension code itself — it only spawns `pi` child processes using your existing model configuration.
- **No telemetry** — nothing is uploaded anywhere by this extension.
- **Child sessions** are stored as `.jsonl` files in the same directory as your parent session file.
- **Temporary scripts** written to `/tmp/pi-explore/` are cleaned up automatically after 60 seconds.

---

## Tips

- **Session must be persisted** — `/explore` only works when your session is saved to disk (pi auto-saves after the first message).
- **Grid max is 12 panes** — protects against accidentally spawning a 10×10 grid.
- **Use `/status` before `/gather`** — avoid gathering incomplete responses.
- **Synthesis is best with 3+ children** — fewer than that and the consensus/divergence framing is less useful.

---

## License

MIT

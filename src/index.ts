import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";

/* ─────────────── models & roles ─────────────── */
const MODELS = [
	"openrouter/inclusionai/ling-2.6-1t:free",
	"openrouter/nvidia/nemotron-3-super-120b-a12b:free",
	"openrouter/tencent/hy3-preview:free",
];

const ROLES = [
	"You are a deep-reasoning specialist. Favor step-by-step analysis, edge cases, and correctness over speed.",
	"You are a fast-exploration specialist. Favor breadth, quick prototypes, and generating many alternatives.",
	"You are a creative-divergent thinker. Favor unconventional approaches, lateral thinking, and novel solutions.",
	"You are a precise-reviewer. Favor tight constraints, minimal changes, and adherence to standards.",
	"You are an integration-focused engineer. Consider how this fits the broader system, APIs, and dependencies.",
	"You are a testing-oriented developer. Prioritize correctness verification, testability, and edge-case coverage.",
];

const LENSES = [
	"Security & Robustness: analyze attack vectors, failure modes, and hardening strategies. What could go wrong and how do we prevent it?",
	"Performance & Scalability: identify bottlenecks, minimize latency, reduce resource usage, and optimize for load.",
	"Simplicity & Minimalism: find the smallest viable solution. What can be removed without breaking core functionality?",
	"Architecture & Maintainability: evaluate long-term codebase health, patterns, abstractions, and technical debt impact.",
	"Creative Alternatives: challenge assumptions. What unconventional or radically different approaches could work better?",
	"Testing & Verification: design for correctness. What test strategies, invariants, and validation are needed?",
];

/* ─────────────── helpers ─────────────── */
function shuffle<T>(arr: T[]): T[] {
	const a = [...arr];
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

function shellQuote(v: string): string {
	if (!v) return "''";
	return `'${v.replace(/'/g, `'"'"'`)}'`;
}

function appleScriptString(v: string): string {
	// Escape double quotes for AppleScript string literals
	return v.replace(/"/g, '""');
}

function generateId(): string {
	return Math.random().toString(16).slice(2, 10).padStart(8, "0");
}

function parseLayout(layout: string): { rows: number; cols: number } {
	const m = layout.trim().match(/^(\d+)x(\d+)$/i);
	if (!m) throw new Error(`Invalid layout "${layout}". Use format like "2x3" (rows×cols).`);
	const rows = parseInt(m[1], 10);
	const cols = parseInt(m[2], 10);
	const panes = rows * cols;
	if (rows < 1 || cols < 1) throw new Error("Layout rows and cols must be >= 1.");
	if (panes > 12) throw new Error(`Layout ${layout} = ${panes} panes (max 12).`);
	return { rows, cols };
}

function buildPiCommand(sessionFile: string, model?: string, role?: string, prompt?: string): string {
	const parts = ["pi", "--session", sessionFile];
	if (model) parts.push("--model", model);
	if (role) parts.push("--system-prompt", role);
	if (prompt) parts.push(prompt);
	return parts.map(shellQuote).join(" ");
}

/* ─────────────── temp file helpers ─────────────── */
const EXPLORE_TMP = path.join(os.tmpdir(), "pi-explore");

async function writeTempScript(content: string): Promise<string> {
	await fs.mkdir(EXPLORE_TMP, { recursive: true });
	const file = path.join(EXPLORE_TMP, `${generateId()}.sh`);
	await fs.writeFile(file, `#!/bin/sh\n${content}\n`, "utf8");
	await fs.chmod(file, 0o755);
	return file;
}

async function cleanupTempFiles() {
	try {
		const files = await fs.readdir(EXPLORE_TMP);
		await Promise.all(
			files
				.filter((f) => f.endsWith(".sh") || f.endsWith(".applescript"))
				.map((f) => fs.unlink(path.join(EXPLORE_TMP, f)).catch(() => {})),
		);
	} catch {}
}

/* ─────────────── session file creation ─────────────── */
async function createChildSession(parentFile: string, ctx: ExtensionCommandContext): Promise<string> {
	const dir = path.dirname(parentFile);
	const branch = ctx.sessionManager.getBranch();
	const header = ctx.sessionManager.getHeader();
	const ts = new Date().toISOString();
	const id = randomUUID();
	const file = path.join(dir, `${ts.replace(/[:.]/g, "-")}_${id}.jsonl`);

	const h = {
		type: "session",
		version: header?.version ?? 3,
		id,
		timestamp: ts,
		cwd: header?.cwd ?? ctx.cwd,
		parentSession: parentFile,
	};

	const lines = [JSON.stringify(h), ...branch.map((e) => JSON.stringify(e))].join("\n") + "\n";
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(file, lines, "utf8");
	return file;
}

async function extractLastAssistant(file: string): Promise<string | undefined> {
	const content = await fs.readFile(file, "utf8");
	const lines = content.trim().split("\n").filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const e = JSON.parse(lines[i]);
			if (e.type === "message" && e.message?.role === "assistant") {
				const c = e.message.content;
				return typeof c === "string" ? c : c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
			}
		} catch {}
	}
	return undefined;
}

async function findChildren(parentFile: string) {
	const dir = path.dirname(parentFile);
	const entries = await fs.readdir(dir).catch(() => [] as string[]);
	const children: Array<{ path: string; header: any }> = [];
	for (const f of entries) {
		if (!f.endsWith(".jsonl")) continue;
		const p = path.join(dir, f);
		if (p === parentFile) continue;
		try {
			const h = JSON.parse((await fs.readFile(p, "utf8")).split("\n")[0]);
			if (h.type === "session" && h.parentSession === parentFile) children.push({ path: p, header: h });
		} catch {}
	}
	return children;
}

/* ─────────────── child session status helpers ─────────────── */
type ChildStatus = "running" | "done" | "error" | "length" | "tool_use" | "aborted";

interface ChildSessionInfo {
	path: string;
	header: any;
	model: string;
	status: ChildStatus;
	tokens: number | null;
	ageMs: number;
	lastActivityMs: number | null;
	preview: string | null;
}

function formatDuration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${minutes % 60}m`;
}

function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return `${n}`;
}

function shortenModel(name: string): string {
	// openrouter/inclusionai/ling-2.6-1t:free → ling-2.6
	const parts = name.split("/");
	const last = parts[parts.length - 1] || name;
	return last.replace(/:free$/, "").replace(/:.*$/, "");
}

function statusEmoji(status: ChildStatus): string {
	switch (status) {
		case "done": return "✅";
		case "running": return "⏳";
		case "error": return "⚠️";
		case "length": return "🛑";
		case "tool_use": return "🔄";
		case "aborted": return "⛔";
	}
}

function statusLabel(status: ChildStatus): string {
	switch (status) {
		case "done": return "done";
		case "running": return "running";
		case "error": return "error";
		case "length": return "length";
		case "tool_use": return "tool-use";
		case "aborted": return "aborted";
	}
}

async function analyzeChildSession(child: { path: string; header: any }): Promise<ChildSessionInfo> {
	const content = await fs.readFile(child.path, "utf8").catch(() => "");
	const lines = content.trim().split("\n").filter(Boolean);
	const createdAt = new Date(child.header.timestamp).getTime();
	const ageMs = Date.now() - createdAt;

	// Find the last assistant message and last activity timestamp
	let lastAssistant: any = null;
	let lastActivityMs: number | null = null;
	for (let i = lines.length - 1; i >= 0; i--) {
		try {
			const e = JSON.parse(lines[i]);
			if (e.type === "message") {
				const ts = new Date(e.timestamp).getTime();
				if (!lastActivityMs || ts > lastActivityMs) lastActivityMs = ts;
				if (e.message?.role === "assistant") {
					lastAssistant = e.message;
					break;
				}
			}
		} catch {}
	}

	// Determine model name from assistant message, else header
	let model = child.header.id?.slice(0, 8) || "unknown";
	if (lastAssistant?.model) {
		model = lastAssistant.model;
	}

	// Determine status
	let status: ChildStatus = "running";
	let tokens: number | null = null;
	let preview: string | null = null;

	if (lastAssistant) {
		if (lastAssistant.usage?.totalTokens) {
			tokens = lastAssistant.usage.totalTokens;
		}

		const stopReason = lastAssistant.stopReason;
		if (stopReason === "stop") status = "done";
		else if (stopReason === "error" || lastAssistant.errorMessage) status = "error";
		else if (stopReason === "length") status = "length";
		else if (stopReason === "toolUse") status = "tool_use";
		else if (stopReason === "aborted") status = "aborted";

		const c = lastAssistant.content;
		let text = "";
		if (typeof c === "string") {
			text = c;
		} else if (Array.isArray(c)) {
			text = c.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ");
		}
		preview = text.slice(0, 80).replace(/\s+/g, " ").trim();
		if (preview.length === 0) preview = null;
	}

	return {
		path: child.path,
		header: child.header,
		model,
		status,
		tokens,
		ageMs,
		lastActivityMs,
		preview,
	};
}

function formatActivityFact(c: ChildSessionInfo): string | undefined {
	if (c.status === "running") {
		if (c.lastActivityMs) {
			const elapsed = formatDuration(Date.now() - c.lastActivityMs);
			return `last activity ${elapsed} ago`;
		}
		return "no activity yet";
	}
	if (c.status === "done" && c.lastActivityMs) {
		return `responded ${formatDuration(Date.now() - c.lastActivityMs)} ago`;
	}
	if ((c.status === "error" || c.status === "length") && c.preview) {
		return c.preview.slice(0, 40);
	}
	return undefined;
}

function formatChildLine(c: ChildSessionInfo, index: number): string {
	const parts = [
		`${index + 1}.`,
		shortenModel(c.model),
		`${statusEmoji(c.status)} ${statusLabel(c.status)}`,
	];
	const activity = formatActivityFact(c);
	if (activity) parts.push(activity);
	if (c.tokens !== null) parts.push(`${formatTokens(c.tokens)} tok`);
	parts.push(formatDuration(c.ageMs));
	return parts.join(" | ");
}

function formatStatusReport(children: ChildSessionInfo[]): string {
	if (children.length === 0) return "No child sessions found.";

	const done = children.filter((c) => c.status === "done").length;
	const running = children.filter((c) => c.status === "running" || c.status === "tool_use").length;
	const errored = children.filter((c) => c.status === "error" || c.status === "length" || c.status === "aborted").length;

	const lines = [
		`# Child Session Status (${children.length} total)`,
		"",
		`${done} done · ${running} running · ${errored} error/length/aborted`,
		"",
		...children.map((c, i) => `- ${formatChildLine(c, i)}`),
	];

	return lines.join("\n");
}

/* ─────────────── context summarization & task generation ─────────────── */
function summarizeContext(ctx: ExtensionCommandContext): string {
	const { messages } = ctx.sessionManager.buildSessionContext();
	const recent = messages.slice(-6);
	return recent
		.map((m) => {
			const role = m.role;
			let text = "";
			if (typeof m.content === "string") {
				text = m.content;
			} else if (Array.isArray(m.content)) {
				text = m.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ");
			}
			return `[${role}]: ${text.slice(0, 800)}`;
		})
		.join("\n\n");
}

function generateTasks(source: string, count: number): string[] {
	const lenses = shuffle(LENSES).slice(0, count);
	return lenses.map((lens) => `${lens}\n\nContext:\n${source.slice(0, 1200)}`);
}

/* ─────────────── Ghostty grid AppleScript ─────────────── */
function generateGridScript(
	cmdPaths: string[],
	layout: { rows: number; cols: number },
	cwd: string,
): string {
	const { rows, cols } = layout;
	const total = rows * cols;
	const safeCwd = appleScriptString(cwd);

	let script = `on run\n\ttell application "Ghostty"\n`;

	// First pane: create window, then get its terminal for splitting
	script += `\t\tset cfg0 to new surface configuration\n`;
	script += `\t\tset initial working directory of cfg0 to "${safeCwd}"\n`;
	script += `\t\tset initial input of cfg0 to "${appleScriptString(cmdPaths[0])}" & return\n`;
	script += `\t\tset w0 to new window with configuration cfg0\n`;
	script += `\t\tset t0 to focused terminal of selected tab of w0\n`;

	const rowTerms: string[] = ["t0"];

	// Build first row: right-splits
	for (let c = 1; c < cols; c++) {
		const termName = `t${c}`;
		const prevTerm = rowTerms[c - 1];
		script += `\t\tset cfg${c} to new surface configuration\n`;
		script += `\t\tset initial working directory of cfg${c} to "${safeCwd}"\n`;
		script += `\t\tset initial input of cfg${c} to "${appleScriptString(cmdPaths[c])}" & return\n`;
		script += `\t\tset ${termName} to split ${prevTerm} direction right with configuration cfg${c}\n`;
		rowTerms.push(termName);
	}

	// Build additional rows: down-splits per column
	let cfgIdx = cols;
	for (let r = 1; r < rows; r++) {
		for (let c = 0; c < cols; c++) {
			const paneIdx = r * cols + c;
			const parentTerm = r === 1 ? rowTerms[c] : `t${c}_${r - 1}`;
			const termName = `t${c}_${r}`;
			script += `\t\tset cfg${cfgIdx} to new surface configuration\n`;
			script += `\t\tset initial working directory of cfg${cfgIdx} to "${safeCwd}"\n`;
			script += `\t\tset initial input of cfg${cfgIdx} to "${appleScriptString(cmdPaths[paneIdx])}" & return\n`;
			script += `\t\tset ${termName} to split ${parentTerm} direction down with configuration cfg${cfgIdx}\n`;
			cfgIdx++;
		}
	}

	script += `\t\tactivate\n`;
	script += `\tend tell\nend run`;
	return script;
}

async function spawnGhosttyGrid(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	sessionFiles: string[],
	models: string[],
	roles: string[],
	tasks: string[],
	layoutStr: string,
) {
	if (process.platform !== "darwin") {
		throw new Error("Ghostty grid requires macOS.");
	}
	const layout = parseLayout(layoutStr);
	const total = layout.rows * layout.cols;

	if (sessionFiles.length < total) throw new Error(`Need ${total} session files, got ${sessionFiles.length}`);
	if (tasks.length < total) throw new Error(`Need ${total} tasks, got ${tasks.length}`);

	// Build commands and write them to temp shell scripts to avoid AppleScript quoting hell
	const commands = Array.from({ length: total }, (_, i) =>
		buildPiCommand(sessionFiles[i] ?? sessionFiles[0], models[i], roles[i], tasks[i] ?? tasks[0]),
	);
	const cmdPaths = await Promise.all(commands.map((cmd) => writeTempScript(cmd)));

	// Generate AppleScript and write it to a temp file as well
	const appleScript = generateGridScript(cmdPaths, layout, ctx.cwd);
	const scriptPath = path.join(EXPLORE_TMP, `${generateId()}.applescript`);
	await fs.writeFile(scriptPath, appleScript, "utf8");

	const res = await pi.exec("osascript", [scriptPath]);
	if (res.code !== 0) {
		throw new Error(`Ghostty grid failed: ${res.stderr?.trim() || res.stdout?.trim() || "unknown error"}`);
	}

	// Schedule cleanup after 60s so terminals have time to read the scripts
	setTimeout(() => cleanupTempFiles().catch(() => {}), 60000);

	return layout;
}

/* ─────────────── main extension ─────────────── */
export default function (pi: ExtensionAPI): void {
	/* ─── /explore (headless or interactive grid) ─── */
	pi.registerCommand("explore", {
		description: "Spawn parallel child sessions. Usage: /explore <prompt> [count|layout] — number for headless, layout like 2x3 for Ghostty grid.",
		handler: async (args, ctx) => {
			const parentFile = ctx.sessionManager.getSessionFile();
			if (!parentFile) return ctx.ui.notify("Session not persisted.", "error");

			const trimmed = args.trim();
			if (!trimmed) return ctx.ui.notify("Usage: /explore <prompt> [count|layout]", "warning");

			// Check if last token is a layout (e.g. 2x3)
			const layoutMatch = trimmed.match(/\s+(\d+x\d+)\s*$/i);
			const countMatch = trimmed.match(/\s+(\d+)\s*$/);

			const isGrid = !!layoutMatch;
			const layout = layoutMatch ? layoutMatch[1] : undefined;
			const count = countMatch ? Math.min(parseInt(countMatch[1], 10), MODELS.length) : undefined;

			// Strip the trailing count/layout from the prompt
			let prompt: string;
			if (layoutMatch) {
				prompt = trimmed.slice(0, -layoutMatch[0].length).trim();
			} else if (countMatch) {
				prompt = trimmed.slice(0, -countMatch[0].length).trim();
			} else {
				prompt = trimmed;
			}

			if (!prompt) return ctx.ui.notify("Usage: /explore <prompt> [count|layout]", "warning");

			// ── Grid mode ──
			if (isGrid && layout) {
				if (process.platform !== "darwin") return ctx.ui.notify("Grid mode requires macOS Ghostty.", "warning");

				let rows: number, cols: number;
				try {
					({ rows, cols } = parseLayout(layout));
				} catch (e: any) {
					return ctx.ui.notify(e.message, "error");
				}
				const panes = rows * cols;

				const summary = summarizeContext(ctx);
				const allTasks = generateTasks(`${prompt}\n\n${summary}`, panes);

				ctx.ui.notify(`Spawning ${panes}-pane grid (${layout})...`, "info");

				const files = await Promise.all(Array.from({ length: panes }, () => createChildSession(parentFile, ctx)));
				const models = shuffle(MODELS).slice(0, panes);
				const roles = shuffle(ROLES).slice(0, panes);

				try {
					await spawnGhosttyGrid(pi, ctx, files, models, roles, allTasks, layout);
					const names = models.map((m) => m.split("/").pop() || m);
					ctx.ui.notify(`Grid opened: ${layout} with ${names.join(", ")}`, "info");
				} catch (e: any) {
					ctx.ui.notify(e.message, "error");
				}
				return;
			}

			// ── Headless mode ──
			const agentCount = count ?? 3;
			const models = shuffle(MODELS).slice(0, agentCount);
			const roles = shuffle(ROLES).slice(0, agentCount);

			ctx.ui.notify(`Exploring with ${agentCount} agents (headless)...`, "info");
			const files = await Promise.all(Array.from({ length: agentCount }, () => createChildSession(parentFile, ctx)));

			const results = await Promise.all(
				files.map(async (file, i) => {
					const model = models[i];
					const role = roles[i];
					const name = model.split("/").pop() || model;
					ctx.ui.notify(`[${i + 1}/${agentCount}] ${name} running...`, "info");

					const res = await pi.exec("pi", ["-p", "--session", file, "--model", model, "--system-prompt", role, prompt]);
					const msg = res.code === 0 ? await extractLastAssistant(file) : null;
					const errorDetail = res.stderr?.trim() || res.stdout?.trim() || "";
					if (res.code !== 0) {
						ctx.ui.notify(`[${i + 1}/${agentCount}] ${name} failed: ${errorDetail.slice(0, 120)}`, "error");
					}
					return `### ${name} ${res.code !== 0 ? "(failed)" : ""}\n${msg || errorDetail || "(no output)"}`;
				}),
			);

			const allFailed = results.every((r) => r.includes("(failed)"));
			ctx.sessionManager.appendMessage({
				role: "user",
				content: `# Exploration Results\n\n${results.join("\n\n")}`,
				timestamp: Date.now(),
			});
			ctx.ui.notify(
				allFailed ? "Explore failed: all children errored." : "Explore complete. Results injected into context.",
				allFailed ? "error" : "info",
			);
		},
	});

	/* ─── /status ─── */
	pi.registerCommand("status", {
		description: "Show status of all child exploration sessions.",
		handler: async (_args, ctx) => {
			const parentFile = ctx.sessionManager.getSessionFile();
			if (!parentFile) return ctx.ui.notify("Session not persisted.", "error");

			const children = await findChildren(parentFile);
			if (!children.length) return ctx.ui.notify("No child sessions found.", "warning");

			const infos = await Promise.all(children.map((c) => analyzeChildSession(c)));
			const report = formatStatusReport(infos);

			ctx.sessionManager.appendMessage({
				role: "user",
				content: report,
				timestamp: Date.now(),
			});
			ctx.ui.notify(`Status: ${infos.filter((c) => c.status === "done").length}/${infos.length} done`, "info");
		},
	});

	/* ─── /gather ─── */
	pi.registerCommand("gather", {
		description: "Read all child sessions into context. Use --synthesize to get a consolidated analysis. Usage: /gather [--synthesize]",
		handler: async (args, ctx) => {
			const parentFile = ctx.sessionManager.getSessionFile();
			if (!parentFile) return ctx.ui.notify("Session not persisted.", "error");

			const synthesize = args.trim().includes("--synthesize");

			const children = await findChildren(parentFile);
			if (!children.length) return ctx.ui.notify("No child sessions found.", "warning");

			const outputs = await Promise.all(
				children.map(async (c, i) => {
					const msg = await extractLastAssistant(c.path);
					const id = c.header.id?.slice(0, 8) || String(i + 1);
					return `### Child ${id}\n${msg || "(no response yet)"}`;
				}),
			);

			if (!synthesize) {
				ctx.sessionManager.appendMessage({
					role: "user",
					content: `# Gathered Results (${children.length} children)\n\n${outputs.join("\n\n")}`,
					timestamp: Date.now(),
				});
				ctx.ui.notify(`Gathered ${children.length} results into context.`, "info");
				return;
			}

			// ── Synthesis mode ──
			const synthesisPrompt = `You are a senior technical synthesizer. Below are outputs from ${children.length} parallel exploration agents, each with a different model and analytical lens.

Your job:
1. **Consensus** — What do most or all agents agree on? Summarize the common ground.
2. **Divergences** — Where do opinions differ? Highlight the most interesting conflicts and why they matter.
3. **Blind spots** — What angles seem under-explored or missing?
4. **Actionable recommendations** — Given all this, what should the user do next? Be specific.

Keep your response concise but substantive. Use bullet points where helpful.

---

${outputs.join("\n\n")}`;

			ctx.ui.notify(`Synthesizing ${children.length} results...`, "info");
			const res = await pi.exec("pi", ["-p", "--system-prompt", "You are a senior technical synthesizer. You read multiple expert opinions and produce a clear, actionable synthesis. Be concise but substantive. Use bullet points.", synthesisPrompt]);

			if (res.code !== 0) {
				const err = res.stderr?.trim() || res.stdout?.trim() || "unknown error";
				ctx.ui.notify(`Synthesis failed: ${err.slice(0, 120)}`, "error");
				// Fallback: inject raw results
				ctx.sessionManager.appendMessage({
					role: "user",
					content: `# Gathered Results (${children.length} children)\n\n${outputs.join("\n\n")}`,
					timestamp: Date.now(),
				});
				return;
			}

			const synthesis = res.stdout?.trim() || "(no synthesis output)";
			ctx.sessionManager.appendMessage({
				role: "user",
				content: `# Synthesis of ${children.length} explorations\n\n${synthesis}`,
				timestamp: Date.now(),
			});
			ctx.ui.notify("Synthesis complete. Results injected into context.", "info");
		},
	});

	/* ─── spawn_exploration_grid tool (agent-callable) ─── */
	pi.registerTool({
		name: "spawn_exploration_grid",
		label: "Spawn Grid",
		description:
			"Open a Ghostty grid of parallel interactive explorations. Each pane runs pi with a different model, role, and task. If task_descriptions are omitted, they are auto-generated from the current conversation context.",
		parameters: Type.Object({
			task_descriptions: Type.Optional(
				Type.Array(Type.String(), {
					description: "Specific task descriptions for each pane. If omitted, auto-generated from conversation context.",
				}),
			),
			layout: Type.Optional(Type.String({ description: 'Grid layout like "2x3" (rows×cols)', default: "2x3" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (process.platform !== "darwin") {
				return { content: [{ type: "text", text: "Error: spawn_exploration_grid requires macOS Ghostty." }], details: {} };
			}

			const parentFile = ctx.sessionManager.getSessionFile();
			if (!parentFile) {
				return { content: [{ type: "text", text: "Error: session not persisted." }], details: {} };
			}

			let rows: number, cols: number;
			try {
				({ rows, cols } = parseLayout(params.layout ?? "2x3"));
			} catch (e: any) {
				return { content: [{ type: "text", text: `Error: ${e.message}` }], details: {} };
			}
			const panes = rows * cols;

			// Generate or use provided tasks
			let tasks: string[];
			if (params.task_descriptions && params.task_descriptions.length > 0) {
				tasks = params.task_descriptions.slice(0, panes);
				// Pad with auto-generated if needed
				if (tasks.length < panes) {
					const summary = summarizeContext(ctx);
					const generated = generateTasks(summary, panes - tasks.length);
					tasks.push(...generated);
				}
			} else {
				const summary = summarizeContext(ctx);
				tasks = generateTasks(summary, panes);
			}

			// Create session files
			const files = await Promise.all(Array.from({ length: panes }, () => createChildSession(parentFile, ctx)));
			const models = shuffle(MODELS).slice(0, panes);
			const roles = shuffle(ROLES).slice(0, panes);

			try {
				await spawnGhosttyGrid(pi, ctx, files, models, roles, tasks, params.layout ?? "2x3");
				const names = models.map((m) => m.split("/").pop() || m);
				return {
					content: [
						{
							type: "text",
							text: `Opened ${panes}-pane ${params.layout ?? "2x3"} exploration grid with models: ${names.join(", ")}. Each pane inherits the conversation history and explores a different angle. Use /gather later to pull results back.`,
						},
					],
					details: { panes, layout: params.layout ?? "2x3", models, tasks },
				};
			} catch (e: any) {
				return { content: [{ type: "text", text: `Error opening grid: ${e.message}` }], details: {} };
			}
		},
	});
}

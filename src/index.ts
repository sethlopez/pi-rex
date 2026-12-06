/**
 * pi-rex: start and manage child pi sessions in Rex.
 *
 * Tools: start_pi_session, list_pi_child_sessions, close_pi_session.
 *
 * The tools exist only in an interactive session that runs inside a Rex pane: ctx.hasUI is true,
 * REX_BLOCK is set, and `rex block inspect` finds that pane. Elsewhere the extension registers nothing.
 *
 * A child starts in a background tab of this Rex session by default. With placement "pane", the
 * first open child pane goes to the right of this pane, the second below the first, and any more
 * fall back to a tab. A child is a normal interactive pi session that the user can switch to.
 *
 * When pi-intercom is installed, the child's first message asks it to report to this session, and
 * start_pi_session waits until the child connects to intercom. Without intercom, the child only
 * gets the task. Messaging between sessions is intercom's job, not this extension's.
 *
 * The extension tracks its children in memory. It forgets them on reload or restart.
 */

import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CONNECT_TIMEOUT_MS = 60_000;
const CONNECT_POLL_MS = 2_000;

type Placement = "tab" | "pane";

interface Child {
	name: string;
	placement: Placement;
	blockId: string;
	cwd: string;
	intercomId?: string;
}

interface IntercomSession {
	name: string;
	id: string;
	status?: string;
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: undefined };
}

/** Lowercase kebab-case, at most 40 characters. */
function slug(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/g, "");
}

export default function (pi: ExtensionAPI) {
	const rexBlock = process.env.REX_BLOCK ?? "";
	const children = new Map<string, Child>();
	let registered = false;

	async function run(command: string, args: string[], signal?: AbortSignal): Promise<string> {
		const result = await pi.exec(command, args, { signal, timeout: 20_000 });
		if (result.code !== 0) {
			const detail = (result.stderr || result.stdout).trim();
			throw new Error(`${command} ${args[0]} failed (exit ${result.code}): ${detail}`);
		}
		return result.stdout;
	}

	async function rexJson<T>(args: string[], signal?: AbortSignal): Promise<T> {
		return JSON.parse(await run("rex", args, signal)) as T;
	}

	async function rexApi<T>(method: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
		return rexJson<T>(["api", "call", "-s", rexBlock, method, JSON.stringify(args)], signal);
	}

	/** IDs of every block that exists on the Rex server. */
	async function liveBlocks(signal?: AbortSignal): Promise<Set<string>> {
		const listing = await rexJson<{ blocks: { block_id: string }[] }>(["block", "ls", "--json"], signal);
		return new Set(listing.blocks.map((block) => block.block_id));
	}

	/** Drop children whose block is gone, such as a pane the user closed. */
	async function prune(signal?: AbortSignal): Promise<void> {
		const live = await liveBlocks(signal);
		for (const [name, child] of children) if (!live.has(child.blockId)) children.delete(name);
	}

	/** The pi-intercom CLI, found next to the extension that provides the intercom tool. */
	function intercomCli(): string | undefined {
		const tool = pi.getAllTools().find((t) => t.name === "intercom");
		const source = tool?.sourceInfo?.path;
		if (!source || source.startsWith("builtin:")) return undefined;
		return path.join(path.dirname(source), "cli.mjs");
	}

	async function intercomSessions(cli: string, signal?: AbortSignal): Promise<IntercomSession[]> {
		const result = await pi.exec("node", [cli, "list", "--json"], { signal, timeout: 15_000 });
		if (result.code !== 0) return [];
		try {
			const parsed = JSON.parse(result.stdout) as { ok: boolean; sessions?: IntercomSession[] };
			return parsed.ok ? (parsed.sessions ?? []) : [];
		} catch {
			return [];
		}
	}

	/** Wait for a new intercom session with the child's name. Returns its ID, or undefined on timeout. */
	async function waitForIntercom(cli: string, name: string, known: Set<string>, signal?: AbortSignal) {
		const deadline = Date.now() + CONNECT_TIMEOUT_MS;
		while (Date.now() < deadline) {
			if (signal?.aborted) return undefined;
			const match = (await intercomSessions(cli, signal)).find((s) => s.name === name && !known.has(s.id));
			if (match) return match.id;
			await new Promise((resolve) => setTimeout(resolve, CONNECT_POLL_MS));
		}
		return undefined;
	}

	/** A name not used by another child or, when intercom is present, by another intercom session. */
	function uniqueName(base: string, taken: Set<string>): string {
		if (!taken.has(base)) return base;
		for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
	}

	/** The first block ID that a rex create command returns. */
	async function createBlock(args: string[], signal?: AbortSignal): Promise<string> {
		const created = await rexJson<{ block_ids?: string[] }>(args, signal);
		const blockId = created.block_ids?.[0];
		if (!blockId) throw new Error(`rex ${args[0]} returned no block ID`);
		return blockId;
	}

	async function openTab(name: string, cwd: string, piArgs: string[], signal?: AbortSignal) {
		return createBlock(["window", "new", name, "--focus=false", "-c", cwd, "--json", "--", "pi", ...piArgs], signal);
	}

	async function openPane(anchor: string, direction: "right" | "below", name: string, cwd: string, piArgs: string[], signal?: AbortSignal) {
		return createBlock(
			["split", "-b", anchor, `--split=${direction}`, "--focus=false", "--label", name, "-c", cwd, "--json", "--", "pi", ...piArgs],
			signal,
		);
	}

	function registerTools() {
		pi.registerTool({
			name: "start_pi_session",
			label: "Start pi session",
			description:
				"Start a new interactive pi session in Rex. By default it opens in a background tab of this Rex session. " +
				"With placement 'pane', it opens beside this pane: the first to the right, the second below the first, any more in a tab. " +
				"When intercom is installed, the child is told to report back with intercom, and this tool waits up to a minute for it to connect.",
			promptSnippet: "Start a child pi session in a Rex tab or pane",
			promptGuidelines: [
				"Use start_pi_session when the user asks to start, open, or spawn a pi session. Do not run rex or pi commands for that.",
				"Give start_pi_session placement 'pane' when the user asks for the session in this tab, in a pane or split, next to you, in the foreground, or where they can see it. Otherwise leave placement out.",
				"Use list_pi_child_sessions and close_pi_session for sessions that start_pi_session started. Use intercom to message any pi session.",
			],
			parameters: Type.Object({
				name: Type.String({ description: "Short task name in kebab-case, for example 'fix-login-redirect'. Used for the tab or pane label and the pi session name." }),
				task: Type.Optional(Type.String({ description: "The first message for the new session. Leave out to start it idle." })),
				placement: Type.Optional(StringEnum(["tab", "pane"] as const, { description: "Where to open it. Defaults to 'tab'." })),
				cwd: Type.Optional(Type.String({ description: "Working directory. Relative paths resolve against this session's cwd." })),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				await prune(signal);
				const cwd = path.resolve(ctx.cwd, params.cwd ?? ".");
				const cli = intercomCli();
				const before = cli ? await intercomSessions(cli, signal) : [];
				const taken = new Set([...children.keys(), ...before.map((s) => s.name)]);
				const name = uniqueName(slug(params.name) || "pi-session", taken);

				let message = params.task?.trim() ?? "";
				if (cli && message) {
					message += `\n\nWhen done, report to pi session ${ctx.sessionManager.getSessionId()} with intercom.`;
				}
				// Pass the model explicitly. Without it, a first message can run before an extension
				// provider such as claude-code registers, and pi fails with "No API key found".
				const model = ctx.model ? ["--provider", ctx.model.provider, "--model", ctx.model.id] : [];
				const piArgs = ["--name", name, ...model, ...(message ? [message] : [])];

				let placement: Placement = (params.placement as Placement | undefined) ?? "tab";
				let note = "";
				let blockId: string;
				if (placement === "pane") {
					const panes = [...children.values()].filter((c) => c.placement === "pane");
					const first = panes[0];
					if (!first) blockId = await openPane(rexBlock, "right", name, cwd, piArgs, signal);
					else if (panes.length === 1) blockId = await openPane(first.blockId, "below", name, cwd, piArgs, signal);
					else {
						placement = "tab";
						note = "Two child panes are already open, so it opened in a background tab.\n";
						blockId = await openTab(name, cwd, piArgs, signal);
					}
				} else {
					blockId = await openTab(name, cwd, piArgs, signal);
				}

				const child: Child = { name, placement, blockId, cwd };
				children.set(name, child);

				if (!cli) {
					return text(`${note}Started pi session '${name}' in a ${placement}.\nblock: ${blockId}\ncwd: ${cwd}\nIntercom is not installed, so the session cannot report back.`);
				}
				child.intercomId = await waitForIntercom(cli, name, new Set(before.map((s) => s.id)), signal);
				const connected = child.intercomId
					? `intercom: ${child.intercomId}`
					: "intercom: not connected after one minute. Check it with list_pi_child_sessions.";
				const report = message ? "\nIt reports back with intercom when done. Wait for that message." : "";
				return text(`${note}Started pi session '${name}' in a ${placement}.\nblock: ${blockId}\ncwd: ${cwd}\n${connected}${report}`);
			},
		});

		pi.registerTool({
			name: "list_pi_child_sessions",
			label: "List pi child sessions",
			description:
				"List the pi sessions that start_pi_session started from this session and that are still open: name, placement, Rex block, and intercom state.",
			parameters: Type.Object({}),
			async execute(_toolCallId, _params, signal) {
				await prune(signal);
				if (children.size === 0) return text("No child pi sessions are open.");
				const cli = intercomCli();
				const sessions = cli ? await intercomSessions(cli, signal) : [];
				const lines = [...children.values()].map((child) => {
					let intercom = "intercom: not installed";
					if (cli) {
						if (!child.intercomId) {
							child.intercomId = sessions.find((s) => s.name === child.name)?.id;
						}
						const session = sessions.find((s) => s.id === child.intercomId);
						intercom = session ? `intercom: ${session.id} (${session.status ?? "connected"})` : "intercom: not connected";
					}
					return `- ${child.name}: ${child.placement}, block ${child.blockId}, ${intercom}`;
				});
				return text(lines.join("\n"));
			},
		});

		pi.registerTool({
			name: "close_pi_session",
			label: "Close pi session",
			description: "Close a child pi session that start_pi_session started, with its pane or tab. It cannot close other sessions.",
			parameters: Type.Object({
				name: Type.String({ description: "The child's name, as list_pi_child_sessions shows it" }),
			}),
			async execute(_toolCallId, params, signal) {
				await prune(signal);
				const child = children.get(params.name);
				if (!child) {
					const names = [...children.keys()];
					throw new Error(`No open child pi session named '${params.name}'. Open children: ${names.length ? names.join(", ") : "none"}.`);
				}
				await rexApi("block.close", { block_id: child.blockId }, signal);
				children.delete(child.name);
				return text(`Closed pi session '${child.name}' and its ${child.placement}.`);
			},
		});
	}

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		if (registered || !ctx.hasUI || !rexBlock) return;
		const inspect = await pi.exec("rex", ["block", "inspect", rexBlock, "--json"], { timeout: 10_000 }).catch(() => undefined);
		if (inspect?.code !== 0) return;
		registerTools();
		registered = true;
	});
}

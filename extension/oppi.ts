/**
 * oppi: Pi with tools and a prompt rebuilt from the Harness Leaderboard trajectory findings.
 *
 * Load with `pi --extension oppi.ts` (or the `oppi` launcher). One self-contained file, so a harness
 * runner only has to upload it. It replaces Pi's four default tools and adds notes to Pi's prompt:
 *
 *   bash   default timeout, stated in the tool description and in the result; at the timeout the
 *          call returns and the command keeps running in its own process group, so no work is lost
 *          and the model polls the log instead of running the command again; a command is stopped at
 *          2 × the timeout (never less than the default), so a dead loop cannot run forever; an
 *          abort stops the foreground command, background jobs (`cmd &`, nohup, setsid, daemons)
 *          keep running; output goes to a file, so a chatty background job can neither block the
 *          call nor die of SIGPIPE, and the file is read with a bound (head and tail chunks for big
 *          outputs);
 *          long output keeps 1/3 head + 2/3 tail, cut on line boundaries, with the full output saved
 *          and a `sed -n` hint; carriage-return progress bars are collapsed.
 *   read   Pi's read, but an image result names its file, and an approximate path is resolved
 *          through pi-fff first. A fuzzy pick adds a note to the result, so a wrong pick is
 *          visible. Exact paths cost nothing.
 *   edit   Pi's multi-edit, but the result shows the new lines with their line numbers (no bare
 *          "success"); a failed call names every edit not found, with the closest lines in the file.
 *   write  Pi's write, but the result says what was written.
 *   prompt oppi adds no preamble of its own. Pi core builds the whole prompt (preamble, tools, rules,
 *          docs, AGENTS.md, <skills>, cwd), and oppi appends its notes as the addendum section. A
 *          returned `systemPrompt` would replace the whole prompt and drop those sections.
 *   all    common argument aliases (file_path, cmd, old_string, ...) are accepted; anything else
 *          fails with Pi's validation error, which names the expected parameter.
 *   resume Pi settles a run when a request fails after its retries, when the output is cut off by
 *          the token limit, when a reply has no text and no tool call, or when the request after a
 *          tool result never comes back (the projection then ends on a tool result); it then waits
 *          for the user, which ends a task mid-work. At the settle boundary oppi asks for one more
 *          request in those cases, bounded per user turn. A context overflow error is not continued.
 *   loop   a model can run the same tool call with the same result for hundreds of turns (session
 *          01a2baa0: 476 turns of the same three greps, 2 h, stopped by the user). The result
 *          carries a note from the 4th call in a row that gave no new information, and from the
 *          6th oppi steers the model with a message of its own, then at each doubling. A command
 *          with `sleep` in it is a poll, not a loop: 8 and 16.
 *
 * Settings: <agentDir>/extensions/oppi.json, with environment variables winning over the file.
 *   bashTimeoutSecs / OPPI_BASH_TIMEOUT   seconds before a command is stopped (default 300)
 *   maxOutputChars / OPPI_MAX_OUTPUT_CHARS  output chars kept in the result (default 12000)
 *   editSnippetChars / OPPI_EDIT_SNIPPET_CHARS  new lines kept from an edit result (default 800)
 *   outputDir / OPPI_OUTPUT_DIR            where full output files go (default /tmp/oppi-output)
 *   fffRead / OPPI_FFF_READ=0              fuzzy-path read (default on)
 *   fffPath / OPPI_FFF_PATH                pi-fff module (default <agentDir>/npm/node_modules/pi-fff/src/fff.ts)
 *   maxAutoContinue / OPPI_MAX_AUTO_CONTINUE  auto-continuations per user turn after a failed or truncated run (default 3)
 *   OPPI_FFF_DEBUG=1                       log fff resolutions and errors to stderr
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Local config file, like pi-fff's: <agentDir>/extensions/oppi.json. Environment wins over the file, the file over the defaults.
// Keys: bashTimeoutSecs (number), maxOutputChars (number), outputDir (string), fffRead (bool), fffPath (string).
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

const oppiConfig: Record<string, unknown> = (() => {
	try {
		return JSON.parse(readFileSync(join(AGENT_DIR, "extensions", "oppi.json"), "utf8")) as Record<string, unknown>;
	} catch {
		return {};
	}
})();
const num = (name: string, key: string, fallback: number) => {
	const raw = process.env[name] ?? oppiConfig[key];
	if (raw == null) return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const DEFAULT_TIMEOUT_S = num("OPPI_BASH_TIMEOUT", "bashTimeoutSecs", 300);
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS = num("OPPI_MAX_OUTPUT_CHARS", "maxOutputChars", 12_000);
const str = (name: string, key: string, fallback: string) => {
	const raw = process.env[name] ?? oppiConfig[key];
	return typeof raw === "string" && raw !== "" ? raw : fallback;
};
const OUTPUT_DIR = str("OPPI_OUTPUT_DIR", "outputDir", "/tmp/oppi-output");
const MAX_AUTO_CONTINUE = num("OPPI_MAX_AUTO_CONTINUE", "maxAutoContinue", 3);
const KILL_GRACE_MS = 2_000;
const EDIT_SNIPPET_CHARS = num("OPPI_EDIT_SNIPPET_CHARS", "editSnippetChars", 800);

// fff path resolution for read: on by default; disable with "fffRead": false or OPPI_FFF_READ=0.
// The package root only exports the extension default, so FffRuntime comes from the src submodule.
const FFF_PATH = str("OPPI_FFF_PATH", "fffPath", join(AGENT_DIR, "npm", "node_modules", "pi-fff", "src", "fff.ts"));
const FFF_READ = process.env.OPPI_FFF_READ !== "0" && oppiConfig.fffRead !== false;
// One runtime per working directory: the finder is built for the runtime's cwd, so a runtime cached
// from another directory would resolve against the wrong tree.
const fffRuntimes = new Map<string, any>();
let fffLoadFailed = false;
// Returns the resolved path plus whether the hit was a fuzzy pick (exact hits carry no candidates).
async function fffResolvePath(query: string, cwd: string): Promise<{ path: string; fuzzy: boolean } | null> {
	if (fffLoadFailed) return null; // the import already failed once: do not pay for it on every read
	try {
		let runtime = fffRuntimes.get(cwd);
		if (!runtime) {
			try {
				const mod = await import(FFF_PATH);
				runtime = new mod.FffRuntime(cwd);
				fffRuntimes.set(cwd, runtime);
			} catch (e: any) {
				if (!fffLoadFailed) {
					fffLoadFailed = true;
					console.error(`[oppi] fff unavailable at ${FFF_PATH} (${e?.message ?? e}); fuzzy read resolution is off.`);
				}
				return null;
			}
		}
		const res = await runtime.resolvePath(query, { allowDirectory: false, limit: 8 });
		const out = res.match({
			ok: (r: any) => ({ path: r.absolutePath as string, fuzzy: (r.candidates?.length ?? 0) > 0 }),
			err: (e: any) => {
				if (process.env.OPPI_FFF_DEBUG) console.error(`[oppi] fff resolve err: ${e?.constructor?.name}: ${e?.message ?? e}`);
				return null;
			},
		});
		if (process.env.OPPI_FFF_DEBUG) console.error(`[oppi] fff resolve ${JSON.stringify(query)} -> ${out ? `${out.path}${out.fuzzy ? " (fuzzy)" : ""}` : "null"}`);
		return out;
	} catch (e: any) {
		if (process.env.OPPI_FFF_DEBUG) console.error(`[oppi] fff error: ${e?.message ?? e}`);
		return null;
	}
}

// ---------------------------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------------------------

// oppi's notes, the addendum section: what no tool description can say. The tool mechanics (timeout,
// background log, output cap, edit batching) live in the oppi tool descriptions. Everything else in
// the prompt is pi's: preamble, tools, every extension's guidelines, docs, AGENTS.md, <skills>, cwd.
export function oppiNotes(): string {
	return `- No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.
- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & — they keep running after the call returns and after you finish.
- read: read a whole section at once rather than many small slices.
- When calls do not depend on each other (reads, searches), make them together in one response.
- Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.`;
}

// ---------------------------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are left for Pi's validator.
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching the tool (or Pi's validator, which names only the missing one).
 */
function requireArgs(tool: string, args: unknown, params: Record<string, string>, required: string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };

// A context overflow error: the request is too long, so the same context fails again. Pi tries one
// compact-and-retry; when that fails, an auto-continue cannot help. Patterns from the main providers
// (Anthropic, OpenAI, Google, xAI, Groq, llama.cpp, OpenRouter, Mistral) and HTTP 413.
const OVERFLOW_PATTERNS = [
	/prompt (?:is )?too long/i,
	/request_too_large/i,
	/exceeds (?:the )?(?:model'?s )?maximum context length/i,
	/exceeds the context window/i,
	/context window exceeded/i,
	/maximum prompt length is \d+/i,
	/input token count.*exceeds the maximum/i,
	/maximum context length is \d+ tokens/i,
	/exceeds (?:the )?maximum allowed input length/i,
	/exceeds the limit of \d+/i,
	/exceeds the available context size/i,
	/greater than the context length/i,
	/context window exceeds limit/i,
	/exceeded model token limit/i,
	/too large for model with \d+ maximum context length/i,
	/reduce the length of the messages/i,
	/context[_ ]length[_ ]exceeded/i,
	/too many tokens/i,
	/token limit exceeded/i,
	/^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i,
];

export function isOverflowError(message?: string): boolean {
	if (typeof message !== "string") return false;
	// Rate limits and throttling can mention token counts without being an overflow (e.g. Bedrock
	// "Too many tokens, please wait before trying again").
	if (/^(Throttling error|Service unavailable):/i.test(message) || /rate limit/i.test(message) || /too many requests/i.test(message)) return false;
	return OVERFLOW_PATTERNS.some((p) => p.test(message));
}

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
 * in the middle. `fullPath` is where the complete output is saved.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
	else tailStart += 1;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

const SIGINT_BIT = 1n << 1n; // signal 2 -> bit 1 of the SigIgn mask
const SIGQUIT_BIT = 1n << 2n; // signal 3 -> bit 2 of the SigIgn mask

/** Pids in process group `pgid` (Linux: /proc; elsewhere: ps). */
function groupMembers(pgid: number): number[] {
	if (existsSync("/proc/self/stat")) {
		const pids: number[] = [];
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pgid) pids.push(Number(entry)); // state ppid pgrp ...
			} catch {}
		}
		return pids;
	}
	const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
	return (ps.stdout || "")
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, group]) => group === pgid && pid > 0)
		.map(([pid]) => pid);
}

/**
 * A process the shell started with `&`: a non-interactive shell runs asynchronous commands with
 * SIGINT and SIGQUIT ignored, and an ignored signal stays ignored across exec. Requiring both bits
 * keeps a foreground command that only traps SIGINT (`trap "" INT`) out of this class.
 * (Linux only; elsewhere: false.)
 */
function isBackgroundJob(pid: number): boolean {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
		if (mask === undefined) return false;
		const ignored = BigInt(`0x${mask}`);
		return (ignored & (SIGINT_BIT | SIGQUIT_BIT)) === (SIGINT_BIT | SIGQUIT_BIT);
	} catch {
		return false;
	}
}

const signal = (pid: number, sig: NodeJS.Signals) => {
	try {
		process.kill(pid, sig);
	} catch {}
};

/** Stop the foreground part of a command: SIGINT to the group (background jobs ignore it), then SIGKILL what is left of the foreground. */
async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
	signal(-pgid, "SIGINT");
	const deadline = Date.now() + KILL_GRACE_MS;
	while (!exited() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signal(pid, "SIGKILL");
	signal(pgid, "SIGKILL"); // the shell itself
}

/** The cap for a command that outlived its timeout: 2 × the timeout, never less than the default, so
 * a short timeout does not cut a long task short. */
const capFor = (timeoutS: number) => Math.max(2 * timeoutS, DEFAULT_TIMEOUT_S);

/** The start time of a process (field 22 of /proc/PID/stat), as a string; undefined when it is gone. */
function procStart(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	} catch {
		return undefined;
	}
}

/**
 * The cap: after `seconds`, stop the command that outlived its timeout. It runs in its own session, so
 * it outlives this call and this session. It checks that the process group is still the same one (the
 * start time of its leader), so a recycled pid is not killed, and it leaves background jobs alone:
 * they ignore SIGINT and SIGQUIT, the same test stopForeground uses.
 */
function capWatchdog(pgid: number, start: string, seconds: number): string {
	return `sleep ${seconds}
[ -r /proc/${pgid}/stat ] || exit 0
[ "$(sed 's/.*) //' /proc/${pgid}/stat | cut -d' ' -f20)" = "${start}" ] || exit 0
for d in /proc/[0-9]*; do
  p=\${d#/proc/}
  [ -r "$d/stat" ] || continue
  [ "$(sed 's/.*) //' "$d/stat" | cut -d' ' -f3)" = "${pgid}" ] || continue
  m=$(sed -n 's/^SigIgn:[[:space:]]*//p' "$d/status" 2>/dev/null)
  [ -n "$m" ] || continue
  [ $(( 0x$m & 6 )) -eq 6 ] && continue
  kill -KILL "$p" 2>/dev/null
done`;
}

let runCounter = 0;

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	seconds: number;
	outputFile: string;
	size: number;
	pgid: number;
	// the call stopped waiting at the timeout: the command is still running in its process group
	running: boolean;
	// seconds left before the cap stops it (0 when the command is not running)
	capSeconds: number;
}

async function runShell(command: string, cwd: string, timeoutS: number, abort?: AbortSignal): Promise<ShellRun> {
	mkdirSync(OUTPUT_DIR, { recursive: true, mode: 0o700 });
	const outputFile = join(OUTPUT_DIR, `run-${process.pid}-${++runCounter}.log`);
	const fd = openSync(outputFile, "w");
	const started = Date.now();
	// stdout and stderr go to a file, not a pipe: a background job that keeps the descriptor can
	// write to it forever without blocking this call or getting SIGPIPE when the call returns.
	const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", fd, fd], env: process.env });
	closeSync(fd);
	let exited = false;
	let aborted = false;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});
	const pgid = child.pid as number;
	// At the timeout the call stops waiting and the command keeps running: it has its own process
	// group and writes to a file, so the work is not lost and the model polls the log. Only an abort
	// stops it.
	let detach = () => {};
	const timeout = new Promise<null>((resolve) => {
		detach = () => resolve(null);
	});
	const timer = setTimeout(() => {
		if (exited) return; // the command finished at the same moment the timer fired
		child.unref(); // a one-shot run must be able to exit while the command still runs
		// the cap: a dead loop is stopped here instead of running until the machine reboots.
		const capS = capFor(timeoutS);
		const start = procStart(pgid);
		if (start !== undefined) {
			const watchdog = spawn("sh", ["-c", capWatchdog(pgid, start, Math.max(1, Math.round(capS - timeoutS)))], {
				cwd,
				detached: true,
				stdio: "ignore",
				env: process.env,
			});
			watchdog.on("error", () => {}); // a failed spawn (a deleted cwd, no fork) must not crash the session
			watchdog.unref();
		}
		detach();
	}, timeoutS * 1000);
	const onAbort = () => {
		aborted = true;
		void stopForeground(pgid, () => exited);
	};
	abort?.addEventListener("abort", onAbort, { once: true });
	if (abort?.aborted) {
		// the signal was already aborted before the listener was added
		aborted = true;
		void stopForeground(pgid, () => exited);
	}
	try {
		const outcome = await Promise.race([done, timeout]);
		// size snapshot: background jobs may keep appending after this
		const size = statSync(outputFile).size;
		const seconds = (Date.now() - started) / 1000;
		if (outcome === null) return { exitCode: null, signal: null, timedOut: true, aborted, seconds, outputFile, size, pgid, running: true, capSeconds: Math.max(1, Math.round(capFor(timeoutS) - timeoutS)) };
		return { exitCode: outcome.code, signal: outcome.sig, timedOut: false, aborted, seconds, outputFile, size, pgid, running: false, capSeconds: 0 };
	} finally {
		clearTimeout(timer);
		abort?.removeEventListener("abort", onAbort);
	}
}

// ---------------------------------------------------------------------------------------------
// Reading the output file: bounded, so a huge output cannot exhaust memory
// ---------------------------------------------------------------------------------------------

const MAX_FULL_READ_BYTES = 4 * 1024 * 1024; // read whole files up to this size; bigger ones read head and tail chunks

function readWholeFile(path: string, size: number): string {
	const buffer = Buffer.alloc(size);
	const fd = openSync(path, "r");
	try {
		let offset = 0;
		while (offset < size) {
			const n = readSync(fd, buffer, offset, size - offset, offset);
			if (n <= 0) break;
			offset += n;
		}
		return buffer.subarray(0, offset).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function readFileRange(path: string, start: number, end: number): string {
	const length = end - start;
	const buffer = Buffer.alloc(length);
	const fd = openSync(path, "r");
	try {
		let offset = 0;
		while (offset < length) {
			const n = readSync(fd, buffer, offset, length - offset, start + offset);
			if (n <= 0) break;
			offset += n;
		}
		return buffer.subarray(0, offset).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/** Total lines of the file, counted by streaming (bounded memory), with countLines() semantics. */
function countFileLines(path: string, size: number): number {
	if (size === 0) return 0;
	const CHUNK = 64 * 1024;
	const fd = openSync(path, "r");
	try {
		let count = 0;
		let lastByte = 0;
		const buffer = Buffer.alloc(CHUNK);
		let pos = 0;
		while (pos < size) {
			const n = readSync(fd, buffer, 0, Math.min(CHUNK, size - pos), pos);
			if (n <= 0) break;
			for (let i = 0; i < n; i++) if (buffer[i] === 0x0a) count++;
			lastByte = buffer[n - 1];
			pos += n;
		}
		return count + (lastByte === 0x0a ? 0 : 1);
	} finally {
		closeSync(fd);
	}
}

/** Copy the run's output to a stable name; fall back to the original file if the copy fails. */
function snapshotFullOutput(outputFile: string): string {
	const fullPath = outputFile.replace(/\.log$/, ".full.log");
	try {
		copyFileSync(outputFile, fullPath);
		return fullPath;
	} catch {
		return outputFile;
	}
}

/** Shape the head and tail chunks of a big output into one text with a marker in the middle. */
function joinHeadTail(headText: string, tailText: string, size: number, totalLines: number, fullPath: string): string {
	const headBudget = Math.floor(MAX_OUTPUT_CHARS / 3);
	const tailBudget = MAX_OUTPUT_CHARS - headBudget;
	let headEnd = headText.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	const head = headText.slice(0, headEnd);
	let tailStart = tailText.length - tailBudget;
	if (tailStart < 0) tailStart = 0;
	else {
		const nl = tailText.lastIndexOf("\n", tailStart);
		tailStart = nl === -1 ? tailStart : nl + 1;
	}
	const tail = tailText.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : 1);
	const omittedChars = Math.max(0, size - Buffer.byteLength(head) - Buffer.byteLength(tail));
	const where = ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`;
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return head + marker + tail;
}

/**
 * Build the tool result text from the run's output file. Files up to MAX_FULL_READ_BYTES are read as
 * a whole; bigger files read only head and tail chunks, so a chatty command cannot exhaust memory.
 * The full output is copied to a stable path when the result is truncated.
 */
function shapeOutput(outputFile: string, size: number): { text: string; truncated: boolean; fullOutputPath?: string } {
	if (size <= MAX_FULL_READ_BYTES) {
		const text = collapseCarriageReturns(readWholeFile(outputFile, size));
		if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: false };
		const fullOutputPath = snapshotFullOutput(outputFile);
		return { text: truncateMiddle(text, MAX_OUTPUT_CHARS, fullOutputPath).text, truncated: true, fullOutputPath };
	}
	const fullOutputPath = snapshotFullOutput(outputFile);
	const chunkBytes = Math.min(MAX_OUTPUT_CHARS, MAX_FULL_READ_BYTES);
	const headText = collapseCarriageReturns(readFileRange(outputFile, 0, Math.min(size, chunkBytes)));
	const tailText = collapseCarriageReturns(readFileRange(outputFile, Math.max(0, size - chunkBytes), size));
	const totalLines = countFileLines(outputFile, size);
	return { text: joinHeadTail(headText, tailText, size, totalLines, fullOutputPath), truncated: true, fullOutputPath };
}

/** Delete output snapshots older than a week, so /tmp does not fill up. */
function cleanOldFullLogs(): void {
	try {
		const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
		for (const entry of readdirSync(OUTPUT_DIR)) {
			if (!entry.endsWith(".log")) continue;
			try {
				if (statSync(join(OUTPUT_DIR, entry)).mtimeMs < cutoff) unlinkSync(join(OUTPUT_DIR, entry));
			} catch {}
		}
	} catch {}
}

function formatSeconds(s: number): string {
	if (s < 60) return `${s.toFixed(1)}s`;
	const total = Math.round(s);
	return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to run" }),
	timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S})` })),
});

function bashTool() {
	return {
		name: "bash",
		label: "bash",
		description: `Run a bash command in a fresh shell in the working directory (cd does not carry over) and return its combined stdout and stderr. After ${DEFAULT_TIMEOUT_S}s (or timeout) the call returns and the command keeps running in the background, with its output in a log file named in the result: poll the log instead of running the command again. Pass a larger timeout (seconds) to wait longer. The command is stopped at 2 × the timeout (never less than the default). Background jobs (cmd > log 2>&1 &) keep running and are never stopped by the cap. Output over ${MAX_OUTPUT_CHARS} chars keeps the start and end, and the full output is saved to a file.`,
		promptSnippet: "Run bash commands",
		parameters: bashSchema,
		prepareArguments: (args: unknown) => {
			const out = alias(args, { cmd: "command", script: "command", timeout_seconds: "timeout", timeoutSeconds: "timeout", timeout_sec: "timeout" }) as Record<string, unknown>;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(_id: string, params: { command: string; timeout?: number }, abort: AbortSignal | undefined, _onUpdate: unknown, ctx: { cwd?: string } | undefined) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`);
			}
			const timeoutS = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			const cwd = ctx?.cwd || process.cwd();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			const run = await runShell(params.command, cwd, timeoutS, abort);
			const shaped = shapeOutput(run.outputFile, run.size);
			// a running command still writes to its log: keep the file, the note points at it
			if (!run.running && shaped.fullOutputPath !== run.outputFile) {
				try {
					unlinkSync(run.outputFile);
				} catch {}
			}
			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.running)
				notes.push(
					`[still running after ${formatSeconds(timeoutS)}: the command was not stopped. It keeps running in the background as process group ${run.pgid}, and its output keeps going to ${run.outputFile}. It will be stopped after another ${formatSeconds(run.capSeconds)} if it has not finished. Do not run it again: poll it with tail -5 ${run.outputFile} or grep its result there, and stop it yourself with kill -KILL -${run.pgid} if it is not needed.]`,
				);
			else if (run.exitCode !== 0) notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			if (!run.running && !run.aborted && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);
			const body = shaped.text.trim() === "" ? "(no output)" : shaped.text.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			return {
				content: [{ type: "text" as const, text }],
				details: { exitCode: run.exitCode, timedOut: run.timedOut, running: run.running, seconds: run.seconds, fullOutputPath: shaped.fullOutputPath, outputFile: run.outputFile, pgid: run.pgid, capSeconds: run.capSeconds },
				isError: run.aborted || (!run.running && run.exitCode !== 0),
			};
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args: unknown) =>
			requireArgs("read", alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }), { path: "string", offset: "first line, 1-based", limit: "number of lines" }, ["path"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const hit = FFF_READ && typeof params.path === "string" ? await fffResolvePath(params.path, ctx?.cwd || process.cwd()) : null;
			const p = hit ? { ...params, path: hit.path } : params;
			const result = await base.execute(id, p, abort, onUpdate, ctx);
			const content = result.content.map((block: any) =>
				block.type === "text" && block.text.startsWith("Read image file [")
					? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${p.path} [`) }
					: block,
			);
			// A fuzzy pick is a guess: say so, so a wrong file is visible instead of silent.
			if (hit?.fuzzy) content.unshift({ type: "text", text: `[oppi] fuzzy-resolved "${params.path}" -> ${hit.path} — wrong file? re-read with the exact path.` });
			const details = hit?.fuzzy ? { ...(result as any).details, fuzzyResolved: { query: params.path, path: hit.path } } : (result as any).details;
			return { ...result, content, details };
		},
	};
}

const editSchema = Type.Object({
	path: Type.String(),
	edits: Type.Array(
		Type.Object({ oldText: Type.String(), newText: Type.String() }),
		{ description: "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead." },
	),
});

/**
 * Pi's diff (- old, + new, 4 context lines, line numbers) cut to what the model does not already have:
 * the new lines with their numbers and one line of context on each side. The removed lines are the
 * model's own oldText. A gap between hunks is shown as "...".
 */
export function compactDiff(diff: string, limit = EDIT_SNIPPET_CHARS): string {
	// Pi numbers context lines by the old file; renumber them by the new file, as the + lines are.
	let shift = 0;
	const lines = diff
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const m = /^([ +-])(\s*)(\d+)( .*|)$/.exec(line);
			if (!m) return line;
			if (m[1] === "+") shift++;
			else if (m[1] === "-") shift--;
			else {
				const renumbered = String(Number(m[3]) + shift);
				return ` ${renumbered.padStart(m[2].length + m[3].length, " ")}${m[4]}`;
			}
			return line;
		});
	const kind = (line: string) => (line.startsWith("+") ? "+" : line.startsWith("-") ? "-" : " ");
	const keep = lines.map((line, i) => {
		const k = kind(line);
		if (k === "+") return true;
		if (k === "-") return false;
		if (/^\s+\.\.\.\s*$/.test(line)) return false;
		const near = (j: number) => j >= 0 && j < lines.length && kind(lines[j]) !== " ";
		return near(i - 1) || near(i + 1);
	});
	const out: string[] = [];
	let gap = false;
	lines.forEach((line, i) => {
		if (!keep[i]) {
			gap = out.length > 0;
			return;
		}
		if (gap && kind(line) !== "+" && out[out.length - 1] !== "...") out.push("...");
		gap = false;
		out.push(line);
	});
	let text = out.join("\n");
	if (text.length > limit) {
		const cut = text.lastIndexOf("\n", limit);
		text = `${text.slice(0, cut > limit / 2 ? cut : limit)}\n[... cut; read the file to see the rest]`;
	}
	return text;
}

const lineKey = (line: string) => line.trim().replace(/\s+/g, " ");

/**
 * Why an edit's oldText was not found, and where the file has something close: the best window of
 * lines by matching lines (whitespace ignored), shown with line numbers as the file has them.
 */
export function closestMatch(content: string, oldText: string, maxLines = 12): string | undefined {
	const fileLines = content.split("\n");
	const want = oldText.replace(/\n$/, "").split("\n");
	const keys = want.map(lineKey);
	const anchor = keys.findIndex((k) => k.length >= 3);
	if (anchor === -1) return undefined;
	let best = -1;
	let bestScore = 0;
	for (let i = 0; i < fileLines.length; i++) {
		if (lineKey(fileLines[i]) !== keys[anchor]) continue;
		const start = i - anchor;
		let score = 0;
		for (let j = 0; j < keys.length; j++) if (start + j >= 0 && start + j < fileLines.length && lineKey(fileLines[start + j]) === keys[j]) score++;
		if (score > bestScore) [best, bestScore] = [start, score];
	}
	if (best === -1) {
		// no line matches the anchor: look for the first line as a substring (a renamed or rewrapped line)
		const needle = keys[anchor].slice(0, 40);
		const at = fileLines.findIndex((line) => lineKey(line).includes(needle));
		if (at === -1) return undefined;
		best = Math.max(0, at - anchor);
	}
	const from = Math.max(0, best);
	const to = Math.min(fileLines.length, from + Math.min(Math.max(want.length, 3), maxLines));
	const width = String(to).length;
	const shown = fileLines.slice(from, to).map((line, k) => `${String(from + k + 1).padStart(width, " ")}| ${line.replace(/\t/g, "→\t")}`);
	const sameOnTrim = bestScore === keys.length && bestScore > 0;
	const why = sameOnTrim ? "The same lines are there with different indentation or spacing" : `Closest lines (${bestScore}/${keys.length} lines match ignoring whitespace)`;
	return `${why}, lines ${from + 1}-${to} (tabs shown as →):\n${shown.join("\n")}`;
}

const stripTrailing = (text: string) => text.replace(/[ \t]+$/gm, "");

/**
 * Pi's edit error, plus for every edit whose oldText is not in the file (Pi names only the first):
 * which one, and the closest lines. Pi applies all edits or none, so the error also says the file is
 * unchanged.
 */
function editFailure(error: unknown, params: any, cwd: string): string {
	const message = error instanceof Error ? error.message : String(error);
	if (!/Could not find/.test(message) || typeof params?.path !== "string" || !Array.isArray(params?.edits)) return message;
	let content: string;
	try {
		const path = params.path.startsWith("~/") ? join(process.env.HOME || "", params.path.slice(2)) : params.path;
		content = readFileSync(isAbsolute(path) ? path : resolve(cwd, path), "utf8").replace(/\r\n/g, "\n");
	} catch {
		return message;
	}
	const plain = stripTrailing(content);
	const notes: string[] = [];
	params.edits.forEach((edit: any, i: number) => {
		const oldText = String(edit?.oldText ?? "").replace(/\r\n/g, "\n");
		if (oldText && (content.includes(oldText) || plain.includes(stripTrailing(oldText)))) return;
		const hint = oldText ? closestMatch(content, oldText) : undefined;
		notes.push(`edits[${i}] not found.${hint ? ` ${hint}` : " No similar lines in the file; read it again."}`);
	});
	if (notes.length === 0) return message;
	return `${message} No edit was applied; the file is unchanged.\n${notes.join("\n")}`;
}

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		parameters: editSchema,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the new lines with their line numbers.",
		prepareArguments: (args: unknown) => {
			let out = alias(args, PATH_ALIASES) as Record<string, any>;
			out = alias(out, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }) as Record<string, any>;
			if (Array.isArray(out?.edits))
				out.edits = out.edits.map((e: unknown) => alias(e, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }));
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs("edit", prepared, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			let result: any;
			try {
				result = await base.execute(id, params, abort, onUpdate, ctx);
			} catch (error) {
				throw new Error(editFailure(error, params, ctx?.cwd || cwd));
			}
			const diff: string = result.details?.diff ?? "";
			const snippet = diff ? `\n${compactDiff(diff)}` : "";
			const n = params.edits?.length ?? 1;
			return { ...result, content: [{ type: "text", text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). New lines:${snippet}` }] };
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		prepareArguments: (args: unknown) =>
			requireArgs("write", alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }), { path: "string", content: "string" }, ["path", "content"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return { ...result, content: [{ type: "text", text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).` }] };
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Loops: the model runs the same tool call and gets the same result again and again.
// ---------------------------------------------------------------------------------------------

const LOOP_WINDOW = 24;
const loopCalls: { key: string; result: string }[] = [];
// consecutive calls whose call and result were already in the window: no new information
let loopStale = 0;
// the stale count at which the last steering message went out, 0 when the loop is broken
let loopSteered = 0;

/** FNV-1a over the text: a small stable id for a result, so the window keeps no result text. */
function hashText(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return `${h.toString(16)}:${text.length}`;
}

/** The identity of a call: the tool name and its arguments, key order independent. */
function callKey(tool: string, args: unknown): string {
	const sort = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(sort);
		if (value && typeof value === "object") return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, sort((value as any)[k])]));
		return value;
	};
	return `${tool} ${JSON.stringify(sort(args))}`;
}

/** Reset for every user turn. */
function resetLoop(): void {
	loopCalls.length = 0;
	loopStale = 0;
	loopSteered = 0;
}

/**
 * Pi's tool_result hook: a call whose arguments and result are already in the window gave nothing
 * new. When the calls in a row like that reach 4 (a poll with `sleep`: 8), the result carries a
 * note; from 6 (16) oppi steers the model with a message of its own (deliverAs steer, the same path
 * as a user message while the run is streaming), then at each doubling. A call with a new result
 * breaks the run, so a repeat that comes between progress is not a loop.
 */
function loopResult(pi: ExtensionAPI, event: any): any {
	const blocks: any[] = Array.isArray(event?.content) ? event.content : [];
	const text = blocks.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("\n");
	const key = callKey(String(event?.toolName ?? ""), event?.input ?? {});
	const result = hashText(text);
	const before = loopCalls.filter((c) => c.key === key && c.result === result).length;
	loopCalls.push({ key, result });
	if (loopCalls.length > LOOP_WINDOW) loopCalls.splice(0, loopCalls.length - LOOP_WINDOW);
	// A call that returns a result the window does not have yet is new information: the model is
	// making progress, so a repeat of another call (git status between edits) is not a loop.
	if (before === 0) {
		loopStale = 0;
		loopSteered = 0;
		return undefined;
	}
	loopStale++;
	const times = before + 1;
	const poll = event?.toolName === "bash" && /\bsleep\b/.test(String(event?.input?.command ?? ""));
	const noteAt = poll ? 8 : 4;
	const steerAt = poll ? 16 : 6;
	if (loopStale < noteAt) return undefined;
	if (loopStale >= steerAt && loopStale >= loopSteered * 2) {
		loopSteered = loopStale;
		const call = key.length > 200 ? `${key.slice(0, 200)}…` : key;
		pi.sendMessage?.(
			{
				customType: "oppi-loop",
				content: `oppi: loop: your last ${loopStale} tool calls gave no new information, and this call with its result already ran ${times} times: ${call}\nDo not repeat it. Change the approach (a different command, path or file), or finish with what you have.`,
				display: true,
			},
			{ deliverAs: "steer" },
		);
	}
	return {
		content: [
			...blocks,
			{ type: "text", text: `[the last ${loopStale} calls gave no new information, and this call with its result already ran ${times} times. Change the command or the path, or finish with what you have.]` },
		],
	};
}

export default function oppi(pi: ExtensionAPI) {
	const cwd = process.cwd();
	cleanOldFullLogs();
	pi.registerTool(bashTool() as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);
	// Auto-continue budget, reset for every user turn (before_agent_start fires once per run start).
	let autoContinues = 0;
	// The last assistant message seen at turn end. Pi omits a failed attempt from the model
	// projection (a context_edit with no replacement), so the settle check cannot rely on
	// scanning the projection: the reason for the settle would be gone with it. The content shape
	// is kept too: a turn with no text and no tool call did no work.
	type LastAssistant = { stopReason?: string; errorMessage?: string; hasText: boolean; hasToolCall: boolean };
	const describe = (message: any): LastAssistant => {
		const blocks = Array.isArray(message?.content) ? message.content : [];
		return {
			stopReason: message?.stopReason,
			errorMessage: message?.errorMessage,
			hasText: blocks.some((b: any) => b?.type === "text" && String(b.text ?? "").trim() !== ""),
			hasToolCall: blocks.some((b: any) => b?.type === "toolCall"),
		};
	};
	let lastAssistant: LastAssistant | undefined;
	pi.on("turn_end", (event: any) => {
		if (event.message?.role === "assistant") lastAssistant = describe(event.message);
	});
	pi.on("before_agent_start", (event: any) => {
		autoContinues = 0;
		lastAssistant = undefined;
		resetLoop();
		const options = event.systemPromptOptions ?? {};
		// Pi core builds the whole prompt from these options. oppi appends its notes as the addendum
		// section, and keeps any addendum the user already set.
		const notes = oppiNotes();
		options.appendSystemPrompt = [options.appendSystemPrompt, notes].filter(Boolean).join("\n\n");
		return undefined;
	});
	// A model in a loop calls the same tool with the same arguments and gets the same result; the
	// result gets a note, and a steering message tells it to move on.
	pi.on("tool_result", (event: any) => loopResult(pi, event));
	// Pi settles a run when a request fails after its automatic retries, or when the output is cut
	// off by the token limit and the one compact-and-retry did not help; it then waits for the user,
	// which ends a task mid-work. At the settle boundary, ask for one more request when the run
	// ended badly. The last assistant message says why: "error" for a failed request, "length" for a
	// truncated one, and a normal "stop" with no text and no tool call for a turn that did no work
	// (some reasoning models spend the turn on thinking and end without a reply or a tool call). A
	// run can also end with no new assistant message at all: the projection then ends on a tool
	// result, and the request after it never came back (session 01a2c59e: 3 minutes of silence after
	// a tool result, then a manual /continue). A custom message keeps the context continuable (the
	// failed or truncated assistant message alone cannot be continued from) and tells the model
	// what happened. Bounded per user turn so a run that keeps failing cannot loop forever; an
	// abort (the user pressed Escape) is never continued. A context overflow is not continued
	// either: the context is still too long, so the next request fails the same way and only grows
	// the context.
	pi.on("agent_before_settle", (event: any) => {
		if (event.outcome === "aborted" || autoContinues >= MAX_AUTO_CONTINUE) return;
		let last: LastAssistant | undefined = lastAssistant;
		const messages = event.context?.llmMessages ?? [];
		if (!last) {
			for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "assistant") { last = describe(messages[i]); break; }
		}
		const failed = event.outcome === "error" || last?.stopReason === "error";
		const truncated = last?.stopReason === "length";
		const silent = !failed && !truncated && last !== undefined && !last.hasText && !last.hasToolCall;
		// No new assistant message since the last tool result: the request after it never came
		// back, so turn_end never fired and `last` is still the turn that made the call.
		const stalled = messages.length > 0 && messages[messages.length - 1].role === "toolResult";
		if (!failed && !truncated && !silent && !stalled) return;
		if (failed && isOverflowError(last?.errorMessage)) return;
		autoContinues++;
		const detail = last?.errorMessage ? ` (${String(last.errorMessage).slice(0, 200)})` : "";
		const why = failed
			? `The previous model request failed${detail} and the automatic retries were exhausted.`
			: truncated
				? `The previous response was cut off by the output token limit.`
				: stalled
					? `The run stopped after a tool result, with no reply. The next request never came back.`
					: `Your last reply had no text and no tool call.`;
		return {
			continue: true,
			entries: [
				...(event.entries ?? []),
				{
					type: "custom_message",
					customType: "oppi-auto-continue",
					content: [{ type: "text", text: `${why} Continue the task from where it stopped; do not redo work that is already done.` }],
					display: true,
				},
			],
		};
	});
	// Release the finder handles; a reload starts with a clean map.
	pi.on("session_shutdown", () => {
		for (const runtime of fffRuntimes.values()) {
			try {
				runtime.dispose?.();
			} catch {}
		}
		fffRuntimes.clear();
	});
}

#!/usr/bin/env node
/**
 * Herdr Refresh Extension & CLI
 *
 * Registers `/refresh` inside Pi (and also runs standalone or as a Herdr workflow plugin action) to restart idle Pi
 * panes in the current Herdr server pointed back at their exact session files (`pi --session ...`). Active (`working`
 * or `blocked`) panes and idle parent panes with live background subagents are left untouched.
 */

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

interface HerdrAgentSession {
	agent?: string;
	kind?: string;
	source?: string;
	value?: string;
}

interface HerdrAgent {
	agent?: string;
	agent_session?: HerdrAgentSession;
	agent_status?: string;
	cwd?: string;
	focused?: boolean;
	foreground_cwd?: string;
	pane_id?: string;
	tab_id?: string;
	workspace_id?: string;
}

interface ForegroundProcess {
	argv?: string[];
	cmdline?: string;
	cwd?: string;
	name?: string;
	pid?: number;
}

interface PaneProcessInfo {
	foreground_process_group_id?: number;
	foreground_processes?: ForegroundProcess[];
	pane_id?: string;
	shell_pid?: number;
}

type Backend = "hc" | "herdr";

interface HcListTerminal {
	address?: string;
	agent?: string;
	cwd?: string;
	state?: string;
	status?: string;
	turn?: number;
}

interface HcTerminal {
	address?: string;
	cwd?: string;
	foreground?: ForegroundProcess;
	labels?: Record<string, string>;
	pid?: number;
	state?: string;
	status?: { app?: string; state?: string };
	turn?: number;
}

interface RefreshTarget {
	paneId: string;
	workspaceId?: string;
	piPid: number;
	shellPid: number;
	sessionValue?: string;
	isCaller: boolean;
}

interface SkippedPane {
	paneId: string;
	reason: string;
}

interface RefreshPlan {
	backend: Backend;
	createdAt: number;
	targets: RefreshTarget[];
	skipped: SkippedPane[];
	notifyHerdr: boolean;
}

interface RefreshResult {
	restarted: string[];
	skipped: SkippedPane[];
	failed: SkippedPane[];
}

const SELF_PATH = fileURLToPath(import.meta.url);
const HERDR_BIN = process.env.HERDR_BIN_PATH || "herdr";
const HC_BIN = process.env.HC_BIN_PATH || "hc";
const HC_SESSION_LABEL = "pi.session";
const RUNTIME_DIR = path.join(os.tmpdir(), "pi-herdr-refresh");
const LOCK_PATH = path.join(RUNTIME_DIR, "refresh.lock");
const INSPECT_CONCURRENCY = 8;
const RESTART_CONCURRENCY = 3;
const LAUNCH_STAGGER_MS = 250;
const MAX_LAUNCH_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function execCapture(cmd: string, args: string[], timeoutMs = 5000, env?: NodeJS.ProcessEnv): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout, stderr) => {
			if (err) {
				const detail = stderr?.trim() || err.message;
				reject(new Error(`${cmd} ${args.join(" ")} failed: ${detail}`));
				return;
			}
			resolve(stdout);
		});
	});
}

function herdr(args: string[], timeoutMs = 5000): Promise<string> {
	return execCapture(HERDR_BIN, args, timeoutMs);
}

function hc(args: string[], timeoutMs = 5000): Promise<string> {
	return execCapture(HC_BIN, args, timeoutMs);
}

// Unset HC_TERMINAL_ID so `hc send` pastes raw shell input instead of wrapping it in `<hc from="...">...</hc>`.
// `hc send` can wait several seconds for terminal quiet/turn detection, so give it more than the 5s default.
function hcSend(paneId: string, text: string, timeoutMs = 15000): Promise<string> {
	const env = { ...process.env };
	delete env.HC_TERMINAL_ID;
	return execCapture(HC_BIN, ["send", "--force", paneId, text], timeoutMs, env);
}

function hcSocketPath(): string {
	return process.env.HC_TERMINAL_SOCKET || `/run/user/${process.getuid?.() ?? 1000}/herdr-core/default.sock`;
}

function herdrSocketPath(): string {
	return process.env.HERDR_SOCKET_PATH || path.join(os.homedir(), ".config", "herdr", "herdr.sock");
}

function detectBackend(): Backend | undefined {
	const hasHcSocket = fs.existsSync(hcSocketPath());
	const hasHerdrSocket = fs.existsSync(herdrSocketPath());
	if (hasHcSocket && (process.env.HC_TERMINAL_ID || !hasHerdrSocket)) {
		return "hc";
	}
	if (hasHerdrSocket && (process.env.HERDR_ENV === "1" || process.env.HERDR_SOCKET_PATH)) {
		return "herdr";
	}
	return undefined;
}

function parseSessionArg(argv?: string[]): string | undefined {
	if (!argv || argv.length === 0) return undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--session" && argv[i + 1]) return argv[i + 1];
		if (arg.startsWith("--session=")) return arg.slice("--session=".length);
	}
	return undefined;
}

function isHcPiTerminal(term: HcTerminal | undefined): boolean {
	if (!term || term.state !== "live") return false;
	if (term.status?.app === "pi") return true;
	const fgName = term.foreground?.name;
	if (fgName === "pi") return true;
	return path.basename(term.foreground?.argv?.[0] ?? "") === "pi";
}

async function getHcTerminal(addr: string): Promise<HcTerminal | undefined> {
	try {
		const out = await hc(["get", addr, "--json"]);
		return JSON.parse(out) as HcTerminal;
	} catch {
		return undefined;
	}
}

function registerHcSessionLabel(sessionFile: string | undefined): void {
	const termId = process.env.HC_TERMINAL_ID;
	if (!termId || !sessionFile) return;
	hc(["label", termId, `${HC_SESSION_LABEL}=${sessionFile}`], 3000).catch(() => {});
}

function isBusyChildArgs(args: string): boolean {
	return args.includes("subagent-runner-bootstrap") || args.includes("workflow-script-process");
}

async function listBusyParentPids(): Promise<Set<number>> {
	const busy = new Set<number>();
	if (process.platform === "win32") return busy;
	try {
		const out = await execCapture("ps", ["-eo", "ppid=,args="], 3000);
		for (const line of out.split("\n")) {
			const match = line.trim().match(/^(\d+)\s+(.*)$/);
			if (match && isBusyChildArgs(match[2])) {
				busy.add(Number(match[1]));
			}
		}
	} catch {}
	return busy;
}

async function hasBusyChildren(pid: number): Promise<boolean> {
	if (process.platform === "win32") return false;
	try {
		const out = await execCapture("ps", ["-o", "args=", "--ppid", String(pid)], 2000);
		return out.split("\n").some((line) => isBusyChildArgs(line));
	} catch {
		return false;
	}
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const workerCount = Math.min(Math.max(1, limit), items.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (nextIndex < items.length) {
				const index = nextIndex++;
				results[index] = await fn(items[index], index);
			}
		}),
	);
	return results;
}

interface SessionHeader {
	type?: string;
	cwd?: string;
	parentSession?: string;
}

function readSessionHeader(sessionValue: string): SessionHeader | undefined {
	if (!path.isAbsolute(sessionValue) || !fs.existsSync(sessionValue)) {
		return undefined;
	}
	let fd: number | undefined;
	try {
		fd = fs.openSync(sessionValue, "r");
		const buf = Buffer.alloc(4096);
		const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
		if (bytesRead <= 0) return undefined;
		const firstLine = buf.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0]?.trim();
		if (!firstLine) return undefined;
		const parsed = JSON.parse(firstLine) as SessionHeader;
		return parsed?.type === "session" ? parsed : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {}
		}
	}
}

function readSessionHeaderCwd(sessionValue: string): string | undefined {
	return readSessionHeader(sessionValue)?.cwd || undefined;
}

// pi-subagents stores each child at `<parent session>/<run id>/run-<n>/session.jsonl`.
const SUBAGENT_SESSION = /^(.+)\/[^/]+\/run-\d+\/session\.jsonl$/;

/**
 * Subagents inherit the parent's terminal, so a pane can report a child's session. Walk up to the main session, through
 * nested children. Forks also record `parentSession`, so only follow it from a subagent path. Returns undefined when the
 * main session file is gone, because resuming the child would be worse than skipping the pane.
 */
function resolveMainSession(sessionValue: string | undefined): string | undefined {
	let current = sessionValue;
	const seen = new Set<string>();
	while (current) {
		const match = SUBAGENT_SESSION.exec(current);
		if (!match) return current === sessionValue || fs.existsSync(current) ? current : undefined;
		if (seen.has(current)) return undefined;
		seen.add(current);
		current = readSessionHeader(current)?.parentSession || `${match[1]}.jsonl`;
	}
	return undefined;
}

function findPiProcess(info: PaneProcessInfo, expectedPid?: number): ForegroundProcess | undefined {
	const procs = info.foreground_processes ?? [];
	if (expectedPid !== undefined) {
		const exact = procs.find((proc) => proc.pid === expectedPid);
		if (exact) return exact;
	}
	const matches = procs.filter((proc) => proc.name === "pi" || path.basename(proc.argv?.[0] ?? "") === "pi");
	return matches.find((proc) => proc.pid === info.foreground_process_group_id) ?? matches[0];
}

function isAtShellPrompt(info: PaneProcessInfo | undefined, shellPid: number): boolean {
	if (!info || info.shell_pid !== shellPid || info.foreground_process_group_id !== shellPid) {
		return false;
	}
	const procs = info.foreground_processes ?? [];
	return procs.every((proc) => proc.pid === shellPid);
}

async function getPaneProcessInfo(paneId: string): Promise<PaneProcessInfo | undefined> {
	try {
		const out = await herdr(["pane", "process-info", "--pane", paneId]);
		return JSON.parse(out)?.result?.process_info as PaneProcessInfo | undefined;
	} catch {
		return undefined;
	}
}

async function getLivePane(paneId: string): Promise<HerdrAgent | undefined> {
	try {
		const out = await herdr(["pane", "get", paneId]);
		return JSON.parse(out)?.result?.pane as HerdrAgent | undefined;
	} catch {
		return undefined;
	}
}

function activeLockOwner(): number | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8")) as { pid?: number; startedAt?: number };
		if (
			typeof raw.pid === "number" &&
			raw.pid > 0 &&
			isPidAlive(raw.pid) &&
			typeof raw.startedAt === "number" &&
			Date.now() - raw.startedAt < 180_000
		) {
			return raw.pid;
		}
		fs.unlinkSync(LOCK_PATH);
	} catch {}
	return undefined;
}

function writeLock(pid: number): void {
	fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
	fs.writeFileSync(LOCK_PATH, JSON.stringify({ pid, startedAt: Date.now() }), { mode: 0o600 });
}

function cleanupRuntimeFiles(planPath?: string): void {
	if (planPath) {
		try {
			fs.unlinkSync(planPath);
		} catch {}
	}
	try {
		const raw = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8")) as { pid?: number };
		if (!raw.pid || raw.pid === process.pid || !isPidAlive(raw.pid)) {
			fs.unlinkSync(LOCK_PATH);
		}
	} catch {}
	try {
		fs.rmdirSync(RUNTIME_DIR);
	} catch {}
}

interface BuildPlanOptions {
	backend: Backend;
	callerPaneId?: string;
	callerPiPid?: number;
	callerSessionValue?: string;
	onlyPaneIds?: Set<string>;
	notifyHerdr: boolean;
}

async function buildHcRefreshPlan(options: BuildPlanOptions): Promise<RefreshPlan> {
	const [rawList, busyPids] = await Promise.all([hc(["ls", "--json"]), listBusyParentPids()]);
	const allTerms = (JSON.parse(rawList)?.terminals ?? []) as HcListTerminal[];
	const piTerms = allTerms.filter((term) => {
		if (term.state !== "live" || typeof term.address !== "string") return false;
		const isCaller = options.callerPaneId !== undefined && term.address === options.callerPaneId;
		if (term.agent !== "pi" && !isCaller) return false;
		if (options.onlyPaneIds && !options.onlyPaneIds.has(term.address)) return false;
		return true;
	});

	const targets: RefreshTarget[] = [];
	const skipped: SkippedPane[] = [];

	const inspected = await mapLimit(piTerms, INSPECT_CONCURRENCY, async (summary) => {
		const paneId = summary.address!;
		// `hc ls` includes connected machines, whose pids and session files mean nothing here.
		if (paneId.includes("/")) {
			return { skipped: { paneId, reason: "other machine (run /refresh there)" } };
		}
		const isCaller = options.callerPaneId !== undefined && paneId === options.callerPaneId;
		const term = await getHcTerminal(paneId);
		if (!term || !isHcPiTerminal(term)) {
			return { skipped: { paneId, reason: "no foreground pi process" } };
		}

		const statusState = term.status?.state;
		if (!isCaller && statusState !== "idle" && statusState !== "done") {
			return { skipped: { paneId, reason: statusState || "unknown" } };
		}

		const labeledSession = term.labels?.[HC_SESSION_LABEL] || parseSessionArg(term.foreground?.argv);
		const sessionValue = resolveMainSession(
			isCaller ? options.callerSessionValue || labeledSession : labeledSession,
		);
		if (!sessionValue) {
			return { skipped: { paneId, reason: "no saved session (run /reload once to register)" } };
		}

		const sessionCwd = sessionValue ? readSessionHeaderCwd(sessionValue) : undefined;
		const checkCwd = sessionCwd ?? term.foreground?.cwd ?? term.cwd;
		if (checkCwd && !fs.existsSync(checkCwd)) {
			return { skipped: { paneId, reason: "missing cwd" } };
		}

		const shellPid = term.pid;
		if (typeof shellPid !== "number" || shellPid <= 0) {
			return { skipped: { paneId, reason: "no shell parent" } };
		}

		const piPid = isCaller && options.callerPiPid ? options.callerPiPid : term.foreground?.pid;
		if (typeof piPid !== "number" || piPid <= 0 || piPid === shellPid) {
			return { skipped: { paneId, reason: "no foreground pi process" } };
		}

		if (busyPids.has(piPid)) {
			return { skipped: { paneId, reason: "active subagents" } };
		}

		return {
			target: {
				paneId,
				piPid,
				shellPid,
				sessionValue,
				isCaller,
			},
		};
	});

	for (const entry of inspected) {
		if (entry.target) targets.push(entry.target);
		if (entry.skipped) skipped.push(entry.skipped);
	}

	targets.sort((a, b) => Number(b.isCaller) - Number(a.isCaller));

	return {
		backend: "hc",
		createdAt: Date.now(),
		targets,
		skipped,
		notifyHerdr: options.notifyHerdr,
	};
}

async function buildRefreshPlan(options: BuildPlanOptions): Promise<RefreshPlan> {
	if (options.backend === "hc") {
		return buildHcRefreshPlan(options);
	}
	const [rawList, busyPids] = await Promise.all([herdr(["agent", "list"]), listBusyParentPids()]);
	const allAgents = (JSON.parse(rawList)?.result?.agents ?? []) as HerdrAgent[];
	const piAgents = allAgents.filter((agent) => {
		if (agent.agent !== "pi" || typeof agent.pane_id !== "string") return false;
		if (options.onlyPaneIds && !options.onlyPaneIds.has(agent.pane_id)) return false;
		return true;
	});

	const targets: RefreshTarget[] = [];
	const skipped: SkippedPane[] = [];

	const inspected = await mapLimit(piAgents, INSPECT_CONCURRENCY, async (agent) => {
		const paneId = agent.pane_id!;
		const isCaller = options.callerPaneId !== undefined && paneId === options.callerPaneId;

		if (!isCaller && agent.agent_status !== "idle" && agent.agent_status !== "done") {
			return { skipped: { paneId, reason: agent.agent_status || "unknown" } };
		}

		const sessionValue = resolveMainSession(
			isCaller ? options.callerSessionValue || agent.agent_session?.value : agent.agent_session?.value,
		);
		if (!sessionValue) {
			return { skipped: { paneId, reason: "no saved session" } };
		}

		const sessionCwd = readSessionHeaderCwd(sessionValue);
		const checkCwd = sessionCwd ?? agent.cwd;
		if (checkCwd && !fs.existsSync(checkCwd)) {
			return { skipped: { paneId, reason: "missing cwd" } };
		}

		const procInfo = await getPaneProcessInfo(paneId);
		const shellPid = procInfo?.shell_pid;
		if (typeof shellPid !== "number" || shellPid <= 0) {
			return { skipped: { paneId, reason: "no shell parent" } };
		}

		const piProc = procInfo ? findPiProcess(procInfo, isCaller ? options.callerPiPid : undefined) : undefined;
		const piPid = isCaller && options.callerPiPid ? options.callerPiPid : piProc?.pid;
		if (typeof piPid !== "number" || piPid <= 0 || piPid === shellPid) {
			return { skipped: { paneId, reason: "no foreground pi process" } };
		}

		if (busyPids.has(piPid)) {
			return { skipped: { paneId, reason: "active subagents" } };
		}

		return {
			target: {
				paneId,
				workspaceId: agent.workspace_id,
				piPid,
				shellPid,
				sessionValue,
				isCaller,
			},
		};
	});

	for (const entry of inspected) {
		if (entry.target) targets.push(entry.target);
		if (entry.skipped) skipped.push(entry.skipped);
	}

	// Put the calling or focused pane first so the active terminal refreshes immediately.
	targets.sort((a, b) => Number(b.isCaller) - Number(a.isCaller));

	return {
		backend: "herdr",
		createdAt: Date.now(),
		targets,
		skipped,
		notifyHerdr: options.notifyHerdr,
	};
}

async function waitForHcShellPrompt(
	paneId: string,
	piPid: number,
	shellPid: number,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (isPidAlive(piPid)) {
			await sleep(50);
			continue;
		}
		const term = await getHcTerminal(paneId);
		if (term && term.state === "live" && term.foreground?.pid === shellPid) {
			await sleep(50);
			return true;
		}
		await sleep(60);
	}
	return false;
}

async function waitForHcPiRelaunch(
	paneId: string,
	oldPiPid: number,
	shellPid: number,
	timeoutMs: number,
): Promise<"ready" | "exited_early" | "timeout"> {
	const deadline = Date.now() + timeoutMs;
	let sawForegroundChild = false;
	await sleep(120);

	while (Date.now() < deadline) {
		const term = await getHcTerminal(paneId);
		const fgPid = term?.foreground?.pid;
		if (term && fgPid !== undefined && fgPid !== shellPid) {
			sawForegroundChild = true;
			if (fgPid !== oldPiPid && isHcPiTerminal(term)) {
				const st = term.status?.state;
				if (st === "idle" || st === "done") {
					return "ready";
				}
			}
		} else if (sawForegroundChild && term && fgPid === shellPid) {
			return "exited_early";
		}
		await sleep(100);
	}
	return "timeout";
}

async function restartOneHcTarget(
	target: RefreshTarget,
): Promise<{ status: "restarted" | "skipped" | "failed"; reason?: string }> {
	let sessionValue = target.sessionValue;

	if (target.isCaller) {
		const gracefulDeadline = Date.now() + 1500;
		while (Date.now() < gracefulDeadline && isPidAlive(target.piPid)) {
			await sleep(40);
		}
		if (isPidAlive(target.piPid)) {
			try {
				process.kill(target.piPid, "SIGTERM");
			} catch {}
		}
	} else {
		const term = await getHcTerminal(target.paneId);
		if (!term || !isHcPiTerminal(term)) {
			return { status: "skipped", reason: "no longer running pi" };
		}
		if (term.status?.state !== "idle" && term.status?.state !== "done") {
			return { status: "skipped", reason: term.status?.state || "busy" };
		}
		const latestSession = resolveMainSession(
			term.labels?.[HC_SESSION_LABEL] || parseSessionArg(term.foreground?.argv),
		);
		if (latestSession) {
			sessionValue = latestSession;
		}
		if (!sessionValue) {
			return { status: "skipped", reason: "no saved session" };
		}
		if (term.foreground?.pid !== target.piPid) {
			return { status: "skipped", reason: "pid changed" };
		}
		if (await hasBusyChildren(target.piPid)) {
			return { status: "skipped", reason: "active subagents" };
		}

		try {
			process.kill(target.piPid, "SIGTERM");
		} catch (err: any) {
			if (err?.code !== "ESRCH") {
				return { status: "failed", reason: `SIGTERM failed: ${err?.message ?? String(err)}` };
			}
		}
	}

	const shellReady = await waitForHcShellPrompt(target.paneId, target.piPid, target.shellPid, 8000);
	if (!shellReady) {
		return { status: "failed", reason: "timed out waiting for shell prompt" };
	}

	const resumeCommand = sessionValue ? ` pi --session ${shellQuote(sessionValue)}` : " pi";
	for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt++) {
		try {
			await hcSend(target.paneId, resumeCommand);
		} catch (err: any) {
			return { status: "failed", reason: err?.message ?? String(err) };
		}

		const outcome = await waitForHcPiRelaunch(target.paneId, target.piPid, target.shellPid, 15000);
		if (outcome === "ready") {
			return { status: "restarted" };
		}
		if (outcome === "timeout") {
			return { status: "failed", reason: "pi did not become ready in terminal" };
		}
		if (attempt < MAX_LAUNCH_ATTEMPTS) {
			await sleep(300 * attempt);
		}
	}

	return { status: "failed", reason: "pi exited during startup" };
}

async function waitForShellPrompt(
	paneId: string,
	piPid: number,
	shellPid: number,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (isPidAlive(piPid)) {
			await sleep(50);
			continue;
		}
		const info = await getPaneProcessInfo(paneId);
		if (isAtShellPrompt(info, shellPid)) {
			await sleep(50);
			return true;
		}
		await sleep(60);
	}
	return false;
}

async function waitForPiRelaunch(
	paneId: string,
	oldPiPid: number,
	shellPid: number,
	timeoutMs: number,
): Promise<"ready" | "exited_early" | "timeout"> {
	const deadline = Date.now() + timeoutMs;
	let sawForegroundChild = false;
	await sleep(120);

	while (Date.now() < deadline) {
		const info = await getPaneProcessInfo(paneId);
		if (info && info.foreground_process_group_id !== undefined && info.foreground_process_group_id !== shellPid) {
			sawForegroundChild = true;
			const piProc = findPiProcess(info);
			if (piProc?.pid !== undefined && piProc.pid !== oldPiPid) {
				const livePane = await getLivePane(paneId);
				if (livePane?.agent === "pi" && livePane.agent_status === "idle") {
					return "ready";
				}
			}
		} else if (sawForegroundChild && isAtShellPrompt(info, shellPid)) {
			// Pi exited back to the shell during startup (e.g. a transient extension filesystem race).
			return "exited_early";
		}
		await sleep(100);
	}
	return "timeout";
}

async function restartOneTarget(
	target: RefreshTarget,
): Promise<{ status: "restarted" | "skipped" | "failed"; reason?: string }> {
	let sessionValue = target.sessionValue;

	if (target.isCaller) {
		const gracefulDeadline = Date.now() + 1500;
		while (Date.now() < gracefulDeadline && isPidAlive(target.piPid)) {
			await sleep(40);
		}
		if (isPidAlive(target.piPid)) {
			try {
				process.kill(target.piPid, "SIGTERM");
			} catch {}
		}
	} else {
		const livePane = await getLivePane(target.paneId);
		if (!livePane || livePane.agent !== "pi") {
			return { status: "skipped", reason: "no longer running pi" };
		}
		if (livePane.agent_status !== "idle" && livePane.agent_status !== "done") {
			return { status: "skipped", reason: livePane.agent_status || "busy" };
		}
		const latestSession = resolveMainSession(livePane.agent_session?.value);
		if (latestSession) {
			sessionValue = latestSession;
		}

		const procInfo = await getPaneProcessInfo(target.paneId);
		const livePi = procInfo ? findPiProcess(procInfo, target.piPid) : undefined;
		if (!livePi || livePi.pid !== target.piPid) {
			return { status: "skipped", reason: "pid changed" };
		}
		if (await hasBusyChildren(target.piPid)) {
			return { status: "skipped", reason: "active subagents" };
		}

		try {
			process.kill(target.piPid, "SIGTERM");
		} catch (err: any) {
			if (err?.code !== "ESRCH") {
				return { status: "failed", reason: `SIGTERM failed: ${err?.message ?? String(err)}` };
			}
		}
	}

	const shellReady = await waitForShellPrompt(target.paneId, target.piPid, target.shellPid, 8000);
	if (!shellReady) {
		return { status: "failed", reason: "timed out waiting for shell prompt" };
	}

	const resumeCommand = sessionValue ? ` pi --session ${shellQuote(sessionValue)}` : " pi";
	for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt++) {
		try {
			await herdr(["pane", "run", target.paneId, resumeCommand]);
		} catch (err: any) {
			return { status: "failed", reason: err?.message ?? String(err) };
		}

		const outcome = await waitForPiRelaunch(target.paneId, target.piPid, target.shellPid, 15000);
		if (outcome === "ready") {
			return { status: "restarted" };
		}
		if (outcome === "timeout") {
			return { status: "failed", reason: "pi did not become ready in pane" };
		}
		if (attempt < MAX_LAUNCH_ATTEMPTS) {
			await sleep(300 * attempt);
		}
	}

	return { status: "failed", reason: "pi exited during startup" };
}

function summarizeCounts(restartedCount: number, skipped: SkippedPane[], failed: SkippedPane[]): string {
	const parts = [`Restarted ${restartedCount} Pi session${restartedCount === 1 ? "" : "s"}`];
	if (skipped.length > 0) {
		parts.push(`skipped ${skipped.length} (${skipped.map((s) => `${s.paneId}:${s.reason}`).slice(0, 4).join(", ")})`);
	}
	if (failed.length > 0) {
		parts.push(`failed ${failed.length} (${failed.map((f) => `${f.paneId}:${f.reason}`).slice(0, 3).join(", ")})`);
	}
	return `${parts.join("; ")}.`;
}

async function notifyHerdrToast(title: string, body: string): Promise<void> {
	try {
		await herdr(["notification", "show", "--sound", "none", title, "--body", body]);
	} catch {}
}

async function executeRefreshPlan(plan: RefreshPlan): Promise<RefreshResult> {
	const restarted: string[] = [];
	const skipped: SkippedPane[] = [...plan.skipped];
	const failed: SkippedPane[] = [];
	const restartOne = plan.backend === "hc" ? restartOneHcTarget : restartOneTarget;

	const callerTargets = plan.targets.filter((target) => target.isCaller);
	const otherTargets = plan.targets.filter((target) => !target.isCaller);

	for (const caller of callerTargets) {
		const res = await restartOne(caller);
		if (res.status === "restarted") restarted.push(caller.paneId);
		else if (res.status === "skipped") skipped.push({ paneId: caller.paneId, reason: res.reason ?? "skipped" });
		else failed.push({ paneId: caller.paneId, reason: res.reason ?? "failed" });
	}

	await mapLimit(otherTargets, RESTART_CONCURRENCY, async (target, index) => {
		if (index > 0) {
			await sleep((index % RESTART_CONCURRENCY) * LAUNCH_STAGGER_MS + 100);
		}
		const res = await restartOne(target);
		if (res.status === "restarted") restarted.push(target.paneId);
		else if (res.status === "skipped") skipped.push({ paneId: target.paneId, reason: res.reason ?? "skipped" });
		else failed.push({ paneId: target.paneId, reason: res.reason ?? "failed" });
	});

	if (plan.notifyHerdr && plan.backend === "herdr") {
		await notifyHerdrToast("Pi refresh complete", summarizeCounts(restarted.length, skipped, failed));
	}

	return { restarted, skipped, failed };
}

function formatDryRunSummary(plan: RefreshPlan): string {
	const restartLabel = `${plan.targets.length} Pi pane${plan.targets.length === 1 ? "" : "s"} ready to restart`;
	if (plan.skipped.length === 0) {
		return `${restartLabel}; 0 skipped.`;
	}
	const reasons = plan.skipped.map((item) => `${item.paneId} (${item.reason})`).join(", ");
	return `${restartLabel}; skipping ${plan.skipped.length}: ${reasons}.`;
}

async function handleSlashRefresh(rawArgs: string, ctx: ExtensionCommandContext): Promise<void> {
	const backend = detectBackend();
	const callerPaneId = backend === "hc" ? process.env.HC_TERMINAL_ID : process.env.HERDR_PANE_ID;
	if (!backend || !callerPaneId) {
		ctx.ui.notify("/refresh requires running inside a Herdr terminal (herdr-core or Herdr TUI).", "error");
		return;
	}

	if (!ctx.isIdle()) {
		ctx.ui.notify("Wait for the active response or compaction to finish before running /refresh.", "warning");
		return;
	}

	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
	let currentOnly = false;
	let dryRun = false;
	const explicitPanes = new Set<string>();

	for (const token of tokens) {
		if (token === "current" || token === "--current") {
			currentOnly = true;
		} else if (token === "dry-run" || token === "--dry-run") {
			dryRun = true;
		} else if (/^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(token) || /^t[0-9a-z]+$/.test(token)) {
			explicitPanes.add(token);
		} else {
			ctx.ui.notify("Usage: /refresh [current | dry-run | <pane-id>...]", "warning");
			return;
		}
	}

	const lockOwner = activeLockOwner();
	if (!dryRun && lockOwner !== undefined) {
		ctx.ui.notify(`Another Pi refresh is already running (pid ${lockOwner}).`, "warning");
		return;
	}

	const callerSessionValue = ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId() ?? undefined;
	if (backend === "hc") {
		registerHcSessionLabel(ctx.sessionManager.getSessionFile());
	}
	if (currentOnly) {
		explicitPanes.add(callerPaneId);
	}

	let plan: RefreshPlan;
	try {
		plan = await buildRefreshPlan({
			backend,
			callerPaneId,
			callerPiPid: process.pid,
			callerSessionValue,
			onlyPaneIds: explicitPanes.size > 0 ? explicitPanes : undefined,
			notifyHerdr: true,
		});
	} catch (err: any) {
		ctx.ui.notify(`Failed to inspect Herdr panes: ${err?.message ?? String(err)}`, "error");
		return;
	}

	if (dryRun) {
		ctx.ui.notify(formatDryRunSummary(plan), "info");
		return;
	}

	if (plan.targets.length === 0) {
		ctx.ui.notify(`No idle Pi panes to restart (${plan.skipped.length} skipped).`, "warning");
		return;
	}

	fs.mkdirSync(RUNTIME_DIR, { recursive: true, mode: 0o700 });
	const planPath = path.join(RUNTIME_DIR, `plan-${process.pid}-${Date.now()}.json`);
	fs.writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });

	const worker = spawn(process.execPath, [SELF_PATH, "--worker", planPath], {
		detached: true,
		stdio: "ignore",
		env: process.env,
	});
	worker.unref();

	if (worker.pid) {
		writeLock(worker.pid);
	}

	const includesCaller = plan.targets.some((target) => target.isCaller);
	ctx.ui.notify(
		`Refreshing ${plan.targets.length} Pi session${plan.targets.length === 1 ? "" : "s"}${
			plan.skipped.length > 0 ? ` (${plan.skipped.length} busy/skipped)` : ""
		}...`,
		"info",
	);

	if (includesCaller) {
		ctx.shutdown();
	}
}

export default function herdrRefreshExtension(pi: ExtensionAPI) {
	if (!process.env.HC_TERMINAL_ID && (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID)) {
		return;
	}

	if (process.env.HC_TERMINAL_ID) {
		pi.on("session_start", (_event, ctx) => {
			// Headless subagents inherit HC_TERMINAL_ID and must not replace the main session's label.
			if (ctx?.mode !== "tui") return;
			registerHcSessionLabel(ctx?.sessionManager?.getSessionFile?.());
		});
	}

	pi.registerCommand("refresh", {
		description: "Restart idle Pi sessions in Herdr pointed at their current sessions (/refresh [current|dry-run])",
		getArgumentCompletions: (prefix) => {
			const trimmed = prefix.trim().toLowerCase();
			const options = ["current", "dry-run"].filter((opt) => opt.startsWith(trimmed));
			return options.length > 0 ? options.map((value) => ({ value, label: value })) : null;
		},
		handler: handleSlashRefresh,
	});
}

function isDirectExecution(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return fs.realpathSync(entry) === fs.realpathSync(SELF_PATH);
	} catch {
		return path.resolve(entry) === path.resolve(SELF_PATH);
	}
}

async function resolveFocusedPaneId(backend: Backend): Promise<string | undefined> {
	if (backend === "hc") {
		return process.env.HC_TERMINAL_ID;
	}
	if (process.env.HERDR_PLUGIN_CONTEXT_JSON) {
		try {
			const ctx = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON) as { focused_pane_id?: string };
			if (ctx.focused_pane_id) return ctx.focused_pane_id;
		} catch {}
	}
	if (process.env.HERDR_ACTIVE_PANE_ID) return process.env.HERDR_ACTIVE_PANE_ID;
	if (process.env.HERDR_PANE_ID) return process.env.HERDR_PANE_ID;
	try {
		const out = await herdr(["pane", "current"]);
		return JSON.parse(out)?.result?.pane?.pane_id as string | undefined;
	} catch {
		return undefined;
	}
}

async function runCli(): Promise<void> {
	const args = process.argv.slice(2);
	const workerIdx = args.indexOf("--worker");
	if (workerIdx !== -1) {
		const planPath = args[workerIdx + 1];
		if (!planPath) {
			process.exitCode = 2;
			return;
		}
		try {
			writeLock(process.pid);
			const plan = JSON.parse(fs.readFileSync(planPath, "utf8")) as RefreshPlan;
			try {
				fs.unlinkSync(planPath);
			} catch {}
			await executeRefreshPlan(plan);
		} finally {
			cleanupRuntimeFiles(planPath);
		}
		return;
	}

	const backend = detectBackend();
	if (!backend) {
		console.error("Error: pi-herdr-refresh must be run inside a Herdr session (herdr-core or Herdr TUI).");
		process.exitCode = 1;
		return;
	}

	let dryRun = false;
	let focusedOnly = false;
	let forceNotify = Boolean(process.env.HERDR_PLUGIN_ACTION_ID);
	const onlyPanes = new Set<string>();

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--dry-run" || arg === "dry-run") {
			dryRun = true;
		} else if (arg === "--focused" || arg === "focused" || arg === "--current" || arg === "current") {
			focusedOnly = true;
		} else if (arg === "--notify") {
			forceNotify = true;
		} else if (arg === "--pane") {
			const pane = args[++i];
			if (!pane) {
				console.error("Usage: pi-herdr-refresh [--dry-run] [--focused] [--pane <pane-id>...]");
				process.exitCode = 2;
				return;
			}
			onlyPanes.add(pane);
		} else if (arg === "--help" || arg === "-h") {
			console.log("Usage: pi-herdr-refresh [--dry-run] [--focused] [--pane <pane-id>...]");
			return;
		} else {
			console.error(`Unknown argument: ${arg}`);
			process.exitCode = 2;
			return;
		}
	}

	if (focusedOnly) {
		const focusedPane = await resolveFocusedPaneId(backend);
		if (!focusedPane) {
			console.error("Could not determine focused Herdr pane.");
			process.exitCode = 1;
			return;
		}
		onlyPanes.add(focusedPane);
	}

	const lockOwner = activeLockOwner();
	if (!dryRun && lockOwner !== undefined) {
		console.error(`Another Pi refresh is already running (pid ${lockOwner}).`);
		process.exitCode = 1;
		return;
	}

	const plan = await buildRefreshPlan({
		backend,
		onlyPaneIds: onlyPanes.size > 0 ? onlyPanes : undefined,
		notifyHerdr: !dryRun || forceNotify,
	});

	if (dryRun) {
		const summary = formatDryRunSummary(plan);
		console.log(summary);
		if (forceNotify && backend === "herdr") {
			await notifyHerdrToast("Pi refresh preview", summary);
		}
		return;
	}

	if (plan.targets.length === 0) {
		const msg = `No idle Pi panes to restart (${plan.skipped.length} skipped).`;
		console.log(msg);
		if (forceNotify && backend === "herdr") {
			await notifyHerdrToast("Pi refresh skipped", msg);
		}
		return;
	}

	try {
		writeLock(process.pid);
		const result = await executeRefreshPlan(plan);
		console.log(summarizeCounts(result.restarted.length, result.skipped, result.failed));
		if (result.failed.length > 0) {
			process.exitCode = 1;
		}
	} finally {
		cleanupRuntimeFiles();
	}
}

if (isDirectExecution()) {
	runCli().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	});
}

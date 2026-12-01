#!/usr/bin/env bun
// Verifies that a background task's parent is told when the task finishes.
//
// It runs a real OpenCode server in `.temp/lab` with its own task file, drives
// it through the public client API, and checks the parent conversation for the
// notice. Every case is deliberately tiny: the agents only answer one word, so a
// failure is about the plugin and not about the work.
//
//   bun scripts/verify-notifications.mjs            # all cases
//   bun scripts/verify-notifications.mjs smoke      # one case
//   bun scripts/verify-notifications.mjs --keep     # leave the trace and log
//
// Cases:
//   smoke  a first turn reports, and a resumed turn reports again
//   wipe   deleting one parent's session must not silence another parent's
//          running child (it used to interrupt it and drop every task)
//   steer  a message to a finished task starts a new turn
//   reload a rebuild replaces the plugin mid-run; a child that was already
//          running must still report when it finishes (this case rebuilds dist)
//   rename a resume that carries a description and prefix retitles the session
//
// The agent files and the task records land in `.temp/lab`, which is ignored by
// git; the run leaves `trace.jsonl` there so a failure can be read after the
// fact.

import { execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OpenCode } from "@opencode/client";

const ROOT = path.resolve(import.meta.dir, "..");
const LAB = path.join(ROOT, ".temp", "lab");
const TRACE = path.join(LAB, "trace.jsonl");
const SERVER_LOG = path.join(LAB, "server.log");
const STORAGE = path.join(LAB, "storage");

const MODEL = "opencode-go/deepseek-v4.1-flash";
const PORT = Number(process.env.LAB_PORT ?? 4778);

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const requested = args.filter((a) => !a.startsWith("--"));
const cases = requested.length > 0 ? requested : ["smoke", "wipe", "steer", "reload", "rename"];

// ---------------------------------------------------------------------------
// Lab setup

const AGENTS = {
	labdriver: `---
description: Lab driver. Calls one bgagent tool per instruction so a test can observe the plugin.
mode: all
model: ${MODEL}
---

You are a test driver for a background-agent plugin. Do exactly what the message says with the smallest possible turn.

- If the message starts with \`LAUNCH\`, call \`bgagent_task\` once with the arguments given, then reply with the single word \`LAUNCHED\`.
- If the message starts with \`RESUME\`, call \`bgagent_task\` once with \`resume\` set to the id given and \`prompt\` set to the text after \`prompt=\`. When the message also carries \`description=\` or \`prefix=\`, pass those too, exactly as written. Then reply \`RESUMED\`.
- If the message starts with \`STEER\`, call \`bgagent_steer\` once, then reply \`STEERED\`.
- Otherwise reply with the single word \`OK\`.

Never call more than one tool. Never add explanation. Never retry a failed tool call: reply with \`ERROR: \` and the tool's message.
`,
	labchild: `---
description: Lab child. Ends its turn immediately so the completion path can be observed.
mode: all
model: ${MODEL}
---

You are a lab child agent. Reply with exactly one word and nothing else: PONG.
Do not call any tool. Do not explain. Do not ask questions.
`,
	labworker: `---
description: Lab worker. Follows one literal instruction so a test can hold a turn open.
mode: all
model: ${MODEL}
---

Do exactly what the prompt says, using tools when it names one. If it names a shell command, run that exact command with the shell tool and wait for it to finish. Then reply with the single word DONE.
`,
};

function prepareLab() {
	// Clean the parts this script owns, not the directory: on Windows the lab
	// directory can still be held by a server process that was just stopped.
	for (const target of [STORAGE]) rmSync(target, { recursive: true, force: true });
	for (const target of [TRACE, SERVER_LOG]) rmSync(target, { force: true });
	const agentDir = path.join(LAB, ".opencode", "agent");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(STORAGE, { recursive: true });
	for (const [name, body] of Object.entries(AGENTS)) {
		writeFileSync(path.join(agentDir, `${name}.md`), body, "utf8");
	}
}

async function startServer() {
	const out = [];
	const proc = spawn("opencode", ["serve", "--port", String(PORT), "--print-logs"], {
		cwd: LAB,
		env: {
			...process.env,
			BGAGENT_TRACE: TRACE,
			BGAGENT_STORAGE_DIR: STORAGE,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	proc.stdout.on("data", (d) => out.push(String(d)));
	proc.stderr.on("data", (d) => out.push(String(d)));

	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		const text = out.join("");
		const pw = /server password (\S+)/.exec(text);
		if (pw) {
			writeFileSync(SERVER_LOG, text, "utf8");
			return { proc, password: pw[1] };
		}
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error(`server did not start:\n${out.join("")}`);
}

function stopServer(proc) {
	try {
		execSync(`taskkill /F /T /PID ${proc.pid}`, { stdio: "ignore" });
	} catch {
		proc.kill();
	}
}

// ---------------------------------------------------------------------------
// Case helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let client;
let T0 = Date.now();
const stamp = () => `${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s`;

function log(line) {
	console.log(`${stamp()} ${line}`);
}

function record(pass, label, detail) {
	results.push({ pass, label });
	log(`${pass ? "PASS" : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
}

const messages = async (sid) => {
	const out = await client.session.context({ sessionID: sid });
	return out.data ?? out;
};

async function waitFor(fn, { timeout = 180_000, label = "condition", every = 400 } = {}) {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const value = await fn();
		if (value) return value;
		await sleep(every);
	}
	log(`timeout waiting for ${label}`);
	return null;
}

const isNotice = (m) =>
	m.type === "user" &&
	typeof m.text === "string" &&
	(/^Task ID: /.test(m.text) || /^Status: /.test(m.text) || /no terminal outcome/.test(m.text));

const notices = async (sid) => (await messages(sid)).filter(isNotice);
const count = async (sid) => (await messages(sid)).length;
const tasks = () => (existsSync(path.join(STORAGE, "tasks.json")) ? JSON.parse(readFileSync(path.join(STORAGE, "tasks.json"), "utf8")) : {});

function traceLineCount() {
	return existsSync(TRACE) ? readFileSync(TRACE, "utf8").split("\n").filter(Boolean).length : 0;
}

function traceSince(mark) {
	if (!existsSync(TRACE)) return [];
	return readFileSync(TRACE, "utf8")
		.split("\n")
		.filter(Boolean)
		.slice(mark)
		.map((line) => {
			try {
				return JSON.parse(line);
			} catch {
				return null;
			}
		})
		.filter(Boolean);
}

const waitIdleAfter = (sid, minLength, label, timeout = 180_000) =>
	waitFor(
		async () => {
			const list = await messages(sid);
			const last = list[list.length - 1];
			return list.length > minLength && last && last.type === "idle" ? last : null;
		},
		{ label, timeout }
	);

async function newParent(name) {
	const session = await client.session.create({
		title: `lab-${name}-${Date.now()}`,
		agent: "labdriver",
		location: { directory: LAB },
	});
	return session.id;
}

async function launch(parentID, { agent = "labchild", description, prompt }) {
	const before = await count(parentID);
	await client.session.prompt({
		sessionID: parentID,
		text: `LAUNCH agent=${agent} description=${description} prompt=${prompt}`,
	});
	await waitIdleAfter(parentID, before, "launch turn");
	return waitFor(
		() => {
			const hit = Object.entries(tasks()).find(([, v]) => v.description === description);
			return hit ?? null;
		},
		{ label: `task ${description}`, timeout: 30_000 }
	);
}

async function expectNotice(parentID, label, before = 0) {
	const got = await waitFor(
		async () => {
			const list = await notices(parentID);
			return list.length > before ? list[list.length - 1] : null;
		},
		{ label, timeout: 40_000 }
	);
	record(Boolean(got), label, got?.text.replace(/\s+/g, " ").slice(0, 110));
	return got;
}

// ---------------------------------------------------------------------------
// Cases

async function caseSmoke() {
	log("case smoke: first turn must report, resumed turn must report again");
	const parent = await newParent("smoke");
	const tag = Date.now().toString(36).slice(-5);
	const launched = await launch(parent, { description: `L${tag}`, prompt: "Reply PONG" });
	if (!launched) {
		record(false, "smoke: task recorded");
		return { parent, child: null };
	}
	const [child] = launched;
	await waitIdleAfter(child, 0, "child idle");
	await expectNotice(parent, "smoke: notice after the first turn", 0);

	const before = (await notices(parent)).length;
	const mark = await count(parent);
	await client.session.prompt({ sessionID: parent, text: `RESUME ${child} prompt=Reply PONG again` });
	await waitIdleAfter(parent, mark, "resume turn");
	await waitIdleAfter(child, 2, "child idle after resume");
	await expectNotice(parent, "smoke: notice after the resume", before);
	return { parent, child };
}

async function caseWipe() {
	log("case wipe: another parent's deletion must not silence a running child");
	const tag = Date.now().toString(36).slice(-5);
	const keeper = await newParent("wipe-a");
	const slow = await launch(keeper, {
		agent: "labworker",
		description: `SLOW${tag}`,
		prompt: "Run this exact shell command: Start-Sleep -Seconds 45 . Then reply DONE.",
	});
	if (!slow) {
		record(false, "wipe: slow task recorded");
		return;
	}
	await waitFor(async () => (await messages(slow[0])).some((m) => m.type === "assistant"), {
		label: "running child started",
		timeout: 90_000,
	});

	const doomed = await newParent("wipe-b");
	const other = await launch(doomed, { description: `OTHER${tag}`, prompt: "Reply PONG" });
	if (!other) {
		record(false, "wipe: second parent's task recorded");
		return;
	}

	log(`deleting the second parent ${doomed}`);
	await client.session.remove({ sessionID: doomed });

	await waitIdleAfter(slow[0], 0, "running child idle", 240_000);
	await expectNotice(keeper, "wipe: notice after another parent was deleted", 0);
	const record2 = tasks()[slow[0]];
	record(
		record2?.status === "completed",
		"wipe: running child reached a terminal status",
		`status=${record2?.status}`
	);
}

async function caseSteer() {
	log("case steer: a message to a finished task starts a new turn");
	const tag = Date.now().toString(36).slice(-5);
	const parent = await newParent("steer");
	const launched = await launch(parent, { description: `S${tag}`, prompt: "Reply PONG" });
	if (!launched) {
		record(false, "steer: a finished task to steer");
		return;
	}
	const [child] = launched;
	await waitIdleAfter(child, 0, "child idle before steer");
	// The task is finished now: this is the case that used to be refused.
	const mark = await count(parent);
	const before = (await notices(parent)).length;
	await client.session.prompt({ sessionID: parent, text: `STEER ${child} say hello` });
	await waitIdleAfter(parent, mark, "steer turn");

	// The driver reaches the tool through code mode, so the result arrives as the
	// text of an `execute` tool part. Read this turn only, and assert on what the
	// tool answered rather than on the driver's prose.
	const list = await messages(parent);
	const turnTools = list
		.slice(mark)
		.filter((m) => m.type === "assistant")
		.flatMap((m) => m.content ?? [])
		.filter((part) => part.type === "tool")
		.map((part) => JSON.stringify(part.state ?? {}))
		.join("\n");
	record(
		turnTools.includes("Steering message sent") && !turnTools.includes("cannot be steered"),
		"steer: the tool accepted a finished task",
		turnTools.slice(0, 120)
	);

	await expectNotice(parent, "steer: notice after the steered turn", before);
}

async function caseReload() {
	log("case reload: a rebuild mid-run must not lose a child that was already running");
	const tag = Date.now().toString(36).slice(-5);
	const parent = await newParent("reload");
	const launched = await launch(parent, {
		agent: "labworker",
		description: `HOT${tag}`,
		prompt: "Run this exact shell command: Start-Sleep -Seconds 40 . Then reply DONE.",
	});
	if (!launched) {
		record(false, "reload: task recorded");
		return;
	}
	const [child] = launched;
	await waitFor(async () => (await messages(child)).some((m) => m.type === "assistant"), {
		label: "running child started",
		timeout: 90_000,
	});

	const traceMark = traceLineCount();
	// Rebuild the artifact the running instance loads. This is what a developer
	// does between changes, and it replaces the plugin in a live process.
	execSync("bun run build", { cwd: ROOT, stdio: "ignore" });
	log("dist rebuilt");
	await sleep(4000);

	// Whether a running instance sets the plugin up again after a change is the
	// host's behaviour, not this plugin's contract: observed once (4s after a
	// build) and not observed once. Record it as a fact and assert only what the
	// plugin owes — that a child which was already running still reports.
	const reloaded = traceSince(traceMark).some((e) => e.ev === "plugin.setup");
	log(`reload observed after rebuild: ${reloaded ? "yes" : "no"}`);

	const before = (await notices(parent)).length;
	await waitIdleAfter(child, 0, "child idle after rebuild", 240_000);
	await expectNotice(parent, "reload: notice after the rebuild", before);
}

async function caseRename() {
	log("case rename: a resume that names new work retitles the session");
	const tag = Date.now().toString(36).slice(-5);
	const parent = await newParent("rename");
	const launched = await launch(parent, { description: `R${tag}`, prompt: "Reply PONG" });
	if (!launched) {
		record(false, "rename: task recorded");
		return;
	}
	const [child] = launched;
	await waitIdleAfter(child, 0, "child idle before rename");

	const mark = await count(parent);
	await client.session.prompt({
		sessionID: parent,
		text: `RESUME ${child} description=N${tag} prefix=🎤 prompt=Reply PONG`,
	});
	await waitIdleAfter(parent, mark, "rename turn");

	const renamed = await waitFor(() => tasks()[child]?.description === `N${tag}`, {
		label: "task description updated",
		timeout: 20_000,
	});
	record(Boolean(renamed), "rename: the task record carries the new description", `description=${tasks()[child]?.description}`);

	const session = await client.session.get({ sessionID: child });
	const title = session?.title ?? "";
	record(title === `🎤N${tag}`, "rename: the session title is prefix + new description", `title=${title}`);
}

// ---------------------------------------------------------------------------
// Run

prepareLab();
const { proc, password } = await startServer();
client = OpenCode.make({
	baseUrl: `http://127.0.0.1:${PORT}`,
	headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
});
log(`lab server on ${PORT}, trace at ${TRACE}`);

let smokeResult = null;
try {
	for (const name of cases) {
		T0 = Date.now();
		if (name === "smoke") smokeResult = await caseSmoke();
		else if (name === "wipe") await caseWipe();
		else if (name === "steer") await caseSteer();
		else if (name === "reload") await caseReload();
		else if (name === "rename") await caseRename();
		else throw new Error(`unknown case ${name}`);
	}
} finally {
	stopServer(proc);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (!keep) {
	// Keep the trace on failure: it is the evidence.
	if (failed.length === 0) rmSync(path.join(LAB, "storage"), { recursive: true, force: true });
} else {
	console.log(`kept: ${LAB}`);
}
process.exit(failed.length === 0 ? 0 : 1);

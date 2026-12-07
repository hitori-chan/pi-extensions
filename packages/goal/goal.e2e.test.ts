// /goal in real pi processes, with a scripted model playing both the agent and the evaluator.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { lastText, type Reply, type Stub, startStub } from "../../test/stub.ts";

const exec = promisify(execFile);
const met = (reason: string): Reply => ({ text: JSON.stringify({ verdict: "met", reason }) });
const notMet = (reason: string): Reply => ({ text: JSON.stringify({ verdict: "not_met", reason }) });

describe("goal with pi", () => {
	let stub: Stub;
	let agentReplies: Reply[] = [];
	let judgeReplies: Reply[] = [];
	let agentRequests: any[] = [];
	let judgeRequests: any[] = [];
	const cwd = mkdtempSync(join(tmpdir(), "goal-e2e-"));

	before(async () => {
		stub = await startStub(async (messages, body) => {
			const last = messages.at(-1);
			if (last?.role === "user" && lastText([last]).startsWith("[Goal evaluation]")) {
				judgeRequests.push(body);
				return judgeReplies.shift() ?? met("default");
			}
			agentRequests.push(body);
			return agentReplies.shift() ?? { text: "Nothing more to do." };
		});
	});
	after(async () => {
		await stub.close();
		rmSync(cwd, { recursive: true, force: true });
	});
	beforeEach(() => {
		agentRequests = [];
		judgeRequests = [];
	});

	/** `pi -p '/goal …'`; the outcome is on stderr. Stdin closed: pi -p reads piped stdin as prompt text. */
	async function goal(condition: string, session = ["--no-session"]): Promise<string> {
		const p = exec("pi", ["-p", ...session, `/goal ${condition}`], { cwd, env: stub.env, timeout: 60_000, encoding: "utf8" });
		p.child.stdin?.end();
		const { stderr } = await p;
		return stderr;
	}

	/** The agent request each evaluator request followed. */
	const agentBefore = (judge: any) => agentRequests.filter((a) => a.messages.length < judge.messages.length).at(-1);

	it("keeps working until the evaluator says met; the evaluator repeats the agent's request", async () => {
		agentReplies = [
			{ tool: "bash", args: { command: "echo step one" } },
			{ text: "Step one is done." },
			{ tool: "bash", args: { command: "echo step two" } },
			{ text: "Step two is done." },
		];
		judgeReplies = [notMet("Step two has not run."), met("Both steps ran.")];
		const out = await goal("both steps ran, shown in tool results");
		assert.match(out, /^✓ Goal achieved after 2 evaluations, \d+s: Both steps ran\.$/m);
		assert.equal(judgeRequests.length, 2);
		assert.equal(agentRequests.length, 4); // the "not met" verdict sent the agent back to work
		assert.match(JSON.stringify(agentRequests[2].messages.at(-1)), /Step two has not run/);
		for (const judge of judgeRequests) {
			const agent = agentBefore(judge);
			// The prompt cache serves the evaluator only if its request starts with the agent's, byte for byte.
			assert.deepEqual(judge.messages.slice(0, agent.messages.length), agent.messages);
			assert.deepEqual(judge.tools, agent.tools);
			assert.equal(judge.tool_choice, agent.tool_choice);
			assert.equal(judge.max_tokens, agent.max_tokens);
			assert.equal(judge.messages.length, agent.messages.length + 2); // + the agent's last reply + the judge prompt
		}
	});

	it("retries an evaluator reply that calls a tool, with tools off", async () => {
		agentReplies = [{ tool: "bash", args: { command: "echo work" } }, { text: "Done." }];
		judgeReplies = [{ tool: "bash", args: { command: "ls" } }, met("The work ran.")];
		const out = await goal("the work ran");
		assert.match(out, /^✓ Goal achieved after 1 evaluation, \d+s: The work ran\.$/m);
		assert.equal(judgeRequests.length, 2);
		assert.equal(judgeRequests[0].tool_choice, undefined);
		assert.equal(judgeRequests[1].tool_choice, "none");
	});

	it("judges once while a background task runs, then again after its report", async () => {
		agentReplies = [
			{ tool: "bash", args: { command: "sleep 2; echo ready", run_in_background: true } },
			{ text: "The task is running." },
			{ text: "The report says ready." }, // woken by the task's report
		];
		judgeReplies = [notMet("The task has not finished."), met("The report shows ready.")];
		const out = await goal("the background task printed ready");
		assert.match(out, /^✓ Goal achieved after 2 evaluations, \d+s: The report shows ready\.$/m);
		assert.equal(judgeRequests.length, 2);
		// The first verdict, while the task ran, started no turn: the report did.
		const woken = agentRequests[2].messages.at(-1);
		assert.match(JSON.stringify(woken), /Background task \w{6} exited with code 0/);
		assert.match(JSON.stringify(agentRequests[2].messages), /The task has not finished/);
	});

	it("adds the evaluator's requests to the session's usage", async () => {
		agentReplies = [{ tool: "bash", args: { command: "echo work" } }, { text: "Done." }];
		judgeReplies = [{ tool: "bash", args: { command: "ls" } }, met("The work ran.")];
		const dir = mkdtempSync(join(cwd, "sessions-"));
		await goal("the work ran", ["--session-dir", dir]);
		const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".jsonl"));
		assert.equal(files.length, 1);
		const entries = readFileSync(join(dir, files[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		const usage = entries.filter((e) => e.type === "usage");
		assert.deepEqual(
			usage.map((e) => [e.kind, e.provider, e.model, e.note, e.usage.input, e.usage.output]),
			[["goal", "stub", "echo", "evaluator", 100, 10], ["goal", "stub", "echo", "evaluator", 100, 10]],
		);
	});

	it("holds the goal when the agent keeps answering without tools", async () => {
		agentReplies = Array.from({ length: 10 }, (_, i) => ({ text: `Thinking about it, part ${i + 1}.` }));
		judgeReplies = Array.from({ length: 10 }, () => notMet("No tool output yet."));
		const out = await goal("a file exists");
		assert.match(out, /^◎ Goal held after 3 evaluations, \d+s: 3 turns in a row without tool use$/m);
		assert.equal(judgeRequests.length, 3);
		assert.equal(agentRequests.length, 3);
	});
});

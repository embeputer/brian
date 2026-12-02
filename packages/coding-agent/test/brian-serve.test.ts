import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runServe, runSleep, runWake } from "../src/cli/serve-command.ts";
import { MessagingStore } from "../src/core/messaging/gateway.ts";
import { loadServeConfig, startLoops, startServer } from "../src/core/serve.ts";
import { ServeFolderBridge } from "../src/core/serve-bridge.ts";
import {
	buildServicePlan,
	type CommandRunner,
	installService,
	removeService,
	serviceState,
} from "../src/core/service.ts";
import type { RoutineExecutor } from "../src/extensions/brian/routine-runner.ts";
import { RoutineStore } from "../src/extensions/brian/routines.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "brian-serve-"));
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

const command = ["/usr/bin/node", "/opt/brian/cli.js", "serve"];

function fakeRunner(codes: Record<string, number> = {}) {
	const calls: string[] = [];
	const run: CommandRunner = (cmd) => {
		const line = cmd.join(" ");
		calls.push(line);
		return { code: codes[line] ?? 0, output: "" };
	};
	return { run, calls };
}

describe("service plan", () => {
	it("writes a launchd agent that keeps brian serve alive", () => {
		const plan = buildServicePlan({
			platform: "darwin",
			home: root,
			uid: 501,
			command,
			logFile: "/l/serve.log",
			env: { PATH: "/usr/bin" },
		});
		expect(plan?.file).toBe(join(root, "Library/LaunchAgents/dev.brian.agent.plist"));
		expect(plan?.content).toContain("<string>/opt/brian/cli.js</string>");
		expect(plan?.content).toContain("<key>KeepAlive</key><true/>");
		expect(plan?.start.at(-1)).toEqual(["launchctl", "bootstrap", "gui/501", plan?.file]);
	});

	it("writes a systemd user unit and quotes arguments", () => {
		const plan = buildServicePlan({
			platform: "linux",
			home: root,
			command: [...command, "--host", "my host"],
			logFile: "/l/serve.log",
			env: { PATH: "/usr/bin" },
		});
		expect(plan?.content).toContain('ExecStart="/usr/bin/node" "/opt/brian/cli.js" "serve" "--host" "my host"');
		expect(plan?.content).toContain('Environment="PATH=/usr/bin"');
		expect(plan?.content).toContain("WantedBy=default.target");
		expect(plan?.stop).toEqual([["systemctl", "--user", "disable", "--now", "brian.service"]]);
	});

	it("is unsupported on other platforms", () => {
		expect(buildServicePlan({ platform: "win32", home: root, command })).toBeUndefined();
	});

	it("installs, reports, and removes the service", () => {
		const plan = buildServicePlan({
			platform: "darwin",
			home: root,
			uid: 501,
			command,
			logFile: join(root, "logs/serve.log"),
			env: {},
		});
		if (!plan) throw new Error("no plan");
		const { run, calls } = fakeRunner({ "launchctl bootout gui/501/dev.brian.agent": 3 });
		expect(serviceState(plan, run)).toBe("not installed");
		installService(plan, run);
		expect(readFileSync(plan.file, "utf8")).toBe(plan.content);
		expect(serviceState(plan, run)).toBe("running");
		expect(removeService(plan, run)).toBe(true);
		expect(existsSync(plan.file)).toBe(false);
		expect(removeService(plan, run)).toBe(false);
		expect(calls).toContain(`launchctl bootstrap gui/501 ${plan.file}`);
	});

	it("fails install when the service manager refuses", () => {
		const plan = buildServicePlan({
			platform: "linux",
			home: root,
			command,
			logFile: join(root, "serve.log"),
			env: {},
		});
		if (!plan) throw new Error("no plan");
		const { run } = fakeRunner({ "systemctl --user daemon-reload": 1 });
		expect(() => installService(plan, run)).toThrow(/daemon-reload failed/);
	});
});

describe("serve config", () => {
	it("creates a token once, binds to 0.0.0.0 by default, and keeps the file private", () => {
		const file = join(root, "serve.json");
		const first = loadServeConfig(file);
		expect(first.host).toBe("0.0.0.0");
		expect(first.token.length).toBeGreaterThan(20);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(loadServeConfig(file).token).toBe(first.token);
	});

	it("persists an initial host/port override instead of saving 0.0.0.0 first", () => {
		const file = join(root, "serve-loopback.json");
		const first = loadServeConfig(file, { host: "127.0.0.1", port: 8444 });
		expect(first.host).toBe("127.0.0.1");
		expect(first.port).toBe(8444);
		expect(loadServeConfig(file).host).toBe("127.0.0.1");
		expect(loadServeConfig(file).port).toBe(8444);
	});
});

describe("local API", () => {
	it("leaves health open and requires the token for everything else", async () => {
		const prompt = vi.fn(async (text: string) => `echo: ${text}`);
		const { server, url } = await startServer(
			{ host: "127.0.0.1", port: 0, token: "secret-token" },
			{ status: () => ({ ok: 1 }), prompt },
		);
		try {
			expect(await (await fetch(`${url}/v1/health`)).json()).toMatchObject({ ok: true, name: "brian" });
			expect((await fetch(`${url}/v1/status`)).status).toBe(401);
			expect((await fetch(`${url}/v1/status`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
			const auth = { authorization: "Bearer secret-token" };
			expect(await (await fetch(`${url}/v1/status`, { headers: auth })).json()).toEqual({ ok: 1 });
			const res = await fetch(`${url}/v1/prompt`, {
				method: "POST",
				headers: auth,
				body: JSON.stringify({ prompt: "hi" }),
			});
			expect(await res.json()).toEqual({ text: "echo: hi" });
			expect((await fetch(`${url}/v1/prompt`, { method: "POST", headers: auth, body: "{}" })).status).toBe(400);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("runs allowlisted CLI subcommands over POST /v1/cli and rejects others", async () => {
		const cli = vi.fn(async (args: string[]) => ({ status: 0, stdout: JSON.stringify(args), stderr: "" }));
		const { server, url } = await startServer(
			{ host: "127.0.0.1", port: 0, token: "secret-token" },
			{ status: () => ({ ok: 1 }), prompt: async () => "", cli },
		);
		try {
			const auth = { authorization: "Bearer secret-token" };
			expect(
				(await fetch(`${url}/v1/cli`, { method: "POST", body: JSON.stringify({ args: ["status"] }) })).status,
			).toBe(401);
			const okRes = await fetch(`${url}/v1/cli`, {
				method: "POST",
				headers: auth,
				body: JSON.stringify({ args: ["memory", "list", "--json"] }),
			});
			expect(okRes.status).toBe(200);
			expect(await okRes.json()).toEqual({ status: 0, stdout: '["memory","list","--json"]', stderr: "" });
			expect(
				(
					await fetch(`${url}/v1/cli`, {
						method: "POST",
						headers: auth,
						body: JSON.stringify({ args: ["eval", "bad"] }),
					})
				).status,
			).toBe(400);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("bridges JSON-RPC commands and SSE events over /v1/rpc/*", async () => {
		const commands: string[] = [];
		const clients: ServerResponse[] = [];
		const rpc = {
			subscribe(res: ServerResponse) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(": connected\n\n");
				clients.push(res);
			},
			sendCommand(line: string) {
				commands.push(line);
				for (const c of clients) c.write(`data: {"type":"response","echo":${line}}\n\n`);
			},
		};
		const { server, url } = await startServer(
			{ host: "127.0.0.1", port: 0, token: "secret-token" },
			{ status: () => ({ ok: 1 }), prompt: async () => "", rpc },
		);
		try {
			const auth = { authorization: "Bearer secret-token" };
			expect((await fetch(`${url}/v1/rpc/events`)).status).toBe(401);
			const sseRes = await fetch(`${url}/v1/rpc/events`, { headers: auth });
			expect(sseRes.status).toBe(200);
			const reader = sseRes.body?.getReader();
			expect(reader).toBeDefined();
			await reader?.read(); // initial : connected
			const cmdRes = await fetch(`${url}/v1/rpc/command`, {
				method: "POST",
				headers: auth,
				body: JSON.stringify({ id: "1", type: "get_state" }),
			});
			expect(cmdRes.status).toBe(200);
			expect(commands).toEqual(['{"id":"1","type":"get_state"}']);
			const chunk = await reader?.read();
			const text = new TextDecoder().decode(chunk?.value);
			expect(text).toContain('data: {"type":"response","echo":{"id":"1","type":"get_state"}}');
			await reader?.cancel();
		} finally {
			for (const c of clients) c.end();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

describe("loops", () => {
	it("runs immediately, repeats, and reports errors without stopping", async () => {
		vi.useFakeTimers();
		const errors: string[] = [];
		let n = 0;
		const stop = startLoops(
			[
				{
					name: "x",
					intervalMs: 1000,
					async tick() {
						n++;
						if (n === 2) throw new Error("boom");
					},
				},
			],
			(name, e) => errors.push(`${name}: ${(e as Error).message}`),
		);
		await vi.advanceTimersByTimeAsync(2500);
		stop();
		await vi.advanceTimersByTimeAsync(5000);
		vi.useRealTimers();
		expect(n).toBe(3);
		expect(errors).toEqual(["x: boom"]);
	});
	it("bridges interactive auth provider listing, login start, poll, answer, and cancel over /v1/auth/*", async () => {
		const answers: string[] = [];
		const auth = {
			async listProviders() {
				return [{ id: "xai", name: "xAI", connected: false, methods: ["oauth" as const, "api_key" as const] }];
			},
			async start(provider: string, method?: "oauth" | "api_key") {
				return {
					id: "sess-1",
					provider,
					method: method ?? ("oauth" as const),
					status: "running" as const,
					events: [
						{ type: "device_code" as const, userCode: "ABCD-1234", verificationUri: "https://x.ai/device" },
					],
					pendingPrompt: { type: "secret" as const, message: "Paste key" },
				};
			},
			status(id: string) {
				if (id !== "sess-1") return null;
				return {
					id,
					provider: "xai",
					method: "oauth" as const,
					status: answers.length > 0 ? ("done" as const) : ("running" as const),
					events: [],
					pendingPrompt: null,
				};
			},
			async answer(id: string, value: string) {
				if (id !== "sess-1") return null;
				answers.push(value);
				return {
					id,
					provider: "xai",
					method: "oauth" as const,
					status: "done" as const,
					events: [],
					pendingPrompt: null,
					defaultModel: "xai/grok-4",
				};
			},
			cancel(id: string) {
				return id === "sess-1";
			},
		};
		const { server, url } = await startServer(
			{ host: "127.0.0.1", port: 0, token: "s" },
			{ status: () => ({}), prompt: async () => "", auth },
		);
		try {
			const listRes = await fetch(`${url}/v1/auth/providers`, { headers: { authorization: "Bearer s" } });
			expect(listRes.status).toBe(200);
			expect(await listRes.json()).toEqual({
				providers: [{ id: "xai", name: "xAI", connected: false, methods: ["oauth", "api_key"] }],
			});

			const startRes = await fetch(`${url}/v1/auth/login/start`, {
				method: "POST",
				headers: { authorization: "Bearer s", "content-type": "application/json" },
				body: JSON.stringify({ provider: "xai", method: "oauth" }),
			});
			expect(startRes.status).toBe(200);
			const started = (await startRes.json()) as { id: string; events: Array<{ userCode?: string }> };
			expect(started.id).toBe("sess-1");
			expect(started.events[0]?.userCode).toBe("ABCD-1234");

			const ansRes = await fetch(`${url}/v1/auth/login/sess-1/answer`, {
				method: "POST",
				headers: { authorization: "Bearer s", "content-type": "application/json" },
				body: JSON.stringify({ value: "my-secret" }),
			});
			expect(ansRes.status).toBe(200);
			expect(await ansRes.json()).toMatchObject({ status: "done", defaultModel: "xai/grok-4" });
			expect(answers).toEqual(["my-secret"]);

			const statusRes = await fetch(`${url}/v1/auth/login/sess-1`, { headers: { authorization: "Bearer s" } });
			expect(statusRes.status).toBe(200);
			expect(await statusRes.json()).toMatchObject({ status: "done" });

			const cancelRes = await fetch(`${url}/v1/auth/login/sess-1/cancel`, {
				method: "POST",
				headers: { authorization: "Bearer s" },
			});
			expect(cancelRes.status).toBe(200);
			expect(await cancelRes.json()).toEqual({ ok: true });
		} finally {
			await new Promise((r) => server.close(r));
		}
	});

	it("bridges reverse local-folder invoke/response over /v1/bridge/*", async () => {
		const bridge = new ServeFolderBridge();
		const { server, url } = await startServer(
			{ host: "127.0.0.1", port: 0, token: "s" },
			{ status: () => ({}), prompt: async () => "", bridge },
		);
		const ac = new AbortController();
		try {
			const sseRes = await fetch(`${url}/v1/bridge/events?folderName=my-proj&folderPath=%2FUsers%2Fem%2Fmy-proj`, {
				headers: { authorization: "Bearer s" },
				signal: ac.signal,
			});
			expect(sseRes.status).toBe(200);
			const reader = sseRes.body!.getReader();
			const dec = new TextDecoder();
			await reader.read(); // : connected

			const stRes = await fetch(`${url}/v1/bridge/status`, { headers: { authorization: "Bearer s" } });
			expect(await stRes.json()).toEqual({
				connected: true,
				folderConnected: true,
				vaultConnected: false,
				folderName: "my-proj",
				folderPath: "/Users/em/my-proj",
			});

			const invokePromise = fetch(`${url}/v1/bridge/invoke`, {
				method: "POST",
				headers: { authorization: "Bearer s", "content-type": "application/json" },
				body: JSON.stringify({ action: "list", params: { path: "." } }),
			});

			let buf = "";
			while (!buf.includes("data: ")) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buf += dec.decode(chunk.value);
			}
			const dataLine = buf.split("\n").find((l) => l.startsWith("data: "))!;
			const req = JSON.parse(dataLine.slice(6)) as { id: string; action: string };
			expect(req.action).toBe("list");

			const respRes = await fetch(`${url}/v1/bridge/response`, {
				method: "POST",
				headers: { authorization: "Bearer s", "content-type": "application/json" },
				body: JSON.stringify({ id: req.id, ok: true, result: "README.md\nsrc/" }),
			});
			expect(await respRes.json()).toEqual({ matched: true });

			const invokeRes = await invokePromise;
			expect(invokeRes.status).toBe(200);
			expect(await invokeRes.json()).toEqual({ result: "README.md\nsrc/" });
		} finally {
			ac.abort();
			bridge.stop();
			await new Promise((r) => server.close(r));
		}
	});

	it("bridges vault-only desktop connections and custom timeoutMs over /v1/bridge/*", async () => {
		const bridge = new ServeFolderBridge();
		const { server, url } = await startServer(
			{ host: "127.0.0.1", port: 0, token: "s" },
			{ status: () => ({}), prompt: async () => "", bridge },
		);
		const ac = new AbortController();
		try {
			const sseRes = await fetch(`${url}/v1/bridge/events?vault=1`, {
				headers: { authorization: "Bearer s" },
				signal: ac.signal,
			});
			expect(sseRes.status).toBe(200);
			const reader = sseRes.body!.getReader();
			const dec = new TextDecoder();
			await reader.read();

			const stRes = await fetch(`${url}/v1/bridge/status`, { headers: { authorization: "Bearer s" } });
			expect(await stRes.json()).toEqual({
				connected: true,
				folderConnected: false,
				vaultConnected: true,
				folderName: null,
				folderPath: null,
			});

			const invokePromise = fetch(`${url}/v1/bridge/invoke`, {
				method: "POST",
				headers: { authorization: "Bearer s", "content-type": "application/json" },
				body: JSON.stringify({
					action: "vault_use_card",
					timeoutMs: 120_000,
					params: { merchant: "Stripe", amount: "$49.00" },
				}),
			});

			let buf = "";
			while (!buf.includes("data: ")) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buf += dec.decode(chunk.value);
			}
			const dataLine = buf.split("\n").find((l) => l.startsWith("data: "))!;
			const req = JSON.parse(dataLine.slice(6)) as { id: string; action: string; params: Record<string, unknown> };
			expect(req.action).toBe("vault_use_card");
			expect(req.params.merchant).toBe("Stripe");

			await fetch(`${url}/v1/bridge/response`, {
				method: "POST",
				headers: { authorization: "Bearer s", "content-type": "application/json" },
				body: JSON.stringify({ id: req.id, ok: true, result: { approved: true, lastFour: "4242" } }),
			});

			const invokeRes = await invokePromise;
			expect(invokeRes.status).toBe(200);
			expect(await invokeRes.json()).toEqual({ result: { approved: true, lastFour: "4242" } });
		} finally {
			ac.abort();
			bridge.stop();
			await new Promise((r) => server.close(r));
		}
	});
});

describe("brian serve", () => {
	it("serves prompts through the executor and stops on abort", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const executor: RoutineExecutor = { runTask: async (p) => `done: ${p}`, notify: async () => {} };
		const controller = new AbortController();
		const config = { host: "127.0.0.1", port: 0, token: "t" };
		const done = runServe(["--no-gateway"], {
			executor,
			config,
			routines: new RoutineStore(join(root, "routines.db")),
			messaging: new MessagingStore(join(root, "messaging.json")),
			beeperConfigFile: join(root, "none.json"),
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/listening on/)));
		const url = String(vi.mocked(console.log).mock.calls[0][0]).match(/http:\/\/\S+/)?.[0];
		const res = await fetch(`${url}/v1/prompt`, {
			method: "POST",
			headers: { authorization: "Bearer t" },
			body: JSON.stringify({ prompt: "plan" }),
		});
		expect(await res.json()).toEqual({ text: "done: plan" });
		const status = await (await fetch(`${url}/v1/status`, { headers: { authorization: "Bearer t" } })).json();
		expect(status).toMatchObject({ beeperConnected: false, pendingDrafts: 0, routines: 0 });
		controller.abort();
		expect(await done).toBe(0);
	});
});

describe("brian wake / sleep", () => {
	it("installs the service and waits until it answers", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const plan = buildServicePlan({
			platform: "linux",
			home: root,
			command,
			logFile: join(root, "serve.log"),
			env: {},
		});
		if (!plan) throw new Error("no plan");
		const { run } = fakeRunner();
		const fakeFetch = vi.fn(async () => new Response("{}", { status: 200 }));
		const deps = {
			plan,
			run,
			config: { host: "127.0.0.1", port: 7333, token: "t" },
			fetch: fakeFetch as unknown as typeof fetch,
			waitMs: 0,
		};
		expect(await runWake([], deps)).toBe(0);
		expect(fakeFetch).toHaveBeenCalledWith("http://127.0.0.1:7333/v1/health");
		expect(log.mock.calls.flat().join("\n")).toMatch(/brian is awake/);
		expect(runSleep([], deps)).toBe(0);
		expect(existsSync(plan.file)).toBe(false);
		expect(log).toHaveBeenLastCalledWith("brian is asleep.");
	});

	it("probes loopback when configured with wildcard 0.0.0.0 or ::", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const plan = buildServicePlan({
			platform: "linux",
			home: root,
			command,
			logFile: join(root, "serve.log"),
			env: {},
		});
		if (!plan) throw new Error("no plan");
		const { run } = fakeRunner();

		const v4Fetch = vi.fn(async () => new Response("{}", { status: 200 }));
		expect(
			await runWake([], {
				plan,
				run,
				config: { host: "0.0.0.0", port: 7333, token: "t" },
				fetch: v4Fetch as unknown as typeof fetch,
				waitMs: 0,
			}),
		).toBe(0);
		expect(v4Fetch).toHaveBeenCalledWith("http://127.0.0.1:7333/v1/health");
		expect(log.mock.calls.flat().join("\n")).not.toContain("0.0.0.0");

		const v6Fetch = vi.fn(async () => new Response("{}", { status: 200 }));
		expect(
			await runWake([], {
				plan,
				run,
				config: { host: "::", port: 7333, token: "t" },
				fetch: v6Fetch as unknown as typeof fetch,
				waitMs: 0,
			}),
		).toBe(0);
		expect(v6Fetch).toHaveBeenCalledWith("http://[::1]:7333/v1/health");
	});
});

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { APP_NAME, getAgentDir, VERSION } from "../config.ts";
import type { ServeAuthHandler } from "./serve-auth.ts";
import type { ServeBridgeHandler } from "./serve-bridge.ts";
import type { ServeRpcHandler } from "./serve-rpc.ts";

export const DEFAULT_SERVE_HOST = "0.0.0.0";
export const DEFAULT_SERVE_PORT = 7333;
const MAX_BODY = 1024 * 1024;
const MAX_RPC_BODY = 16 * 1024 * 1024;

export interface ServeConfig {
	host: string;
	port: number;
	token: string;
}

export function getServeConfigPath(): string {
	return join(getAgentDir(), "serve.json");
}

/** Load the server settings, creating a random token on first use. The file is 0600. */
export function loadServeConfig(
	file: string = getServeConfigPath(),
	defaults: Partial<Pick<ServeConfig, "host" | "port">> = {},
): ServeConfig {
	let saved: Partial<ServeConfig> = {};
	if (existsSync(file)) saved = JSON.parse(readFileSync(file, "utf8")) as Partial<ServeConfig>;
	const config: ServeConfig = {
		host: saved.host ?? defaults.host ?? DEFAULT_SERVE_HOST,
		port: saved.port ?? defaults.port ?? DEFAULT_SERVE_PORT,
		token: saved.token ?? randomBytes(24).toString("base64url"),
	};
	if (saved.token !== config.token || saved.host !== config.host || saved.port !== config.port) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
		chmodSync(file, 0o600);
	}
	return config;
}

export interface ServeCliResult {
	status: number;
	stdout: string;
	stderr: string;
}

export const ALLOWED_SERVE_CLI_COMMANDS: ReadonlySet<string> = new Set([
	"status",
	"setup",
	"memory",
	"routines",
	"skill",
	"skills",
	"mcp",
	"connect",
	"model",
	"auth",
	"audit",
	"wake",
	"sleep",
]);

export interface ServeHandlers {
	status(): Record<string, unknown>;
	prompt(text: string): Promise<string>;
	cli?(args: string[]): Promise<ServeCliResult>;
	rpc?: Pick<ServeRpcHandler, "subscribe" | "sendCommand" | "restart">;
	auth?: Pick<ServeAuthHandler, "listProviders" | "start" | "status" | "answer" | "cancel" | "logout">;
	bridge?: Pick<ServeBridgeHandler, "subscribe" | "status" | "invoke" | "respond">;
}

function send(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

function authorized(req: IncomingMessage, token: string): boolean {
	const header = req.headers.authorization ?? "";
	const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
	const expected = Buffer.from(token);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > maxBytes) throw new Error("body too large");
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage, maxBytes: number = MAX_BODY): Promise<unknown> {
	return JSON.parse((await readBody(req, maxBytes)) || "{}");
}

/**
 * Brian's local API. Only /v1/health is open; everything else needs `Authorization: Bearer <token>`.
 *   GET  /v1/health  -> { ok, name, version }
 *   GET  /v1/status  -> what the background loops are doing
 *   POST /v1/prompt  { prompt } -> { text }
 */
export function startServer(config: ServeConfig, handlers: ServeHandlers): Promise<{ server: Server; url: string }> {
	const server = createServer(async (req, res) => {
		try {
			const path = new URL(req.url ?? "/", "http://localhost").pathname;
			if (req.method === "GET" && path === "/v1/health")
				return send(res, 200, { ok: true, name: APP_NAME, version: VERSION });
			if (!authorized(req, config.token)) return send(res, 401, { error: "unauthorized" });
			if (req.method === "GET" && path === "/v1/status") return send(res, 200, handlers.status());
			if (req.method === "POST" && path === "/v1/prompt") {
				const body = (await readJson(req)) as { prompt?: unknown };
				if (typeof body.prompt !== "string" || !body.prompt.trim())
					return send(res, 400, { error: "prompt is required" });
				return send(res, 200, { text: await handlers.prompt(body.prompt) });
			}
			if (req.method === "POST" && path === "/v1/cli") {
				const body = (await readJson(req)) as { args?: unknown };
				if (!Array.isArray(body.args) || body.args.length === 0 || !body.args.every((a) => typeof a === "string"))
					return send(res, 400, { error: "args must be a non-empty string array" });
				const args = body.args as string[];
				if (!ALLOWED_SERVE_CLI_COMMANDS.has(args[0]))
					return send(res, 400, { error: `command '${args[0]}' is not allowed over /v1/cli` });
				if (!handlers.cli) return send(res, 501, { error: "cli endpoint not enabled" });
				return send(res, 200, await handlers.cli(args));
			}
			if (req.method === "GET" && path === "/v1/rpc/events") {
				if (!handlers.rpc) return send(res, 501, { error: "rpc endpoint not enabled" });
				handlers.rpc.subscribe(res);
				return;
			}
			if (req.method === "POST" && path === "/v1/rpc/command") {
				if (!handlers.rpc) return send(res, 501, { error: "rpc endpoint not enabled" });
				const raw = (await readBody(req, MAX_RPC_BODY)).trim();
				if (!raw) return send(res, 400, { error: "command body is required" });
				JSON.parse(raw);
				handlers.rpc.sendCommand(raw);
				return send(res, 200, { ok: true });
			}
			if (req.method === "POST" && path === "/v1/rpc/restart") {
				if (!handlers.rpc?.restart) return send(res, 501, { error: "rpc restart not enabled" });
				handlers.rpc.restart();
				return send(res, 200, { ok: true });
			}
			if (req.method === "GET" && path === "/v1/auth/providers") {
				if (!handlers.auth) return send(res, 501, { error: "auth endpoint not enabled" });
				return send(res, 200, { providers: await handlers.auth.listProviders() });
			}
			if (req.method === "POST" && path === "/v1/auth/login/start") {
				if (!handlers.auth) return send(res, 501, { error: "auth endpoint not enabled" });
				const body = (await readJson(req)) as { provider?: unknown; method?: unknown };
				if (typeof body.provider !== "string" || !body.provider.trim())
					return send(res, 400, { error: "provider is required" });
				const method = body.method === "oauth" || body.method === "api_key" ? body.method : undefined;
				return send(res, 200, await handlers.auth.start(body.provider.trim(), method));
			}
			const authStatusMatch = /^\/v1\/auth\/login\/([^/]+)$/.exec(path);
			if (req.method === "GET" && authStatusMatch) {
				if (!handlers.auth) return send(res, 501, { error: "auth endpoint not enabled" });
				const view = handlers.auth.status(decodeURIComponent(authStatusMatch[1]));
				return view ? send(res, 200, view) : send(res, 404, { error: "auth session not found" });
			}
			const authAnswerMatch = /^\/v1\/auth\/login\/([^/]+)\/answer$/.exec(path);
			if (req.method === "POST" && authAnswerMatch) {
				if (!handlers.auth) return send(res, 501, { error: "auth endpoint not enabled" });
				const body = (await readJson(req)) as { value?: unknown };
				if (typeof body.value !== "string") return send(res, 400, { error: "value is required" });
				const view = await handlers.auth.answer(decodeURIComponent(authAnswerMatch[1]), body.value);
				return view ? send(res, 200, view) : send(res, 404, { error: "auth session not found" });
			}
			const authCancelMatch = /^\/v1\/auth\/login\/([^/]+)\/cancel$/.exec(path);
			if (req.method === "POST" && authCancelMatch) {
				if (!handlers.auth) return send(res, 501, { error: "auth endpoint not enabled" });
				return send(res, 200, { ok: handlers.auth.cancel(decodeURIComponent(authCancelMatch[1])) });
			}
			if (req.method === "POST" && path === "/v1/auth/logout") {
				if (!handlers.auth?.logout) return send(res, 501, { error: "auth logout not enabled" });
				const body = (await readJson(req)) as { provider?: unknown };
				if (typeof body.provider !== "string" || !body.provider.trim())
					return send(res, 400, { error: "provider is required" });
				await handlers.auth.logout(body.provider.trim());
				return send(res, 200, { ok: true });
			}
			if (req.method === "GET" && path === "/v1/bridge/events") {
				if (!handlers.bridge) return send(res, 501, { error: "bridge endpoint not enabled" });
				const parsedUrl = new URL(req.url ?? "/", "http://localhost");
				const folderName = parsedUrl.searchParams.get("folderName") ?? "";
				const folderPath = parsedUrl.searchParams.get("folderPath") ?? "";
				const vaultEnabled = parsedUrl.searchParams.get("vault") === "1";
				handlers.bridge.subscribe(res, folderName, folderPath, vaultEnabled);
				return;
			}
			if (req.method === "GET" && path === "/v1/bridge/status") {
				if (!handlers.bridge) return send(res, 501, { error: "bridge endpoint not enabled" });
				return send(res, 200, handlers.bridge.status());
			}
			if (req.method === "POST" && path === "/v1/bridge/invoke") {
				if (!handlers.bridge) return send(res, 501, { error: "bridge endpoint not enabled" });
				const body = (await readJson(req, MAX_RPC_BODY)) as {
					action?: unknown;
					params?: unknown;
					timeoutMs?: unknown;
				};
				if (typeof body.action !== "string" || !body.action.trim())
					return send(res, 400, { error: "action is required" });
				const params =
					body.params && typeof body.params === "object" && !Array.isArray(body.params)
						? (body.params as Record<string, unknown>)
						: {};
				const timeoutMs =
					typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined;
				return send(res, 200, { result: await handlers.bridge.invoke(body.action.trim(), params, timeoutMs) });
			}
			if (req.method === "POST" && path === "/v1/bridge/response") {
				if (!handlers.bridge) return send(res, 501, { error: "bridge endpoint not enabled" });
				const body = (await readJson(req, MAX_RPC_BODY)) as {
					id?: unknown;
					ok?: unknown;
					result?: unknown;
					error?: unknown;
				};
				if (typeof body.id !== "string" || typeof body.ok !== "boolean")
					return send(res, 400, { error: "id and ok are required" });
				return send(res, 200, {
					matched: handlers.bridge.respond(
						body.id,
						body.ok,
						body.result,
						typeof body.error === "string" ? body.error : undefined,
					),
				});
			}
			send(res, 404, { error: "not found" });
		} catch (error) {
			send(res, 500, { error: error instanceof Error ? error.message : String(error) });
		}
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => {
			const { port } = server.address() as AddressInfo;
			resolve({ server, url: `http://${config.host}:${port}` });
		});
	});
}

export interface Loop {
	name: string;
	intervalMs: number;
	tick(): Promise<void>;
}

/** Run each loop now and then every interval, never overlapping a loop with itself. Returns a stop function. */
export function startLoops(loops: Loop[], onError: (name: string, error: unknown) => void): () => void {
	const timers: NodeJS.Timeout[] = [];
	let stopped = false;
	for (const loop of loops) {
		const run = async () => {
			try {
				await loop.tick();
			} catch (error) {
				onError(loop.name, error);
			}
			if (!stopped) timers.push(setTimeout(run, loop.intervalMs));
		};
		void run();
	}
	return () => {
		stopped = true;
		for (const timer of timers) clearTimeout(timer);
	};
}

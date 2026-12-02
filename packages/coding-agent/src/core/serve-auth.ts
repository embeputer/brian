import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType } from "@brian-agent/ai";
import { saveDefaultModel } from "../cli/connect-model.ts";
import { getAgentDir } from "../config.ts";
import { ModelRuntime } from "./model-runtime.ts";

export interface SerializedAuthPrompt {
	type: "text" | "secret" | "select" | "manual_code";
	message: string;
	placeholder?: string;
	options?: readonly { id: string; label: string; description?: string }[];
}

export interface ServeAuthSessionView {
	id: string;
	provider: string;
	method: AuthType;
	status: "running" | "done" | "error";
	events: AuthEvent[];
	pendingPrompt: SerializedAuthPrompt | null;
	error?: string;
	defaultModel?: string;
}

export interface ServeAuthProviderInfo {
	id: string;
	name: string;
	connected: boolean;
	methods: AuthType[];
}

export interface ServeAuthHandler {
	listProviders(): Promise<ServeAuthProviderInfo[]>;
	start(provider: string, method?: AuthType): Promise<ServeAuthSessionView>;
	status(id: string): ServeAuthSessionView | null;
	answer(id: string, value: string): Promise<ServeAuthSessionView | null>;
	cancel(id: string): boolean;
	logout?(provider: string): Promise<void>;
	stop(): void;
}

interface ActiveAuthSession {
	id: string;
	provider: string;
	method: AuthType;
	status: "running" | "done" | "error";
	events: AuthEvent[];
	pendingPrompt: SerializedAuthPrompt | null;
	error?: string;
	defaultModel?: string;
	abort: AbortController;
	resolvePrompt: ((value: string) => void) | null;
	rejectPrompt: ((error: Error) => void) | null;
	waiters: Array<() => void>;
}

function deviceId(): string {
	const file = join(getAgentDir(), "installation-id");
	if (existsSync(file)) return readFileSync(file, "utf8").trim();
	const id = randomUUID();
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(file, `${id}\n`, { mode: 0o600 });
	return id;
}

function serializePrompt(prompt: AuthPrompt): SerializedAuthPrompt {
	switch (prompt.type) {
		case "select":
			return { type: "select", message: prompt.message, options: prompt.options };
		case "secret":
			return { type: "secret", message: prompt.message, placeholder: prompt.placeholder };
		case "manual_code":
			return { type: "manual_code", message: prompt.message, placeholder: prompt.placeholder };
		default:
			return { type: "text", message: prompt.message, placeholder: prompt.placeholder };
	}
}

function toView(session: ActiveAuthSession): ServeAuthSessionView {
	return {
		id: session.id,
		provider: session.provider,
		method: session.method,
		status: session.status,
		events: [...session.events],
		pendingPrompt: session.pendingPrompt,
		...(session.error ? { error: session.error } : {}),
		...(session.defaultModel ? { defaultModel: session.defaultModel } : {}),
	};
}

function notifyWaiters(session: ActiveAuthSession): void {
	const list = session.waiters.splice(0, session.waiters.length);
	for (const wake of list) wake();
}

function waitForUpdate(session: ActiveAuthSession, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			const idx = session.waiters.indexOf(onWake);
			if (idx >= 0) session.waiters.splice(idx, 1);
			resolve();
		}, ms);
		timer.unref();
		const onWake = () => {
			clearTimeout(timer);
			resolve();
		};
		session.waiters.push(onWake);
	});
}

export class ServeAuthBridge implements ServeAuthHandler {
	private readonly sessions = new Map<string, ActiveAuthSession>();
	private readonly onLoginSuccess?: (provider: string) => void;

	constructor(options: { onLoginSuccess?: (provider: string) => void } = {}) {
		this.onLoginSuccess = options.onLoginSuccess;
	}

	async listProviders(): Promise<ServeAuthProviderInfo[]> {
		const runtime = await ModelRuntime.create();
		const configured = new Set((await runtime.getAvailable()).map((m) => m.provider));
		return [...runtime.getProviders()]
			.filter((p) => runtime.getModels(p.id).length > 0)
			.map((p) => {
				const methods: AuthType[] = [];
				if (p.auth.oauth) methods.push("oauth");
				if (p.auth.apiKey?.login) methods.push("api_key");
				return {
					id: p.id,
					name: p.name,
					connected: configured.has(p.id),
					methods,
				};
			})
			.filter((p) => p.methods.length > 0)
			.sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
	}

	async start(providerId: string, requestedMethod?: AuthType): Promise<ServeAuthSessionView> {
		const runtime = await ModelRuntime.create();
		const provider = [...runtime.getProviders()].find((p) => p.id === providerId);
		if (!provider) {
			throw new Error(`Unknown provider: ${providerId}`);
		}
		let method: AuthType | undefined = requestedMethod;
		if (!method) {
			if (provider.auth.oauth) method = "oauth";
			else if (provider.auth.apiKey?.login) method = "api_key";
		}
		if (!method) {
			throw new Error(`${provider.name} has no interactive login`);
		}

		const id = randomUUID();
		const abort = new AbortController();
		const session: ActiveAuthSession = {
			id,
			provider: provider.id,
			method,
			status: "running",
			events: [],
			pendingPrompt: null,
			abort,
			resolvePrompt: null,
			rejectPrompt: null,
			waiters: [],
		};
		this.sessions.set(id, session);

		const interaction: AuthInteraction = {
			signal: abort.signal,
			notify(event) {
				session.events.push(event);
				notifyWaiters(session);
			},
			prompt(prompt) {
				return new Promise<string>((resolve, reject) => {
					const onAbort = () => {
						session.pendingPrompt = null;
						session.resolvePrompt = null;
						session.rejectPrompt = null;
						reject(new Error("cancelled"));
					};
					if (abort.signal.aborted || prompt.signal?.aborted) {
						onAbort();
						return;
					}
					prompt.signal?.addEventListener("abort", onAbort, { once: true });
					abort.signal.addEventListener("abort", onAbort, { once: true });
					session.pendingPrompt = serializePrompt(prompt);
					session.resolvePrompt = (value: string) => {
						prompt.signal?.removeEventListener("abort", onAbort);
						abort.signal.removeEventListener("abort", onAbort);
						session.pendingPrompt = null;
						session.resolvePrompt = null;
						session.rejectPrompt = null;
						resolve(value);
					};
					session.rejectPrompt = (err: Error) => {
						prompt.signal?.removeEventListener("abort", onAbort);
						abort.signal.removeEventListener("abort", onAbort);
						session.pendingPrompt = null;
						session.resolvePrompt = null;
						session.rejectPrompt = null;
						reject(err);
					};
					notifyWaiters(session);
				});
			},
		};

		void (async () => {
			try {
				await runtime.login(provider.id, method, interaction, { getDeviceId: deviceId });
				const available = await runtime.getAvailable(provider.id);
				const firstModel = available[0] ?? runtime.getModels(provider.id)[0];
				if (firstModel) {
					const ref = `${provider.id}/${firstModel.id}`;
					await saveDefaultModel(ref);
					session.defaultModel = ref;
				}
				session.status = "done";
				this.onLoginSuccess?.(provider.id);
			} catch (err) {
				session.status = "error";
				session.error = err instanceof Error ? err.message : String(err);
			} finally {
				session.pendingPrompt = null;
				notifyWaiters(session);
			}
		})();

		// Wait briefly for the first auth_url, device_code, prompt, or immediate error/completion.
		if (session.status === "running" && session.events.length === 0 && !session.pendingPrompt) {
			await waitForUpdate(session, 4000);
		}
		return toView(session);
	}

	status(id: string): ServeAuthSessionView | null {
		const session = this.sessions.get(id);
		return session ? toView(session) : null;
	}

	async answer(id: string, value: string): Promise<ServeAuthSessionView | null> {
		const session = this.sessions.get(id);
		if (!session) return null;
		const resolve = session.resolvePrompt;
		if (!resolve) {
			return toView(session);
		}
		const prevEvents = session.events.length;
		resolve(value);
		if (session.status === "running" && session.events.length === prevEvents && !session.pendingPrompt) {
			await waitForUpdate(session, 4000);
		}
		return toView(session);
	}

	cancel(id: string): boolean {
		const session = this.sessions.get(id);
		if (!session) return false;
		session.abort.abort();
		session.rejectPrompt?.(new Error("cancelled"));
		this.sessions.delete(id);
		return true;
	}

	async logout(providerId: string): Promise<void> {
		const runtime = await ModelRuntime.create();
		await runtime.logout(providerId);
		const remaining = await runtime.getAvailable();
		if (remaining.length > 0) {
			this.onLoginSuccess?.(providerId);
		}
	}

	stop(): void {
		for (const session of this.sessions.values()) {
			session.abort.abort();
			session.rejectPrompt?.(new Error("server stopped"));
		}
		this.sessions.clear();
	}
}

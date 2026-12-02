import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { ServerResponse } from "node:http";

export interface ServeRpcHandler {
	subscribe(res: ServerResponse): void;
	sendCommand(line: string): void;
	restart?(): void;
	stop(): void;
}

/**
 * Manages a persistent `brian --mode rpc` child process and fans out its
 * JSON-RPC stdout/stderr lines to subscribed SSE clients.
 */
export class ProcessRpcBridge implements ServeRpcHandler {
	private child: ChildProcessWithoutNullStreams | null = null;
	private stdoutBuffer = "";
	private stderrBuffer = "";
	private readonly clients = new Set<ServerResponse>();
	private keepaliveTimer: NodeJS.Timeout | null = null;
	private stopped = false;
	private extraEnv: Record<string, string> = {};

	setEnv(env: Record<string, string>): void {
		this.extraEnv = { ...env };
	}

	private ensureChild(): ChildProcessWithoutNullStreams {
		if (this.child && !this.child.killed && this.child.exitCode === null) {
			return this.child;
		}
		const entry = process.argv[1];
		const includeEntry = Boolean(entry && !entry.startsWith("/$bunfs/"));
		const args = [...process.execArgv, ...(includeEntry && entry ? [entry] : []), "--mode", "rpc", "--continue"];
		const child = spawn(process.execPath, args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, ...this.extraEnv },
		});
		this.child = child;
		this.stdoutBuffer = "";
		this.stderrBuffer = "";

		child.stdout.on("data", (chunk: Buffer) => {
			this.stdoutBuffer += chunk.toString("utf8");
			let idx = this.stdoutBuffer.indexOf("\n");
			while (idx !== -1) {
				const line = this.stdoutBuffer.slice(0, idx).replace(/\r$/, "");
				this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
				if (line.length > 0) this.broadcast("data", line);
				idx = this.stdoutBuffer.indexOf("\n");
			}
		});

		child.stderr.on("data", (chunk: Buffer) => {
			this.stderrBuffer += chunk.toString("utf8");
			let idx = this.stderrBuffer.indexOf("\n");
			while (idx !== -1) {
				const line = this.stderrBuffer.slice(0, idx).replace(/\r$/, "");
				this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
				if (line.length > 0) this.broadcast("stderr", line);
				idx = this.stderrBuffer.indexOf("\n");
			}
		});

		child.on("close", () => {
			if (this.child === child) this.child = null;
		});

		return child;
	}

	private broadcast(kind: "data" | "stderr" | "rpc_restarted", line: string): void {
		const payload = kind === "data" ? `data: ${line}\n\n` : `event: ${kind}\ndata: ${line}\n\n`;
		for (const client of this.clients) {
			if (client.writableEnded || client.destroyed) {
				this.clients.delete(client);
				continue;
			}
			try {
				client.write(payload);
			} catch {
				this.clients.delete(client);
			}
		}
	}

	subscribe(res: ServerResponse): void {
		if (this.stopped) {
			res.writeHead(503, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "server stopping" }));
			return;
		}
		this.ensureChild();
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		res.write(": connected\n\n");
		this.clients.add(res);
		if (!this.keepaliveTimer) {
			this.keepaliveTimer = setInterval(() => {
				for (const client of this.clients) {
					if (client.writableEnded || client.destroyed) {
						this.clients.delete(client);
						continue;
					}
					try {
						client.write(": ping\n\n");
					} catch {
						this.clients.delete(client);
					}
				}
			}, 25_000);
		}
		res.on("close", () => {
			this.clients.delete(res);
		});
	}

	sendCommand(line: string): void {
		if (this.stopped) throw new Error("server stopping");
		const child = this.ensureChild();
		child.stdin.write(`${line.replace(/\r?\n/g, "")}\n`);
	}

	restart(): void {
		if (this.stopped) return;
		if (this.child) {
			const old = this.child;
			this.child = null;
			try {
				old.stdin.end();
				old.kill();
			} catch {}
		}
		if (this.clients.size > 0) {
			this.ensureChild();
			this.broadcast("rpc_restarted", "{}");
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.keepaliveTimer) {
			clearInterval(this.keepaliveTimer);
			this.keepaliveTimer = null;
		}
		for (const client of this.clients) {
			try {
				client.end();
			} catch {}
		}
		this.clients.clear();
		if (this.child) {
			try {
				this.child.stdin.end();
				this.child.kill();
			} catch {}
			this.child = null;
		}
	}
}

import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

export interface BridgeFolderStatus {
	connected: boolean;
	folderName: string | null;
	folderPath: string | null;
}

interface PendingInvoke {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

export interface ServeBridgeHandler {
	subscribe(res: ServerResponse, folderName: string, folderPath: string): void;
	status(): BridgeFolderStatus;
	invoke(action: string, params: Record<string, unknown>): Promise<unknown>;
	respond(id: string, ok: boolean, result?: unknown, error?: string): boolean;
	stop(): void;
}

export class ServeFolderBridge implements ServeBridgeHandler {
	private client: ServerResponse | null = null;
	private folderName: string | null = null;
	private folderPath: string | null = null;
	private keepaliveTimer: NodeJS.Timeout | null = null;
	private readonly pending = new Map<string, PendingInvoke>();

	subscribe(res: ServerResponse, folderName: string, folderPath: string): void {
		this.disconnectClient();
		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
		});
		res.write(": connected\n\n");
		this.client = res;
		this.folderName = folderName || null;
		this.folderPath = folderPath || null;

		this.keepaliveTimer = setInterval(() => {
			if (this.client) this.client.write(": ping\n\n");
		}, 25_000);
		this.keepaliveTimer.unref();

		res.on("close", () => {
			if (this.client === res) {
				this.disconnectClient();
			}
		});
	}

	status(): BridgeFolderStatus {
		return {
			connected: this.client !== null,
			folderName: this.folderName,
			folderPath: this.folderPath,
		};
	}

	invoke(action: string, params: Record<string, unknown>): Promise<unknown> {
		if (!this.client) {
			return Promise.reject(
				new Error(
					"No local folder is shared from Brian Desktop right now. Ask the user to pick a folder under the chat box in Brian Desktop.",
				),
			);
		}
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Local folder request '${action}' timed out`));
			}, 30_000);
			timer.unref();
			this.pending.set(id, { resolve, reject, timer });
			const payload = JSON.stringify({ id, action, params });
			this.client?.write(`event: request\ndata: ${payload}\n\n`);
		});
	}

	respond(id: string, ok: boolean, result?: unknown, error?: string): boolean {
		const entry = this.pending.get(id);
		if (!entry) return false;
		clearTimeout(entry.timer);
		this.pending.delete(id);
		if (ok) entry.resolve(result);
		else entry.reject(new Error(error || "Local folder request failed"));
		return true;
	}

	stop(): void {
		this.disconnectClient();
	}

	private disconnectClient(): void {
		if (this.keepaliveTimer) {
			clearInterval(this.keepaliveTimer);
			this.keepaliveTimer = null;
		}
		if (this.client) {
			try {
				this.client.end();
			} catch {}
			this.client = null;
		}
		this.folderName = null;
		this.folderPath = null;
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error("Local folder gateway disconnected"));
			this.pending.delete(id);
		}
	}
}

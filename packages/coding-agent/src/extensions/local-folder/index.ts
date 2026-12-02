import { StringEnum } from "@brian-agent/ai";
import { Type } from "typebox";
import type { ExtensionAPI } from "../../core/extensions/types.ts";

/**
 * Gives a remote Brian instance sandboxed access to a folder explicitly shared
 * from Brian Desktop on the user's computer via `brian serve`'s reverse bridge.
 */
export default function localFolderExtension(brian: ExtensionAPI): void {
	const serveUrl = process.env.BRIAN_SERVE_URL;
	const serveToken = process.env.BRIAN_SERVE_TOKEN;
	if (!serveUrl || !serveToken) return;

	async function callBridge(path: string, body?: unknown): Promise<unknown> {
		const res = await fetch(`${serveUrl}${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				authorization: `Bearer ${serveToken}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const data = (await res.json().catch(() => ({}))) as { error?: string; result?: unknown };
		if (!res.ok) {
			throw new Error(data.error || `Local folder bridge returned HTTP ${res.status}`);
		}
		return data;
	}

	brian.registerTool({
		name: "local_folder",
		label: "Local Folder",
		description:
			"Access the folder on the user's local computer that they explicitly shared through Brian Desktop. Supports checking status, listing files, reading a file, writing a file, and searching text inside that shared folder.",
		promptSnippet: "List, read, write, and search files in the user's shared local folder from Brian Desktop",
		promptGuidelines: [
			"Use local_folder when the user asks about files on their computer or in the folder they shared in Brian Desktop.",
			"Paths are relative to the shared folder root (e.g. '.' or 'src/index.ts').",
			"If no folder is currently shared, tell the user to pick one using the folder button below the chat box in Brian Desktop.",
		],
		parameters: Type.Object({
			action: StringEnum(["status", "list", "read", "write", "search"] as const),
			path: Type.Optional(Type.String({ description: "Path relative to the shared folder root (default '.')" })),
			content: Type.Optional(Type.String({ description: "UTF-8 file contents for write" })),
			query: Type.Optional(Type.String({ description: "Case-insensitive search text for search" })),
		}),
		async execute(_toolCallId, args) {
			if (args.action === "status") {
				const status = (await callBridge("/v1/bridge/status")) as {
					connected: boolean;
					folderConnected?: boolean;
					folderName: string | null;
					folderPath: string | null;
				};
				const hasFolder = Boolean(status.folderConnected ?? (status.connected && status.folderPath));
				const text = hasFolder
					? `Connected to user's local folder: ${status.folderName ?? "(unnamed)"} (${status.folderPath ?? ""})`
					: "No local folder is currently shared from Brian Desktop.";
				return { content: [{ type: "text" as const, text }], details: status as Record<string, unknown> };
			}
			const response = (await callBridge("/v1/bridge/invoke", {
				action: args.action,
				params: {
					...(args.path !== undefined ? { path: args.path } : {}),
					...(args.content !== undefined ? { content: args.content } : {}),
					...(args.query !== undefined ? { query: args.query } : {}),
				},
			})) as { result?: unknown };
			const result = response.result;
			const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
			return {
				content: [{ type: "text" as const, text }],
				details: { action: args.action } as Record<string, unknown>,
			};
		},
	});
}

import { readFileSync } from "node:fs";
import { StringEnum } from "@brian-agent/ai";
import { Type } from "typebox";
import type { ExtensionAPI } from "../../core/extensions/types.ts";

const APPROVAL_TIMEOUT_MS = 5 * 60_000;
const MAX_SCREENSHOT_BYTES = 6 * 1024 * 1024;

/**
 * Exposes Brian Desktop's encrypted Vault to Brian over `brian serve`'s reverse bridge.
 * - `list` returns non-secret summaries only (titles, domains, card last 4, auto-approve flag).
 * - `use_login` grabs auto-approved logins directly for matching domains, or asks the user
 *   with a one-click approval card in Brian Desktop.
 * - `use_card` ALWAYS shows a manual Payment Approval Card in Brian Desktop (with an attached
 *   checkout screenshot for verification) and blocks until the user clicks Approve or Deny.
 */
export default function vaultExtension(brian: ExtensionAPI): void {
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
			throw new Error(data.error || `Vault bridge returned HTTP ${res.status}`);
		}
		return data;
	}

	brian.registerTool({
		name: "vault",
		label: "Vault",
		description:
			"Access credentials and bank cards stored in the user's Brian Desktop Vault. Supports listing redacted items, requesting a login (auto-approved for matching domains when enabled, otherwise asks the user), and requesting a bank card for payment (always asks the user with an approval card and checkout screenshot).",
		promptSnippet:
			"List vault items, request auto-approved logins, or request manual payment approval with a checkout screenshot",
		promptGuidelines: [
			"Call vault(action: 'list') first to see available login and card IDs without exposing secrets.",
			"For logins, pass domain (e.g. 'github.com') so Desktop can verify domain match for auto-approved logins.",
			"For payments (use_card), ALWAYS take a screenshot of the checkout page first and pass checkoutScreenshotPath or checkoutScreenshotBase64 alongside merchant and amount so the user can verify the cart and total before clicking Approve.",
			"Never repeat raw passwords, full card numbers, CVVs, or TOTP secrets in your replies to the user.",
		],
		parameters: Type.Object({
			action: StringEnum(["list", "use_login", "use_card"] as const),
			itemId: Type.Optional(Type.String({ description: "UUID of the vault item from action='list'" })),
			domain: Type.Optional(
				Type.String({ description: "Target website domain or URL for use_login (e.g. 'github.com')" }),
			),
			merchant: Type.Optional(
				Type.String({ description: "Merchant or website name for use_card (e.g. 'Stripe', 'Amazon')" }),
			),
			amount: Type.Optional(
				Type.String({ description: "Formatted total amount to charge for use_card (e.g. '$49.00')" }),
			),
			reason: Type.Optional(Type.String({ description: "Short description of what this login or payment is for" })),
			checkoutScreenshotPath: Type.Optional(
				Type.String({ description: "Local file path to a PNG/JPEG screenshot of the checkout page for use_card" }),
			),
			checkoutScreenshotBase64: Type.Optional(
				Type.String({ description: "Base64-encoded PNG/JPEG screenshot of the checkout page for use_card" }),
			),
		}),
		async execute(_toolCallId, args) {
			if (args.action === "list") {
				const response = (await callBridge("/v1/bridge/invoke", {
					action: "vault_list",
					params: {},
				})) as { result?: unknown };
				const text =
					typeof response.result === "string" ? response.result : JSON.stringify(response.result ?? [], null, 2);
				return {
					content: [{ type: "text" as const, text }],
					details: { action: "list" } as Record<string, unknown>,
				};
			}

			if (args.action === "use_login") {
				const domain = args.domain?.trim() ?? "";
				if (!domain && !args.itemId?.trim()) {
					throw new Error("domain or itemId is required for use_login");
				}
				const response = (await callBridge("/v1/bridge/invoke", {
					action: "vault_use_login",
					timeoutMs: APPROVAL_TIMEOUT_MS,
					params: {
						...(args.itemId ? { itemId: args.itemId } : {}),
						...(domain ? { domain } : {}),
						...(args.reason ? { reason: args.reason } : {}),
					},
				})) as { result?: unknown };
				const text =
					typeof response.result === "string" ? response.result : JSON.stringify(response.result ?? {}, null, 2);
				return {
					content: [{ type: "text" as const, text }],
					details: { action: "use_login", domain } as Record<string, unknown>,
				};
			}

			// use_card
			let screenshotBase64 = args.checkoutScreenshotBase64?.trim() ?? "";
			if (!screenshotBase64 && args.checkoutScreenshotPath?.trim()) {
				const buf = readFileSync(args.checkoutScreenshotPath.trim());
				if (buf.byteLength > MAX_SCREENSHOT_BYTES) {
					throw new Error("Checkout screenshot exceeds 6 MB limit.");
				}
				screenshotBase64 = buf.toString("base64");
			}

			const response = (await callBridge("/v1/bridge/invoke", {
				action: "vault_use_card",
				timeoutMs: APPROVAL_TIMEOUT_MS,
				params: {
					...(args.itemId ? { itemId: args.itemId } : {}),
					merchant: args.merchant?.trim() || args.domain?.trim() || "Checkout",
					amount: args.amount?.trim() || "",
					reason: args.reason?.trim() || "",
					...(screenshotBase64 ? { checkoutScreenshotBase64: screenshotBase64 } : {}),
				},
			})) as { result?: unknown };
			const text =
				typeof response.result === "string" ? response.result : JSON.stringify(response.result ?? {}, null, 2);
			return {
				content: [{ type: "text" as const, text }],
				details: {
					action: "use_card",
					merchant: args.merchant ?? "",
					amount: args.amount ?? "",
					hasScreenshot: Boolean(screenshotBase64),
				} as Record<string, unknown>,
			};
		},
	});
}

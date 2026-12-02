import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { installA2a, isBrianA2aEnabled } from "./a2a.ts";
import { startBrianA2aListener, stopBrianA2aListener } from "./a2a-listen.ts";
import { installAutoApprove } from "./auto-approve.ts";
import { installRoutines } from "./routines-tool.ts";
import { getTodoStore } from "./todo-store.ts";
import { installTodos } from "./todos.ts";

export default function brianExtension(brian: ExtensionAPI): void {
	installTodos(brian, getTodoStore());
	installAutoApprove(brian);
	installRoutines(brian);
	installA2a(brian);
	if (isBrianA2aEnabled()) {
		void startBrianA2aListener();
		brian.on("session_shutdown", () => {
			void stopBrianA2aListener();
		});
	}
}

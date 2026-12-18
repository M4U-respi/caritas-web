import handler, { createScheduledHandler, PluginBridge } from "@emdash-cms/cloudflare/worker";
import { handleMigrate } from "./lib/migrate";

export { PluginBridge };

export default {
	...handler,
	// 一時処理:アカウント間のデータ複製(複製が済んだら handleMigrate の呼び出しと src/lib/migrate.ts を削除する)
	async fetch(request, env, ctx) {
		const res = await handleMigrate(request, env as never);
		if (res) return res;
		return handler.fetch!(request, env, ctx);
	},
	scheduled: createScheduledHandler(),
} satisfies ExportedHandler;

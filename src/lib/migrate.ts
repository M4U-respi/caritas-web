/**
 * 一時的なアカウント間データ複製(制作側 → クライアント側)。複製が済んだらこのファイルと worker.ts の呼び出しを削除する。
 *
 * - 合言葉(トークン)はリポジトリに書かず、両方の D1 の `_migrate_token` テーブルにだけ置く。
 * - 送り側:GET /__migrate/schema | rows | r2list | r2get(トークン必須)
 * - 受け側:POST /__migrate/step を繰り返し呼ぶと、1回ごとに少しずつ取り込む(状態は `_migrate_state`)。
 */

type Env = { DB: D1Database; MEDIA: R2Bucket };
type Obj = { type: string; name: string; tbl_name: string; sql: string | null };

const FTS_SHADOW = /^_emdash_fts_.+_(config|content|data|docsize|idx)$/;
const SKIP = (n: string) => n.startsWith("sqlite_") || n.startsWith("_cf_") || n.startsWith("_migrate_") || FTS_SHADOW.test(n);
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const q = (n: string) => `"${n.replace(/"/g, '""')}"`;

async function tokenOk(env: Env, req: Request) {
	const given = req.headers.get("x-migrate-token");
	if (!given) return false;
	try {
		const row = await env.DB.prepare("SELECT v FROM _migrate_token WHERE k = 'token'").first<{ v: string }>();
		return !!row?.v && row.v.length >= 32 && row.v === given;
	} catch {
		return false;
	}
}

function b64(buf: ArrayBuffer) {
	let s = "";
	const u = new Uint8Array(buf);
	for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
	return btoa(s);
}
function unb64(s: string) {
	const bin = atob(s);
	const u = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
	return u;
}
const enc = (v: unknown) => (v instanceof ArrayBuffer ? { $b64: b64(v) } : Array.isArray(v) ? { $b64: b64(new Uint8Array(v as number[]).buffer) } : v);
const dec = (v: unknown) => (v && typeof v === "object" && "$b64" in (v as object) ? unb64((v as { $b64: string }).$b64) : v);

async function schema(env: Env): Promise<Obj[]> {
	const { results } = await env.DB.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid").all<Obj>();
	return results.filter((o) => !SKIP(o.name) && !SKIP(o.tbl_name));
}

/** 送り側 */
async function serve(env: Env, url: URL): Promise<Response> {
	const p = url.pathname;
	if (p === "/__migrate/schema") return json(await schema(env));
	if (p === "/__migrate/rows") {
		const t = url.searchParams.get("t") ?? "";
		const names = new Set((await schema(env)).filter((o) => o.type === "table").map((o) => o.name));
		if (!names.has(t)) return json({ error: "unknown table" }, 400);
		const offset = Number(url.searchParams.get("offset") ?? 0);
		const budget = Number(url.searchParams.get("budget") ?? 262144);
		const virt = /VIRTUAL/i.test((await schema(env)).find((o) => o.name === t)?.sql ?? "");
		const sel = virt ? `SELECT rowid AS __rowid, * FROM ${q(t)} ORDER BY rowid` : `SELECT * FROM ${q(t)} ORDER BY rowid`;
		const rows: unknown[] = [];
		let size = 0;
		let off = offset;
		while (size < budget) {
			const { results } = await env.DB.prepare(`${sel} LIMIT 50 OFFSET ?`).bind(off).all<Record<string, unknown>>();
			if (!results.length) break;
			for (const r of results) {
				const o: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(r)) o[k] = enc(v);
				const s = JSON.stringify(o).length;
				if (rows.length && size + s > budget) return json({ rows, next: off, done: false });
				rows.push(o);
				size += s;
				off++;
			}
			if (results.length < 50) return json({ rows, next: off, done: true });
		}
		const more = await env.DB.prepare(`${sel} LIMIT 1 OFFSET ?`).bind(off).first();
		return json({ rows, next: off, done: !more });
	}
	if (p === "/__migrate/count") {
		const out: Record<string, number> = {};
		for (const o of (await schema(env)).filter((o) => o.type === "table")) {
			out[o.name] = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${q(o.name)}`).first<{ n: number }>())?.n ?? -1;
		}
		return json(out);
	}
	if (p === "/__migrate/r2list") {
		const l = await env.MEDIA.list({ cursor: url.searchParams.get("cursor") || undefined, limit: 200 });
		return json({ objects: l.objects.map((o) => ({ key: o.key, size: o.size })), cursor: l.truncated ? l.cursor : null });
	}
	if (p === "/__migrate/r2get") {
		const o = await env.MEDIA.get(url.searchParams.get("key") ?? "");
		if (!o) return json({ error: "not found" }, 404);
		const h = new Headers();
		o.writeHttpMetadata(h);
		h.set("x-custom-metadata", JSON.stringify(o.customMetadata ?? {}));
		return new Response(o.body, { headers: h });
	}
	return json({ error: "not found" }, 404);
}

/** 受け側:1回の呼び出しで1区切りだけ進める */
async function step(env: Env, req: Request, url: URL): Promise<Response> {
	const db = env.DB;
	await db.prepare("CREATE TABLE IF NOT EXISTS _migrate_state (k TEXT PRIMARY KEY, v TEXT)").run();
	const get = async (k: string) => (await db.prepare("SELECT v FROM _migrate_state WHERE k = ?").bind(k).first<{ v: string }>())?.v;
	const set = (k: string, v: string) => db.prepare("INSERT INTO _migrate_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, v);
	const source = await get("source");
	if (!source) return json({ error: "source not set" }, 400);
	const token = req.headers.get("x-migrate-token") ?? "";
	const pull = async (path: string) => {
		const r = await fetch(source + path, { headers: { "x-migrate-token": token } });
		if (!r.ok) throw new Error(`${path} -> ${r.status} ${await r.text()}`);
		return r;
	};
	const fkOff = () => db.prepare("PRAGMA defer_foreign_keys = on");
	const phase = (await get("phase")) ?? "init";
	const budget = url.searchParams.get("budget") ?? "262144";

	if (phase === "init") {
		const objs = (await (await pull("/__migrate/schema")).json()) as Obj[];
		// 受け側の既存オブジェクトを消す(トリガー → テーブル)
		const { results: mine } = await db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('trigger','table','view') ORDER BY rowid DESC").all<{ type: string; name: string }>();
		const drops = [
			...mine.filter((o) => o.type === "trigger").map((o) => db.prepare(`DROP TRIGGER IF EXISTS ${q(o.name)}`)),
			...mine.filter((o) => o.type === "view").map((o) => db.prepare(`DROP VIEW IF EXISTS ${q(o.name)}`)),
			...mine.filter((o) => o.type === "table" && !SKIP(o.name) && !FTS_SHADOW.test(o.name)).map((o) => db.prepare(`DROP TABLE IF EXISTS ${q(o.name)}`)),
		];
		// 子テーブルから順に消す(外部キーの確認は後回し)
		await db.batch([fkOff(), ...drops]);
		// テーブル作成(移行管理表を先頭に)
		const tables = objs.filter((o) => o.type === "table" && o.sql);
		tables.sort((a, b) => (a.name === "_emdash_migrations" ? -1 : b.name === "_emdash_migrations" ? 1 : 0));
		await db.batch([fkOff(), ...tables.map((o) => db.prepare(o.sql!))]);
		await db.batch([
			set("tables", JSON.stringify(tables.map((o) => ({ name: o.name, virt: /VIRTUAL/i.test(o.sql!) })))),
			set("post", JSON.stringify(objs.filter((o) => (o.type === "index" || o.type === "trigger") && o.sql).map((o) => o.sql))),
			set("views", JSON.stringify(objs.filter((o) => o.type === "view" && o.sql).map((o) => o.sql))),
			set("ti", "0"),
			set("offset", "0"),
			set("phase", "rows"),
		]);
		return json({ phase: "rows", created: tables.length });
	}
	if (phase === "rows") {
		const tables = JSON.parse((await get("tables"))!) as { name: string; virt: boolean }[];
		const ti = Number(await get("ti"));
		if (ti >= tables.length) {
			await set("phase", "post").run();
			return json({ phase: "post" });
		}
		const t = tables[ti];
		const offset = Number(await get("offset"));
		const page = (await (await pull(`/__migrate/rows?t=${encodeURIComponent(t.name)}&offset=${offset}&budget=${budget}`)).json()) as {
			rows: Record<string, unknown>[];
			next: number;
			done: boolean;
		};
		const stmts = page.rows.map((r) => {
			const cols = Object.keys(r).map((c) => (c === "__rowid" ? "rowid" : c));
			const vals = Object.values(r).map(dec);
			return db.prepare(`INSERT INTO ${q(t.name)} (${cols.map(q).join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...vals);
		});
		for (let i = 0; i < stmts.length; i += 100) await db.batch([fkOff(), ...stmts.slice(i, i + 100)]);
		await db.batch(page.done ? [set("ti", String(ti + 1)), set("offset", "0")] : [set("offset", String(page.next))]);
		return json({ phase: "rows", table: t.name, ti, of: tables.length, inserted: stmts.length, next: page.next, done: page.done });
	}
	if (phase === "post") {
		const sqls = JSON.parse((await get("post"))!) as string[];
		const views = JSON.parse((await get("views")) ?? "[]") as string[];
		for (let i = 0; i < sqls.length; i += 50) await db.batch(sqls.slice(i, i + 50).map((s) => db.prepare(s)));
		if (views.length) await db.batch(views.map((s) => db.prepare(s)));
		await db.batch([set("phase", "r2"), set("cursor", "")]);
		return json({ phase: "r2", created: sqls.length });
	}
	if (phase === "r2") {
		const cursor = (await get("cursor")) ?? "";
		const done = Number((await get("r2done")) ?? 0);
		const list = (await (await pull(`/__migrate/r2list?cursor=${encodeURIComponent(cursor)}`)).json()) as {
			objects: { key: string; size: number }[];
			cursor: string | null;
		};
		const from = Number((await get("r2i")) ?? 0);
		// 大きいファイルは1件ずつ(合計 20MB まで)
		const chunk: { key: string; size: number }[] = [];
		let bytes = 0;
		for (const o of list.objects.slice(from, from + 10)) {
			if (chunk.length && bytes + o.size > 20_000_000) break;
			chunk.push(o);
			bytes += o.size;
		}
		for (const o of chunk) {
			const r = await pull(`/__migrate/r2get?key=${encodeURIComponent(o.key)}`);
			const meta = JSON.parse(r.headers.get("x-custom-metadata") || "{}");
			// メモリに載せずに流し込む(長さを固定したストリーム)
			const fl = new FixedLengthStream(o.size);
			const pipe = r.body!.pipeTo(fl.writable);
			await env.MEDIA.put(o.key, fl.readable, {
				httpMetadata: { contentType: r.headers.get("content-type") ?? undefined, cacheControl: r.headers.get("cache-control") ?? undefined },
				customMetadata: meta,
			});
			await pipe;
		}
		const nextI = from + chunk.length;
		if (nextI < list.objects.length) {
			await db.batch([set("r2i", String(nextI)), set("r2done", String(done + chunk.length))]);
		} else if (list.cursor) {
			await db.batch([set("cursor", list.cursor), set("r2i", "0"), set("r2done", String(done + chunk.length))]);
		} else {
			await db.batch([set("phase", "done"), set("r2done", String(done + chunk.length))]);
		}
		return json({ phase: "r2", copied: done + chunk.length });
	}
	return json({ phase });
}

export async function handleMigrate(req: Request, env: Env): Promise<Response | null> {
	const url = new URL(req.url);
	if (!url.pathname.startsWith("/__migrate/")) return null;
	if (!(await tokenOk(env, req))) return new Response("Not found", { status: 404 });
	try {
		if (url.pathname === "/__migrate/step" && req.method === "POST") return await step(env, req, url);
		if (req.method === "GET") return await serve(env, url);
		return new Response("Not found", { status: 404 });
	} catch (e) {
		return json({ error: String((e as Error)?.message ?? e) }, 500);
	}
}

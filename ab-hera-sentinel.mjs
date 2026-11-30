#!/usr/bin/env node
/**
 * AB 赫拉哨兵（会话内一次性任务，2026-11-24）
 * 需求：约 88 分钟后 AB 新赛季开始。盯 boss ——
 *   仅当新赛季 boss = 赫拉(Hella,211003) 时：爬楼到 29 层（2026-11-30 用户确认的目标层）；
 *   否则：不做任何操作。爬楼门票只用 Golden Dust。
 *   ⚠️ 2026-11-30 起：**爬完楼不自动 sweep**，必须等用户确认后另行发起
 *      （用户铁律：爬完楼不 sweep，等确认）。
 * 只读判断赛季/boss；只有确认赫拉才调用现有动作脚本（它们才提交交易）。
 * 门票策略由 explore-boss.mjs 内置：unlock 强制 u=false = GoldenDust，绝不用 NCG。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode } from "@planetarium/bencodex";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG = "/workspace/ab-hera-sentinel.log";
const RPCS = ["https://heimdall6.9capi.com/graphql", "https://heimdall-rpc-1.nine-chronicles.com/graphql"];
const ZERO = "0x0000000000000000000000000000000000000000";
const AB = "0x0000000000000000000000000000000000000100";
const BASE_SEASON = 1457;              // 当前赛季（启动时基线）
const HERA_ID = 211003;                // 赫拉 = Hella/Hela = 211003（1449 赛季日志确认）
const BOSS_NAME = { 211000: "Surtr", 211001: "Laufey", 211002: "Jormungandr", 211003: "Hella/赫拉" };
const CHECK_MS = 30000;                // 30 秒查一次
const MAX_WAIT_MS = 4 * 60 * 60 * 1000; // 4 小时硬超时
const INDEX_WARMUP_MS = 60000;         // 赛季切换后索引预热 60s 再动

function log(o) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...o });
  try { fs.appendFileSync(LOG, line + "\n"); } catch (_) {}
  process.stdout.write(line + "\n");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const asNum = (x) => {
  if (typeof x === "bigint") return Number(x);
  if (typeof x === "number") return Number.isSafeInteger(x) ? x : null;
  const s = Buffer.isBuffer(x) ? x.toString("utf8") : String(x);
  return /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : null;
};
function parseSeason(hexOrNull) {
  if (!hexOrNull || typeof hexOrNull !== "string") return null;
  const raw = hexOrNull.startsWith("0x") ? hexOrNull.slice(2) : hexOrNull;
  if (!/^[0-9a-fA-F]+$/.test(raw) || raw.length % 2) return null;
  let list;
  try { list = decode(Buffer.from(raw, "hex")); } catch (_) { return null; }
  if (!Array.isArray(list) || list.length < 5) return null;
  const [season, start, end, nextStart, bossId] = list.slice(0, 5).map(asNum);
  if (season === null || season <= 0) return null;
  return { season, start, end, nextStart, bossId };
}
async function gql(query, variables) {
  let last;
  for (const url of RPCS) {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 20000);
      const r = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }), signal: c.signal,
      });
      clearTimeout(t);
      const j = await r.json();
      if (!j.errors) return { ...j, _url: url };
      last = j;
    } catch (e) { last = { err: String(e.message) }; }
  }
  return last || {};
}
async function readSeason() {
  const d = await gql("query($a:Address!,$c:Address!){ state(address:$a, accountAddress:$c) }", { a: ZERO, c: AB });
  return { s: parseSeason(d.data?.state), url: d._url };
}
async function readTip() {
  const d = await gql("{ nodeStatus { tip { index } } }");
  return d.data?.nodeStatus?.tip?.index ?? null;
}
function run(script, args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script, ...args], { cwd: DIR, env: { ...process.env } });
    let out = "";
    p.stdout.on("data", (d) => { out += d; process.stdout.write(d); });
    p.stderr.on("data", (d) => { out += d; process.stderr.write(d); });
    p.on("error", (e) => resolve({ code: -1, out: out + String(e) }));
    p.on("close", (code) => resolve({ code, out }));
  });
}

const started = Date.now();
let lastBeat = 0;
log({ level: "info", msg: "AB赫拉哨兵启动", baseSeason: BASE_SEASON, targetBoss: HERA_ID,
  policy: "仅当新赛季boss=211003(赫拉)才爬28层+20次sweep（门票GoldenDust）；否则零操作",
  checkMs: CHECK_MS });

while (true) {
  if (Date.now() - started > MAX_WAIT_MS) {
    log({ level: "error", msg: "哨兵4小时超时仍未等到赛季切换，退出（未执行任何操作）" });
    process.exit(3);
  }
  let s, tip;
  try {
    const r = await readSeason(); s = r.s; tip = await readTip();
  } catch (e) {
    log({ level: "warn", msg: "查询异常，下轮重试", err: String(e.message).slice(0, 120) });
    await sleep(CHECK_MS); continue;
  }
  if (!s) {
    log({ level: "warn", msg: "赛季state暂不可解析，下轮重试", tip });
    await sleep(CHECK_MS); continue;
  }
  if (Date.now() - lastBeat > 10 * 60 * 1000) {
    log({ level: "heartbeat", msg: "哨兵运行中", season: s.season, boss: BOSS_NAME[s.bossId] || s.bossId,
      tip, nextStart: s.nextStart, remainBlocks: s.nextStart - tip });
    lastBeat = Date.now();
  }
  // 赛季尚未切换：继续等
  if (s.season <= BASE_SEASON) { await sleep(CHECK_MS); continue; }

  // ===== 新赛季已开始 =====
  log({ level: "alert", msg: "检测到新赛季", season: s.season, bossId: s.bossId,
    boss: BOSS_NAME[s.bossId] || "未知", tip, nextStart: s.nextStart });

  if (s.bossId !== HERA_ID) {
    log({ level: "info", msg: "boss 不是赫拉 —— 按约定不执行任何操作", season: s.season,
      bossId: s.bossId, boss: BOSS_NAME[s.bossId] || "未知" });
    process.exit(0);
  }

  // 赫拉：等索引预热，再爬楼
  log({ level: "info", msg: "boss=赫拉，索引预热后开始爬楼到29层（门票仅GoldenDust）", waitMs: INDEX_WARMUP_MS });
  await sleep(INDEX_WARMUP_MS);

  log({ level: "info", msg: "调用 explore-boss.mjs --execute --floor 29（unlock 强制 GoldenDust）" });
  const climb = await run("explore-boss.mjs", ["--execute", "--floor", "29", "--max-attempts", "20"]);
  log({ level: "info", msg: "爬楼脚本结束", exitCode: climb.code });
  if (climb.code !== 0) {
    log({ level: "error", msg: "爬楼未成功(退出码≠0)，放弃后续sweep，如实汇报", exitCode: climb.code });
    process.exit(4);
  }

  // 2026-11-30：用户铁律「爬完楼不要 sweep，等确认」——哨兵只爬楼，绝不自动 sweep。
  log({ level: "info", msg: "爬楼结束：按约定不自动 sweep，等用户确认后再单独发起" });
  process.exit(0);
}

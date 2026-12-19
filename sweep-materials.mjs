#!/usr/bin/env node
/**
 * 普通关卡批量 Sweep 备料脚本（食物收藏材料专用）
 *
 * 设计：
 *  - 从链上取本角色最近一笔 SUCCESS 的 hack_and_slash_sweep10（446 关日常那套）
 *    作 action 模板，复用其中的 avatarAddress / costumes / equipments / runeInfos，
 *    不重新构造装备（用户指定：用身上冒险模式最新装备，446 关那份全套）。
 *  - 每关只改 4 个字段：stageId、worldId、apStoneCount、id（随机）。
 *  - worldId 按 stageId 自动算（WorldSheet 区间）。
 *  - 逐笔签名 -> stageTransaction -> 终态确认（只认 SUCCESS）。
 *
 * 用法：
 *   node sweep-materials.mjs --dry-run --stage 120 --stones 4
 *   node sweep-materials.mjs --execute --stage 120 --stones 4
 *   node sweep-materials.mjs --execute --queue data/sweep_queue.json   # 批量
 *   node sweep-materials.mjs --self-test
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RawPrivateKey, Address } from "@planetarium/account";
import { signTx, encodeSignedTx } from "@planetarium/tx";
import { randomBytes } from "node:crypto";
import { encode, decode, BencodexDictionary } from "@planetarium/bencodex";
import { fav, MEAD, HEIMDALL_GENESIS_HASH } from "@planetarium/lib9c";

const DIR = path.dirname(fileURLToPath(import.meta.url));
function loadEnv() {
  const f = path.join(DIR, ".env");
  if (!fs.existsSync(f)) return {};
  const out = {};
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith("#")) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}
const ENV = { ...loadEnv(), ...process.env };
const CFG = {
  avatarAddress: ENV.NC_AVATAR || "0xAC9D450C69dF27ee290C90EC61c4B76154b0A21c",
  privateKey: ENV.NC_PRIVATE_KEY || "",
  rpc: "https://heimdall-rpc-1.nine-chronicles.com/graphql",
  mimir: "https://mimir.nine-chronicles.dev/heimdall/graphql/",
  confirmTries: 15,
  confirmIntervalMs: 4000,
};
const TYPE_ID = "hack_and_slash_sweep10";

// WorldSheet 区间 -> worldId（stage_begin..stage_end）
const WORLDS = [
  [1, 1, 50], [2, 51, 100], [3, 101, 150], [4, 151, 200],
  [5, 201, 250], [6, 251, 300], [7, 301, 350], [8, 351, 400],
  [9, 401, 450], [10, 451, 999],
];
export function worldOf(stage) {
  for (const [w, a, b] of WORLDS) if (stage >= a && stage <= b) return w;
  throw new Error(`关卡 ${stage} 不在已知 world 区间`);
}
function numArg(name, def) {
  const i = process.argv.indexOf(name);
  if (i < 0) return def;
  const v = Number(process.argv[i + 1]);
  return Number.isFinite(v) ? v : def;
}
function log(obj) { console.log(JSON.stringify({ ts: new Date().toISOString(), ...obj })); }

async function gql(url, query, variables = {}, timeoutMs = 60000) {
  const r = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(timeoutMs),
  });
  const d = await r.json();
  if (d.errors) throw new Error(JSON.stringify(d.errors).slice(0, 300));
  return d;
}

// 取最近一笔 SUCCESS 的 sweep10 模板（含装备）
async function fetchTemplate() {
  for (let sk = 0; sk < 2000; sk += 100) {
    const q = `query($a:Address!,$sk:Int!){ transactions(filter:{avatarAddress:$a},take:100,skip:$sk){
      items{ blockIndex object{ txStatus actions{ typeId raw } } } } }`;
    const d = await gql(CFG.mimir, q, { a: CFG.avatarAddress, sk });
    const items = d.data?.transactions?.items || [];
    if (!items.length) break;
    for (const it of items) {
      if (it.object?.txStatus !== "SUCCESS") continue;
      const ac = (it.object?.actions || []).find((x) => x.typeId === TYPE_ID);
      if (ac?.raw && /^[0-9a-fA-F]+$/.test(ac.raw) && ac.raw.length % 2 === 0) {
        return { raw: ac.raw, blockIndex: Number(it.blockIndex) };
      }
    }
  }
  throw new Error("未找到 SUCCESS 的 hack_and_slash_sweep10 模板");
}

// 从模板 raw 构造指定关卡/药水数的 action
function buildAction(rawHex, stage, stones, ap) {
  const action = decode(Buffer.from(rawHex, "hex"));
  if (!(action instanceof BencodexDictionary) || String(action.get("type_id")) !== TYPE_ID) {
    throw new Error("模板 type_id 校验失败");
  }
  const vals = action.get("values");
  if (!(vals instanceof BencodexDictionary)) throw new Error("模板 values 结构校验失败");

  const mine = Buffer.from(Address.fromHex(CFG.avatarAddress).toBytes());
  const tmplAv = vals.get("avatarAddress");
  if (!Buffer.isBuffer(tmplAv) || !tmplAv.equals(mine)) {
    throw new Error("模板 avatarAddress 与本角色不符");
  }

  // 必需字段校验（装备复用）
  for (const k of ["costumes", "equipments", "runeInfos"]) {
    if (!Array.isArray(vals.get(k))) throw new Error(`模板缺少 ${k}`);
  }

  const entries = [];
  let hasId = false, hasStage = false, hasWorld = false, hasStones = false, hasAp = false;
  for (const k of vals.keys()) {
    const key = String(k);
    if (key === "id") { entries.push([k, randomBytes(16)]); hasId = true; continue; }
    // 历史成功模板里这几个字段是 String（bencodex 'u' 文本），必须用 String 而非 BigInt，
    // 否则节点报 "Transaction is obsolete"（实际是 InvalidActionException 的伪装）。
    if (key === "stageId") { entries.push([k, String(stage)]); hasStage = true; continue; }
    if (key === "worldId") { entries.push([k, String(worldOf(stage))]); hasWorld = true; continue; }
    if (key === "apStoneCount") { entries.push([k, String(stones)]); hasStones = true; continue; }
    if (key === "actionPoint") { entries.push([k, String(ap)]); hasAp = true; continue; }
    entries.push([k, vals.get(k)]); // 装备/时装/符文/avatar 原样保留
  }
  for (const [n, ok] of [["id",hasId],["stageId",hasStage],["worldId",hasWorld],["apStoneCount",hasStones],["actionPoint",hasAp]]) {
    if (!ok) throw new Error(`模板缺少字段 ${n}`);
  }
  return new BencodexDictionary([
    ["type_id", action.get("type_id")],
    ["values", new BencodexDictionary(entries)],
  ]);
}

async function getNonce(signerStr) {
  const d = await gql(CFG.rpc, "query($a:Address!){ transaction{ nextTxNonce(address:$a) } }", { a: signerStr });
  return BigInt(d.data.transaction.nextTxNonce);
}
async function submitTx({ account, pub, signer, nonce, actionValue }) {
  const unsignedTx = {
    nonce, genesisHash: HEIMDALL_GENESIS_HASH, signer: signer.toBytes(),
    updatedAddresses: new Set(), actions: [actionValue],
    publicKey: pub.toBytes("uncompressed"), timestamp: new Date(),
    gasLimit: 1n, maxGasPrice: fav(MEAD, 0.00001),
  };
  const signed = await signTx(unsignedTx, account);
  const payload = Buffer.from(encode(encodeSignedTx(signed))).toString("hex");
  const d = await gql(CFG.rpc, "mutation($p:String!){ stageTransaction(payload:$p) }", { p: payload });
  return d.data.stageTransaction;
}
function isTerminal(s) { return s === "SUCCESS" || s === "FAILURE" || s === "INVALID"; }
async function confirmTx(txId) {
  // 注意：transactionResult 字段只有 Heimdall RPC 支持，mimir 没有此字段。
  const q = "query($t:TxId!){ transaction{ transactionResult(txId:$t){ txStatus blockIndex exceptionNames } } }";
  for (let i = 0; i < CFG.confirmTries; i++) {
    try {
      const d = await gql(CFG.rpc, q, { t: txId });
      const r = d.data?.transaction?.transactionResult;
      // blockIndex 必须有值才算真终态（伪 INVALID 防护）
      if (r && isTerminal(r.txStatus) && r.blockIndex != null) return r;
    } catch (_) {}
    if (i < CFG.confirmTries - 1) await new Promise((r) => setTimeout(r, CFG.confirmIntervalMs));
  }
  return { txStatus: "PENDING" };
}

function selfTest() {
  // worldOf 覆盖
  const cases = [[70,2],[100,2],[120,3],[150,3],[160,4],[180,4],[210,5],[300,6],[340,7],[446,9],[503,10]];
  for (const [s, w] of cases) {
    if (worldOf(s) !== w) throw new Error(`worldOf(${s})=${worldOf(s)} 期望 ${w}`);
  }
  // 单笔场次上限：apStoneCount<=100, 每瓶30场(质押8折4AP) -> 3000
  const perStone = 120 / 4;
  if (perStone !== 30) throw new Error("每瓶场数计算错误");
  log({ level: "self-test", ok: true, worlds: cases.length, maxRunsPerTx: 100 * perStone });
}

async function main() {
  if (process.argv.includes("--self-test")) { selfTest(); return; }

  const execute = process.argv.includes("--execute");
  const dryRun = process.argv.includes("--dry-run");
  const stageArg = numArg("--stage", 0);
  const stonesArg = numArg("--stones", 0);
  const apArg = numArg("--ap", 0);
  const queuePath = process.argv.includes("--queue") ? process.argv[process.argv.indexOf("--queue") + 1] : null;

  // 构造任务列表
  let jobs = [];
  if (queuePath) {
    const q = JSON.parse(fs.readFileSync(queuePath, "utf8"));
    for (const x of q) jobs.push({ stage: Number(x.stage), stones: Number(x.stones), ap: Number(x.ap || 0) });
  } else if (stageArg > 0) {
    jobs.push({ stage: stageArg, stones: stonesArg, ap: apArg });
  } else {
    throw new Error("需指定 --stage/--stones 或 --queue");
  }

  log({ level: "start", execute, dryRun, jobs: jobs.length });
  const tpl = await fetchTemplate();
  log({ level: "template", block: tpl.blockIndex, stage: 446 });

  // 本地构造校验（每关）
  const built = jobs.map((j) => {
    const action = buildAction(tpl.raw, j.stage, j.stones, j.ap);
    const vals = action.get("values");
    return {
      stage: j.stage, world: worldOf(j.stage), stones: j.stones, ap: j.ap,
      runs: j.stones * 30 + Math.floor(j.ap / 4),
      costumes: vals.get("costumes").length, equipments: vals.get("equipments").length,
      runes: vals.get("runeInfos").length,
    };
  });
  for (const b of built) log({ level: "built", ...b });

  if (!execute) { log({ level: "dry-run-done", note: "未提交任何交易" }); return; }

  const account = RawPrivateKey.fromHex(CFG.privateKey);
  const pub = account.publicKey;
  const signer = Address.deriveFrom(pub);
  let nonce = await getNonce(signer.toString());
  log({ level: "nonce", start: String(nonce) });

  let ok = 0, fail = 0;
  for (const j of jobs) {
    const action = buildAction(tpl.raw, j.stage, j.stones, j.ap);
    const txId = await submitTx({ account, pub, signer, nonce, actionValue: action });
    log({ level: "submitted", stage: j.stage, stones: j.stones, nonce: String(nonce), txId });
    const r = await confirmTx(txId);
    log({ level: "confirmed", stage: j.stage, status: r.txStatus, block: r.blockIndex, ex: r.exceptionNames });
    if (r.txStatus === "SUCCESS") ok++; else { fail++; log({ level: "stop", reason: "非SUCCESS", stage: j.stage }); break; }
    nonce += 1n;
  }
  log({ level: "done", ok, fail });
  if (fail > 0) process.exitCode = 2;
}

main().catch((e) => { log({ level: "error", msg: String(e?.message || e) }); process.exitCode = 1; });

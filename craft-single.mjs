#!/usr/bin/env node
/**
 * 单槽位「制造+快速结束」捆绑批量脚本（复刻 AB 爬楼模式）
 *
 * 核心机制（已用链上历史交易 + lib9c 源码验证）：
 *   - comb(slot) 与 rapid(slot) 用连续 nonce 紧挨提交 => 节点按 nonce 顺序执行：
 *     comb 先锁槽 20 块并产出食物，rapid 紧随消耗沙漏把 unlock 拉到当前块，
 *     下一对 comb 即可复用同一槽。不需要人为等待间隔。
 *   - 之前失败根因：一次 stage 800 笔 nonce 跨度过大，大量交易过期丢弃，
 *     comb 上链但 rapid 被丢 => 槽位锁死。改为每批小量 + 逐笔 SUCCESS 确认 + 批间重取 nonce。
 *   - diff = result.RequiredBlockIndex - currentBlock；沙漏 = ceil(diff / hourglassPerBlock=3)。
 *
 * 用法：
 *   node craft-single.mjs --dry-run                     # 只读预览
 *   node craft-single.mjs --execute --slot 3 --limit 10 # 先 rapid 释放 slot3，再做10件试点
 *   node craft-single.mjs --execute --slot 3            # 全量（skip 由进度文件自动续）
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
  rpc: "https://heimdall-rpc-1.nine-chronicles.com/graphql",
  slotAccount: "0x0000000000000000000000000000000000000024",
};
const args = process.argv.slice(2);
const EXECUTE = args.includes("--execute");
const DRY = !EXECUTE || args.includes("--dry-run");
const numArg = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && Number.isFinite(Number(args[i + 1])) ? Number(args[i + 1]) : def;
};
const SLOT = Math.max(0, Math.min(7, Math.trunc(numArg("--slot", 3))));
const LIMIT = Math.max(1, Math.trunc(numArg("--limit", 2000)));
const SKIP = Math.max(0, Math.trunc(numArg("--skip", 0)));
const BATCH = Math.max(1, Math.min(20, Math.trunc(numArg("--batch", 10))));
const GAP_MS = Math.max(0, numArg("--gap-ms", 300));
// 单 job 预算（秒）：到点后在批次边界正常退出并输出 HANDOFF，供 workflow 自接力。
// 留空/0 = 不限时（沙箱手动跑用）。GitHub 自接力时设一个小于 job timeout 的值。
const BUDGET_SEC = Math.max(0, Math.trunc(numArg("--budget-sec", 0)));
const QUEUE_PATH = args.includes("--queue") ? args[args.indexOf("--queue") + 1] : "/tmp/replan_queue2.json";
const PROGRESS = process.env.PROGRESS_PATH || "/tmp/craft_single_progress.json";

function log(o) { console.log(JSON.stringify(o)); }
async function gql(q, v) {
  const r = await fetch(CFG.rpc, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: q, variables: v }), signal: AbortSignal.timeout(120000),
  });
  const d = await r.json();
  if (d?.errors) throw new Error("gql error: " + JSON.stringify(d.errors).slice(0, 300));
  return d.data;
}
async function getTip() {
  return Number((await gql("{ nodeStatus { tip { index } } }")).nodeStatus.tip.index);
}
async function getNonce(signerStr) {
  return BigInt((await gql("query($a:Address!){ transaction { nextTxNonce(address:$a) } }", { a: signerStr })).transaction.nextTxNonce);
}
async function readSlot(slot) {
  const d = await gql("query($a:Address!,$c:Address!){ state(address:$a,accountAddress:$c) }",
    { a: CFG.avatarAddress, c: CFG.slotAccount });
  const hex = d?.state;
  if (!hex) return null;
  const v = decode(Buffer.from(hex, "hex"));
  if (!Array.isArray(v) || !v[slot]) return null;
  const s = v[slot];
  if (typeof s?.entries !== "function") return null;
  const o = {};
  for (const [k, val] of s.entries()) o[String(k)] = val;
  const tip = await getTip();
  const start = Number(o.startBlockIndex || 0), unlock = Number(o.unlockBlockIndex || 0);
  return { slot, start, unlock, free: unlock <= tip, blocksToFree: Math.max(0, unlock - tip), hasResult: o.result != null };
}
async function readFoods() {
  // inventory account 0x1c -> { itemId: count }，只取 201xxx 食物
  const d = await gql("query($a:Address!,$c:Address!){ state(address:$a,accountAddress:$c) }",
    { a: CFG.avatarAddress, c: "0x000000000000000000000000000000000000001c" });
  const v = decode(Buffer.from(d.state, "hex"));
  const foods = {};
  for (const e of v) {
    if (typeof e?.entries !== "function") continue;
    let count = null, item = null;
    for (const [k, val] of e.entries()) {
      if (String(k) === "count") count = Number(val);
      if (String(k) === "item") item = val;
    }
    if (Array.isArray(item) && item.length > 1 && /^201\d{3}$/.test(String(item[1])))
      foods[String(item[1])] = (foods[String(item[1])] || 0) + (count || 0);
  }
  return foods;
}

function combAction(avatarBytes, recipeId, slot) {
  return new BencodexDictionary([
    ["type_id", "combination_consumable9"],
    ["values", new BencodexDictionary([
      ["a", avatarBytes], ["id", randomBytes(16)],
      ["r", String(recipeId)], ["s", String(slot)],
    ])],
  ]);
}
function rapidAction(avatarBytes, slot) {
  return new BencodexDictionary([
    ["type_id", "rapid_combination10"],
    ["values", new BencodexDictionary([
      ["a", avatarBytes], ["id", randomBytes(16)], ["s", [BigInt(slot)]],
    ])],
  ]);
}
async function submitTx({ account, pub, signer, nonce, action }) {
  const unsigned = {
    nonce, genesisHash: HEIMDALL_GENESIS_HASH, signer: signer.toBytes(),
    updatedAddresses: new Set(), actions: [action], publicKey: pub.toBytes("uncompressed"),
    timestamp: new Date(), gasLimit: 1n, maxGasPrice: fav(MEAD, 0.00001),
  };
  const signed = await signTx(unsigned, account);
  const payload = Buffer.from(encode(encodeSignedTx(signed))).toString("hex");
  const d = await gql("mutation($p:String!){ stageTransaction(payload:$p) }", { p: payload });
  return d.stageTransaction;
}
async function confirmTx(txId) {
  const q = "query($t:TxId!){ transaction { transactionResult(txId:$t){ txStatus blockIndex exceptionNames } } }";
  // 延长确认窗口：批量 stage 时链上区块生产(约8s/块)可能跟不上提交速度，
  // 交易会在 staging 停留多个块。30s 窗口太短，误判 PENDING 导致整条接力链停工。
  for (let i = 0; i < 45; i++) {
    try {
      const d = await gql(q, { t: txId });
      const r = d?.transaction?.transactionResult;
      if (r && ["SUCCESS", "FAILURE", "INVALID"].includes(r.txStatus) && r.blockIndex != null) return r;
    } catch (_) {}
    if (i < 44) await new Promise((r) => setTimeout(r, 2000));
  }
  return { txStatus: "PENDING" };
}

function buildQueue() {
  const q = JSON.parse(fs.readFileSync(QUEUE_PATH, "utf8"));
  return q;
}

async function main() {
  const queue = buildQueue();
  const todo = queue.slice(SKIP, SKIP + LIMIT);
  const slotState = await readSlot(SLOT);
  const tip = await getTip();
  log({ level: "info", msg: "单槽位捆绑启动", execute: EXECUTE, slot: SLOT,
        queueTotal: queue.length, skip: SKIP, todo: todo.length, batch: BATCH,
        tip, slotState });

  if (DRY) {
    const byRecipe = {};
    for (const x of todo) byRecipe[x.recipe] = (byRecipe[x.recipe] || 0) + 1;
    log({ level: "info", msg: "DRY-RUN（未提交）", recipes: byRecipe,
          note: "执行时先 rapid 释放 slot，再按 batch 提交 comb+rapid 对" });
    return;
  }

  const priv = ENV.NC_PRIVATE_KEY;
  if (!priv) throw new Error("缺少 NC_PRIVATE_KEY");
  const account = RawPrivateKey.fromHex(priv), pub = account.publicKey;
  const signer = Address.deriveFrom(pub);
  const avatarBytes = Buffer.from(CFG.avatarAddress.slice(2), "hex");

  // 步骤1：若目标槽被锁，先 rapid 释放（单笔，确认 SUCCESS）
  let st = await readSlot(SLOT);
  if (st && !st.free && st.hasResult) {
    let nonce = await getNonce(signer.toString());
    const rapidTx = await submitTx({ account, pub, signer, nonce, action: rapidAction(avatarBytes, SLOT) });
    log({ level: "info", msg: "释放目标槽 rapid 已提交", slot: SLOT, blocksToFree: st.blocksToFree, txId: rapidTx });
    const r = await confirmTx(rapidTx);
    log({ level: "info", msg: "释放结果", result: r });
    if (r.txStatus !== "SUCCESS") throw new Error("释放槽位 rapid 失败: " + JSON.stringify(r));
    st = await readSlot(SLOT);
    log({ level: "info", msg: "槽位释放后状态", slotState: st });
  }

  // 断点续做：读进度文件
  let done = 0;
  if (fs.existsSync(PROGRESS)) {
    try { done = Math.max(0, Number(JSON.parse(fs.readFileSync(PROGRESS, "utf8")).done) || 0); } catch (_) {}
  }
  const t0 = Date.now(), tip0 = tip;
  let failed = null;

  outer:
  for (let start = done; start < todo.length; start += BATCH) {
    // 预算检查：只在批次边界退出，保证 comb+rapid 配对完整、槽位不残留锁
    if (BUDGET_SEC > 0 && (Date.now() - t0) / 1000 >= BUDGET_SEC) {
      log({ level: "handoff", msg: "预算耗尽，正常交棒", done, total: todo.length,
            remaining: todo.length - done, budgetSec: BUDGET_SEC });
      return;
    }
    const end = Math.min(start + BATCH, todo.length);
    let nonce = await getNonce(signer.toString());
    const pending = [];
    log({ level: "info", msg: "批开始", from: start + SKIP, to: end - 1 + SKIP, batchNonce: String(nonce) });
    for (let i = start; i < end; i++) {
      const x = todo[i];
      const combTx = await submitTx({ account, pub, signer, nonce, action: combAction(avatarBytes, x.recipe, SLOT) });
      nonce += 1n;
      pending.push({ phase: "comb", i, item: x.item, recipe: x.recipe, txId: combTx });
      const rapidTx = await submitTx({ account, pub, signer, nonce, action: rapidAction(avatarBytes, SLOT) });
      nonce += 1n;
      pending.push({ phase: "rapid", i, item: x.item, txId: rapidTx });
      if (GAP_MS) await new Promise((r) => setTimeout(r, GAP_MS));
    }
    // 逐笔终态确认（只认 SUCCESS）
    // PENDING 不再当致命错误：交易已 stage、nonce 连续，晚到的 PENDING 多数会 SUCCESS
    // （实测那笔 PENDING 后来就是 SUCCESS）。若整批有未确认项，本批结束统一再等一轮，
    // 仍 PENDING 才交棒重规划（下一 job 从链上重算，已到账自动扣除，不会重复造）。
    const blocks = new Set();
    const stragglers = [];
    for (const p of pending) {
      const r = await confirmTx(p.txId);
      if (r.blockIndex != null) blocks.add(r.blockIndex);
      if (r.txStatus === "PENDING") { stragglers.push(p); continue; }
      if (r.txStatus !== "SUCCESS") { failed = { ...p, result: r, doneSoFar: end }; break outer; }
    }
    if (stragglers.length) {
      log({ level: "info", msg: "本批存在晚确认交易，二次复核", count: stragglers.length });
      for (const p of stragglers) {
        const r = await confirmTx(p.txId);
        if (r.blockIndex != null) blocks.add(r.blockIndex);
        if (r.txStatus !== "SUCCESS") { failed = { ...p, result: r, doneSoFar: end }; break outer; }
      }
    }
    log({ level: "diag", batchIndex: start, txCount: pending.length, distinctBlocks: blocks.size,
          blocks: [...blocks].sort((a,b)=>a-b) });
    done = end;
    fs.writeFileSync(PROGRESS, JSON.stringify({ done, total: todo.length, skip: SKIP,
      lastItem: todo[end - 1].item, lastRecipe: todo[end - 1].recipe, slot: SLOT }));
    const tipNow = await getTip();
    const sec = ((Date.now() - t0) / 1000).toFixed(0);
    log({ level: "progress", done, total: todo.length, queueIndexDone: end + SKIP,
          blocksUsed: tipNow - tip0, sec, itemsPerMin: (done / (sec / 60)).toFixed(1) });
  }
  const foods = await readFoods();
  log({ level: "result", msg: failed ? "提前停止" : "全部完成", done, total: todo.length, failed, foods });
  // 只要本 todo 没做完（预算耗尽之外的异常中止，或确认超时），也要交棒，
  // 由下一个 job 从链上重算续做。否则整条自接力链会静默断掉。
  if (failed && done < todo.length) {
    log({ level: "handoff", msg: "异常中止，交棒重规划", done, total: todo.length,
          remaining: todo.length - done, failed });
  }
}

main().catch((e) => { console.error("FATAL:", e?.stack || e); process.exit(1); });

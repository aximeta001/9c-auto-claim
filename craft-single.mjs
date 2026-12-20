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
// 多槽位模式：--slots 3,4,5,6,7（不传则退回单槽位 --slot）。
// 槽位彼此独立，且 rapid_combination10 的 s 是 List<int>，一笔 rapid 可同时快速结束多个槽位。
const SLOTS_ARG = args.includes("--slots") ? args[args.indexOf("--slots") + 1] : null;
const SLOTS = SLOTS_ARG
  ? [...new Set(SLOTS_ARG.split(",").map((x) => Math.trunc(Number(x))).filter((n) => Number.isFinite(n) && n >= 0 && n <= 7))]
  : [];
const LIMIT = Math.max(1, Math.trunc(numArg("--limit", 2000)));
const SKIP = Math.max(0, Math.trunc(numArg("--skip", 0)));
const BATCH = Math.max(1, Math.min(20, Math.trunc(numArg("--batch", 10))));
const GAP_MS = Math.max(0, numArg("--gap-ms", 300));
// 单 job 预算（秒）：到点后在批次边界正常退出并输出 HANDOFF，供 workflow 自接力。
// 留空/0 = 不限时（沙箱手动跑用）。GitHub 自接力时设一个小于 job timeout 的值。
const BUDGET_SEC = Math.max(0, Math.trunc(numArg("--budget-sec", 0)));
const QUEUE_PATH = args.includes("--queue") ? args[args.indexOf("--queue") + 1] : "/tmp/replan_queue2.json";
const PROGRESS = process.env.PROGRESS_PATH || "/tmp/craft_single_progress.json";
// 让车：日常/巡逻奖励领取窗口与制造共用同一 signer（nonce 冲突会两败俱伤）。
// 距解锁块 <= YIELD_BLOCKS 时暂停制造让日常先领；单次让车最多 YIELD_MAX_SEC 秒。
const YIELD_ENABLED = !args.includes("--no-yield");
const YIELD_BLOCKS = Math.max(0, Math.trunc(numArg("--yield-blocks", 15)));      // 15块≈2分钟
const YIELD_MAX_SEC = Math.max(0, Math.trunc(numArg("--yield-max-sec", 1500)));  // 单次最多等25分钟
const DAILY_INTERVAL = 2550n;   // DailyReward.cs
const PATROL_INTERVAL = 5400n;  // PatrolRewardSheet.csv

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

// ---- 让车：查 bnb 的日常/巡逻解锁块，进入窗口就暂停制造 ----
async function yieldState() {
  const d = await gql("query($a:Address!){ stateQuery { avatar(avatarAddress:$a){ dailyRewardReceivedIndex } } nodeStatus { tip { index } } }",
    { a: CFG.avatarAddress });
  const av = d?.stateQuery?.avatar;
  const tip = BigInt(d.nodeStatus.tip.index);
  const dailyRecv = av?.dailyRewardReceivedIndex == null ? null : BigInt(av.dailyRewardReceivedIndex);
  const dailyUnlock = dailyRecv == null ? null : dailyRecv + DAILY_INTERVAL;
  // 巡逻解锁块读不到链上权威值，退而求其次：用 mimir 最近一次成功领取 + 间隔。
  let patrolUnlock = null;
  try {
    const m = await fetch("https://mimir.nine-chronicles.dev/heimdall/graphql/", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "query($a:Address!){ transactions(filter:{avatarAddress:$a},take:200){ items{ blockIndex object{ txStatus actions{ typeId } } } } }",
        variables: { a: CFG.avatarAddress } }), signal: AbortSignal.timeout(20000),
    });
    const jd = await m.json();
    const items = jd?.data?.transactions?.items || [];
    const last = items.find((it) => it.object?.txStatus === "SUCCESS" &&
      (it.object?.actions || []).some((a) => a.typeId === "claim_patrol_reward"));
    if (last) patrolUnlock = BigInt(last.blockIndex) + PATROL_INTERVAL;
  } catch (_) {}
  // 窗口判定：解锁点已过但索引未刷新（已解锁待领取）也算窗口内，同样要让车。
  // 只排除「过期太久」的解锁点（>300块≈40分钟，说明该奖励本周期已领过/不适用）。
  const inWindow = (x) => x != null && x >= tip - 300n;
  const candidates = [dailyUnlock, patrolUnlock].filter(inWindow);
  // blocksLeft = 解锁点 - tip；已解锁未领时为负数（仍视为窗口内）。
  candidates.sort((a, b) => (a < b ? -1 : 1));
  const nearest = candidates[0] || null;
  return { tip, dailyUnlock, patrolUnlock, nearest,
           blocksLeft: nearest == null ? null : Number(nearest - tip) };
}

// 若临近日常/巡逻窗口则暂停制造，等领取完成（索引刷新、解锁块重置）后再继续。
// 返回本轮暂停的秒数（0 = 未让车）。
async function yieldForDaily() {
  if (!YIELD_ENABLED) return 0;
  let st;
  try { st = await yieldState(); } catch (_) { return 0; }  // 查询失败不阻塞制造
  if (st.blocksLeft == null || st.blocksLeft > YIELD_BLOCKS) return 0;
  const t0 = Date.now();
  log({ level: "yield", msg: "临近日常/巡逻窗口，暂停制造让车",
        blocksLeft: st.blocksLeft, dailyUnlock: st.dailyUnlock && String(st.dailyUnlock),
        patrolUnlock: st.patrolUnlock && String(st.patrolUnlock), tip: String(st.tip) });
  while ((Date.now() - t0) / 1000 < YIELD_MAX_SEC) {
    await new Promise((r) => setTimeout(r, 15000));
    let cur;
    try { cur = await yieldState(); } catch (_) { continue; }
    // 领取完成后索引刷新，最近解锁块会跳到下一个周期（blocksLeft 重新变大）。
    if (cur.blocksLeft == null || cur.blocksLeft > YIELD_BLOCKS) {
      const sec = ((Date.now() - t0) / 1000).toFixed(0);
      log({ level: "yield", msg: "日常窗口已过，恢复制造", waitedSec: sec, blocksLeft: cur.blocksLeft });
      return Number(sec);
    }
  }
  log({ level: "yield", msg: "让车超时，恢复制造（避免卡死）", waitedSec: YIELD_MAX_SEC });
  return YIELD_MAX_SEC;
}
async function readSlots() {
  const [d, tip] = await Promise.all([
    gql("query($a:Address!,$c:Address!){ state(address:$a,accountAddress:$c) }",
      { a: CFG.avatarAddress, c: CFG.slotAccount }),
    getTip(),
  ]);
  const hex = d?.state;
  if (!hex) return [];
  const v = decode(Buffer.from(hex, "hex"));
  if (!Array.isArray(v)) return [];
  const out = [];
  for (let slot = 0; slot < v.length; slot++) {
    const s = v[slot];
    if (typeof s?.entries !== "function") continue;
    const o = {};
    for (const [k, val] of s.entries()) o[String(k)] = val;
    const start = Number(o.startBlockIndex || 0), unlock = Number(o.unlockBlockIndex || 0);
    const isUnlocked = o.isUnlocked === true || slot < 4; // 0-3 默认解锁
    out.push({ slot, start, unlock, isUnlocked,
      free: unlock <= tip, blocksToFree: Math.max(0, unlock - tip), hasResult: o.result != null });
  }
  return out;
}
async function readSlot(slot) {
  const arr = await readSlots();
  return arr.find((x) => x.slot === slot) || null;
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

// 启动时检查目标槽位：被占用（unlock > tip）的槽位尝试批量 rapid 释放。
// 若残留的是上一轮取消留下的半截制造，rapid 可能失败（已自然完成/待确认），重读重试。
async function prepareSlots(want, ctx) {
  const { account, pub, signer, avatarBytes } = ctx;
  for (let attempt = 0; attempt < 12; attempt++) {
    const all = await readSlots();
    const info = want.map((i) => all.find((x) => x.slot === i)).filter(Boolean);
    const unlocked = info.filter((x) => x.isUnlocked);
    const busy = unlocked.filter((x) => !x.free);
    if (busy.length === 0) return unlocked.map((x) => x.slot);
    const releasable = busy.filter((x) => x.hasResult);
    if (releasable.length) {
      const nonce = await getNonce(signer.toString());
      const tx = await submitTx({ account, pub, signer, nonce,
        action: rapidAction(avatarBytes, releasable.map((x) => x.slot)) });
      const r = await confirmTx(tx);
      log({ level: "info", msg: "启动释放占用槽位", slots: releasable.map((x) => x.slot), result: r });
      if (r.txStatus === "SUCCESS") continue;
    }
    await new Promise((r) => setTimeout(r, 8000));
  }
  const all = await readSlots();
  return want.filter((i) => { const x = all.find((y) => y.slot === i); return x && x.isUnlocked && x.free; });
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
function rapidAction(avatarBytes, slots) {
  const list = Array.isArray(slots) ? slots : [slots];
  return new BencodexDictionary([
    ["type_id", "rapid_combination10"],
    ["values", new BencodexDictionary([
      ["a", avatarBytes], ["id", randomBytes(16)],
      // Lib9c RapidCombination.slotIndexList 是 List<int>：可一笔 rapid 同时结束多个槽位
      ["s", list.map((x) => BigInt(x))],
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
  const wantedSlots = SLOTS.length ? SLOTS : [SLOT];
  const tip = await getTip();
  const allSlotsNow = await readSlots();
  const slotStates = wantedSlots.map((i) => allSlotsNow.find((x) => x.slot === i)).filter(Boolean);
  log({ level: "info", msg: "捆绑制造启动", execute: EXECUTE, slots: wantedSlots,
        queueTotal: queue.length, skip: SKIP, todo: todo.length, batch: BATCH,
        tip, slotStates });

  if (DRY) {
    const byRecipe = {};
    for (const x of todo) byRecipe[x.recipe] = (byRecipe[x.recipe] || 0) + 1;
    log({ level: "info", msg: "DRY-RUN（未提交）", recipes: byRecipe,
          note: "执行时每轮：各槽位依次 comb，再 1 笔 rapid 批量结束该轮所有槽位" });
    return;
  }

  const priv = ENV.NC_PRIVATE_KEY;
  if (!priv) throw new Error("缺少 NC_PRIVATE_KEY");
  const account = RawPrivateKey.fromHex(priv), pub = account.publicKey;
  const signer = Address.deriveFrom(pub);
  const avatarBytes = Buffer.from(CFG.avatarAddress.slice(2), "hex");

  // 步骤1：准备槽位（被占用的先批量 rapid 释放；未解锁/不可用的自动剔除）
  const ACTIVE = await prepareSlots(wantedSlots, { account, pub, signer, avatarBytes });
  if (!ACTIVE.length) {
    log({ level: "handoff", msg: "没有可用槽位，交棒重试" });
    return;
  }
  const K = ACTIVE.length;
  // 每批覆盖约 BATCH 件：由 CYCLES 个「K 件一轮」组成，每轮 K 笔 comb + 1 笔批量 rapid
  const CYCLES = Math.max(1, Math.floor(BATCH / K));
  log({ level: "info", msg: "槽位就绪", active: ACTIVE, cyclesPerBatch: CYCLES,
        txPerBatch: CYCLES * (K + 1) });

  // 断点续做：读进度文件
  let done = 0;
  if (fs.existsSync(PROGRESS)) {
    try { done = Math.max(0, Number(JSON.parse(fs.readFileSync(PROGRESS, "utf8")).done) || 0); } catch (_) {}
  }
  const t0 = Date.now(), tip0 = tip;
  let failed = null;

  outer:
  for (let start = done; start < todo.length; start += CYCLES * K) {
    // 预算检查：只在批次边界退出，保证 comb+rapid 配对完整、槽位不残留锁
    if (BUDGET_SEC > 0 && (Date.now() - t0) / 1000 >= BUDGET_SEC) {
      log({ level: "handoff", msg: "预算耗尽，正常交棒", done, total: todo.length,
            remaining: todo.length - done, budgetSec: BUDGET_SEC });
      return;
    }
    // 让车：临近日常/巡逻领取窗口时暂停制造，避免与该 signer 的日常交易抢 nonce
    await yieldForDaily();
    const end = Math.min(start + CYCLES * K, todo.length);
    // 让车后重新取 nonce（等待期间可能有别的交易提交）
    let nonce = await getNonce(signer.toString());
    const pending = [];
    log({ level: "info", msg: "批开始", from: start + SKIP, to: end - 1 + SKIP,
          batchNonce: String(nonce), slots: ACTIVE });
    // 按轮提交：每轮先依次 comb 各槽位（链上每笔交易只能 1 个 action，comb 也只能单槽），
    // 再用 1 笔 rapid 把这轮所有槽位一起快速结束（rapid_combination10 的 s 是槽位数组）。
    for (let cs = start; cs < end; cs += K) {
      const ce = Math.min(cs + K, end);
      const slotsUsed = ACTIVE.slice(0, ce - cs);
      for (let j = cs; j < ce; j++) {
        const x = todo[j];
        const slot = slotsUsed[j - cs];
        const combTx = await submitTx({ account, pub, signer, nonce, action: combAction(avatarBytes, x.recipe, slot) });
        nonce += 1n;
        pending.push({ phase: "comb", i: j, slot, item: x.item, recipe: x.recipe, txId: combTx });
        if (GAP_MS) await new Promise((r) => setTimeout(r, GAP_MS));
      }
      const rapidTx = await submitTx({ account, pub, signer, nonce, action: rapidAction(avatarBytes, slotsUsed) });
      nonce += 1n;
      pending.push({ phase: "rapid", slots: slotsUsed, i: ce - 1, txId: rapidTx });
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
      lastItem: todo[end - 1].item, lastRecipe: todo[end - 1].recipe, slots: ACTIVE }));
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

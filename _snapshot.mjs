#!/usr/bin/env node
/**
 * 食物收藏任务：链上实时快照（纯只读，一次 GraphQL 请求拿全部数据，避免 429）
 * 输出 /tmp/snapshot.json:
 *   tip, nonce, activeCollections[], foods{}, materials{}, slots[{slot,startBlock,unlockBlock,recipeId,phase}]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, BencodexDictionary } from "@planetarium/bencodex";
import { RawPrivateKey, Address } from "@planetarium/account";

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
const AV = ENV.NC_AVATAR || "0xAC9D450C69dF27ee290C90EC61c4B76154b0A21c";
const HP = "https://heimdall-rpc-1.nine-chronicles.com/graphql";
const A_COL = "0x000000000000000000000000000000000000001f";
const A_INV = "0x000000000000000000000000000000000000001c";
const A_SLOT = "0x0000000000000000000000000000000000000024";

function signerAddr() {
  if (!ENV.NC_PRIVATE_KEY) return null;
  try { return Address.deriveFrom(RawPrivateKey.fromHex(ENV.NC_PRIVATE_KEY).publicKey).toString(); }
  catch { return null; }
}
const SIGNER = signerAddr();

async function gql(q, v) {
  const r = await fetch(HP, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: q, variables: v }), signal: AbortSignal.timeout(120000),
  });
  const d = await r.json();
  if (d?.errors) throw new Error("gql error: " + JSON.stringify(d.errors).slice(0, 500));
  return d.data;
}

function isDict(x) { return x && typeof x.entries === "function"; }

// 解码激活收藏 ID
function decodeCollections(hex) {
  let ids = [];
  if (!hex) return ids;
  const v = decode(Buffer.from(hex, "hex"));
  if (v instanceof Map) {
    for (const [k, val] of v) if (String(k).includes("id") && Array.isArray(val)) ids = val.map(Number);
  } else if (Array.isArray(v)) {
    for (const el of v) if (Array.isArray(el) && el.length > 10) { ids = el.map(Number); break; }
  }
  return ids;
}

// 解码库存 -> { itemId: count }
function decodeInventory(hex) {
  const out = {};
  if (!hex) return out;
  const v = decode(Buffer.from(hex, "hex"));
  if (!Array.isArray(v)) return out;
  for (const e of v) {
    if (!isDict(e)) continue;
    let count = null, item = null;
    for (const [k, val] of e.entries()) {
      if (String(k) === "count") count = Number(val);
      if (String(k) === "item") item = val;
    }
    if (Array.isArray(item) && item.length > 1) {
      const iid = String(item[1]);
      out[iid] = (out[iid] || 0) + (count || 0);
    }
  }
  return out;
}

// 解码槽位 -> [{slot,startBlock,unlockBlock,recipeId,phase}]
function decodeSlots(hex, tip) {
  const out = [];
  if (!hex) return out;
  const v = decode(Buffer.from(hex, "hex"));
  if (!Array.isArray(v)) return out;
  for (let i = 0; i < v.length; i++) {
    const s = v[i];
    if (s == null) { out.push({ slot: i, empty: true }); continue; }
    if (!isDict(s)) { out.push({ slot: i, unknown: true }); continue; }
    let startBlock = 0, unlockBlock = 0, recipeId = null;
    for (const [k, val] of s.entries()) {
      const kk = String(k);
      if (kk === "startBlockIndex") startBlock = Number(val);
      if (kk === "unlockBlockIndex") unlockBlock = Number(val);
      if (kk === "recipeId") recipeId = String(val);
    }
    out.push({
      slot: i, startBlock, unlockBlock, recipeId,
      phase: unlockBlock > tip ? "crafting" : "free",
      blocksToFree: Math.max(0, unlockBlock - tip),
    });
  }
  return out;
}

const t0 = Date.now();
const q = `query($a:Address!,$c1:Address!,$c2:Address!,$c3:Address!,$sg:Address!){
  nodeStatus { tip { index } }
  col: state(address:$a,accountAddress:$c1)
  inv: state(address:$a,accountAddress:$c2)
  slt: state(address:$a,accountAddress:$c3)
  transaction { nextTxNonce(address:$sg) }
}`;
const vars = { a: AV, c1: A_COL, c2: A_INV, c3: A_SLOT, sg: SIGNER || AV };
const d = await gql(q, vars);
const tip = Number(d.nodeStatus.tip.index);
const nonce = d.transaction?.nextTxNonce != null ? String(d.transaction.nextTxNonce) : null;

const active = decodeCollections(d.col);
const inv = decodeInventory(d.inv);
const materials = {}, foods = {};
for (const [iid, cnt] of Object.entries(inv)) {
  if (/^30\d{4}$/.test(iid) || iid === "800202" || iid === "400000") materials[iid] = cnt;
  if (/^201\d{3}$/.test(iid)) foods[iid] = cnt;
}
const slots = decodeSlots(d.slt, tip);

const snap = {
  readAt: new Date().toISOString(), tip, nonce, signer: SIGNER,
  activeCollectionCount: active.length, activeCollections: active,
  foods, materials, slots,
};
const SNAP_OUT = ENV.SNAP_OUT || "/tmp/snapshot.json";
fs.writeFileSync(SNAP_OUT, JSON.stringify(snap));
console.log("SNAPSHOT_OK", JSON.stringify({
  tip, nonce, signer: SIGNER, activeCollections: active.length,
  foodsCount: Object.keys(foods).length, materialCount: Object.keys(materials).length,
  slots: slots.map(s => s.empty ? `slot${s.slot}:空` :
    `slot${s.slot}:${s.phase} unlock=${s.unlockBlock} 还需${s.blocksToFree}块 recipe=${s.recipeId || '-'}`),
  elapsedMs: Date.now() - t0,
}, null, 2));

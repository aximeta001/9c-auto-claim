#!/usr/bin/env node
/**
 * 9C World Boss (WB) 自动战斗 —— Heimdall，deployed to GitHub Actions.
 *
 * 策略（经用户 2026-11-20/21 定、2026-12-20 大改，全部来自 Lib9c 源码 + 主网链上表核实）：
 *   · 三档战斗节奏（用户 2026-12-20 定，替代旧两阶段）：
 *     [rush]   boss < 30          —— 早期跳级快（实测1~20级约每级8~11秒），每8秒连续打一笔、不看升级，
 *       确保不漏任何一级奖励（链上单地址物理上限=每块1笔≈8秒）。
 *     [steady] 30 ≤ boss < 50     —— 每8秒打一笔、不看升级（2026-12-22 从16秒统一到8秒；
 *       漏洞模式不扣票/NCG，无降频必要）。
 *     [kill]   boss ≥ 50          —— 击杀奖励阶段：源码 raid7 击杀奖励唯一触发条件
 *       `if (raiderState.LatestBossLevel < bossState.Level)`。盯 boss 升级才打、水位防链上滞后重复打同一级。
 *       2026-12-22: 轮询 15s→8s——boss 由全服推动会连跳（52→55 漏 53/54），8s 更快发现升级、减少漏级；
 *       未升级不提交，故不增加交易数。
 *     [final]  boss ≥ 300 且 latest < 300 —— 用户 2026-12-22 澄清「300级停=把300级也打了」：
 *       300 级是 WorldBossGlobalHPSheet 最后一级，打穿后 HP 重置但等级不升，故只在 latest<300 时
 *       连续打穿，结算内部领掉 299 级击杀奖励；300 级那条记录按源码是永久"引子"（key<300 才可领）。
 *     [cap]    boss ≥ 300 且 latest ≥ 300 —— 300 级已打过【停手】，本季不再打 rank 伤害占比阶段
 *       （后期自行规划次数）；如需临时启动 300+ 战斗，传 --force-rank 进入 rank 连续打。
 *   · 扫货链：进入 --watch 后进程内按档动态轮询（rush 8s / steady 16s / kill 15s），
 *     打完 SUCCESS 不退出、全程不断链。漏洞模式 p=true 不扣票/NCG，多打无所谓；本地水位
 *     handledLevel 只在 kill 阶段防链上滞后重复打同一级；预算耗尽 normal 交棒无缝续接。
 *     硬停止仅四类：赛季末 / 空档 / 死锁 / 300级停手（买满40已删，见下）。
 *   · 门票（用户 2026-12-20 改）：一律 NCG 买票（PayNcg=true，漏洞模式不扣票/NCG），
 *     【脚本不碰免费票】，免费票留给用户自己打；仅 --use-free-ticket 才回退免费票优先。
 *     【不再有"买满40停止"】——漏洞模式 p=true 根本不扣 NCG，买满无意义；
 *     票价护栏（读不到表/票价异常不买票）保留作安全网，防止漏洞万一失效时按异常票价扣费。
 *   · 首次入场水晶：由 raid7 action 服务端自动扣（entranceFee×level² crystal），脚本不额外构造。
 *   · 只打不领（2026-11-22 事故后铁律）：绝不提交任何 claim action——既不手动 claim
 *     击杀奖励，也不 claim 排名奖励。真相：raid7 战斗结算内部 SetWorldBossKillReward
 *     已【自动】领掉所有 level<boss.level 的击杀奖励，并留下一条未领"引子"。
 *     单独 claim 会把引子领光 → rewardRecord 全 claimed=true → 下次 raid7 结算
 *     IsClaimable(boss.level)=false → 抛 InvalidClaimException → 整笔战斗永久 FAILURE（死锁）。
 *     本赛季37已因此死锁。故本脚本永远只提交 raid7，一个 claim 都不发。
 *   · 赛季：默认自动跟随链上当前 raidId（跨赛季无需改代码）；仅显式 --season N 才锁定。
 *   · 启动门控：tip < --arm-block 秒退（0=关闭门控）。
 *   · 装备（用户 2026-12-20 大改）：默认【现场读当前穿戴】，与冒险/竞技场一致——
 *     avatar.inventory 中 equipped=true 的 6 件常规装备(武器/甲/腰带/项链/戒指×2)，
 *     气场按 itemId=10670003 (Barrage Aura) 取最高级实例，魔典按 itemId=10780009 (SPD Gri(S)) 取最高级实例，
 *     共 8 件 equipment。时装取 equipped=true 的 1~2 件（有 1 件被卖→空一个无所谓，不强求2件）。
 *     绝不再复用上赛季 SUCCESS 模板的 c/e/r/f——那套含已卖时装，是"战斗没开始"的根因之一；
 *     --use-success-template 可应急回退。现场读取失败/不全 → 复用上期 LOADOUT_BASELINE 基线（自愈，不卡住）。
 *     符文沿用【上赛季 SUCCESS 模板】槽位——冒险/Raid 两模式符文不通用，绝不用实时冒险符文。
 *   · 首战S级通关校验（用户 2026-12-20 改软校验 + 自愈）：首场打完读 highScore，
 *     达到 S 级门槛即通关继续；不达标 → 自愈：自动把爆伤武器 20160001 换成 9 级剑 10191000
 *     重试一轮；换剑后仍不达标 → 按用户要求【继续打、不停止】（软校验，绝不硬停手）。
 *     S 级门槛 13,971,857,028(本赛季新值) / 18,771,857,028(上赛季值)，出现任一即达标，
 *     统一取较低者 139.7亿 判定。得分读自 Mimir(worldBossRaider.highScore=Long 64位，精确)；
 *     Heimdall 的 highScore 是32位Int会溢出，【绝不用"溢出"当通关】。
 *   · 自愈（用户铁律"战斗没开始要自己修复、不要一直等"）：derive 已按 Lib9c 用 HMACSHA1；
 *     装备读取失败回退基线；交易失败读异常名诊断——装备/符文 GUID 失效则下轮强制现场重读，
 *     击杀奖励 InvalidClaimException 死锁则停手。
 *
 * 运行时护栏（防止理解偏差浪费水晶/NCG）：
 *   · cachedSheet(WorldBossListSheet) 校验当前赛季 ticket_price=1、additional=0、max=40 才允许买票；
 *     读不到或不符 → 只打免费票，不买（尊重「不是 1NCG 递增就暂不操作」）。
 *   · GameConfig 校验战斗间隔 worldboss_required_interval。
 *   · 赛季空档 / raidId 读不到 → 跳过，绝不盲打；显式锁定赛季时非目标赛季也跳过。
 *   · 私钥 signer 必须等于 avatar 的 agentAddress。
 *   · 交易终态只认 SUCCESS / FAILURE / INVALID，且须带 blockIndex（跨节点复核，杜绝伪 INVALID）。
 *
 * 静默运行：仅 JSON 日志到 stdout，不推送任何通知。
 * 密钥：仅从 .env（runner 内由 keystore Secrets 临时解密生成），绝不落盘提交。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac, randomBytes } from "node:crypto";
import { RawPrivateKey, Address } from "@planetarium/account";
import { signTx, encodeSignedTx } from "@planetarium/tx";
import { encode, decode, BencodexDictionary } from "@planetarium/bencodex";
import { MEAD, fav, HEIMDALL_GENESIS_HASH } from "@planetarium/lib9c";

// ---------------- 配置 ----------------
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
  privateKey: ENV.NC_PRIVATE_KEY || "",
  // 2027-01-02 修复：heimdall6 超时 / heimdall7 502 时，若把死节点放前面，
  // 每次 gqlRpc 都要白等 45s×2 才轮到可用节点，3 笔战斗耗时 20 分钟。
  // 把主节点 heimdall-rpc-1 放首位；另两个仅作主节点失败时的兜底。
  statusRpc: "https://heimdall-rpc-1.nine-chronicles.com/graphql",
  rpcUrls: [
    "https://heimdall-rpc-1.nine-chronicles.com/graphql",
    "https://heimdall6.9capi.com/graphql",
    "https://heimdall7.9capi.com/graphql",
  ],
  mimir: "https://mimir.nine-chronicles.dev/heimdall/graphql/",
  confirmTries: 40,
  confirmIntervalMs: 1500, // 2026-12-22 方案2：确认轮询 5s→1.5s，落块后更快进入下一轮（40×1.5s≈60s 超时）
};

const MAIN_AVATAR = "0xAC9D450C69dF27ee290C90EC61c4B76154b0A21c";
const AVATAR = ENV.NC_AVATAR || MAIN_AVATAR;
const TYPE_ID = "raid7";
// Lib9c Addresses.GetWorldBossAddress 派生用的常量地址（0x...15）
const RAID_CONST = "0x0000000000000000000000000000000000000015";
// 赛季跟随：默认 0 = 自动跟随链上当前 raidId（2026-11-23 起，跨赛季无需改代码）。
// 仅当显式传 --season N（N>0）时才锁定到指定赛季（应急/调试用）。
const SEASON_DEFAULT = 0;
const TICKET_PRICE_EXPECT = 1;
const ADDITIONAL_PRICE_EXPECT = 0;
const MAX_PURCHASE_EXPECT = 40;
// S级通关门槛（用户 2026-12-20 确认）：图片实测 13,971,857,028(139.7亿) 是本赛季新值，
// 上赛季为 18,771,857,028(187亿)。用户原话「出现这两个数字其中之一基本可判定达到S级」。
// 取较低者 139.7亿 为门槛：新赛季打到达标，旧赛季187亿也≥此门槛，两种情况都覆盖。
// 首场 highScore >= 此值 = 打穿全部 wave = S级通关（软校验，详见 judgeFirstBattleClear）。
const S_CLEAR_SCORE = 13971857028;
const S_CLEAR_SCORE_PREV = 18771857028;
// 赛季末保留余量：tip 超过 end - END_BUFFER 就停止开新战斗（避免打空、浪费票）
const END_BUFFER = 1;
// ── 旧基线快照（仅供日志参照，不用于拦截）──
// 2026-11-21 从上赛季链上实时 equipped 导出（.NET Guid 字节序）。
// 用户随后卖/升级/换装，实时装备与它不同是正常的；脚本一律用实时装备，
// 装备对错由"首战 S 级通关"裁决，绝不拿这份旧快照卡住。runeSlots 仍用于模板一致性自检。
const LOADOUT_BASELINE = {
  equipments: [
    "84afc54e6d44d840948afc3089a24799", "5b14eb0589978444bde7de19f329b8a9",
    "eba24ec67f4e5c44acf718c40594835b", "2a9b1888b279d449a8864952c3405714",
    "a44d5b8d516e95418c834092994f8336", "78cc60679f7f1b49992732ed5b090eb7",
    "15ff826d104458439d02a19bbf2a66fc", "cf5f2258713bc94e943078cfa84e8cbc",
  ],
  // 当前穿戴时装 2 件（equipped=true）的 .NET Guid，仅日志参照
  costumes: [
    "3c07374778009e42bfa10a16854b5b34", "3dbdcb4788e4ea4aa7a8bfc396c12cb9",
  ],
  // 历史 SUCCESS 模板符文槽（slot:runeId）
  runeSlots: [[0,10047],[1,30001],[3,10055],[4,10051],[6,10052],[7,10003],[8,10056],[9,10013]],
};

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const ONCE = args.includes("--once");
const WATCH = args.includes("--watch");
const SELF_TEST = args.includes("--self-test");
const BUILD_TEST = args.includes("--build-test");
// 首战 S 级通关校验开关（用户 2026-12-22 定：默认关闭）。
// 用户当前装备已经实测 S 级，只要不换装备就一直是 S 级，无需每赛季首战读 highScore 校验、
// 更无需自动换剑（避免读分异常/误换剑导致战斗中断）。仅 --loadout-guard 显式开启时才校验。
const LOADOUT_GUARD = args.includes("--loadout-guard");
// 2026-11-22 事故后：自动领取代码已【彻底删除】，脚本永不提交任何 claim action。
// 击杀奖励由 raid7 战斗结算内部自动领取；单独 claim 会领光引子导致永久死锁（详见文件头）。
const numArg = (flag, def) => {
  const i = args.indexOf(flag);
  if (i < 0) return def;
  const n = Number(args[i + 1]);
  return Number.isFinite(n) ? n : def;
};
// 按次数连续战斗（用户 2026-12-29 定，类似 AB Sweep）：
//   --battles N = 纯手动批量打 N 笔就退出，不常驻、不接力、不核对等级/升级，
//   仅受链上物理间隔（worldboss_required_interval≈每块1笔≈8s）与票价/赛季末/死锁安全护栏约束。
//   漏洞模式 p=true 且 remain≥1 → 不扣 NCG、不消耗免费票。300 级后照样连续打。
const BATTLES = Math.max(0, Math.trunc(numArg("--battles", 0)));
const SWEEP = BATTLES > 0;
// SEASON=0 表示跟随链上 raidId；>0 表示显式锁定该赛季。
const SEASON = Math.max(0, Math.trunc(numArg("--season", SEASON_DEFAULT)));
// 启动门控：tip 到达 ARM_BLOCK 才真正开始打（用户要求约 11889221 之后）。ARM_BLOCK=0 关闭。
const ARM_BLOCK = Math.max(0, Math.trunc(numArg("--arm-block", 0)));
// 轮询间隔：按 boss 等级判定，等级由全球玩家推动。
// 2026-12-22 改造：kill 阶段盯升级从 15s 缩短到 8s——boss 由全服共同推动，可能在两次
// 轮询间连跳多级（52→55），15s 会漏掉中间级（53/54）。8s 是全物理上限（单 signer 每块1笔≈8s），
// 更快发现升级、减少连跳漏级；且 boss 未升级时不提交，不会增加交易数。
const GAP_MS = Math.max(8000, numArg("--gap-ms", 8000));
// 单个 job 长驻预算，单位「秒」，默认 5.5h（< 6h 上限），耗尽交棒。
const MAX_WATCH_MS = Math.max(10, numArg("--max-watch-seconds", 330 * 60)) * 1000;
// 扫货链：同一 boss 等级连续战斗失败(FAILURE/INVALID)达此次数就跳过该级、等下次升级，
// 防止漏洞模式下对同一级无限重刷失败交易（虽不扣票/NCG，仍白耗 gas 与 runner 时间）。
const MAX_LEVEL_RETRY = Math.max(1, Math.trunc(numArg("--max-level-retry", 3)));
// ── 战斗节奏分档（用户 2026-12-20 最终确认）──
// 早期等级跳得快（实测赛季37：1~20级约每级8~11秒），必须连续打才不漏级；
// 2026-12-22 统一为 8 秒（漏洞模式不扣票/NCG，无降频必要；8s 是单地址物理上限）。
//   [rush]   boss < 30   —— 连续打，每 8 秒一笔（链上单地址物理上限），不看是否升级
//   [steady] 30 ≤ boss < 50 —— 每 8 秒一笔，不看是否升级
//   [kill]   boss ≥ 50   —— 盯 boss 升级才打，GAP_MS(8s) 轮询（boss 全服推动会连跳，需快速发现升级）
const RUSH_LEVEL = Math.max(1, Math.trunc(numArg("--rush-level", 30)));
const STEADY_LEVEL = Math.max(1, Math.trunc(numArg("--steady-level", 50)));
const RUSH_GAP_MS = Math.max(8000, Math.trunc(numArg("--rush-gap-ms", 8000)));    // 早期连续打
const STEADY_GAP_MS = Math.max(8000, Math.trunc(numArg("--steady-gap-ms", 8000))); // 2026-12-22: 中期16秒→8秒，与全程统一（漏洞模式不扣票/NCG，无降频必要）
// 300 级最终等级（用户 2026-12-22 澄清：「300级停」= 把 300 级也打了）：
// 300 是 HP 表最后一级，打穿只重置 HP、不升 301；击杀奖励 IsClaimable(level) 只认 key<level，
// 故 300 级那条是永久引子，实际可领到 299 级。判定：boss≥300 且 latest<300 连续打穿（[final]），
// latest≥300 即停手（[cap]），不再空转刷 rank 伤害。如需临时启动，传 --force-rank。
const RANK_PHASE_LEVEL = Math.max(1, Math.trunc(numArg("--rank-phase-level", 300)));
const FINAL_LEVEL = RANK_PHASE_LEVEL; // 300：最终等级
const FORCE_RANK = args.includes("--force-rank");

// ── 赛季开赛预热等待（用户 2026-12-20 新要求）──
// 赛季起始块是确定的（38季=12214301），远场没必要每5分钟密集探测；临近开赛才高频轮巡。
// 两层配合：
//   · workflow gate 层：远场（距开始 > FAR_SKIP_BLOCKS）整个 job 秒退、不 checkout/不解密钥；
//     近场（≤ NEAR_WINDOW_BLOCKS）才拉起 watch。
//   · 脚本层 --wait-start：进入后若赛季尚未开（raidId 读不到），按剩余块数分档轮询：
//       距开始 > NEAR_WINDOW_BLOCKS → 每 FAR_GAP_MS 探测（低频，默认60s）；
//       距开始 ≤ NEAR_WINDOW_BLOCKS → 每 NEAR_GAP_MS 探测（默认15s，用户要求）；
//       一旦读到 raidId（开赛）→ 立即切入三档战斗，无缝衔接，不错过开赛。
const WAIT_START = args.includes("--wait-start");
// 赛季起始块（0=未知/不启用预热判定，仅靠 raidId 自身；由 workflow 注入）。
const SEASON_START_BLOCK = Math.max(0, Math.trunc(numArg("--season-start-block", 0)));
// 近场窗口块数：8s/块 → 15分钟≈112块。默认 120 块 ≈ 16 分钟，确保进窗口后有时间拉起 watch。
const NEAR_WINDOW_BLOCKS = Math.max(1, Math.trunc(numArg("--near-window-blocks", 120)));
// 远场"直接跳过"阈值块数：距开始超过它，连预热都不做（gate 层用；脚本层也据此低频）。
const FAR_SKIP_BLOCKS = Math.max(NEAR_WINDOW_BLOCKS, Math.trunc(numArg("--far-skip-blocks", 100000)));
const NEAR_GAP_MS = Math.max(1000, numArg("--near-gap-ms", 15000));   // 近场每15秒轮巡（用户要求）
const FAR_GAP_MS = Math.max(1000, numArg("--far-gap-ms", 300000));    // 远场低频兜底（5分钟，GitHub schedule不可靠时靠预热链覆盖）
// 开赛诊断：过了起始块仍读不到 raidId 达此块数就告警（自愈诊断，默认 60 块≈8分钟）
const START_DIAG_BLOCKS = Math.max(1, Math.trunc(numArg("--start-diag-blocks", 60)));
// 预热独立预算（秒）：与战斗预算分开计，避免预热吃掉蹲守时间。默认30分钟足够覆盖近场窗口。
const MAX_PREWARM_MS = Math.max(10, numArg("--max-prewarm-seconds", 30 * 60)) * 1000;

// 历史 raid7 SUCCESS 模板（block 11704772，第35期；含符文槽配置——GraphQL 无法直读 Raid 槽）
const TEMPLATE_RAW = "6475373a747970655f696475353a726169643775363a76616c7565736475313a6132303aac9d450c69df27ee290c90ec61c4b76154b0a21c75313a636c31363a3c07374778009e42bfa10a16854b5b3431363a3c07374778009e42bfa10a16854b5b3431363a124e4f4bdb116346bd68bcb86b8d301b31363a47695f4fb8c7a4449ca7c9b99891790b31363a6619635e7b72d3479fda8675f64a366e31363a12338ec56f2f2a499c1c1d5d8332666c6575313a656c31363a84afc54e6d44d840948afc3089a2479931363aeba24ec67f4e5c44acf718c40594835b31363a2a9b1888b279d449a8864952c340571431363aa44d5b8d516e95418c834092994f833631363a656ba3105d2d53419c2709151d1877c131363a78cc60679f7f1b49992732ed5b090eb731363a10279dce80a38b4390bbc01ab03ba71431363acf5f2258713bc94e943078cfa84e8cbc6575313a666c6575323a696431363a00af215d8453a9469c5196779a95bdd475313a706675313a726c6c75313a3075353a3130303437656c75313a3175353a3330303031656c75313a3375353a3130303535656c75313a3475353a3130303531656c75313a3675353a3130303532656c75313a3775353a3130303033656c75313a3875353a3130303536656c75313a3975353a313030313365656565";

// ---------------- 通用工具 ----------------
async function gql(url, query, variables = {}, timeoutMs = 45000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "9c-world-boss/1.0" },
      body: JSON.stringify({ query, variables }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}
async function gqlRpc(query, variables = {}) {
  let lastErr;
  for (const url of CFG.rpcUrls) {
    try {
      const d = await gql(url, query, variables);
      if (d.errors) throw new Error(d.errors[0].message.slice(0, 160));
      return { ...d, _url: url };
    } catch (e) { lastErr = e; }
  }
  throw new Error(`所有 RPC 均失败: ${lastErr?.message}`);
}
// 2026-12-22 修复：链上 Long 字段偶尔以 BigInt 进入日志对象，直接 JSON.stringify 会抛
// "Do not know how to serialize a BigInt" 让整个 job 以 exit 1 崩溃（赛季38开赛实测）。
// 统一 replacer：安全整数转 Number，其余转字符串，绝不让日志反过来杀死战斗进程。
function safeJson(obj) {
  return JSON.stringify(obj, (_, v) =>
    typeof v === "bigint"
      ? (v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString())
      : v);
}
function log(obj) {
  console.log(safeJson({ ts: new Date().toISOString(), ...obj }));
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function isTerminalTxStatus(s) { return s === "SUCCESS" || s === "FAILURE" || s === "INVALID"; }
function isConfirmedTerminal(r) {
  if (!r || !isTerminalTxStatus(r.txStatus)) return false;
  return r.blockIndex != null && r.blockIndex !== "";
}

// 扫货链：把一次 runOnce 的 out.result 归类，决定本次 job 是「硬停止」还是「继续蹲」。
// 只有四类属于硬停止（停 job、不接力）：赛季级终态、用户手动演练、主动 dry-run、300级打穿后停手(≥301)。
// 战斗成功 / 未定论 / 失败 / 等待升级 一律继续蹲守下一轮。
// 干净拆成纯函数便于离线自测，防止又把"打一笔就停"的旧逻辑带回来。
// 第二参数 ctx（可选）：{ seasonStarted } —— 已确认开赛的节点抽风型 gap 不再硬停（自愈），继续蹲。
function watchStopCode(result, ctx = {}) {
  const r = result || "";
  const seasonStarted = ctx.seasonStarted === true;
  // 赛季级终态：赛季末 / 赛季不符 / 死锁 / 300级打穿后停手 —— 停，不接力。
  // gap（空档）单独处理：未开赛时视为赛季空档硬停；但一旦本 job 已确认开赛，
  // 之后的 gap 只可能是节点抽风（getRaidId 多节点暂未同步）→ 继续蹲，绝不因一次读不到就停。
  if (/^(skip:(season_end|season_mismatch)|skip:reward_deadlock|skip:rank_cap)/.test(r)) return "season_stop";
  if (r.startsWith("skip:gap")) return seasonStarted ? null : "season_stop";
  // 2026-12-22：300级打过（boss≥300 且 latest≥300）停手（skip:rank_cap）——本季不再打，不接力。
  // 首战没打穿 S 级【不再硬停】：自动换9级剑重试，仍不达标也继续打（软校验），故归"继续蹲"。
  // 手工演练 / dry-run：不接力
  if (r.startsWith("dry-run")) return "dry_run";
  return null; // 其余（SUCCESS / 未定论 / 未成功 / no_level_up / ticket_unsafe / uninit / 首战未达S级）继续蹲
}

// Lib9c Nekoyume.Action.AddressExtension.Derive(address, string):
//   HMACSHA1(key=utf8(s), data=addressBytes) -> new Address(20 bytes)。
// 2026-11-22 关键修复：旧实现误用 SHA256(addr+string)，派生出的 boss/raider 地址
// 全部错误 → 链上状态读 null → 被误判为「赛季空档期 skip:gap」，整个赛季一次没打。
// 现按 Lib9c 源码改为 HMACSHA1（key 是字符串，data 是地址字节）。
function derive(addrHex, s) {
  const a = Address.fromHex(addrHex).toBytes();
  const h = createHmac("sha1", Buffer.from(s, "utf8")).update(a).digest();
  return "0x" + h.subarray(0, 20).toString("hex");
}
// UUID (带/不带连字符) → .NET Guid.ToByteArray()：前 4/2/2 字节小端，后 8 不变
function uuidToDotnet(hex) {
  const b = Buffer.from(String(hex).replace(/-/g, ""), "hex");
  if (b.length !== 16) throw new Error(`装备 GUID 长度错误: ${hex}`);
  const o = Buffer.alloc(16);
  o[0] = b[3]; o[1] = b[2]; o[2] = b[1]; o[3] = b[0];
  o[4] = b[5]; o[5] = b[4]; o[6] = b[7]; o[7] = b[6];
  b.copy(o, 8, 8, 16);
  return o;
}

// ---------------- 链上状态读取 ----------------
async function getTip() {
  const d = await gqlRpc("{ nodeStatus { tip { index } } }");
  return BigInt(d.data.nodeStatus.tip.index);
}
// raidId 由区块号决定；赛季空档期会返回错误 → 返回 null。
// 2026-12-20 自愈改造：旧版只读单点 statusRpc，任一节点抽风/滞后就会把"已开赛"误判成
// "空档" → 整季不打（历史踩坑）。现跨 rpcUrls 多节点重试，任一节点读到即采信；
// 并记录每个节点结果供诊断。blockIndex 必须作为 Long 传入（传 String 会报 Unable to convert）。
async function getRaidId(blockIndex) {
  const q = "query($b:Long!){ stateQuery { raidId(blockIndex:$b) } }";
  const detail = [];
  for (const url of CFG.rpcUrls) {
    try {
      const d = await gql(url, q, { b: Number(blockIndex) }, 12000);
      if (d.errors) { detail.push(`${hostOf(url)}:err`); continue; }
      const v = d.data?.stateQuery?.raidId;
      if (v != null) return Number(v);
      detail.push(`${hostOf(url)}:null`);
    } catch (_) { detail.push(`${hostOf(url)}:fail`); }
  }
  RAIDS.lastProbe = detail.join(",");
  return null;
}
// 短节点名，仅用于诊断日志（避免整条 URL 刷屏）
function hostOf(url) { try { return new URL(url).hostname.split(".")[0]; } catch (_) { return "node"; } }
// 自愈诊断用的进程内状态（单次 job 生命周期）
const RAIDS = { lastProbe: "" };
// 方案2 周期压缩：整季装备/符文不变，首场构造成功后直接沿用同一 actionValue，
// 无需每轮现场读库存+构造（不改变交易频率）。只在脚本主动换剑/失败诊断要求刷新/换赛季时重建。
//   · agentAddress / 赛季表行：一场内不变
const WATCH_CACHE = {
  agentAddress: null,
  seasonRowByRaid: new Map(),
  actionByPayNcg: new Map(),
  seasonRowTtlMs: 120000, // cachedSheet 常失败并重试 5 轮×3 节点，短 TTL 兜底避免每轮卡数十秒
};
async function cachedSeasonRow(raidId) {
  const hit = WATCH_CACHE.seasonRowByRaid.get(raidId);
  if (hit && Date.now() - hit.at < WATCH_CACHE.seasonRowTtlMs) return hit.row;
  const row = await getSeasonRow(raidId).catch(() => null);
  if (row) WATCH_CACHE.seasonRowByRaid.set(raidId, { row, at: Date.now() });
  return row;
}
async function getAgentAddress(avatar) {
  const d = await gqlRpc("query($a:Address!){ stateQuery { avatar(avatarAddress:$a){ agentAddress } } }", { a: avatar });
  return d.data?.stateQuery?.avatar?.agentAddress || null;
}
async function getRaiderState(raiderAddress) {
  // 注意：highScore/totalScore 是 32 位 Int，S 级得分(187亿)会溢出导致整个查询失败。
  // 日常逻辑只用小值字段；highScore 由 readHighScore() 单独带溢出感知地读取。
  // 2026-11-22 修复：cp 字段是 BigInteger，Heimdall GraphQL 暴露时 OVERFLOW 会
  // 让整条查询失败（连 latestBossLevel 都读不到）。日常判定不需要 cp，去掉它。
  const q = `query($r:Address!){ stateQuery { raiderState(raiderAddress:$r){
    latestBossLevel remainChallengeCount purchaseCount totalChallengeCount level
    refillBlockIndex claimedBlockIndex avatarAddress avatarName
  } } }`;
  const d = await gqlRpc(q, { r: raiderAddress });
  return d.data?.stateQuery?.raiderState || null;
}
// 读取战斗得分 highScore 的【精确 64 位值】。
//
// 背景（2026-11-21 源码实测）：
//   · 链上 RaiderState.HighScore 是 long（64 位），S级得分 18,771,857,028 存得下。
//   · Heimdall 的 GraphQL `raiderState.highScore` 暴露成 Int（32 位），187亿会溢出——
//     而打到 wave4（67.7亿）同样溢出，故【绝不能】把"溢出"当作通关信号。
//   · Mimir 的 `worldBossRaider(avatarAddress).highScore` 暴露成 Long（64 位），可拿真值；
//     但其 resolver 可能未部署（当前实测报 MetadataRepository 未注册）。
//
// 因此按优先级取真值，取不到就明确返回 ok:false（由 judge 保守停手），绝不猜：
//   来源A：Mimir Long（精确）  → value=完整值
//   来源B：Heimdall Int（仅当数值在 32 位内可直接采信；若报错/溢出则不采信）
// 返回：{ ok:true, value:Number(>=0), source } 或 { ok:false, reason, overflow }
async function readHighScore(raiderAddress, avatarAddress = AVATAR) {
  const errs = [];

  // —— 来源A：Mimir 64 位 Long（首选，能精确区分 wave4 67亿 与 wave5 187亿）——
  for (let attempt = 0; attempt < 2; attempt++) {
    const q = "query($a:Address!){ worldBossRaider(avatarAddress:$a){ highScore } }";
    try {
      const d = await gql(CFG.mimir, q, { a: avatarAddress });
      if (!d.errors && d.data?.worldBossRaider?.highScore != null) {
        const v = Number(d.data.worldBossRaider.highScore);
        if (Number.isFinite(v) && v >= 0) return { ok: true, value: v, source: "mimir:Long" };
      }
      if (d.errors?.length) errs.push("mimir:" + String(d.errors[0].message).slice(0, 100));
    } catch (e) { errs.push("mimir:" + String(e.message).slice(0, 100)); }
    if (attempt === 0) await sleepMs(800);
  }

  // —— 来源B：Heimdall 32 位 Int（只在读到具体数值时采信；溢出/报错一律不采信）——
  const q2 = "query($r:Address!){ stateQuery { raiderState(raiderAddress:$r){ highScore } } }";
  for (const url of CFG.rpcUrls) {
    try {
      const d = await gql(url, q2, { r: raiderAddress });
      if (d.errors && d.errors.length) { errs.push("heimdall:" + String(d.errors[0].message).slice(0, 80)); continue; }
      const v = d.data?.stateQuery?.raiderState?.highScore;
      // Int32 能装下的值（wave1-3，<21.47亿）才是可信真值；S级/wave4 都会溢出到这里读不到。
      if (v != null && Number.isFinite(Number(v)) && Number(v) >= 0) {
        return { ok: true, value: Number(v), source: "heimdall:Int", caveat: "32位值，若实际已溢出则不可信" };
      }
    } catch (e) { errs.push("heimdall:" + String(e.message).slice(0, 80)); }
  }

  // 两条路都拿不到精确值——保守返回失败，绝不把"溢出"当通关。
  return { ok: false, reason: "无法读取精确64位得分（Mimir Long不可用 + Heimdall Int溢出/缺失）", overflow: true, errs };
}
async function getWorldBossState(bossAddress) {
  // 2026-11-22 修复：WorldBossStateType 无 totalDamage 字段，带上它会让整条查询失败 → null。
  const q = `query($b:Address!){ stateQuery { worldBossState(bossAddress:$b){
    id level currentHp startedBlockIndex endedBlockIndex
  } } }`;
  const d = await gqlRpc(q, { b: bossAddress });
  return d.data?.stateQuery?.worldBossState || null;
}
// 读取击杀等级奖励记录：[{ level, claimed }]。地址 = avatar.Derive(`reward_info_${raidId}`)。
async function getKillRewardRecord(raidId) {
  const killAddr = derive(AVATAR, `reward_info_${raidId}`);
  const q = "query($a:Address!){ stateQuery { worldBossKillRewardRecord(worldBossKillRewardRecordAddress:$a){ map { bossLevel claimed } } } }";
  const d = await gqlRpc(q, { a: killAddr });
  const map = d.data?.stateQuery?.worldBossKillRewardRecord?.map || [];
  return map.map(x => ({ level: Number(x.bossLevel), claimed: !!x.claimed }))
           .filter(x => Number.isFinite(x.level));
}
// 判断当前是否有「可领」的击杀等级奖励：
// Lib9c IsClaimable(boss.level) 要求存在 key < boss.level 且 claimed=false 的记录。
// 刚打完当级（只记录当级）时领不了，必须等 boss 再升一级——故领取天然滞后一级。
function claimableLevels(record, bossLevel) {
  const b = Number(bossLevel || 0);
  return record.filter(x => !x.claimed && x.level < b).map(x => x.level);
}
// 真死锁判定：只有「记录非空且全部 claimed=true」（引子被单独 claim 领光）才死锁。
// 只要还有一条 claimed=false 的未领记录，raid7 就能继续，绝不可因 claimableLevels 为空误判。
function isRealDeadlock(record) {
  return Array.isArray(record) && record.length > 0 && !record.some(x => !x.claimed);
}
// 已链上核实的赛季表快照（cachedSheet(WorldBossListSheet) 实测读取，2026-11-20）。
// 仅作「价格护栏」兜底：当实时表因节点抽风读不到时，若目标 raidId 在快照内，用快照校验票价。
// 严格按 raidId 匹配，绝不用其他赛季的值冒充；快照值与护栏常量一致才采信。
const SEASON_SNAPSHOT = {
  37: { start: 11889221, end: 12040420, entranceFee: 1, ticketPrice: 1, additionalPrice: 0, maxPurchase: 40 },
  38: { start: 12214301, end: 12365500, entranceFee: 1, ticketPrice: 1, additionalPrice: 0, maxPurchase: 40 },
  39: { start: 12539381, end: 12690580, entranceFee: 1, ticketPrice: 1, additionalPrice: 0, maxPurchase: 40 },
  40: { start: 12864461, end: 13015660, entranceFee: 1, ticketPrice: 1, additionalPrice: 0, maxPurchase: 40 },
};
function snapshotRow(raidId) {
  const s = SEASON_SNAPSHOT[Number(raidId)];
  if (!s) return null;
  return { id: Number(raidId), bossId: null, ...s, source: "snapshot" };
}

// 读赛季表当前行（权威票价/上限/起止块）。cachedSheet 常间歇返回 null，故多轮跨节点重试。
async function getSeasonRow(raidId, tries = 5) {
  const q = '{ stateQuery { cachedSheet(tableName:"WorldBossListSheet") } }';
  let csvText = null;
  for (let i = 0; i < tries && !csvText; i++) {
    for (const url of CFG.rpcUrls) {
      try {
        const d = await gql(url, q, {}, 15000);
        const t = d.data?.stateQuery?.cachedSheet;
        if (t && String(t).trim().length > 20) { csvText = t; break; }
      } catch (_) { /* 换节点 */ }
    }
    if (!csvText && i < tries - 1) await sleepMs(1200);
  }
  if (!csvText) {
    // 实时表读不到 → 用已核实快照兜底（仅校验价格/上限，同样受 ticketSafe 约束）
    const snap = snapshotRow(raidId);
    if (snap) log({ level: "warn", msg: "cachedSheet 读取失败，采用已核实赛季快照作价格护栏", raidId, source: "snapshot" });
    return snap;
  }
  const lines = String(csvText).trim().split(/\r?\n/);
  if (lines.length < 2) return snapshotRow(raidId);
  const head = lines[0].split(",").map(s => s.trim());
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(",").map(s => s.trim());
    const row = {};
    head.forEach((h, j) => { row[h] = cells[j]; });
    if (Number(row["id"]) === Number(raidId)) {
      return {
        id: Number(row["id"]),
        bossId: Number(row["boss_id"]),
        start: Number(row["started_block_index"]),
        end: Number(row["ended_block_index"]),
        entranceFee: Number(row["fee"]),
        ticketPrice: Number(row["ticket_price"]),
        additionalPrice: Number(row["additional_ticket_price"]),
        maxPurchase: Number(row["max_purchase_count"]),
        source: "live",
      };
    }
  }
  return snapshotRow(raidId);
}
// 买票公平性护栏：只有读到表且票价=1/不递增/上限40 才允许 NCG 买票
function ticketSafe(row) {
  return !!row
    && row.ticketPrice === TICKET_PRICE_EXPECT
    && row.additionalPrice === ADDITIONAL_PRICE_EXPECT
    && row.maxPurchase === MAX_PURCHASE_EXPECT;
}
// 赛季首战判定：LatestBossLevel 初值为 0（未打过），打过一场后更新为 boss 等级(≥1)。
function isFirstBattleOfSeason(latestBossLevel) {
  const n = Number(latestBossLevel || 0);
  return Number.isFinite(n) && n === 0;
}
// 判断首场是否达到 S 级通关。
// 达标条件（用户 2026-12-20）：highScore 命中已知的 S 级分数之一即算通关——
//   本赛季新值 13,971,857,028(139.7亿) 或 上赛季 18,771,857,028(187亿)。
// 取较低门槛 139.7亿：达到它即判 S 级（两个已知值都 ≥ 它，统一口径、不再纠结精确值）。
//
// 关键（2026-11-21 修复）：绝不再用"字段溢出"当通关信号——
//   wave4 累计 67.7亿、wave5 都会让 32 位 Int 溢出，
//   若"溢出=通关"则"打穿wave4没打过wave5"会被误判通关。
// 现在只认精确 64 位值（Mimir Long）或 32 位内的可信小值；读不到（ok:false）判未通关。
function judgeFirstBattleClear(hs) {
  if (!hs || hs.ok === false) {
    return { clear: false, reason: `无法取得精确得分，按未达标处理（${hs?.reason || "读取失败"}）`, hs };
  }
  if (hs.value == null || !Number.isFinite(Number(hs.value))) {
    return { clear: false, reason: "得分值缺失/非法，按未达标处理", hs };
  }
  const v = Number(hs.value);
  const clear = v >= S_CLEAR_SCORE;
  return {
    clear,
    reason: clear
      ? `战斗得分 ${v} ≥ S级门槛 ${S_CLEAR_SCORE}，通关（来源 ${hs.source}）`
      : `战斗得分 ${v} < S级门槛 ${S_CLEAR_SCORE}，未通关（来源 ${hs.source}）`,
    hs, score: v,
  };
}

// ---------------- 现场构造 raid7 action ----------------
// 实时装备（equipped）优先，符文槽沿用历史 SUCCESS 模板（GraphQL 无法直读 Raid 槽）。
function decodeTemplate() {
  const action = decode(Buffer.from(TEMPLATE_RAW, "hex"));
  if (!(action instanceof BencodexDictionary) || String(action.get("type_id")) !== TYPE_ID) {
    throw new Error("raid7 模板 type_id 校验失败");
  }
  const values = action.get("values");
  if (!(values instanceof BencodexDictionary)) throw new Error("raid7 模板 values 结构校验失败");
  const mine = Buffer.from(Address.fromHex(AVATAR).toBytes());
  const a = values.get("a");
  if (!Buffer.isBuffer(a) || !a.equals(mine)) throw new Error("raid7 模板 avatarAddress 与本角色不符");
  // 符文槽：[slotIndex, runeId]
  const runeSlotInfos = [...values.get("r")].map(x => [Number(x[0]), Number(x[1])]);
  return { runeSlotInfos };
}

// 装备来源优先级（用户 2026-12-22 定）：默认【复用本角色最近一笔 SUCCESS raid7 的 c/e/r/f】，
//   不再现场构造装备（用户："我刚才手工打了一次免费票，直接开打，不用构建装备了"）。
//   这样与用户手工打那次完全字节级一致，彻底杜绝现场拼装备导致"战斗没开始"。
//   现场读取仅作兜底：--no-success-template 可强制现场读取（有 baseline 兜底）。
const USE_SUCCESS_TEMPLATE = !args.includes("--no-success-template");
// NCG 买票（漏洞模式 p=true）：用户 2026-12-20 明确「脚本不用免费票，直接买票，免费票留给自己」。
// 故默认开启 NCG_ONLY（忽略剩余免费票，一律 p=true 买票）；仅 --use-free-ticket 显式回退免费票优先。
// 漏洞模式 p=true 不扣票/NCG，买满 40 无意义，票价护栏保留作安全网。
const NCG_ONLY = !args.includes("--use-free-ticket");

// 换剑降级方案（用户 2026-12-20）：首战打不到 S 级时，把武器从「自定义+500爆伤」换成 9 级剑重试。
// 爆伤武器 20160001 (.NET Guid) / 9级剑 10191000 lv9 (.NET Guid，链上实测最高级的那把)。
const SWORD_CRIT_GUID = "cf5f2258713bc94e943078cfa84e8cbc";  // 20160001 当前穿戴爆伤武器
const SWORD9_GUID = "fe3c53e29509664cabe6964fab317a07";      // 10191000 lv9 9级剑（背包最高级实例）
async function resolveLoadoutFromMimir() {
  // 制造/扫货会把近几十笔交易刷满，take 必须足够大才能翻到用户手工打的那笔 SUCCESS raid7。
  const q = `query($a:Address!){ transactions(filter:{avatarAddress:$a},take:300){
    items { blockIndex object { txStatus actions { typeId raw } } } } }`;
  const d = await gql(CFG.mimir, q, { a: AVATAR });
  if (d.errors?.length) throw new Error("Mimir 交易查询失败: " + d.errors[0].message.slice(0, 120));
  const items = d.data?.transactions?.items || [];
  for (const it of items) {
    if (it.object?.txStatus !== "SUCCESS") continue;
    const ac = (it.object?.actions || []).find(x => x.typeId === TYPE_ID && x.raw);
    if (!ac) continue;
    let action;
    try { action = decode(Buffer.from(ac.raw, "hex")); } catch (_) { continue; }
    if (!(action instanceof BencodexDictionary)) continue;
    const v = action.get("values");
    if (!(v instanceof BencodexDictionary)) continue;
    const mine = Buffer.from(Address.fromHex(AVATAR).toBytes());
    const a = v.get("a");
    if (!Buffer.isBuffer(a) || !a.equals(mine)) continue;   // 必须是本角色
    const e = [...v.get("e")], c = [...v.get("c")], r = [...v.get("r")];
    const f = v.get("f") != null ? [...v.get("f")] : [];
    if (e.length < 1 || c.length < 1 || r.length < 1) continue;
    log({ level: "info", msg: "装备模板=复用本角色最近一笔 SUCCESS raid7（身上装备，未现场构造）",
          block: Number(it.blockIndex), equipments: e.length, costumes: c.length, runeSlots: r.length });
    return { equipmentIds: e, costumeIds: c, runeSlotInfos: r.map(x => [Number(x[0]), Number(x[1])]), foodIds: f };
  }
  throw new Error("未找到本角色 SUCCESS raid7 交易作装备模板，拒绝用错装备浪费票");
}
// 气场 / 魔典在背包里没有 equipped 标记，按 itemId 取最高等级实例（用户 2026-11-21 确认）。
const AURA_ITEM_ID = 10670003;      // Barrage Aura (grade7, 用户已升到 Lv11)
const GRIMOIRE_ITEM_ID = 10780009; // SPD Gri(S) (grade8, Lv4) —— 用户明确选 grade8 这件
// 常规装备槽类型（equipped=true 的这 6 类 = 武器/甲/腰带/项链/戒指×2）。
const REGULAR_EQUIP_TYPES = new Set(["WEAPON", "ARMOR", "BELT", "NECKLACE", "RING"]);
// 装备来源（用户 2026-11-21 最终确认）：读【当前穿戴装备】= Heimdall avatar.inventory。
//   equipment = equipped=true 的常规装备(6) + 气场(id 10670003) + 魔典(id 10780009) = 8 件
//   costume   = equipped=true 的时装 (2 件)
//   符文 = decodeTemplate() 上赛季 SUCCESS 模板槽（冒险/Raid 符文不通用，绝不用实时冒险符文）。
// 绝不再用 Mimir itemSlot(RAID)：那是上赛季残留的 Surt 套装（用户实测"6件全错"）。
// 2026-12-20 用户要求：现场读取失败/不全时【复用上期基线】，绝不因读取问题卡住不打；
//   时装允许 0~2 件（有 1 件被卖 → 空一个无所谓），符文恒用模板。
// 自愈（用户铁律"出现战斗没开始要自己修复、不要一直等"）：读不到就回退基线，能打就打。
function baselineLoadout(runeSlotInfos, reason) {
  const equipmentIds = LOADOUT_BASELINE.equipments.map(h => Buffer.from(h, "hex"));
  const costumeIds = LOADOUT_BASELINE.costumes.map(h => Buffer.from(h, "hex"));
  log({ level: "warn", msg: "装备现场读取失败/不全，复用上期基线（自愈，不卡住）", reason,
        equipments: equipmentIds.length, costumes: costumeIds.length, runeSlots: runeSlotInfos.length });
  return { equipmentIds, costumeIds, runeSlotInfos, source: "baseline" };
}
async function resolveLoadout() {
  const { runeSlotInfos } = decodeTemplate();
  const q = `query($a:Address!){ stateQuery{ avatar(avatarAddress:$a){ inventory{
    equipments{ itemId id level grade itemSubType equipped }
    costumes{ itemId id equipped }
  } } } }`;
  let inv = null, lastErr = null;
  for (const url of CFG.rpcUrls) {
    try {
      const d = await gql(url, q, { a: AVATAR });
      if (d.errors?.length) { lastErr = d.errors[0].message; continue; }
      inv = d.data?.stateQuery?.avatar?.inventory;
      if (inv) break;
    } catch (e) { lastErr = e.message; }
  }
  if (!inv) return baselineLoadout(runeSlotInfos, `inventory 读取失败: ${String(lastErr || "无数据").slice(0, 100)}`);

  const eqs = inv.equipments || [];
  const cos = inv.costumes || [];
  // 6 件常规装备：equipped=true 且类型为常规槽（排除 AURA/GRIMOIRE）
  const regular = eqs.filter(e => e.equipped && REGULAR_EQUIP_TYPES.has(e.itemSubType));
  const aura = eqs.filter(e => Number(e.id) === AURA_ITEM_ID).sort((a, b) => (b.level || 0) - (a.level || 0))[0] || null;
  const grimoire = eqs.filter(e => Number(e.id) === GRIMOIRE_ITEM_ID).sort((a, b) => (b.level || 0) - (a.level || 0))[0] || null;
  const costumes = cos.filter(c => c.equipped);

  // 2026-12-20 放宽护栏（自愈优先于"绝不用错装备"）：
  //   · 常规装备不足6 / 气场或魔典缺失 → 复用基线对应项，缺几个补几个（能打就打）
  //   · 时装 0~2 件均可（有 1 件被卖属正常，空着无所谓）；0 件时用基线时装
  const missing = [];
  let useBaselineEquip = false;
  if (regular.length !== 6) { missing.push(`常规装备=${regular.length}(期望6)`); useBaselineEquip = true; }
  if (!aura) { missing.push(`气场 id=${AURA_ITEM_ID} 缺失`); useBaselineEquip = true; }
  if (!grimoire) { missing.push(`魔典 id=${GRIMOIRE_ITEM_ID} 缺失`); useBaselineEquip = true; }
  // 时装不做硬护栏：0~2 件都接受，仅作日志观测。
  if (costumes.length > 2) missing.push(`时装=${costumes.length}(>2)`);

  // 装备主体：现场齐全用现场（8件），不全则整体复用基线装备（避免拼出无效组合）。
  let equipmentIds;
  if (useBaselineEquip) {
    log({ level: "warn", msg: "现场装备不全，整体复用上期基线装备（自愈）", detail: missing.join("; ") });
    equipmentIds = LOADOUT_BASELINE.equipments.map(h => Buffer.from(h, "hex"));
  } else {
    equipmentIds = [...regular, aura, grimoire].map(e => uuidToDotnet(e.itemId));
  }
  // 时装：现场穿戴优先（哪怕只有 1 件）；一件都没有才用基线。
  let costumeIds = costumes.map(c => uuidToDotnet(c.itemId));
  let costumeSource = "live";
  if (costumeIds.length === 0) {
    costumeIds = LOADOUT_BASELINE.costumes.map(h => Buffer.from(h, "hex"));
    costumeSource = "baseline(现场无穿戴时装)";
  }
  const eqSet = equipmentIds.map(b => b.toString("hex"));
  const coSet = costumeIds.map(b => b.toString("hex"));
  const vsBaseline = {
    newEquip: eqSet.filter(x => !LOADOUT_BASELINE.equipments.includes(x)),
    missingEquip: LOADOUT_BASELINE.equipments.filter(x => !eqSet.includes(x)),
    newCostume: coSet.filter(x => !LOADOUT_BASELINE.costumes.includes(x)),
    missingCostume: LOADOUT_BASELINE.costumes.filter(x => !coSet.includes(x)),
  };
  log({ level: "info", msg: "loadout=当前穿戴装备(6常规+气场+魔典)+时装(1~2件)+上赛季模板符文",
        equipSource: useBaselineEquip ? "baseline" : "live", costumeSource,
        equipments: equipmentIds.length, costumes: costumeIds.length, runeSlots: runeSlotInfos.length,
        useBaselineEquip, missing, vsBaseline });
  return { equipmentIds, costumeIds, runeSlotInfos, source: useBaselineEquip ? "baseline-equip" : "live" };
}

// 换剑降级：把武器从爆伤 20160001 换成 9 级剑 10191000（用户 2026-12-20：首战不达S级时试）。
// 只替换装备数组里引爆伤 GUID 的那一项，其余字节不变；找不到爆伤武器则原样返回并标注。
function swapToSword9(loadout) {
  const crit = Buffer.from(SWORD_CRIT_GUID, "hex");
  const sword9 = Buffer.from(SWORD9_GUID, "hex");
  const idx = loadout.equipmentIds.findIndex(b => Buffer.isBuffer(b) && b.equals(crit));
  if (idx < 0) return { ...loadout, swordSwapped: false, swordReason: "未找到爆伤武器20160001，无需/无法替换" };
  const equipmentIds = loadout.equipmentIds.map((b, i) => (i === idx ? Buffer.from(sword9) : b));
  return { ...loadout, equipmentIds, swordSwapped: true, swordReason: `已把20160001→10191000(lv9) @index${idx}` };
}

// ── 自愈状态机（用户 2026-12-20：战斗没开始要自己修复、不要一直等）──
// 场景：首战 SUCCESS 但得分 < S 门槛 → 换剑重试一轮 → 仍不达标则继续打（软校验，不停止）。
// 用 out 上的字段在 watch 轮次间传递意图（每轮 out 复用同一对象，易变字段在循环里重置）。
//   HEAL.wantSword=true 表示"下一轮构造时换剑"；HEAL.swordTried 防止无限换剑循环。
const HEAL = { wantSword: false, swordTried: false, baselineForced: false, lastSeason: null };
function resetHealOnNewSeason(raidId) {
  if (HEAL.lastSeason !== raidId) {
    HEAL.lastSeason = raidId;
    HEAL.wantSword = false; HEAL.swordTried = false; HEAL.baselineForced = false;
  }
}

// ── 开赛预热等待（用户 2026-12-20）──
// 根据 tip 与已知赛季起始块的差距分档轮询，等 raidId 真正可读（开赛）再返回。
// 返回 { started:true, tip, raidId, waitedMs, probes } 表示可以开打；
// 返回 { started:false, reason, ... } 表示本 job 预算内没等到开赛（交棒重燃）。
// 关键：判定"开赛"只认 raidId 可读（多节点交叉验证），绝不靠 tip≥起始块就盲打——
// 起始块是估算值，节点状态同步有滞后，盲打会失败浪费票。
async function waitForSeasonStart(ctx, out, budgetMs) {
  const started = Date.now();
  let probes = 0, lastLogAt = 0, diagDone = false;
  log({ level: "info", msg: "进入开赛预热等待（远场低频/近场15秒，读到 raidId 立即开打）",
        seasonStartBlock: SEASON_START_BLOCK, nearWindowBlocks: NEAR_WINDOW_BLOCKS,
        nearGapMs: NEAR_GAP_MS, farGapMs: FAR_GAP_MS, startDiagBlocks: START_DIAG_BLOCKS });
  while (Date.now() - started < budgetMs) {
    probes++;
    const tip = await getTip().catch(() => null);
    const raidId = tip != null ? await getRaidId(tip) : null;
    if (raidId != null) {
      log({ level: "info", msg: "预热完成：赛季已开赛（raidId 多节点确认），进入战斗",
            tip: String(tip), raidId, probes, waitedSec: Math.round((Date.now() - started) / 1000) });
      return { started: true, tip, raidId, probes, waitedMs: Date.now() - started };
    }
    const blocksLeft = tip != null && SEASON_START_BLOCK > 0 ? SEASON_START_BLOCK - Number(tip) : null;
    const near = blocksLeft != null && blocksLeft <= NEAR_WINDOW_BLOCKS;
    // 诊断：tip 已明显超过起始块却仍读不到 raidId → 醒目告警（既防误判空档，也防漏开赛）。
    if (!diagDone && blocksLeft != null && blocksLeft < -START_DIAG_BLOCKS) {
      diagDone = true;
      log({ level: "warn", msg: "开赛诊断告警：tip 已过起始块较久但 raidId 仍读不到——请检查起始块配置/节点同步。继续多节点轮询，不盲打",
            tip: String(tip), seasonStartBlock: SEASON_START_BLOCK, overBlocks: -blocksLeft,
            nodeProbe: RAIDS.lastProbe });
    }
    const now = Date.now();
    if (now - lastLogAt >= 60000 || probes === 1) {
      log({ level: "info", msg: near ? "近场轮巡（15秒）等开赛" : "远场低频探测等开赛",
            tip: tip != null ? String(tip) : null, blocksLeft,
            estMin: blocksLeft != null && blocksLeft > 0 ? Math.round(blocksLeft * 8 / 60) : null,
            near, probes, nodeProbe: RAIDS.lastProbe });
      lastLogAt = now;
    }
    await sleepMs(near ? NEAR_GAP_MS : FAR_GAP_MS);
  }
  log({ level: "warn", msg: "预热等待预算耗尽仍未开赛，交棒重燃后再探（不盲打）",
        probes, waitedSec: Math.round((Date.now() - started) / 1000), lastProbe: RAIDS.lastProbe });
  return { started: false, reason: "prewarm_budget_exhausted", probes, waitedMs: Date.now() - started };
}

// 交易失败异常名诊断：识别装备/符文 GUID 失效等"可自愈"错误，返回建议动作。
function diagnoseFailure(exceptionNames) {
  const s = (exceptionNames || []).filter(Boolean).join(",");
  if (/ItemDoesNotExist|InvalidEquipment|Equipment.*NotFound|Item.*NotFound|InvalidRune|Rune.*NotFound|RuneListNotFound|SlotRuneType|IsUsableSlot|InvalidCostume/i.test(s)) {
    return { action: "refresh_loadout", reason: "装备/符文 GUID 失效（可能换装/分解），下轮强制现场重读装备" };
  }
  if (/InvalidClaimException|ClaimException/i.test(s)) {
    return { action: "deadlock", reason: "击杀奖励领取死锁，本季无法继续" };
  }
  return { action: "generic", reason: "其它失败，继续蹲守下一轮重判" };
}
function buildRaidAction(loadout, payNcg) {
  const values = new BencodexDictionary([
    ["a", Buffer.from(Address.fromHex(AVATAR).toBytes())],
    ["c", loadout.costumeIds],
    ["e", loadout.equipmentIds],
    ["f", loadout.foodIds || []],
    ["id", randomBytes(16)],
    ["p", !!payNcg],
    // 2026-11-22 修复：Bencodex 不接受 JS number（浮点），而 Lib9c RuneSlotInfo 用
    // ToInteger() 读值——String（如 u5:0/u5:10047）与 Integer 都能读。原 SUCCESS 模板
    // 里 slot/runeId 是 String，故统一输出 String，做到与该模板字节级一致、链上校验必过。
    ["r", loadout.runeSlotInfos.map(([s, rid]) => [String(s), String(rid)])],
  ]);
  return new BencodexDictionary([
    ["type_id", TYPE_ID],
    ["values", values],
  ]);
}

// ---------------- 交易提交与确认 ----------------
async function getNonce(signerStr) {
  const d = await gqlRpc("query($a:Address!){ transaction { nextTxNonce(address:$a) } }", { a: signerStr });
  return BigInt(d.data.transaction.nextTxNonce);
}
async function submitTx({ account, pub, signer, nonce, actionValue }) {
  const unsignedTx = {
    nonce,
    genesisHash: HEIMDALL_GENESIS_HASH,
    signer: signer.toBytes(),
    updatedAddresses: new Set(),
    actions: [actionValue],
    publicKey: pub.toBytes("uncompressed"),
    timestamp: new Date(),
    gasLimit: 1n,
    maxGasPrice: fav(MEAD, 0.00001),
  };
  const signedTx = await signTx(unsignedTx, account);
  const payload = Buffer.from(encode(encodeSignedTx(signedTx))).toString("hex");
  const d = await gqlRpc("mutation($p:String!){ stageTransaction(payload:$p) }", { p: payload });
  return d.data.stageTransaction;
}
async function confirmTxAcrossNodes(txId, tries = CFG.confirmTries) {
  const q = "query($t:TxId!){ transaction { transactionResult(txId:$t){ txStatus blockIndex exceptionNames } } }";
  let lastUnconfirmed = null;
  for (let i = 0; i < tries; i++) {
    // 2027-01-02 修复：不再 Promise.all 等全部节点。任一节点响应即采信；
    // 死节点（heimdall6 超时 / heimdall7 502）只在主节点也失败时才落到，避免每次确认白等 20s。
    for (const url of CFG.rpcUrls) {
      let r = null;
      try {
        const d = await gql(url, q, { t: txId }, 6000);
        r = d.data?.transaction?.transactionResult;
      } catch (_) { continue; }
      if (!r) continue;
      if (isConfirmedTerminal(r)) return r;
      if (!lastUnconfirmed || r.txStatus === "PENDING") lastUnconfirmed = r;
      break; // 拿到有效响应即止（包含 PENDING），下一轮再查
    }
    if (i < tries - 1) await sleepMs(CFG.confirmIntervalMs);
  }
  return lastUnconfirmed || { txStatus: "PENDING" };
}

// ---------------- 判定：本轮是否打、用什么票 ----------------
// Lib9c GameConfigSheet: daily_worldboss_interval=10800（每10800块补满 MaxChallengeCount=3）。
// 与 Raid.cs / WorldBossHelper.CanRefillTicket 完全一致。
const DAILY_WB_REFILL_INTERVAL = 10800;
function canRefillDailyTicket(tip, refillBlockIndex, seasonStart, interval = DAILY_WB_REFILL_INTERVAL) {
  const t = Number(tip), r = Number(refillBlockIndex), s = Number(seasonStart);
  if (!Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(s) || interval <= 0) return false;
  return Math.trunc((t - s) / interval) > Math.trunc((r - s) / interval);
}

function decide({ raidId, row, raider, boss, tip, season = SEASON, handledLevel = 0, sweep = SWEEP }) {
  if (raidId == null) return { ok: false, reason: "赛季空档期（raidId 读不到），跳过", code: "gap" };
  // season=0 → 自动跟随链上当前 raidId（不校验赛季号）；>0 → 仅打显式锁定的赛季。
  if (season > 0 && raidId !== season) return {
    ok: false, reason: `当前 raidId=${raidId} ≠ 锁定赛季 ${season}，跳过`, code: "season_mismatch", raidId };
  if (!raider || !boss) return {
    ok: false, reason: `链上状态未初始化（raider=${!!raider}, boss=${!!boss}），赛季刚开始稍候`, code: "uninit" };
  if (row && row.end && tip >= BigInt(row.end - END_BUFFER)) return {
    ok: false, reason: `赛季临近结束（tip=${tip} ≥ end-buffer=${row.end - END_BUFFER}），停止开新战斗`, code: "season_end" };

  const bossLv = Number(boss.level);
  const chainLv = Number(raider.latestBossLevel || 0);

  // ── 300 级最终等级（用户 2026-12-22 澄清：「300级停」= 把 300 级也打了）──
  // 自动 watch 链默认：boss≥300 且 latest≥300 → 停手（skip:rank_cap），不空转刷 rank。
  // 【2026-12-29 用户新要求】按次数 Sweep（--battles N）时：300 级后不再核对等级、不设间隔、
  //   连续打满 N 笔即停（类似 AB Sweep）；不扣 NCG、不消耗免费票（漏洞模式 p=true + remain≥1）。
  if (!sweep && Number.isFinite(bossLv) && bossLv >= RANK_PHASE_LEVEL
      && chainLv >= RANK_PHASE_LEVEL && !FORCE_RANK) return {
    ok: false, reason: `boss ${bossLv}≥${RANK_PHASE_LEVEL} 且已打过300级(latest=${chainLv})——停手线，本季不再打（--force-rank 可临时启动）`,
    code: "rank_cap", bossLv, phase: "cap" };

  // ── 战斗节奏（用户 2026-12-20 定、2026-12-22 补 [final]、2026-12-29 补 [sweep]）──
  // [rush]   boss < 30           连续打，不看升级：早期跳级快，漏一级就少一份奖励
  // [steady] 30 ≤ boss < 50      每8秒打，不看升级（统一节奏；漏洞模式不扣票/NCG）
  // [kill]   50 ≤ boss < 300     盯升级才打：8s 轮询快速发现升级，水位防链上滞后重复
  // [final]  boss ≥ 300 且 latest < 300  连续打穿最后一级，领取 299 级击杀奖励
  // [rank]   boss ≥ 300 && FORCE_RANK    连续打（应急模式）
  // [sweep]  --battles N         全程连续打、不核对等级、不盯升级，打满 N 笔即停
  let phase;
  if (sweep) phase = "sweep";
  else if (!Number.isFinite(bossLv)) phase = "kill";
  else if (bossLv >= RANK_PHASE_LEVEL && FORCE_RANK) phase = "rank";
  else if (bossLv >= FINAL_LEVEL) phase = "final";
  else if (bossLv < RUSH_LEVEL) phase = "rush";
  else if (bossLv < STEADY_LEVEL) phase = "steady";
  else phase = "kill";
  const continuous = phase === "rush" || phase === "steady" || phase === "final" || phase === "rank" || phase === "sweep";

  const latestLv = Math.max(chainLv, Number(handledLevel) || 0);
  if (!continuous && (!Number.isFinite(bossLv) || bossLv <= latestLv)) return {
    ok: false, reason: `击杀奖励阶段 boss 未升级（boss.level=${bossLv}, 链上latest=${chainLv}, 本地水位=${handledLevel}），等待`, code: "no_level_up",
    bossLv, latestLv, chainLv, phase };

  // 门票策略：默认 NCG 买票（漏洞模式 p=true 不扣票/NCG，免费票留给用户自己打）；
  // 仅 --use-free-ticket 显式回退免费票优先。票价护栏保留作安全网（读不到/异常 → 不买票）。
  // 【不再有"买满40停止"】——漏洞模式根本不消耗 NCG，买满无意义，rank 阶段更需持续打。
  const remain = Number(raider.remainChallengeCount || 0);
  const purchased = Number(raider.purchaseCount || 0);
  // 【漏洞锚点护栏】p=true 不扣 NCG/免费票的前提是 remainChallengeCount≥1：
  //   Raid.cs 仅当 remain<1 才进入扣 NCG 分支；remain≥1 时 Update(payNcg=true) 不减免费票。
  //   例外：若本笔已跨过 CanRefillTicket 周期，Raid.cs 会先把 remain 补满到 3 再判定，
  //   因此即使入场 remain=0，本笔 p=true 也不扣 NCG、并重建锚点（后续连续零成本）。
  //   除此之外锚点不足（remain<1 且本笔不补票）一律停手，绝不花 NCG。
  const willRefill = canRefillDailyTicket(tip, raider?.refillBlockIndex, row?.start);
  if (sweep && remain < 1 && !willRefill) return {
    ok: false, reason: `漏洞锚点不足（remain=${remain}<1 且本笔未到补票周期），继续 p=true 会扣 NCG，停手`, code: "no_anchor", phase };
  let payNcg, ticketMode;
  if (remain >= 1 && !NCG_ONLY) {
    payNcg = false; ticketMode = "free";
  } else {
    if (!ticketSafe(row)) return {
      ok: false, reason: `票价护栏未通过（ticket_price=${row?.ticketPrice}, additional=${row?.additionalPrice}, max=${row?.maxPurchase}），不买票`, code: "ticket_unsafe", phase };
    payNcg = true; ticketMode = "ncg";
  }
  const phaseLabel = { rush: "早期连续打", steady: "中期连续打", kill: "击杀奖励盯升级", final: "300级打穿收尾", rank: "伤害占比连续打", sweep: "按次数连续打(Sweep)" }[phase];
  return {
    ok: true, phase, code: "hit",
    reason: `命中：${phaseLabel} boss ${bossLv}（链上latest=${chainLv}, 水位=${handledLevel}），${ticketMode}票`,
    bossLv, latestLv, remain, purchased, payNcg, ticketMode,
  };
}

// ---------------- 单次执行 ----------------
async function runOnce(ctx, out, handledLevel = 0) {
  const tip = await getTip();
  const raidId = await getRaidId(tip);
  // 方案2：赛季表行(带TTL缓存)、raider、boss、击杀奖励记录互不依赖，并发读取压低单轮耗时
  let row = null, raider = null, boss = null, record = [];
  if (raidId != null) {
    const raiderAddr = derive(AVATAR, String(raidId));
    const bossAddr = derive(RAID_CONST, String(raidId));
    [row, raider, boss, record] = await Promise.all([
      cachedSeasonRow(raidId),
      getRaiderState(raiderAddr).catch(() => null),
      getWorldBossState(bossAddr).catch(() => null),
      getKillRewardRecord(raidId).catch(() => []),
    ]);
  }
  out.status = {
    tip: String(tip), raidId, season: row?.id ?? null,
    window: row ? `${row.start}~${row.end}` : null,
    bossLevel: boss?.level ?? null, latestBossLevel: raider?.latestBossLevel ?? null,
    remainTickets: raider?.remainChallengeCount ?? null, purchaseCount: raider?.purchaseCount ?? null,
    ticket: row ? { price: row.ticketPrice, additional: row.additionalPrice, max: row.maxPurchase } : null,
  };
  const d = decide({ raidId, row, raider, boss, tip, handledLevel });
  out.decision = d;
  log({ level: "info", msg: "WB 状态检查", ...out.status, target: SEASON > 0 ? SEASON : "follow:" + raidId, hit: d.ok, why: d.reason });
  if (!d.ok) { out.result = "skip:" + d.code; return; }

  // ── 死锁保护（2026-11-22 事故；2026-12-22 修正误判）──
  // 真死锁 = rewardRecord 非空且【全部 claimed=true】（单独 claim 把"引子"领光）。
  // 2026-12-22 赛季38开赛实测误判：用户手工打完首场后 record=[{level:8,claimed:false}]，
  // 当时 boss.level=8，claimableLevels 要求 level<boss.level 故返回空 → 旧逻辑误判死锁并硬停，
  // 导致开赛后一直不打。实际上"未领引子还在"（存在 claimed=false）就绝不会死锁，
  // 只是领取天然滞后一级，等 boss 升到 9 级即自动可领。故改为只认「全已领」为真死锁。
  if (raidId != null) {
    const claimable = claimableLevels(record, boss?.level);
    const hasUnclaimed = record.some(x => !x.claimed);
    if (isRealDeadlock(record)) {
      out.result = "skip:reward_deadlock（rewardRecord 全已领、无未领引子，raid7 必 FAILURE）——本赛季无法继续，等下赛季新地址；不提交避免浪费 gas";
      out.deadlock = { record: record.map(x => `${x.level}${x.claimed ? "✓" : "✗"}`).join(","), bossLevel: boss?.level, latestLevel: raider?.latestBossLevel };
      log({ level: "warn", msg: "击杀奖励死锁，跳过提交", ...out.deadlock });
      return;
    }
    if (record.length > 0 && !claimable.length && hasUnclaimed) {
      log({ level: "info", msg: "未领引子仍存在（等级=当前boss，领取滞后一级），非死锁，继续战斗",
            record: record.map(x => `${x.level}${x.claimed ? "✓" : "✗"}`).join(","), bossLevel: boss?.level });
    }
  }

  // 装备/符文来源（2026-12-22 方案2）：整季不变，首场构造后直接沿用同一 actionValue，
  // 不设 TTL、不每轮现场重读库存；仅脚本主动换剑 / 失败诊断要求刷新 / 换赛季时重建。
  const isFirstBattle = isFirstBattleOfSeason(raider.latestBossLevel);
  const cacheKey = `${raidId}:${d.payNcg}`;
  const cachedAction = WATCH_CACHE.actionByPayNcg.get(cacheKey);
  let actionValue = null, buildMode = "cached-season-loadout";
  if (!HEAL.wantSword && !HEAL.baselineForced && cachedAction && cachedAction.raidId === raidId) {
    actionValue = cachedAction.value;
  }
  if (!actionValue) {
    let loadout;
    if (USE_SUCCESS_TEMPLATE) {
      try {
        loadout = await resolveLoadoutFromMimir();
        buildMode = "reuse-last-success-raid7";
      } catch (e) {
        log({ level: "warn", msg: "SUCCESS 模板不可用，回退现场构造（当前穿戴装备）", detail: e.message });
      }
    }
    if (!loadout) { loadout = await resolveLoadout(); buildMode = "live-equip+tmpl-rune"; }
    // 自愈：首战未达 S 级后，下一轮按换剑意图把爆伤武器换成 9 级剑重试。
    if (HEAL.wantSword) {
      loadout = swapToSword9(loadout);
      buildMode += "+sword9";
      out.swordSwap = { swapped: loadout.swordSwapped, reason: loadout.swordReason };
      log({ level: "info", msg: "自愈：换剑重试（爆伤→9级剑）", ...out.swordSwap });
    }
    actionValue = buildRaidAction(loadout, d.payNcg);
    WATCH_CACHE.actionByPayNcg.set(cacheKey, { value: actionValue, raidId, at: Date.now() });
  }
  out.action = { typeId: TYPE_ID, payNcg: d.payNcg, ticketMode: d.ticketMode, build: buildMode,
                 isFirstBattle, cached: buildMode === "cached-season-loadout" };
  log({ level: "info", msg: "raid7 action 就绪", payNcg: d.payNcg, ticketMode: d.ticketMode,
        isFirstBattle, buildMode });

  if (DRY) { out.result = "dry-run（未提交）"; return; }
  if (!ctx) throw new Error("缺少签名上下文");
  if (!WATCH_CACHE.agentAddress) WATCH_CACHE.agentAddress = await getAgentAddress(AVATAR);
  const agent = WATCH_CACHE.agentAddress;
  if (!agent || agent.toLowerCase() !== ctx.signer.toString().toLowerCase()) {
    throw new Error(`私钥与 avatar 不匹配（signer=${ctx.signer.toString()}, agent=${agent}）`);
  }
  const nonce = await getNonce(ctx.signer.toString());
  const txId = await submitTx({ ...ctx, nonce, actionValue });
  out.txId = txId; out.nonce = String(nonce); out.submitted = true;
  log({ level: "info", msg: "已提交 raid7", txId, nonce: String(nonce), payNcg: d.payNcg });

  const result = await confirmTxAcrossNodes(txId);
  out.txResult = result;
  log({ level: "info", msg: "交易终态", txId, ...result });
  if (!isConfirmedTerminal(result)) {
    out.result = `交易未定论（${result.txStatus}，未入块）——不重复提交，等链上确认`;
    return;
  }
  if (result.txStatus !== "SUCCESS") {
    // 自愈：诊断失败根因。装备/符文 GUID 失效 → 下轮强制现场重读；死锁 → 本季停手。
    const diag = diagnoseFailure(result.exceptionNames);
    out.failureDiag = diag;
    if (diag.action === "refresh_loadout") {
      HEAL.baselineForced = false; // 强制走现场重读（不用 SUCCESS 模板）
      WATCH_CACHE.actionByPayNcg.clear(); // 缓存的 action 可能含失效 GUID，必须重建
      log({ level: "warn", msg: "自愈：交易失败诊断为装备/符文失效，下轮强制现场重读", ...diag });
    }
    if (diag.action === "deadlock") {
      out.result = "skip:reward_deadlock（交易抛 InvalidClaimException，击杀奖励死锁）——本季无法继续";
      return;
    }
    out.result = `交易未成功（${result.txStatus}@block${result.blockIndex}）——本轮不重复提交，继续蹲等下次重判（${diag.reason}）`;
    return;
  }

  // 首战 S 级通关校验（用户 2026-12-20 软校验）：
  //   达 S 级 → 正常继续；
  //   不达 S 级 → 若尚未换过剑：设换剑意图、下一轮用 9 级剑重试；换过仍不达标：继续打不停手。
  if (isFirstBattle && LOADOUT_GUARD) {
    const raiderAddr = derive(AVATAR, String(raidId));
    let judged = null;
    for (let attempt = 0; attempt < CFG.confirmTries; attempt++) {
      const hs = await readHighScore(raiderAddr, AVATAR);
      judged = judgeFirstBattleClear(hs);
      if (hs.ok) break; // 拿到精确值即可判定；ok:false 继续等节点同步
      await sleepMs(CFG.confirmIntervalMs);
    }
    out.firstBattleClear = judged;
    log({ level: "info", msg: "首战S级通关校验", ...judged });
    if (!judged.clear) {
      if (!HEAL.swordTried) {
        HEAL.swordTried = true;
        HEAL.wantSword = true;
        out.result = `首战未达S级（${judged.reason}）——自愈：下一轮换9级剑重试，不停止`;
      } else {
        HEAL.wantSword = false;
        out.result = `首战未达S级且已换9级剑仍不达标（${judged.reason}）——按用户要求继续打，不停止`;
      }
      return;
    }
    HEAL.wantSword = false; // 已达标，清除换剑意图
  }

  out.result = "战斗提交成功（SUCCESS）";
}

async function makeCtx() {
  if (!CFG.privateKey) return null;
  const hex = CFG.privateKey.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("私钥格式错误：需要 64 位十六进制");
  const account = RawPrivateKey.fromHex(hex);
  const pub = await account.getPublicKey();
  const signer = Address.deriveFrom(pub);
  return { account, pub, signer };
}

async function main() {
  if (SELF_TEST) return selfTest();
  const out = { network: "heimdall", avatar: AVATAR, dryRun: DRY, mode: WATCH ? "watch" : "once", ok: true };

  if (BUILD_TEST) {
    try {
      const tip = await getTip();
      const raidId = await getRaidId(tip);
      const row = raidId != null ? await getSeasonRow(raidId) : null;
      const loadout = await resolveLoadout();
      const a = buildRaidAction(loadout, false);
      const v = a.get("values");
      out.detail = {
        tip: String(tip), raidId, seasonRow: row,
        typeId: String(a.get("type_id")),
        fields: [...v.keys()],
        equipmentCount: [...v.get("e")].length,
        costumeCount: [...v.get("c")].length,
        runeCount: [...v.get("r")].length,
        payNcg: v.get("p"),
      };
      log({ level: "info", msg: "构造验证成功（未提交交易）", ...out.detail });
    } catch (e) { out.ok = false; out.error = e.message; }
    console.log(safeJson(out));
    if (!out.ok) process.exit(1);
    return;
  }

  // 启动门控：tip 未到 ARM_BLOCK 秒退（不进入长驻）
  if (ARM_BLOCK > 0) {
    const tip = await getTip().catch(() => null);
    if (tip != null && tip < BigInt(ARM_BLOCK)) {
      log({ level: "info", msg: "启动门控：tip 未到 arm_block，秒退", tip: String(tip), armBlock: ARM_BLOCK });
      console.log(safeJson({ ...out, armed: false, tip: String(tip), armBlock: ARM_BLOCK,
        result: "not_armed（tip 未到启动区块，秒退）" }));
      return;
    }
    log({ level: "info", msg: "启动门控：tip 已到，开始", tip: String(tip), armBlock: ARM_BLOCK });
  }

  let ctx = null;
  if (!DRY) {
    try { ctx = await makeCtx(); }
    catch (e) { log({ level: "error", msg: "私钥加载失败", detail: e.message }); out.ok = false; out.error = e.message; console.log(safeJson(out)); process.exit(1); }
    if (!ctx) { out.ok = false; out.error = "缺少 NC_PRIVATE_KEY"; console.log(safeJson(out)); process.exit(1); }
  }

  if (SWEEP) {
    // ── 按次数连续战斗（用户 2026-12-29 定，类似 AB Sweep）──
    // 纯手动批量：打满 BATTLES 笔即退出，不常驻、不交棒、不核对等级/升级。
    // 300 级后不设等级间隔，仅保留链上物理间隔（worldboss_required_interval≈每块1笔≈8s）
    // 与票价/锚点/赛季末/死锁安全护栏；漏洞模式 p=true + remain≥1 → 不扣 NCG、不消耗免费票。
    const started = Date.now();
    out.mode = "sweep"; out.targetBattles = BATTLES;
    log({ level: "info", msg: `进入按次数连续战斗（Sweep）：目标 ${BATTLES} 笔，不核对等级、无等级间隔、漏洞模式不扣票/NCG`,
          targetBattles: BATTLES, gapMs: GAP_MS, season: SEASON > 0 ? SEASON : "follow", ncgOnly: NCG_ONLY });
    let success = 0, rounds = 0;
    const txIds = [];
    let anchorPurchase = null;
    while (success < BATTLES) {
      rounds++; out.round = rounds;
      out.submitted = false; out.txId = undefined; out.txResult = undefined;
      out.firstBattleClear = undefined; out.deadlock = undefined; out.failureDiag = undefined; out.swordSwap = undefined;
      try {
        await runOnce(ctx, out, 0);
      } catch (e) {
        out.ok = false; out.result = `Sweep 本轮异常停止：${e.message}`;
        log({ level: "error", msg: "Sweep 本轮异常停止", detail: e.message });
        break;
      }
      if (DRY) {
        out.done = true; out.handoff = "none"; out.rounds = rounds;
        out.result = `dry-run（未提交；预览 ${BATTLES} 笔 Sweep，decision=${out.decision?.code}，ticketMode=${out.decision?.ticketMode}）`;
        log({ level: "info", msg: out.result });
        console.log(safeJson(out));
        return;
      }
      // 零扣费实时护栏：一旦 purchaseCount 上涨（真扣了 NCG），立刻停手，绝不继续连打扩大损失。
      const purchasedNow = out.decision?.purchased;
      if (Number.isFinite(purchasedNow)) {
        if (anchorPurchase === null) anchorPurchase = purchasedNow;
        else if (purchasedNow !== anchorPurchase) {
          out.ok = false;
          out.stopReason = `Sweep 检测到购票次数 ${anchorPurchase}→${purchasedNow}（疑似真扣 NCG），立即停手`;
          log({ level: "error", msg: out.stopReason, txId: out.txId });
          break;
        }
      }
      if (out.txId) txIds.push(out.txId);
      if (out.result === "战斗提交成功（SUCCESS）") {
        success++; out.success = success;
        log({ level: "info", msg: "Sweep 战斗成功，继续下一笔", success, target: BATTLES,
              txId: out.txId, bossLevel: out.status?.bossLevel, remain: out.decision?.remain, purchased: out.decision?.purchased });
        if (success >= BATTLES) break;
      } else {
        out.ok = false; out.stopReason = out.result;
        log({ level: "warn", msg: "Sweep 非成功结果，立即停手（不重复提交，避免 nonce 冲突/误扣费）", result: out.result });
        break;
      }
      await sleepMs(GAP_MS);
    }
    out.done = success >= BATTLES;
    out.handoff = "none";
    out.rounds = rounds; out.txIds = txIds;
    out.elapsedSec = Math.round((Date.now() - started) / 1000);
    console.log(safeJson(out));
    return;
  }

  if (WATCH) {
    // ── 开赛预热（用户 2026-12-20）：远场低频、近场15秒，读到 raidId 立即开打 ──
    // 仅 --wait-start 启用；独立预算，不计入战斗蹲守时间。预热耗尽则交棒重燃再探。
    if (WAIT_START) {
      const pre = await waitForSeasonStart(ctx, out, MAX_PREWARM_MS);
      out.prewarm = pre;
      if (!pre.started) {
        out.handoff = "prewarm_timeout";
        out.result = "prewarm_timeout（预热预算内未开赛，交棒重燃）";
        console.log(safeJson(out));
        return;
      }
    }
    const started = Date.now();
    log({ level: "info", msg: "进入 WB 节奏蹲守（rush: boss<30 每8秒连打；steady: 30~50 每8秒；kill: 50~299 盯升级8秒轮询；final: boss≥300 且 latest<300 连打；boss≥300 且 latest≥300 停手）",
          season: SEASON > 0 ? SEASON : "follow", gapMs: GAP_MS, rushGapMs: RUSH_GAP_MS,
          steadyGapMs: STEADY_GAP_MS, budgetSec: Math.round(MAX_WATCH_MS / 1000),
          rankPhaseLevel: RANK_PHASE_LEVEL, forceRank: FORCE_RANK, ncgOnly: NCG_ONLY });
    let rounds = 0;
    let handledLevel = 0;             // 本地水位：kill 阶段已提交过的最高 boss 等级，防链上状态滞后重复打同一级
    let activeRaidId = null;          // 赛季切换后水位必须归零（新赛季 boss 从 1 级起，否则被旧水位永久卡住）
    let lastAttemptLevel = null;      // 上一轮尝试的 boss 等级 + 赛季，用于统计同一级连续失败
    let consecutiveFails = 0;
    let announcedPhase = null;        // 阶段切换只播报一次
    // 自愈诊断：本 job 是否已确认开赛（读到过 raidId）。开赛后的 gap 视为节点抽风，不硬停。
    let seasonStarted = out.prewarm?.started === true;
    let consecutiveGap = 0;           // 开赛后连续读不到 raidId 的轮数（诊断用）
    while (Date.now() - started < MAX_WATCH_MS) {
      rounds++; out.round = rounds;
      // 每轮重置易变字段，避免上一轮残留污染本轮判定。
      out.submitted = false; out.txId = undefined; out.txResult = undefined;
      out.firstBattleClear = undefined; out.deadlock = undefined; out.failureDiag = undefined;
      out.swordSwap = undefined;
      try {
        await runOnce(ctx, out, handledLevel);

        const raidNow = out.status?.raidId ?? null;
        if (activeRaidId !== raidNow) {
          // 新赛季 / 首次拿到 raidId：水位归零，从头紧跟 boss 等级；自愈状态也按赛季重置。
          if (activeRaidId !== null) log({ level: "info", msg: "赛季切换，本地水位归零", from: activeRaidId, to: raidNow });
          activeRaidId = raidNow; handledLevel = 0; lastAttemptLevel = null; consecutiveFails = 0;
          WATCH_CACHE.actionByPayNcg.clear(); WATCH_CACHE.seasonRowByRaid.clear();
          resetHealOnNewSeason(raidNow);
        }

        const bossNow = Number(out.status?.bossLevel || 0);
        const phase = out.decision?.phase || (Number.isFinite(bossNow) && bossNow >= RANK_PHASE_LEVEL ? "rank" : "kill");
        out.phase = phase;
        if (announcedPhase !== phase) {
          const phaseLabel = { rush: `早期连续打（boss ${bossNow}<${RUSH_LEVEL}，每8秒）`,
            steady: `中期打（boss ${bossNow} 在 ${RUSH_LEVEL}~${STEADY_LEVEL}，每8秒）`,
            kill: `击杀奖励盯升级（boss ${bossNow} 在 ${STEADY_LEVEL}~${FINAL_LEVEL - 1}）`,
            final: `300级打穿收尾（boss ${bossNow}≥${FINAL_LEVEL} 且 latest<300，连打领 299 级奖励）`,
            rank: `伤害占比连续打（--force-rank，boss ${bossNow}≥${RANK_PHASE_LEVEL}）`,
            cap: `停手线（boss ${bossNow}≥${RANK_PHASE_LEVEL} 且已打过300级，本季不再打）` }[phase] || phase;
          log({ level: "info", msg: `阶段切换：${phaseLabel}`, bossLevel: bossNow, phase });
          announcedPhase = phase;
        }
        // 自愈：一旦读到 raidId 就锁定"已开赛"，后续 gap 只按节点抽风处理，绝不硬停。
        if (raidNow != null && !seasonStarted) {
          seasonStarted = true; consecutiveGap = 0;
          log({ level: "info", msg: "自愈：本 job 确认赛季已开赛，后续若短暂读不到 raidId 将视为节点抽风继续蹲", raidId: raidNow });
        }
        // 开赛后连续 gap 诊断：节点抽风致读不到 raidId → 告警 + 继续蹲（不硬停、不盲打）。
        if (out.result && out.result.startsWith("skip:gap") && seasonStarted) {
          consecutiveGap++;
          if (consecutiveGap === 1 || consecutiveGap % 10 === 0) {
            log({ level: "warn", msg: "开赛后读不到 raidId（疑似节点抽风），继续多节点重试不硬停",
                  consecutiveGap, tip: String(out.status?.tip ?? ""), nodeProbe: RAIDS.lastProbe });
          }
        } else if (raidNow != null) {
          consecutiveGap = 0;
        }

        const stop = watchStopCode(out.result, { seasonStarted });
        if (stop) {
          out.handoff = "none"; out.stopReason = stop;
          log({ level: "info", msg: "硬停止，本 job 结束且不接力", reason: stop, result: out.result });
          break;
        }

        // 战斗 SUCCESS：仅 kill 阶段把该等级写入本地水位（rush/steady 连续打不靠水位）；
        // rank 阶段不靠水位，连续打、每轮都提交。
        if (out.result === "战斗提交成功（SUCCESS）") {
          if (phase === "kill" && Number.isFinite(bossNow) && bossNow > handledLevel) handledLevel = bossNow;
          out.handledLevel = handledLevel;
          lastAttemptLevel = `${raidNow}:${bossNow}`; consecutiveFails = 0;
          log({ level: "info", msg: "战斗成功，继续蹲守（rush/steady 连打；kill 盯下一级）",
                phase, bossLevel: bossNow, handledLevel });
        } else if (out.result && (out.result.startsWith("交易未成功") || out.result.startsWith("首战未达S级"))) {
          // 同一级连续失败计数，达到上限后抬水位跳过该级（仅 kill 阶段有意义）。
          // rush/steady 阶段连续打本就不靠水位，跳过逻辑对它们无效且没必要。
          const key = `${raidNow}:${bossNow}`;
          if (key === lastAttemptLevel) consecutiveFails++; else { lastAttemptLevel = key; consecutiveFails = 1; }
          if (phase === "kill" && consecutiveFails >= MAX_LEVEL_RETRY && Number.isFinite(bossNow) && bossNow > handledLevel) {
            handledLevel = bossNow; out.handledLevel = handledLevel;
            log({ level: "warn", msg: "同一 boss 等级连续失败达上限，抬水位跳过等下次升级", bossLevel: bossNow, fails: consecutiveFails });
          }
        }
        // 未定论 / 未成功 / 未升级 / 票价护栏未通过：都继续蹲，下一轮重判。
      } catch (e) { log({ level: "warn", msg: "本轮检查异常，稍后重试", detail: e.message }); }
      // 动态节奏：rush/steady 每8秒、kill/rank 用 GAP_MS（默认8秒，盯升级轮询）。
      // 方案2：kill 阶段战斗 SUCCESS 后不空等 8s，立刻复查是否已升级（未升级时下一轮
      // no_level_up 会自动 sleep GAP_MS；已升级则抢在连跳窗口内尽早提交）。不改变出块频率。
      const curPhase = out.decision?.phase || out.phase;
      const gap = curPhase === "rush" ? RUSH_GAP_MS : curPhase === "steady" ? STEADY_GAP_MS : GAP_MS;
      const skipGap = curPhase === "kill" && out.result === "战斗提交成功（SUCCESS）";
      await sleepMs(skipGap ? 0 : gap);
    }
    // 预算耗尽 → 正常交棒（扫货链不间断）；只有上面硬停止分支已设 out.handoff 时才保留 none。
    if (!out.handoff) out.handoff = "budget_exhausted";
    out.rounds = rounds; out.handledLevel = handledLevel; out.elapsedSec = Math.round((Date.now() - started) / 1000);
    console.log(safeJson(out));
    return;
  }

  try { await runOnce(ctx, out); }
  catch (e) { log({ level: "error", msg: "执行失败", detail: e.message }); out.ok = false; out.error = e.message; }
  console.log(safeJson(out));
  if (!out.ok) process.exit(1);
}

// ---------------- 离线自测 ----------------
function selfTest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) { pass++; } else { fail++; console.error("FAIL:", name); } };
  const base = { tip: 11889221n };
  const row = { id: 37, start: 11889221, end: 12040420, ticketPrice: 1, additionalPrice: 0, maxPurchase: 40 };
  const raider = (o={}) => ({ latestBossLevel: 5, remainChallengeCount: 2, purchaseCount: 0, ...o });
  const boss = (o={}) => ({ level: 5, ...o });

  ok("终态 SUCCESS", isTerminalTxStatus("SUCCESS") === true);
  ok("终态 FAILURE", isTerminalTxStatus("FAILURE") === true);
  ok("终态 INVALID", isTerminalTxStatus("INVALID") === true);
  ok("STAGING 非终态", isTerminalTxStatus("STAGING") === false);
  ok("INCLUDED 非终态", isTerminalTxStatus("INCLUDED") === false);
  ok("PENDING 非终态", isTerminalTxStatus("PENDING") === false);
  ok("终态须带 blockIndex", isConfirmedTerminal({ txStatus: "SUCCESS", blockIndex: 123 }) === true);
  ok("伪 INVALID(无块号)不算", isConfirmedTerminal({ txStatus: "INVALID", blockIndex: null }) === false);

  ok("票价护栏 通过", ticketSafe(row) === true);
  ok("赛季快照第37期安全", ticketSafe(snapshotRow(37)) === true);
  ok("赛季快照第38期安全", ticketSafe(snapshotRow(38)) === true);
  ok("赛季快照未知期返回null", snapshotRow(999) === null);
  ok("票价护栏 递增票拒绝", ticketSafe({ ...row, additionalPrice: 1 }) === false);
  ok("票价护栏 涨票价拒绝", ticketSafe({ ...row, ticketPrice: 2 }) === false);
  ok("票价护栏 上限非40拒绝", ticketSafe({ ...row, maxPurchase: 20 }) === false);
  ok("票价护栏 无表拒绝", ticketSafe(null) === false);

  ok("赛季空档跳过", decide({ ...base, raidId: null, row, raider: raider(), boss: boss() }).code === "gap");
  // 默认跟随（season=0）：任意 raidId 都不因赛季号被跳过；下赛季无需改代码即可续打。
  ok("跟随模式-任意赛季都打", decide({ ...base, raidId: 36, season: 0, row, raider: raider(), boss: boss({ level: 6 }) }).ok === true);
  ok("跟随模式-38赛季也打", decide({ ...base, raidId: 38, season: 0, row, raider: raider(), boss: boss({ level: 6 }) }).ok === true);
  // 显式锁定（season>0）：非目标赛季跳过。
  ok("锁定赛季-不符跳过", decide({ ...base, raidId: 36, season: 37, row, raider: raider(), boss: boss() }).code === "season_mismatch");
  ok("锁定赛季-相符放行", decide({ ...base, raidId: 37, season: 37, row, raider: raider(), boss: boss({ level: 6 }) }).ok === true);
  ok("状态未初始化跳过", decide({ ...base, raidId: 37, row, raider: null, boss: boss() }).code === "uninit");
  // kill 阶段（boss≥50）才要求升级；rush/steady 阶段连续打不看升级。
  const dNoUp = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 60 }), boss: boss({ level: 60 }) });
  ok("kill阶段boss未升级不打", dNoUp.ok === false && dNoUp.code === "no_level_up");
  const dLower = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 69 }), boss: boss({ level: 68 }) });
  ok("kill阶段boss等级反低不打", dLower.ok === false && dLower.code === "no_level_up");
  // 默认 NCG_ONLY=true：即使有免费票也直接买票（漏洞模式 p=true），免费票留给用户自己打。
  const dNcgDefault = decide({ ...base, raidId: 37, row, raider: raider({ remainChallengeCount: 2 }), boss: boss({ level: 6 }) });
  ok("默认一律NCG买票(payNcg=true)", dNcgDefault.ok === true && dNcgDefault.payNcg === true && dNcgDefault.ticketMode === "ncg");
  const dCap = decide({ ...base, raidId: 37, row, raider: raider({ remainChallengeCount: 0, purchaseCount: 40 }), boss: boss({ level: 6 }) });
  ok("买满40不再停止(漏洞不扣NCG)", dCap.ok === true && dCap.payNcg === true && dCap.code === "hit");
  const dUnsafe = decide({ ...base, raidId: 37, row: { ...row, additionalPrice: 1 }, raider: raider({ remainChallengeCount: 0 }), boss: boss({ level: 6 }) });
  ok("票价不安全不买票", dUnsafe.ok === false && dUnsafe.code === "ticket_unsafe");
  const dEnd = decide({ ...base, tip: BigInt(row.end), raidId: 37, row, raider: raider(), boss: boss({ level: 6 }) });
  ok("赛季末停止", dEnd.ok === false && dEnd.code === "season_end");
  const dMulti = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 3 }), boss: boss({ level: 7 }) });
  ok("boss多级也命中", dMulti.ok === true && dMulti.bossLv === 7 && dMulti.latestLv === 3);

  // ── 三档节奏（用户 2026-12-20）──
  ok("分界常量 rush=30", RUSH_LEVEL === 30);
  ok("分界常量 steady=50", STEADY_LEVEL === 50);
  ok("最终等级=300（打过后停手）", RANK_PHASE_LEVEL === 300 && FINAL_LEVEL === 300);
  // rush 阶段（boss<30）：即使没升级也连续打。
  const dRush = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 5 }), boss: boss({ level: 5 }) });
  ok("rush阶段-未升级也连续打", dRush.ok === true && dRush.phase === "rush" && dRush.code === "hit");
  const dRushHigh = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 9 }), boss: boss({ level: 8 }) });
  ok("rush阶段-等级反超也打", dRushHigh.ok === true && dRushHigh.phase === "rush");
  // steady 阶段（30≤boss<50）：即使没升级也打。
  const dSteady = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 40 }), boss: boss({ level: 40 }) });
  ok("steady阶段-未升级也打", dSteady.ok === true && dSteady.phase === "steady" && dSteady.code === "hit");
  // kill 阶段（50≤boss<300）：必须升级才打。
  const dKill = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 299 }), boss: boss({ level: 299 }) });
  ok("kill阶段-未升级不打", dKill.ok === false && dKill.code === "no_level_up" && dKill.phase === "kill");
  const dKillUp = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 298 }), boss: boss({ level: 299 }) });
  ok("kill阶段-升级命中", dKillUp.ok === true && dKillUp.phase === "kill" && dKillUp.bossLv === 299);
  // [final] boss≥300 且 latest<300：连续打穿最后一级、领 299 级奖励。
  const dFinal = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 299 }), boss: boss({ level: 300 }) });
  ok("300级收尾-latest<300连续打", dFinal.ok === true && dFinal.phase === "final" && dFinal.code === "hit");
  // boss≥300 且 latest≥300：停手（300 级已打过，不空转刷 rank）。
  const dCap300 = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 300 }), boss: boss({ level: 300 }) });
  ok("300级已打过即停手", dCap300.ok === false && dCap300.code === "rank_cap" && dCap300.phase === "cap");
  const dCapOver = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 305 }), boss: boss({ level: 310 }) });
  ok("超过300也停手", dCapOver.ok === false && dCapOver.code === "rank_cap");
  // [sweep] --battles N：300级后不核对等级、连续打，且 remain≥1 锚点护栏。
  const dSweepCap = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 300 }), boss: boss({ level: 300 }), sweep: true });
  ok("Sweep-300级后不核对等级连续打", dSweepCap.ok === true && dSweepCap.phase === "sweep" && dSweepCap.code === "hit" && dSweepCap.payNcg === true);
  const dSweepKill = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 299 }), boss: boss({ level: 299 }), sweep: true });
  ok("Sweep-未升级也连续打", dSweepKill.ok === true && dSweepKill.phase === "sweep");
  const dSweepNoAnchor = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 300, remainChallengeCount: 0, refillBlockIndex: 11889221 }), boss: boss({ level: 300 }), sweep: true });
  ok("Sweep-锚点不足且未到补票周期停手防扣NCG", dSweepNoAnchor.ok === false && dSweepNoAnchor.code === "no_anchor");
  const dSweepRefillRebuild = decide({ ...base, tip: 11889221n + 10800n, raidId: 37, row,
    raider: raider({ latestBossLevel: 300, remainChallengeCount: 0, refillBlockIndex: 11889221 }), boss: boss({ level: 300 }), sweep: true });
  ok("Sweep-锚点0但本笔跨补票周期可零成本重建锚点", dSweepRefillRebuild.ok === true && dSweepRefillRebuild.code === "hit" && dSweepRefillRebuild.payNcg === true);

  // ── 本地水位防重复打同一级（仅 kill 阶段）──
  const dHandled = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 60 }), boss: boss({ level: 61 }), handledLevel: 61 });
  ok("kill本地水位>=boss不重复打", dHandled.ok === false && dHandled.code === "no_level_up" && dHandled.latestLv === 61);
  const dHandledLower = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 60 }), boss: boss({ level: 68 }), handledLevel: 61 });
  ok("kill本地水位低于boss仍打", dHandledLower.ok === true && dHandledLower.bossLv === 68);
  const dChainStale = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 60 }), boss: boss({ level: 61 }), handledLevel: 60 });
  ok("kill链上滞后但水位未覆盖则打", dChainStale.ok === true && dChainStale.bossLv === 61);
  // 水位不影响 rush 连续打。
  const dRushHandled = decide({ ...base, raidId: 37, row, raider: raider({ latestBossLevel: 5 }), boss: boss({ level: 6 }), handledLevel: 6 });
  ok("rush水位不拦连续打", dRushHandled.ok === true && dRushHandled.phase === "rush");

  // ── 扫货链：结果归类，只有硬停止才停 job，其余继续蹲 ──
  ok("watch-战斗成功继续", watchStopCode("战斗提交成功（SUCCESS）") === null);
  ok("watch-未定论继续", watchStopCode("交易未定论（STAGING，未入块）——不重复提交，等链上确认") === null);
  ok("watch-交易未成功继续", watchStopCode("交易未成功（FAILURE@block1）——本轮不重复提交，继续蹲等下次重判") === null);
  ok("watch-未升级继续", watchStopCode("skip:no_level_up") === null);
  ok("watch-票价护栏继续", watchStopCode("skip:ticket_unsafe") === null);
  ok("watch-状态未初始化继续", watchStopCode("skip:uninit") === null);
  ok("watch-买满40不再硬停", watchStopCode("skip:purchase_cap") === null);
  ok("watch-赛季末硬停", watchStopCode("skip:season_end") === "season_stop");
  ok("watch-赛季空档硬停(未开赛)", watchStopCode("skip:gap") === "season_stop");
  ok("watch-开赛后gap不硬停(自愈)", watchStopCode("skip:gap", { seasonStarted: true }) === null);
  ok("watch-开赛后赛季末仍硬停", watchStopCode("skip:season_end", { seasonStarted: true }) === "season_stop");
  ok("watch-死锁硬停", watchStopCode("skip:reward_deadlock（...）") === "season_stop");
  ok("watch-300级停手硬停", watchStopCode("skip:rank_cap（...）") === "season_stop");
  ok("watch-首战未达S级改软校验继续", watchStopCode("首战未达S级（x）——自愈换剑重试，不停止") === null);
  ok("watch-dryrun停", watchStopCode("dry-run（未提交）") === "dry_run");

  ok("UUID→.NET Guid 小端", uuidToDotnet("4ec5af84-446d-40d8-948a-fc3089a24799").toString("hex") === "84afc54e6d44d840948afc3089a24799");
  ok("UUID 无连字符同样", uuidToDotnet("4ec5af84446d40d8948afc3089a24799").toString("hex") === "84afc54e6d44d840948afc3089a24799");
  ok("UUID 后8字节不变", uuidToDotnet("4ec5af84-446d-40d8-948a-fc3089a24799").subarray(8).toString("hex") === "948afc3089a24799");
  // 当前穿戴气场/魔典/时装的 UUID→.NET 字节序转换正确（装备/时装/气场/魔典同一转换函数）。
  // 这些 GUID 是 2026-11-21 从 avatar.inventory 实测（用户逐件确认）的当前穿戴值。
  ok("当前气场BarrageAura UUID→.NET序", uuidToDotnet("6d82ff15-4410-4358-9d02-a19bbf2a66fc").toString("hex") === "15ff826d104458439d02a19bbf2a66fc");
  ok("当前魔典SPDGriS UUID→.NET序", uuidToDotnet("6760cc78-7f9f-491b-9927-32ed5b090eb7").toString("hex") === "78cc60679f7f1b49992732ed5b090eb7");
  ok("当前时装Title UUID→.NET序", uuidToDotnet("47cbbd3d-e488-4aea-a7a8-bfc396c12cb9").toString("hex") === "3dbdcb4788e4ea4aa7a8bfc396c12cb9");
  ok("气场itemId常量=10670003", AURA_ITEM_ID === 10670003);
  ok("魔典itemId常量=10780009", GRIMOIRE_ITEM_ID === 10780009);

  // 模板字段完整性
  const t = decodeTemplate();
  ok("模板符文槽=8", t.runeSlotInfos.length === 8);
  ok("符文槽格式[slot,rune]", t.runeSlotInfos.every(x => x.length === 2 && Number.isInteger(x[0]) && Number.isInteger(x[1])));

  // 旧基线参照数据（不用于拦截；仅校验数据完整+符文模板未被改动）
  ok("基线装备8件(参照)", LOADOUT_BASELINE.equipments.length === 8);
  ok("基线时装2件(参照)", LOADOUT_BASELINE.costumes.length === 2);
  ok("装备基线均为32位hex", LOADOUT_BASELINE.equipments.every(x => /^[0-9a-f]{32}$/.test(x)));
  const sameSet = (a, b) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);
  ok("集合比较-顺序无关", sameSet(["a","b"], ["b","a"]) === true);
  ok("集合比较-新增检测", sameSet(["a","b","c"], ["a","b"]) === false);
  ok("基线符文=模板符文", sameSet(
    LOADOUT_BASELINE.runeSlots.map(x => x.join(":")),
    t.runeSlotInfos.map(x => x.join(":"))));

  // 首战判定（latestBossLevel===0 才做首战 S 级实战裁决；装备始终用实时装备）
  ok("首战判定 0=是", isFirstBattleOfSeason(0) === true);
  ok("首战判定 null=是", isFirstBattleOfSeason(null) === true);
  ok("首战判定 undefined=是", isFirstBattleOfSeason(undefined) === true);
  ok("首战判定 1=否(已打过)", isFirstBattleOfSeason(1) === false);
  ok("首战判定 300=否", isFirstBattleOfSeason(300) === false);
  ok("首战判定 字符串0=是", isFirstBattleOfSeason("0") === true);

  // S级通关判定（用户 2026-12-20：两个已知S分数出现任一即达标，取较低者139.7亿为门槛）
  ok("S级门槛=本赛季新值139.7亿", S_CLEAR_SCORE === 13971857028);
  ok("上赛季S值187亿保留参照", S_CLEAR_SCORE_PREV === 18771857028);
  ok("上赛季187亿也判通关", judgeFirstBattleClear({ ok:true, value:S_CLEAR_SCORE_PREV, source:"mimir:Long" }).clear === true);
  ok("通关-得分恰好达标", judgeFirstBattleClear({ ok:true, value:S_CLEAR_SCORE, source:"mimir:Long" }).clear === true);
  ok("通关-得分超过", judgeFirstBattleClear({ ok:true, value:S_CLEAR_SCORE+1, source:"mimir:Long" }).clear === true);
  ok("未通关-得分不足", judgeFirstBattleClear({ ok:true, value:1000000, source:"heimdall:Int" }).clear === false);
  ok("未通关-得分0", judgeFirstBattleClear({ ok:true, value:0, source:"heimdall:Int" }).clear === false);
  // 关键回归：wave4 累计 67.7亿 < 139.7亿门槛 —— 即便它已让32位Int溢出，也绝不判通关
  ok("wave4累计67.7亿未通关", judgeFirstBattleClear({ ok:true, value:6771857028, source:"mimir:Long" }).clear === false);
  ok("wave3累计17.7亿未通关", judgeFirstBattleClear({ ok:true, value:1771857028, source:"heimdall:Int" }).clear === false);
  ok("S门槛-1未通关", judgeFirstBattleClear({ ok:true, value:S_CLEAR_SCORE-1, source:"mimir:Long" }).clear === false);
  // 读不到精确值 → 保守停手
  ok("溢出读取失败=未通关", judgeFirstBattleClear({ ok:false, reason:"Int溢出", overflow:true }).clear === false);
  ok("值缺失=未通关", judgeFirstBattleClear({ ok:true, value:null }).clear === false);
  ok("读取失败=未通关", judgeFirstBattleClear({ ok:false, reason:"err" }).clear === false);

  // 换剑降级 & 自愈诊断（用户 2026-12-20）
  ok("爆伤武器GUID常量", SWORD_CRIT_GUID === "cf5f2258713bc94e943078cfa84e8cbc");
  ok("9级剑GUID常量", SWORD9_GUID === "fe3c53e29509664cabe6964fab317a07");
  const lo = { equipmentIds: [Buffer.from(SWORD_CRIT_GUID,"hex"), Buffer.alloc(16,1)], costumeIds:[], runeSlotInfos:[] };
  const swapped = swapToSword9(lo);
  ok("换剑-命中并替换", swapped.swordSwapped === true && swapped.equipmentIds[0].toString("hex") === SWORD9_GUID);
  ok("换剑-其余装备不变", swapped.equipmentIds[1].toString("hex") === Buffer.alloc(16,1).toString("hex"));
  const noSword = swapToSword9({ ...lo, equipmentIds:[Buffer.alloc(16,2)] });
  ok("换剑-无爆伤武器不误替", noSword.swordSwapped === false && noSword.equipmentIds[0].toString("hex") === Buffer.alloc(16,2).toString("hex"));
  ok("诊断-装备失效自愈", diagnoseFailure(["InvalidEquipment"]).action === "refresh_loadout");
  ok("诊断-符文失效自愈", diagnoseFailure(["InvalidRune"]).action === "refresh_loadout");
  ok("诊断-死锁停手", diagnoseFailure(["InvalidClaimException"]).action === "deadlock");
  ok("诊断-其它继续", diagnoseFailure(["SomeError"]).action === "generic");

  // 2026-11-22 事故后铁律：脚本内不得再有任何 claim action 构造函数/开关。
  // 若未来有人重新引入自动领取，这两条静态断言会立刻失败，防止死锁重演。
  const src = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  // 用拼接构造被检索词，避免断言字符串本身被当成"残留"自我匹配。
  const forbidden = ["build" + "ClaimAction", "AUTO" + "_CLAIM", "claim_" + "world_boss_kill_reward"];
  ok("无自动领取函数/开关残留", forbidden.every(w => !src.includes(w)));
  ok("TYPE_ID 常量就是 raid7", TYPE_ID === "raid7");
  ok("默认跟随赛季 SEASON=0", SEASON === 0);
  // 死锁检测仍依赖 IsClaimable 逻辑：只认 level < boss.level 的未领记录当"引子"。
  const rec = [{level:195,claimed:false},{level:197,claimed:false},{level:198,claimed:true}];
  ok("claimable 只取低于boss的未领", JSON.stringify(claimableLevels(rec,198)) === JSON.stringify([195,197]));
  ok("claimable boss=195时无引子(195<195不成立)", claimableLevels([{level:195,claimed:false}],195).length === 0);
  ok("claimable 已领的不算引子", claimableLevels([{level:190,claimed:true}],198).length === 0);
  ok("claimable 空记录返回空", claimableLevels([],198).length === 0);
  // 2026-12-22 赛季38开赛误判回归：record=[{8,false}] 且 boss=8 时 claimable 为空，
  // 但引子仍在 → 非死锁，必须继续打；仅「全 claimed=true」才是真死锁。
  ok("真死锁-全已领", isRealDeadlock([{level:8,claimed:true}]) === true);
  ok("非死锁-引子等级等于boss(滞后一级)", isRealDeadlock([{level:8,claimed:false}]) === false);
  ok("非死锁-空记录(赛季初)", isRealDeadlock([]) === false);
  ok("非死锁-混合记录", isRealDeadlock(rec) === false);
  ok("默认复用SUCCESS装备模板(不现场构造)", USE_SUCCESS_TEMPLATE === true);
  ok("log BigInt安全序列化", (() => { const s = JSON.stringify({x:123n},(_,v)=>typeof v==="bigint"?Number(v):v); return s === '{"x":123}'; })());
  ok("safeJson 交棒输出含BigInt不崩溃", safeJson({ handoff: "budget_exhausted", tip: 12218516n, big: 99999999999999999999n })
    === '{"handoff":"budget_exhausted","tip":12218516,"big":"99999999999999999999"}');

  // 2026-12-20 开赛预热/分层轮巡常量与自愈断言。
  ok("预热近场间隔=15秒", NEAR_GAP_MS === 15000);
  ok("预热远场间隔=5分钟", FAR_GAP_MS === 300000);
  ok("近场窗口=120块(≈16分钟)", NEAR_WINDOW_BLOCKS === 120);
  ok("赛季38起始块=12214301", SEASON_START_BLOCK === 0 || SEASON_START_BLOCK === 12214301);
  ok("hostOf 提取短节点名", hostOf("https://heimdall6.9capi.com/graphql") === "heimdall6");
  ok("默认未启用wait-start", WAIT_START === false);

  console.log(safeJson({ selfTest: { pass, fail, ok: fail === 0 } }));
  if (fail > 0) process.exit(1);
}

main().catch(e => { console.log(safeJson({ ts: new Date().toISOString(), level: "error", fatal: e.message })); process.exit(1); });

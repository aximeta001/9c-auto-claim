#!/usr/bin/env node
/**
 * Nine Chronicles (Heimdall) — 自动领取巡逻奖励 / 日常奖励
 * ----------------------------------------------------------------
 * 每次运行做一次「检查 + 领取」，供定时任务反复调用：
 *   1. 从链上读取当前 tip、角色的 dailyRewardReceivedIndex、patrol 解锁区块
 *   2. 判断两个奖励是否到了可领取区块
 *   3. 对可领取的奖励，逐笔签名并提交交易（单笔交易只允许 1 个 action）
 *   4. 输出结构化 JSON 结果，退出码 0=正常（含"未到时间/已跳过"），1=有失败
 *
 * 私钥只从环境变量 NC_PRIVATE_KEY 读取（32 字节 hex，可带 0x），
 * 绝不写进本文件、不写日志、不落盘。
 *
 * 用法：
 *   NC_PRIVATE_KEY=xxxx node claim.mjs                 # 一次性检查+领取（兼容旧调用）
 *   NC_PRIVATE_KEY=xxxx node claim.mjs --dry-run       # 只检查不提交
 *   NC_PRIVATE_KEY=xxxx node claim.mjs --reward daily  # 只领某一种
 *   NC_PRIVATE_KEY=xxxx node claim.mjs --watch         # 蹲守：远离窗口秒退、临近自等待、领完即止
 *   NC_PRIVATE_KEY=xxxx node claim.mjs --daemon        # 自接力常驻：守满整个 job 预算，交棒给下一个 job
 *   NC_PRIVATE_KEY=xxxx node claim.mjs --daemon --no-sweep  # 关闭「AP 满时先 sweep」前置
 *   NC_PRIVATE_KEY=xxxx node claim.mjs --daemon --sweep-attempts 3  # sweep 最多试 3 笔
 *   node claim.mjs --self-test                         # 离线自测纯逻辑（含重试决策，不联网）
 *
 * AP 满时先 Sweep：链上 daily_reward7 并无「AP 满不能领」检查，AP 满时领取照样
 * SUCCESS，但它只把 AP 补满到 120（ActionPointMax），等于零收益且白耗一个冷却周期。
 * 故提交日常奖励前，若链上 actionPoint 已满，先发一笔 hack_and_slash_sweep10
 * 消耗掉 AP，再领，才能真正拿到 120 AP。巡逻奖励不涉 AP，不触发。
 *
 * Sweep 现场构造（2026-11-23 重写，替换旧的「套用历史 SUCCESS 模板」）：
 *  装备/时装每笔都从链上 avatar.inventory 的【当前穿戴】实时读取，绝不套旧模板 ——
 *  旧模板的装备 GUID 会被换装弄失效，链上报 ItemDoesNotExistException，反复重试
 *  永远失败（2026-11-22 赛季中就因套旧模板连续失败 30 笔无人知晓）。符文槽因
 *  GraphQL 读不到装配关系，沿用最近 SUCCESS sweep 模板的槽位并用 runes 列表校验。
 *  战场只认链上终态：失败后读 transactionResult.exceptionNames 诊断根因，【本轮立即】
 *  按维度升级修复再打 —— 装备失效→重读穿戴；CP 不足→关卡降 10 级（worldId 重算）；
 *  未知→重试后降关卡。符文恒用链上最近一笔非空冒险符文，绝不用空符文（会把用户符文清空）。
 *  失败绝不留到下轮：在本次 job 内循环"诊断→修复→重试"直到成功，成功立即领日常。
 *  每笔换新 id + nonce，重试前复核链上 AP 防重复提交。
 *  仅硬护栏（最大次数/时间预算）触顶仍未成功才 Step Summary 告警（含异常/关卡/装备
 *  差异）：AP 满却 sweep 未成功时直接领日常是零收益且白耗 2550 块冷却，故暂不领，
 *  保持 AP 满，待下次唤醒立即重修、修成即领。巡逻不受 AP 影响照常领。
 *
 * --watch 把「等待」搬进本次 job 内部：闹钟只需在解锁窗口内把 job 叫醒一次，
 * 之后由本循环按链上区块自行推进，不依赖闹钟准时、不依赖跨运行状态文件。
 *
 * --daemon 是纯 GitHub 自维持链条的运行体：job 由 workflow 的接力 step 一个接一个
 * 唤起，本循环在单个 job 内持续值守多个奖励周期（默认 5.5h，< GitHub 单 job 6h 上限），
 * 领完不退出，靠「已处理解锁块锁定」实现幂等，直到预算耗尽正常交棒。
 *
 * 依赖：@planetarium/{account,tx,bencodex,lib9c}（见同目录 package.json）
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RawPrivateKey, Address } from "@planetarium/account";
import { signTx, encodeSignedTx } from "@planetarium/tx";
import { randomBytes, createHmac } from "node:crypto";
import { encode, decode, BencodexDictionary } from "@planetarium/bencodex";
import { DailyReward, MEAD, fav, HEIMDALL_GENESIS_HASH } from "@planetarium/lib9c";

// ---------------- 配置 ----------------
// 定时任务是无人值守会话，不会保留环境变量，故默认从脚本同目录 .env 读取。
// 优先级：进程环境变量 > .env 文件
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

// ---------------- 多角色（同一 agent 下的多个 avatar） ----------------
// 一个 keystore/私钥对应一个 agent，一个 agent 下可以有多个 avatar（角色）。
// 三个角色共用同一 signer，因而共用同一条 nonce 队列 —— 若开三条并行常驻链，
// 会互相抢 nonce 造成 FAILURE。所以必须在「同一进程内串行」依次处理每个角色：
// 每笔交易提交前都重新取 nextTxNonce，绝不并发提交。
//
// NC_AVATARS 支持 "名字:0x地址" 或纯 "0x地址"，用逗号/空白分隔；
// 不配置时用下面三个已在 Heimdall 链上核实的角色（同属 agent 0x491b…c3f）。
// 注意：.env 里由 import-key.mjs 写入的 NC_AVATAR 只用于归属校验参考，
// 不参与角色列表决定 —— 否则 GitHub runner 上会退化成只跑一个角色。
const DEFAULT_AVATARS = [
  "bnb:0xAC9D450C69dF27ee290C90EC61c4B76154b0A21c",
  "bnbyes:0x3614521b77116568211b70d109A2822C15ec5044",
  "tomoon:0x897fD3F58c87F26b5C13F78656E688B2a89C6eF1",
];
function parseAvatars(spec) {
  const out = [];
  for (const part of String(spec).split(/[,\s]+/)) {
    if (!part) continue;
    const i = part.indexOf(":");
    const label = i >= 0 ? part.slice(0, i) : `avatar${out.length + 1}`;
    const addr = i >= 0 ? part.slice(i + 1) : part;
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new Error(`角色地址格式错误: ${part}`);
    out.push({ label, address: addr });
  }
  if (!out.length) throw new Error("NC_AVATARS 为空：至少需要一个角色");
  return out;
}
const AVATARS = parseAvatars(ENV.NC_AVATARS || DEFAULT_AVATARS.join(","));
const CFG = {
  avatarAddress: AVATARS[0].address,   // 兼容旧字段 = 主角色
  avatars: AVATARS,
  privateKey: ENV.NC_PRIVATE_KEY || "",
  // 两个 Heimdall RPC，按优先级做 failover
  rpcUrls: [
    "https://heimdall-rpc-1.nine-chronicles.com/graphql",
    "https://heimdall6.9capi.com/graphql",
  ],
  mimir: "https://mimir.nine-chronicles.dev/heimdall/graphql/",
  api9c: "https://api.9capi.com",
  dailyInterval: 2550n,   // DailyReward.cs: DailyRewardInterval
  patrolInterval: 5400n,  // PatrolRewardSheet.csv: interval
  // 提交后等待上链确认的轮询参数
  confirmTries: 12,
  confirmIntervalMs: 5000,
};

// 当前正在处理的角色。所有链上查询 / 交易构造都读它，由 setActive 串行切换。
// 单角色配置下 ACTIVE 恒等于 AVATARS[0]，行为与旧版完全一致。
let ACTIVE = AVATARS[0];
function setActive(av) { ACTIVE = av; }
function activeAddress() { return ACTIVE.address; }
function taskKey(av, reward) { return `${av.label}|${reward}`; }

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const onlyIdx = args.indexOf("--reward");
const ONLY = onlyIdx >= 0 ? args[onlyIdx + 1] : null; // "daily" | "patrol" | null
const REWARDS = ONLY ? [ONLY] : ["daily", "patrol"];

// ---------------- 蹲守模式参数（--watch） ----------------
// 全部可用命令行覆盖，便于演练与调参；默认值针对 15 分钟心跳 + 加密 schedule
// 的双源闹钟，窗口取 900 块（≈2 小时）以保证「窗口内至少一次成功触发」。
const WATCH = args.includes("--watch");
const numArg = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && Number.isFinite(Number(args[i + 1])) ? Number(args[i + 1]) : def;
};
const WATCH_WINDOW   = BigInt(Math.max(1, Math.trunc(numArg("--watch-window", 900))));
const POLL_FROM      = 40n;                                        // 剩 40 块起进入密集轮询
const POLL_SEC       = Math.max(1, Math.trunc(numArg("--poll-seconds", 60)));
const SLEEP_CAP_SEC  = 300;                                       // 单次最长睡 5 分钟，醒后重算
const BLOCK_SEC_EST  = 7;                                         // 保守估计（实际约 7~9s），宁可早醒
const MAX_WATCH_MS   = Math.max(10, numArg("--max-watch-seconds", 140 * 60)) * 1000;
// 仅 dry-run 生效的演练钩子：把解锁块伪装成「首轮 tip + N 块」，快速走完整个循环
const SIM_DELTA = args.includes("--simulate-unblock-delta")
  ? BigInt(Math.max(0, Math.trunc(numArg("--simulate-unblock-delta", 0))))
  : null;

// ---------------- 自接力常驻模式（--daemon） ----------------
// 与 --watch 的三点区别：
//  · 永不秒退：远离解锁窗口也留在 job 内按区块数休眠，直到时间预算耗尽才交棒
//  · 领完不退出：把「已处理的解锁块」锁住，链上刷新出更大的解锁块后自动进入下一周期
//  · 幂等靠内存锁而非跨运行状态文件：交易上链/索引有延迟，锁可防止读到旧解锁块时
//    重复提交；但锁带 TTL 兜底 —— 到期链上仍未刷新就主动解锁复核，绝不无限等待漏领
// 接力由 workflow 的独立 step（if: always()）完成，脚本崩溃/超时也不会断链。
const DAEMON = args.includes("--daemon");
const MAX_RUN_MS = Math.max(10, numArg("--max-run-seconds", 330 * 60)) * 1000; // 5.5h < 单 job 6h 上限
const DAEMON_CAP_SEC = Math.max(30, Math.trunc(numArg("--daemon-sleep-cap", 900)));
// 同一解锁块领取后的静默期：期间链上状态若尚未刷新，不重复判定，避免重复提交
const HANDLED_TTL_MS = 30 * 60 * 1000;
// 仅 dry-run 演练生效：模拟 tip 每轮前进块数、领取后解锁块前进块数（用于快速走多周期）
const SIM_TIP_STEP = BigInt(Math.max(1, Math.trunc(numArg("--simulate-tip-step", 20))));
const SIM_CYCLE_BLOCKS = BigInt(Math.max(1, Math.trunc(numArg("--simulate-cycle-blocks", 60))));
// 仅 dry-run 演练生效：模拟 AP 满（让 watchClaim 走一遍 would_sweep 路径，绝不联网/提交）
const SIM_AP_FULL = args.includes("--simulate-ap-full");

// ---------------- 窗口早退（省流） ----------------
// 定时任务是固定频率唤起，无法「平时不跑、临近才跑」。所以由脚本自己早退：
// 远离解锁时只发 1 个轻量 tip 请求就退出，不查 Mimir / 9CAPI、不做归属校验、
// 不构造交易。解锁块缓存仅用于「提前跳过」，绝不用于提交判断 —— 一旦 tip
// 接近或超过缓存解锁块，必走完整链上复核，以链上权威状态为准。
const NO_IDLE_SKIP = args.includes("--no-idle-skip");
const wbIdx = args.indexOf("--window-blocks");
const WINDOW_BLOCKS = wbIdx >= 0 && Number.isFinite(Number(args[wbIdx + 1]))
  ? BigInt(Math.max(0, Math.trunc(Number(args[wbIdx + 1]))))
  // 窗口必须 >= 一次唤起间隔内链上前进的块数，否则可能一步跨过窗口。
  // 15 分钟唤起：按最坏 5 秒/块 ≈ 180 块，取 200 块留余量（约 27 分钟 @8s/块）。
  : 200n;
const IDLE_SKIP = !DRY && !NO_IDLE_SKIP; // dry-run 是人工验证，强制走完整流程
const STATE_FILE = path.join(DIR, ".state.json");
// 缓存最长有效期：即使解锁块被意外写错，也强制在 14 小时内做一次完整复核
const MAX_CACHE_AGE_MS = 14 * 3600 * 1000;

const TYPE_ID = { daily: "daily_reward7", patrol: "claim_patrol_reward" };
const INTERVAL = { daily: CFG.dailyInterval, patrol: CFG.patrolInterval };

// ---------------- AP 满时先 Sweep 消耗（仅日常奖励） ----------------
// 依据 Lib9c/Action/DailyReward.cs：Execute 里没有任何 AP 检查，只做
//   SetActionPoint(avatarAddress, ActionPointMax = 120)  ← 「补满」而非「加 120」
// 于是 AP 已满时领取照样 SUCCESS，但收益为 0，却把 dailyRewardReceivedIndex
// 刷到当前块、白等一个 2550 块冷却。所以在提交 daily_reward7 之前，先发一笔
// hack_and_slash_sweep10 把 AP 消耗掉，再领，才能真正拿到 120 AP。
// 巡逻奖励 claim_patrol_reward 与 AP 无关，不触发。
const AP_MAX = 120;                    // DailyReward.ActionPointMax
const SWEEP_TYPE_ID = "hack_and_slash_sweep10";
const SWEEP_AP_THRESHOLD = 120;        // 当前 AP >= 此值视为「满」，需要提前消耗
const SWEEP_ENABLED = !args.includes("--no-sweep");   // 默认开启
// 每次 sweep 固定消耗多少 AP（目标：把 120AP 全部用掉 = 30 次 sweep，不浪费）。
// 模板里的 actionPoint 会跟着「最近一次手动 sweep」漂移（实测出现过 80/120），
// 若沿用 80 只消耗 80AP，剩 40AP 被 daily 补回，等于白丢 40AP 的 sweep 收益。
// 依据 Lib9c/Action/HackAndSlashSweep.cs Execute：
//   · 对 actionPoint 的唯一硬校验是 actionPoint <= 当前 AP（没有 120 上限）
//   · playCount = actionPoint / CostAP，CostAP 由 StageSheet+质押系数决定
//   · CP 校验 (cp >= SweepRequiredCPSheet[stageId].RequiredCP) 与 playCount 无关
//   · stage446 的 EntryCostItemId = 0（无入场材料），playCount 变大无需改材料字段
// 且 shouldSweep 只在链上 AP >= 120 时才触发，故覆盖成 120 必然满足链上校验。
// 上限钳到 120：绝不能提交超过当前 AP 的值（否则 NotEnoughActionPointException）。
const SWEEP_AP_TARGET = Math.max(1, Math.min(SWEEP_AP_THRESHOLD,
  Math.trunc(numArg("--sweep-ap", SWEEP_AP_THRESHOLD))));
// ---- sweep 失败：本轮内立即诊断→立即修复→立即重试，直到成功 ----
// 原则（用户明确要求）：发现 sweep 失败，绝不留到「下一轮」再修。同一个 job
// 内就循环：读链上回执异常名 → 诊断根因 → 针对性修复（重读现场装备/符文、
// 关卡兜底降级）→ 立即重试，直到成功；sweep 成功立即领日常。
// 每轮重试前读链上 actionPoint 复核：若 AP 已被消耗，说明上一笔其实成功了
// （confirmTx 超时但链上 SUCCESS），立即判成功去领日常，绝不重复提交。
// 链上幂等：多笔 sweep 同时上链最多一笔扣 120 AP，其余 FAILURE 无副作用。
// SWEEP_MAX_ATTEMPTS 仅作防死循环的硬护栏（失败交易不扣 AP 但烧 gas），不是
// 「试几次就放弃交下一轮」——默认 20 足够覆盖装备刷新+逐级降级+重试。
// 只有确定性不可恢复或硬护栏用尽才停止并告警人工介入，而不是推给下一轮。
const SWEEP_MAX_ATTEMPTS = Math.max(1, Math.min(60, Math.trunc(numArg("--sweep-attempts", 20))));
const SWEEP_RETRY_GAP_MS = Math.max(0, numArg("--sweep-retry-gap-ms", 4000));
// 每笔 sweep 给足确认时间（与日常相同），让每次尝试尽量落到确定的终态，
// 而不是半途 PENDING 就又提一笔、把多笔 sweep 堆在链上。
const SWEEP_CONFIRM_TRIES = Math.max(1, Math.min(CFG.confirmTries,
  Math.trunc(numArg("--sweep-confirm-tries", CFG.confirmTries))));
// sweep 本轮修复循环的整体硬预算：20 轮 ×(确认最多 60s + 间隔 4s) 最坏约 21 分钟，
// 给足"发现失败→诊断→修复→重试直到成功"的时间；到点仍未成功才停止告警。
// 注：每轮 confirmTx 最多 12×5s=60s，实际只在交易迟迟不出终态时才会跑满。
const SWEEP_BUDGET_MS = Math.max(1000, numArg("--sweep-budget-seconds", 1280)) * 1000;
// ---- sweep 现场构造配置（2026-11-23）----
// 扫荡关卡：固定无入场材料区（400-450 全部 entryCostItemId=0）。绝不跟随历史
// SUCCESS 模板的 stageId —— 那可能是用户手工打的高级关（如 488 需入场材料
// 500001×N），现场构造不带 entryCost 字段会 InvalidActionFieldException，背包
// 没材料还会 NotEnoughMaterial。CP 不足时在 [SWEEP_MIN_STAGE, SWEEP_DEFAULT_STAGE]
// 区间内逐级下调（见 SWEEP_CP_FALLBACK_STEP）。
const SWEEP_DEFAULT_STAGE = Math.max(1, Math.trunc(numArg("--sweep-stage", 446)));
// 装备槽：6 常规(WEAPON/ARMOR/BELT/NECKLACE/RING×2, equipped=true) + 可选气场
// (AURA) + 可选魔典(GRIMOIRE)。气场/魔典一律按 itemSubType 取，优先当前装备的、
// 否则从背包补最高级 —— 绝不硬编码 itemId。2026-11-24 回归根因：旧代码硬编码
// 魔典 id=10780009，但 bnbyes 的魔典是 10770002、tomoon 当前只穿 6 件（气场/
// 魔典未装备），全被误判"装备不完整"→ 本地构造卡死 → 日常停领。
const REGULAR_EQUIP_TYPES = new Set(["WEAPON", "ARMOR", "BELT", "NECKLACE", "RING"]);
// 常规装备按槽位收敛（2026-11-26）：市场扫货可能给一个角色塞进多件同类已装备装备
// （bnb 实测 14 件），旧代码"恰好 6 件"的硬校验会让 sweep 在构造阶段直接抛错、
// 日常永远领不出来。这里明确每个槽位要几件，总共恒定 6 件。
const REGULAR_SLOTS = [
  ["WEAPON", 1], ["ARMOR", 1], ["BELT", 1], ["NECKLACE", 1], ["RING", 2],
];
const AURA_SUBTYPE = "AURA";         // 气场槽（id 因角色而异，不硬编码）
const GRIMOIRE_SUBTYPE = "GRIMOIRE"; // 魔典槽（id 因角色而异，不硬编码）
// stage→world：WorldSheet 里每 50 关一个 world（1-50→1, 401-450→9, 451-500→10…）
function worldOfStage(stage) { return Math.ceil(Number(stage) / 50); }
// CP 不足时每次下调的关卡数（worldId 由 worldOfStage 重算）。0=不降级，只重试。
const SWEEP_CP_FALLBACK_STEP = Math.max(0, Math.trunc(numArg("--sweep-cp-fallback-step", 10)));
// 允许的最低关卡（防止一路降到 stage1 低收益区）；默认 400（world 8 起）。
const SWEEP_MIN_STAGE = Math.max(1, Math.trunc(numArg("--sweep-min-stage", 400)));
// 同一 stage 因「非装备/非CP」原因失败的最大重试次数（避免未知异常无限空转）。
const SWEEP_MAX_SAME_STAGE_RETRY = Math.max(1, Math.trunc(numArg("--sweep-same-stage-retry", 2)));

// ---------------- 工具 ----------------
async function gql(url, query, variables = {}, timeoutMs = 45000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "9c-auto-claim/1.0" },
      body: JSON.stringify({ query, variables }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

// 依次尝试多个 RPC，返回第一个成功的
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

function log(obj) { console.log(JSON.stringify({ ts: new Date().toISOString(), ...obj })); }

// ---------------- WB 早期让车（用户 2026-12-20）----------------
// 撞车根因：WB 脚本与 claim 共用同一 signer/私钥，但不同 GitHub 并发组，早期 boss<50 时
// WB 每 8~16 秒连打一笔，与领日常/巡逻提交可能同块撞 nonce → 两边都失败。
// 用户要求：撞车只在 WB 早期有意义，后期（boss≥50 盯升级、频率低）无需检测。
// 方案：claim 提交前读链上当前 raidId + boss level，早期则【等待】让 WB 先打，单次上限 2 分钟。
const WB_YIELD_ENABLE = !args.includes("--no-wb-yield");
const WB_YIELD_MAX_SEC = Math.max(1, Math.trunc(numArg("--wb-yield-max-sec", 120))); // 单次让车上限2分钟
const WB_YIELD_POLL_SEC = 8;                    // 每 8 秒复查一次 boss level
const WB_EARLY_LEVEL = 50;                     // boss<50 = WB 早期（rush<30 + steady 30~50）
const WB_RAID_CONST = "0x0000000000000000000000000000000000000015";
const WB_STATUS_RPC = "https://heimdall6.9capi.com/graphql";
function wbDerive(addrHex, s) {
  const a = Address.fromHex(addrHex).toBytes();
  const h = createHmac("sha1", Buffer.from(s, "utf8")).update(a).digest();
  return "0x" + h.subarray(0, 20).toString("hex");
}
// 读 WB 当前 boss 等级。返回 {early, bossLevel, raidId} 或 null（读不到=不让车，正常领取）。
async function wbEarlyState() {
  try {
    const d = await gql(WB_STATUS_RPC, "{ nodeStatus { tip { index } } }", {}, 12000);
    const tip = Number(d.data?.nodeStatus?.tip?.index);
    if (!Number.isFinite(tip)) return null;
    const r = await gql(WB_STATUS_RPC,
      "query($b:Long!){ stateQuery { raidId(blockIndex:$b) } }", { b: tip }, 12000);
    const raidId = r.data?.stateQuery?.raidId;
    if (r.errors || raidId == null) return null;   // 赛季空档 → 不让车
    const bossAddr = wbDerive(WB_RAID_CONST, String(raidId));
    const s = await gql(WB_STATUS_RPC,
      "query($b:Address!){ stateQuery { worldBossState(bossAddress:$b){ level } } }",
      { b: bossAddr }, 12000);
    const lv = s.data?.stateQuery?.worldBossState?.level;
    if (lv == null) return null;
    const bossLevel = Number(lv);
    return { early: Number.isFinite(bossLevel) && bossLevel >= 1 && bossLevel < WB_EARLY_LEVEL, bossLevel, raidId: Number(raidId) };
  } catch (_) { return null; }   // 读不到就正常领取，绝不因让车逻辑卡住日常
}
// 让车：早期（boss<50）暂停本轮提交，等 WB 打一会儿。单次等待上限 WB_YIELD_MAX_SEC。
// 返回 { yielded, state }：yielded=true 表示本轮应跳过提交、下轮重判。
async function yieldForWbEarly(reward) {
  if (!WB_YIELD_ENABLE || DRY) return { yielded: false, state: null };
  const st0 = await wbEarlyState();
  if (!st0 || !st0.early) return { yielded: false, state: st0 };
  log({ level: "info", reward, msg: `WB 早期(boss ${st0.bossLevel}<${WB_EARLY_LEVEL})，让车暂停提交，避免撞 nonce` });
  const deadline = Date.now() + WB_YIELD_MAX_SEC * 1000;
  let st = st0;
  while (st && st.early && Date.now() < deadline) {
    await sleepMs(WB_YIELD_POLL_SEC * 1000);
    st = await wbEarlyState();
  }
  const done = !st || !st.early;
  log({ level: "info", reward, msg: done
        ? `WB 已过早期(boss ${st?.bossLevel ?? "?"})，让车结束，恢复提交`
        : `让车达上限 ${WB_YIELD_MAX_SEC}s 仍处早期(boss ${st.bossLevel})，恢复提交（不无限等）` });
  return { yielded: false, state: st };  // 等待已执行完，本轮可继续提交（不跳过）
}

// ---------------- 解锁块缓存（供窗口早退） ----------------
// 只缓存「下次可领取区块」这一个权威值，领取成功后该缓存自动失效：
// 因为 tip 已越过旧的解锁块，下一轮必然进入完整检查并从链上刷新。
function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return s && typeof s === "object" ? s : null;
  } catch (_) { return null; }
}
function writeState(s) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(s), { mode: 0o600 });
    fs.chmodSync(STATE_FILE, 0o600);
  } catch (e) {
    log({ level: "warn", msg: "状态缓存写入失败（不影响本次执行）", detail: String(e.message) });
  }
}

// 是否可窗口早退：缓存有效、完整，且所有待检查奖励都远离解锁点。
// 任一条件不满足 → 返回 null，走完整链上检查（保守，绝不因缓存误事）。
function idleSkipDecision(tip) {
  if (!IDLE_SKIP) return null;
  const s = readState();
  if (!s || s.version !== 1 || !s.unblock || !Number.isFinite(s.updatedAt)) return null;
  if (Date.now() - s.updatedAt > MAX_CACHE_AGE_MS) return null;  // 到期强制复核
  const pending = REWARDS.map((r) => {
    const ub = s.unblock[r];
    return typeof ub === "number" && Number.isFinite(ub) ? ub : null;
  });
  if (pending.some((x) => x === null)) return null;               // 缓存不完整
  const nearest = Math.min(...pending);
  const remaining = nearest - Number(tip);
  if (remaining <= Number(WINDOW_BLOCKS)) return null;            // 已进入窗口
  return {
    nearestUnblockBlock: nearest,
    blocksRemaining: remaining,
    msg: `远离解锁窗口（最近还需约 ${(remaining * 8 / 3600).toFixed(1)} 小时），跳过完整检查`,
  };
}

// ---------------- 链上状态读取 ----------------
async function getTip() {
  const d = await gqlRpc("{ nodeStatus { tip { index } genesis { hash } } }");
  const ns = d.data.nodeStatus;
  return { tip: BigInt(ns.tip.index), genesis: ns.genesis.hash, rpc: d._url };
}

// 读角色链上状态：日常领取区块 + 当前 AP + 所属 agent 地址（用于私钥归属校验）
// actionPoint 是链上权威值（DailyReward 会把它补满到 120）；读不到就返回 null，
// shouldSweep 会据此保守跳过 sweep，绝不臆测。
async function getAvatarState() {
  const q = "query($a:Address!){ stateQuery { avatar(avatarAddress:$a){ actionPoint dailyRewardReceivedIndex agentAddress } } }";
  const d = await gqlRpc(q, { a: activeAddress() });
  const av = d.data?.stateQuery?.avatar;
  return {
    dailyReceivedIndex: av?.dailyRewardReceivedIndex == null ? 0n : BigInt(av.dailyRewardReceivedIndex),
    actionPoint: av?.actionPoint == null ? null : Number(av.actionPoint),
    agentAddress: av?.agentAddress || null,
  };
}

// 巡逻奖励：优先用 9CAPI 的解锁区块；失败则回退到 Mimir 最近一次成功领取 + 5400
async function getPatrolUnblock() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 30000);
    const r = await fetch(CFG.api9c + "/PatrolUnblockIndexHeimdall", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ avatarAddress: activeAddress() }), signal: ctrl.signal,
    });
    clearTimeout(t);
    const j = await r.json();
    if (typeof j.patrolClaimBlock === "number") {
      return { unblock: BigInt(j.patrolClaimBlock), source: "9capi" };
    }
  } catch (_) { /* 回退 */ }
  // 回退：Mimir 查最近一次该角色、且 signer 匹配的 claim_patrol_reward 成功交易
  try {
    const q = `query($a:Address!){ transactions(filter:{avatarAddress:$a,actionTypeId:"claim_patrol_reward"},take:5){
      items { blockIndex object { signer } } } }`;
    const d = await gql(CFG.mimir, q, { a: activeAddress() });
    const items = d.data?.transactions?.items || [];
    if (items.length) {
      return { unblock: BigInt(items[0].blockIndex) + CFG.patrolInterval, source: "mimir" };
    }
  } catch (_) { /* 继续 */ }
  return { unblock: 0n, source: "unknown" };
}

// ---------------- 交易构造与提交 ----------------
function buildActionValue(reward, avatarAddr) {
  if (reward === "daily") {
    return new DailyReward({ avatarAddress: avatarAddr }).bencode();
  }
  // claim_patrol_reward：与 9CAPI PatrolClaimHeimdall 返回值逐字节一致
  return new BencodexDictionary([
    ["type_id", "claim_patrol_reward"],
    ["values", avatarAddr.toBytes()],
  ]);
}

// ---------------- AP 满时先 Sweep 消耗（详见文件头说明） ----------------
// 只在「日常奖励 + 链上 actionPoint 已达上限」时才需要提前消耗 AP。
// ap 读不到（null）/ 开关关闭 / 巡逻奖励：一律返回 false，绝不臆测。
function shouldSweep(reward, ap) {
  return SWEEP_ENABLED && reward === "daily" &&
    ap !== null && ap !== undefined && Number.isFinite(ap) &&
    ap >= SWEEP_AP_THRESHOLD;
}

// 纯决策（不联网，供 --self-test 覆盖）：一轮 sweep 之后下一步怎么走。
//   success   — 已确认 AP 被消耗：交易回执 SUCCESS，或重试前复核链上 AP 已低于满值
//   repair    — 本轮未成功（FAILURE/INVALID/PENDING/异常）：立即诊断并按维度修复后重试
//   exhausted — 仅在硬护栏（最大次数/时间预算）触顶时返回，才停止告警人工介入
// 关键：没有「下轮再修」这一档。失败一律本轮内继续修复重试，直到成功再领日常。
// 另：confirmTx 超时(PENDING) 或回执 FAILURE 时，只要链上 AP 已掉下来就说明那笔
// 其实生效了 —— 只认链上，不认回执；否则会重复提交、白耗 nonce，甚至出现
// 「sweep 已扣 AP、脚本却判失败去领日常」的错配。
function sweepDecision({ txStatus, chainAp, attempt, maxAttempts }) {
  if (txStatus === "SUCCESS") return "success";
  if (chainAp !== null && chainAp !== undefined && Number.isFinite(chainAp) &&
      chainAp < SWEEP_AP_THRESHOLD) return "success";
  if (attempt >= maxAttempts) return "exhausted";
  return "repair";
}

// 2026-11-23：只有 sweep 真正成功(status=swept)才允许领日常。
// 失败/未确认/演练(would_sweep)一律返回 false —— AP 满直接领日常是零收益
// 还白耗一个 2550 块冷却周期，必须先诊断修复成功、消耗掉 AP 再领。
function sweepAllowsClaim(status) {
  return status === "swept";
}

// 失败根因诊断（2026-11-23）：把 exceptionNames 映射为具体修复动作，代替过去
// 「无脑重试同一笔」的死循环。只按链上回执的异常名判断，不臆测。
//   refresh_loadout — 装备/符文 GUID 失效（换装/分解）→ 重新现场读穿戴装备再打
//   lower_stage     — CP 不足 → 关卡下调一级（worldId 重算）
//   retry           — 其它/未知异常 → 同参数有限重试
//   stop            — 明确不可恢复（如关卡锁/AP 逻辑冲突）→ 停止并告警
function diagnoseSweepFailure(exceptionNames) {
  const names = (exceptionNames || []).filter(Boolean).map(String);
  const joined = names.join("|");
  // 符文「不符」：符文 id 不在表/槽位类型不匹配/重复符文/槽被锁。这类异常是
  // 「符文槽与当前装配不一致」，必须【重新读链上符文模板】才能修；只重读装备无效，
  // 会陷入无限重试（用户："失败修复不了，符文不符怎么办"）。2026-11-28 新增。
  if (/RuneListNotFound|SlotRuneType|IsUsableSlot|IsEquippableRune|DuplicatedRuneId|SlotIsLocked|SlotNotFound|RuneInfosIsEmpty|InvalidRune/i.test(joined)) {
    return { action: "refresh_runes", reason: "符文槽与链上装配不符，需重新读取符文模板", names };
  }
  // 装备/符文不在背包：换装后旧 GUID 失效，正是 2026-11-22 连败的根因。
  if (/ItemDoesNotExist|Equipment.*NotFound|Rune.*NotFound|InvalidEquipment/i.test(joined)) {
    return { action: "refresh_loadout", reason: "装备/符文 GUID 已失效（可能刚换装）", names };
  }
  // CP 不够：降关卡是唯一可靠解（读不到实时 CP，只能靠链上异常反馈逐级试）。
  if (/NotEnoughCombatPoint|CombatPoint/i.test(joined)) {
    return { action: "lower_stage", reason: "CP 不足，需降低扫荡关卡", names };
  }
  // 关卡/世界不合法：可能 stage 超过了已解锁，降一级通常也能解。
  if (/InvalidStage|Stage.*Not.*Unlock|InvalidWorld|World.*Not.*Unlock/i.test(joined)) {
    return { action: "lower_stage", reason: "关卡/世界校验失败", names };
  }
  // 入场材料不足（高关需要门票材料）：降关卡到无入场材料区。
  if (/NotEnoughMaterial|InsufficientMaterial|NotEnoughItem/i.test(joined)) {
    return { action: "lower_stage", reason: "入场材料不足", names };
  }
  // 字段校验失败：最常见是关卡需入场材料但 action 未声明 entryCost（如 488 关），
  // 或装备槽数量/顺序不符。降回无入场材料区 + 本轮立即重读装备。
  if (/InvalidActionField|EntryCost|Declared entry cost|InvalidEquipment|InvalidCostume/i.test(joined)) {
    return { action: "lower_stage", reason: "字段校验失败(入场材料/装备槽)，回退无材料区", names };
  }
  if (!names.length) return { action: "retry", reason: "无异常名（超时/PENDING）", names };
  return { action: "retry", reason: "其它异常", names };
}

// 重试前复核链上 AP（只认链上权威值）。读不到返回 null —— 不臆测为成功，
// 让重试/降级兜底，绝不因为一次 RPC 抖动就误判。
async function readChainApQuiet() {
  try {
    const av = await getAvatarState();
    return av.actionPoint === null || av.actionPoint === undefined ? null : av.actionPoint;
  } catch (_) { return null; }
}

// UUID 字符串 → .NET Guid.ToByteArray() 字节序（Lib9c Equipment ItemId 的序列化格式）。
// 与 world-boss.mjs 的 uuidToDotnet 一致：前 3 段小端、后 2 段大端。
function uuidToDotnet(u) {
  const h = String(u).replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(h)) throw new Error(`装备 GUID 格式非法: ${u}`);
  return Buffer.from(
    h.slice(6, 8) + h.slice(4, 6) + h.slice(2, 4) + h.slice(0, 2) +
    h.slice(10, 12) + h.slice(8, 10) +
    h.slice(14, 16) + h.slice(12, 14) + h.slice(16), "hex");
}

// 写【冒险模式】符文槽的 action。Lib9c 里这些 action 的 runeInfos 会由
// RuneSlotState.UpdateSlot 写回 avatar 的 Adventure 符文槽（Raid/Arena 是各自独立的槽，
// 绝不能用）。sweep 若带空 runeInfos 提交，会把冒险符文槽清空 —— 2026-11-26 实测
// bnb 每笔 sweep 都把 runeInfos=[] 写回，符文被反复清空。故符文来源必须是「用户当前
// 身上实际装配」的那套，即最近一笔带非空 runeInfos 的冒险战斗 action。
const ADVENTURE_RUNE_ACTIONS = new Set([
  "hack_and_slash",
  "hack_and_slash_sweep10",
  "event_dungeon_battle",
  "event_dungeon_battle_sweep",
  "explore_adventure_boss",
  "sweep_adventure_boss",
]);

// 纯函数：从一组交易（Mimir items，按时间倒序=最新在前）里提取最近一笔
// 「SUCCESS + 本角色 + 冒险 action + 非空 runeInfos」的符文槽，供自测覆盖。
// 跳过空符文槽的交易 —— 那些正是被脚本清空后的 sweep，绝不能拿来当模板。
function pickLatestAdventureRuneSlots(items, selfAddrBytes) {
  for (const it of items || []) {
    if (it?.object?.txStatus !== "SUCCESS") continue;
    for (const a of it.object.actions || []) {
      if (!ADVENTURE_RUNE_ACTIONS.has(a.typeId)) continue;
      if (!a.raw || !/^[0-9a-fA-F]+$/.test(a.raw) || a.raw.length % 2 !== 0) continue;
      try {
        const action = decode(Buffer.from(a.raw, "hex"));
        const v = action?.get?.("values");
        if (!(v instanceof BencodexDictionary)) continue;
        const av = v.get("avatarAddress");
        if (!Buffer.isBuffer(av) || !av.equals(selfAddrBytes)) continue;   // 归属校验：只认本角色
        const ri = v.get("runeInfos");
        if (!ri) continue;
        const runeSlots = [...ri].map(slot => [...slot].map(x => String(x)));
        if (runeSlots.length === 0) continue;                              // 空符文槽跳过
        return { runeSlots, source: `${a.typeId}@${it.blockIndex}` };
      } catch (e) { /* 解析失败跳过该 action */ }
    }
  }
  return null;
}

// 进程内「最近一次成功读到」的符文模板。Mimir 偶发抖动/节点落后时兜底：
// 用同一进程内上一次成功的真实符文槽，而不是拒绝 sweep 或退回空符文。
// 只在「读不到任何新数据」时才用，一旦重新读到真实数据立刻覆盖。
let lastGoodRuneTemplate = null;

// 读「用户当前身上冒险模式符文槽」。GraphQL 读不到装配关系，故从链上最近一笔
// 非空符文的冒险 action 反推（Lib9c 会把它写回符文槽，等价于当前实际装配）。
// 找不到就返回 null —— 调用方必须拒绝 sweep，绝不用空符文覆盖清空用户符文。
// 装备/时装绝不从这里取 —— 那是 2026-11-22 连败 30 笔的根因，改为现场读穿戴。
// 2026-11-28 加固：Mimir 翻页 + 整轮重试 + 进程内缓存兜底，避免一次网络抖动
// 就让日常 sweep 停摆（用户："要确保能够 sweep"）。
async function fetchSweepTemplate() {
  // Mimir 每页 take 上限 200，用 skip 翻页覆盖历史（扫货买装备会把符文记录挤到后面）。
  // 新装的符文记录一定在最新一页最前，翻页也总是先命中最新的。
  const q = `query($a:Address!,$sk:Int!){ transactions(filter:{avatarAddress:$a},take:200,skip:$sk){
    items { blockIndex object { txStatus actions { typeId raw } } } } }`;
  const mine = Buffer.from(Address.fromHex(activeAddress()).toBytes());
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      for (let page = 0; page < 3; page++) {
        const d = await gql(CFG.mimir, q, { a: activeAddress(), sk: page * 200 });
        const items = d.data?.transactions?.items || [];
        if (!items.length) break;
        const found = pickLatestAdventureRuneSlots(items, mine);
        if (found) {
          lastGoodRuneTemplate = found;      // 记住最近一次真实成功读取
          return found;
        }
      }
    } catch (e) {
      log({ level: "warn", msg: `拉取冒险符文槽第 ${attempt}/2 次失败`, detail: String(e.message) });
    }
    if (attempt < 2) await new Promise(r => setTimeout(r, 1500));
  }
  // 本轮完全读不到：用进程内最近一次成功的真实符文槽兜底，绝不退回空符文。
  if (lastGoodRuneTemplate) {
    log({ level: "warn", msg: "冒险符文槽本轮读取失败，使用进程内最近一次成功的真实符文槽兜底（非空，不清空符文）",
          source: lastGoodRuneTemplate.source, runeCount: lastGoodRuneTemplate.runeSlots.length });
    return { ...lastGoodRuneTemplate, source: `${lastGoodRuneTemplate.source}(cached)` };
  }
  // 从未成功读过任何非空符文槽：返回 null，spendApBySweep 必须拒绝构造 sweep。
  // 宁可本轮不领日常，也不能用空符文写回把用户的符文清空。
  return null;
}

// 符文槽安全收敛（2026-11-28）：ownedRuneIds 只用来剔除「确已不在身上」的失效符文，
// 绝不允许把非空模板过滤成空 —— 空 runeInfos 会被 Lib9c UpdateSlot 全卸下写回，
// 直接清空用户符文，且交易仍 SUCCESS（无异常可供失败诊断发现）。这是"符文不符清空"
// 的根因。规则：
//   · 模板为空 → 返回空（用户本就无符文，不构成清空）；
//   · 拥有列表读不到/为空 → 信任模板原样（不能据不可靠读结果剔除符文）；
//   · 剔除后非空 → 用剔除结果（失效符文不再上报 ItemDoesNotExist）；
//   · 剔除后为空 → 视为读取不一致，保留模板原样，绝不提交空符文。
function safeRuneInfos(runeSlots, ownedRuneIds) {
  const raw = (runeSlots || []).map(([s, r]) => [String(s), String(r)]);
  if (raw.length === 0) return [];
  if (!ownedRuneIds || ownedRuneIds.size === 0) return raw;
  const kept = raw.filter(([, rid]) => ownedRuneIds.has(Number(rid)));
  return kept.length ? kept : raw;
}

// 从装备列表里挑某个槽位的 n 件（纯函数，供自测覆盖）：
//   1) 优先该角色【当前装备】(equipped=true)，按 level 降序；
//   2) 已装备不够才从背包补，同样按 level 降序；
//   3) 同 level 按 itemId 稳定排序，结果可复现。
// 只按 itemSubType 判断，绝不看固定 itemId —— 每个角色气场/魔典 id 都不同。
// 多件时（戒指×2）优先取已装备的两件最高级，避免把背包货塞进装备栏。
function pickEquipmentSlots(eqs, subtype, n = 1) {
  const all = (eqs || []).filter(e => e.itemSubType === subtype);
  const rank = (a, b) => (b.level || 0) - (a.level || 0) ||
                  String(a.itemId).localeCompare(String(b.itemId));
  const on = all.filter(e => e.equipped).sort(rank);
  const off = all.filter(e => !e.equipped).sort(rank);
  return [...on, ...off].slice(0, Math.max(0, n));
}
function pickEquipmentSlot(eqs, subtype) {
  return pickEquipmentSlots(eqs, subtype, 1)[0] || null;
}

// 完整性【诊断】（纯函数，供 self-test 覆盖）：列出常规装备缺口，仅用于日志/告警，
// 【不再拦截构造】。2026-12-14 用户明确放宽：某类装备背包里实在没有了也可以先空着，
// 优先保证 sweep + 领日常，只要最终 CP 满足 sweep 最低要求即可。
// 沿革：早期强制"6常规+恰好2时装"，会把合法状态误判异常、卡死日常——
//   ① 时装 2→0~N 件（tomoon 卖装后已装备=1 停领，commit 216a0ae）；
//   ② 常规缺槽不再抛错（本次）——CP 够不够交给链上 NotEnoughCombatPoint 反馈 +
//      现有逐级降关卡（lower_stage / SWEEP_MIN_STAGE）兜底，不在本地臆断 CP。
// 符文/时装/气场/魔典一律跟随链上真实装配，绝不主动清空或强制补齐。
function loadoutMissing(regular, equippedCo) {
  const missing = [];
  for (const [subtype, n] of REGULAR_SLOTS) {
    const got = (regular || []).filter(e => e.itemSubType === subtype).length;
    if (got < n) missing.push(`${subtype}=${got}(期望${n})`);
  }
  return missing;
}

// 现场读取当前穿戴装备/时装 + 拥有符文列表（权威链上状态），构造 sweep 的装备字段。
// 这是本次改造的核心：装备/时装每次都实时读，换装后自动跟上，绝不再套旧模板 GUID。
async function resolveLiveLoadout() {
  const q = `query($a:Address!){ stateQuery{ avatar(avatarAddress:$a){
    inventory{ equipments{ itemId id level itemSubType equipped } costumes{ itemId equipped } }
    runes{ runeId level }
  } } }`;
  let av = null, lastErr = null;
  for (const url of CFG.rpcUrls) {
    try {
      const d = await gql(url, q, { a: activeAddress() });
      if (d.errors?.length) { lastErr = d.errors[0].message; continue; }
      av = d.data?.stateQuery?.avatar;
      if (av?.inventory) break;
    } catch (e) { lastErr = e.message; }
  }
  if (!av?.inventory) {
    throw new Error(`avatar.inventory 读取失败，拒绝构造以免用错装备：${String(lastErr || "无数据").slice(0, 140)}`);
  }
  const eqs = av.inventory.equipments || [];
  const cos = av.inventory.costumes || [];
  // 按 itemSubType 取装备，不硬编码 itemId —— 每个角色的气场/魔典 id 都不同。
  //   · 6 件常规：equipped=true 且类型为 WEAPON/ARMOR/BELT/NECKLACE/RING（必须）
  //   · 气场 AURA / 魔典 GRIMOIRE：是可选增强槽，先取该角色【当前装备】的；
  //     若该角色没装（如 tomoon 只穿 6 件），则取背包里最高级的一件补上。
  //     历史 SUCCESS sweep 均为 8 件（bnb 488 / bnbyes 421 / tomoon 435），
  //     补满 8 件能最大化 CP、降低 stage 降级概率。
  // 常规装备按槽位收敛：每槽取优先级最高的一件、戒指两件，恒定 6 件。
  // 扫货塞进 14 件同类已装备（bnb 2026-11-26 实测）也不会让构造阶段抛错。
  const regular = REGULAR_SLOTS.flatMap(([subtype, n]) => pickEquipmentSlots(eqs, subtype, n));
  const aura = pickEquipmentSlot(eqs, AURA_SUBTYPE);
  const grimoire = pickEquipmentSlot(eqs, GRIMOIRE_SUBTYPE);
  const equippedCo = cos.filter(c => c.equipped);
  // 完整性【诊断，不拦截】（2026-12-14 用户放宽）：常规缺槽只记录日志，照常用现有
  // 装备构造 sweep —— 某类装备背包里没有了就先空着，优先保 sweep + 领日常。
  // CP 够不够不在此臆断：交给链上 NotEnoughCombatPoint 反馈，走已有的逐级降关卡
  // （lower_stage / SWEEP_MIN_STAGE）兜底；实在过不了才告警（那才是真 CP 不足）。
  // 时装 0~N 件、气场/魔典可选，均跟随链上真实装配，绝不主动清空或强制补齐。
  const missing = loadoutMissing(regular, equippedCo);
  if (missing.length) {
    log({ level: "warn", reward: "daily",
          msg: `常规装备缺槽(${missing.join("; ")})，仍按现有装备构造 sweep（CP 不足由降关卡兜底）` });
  }
  const equipment = [...regular, ...(aura ? [aura] : []), ...(grimoire ? [grimoire] : [])];
  const equipmentIds = equipment.map(e => uuidToDotnet(e.itemId));
  const costumeIds = equippedCo.map(c => uuidToDotnet(c.itemId));
  const ownedRuneIds = new Set((av.runes || []).map(r => Number(r.runeId)));
  return { equipmentIds, costumeIds, ownedRuneIds,
           equipCount: equipmentIds.length, costumeCount: costumeIds.length,
           aura: aura ? { id: aura.id, level: aura.level, equipped: !!aura.equipped } : null,
           grimoire: grimoire ? { id: grimoire.id, level: grimoire.level, equipped: !!grimoire.equipped } : null };
}

// 用现场装备 + 符文槽 + 指定关卡，从零构造一个 hack_and_slash_sweep10 action。
// 字段类型严格对齐 TMPL 那笔 SUCCESS sweep（都用 Unicode Text 表示数字）：
//   actionPoint / apStoneCount / stageId / worldId = Text；runeInfos = [[Text,Text],...]
//   equipments / costumes = List[Bytes(16)]；avatarAddress = Bytes(20)；id = Bytes(16)
function buildSweepActionLive(loadout, template, stageId) {
  const stage = Math.max(1, Math.trunc(Number(stageId)));
  const world = worldOfStage(stage);
  // 符文槽：剔除「确已不拥有」的失效符文，但绝不允许把非空模板过滤成空
  // （空 runeInfos 会被 Lib9c 写回并清空全部符文，且交易 SUCCESS 无异常可诊断）。
  const runeInfos = safeRuneInfos(template.runeSlots, loadout.ownedRuneIds);
  const values = new BencodexDictionary([
    ["actionPoint", String(SWEEP_AP_TARGET)],  // 一次用满 120 AP
    ["apStoneCount", "0"],                       // 不消耗 AP 药水
    ["avatarAddress", Buffer.from(Address.fromHex(activeAddress()).toBytes())],
    ["costumes", loadout.costumeIds],
    ["equipments", loadout.equipmentIds],
    ["id", randomBytes(16)],                     // 每笔换新，避免重复交易
    ["runeInfos", runeInfos],
    ["stageId", String(stage)],
    ["worldId", String(world)],
  ]);
  return { action: new BencodexDictionary([["type_id", SWEEP_TYPE_ID], ["values", values]]),
           stage, world, runeCount: runeInfos.length };
}

// 提交 sweep 消耗 AP（2026-11-24 重写）：现场构造 + 本轮内失败即诊断即修复。
// 用户铁律：一旦发现失败，立即着手修复，直到修复成功为止；修复成功立即领日常。
//  1. 装备/时装每轮现场读当前穿戴（换装自动跟上），不再套旧 GUID；
//  2. 失败后读链上 exceptionNames 诊断根因，当轮立即按维度升级修复再打：
//       · 装备/符文 GUID 失效 → 强制重读 loadout（本实现每轮都重读）；
//       · CP/关卡/材料不足 → stage 下调一级（worldId 随之重算）；
//       · 未知/超时异常 → 同参数重试，连续多次仍未动则降关卡。
//       · 铁律：符文恒用链上真实那套，任何修复维度都不得清空符文（空 runeInfos 会写回并清空）。
//  2b. 2026-11-26：符文槽改从「最近一笔非空冒险符文 action」读取；读不到则拒绝 sweep，
//      宁可不领也不清空。旧逻辑从 sweep 反推且失败改空符文，导致每笔 sweep 清空用户符文。
//  3. 绝不"次数用尽就等下一轮"：只有硬护栏（最大次数/时间预算）触顶才停并告警。
// 每笔新 id + nonce；重试前复核链上 AP，已消耗立即收敛去领日常（只认链上）。
async function spendApBySweep(ctx, ap) {
  const started = Date.now();
  const MAX = SWEEP_MAX_ATTEMPTS;
  const info = {
    triggered: true, ap, targetAp: SWEEP_AP_TARGET, status: "skipped",
    maxAttempts: MAX, attempts: 0, attemptLog: [], stage: null,
  };
  if (DRY) {
    info.status = "would_sweep";
    info.msg = `演练：AP 已满，本应现场构造 sweep 消耗 ${SWEEP_AP_TARGET} AP，失败即诊断修复直到成功，再领日常（未提交任何交易）`;
    log({ level: "info", reward: "daily", msg: info.msg, ap, maxAttempts: MAX });
    return info;
  }

  // 现场资源与修复状态。
  let template = null;        // 符文槽模板（首轮拉一次）
  let loadout = null;
  let stage = SWEEP_DEFAULT_STAGE;
  // 2026-11-26 起符文恒用「链上最近一笔非空冒险符文」，不再有 none 模式：
  // 空符文 sweep 会把用户身上的符文清空（Lib9c 会把 runeInfos 写回符文槽）。
  let sameShapeFails = 0;     // 同一 stage 形态下连续失败次数 → 用于升级修复维度
  let lastStatus = null;
  let lastDiag = null;

  for (let attempt = 1; attempt <= MAX; attempt++) {
    // 硬护栏：本轮修复时间预算触顶才停（不是"下轮再修"）。
    if (Date.now() - started > SWEEP_BUDGET_MS) {
      log({ level: "warn", reward: "daily",
            msg: "sweep 本轮修复时间预算触顶，停止并告警（非等下轮）",
            elapsedMs: Date.now() - started, attempts: info.attempts });
      info.stopReason = "budget_exhausted";
      break;
    }

    // 非首轮：复核链上 AP，已消耗说明此前某笔其实成功了，立即收手去领日常。
    let chainAp = null;
    if (attempt > 1) {
      if (SWEEP_RETRY_GAP_MS > 0) await new Promise(r => setTimeout(r, SWEEP_RETRY_GAP_MS));
      chainAp = await readChainApQuiet();
      info.chainAp = chainAp;
    }
    const pre = sweepDecision({ txStatus: lastStatus, chainAp, attempt: attempt - 1, maxAttempts: MAX });
    if (pre === "success") {
      info.status = "swept";
      info.confirmedBy = "chain_ap";
      info.msg = `复核链上 AP=${chainAp} 已消耗，此前 sweep 已生效，立即领日常`;
      log({ level: "info", reward: "daily", msg: info.msg, attempts: info.attempts, chainAp });
      return info;
    }

    info.attempts = attempt;
    const one = { attempt };
    info.attemptLog.push(one);
    try {
      // 符文槽模板首轮拉一次（仅取符文槽；装备、关卡都不取模板）。
      // 铁律：读不到非空符文槽 → 拒绝 sweep，绝不用空符文覆盖清空用户符文。
      if (!template) template = await fetchSweepTemplate();
      if (!template || !template.runeSlots || template.runeSlots.length === 0) {
        info.status = "blocked_no_runes";
        info.stopReason = "no_adventure_runes";
        info.msg = "读不到当前冒险模式符文槽，拒绝 sweep（用空符文会把你的符文清空）；请先在游戏里装好符文并打一笔冒险战斗";
        log({ level: "warn", reward: "daily", msg: info.msg, attempts: info.attempts });
        return info;
      }
      // 装备/时装每轮现场重读 —— 换装后立刻跟上（修复根因）。
      loadout = await resolveLiveLoadout();
      // 符文恒用链上真实那套（template.runeSlots），永不置空。
      const built = buildSweepActionLive(loadout, template, stage);
      // 最后一道铁律护栏：模板有符文但构造出的 runeInfos 为空 = 会清空用户符文，
      // 绝不提交。宁可本轮拒绝并告警，也不写空符文回链上。
      if (template.runeSlots.length > 0 && built.runeCount === 0) {
        info.status = "blocked_empty_runes";
        info.stopReason = "safe_rune_guard";
        info.msg = "构造出的符文槽为空（会清空你的符文），已拒绝提交；符文槽以链上真实装配为准";
        log({ level: "error", reward: "daily", msg: info.msg,
              templateSlots: template.runeSlots, ownedRuneIds: [...loadout.ownedRuneIds] });
        break;
      }
      one.stage = built.stage; one.world = built.world; one.runeSource = template.source;
      one.equipCount = loadout.equipCount; one.costumeCount = loadout.costumeCount;
      one.runeCount = built.runeCount;
      info.stage = built.stage; info.world = built.world; info.runeSource = template.source;

      const nonce = await getNonce(ctx.signer.toString());
      one.nonce = Number(nonce);
      const txId = await submitTx({ account: ctx.account, pub: ctx.pub, signer: ctx.signer, nonce, actionValue: built.action });
      one.txId = txId; info.txId = txId;
      log({ level: "info", reward: "daily",
            msg: `AP 已满：现场构造 sweep 消耗 ${SWEEP_AP_TARGET} AP（修复重试第 ${attempt}/${MAX} 次）`,
            txId, stage: built.stage, world: built.world, equip: loadout.equipCount,
            costume: loadout.costumeCount, rune: built.runeCount, runeSource: template.source, attempt, maxAttempts: MAX });

      const r = await confirmTx(txId, SWEEP_CONFIRM_TRIES);
      one.txStatus = r.txStatus;
      one.exceptionNames = r.exceptionNames ?? null;
      info.txStatus = r.txStatus;
      info.exceptionNames = r.exceptionNames;
      lastStatus = r.txStatus;

      const post = sweepDecision({ txStatus: r.txStatus, chainAp: null, attempt, maxAttempts: MAX });
      if (post === "success") {
        info.status = "swept";
        info.confirmedBy = "tx_status";
        info.msg = `sweep 成功（第 ${attempt} 次，stage ${stage}, ${built.runeCount}符文），AP 已消耗，立即领日常`;
        log({ level: "info", reward: "daily", msg: info.msg, txId, attempts: info.attempts, stage });
        return info;
      }

      // 未成功：立即诊断根因，当轮按维度升级修复（下一 attempt 生效）。
      const diag = diagnoseSweepFailure(r.exceptionNames);
      lastDiag = diag; one.diagnosis = diag;
      log({ level: "warn", reward: "daily",
            msg: `sweep 第 ${attempt}/${MAX} 次未成功：${r.txStatus} / ${diag.action} / ${diag.reason} —— 本轮立即修复`,
            txId, stage, names: diag.names, attempt });

      if (diag.action === "refresh_runes") {
        // 符文「不符」：清掉内存模板，强制下一轮重新读链上符文模板，以便跟上用户
        // 刚在冒险战斗里写入的最新符文装配（Mimir 2 次重试，仍读不到才用进程内
        // 最近一次真实非空符文兜底，绝不清空）。绝不清空符文槽、绝不降关卡「绕过」
        // 符文问题 —— 那只会清空/用错符文。
        template = null;
        one.willRefreshRunes = true;
        sameShapeFails = 0;
      } else if (diag.action === "refresh_loadout") {
        // 装备/符文 GUID 失效：本轮下一次尝试强制重读（装备本就每轮重读）。
        // 同时清掉符文模板强制重读 —— 若失效的是被分解的符文，重读能跟上最新装配。
        // 注意：绝不因此改空符文槽 —— 那会清空用户身上的符文（2026-11-26 根因）。
        // 失效符文由 buildSweepActionLive 的 safeRuneInfos 过滤自动剔除。
        template = null;
        sameShapeFails = 0;
        one.willRefreshLoadout = true;
      } else if (diag.action === "lower_stage") {
        // CP/关卡/材料不足：逐级降关卡（worldId 随之重算）。符文始终保留。
        if (SWEEP_CP_FALLBACK_STEP > 0 && stage - SWEEP_CP_FALLBACK_STEP >= SWEEP_MIN_STAGE) {
          const from = stage;
          stage -= SWEEP_CP_FALLBACK_STEP;
          sameShapeFails = 0;
          log({ level: "info", reward: "daily", msg: `sweep 修复：关卡降级 ${from}→${stage}（world ${worldOfStage(stage)}），本轮立即重试` });
        } else {
          // 已到最低关仍失败：形态已穷尽，计入计数让通用逻辑处理（不再有空符文维度）。
          sameShapeFails += 1;
        }
      } else {
        // 未知/超时异常：同形态重试；连续多次不动则降关卡（符文永不清空）。
        sameShapeFails += 1;
        if (sameShapeFails >= SWEEP_MAX_SAME_STAGE_RETRY) {
          if (stage - SWEEP_CP_FALLBACK_STEP >= SWEEP_MIN_STAGE) {
            stage -= SWEEP_CP_FALLBACK_STEP;
            log({ level: "info", reward: "daily", msg: `sweep 修复：未知异常重试未果，关卡降级 ${stage}（world ${worldOfStage(stage)}），本轮立即重试` });
          }
          sameShapeFails = 0;
        }
      }
    } catch (e) {
      const emsg = String(e.message);
      one.error = emsg;
      lastStatus = null;
      // 本地确定性错误（装备不齐/RPC 全挂/GUID 非法）：retry 不会改变结果，
      // 空转只会浪费时间与日志。立即告警停止 —— 这是"本轮无法自修"，不是"下轮再修"。
      if (/装备不完整|inventory 读取失败|拒绝构造|GUID 格式非法/.test(emsg)) {
        info.stopReason = "loadout_incomplete";
        log({ level: "error", reward: "daily",
              msg: `sweep 本地构造失败（确定性错误，立即告警不空转）：${emsg}`,
              detail: emsg, attempt, ap });
        break;
      }
      log({ level: "warn", reward: "daily",
            msg: `sweep 第 ${attempt}/${MAX} 次异常，本轮立即重试`,
            detail: emsg, attempt, ap });
      // 其余网络/未知异常：下一 attempt 继续本轮修复重试。
    }
  }

  // 硬护栏触顶仍未成功：Step Summary 告警。AP 未消耗，暂不领日常（AP 满时领=零收益）。
  info.status = "sweep_unconfirmed";
  info.msg = `sweep 本轮经 ${info.attempts} 次"诊断→修复→重试"仍未成功（硬护栏=${info.stopReason || "attempts_exhausted"}），已告警；AP 未消耗，暂不领日常，待被唤醒立即重修`;
  log({ level: "error", reward: "daily", msg: info.msg,
        attempts: info.attempts, lastTxStatus: info.txStatus ?? null,
        lastDiag, stage, ap });
  await sendSweepAlert(info, { ap, stage, loadout, template, lastDiag });
  return info;
}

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
  return d.data.stageTransaction; // txId
}

// 交易状态是否为「链上已定论」的终态。
// Heimdall TxStatus 枚举：INVALID / STAGING / SUCCESS / FAILURE / INCLUDED
//  · 终态：SUCCESS / FAILURE / INVALID —— 可作为领取结论
//  · 中间态：STAGING（未打包）/ INCLUDED（已打包、执行结果未定）
//    INCLUDED 后续可能变 SUCCESS 也可能变 FAILURE（冷却检查在执行阶段才抛
//    RequiredBlockIndexException），绝不能据此判定「已领取」：误判会锁定解锁块，
//    白白错失一整个周期，直到交棒才补领。
function isTerminalTxStatus(s) {
  return s === "SUCCESS" || s === "FAILURE" || s === "INVALID";
}

// 只返回终态；中间态继续轮询，超时返回 PENDING（结果未定，交给链上状态复核）。
// tries 可覆盖：sweep 重试时每笔给足确认时间，尽量落到确定终态再决定是否重提。
async function confirmTx(txId, tries = CFG.confirmTries) {
  const q = "query($t:TxId!){ transaction { transactionResult(txId:$t){ txStatus blockIndex exceptionNames } } }";
  for (let i = 0; i < tries; i++) {
    try {
      const d = await gqlRpc(q, { t: txId });
      const r = d.data?.transaction?.transactionResult;
      if (r && isTerminalTxStatus(r.txStatus)) return r;
    } catch (_) { /* 节点还没索引到 */ }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, CFG.confirmIntervalMs));
  }
  return { txStatus: "PENDING" };
}

// ---------------- sweep 失败告警（写入 GitHub Actions Step Summary） ----------------
// 用户 2026-11-23 决定：不用邮件，改为零配置告警 —— 穷尽修复仍失败时把结果写进
// GITHUB_STEP_SUMMARY（GitHub 自动提供该环境变量，指向 job 内临时文件），
// 告警会自动显示在那次 Actions 运行页顶部；本地运行则只落 error 日志。
// 无需任何邮箱/SMTP 凭证，不落盘到仓库。告警绝不影响日常领取主流程。
async function sendSweepAlert(info, ctx) {
  const attemptRows = (info.attemptLog || []).map(a =>
    `| ${a.attempt} | ${a.stage ?? "-"} | ${a.world ?? "-"} | ${a.txStatus ?? "-"} ` +
    `| ${(a.exceptionNames || []).filter(Boolean).join(",") || "-"} | ${a.diagnosis?.action ?? "-"} | ${a.txId || "-"} |`
  ).join("\n");
  const md = [
    `## ⚠️ SWEEP 失败告警（AP 未消耗，需人工关注）`,
    ``,
    `- 时间：${new Date().toISOString()}`,
    `- 角色：${ACTIVE.label || ""} ${activeAddress()}`,
    `- 尝试：${info.attempts} / ${info.maxAttempts}，停止原因：${info.stopReason || "attempts_exhausted"}`,
    `- 最终关卡：stage ${ctx.stage ?? info.stage ?? "-"}（world ${info.world ?? "-"}），当前 AP：${ctx.ap ?? "-"}`,
    `- 最后异常：${(info.exceptionNames || []).filter(Boolean).join(",") || "-"}`,
    `- 现场装备：${ctx.loadout?.equipCount ?? "-"} 件 / 时装 ${ctx.loadout?.costumeCount ?? "-"} 件 / 符文槽 ${(ctx.template?.runeSlots || []).length}`,
    ``,
    `| 次数 | stage | world | 状态 | 异常 | 诊断 | txId |`,
    `|---|---|---|---|---|---|---|`,
    attemptRows || "| - | - | - | - | - | - | - |",
    ``,
    `> 本轮已按"失败即诊断→修复（重读装备/降关卡，符文不清空）→立即重试"循环修复仍未成功（仅硬护栏触顶才停，未推给下轮）。装备/时装均为现场读取；符文恒用链上真实那套，绝不用空符文写回清空。AP 未消耗，日常暂不领（AP 满时领=零收益），待下次唤醒立即重修，修成即刻领取。`,
    ``,
  ].join("\n");
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!DRY && summaryPath) {
    try {
      fs.appendFileSync(summaryPath, "\n" + md + "\n", "utf8");
      log({ level: "info", msg: "sweep 失败告警已写入 GitHub Step Summary" });
    } catch (e) {
      log({ level: "error", msg: "写入 Step Summary 失败，仅保留日志告警", detail: String(e.message) });
    }
  }
  // 无论是否 GitHub 环境，都用醒目的 error 日志再记一次（CI 日志/daemon.log 都能看到）。
  log({ level: "error", msg: `SWEEP_ALERT stage=${ctx.stage ?? info.stage ?? "-"} ` +
    `attempts=${info.attempts} stop=${info.stopReason || "attempts_exhausted"} ` +
    `exception=${(info.exceptionNames || []).filter(Boolean).join(",") || "-"}` });
}

// ---------------- 蹲守模式（--watch） ----------------
//  · 不依赖 .state.json（云端 runner 每次全新），每轮直接读链上权威状态
//  · 按剩余「区块数」而非墙上时间推进，区块变快/变慢都能自适应
//  · 两个奖励各自独立判定；提交串行（同一个 signer 不能并发抢 nonce）
//  · 只有领取成功才标记完成；确认未出终态/失败则冷却后按链上状态复核重试
//  · 全局硬超时，退出后由下一次心跳接力，不会永久占用 runner
function planSleepSec(minRem, capSec = SLEEP_CAP_SEC) {
  if (minRem <= 0n) return 0;
  if (minRem <= POLL_FROM) return POLL_SEC;
  return Math.max(1, Math.min(capSec, Number(minRem - POLL_FROM) * BLOCK_SEC_EST));
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function selfTest() {
  const cases = [
    [1000n, SLEEP_CAP_SEC], [100n, 300], [45n, 35],
    [40n, POLL_SEC], [5n, POLL_SEC], [0n, 0],
  ];
  let pass = 0;
  let total = cases.length;
  for (const [rem, expect] of cases) {
    const got = planSleepSec(rem);
    const ok = got === expect;
    console.log(`  planSleepSec(${rem}) = ${got}  期望 ${expect}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 终态判定：只有 SUCCESS/FAILURE/INVALID 能下结论，INCLUDED/STAGING 必须继续等。
  // 这是本次修复的核心 —— 把 INCLUDED 当成功会锁定解锁块、错失整个领取周期。
  const terminalCases = [
    ["SUCCESS", true], ["FAILURE", true], ["INVALID", true],
    ["INCLUDED", false], ["STAGING", false], ["PENDING", false],
    [null, false], [undefined, false], ["", false],
  ];
  total += terminalCases.length;
  for (const [s, expect] of terminalCases) {
    const got = isTerminalTxStatus(s);
    const ok = got === expect;
    console.log(`  isTerminalTxStatus(${String(s)}) = ${got}  期望 ${expect}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // AP 满才 sweep：仅日常 + 链上 AP 已满；AP 未满/读不到/巡逻一律不触发
  const sweepCases = [
    ["daily", 120, true], ["daily", 130, true],
    ["daily", 119, false], ["daily", 0, false],
    ["daily", null, false], ["daily", undefined, false], ["daily", NaN, false],
    ["patrol", 120, false],
  ];
  total += sweepCases.length;
  for (const [rw, apv, expect] of sweepCases) {
    const got = shouldSweep(rw, apv);
    const ok = got === expect;
    console.log(`  shouldSweep(${rw}, ${String(apv)}) = ${got}  期望 ${expect}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 2026-11-24：只有 sweep 成功才领日常；失败/未确认/演练一律暂缓（本轮先修到成功）。
  total++;
  {
    const cases = [["swept", true], ["sweep_unconfirmed", false], ["skipped", false],
                   ["would_sweep", false], [null, false], [undefined, false]];
    const ok = cases.every(([s, want]) => sweepAllowsClaim(s) === want);
    console.log(`  sweep 成功才领日常(仅swept放行) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 2026-11-26 根因回归：sweep 用空 runeInfos 会把用户符文清空（Lib9c 写回符文槽）。
  // pickLatestAdventureRuneSlots 必须：跳过空符文/失败交易/非冒险action/别人交易，
  // 只取最近一笔「SUCCESS + 本角色 + 冒险action + 非空符文」的 runeInfos。
  total++;
  try {
    const self = Buffer.from(Address.fromHex(AVATARS[0].address).toBytes());
    const other = Buffer.from(Address.fromHex(AVATARS[1].address).toBytes());
    const mkAction = (typeId, av, runeInfos) => {
      const v = new BencodexDictionary([
        ["avatarAddress", av],
        ["runeInfos", runeInfos.map(([s, r]) => [s, r])],
      ]);
      return { typeId, raw: Buffer.from(encode(new BencodexDictionary([["type_id", typeId], ["values", v]]))).toString("hex") };
    };
    const runes = [["0", "30001"], ["1", "10056"], ["3", "10055"], ["6", "10052"]];
    const items = [
      // 最新：空符文 sweep（被清空后的记录）——必须跳过
      { blockIndex: 300, object: { txStatus: "SUCCESS", actions: [mkAction("hack_and_slash_sweep10", self, [])] } },
      // 非冒险 action（Raid）——跳过
      { blockIndex: 299, object: { txStatus: "SUCCESS", actions: [mkAction("raid", self, [["0", "99999"]])] } },
      // 别人的交易——跳过
      { blockIndex: 298, object: { txStatus: "SUCCESS", actions: [mkAction("hack_and_slash", other, [["0", "88888"]])] } },
      // 失败交易——跳过
      { blockIndex: 297, object: { txStatus: "FAILURE", actions: [mkAction("hack_and_slash", self, [["0", "77777"]])] } },
      // 最近一笔非空冒险符文——应取这条
      { blockIndex: 296, object: { txStatus: "SUCCESS", actions: [mkAction("hack_and_slash", self, runes)] } },
      // 更早的非空——不应取
      { blockIndex: 200, object: { txStatus: "SUCCESS", actions: [mkAction("hack_and_slash_sweep10", self, [["0", "66666"]])] } },
    ];
    const got = pickLatestAdventureRuneSlots(items, self);
    const ok = got && got.source === "hack_and_slash@296" &&
      JSON.stringify(got.runeSlots) === JSON.stringify(runes) &&
      pickLatestAdventureRuneSlots(items.slice(0, 4), self) === null;  // 全是空/非冒险/别人/失败 → null
    console.log(`  冒险符文槽提取(跳空/非冒险/别人/失败,取最近非空) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) {
    console.log(`  冒险符文槽提取 FAIL ${e.message}`);
  }
  // 2026-11-28：safeRuneInfos 绝不能把非空模板过滤成空（空 runeInfos 会清空用户符文）。
  total++;
  {
    const tpl = [["0", "30001"], ["1", "10056"], ["6", "10052"]];
    const cases = [
      // 拥有列表读不到/为空 → 信任模板原样
      [tpl, new Set(), tpl],
      [tpl, null, tpl],
      // 部分失效 → 只剔除失效符文
      [tpl, new Set([30001, 10056]), [["0", "30001"], ["1", "10056"]]],
      // 全部"失效"（读取不一致）→ 保留模板，绝不用空符文清空
      [tpl, new Set([99999]), tpl],
      // 模板本就为空 → 空（无符文不构成清空）
      [[], new Set([30001]), []],
    ];
    const ok = cases.every(([t, owned, want]) =>
      JSON.stringify(safeRuneInfos(t, owned)) === JSON.stringify(want));
    console.log(`  safeRuneInfos 非空模板绝不过滤成空(符文不符不清空) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 2026-11-28：符文"不符"类异常必须诊断为 refresh_runes（重读符文模板），
  // 不能再误判成 refresh_loadout 只重读装备而在同一套错误符文上无限重试。
  total++;
  {
    const cases = [
      [["SlotRuneTypeException"], "refresh_runes"],
      [["RuneListNotFoundException"], "refresh_runes"],
      [["DuplicatedRuneIdException"], "refresh_runes"],
      [["RuneInfosIsEmptyException"], "refresh_runes"],
      [["ItemDoesNotExistException"], "refresh_loadout"],
      [["NotEnoughCombatPointException"], "lower_stage"],
      [[], "retry"],
    ];
    const ok = cases.every(([names, want]) => diagnoseSweepFailure(names).action === want);
    console.log(`  符文不符异常→refresh_runes(重读符文而非空转) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 失败不"下轮再修"：未成功一律 repair 继续本轮修复；成功才收敛放行领日常。
  total++;
  {
    const flow = [
      // 序列：失败→失败→成功，前两步必须 repair，最后 success，随后 sweepAllowsClaim 放行
      [{ txStatus: "FAILURE", chainAp: 120, attempt: 1, maxAttempts: 20 }, "repair"],
      [{ txStatus: "INVALID", chainAp: 120, attempt: 2, maxAttempts: 20 }, "repair"],
      [{ txStatus: "SUCCESS", chainAp: null, attempt: 3, maxAttempts: 20 }, "success"],
    ];
    const ok = flow.every(([inp, want]) => sweepDecision(inp) === want) &&
               sweepAllowsClaim("swept") === true;
    console.log(`  失败即修复直到成功再领日常(无下轮) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 现场构造：buildSweepActionLive 用传入的当前装备/符文槽从零拼 action，
  // 字段类型严格对齐（数字用 Text，装备/符文 GUID 用 Bytes）。
  total++;
  try {
    const eq = Buffer.from("11".repeat(16), "hex");
    const co = Buffer.from("22".repeat(16), "hex");
    const loadout = { equipmentIds: [eq], costumeIds: [co], ownedRuneIds: new Set([10056, 10047]) };
    const tpl = { runeSlots: [["0", "10056"], ["1", "10047"], ["3", "99999"]], stageId: 446, worldId: 9 };
    const built = buildSweepActionLive(loadout, tpl, 446);
    const v = built.action.get("values");
    const ok = String(built.action.get("type_id")) === SWEEP_TYPE_ID &&
      String(v.get("actionPoint")) === String(SWEEP_AP_TARGET) &&
      String(v.get("apStoneCount")) === "0" &&
      String(v.get("stageId")) === "446" && String(v.get("worldId")) === "9" &&
      typeof v.get("actionPoint") === "string" &&
      Buffer.isBuffer(v.get("id")) && v.get("id").length === 16 &&
      [...v.get("equipments")][0].equals(eq) &&
      // 不在 ownedRuneIds 的 99999 必须被过滤掉（换符文后失效）
      [...v.get("runeInfos")].length === 2 &&
      // 2026-11-23：绝不携带 entryCost 字段（关卡锁定无入场材料区），
      // 否则高关要求声明入场材料，缺失会 InvalidActionFieldException。
      ![...v.keys()].map(String).some(k => /entryCost/i.test(k));
    console.log(`  现场构造 action(装备/符文/字段类型/无入场材料字段) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) {
    console.log(`  现场构造 action FAIL ${e.message}`);
  }
  // 2026-11-23 回归：关卡锁定 SWEEP_DEFAULT_STAGE，绝不从历史高关模板继承 stageId。
  // fetchSweepTemplate 只返回 runeSlots/source，不含 stageId/worldId。这里验证
  // 即使传入一个带 stageId=488 的模板，buildSweepActionLive 仍用调用方给的 stage。
  total++;
  try {
    const co = Buffer.from("22".repeat(16), "hex");
    const loadout = { equipmentIds: [Buffer.from("11".repeat(16), "hex")], costumeIds: [co], ownedRuneIds: new Set() };
    const tplWithHighStage = { runeSlots: [], stageId: 488, worldId: 10, source: "mimir@fake" };
    const b = buildSweepActionLive(loadout, tplWithHighStage, SWEEP_DEFAULT_STAGE);
    const v = b.action.get("values");
    const ok = String(v.get("stageId")) === String(SWEEP_DEFAULT_STAGE) &&
      String(v.get("worldId")) === String(worldOfStage(SWEEP_DEFAULT_STAGE)) &&
      ![...v.keys()].map(String).some(k => /entryCost/i.test(k));
    console.log(`  关卡锁定默认关(忽略模板488,无入场材料字段) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) {
    console.log(`  关卡锁定测试 FAIL ${e.message}`);
  }
  // 2026-11-24 回归：气场/魔典按 itemSubType 取，不硬编码 id。
  //  · bnbyes: 魔典 id=10770002(equipped) 必须被取到（旧代码硬编码 10780009 会漏）
  //  · tomoon: 气场/魔典均未装备 → 从背包补最高级，不能再因"缺失"卡死日常
  //  · 装备中的槽位优先于背包里更高级但未装备的（尊重当前穿戴）
  total++;
  {
    const eqs = [
      { itemId: "aa", itemSubType: "GRIMOIRE", level: 0, equipped: true },   // bnbyes 魔典
      { itemId: "bb", itemSubType: "GRIMOIRE", level: 9, equipped: false },  // 背包里更高级
      { itemId: "cc", itemSubType: "AURA", level: 11, equipped: false },      // 未装备气场
      { itemId: "dd", itemSubType: "AURA", level: 3, equipped: false },
      { itemId: "ee", itemSubType: "WEAPON", level: 6, equipped: true },
    ];
    const g = pickEquipmentSlot(eqs, "GRIMOIRE");
    const a = pickEquipmentSlot(eqs, "AURA");
    const ok = g?.itemId === "aa" && g?.level === 0 &&   // 装备的 10770002 式魔典优先
               a?.itemId === "cc" && a?.level === 11 &&   // 未装备时补最高级气场
               pickEquipmentSlot(eqs, "NECKLACE") === null;
    console.log(`  装备槽按 subtype 取(bnbyes魔典/tomoon补气场/无槽返回null) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 2026-11-26 回归：bnb 被扫货塞了十几件"已装备"常规装备，旧代码硬校验
  // regular.length !== 6 会让 sweep 在构造阶段直接抛错 → daily 到期也领不到。
  // 新逻辑按槽位收敛：每槽取优先级最高的一件、戒指两件，恒定 6 件。
  total++;
  {
    const mk = (subtype, ids) => ids.map(([id, level]) => ({ itemId: id, itemSubType: subtype, level, equipped: true }));
    const many = [
      ...mk("WEAPON", [["w1", 9], ["w2", 5], ["w3", 7]]),
      ...mk("ARMOR", [["a1", 4], ["a2", 8], ["a3", 2]]),
      ...mk("BELT", [["b1", 6]]),
      ...mk("NECKLACE", [["n1", 3], ["n2", 10], ["n3", 1], ["n4", 6]]),
      ...mk("RING", [["r1", 2], ["r2", 11], ["r3", 7], ["r4", 9]]),
    ];
    const picked = REGULAR_SLOTS.flatMap(([t, n]) => pickEquipmentSlots(many, t, n));
    const ids = picked.map(e => e.itemId).join(",");
    const ok = many.length === 15 && picked.length === 6 && ids === "w1,a2,b1,n2,r2,r4";
    console.log(`  多装备按槽位收敛6件(15件→最高级6件) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 原本恰好 6 件的角色（bnbyes/tomoon）结果必须完全不变。
  total++;
  {
    const six = [
      ["WEAPON", "w", 5], ["ARMOR", "a", 4], ["BELT", "b", 3],
      ["NECKLACE", "n", 6], ["RING", "r1", 7], ["RING", "r2", 8],
    ].map(([itemSubType, itemId, level]) => ({ itemId, itemSubType, level, equipped: true }));
    const picked = REGULAR_SLOTS.flatMap(([t, n]) => pickEquipmentSlots(six, t, n));
    const ok = picked.length === 6 && picked.every(e => e.equipped) &&
      picked.map(e => e.itemId).join(",") === "w,a,b,n,r2,r1";
    console.log(`  原6件角色收敛结果不变 = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 戒指×2 也遵守"已装备优先于背包"：不能为了等级把背包货塞进来。
  total++;
  {
    const eqs = [
      { itemId: "r_on1", itemSubType: "RING", level: 3, equipped: true },
      { itemId: "r_on2", itemSubType: "RING", level: 2, equipped: true },
      { itemId: "r_off", itemSubType: "RING", level: 10, equipped: false },
    ];
    const p = pickEquipmentSlots(eqs, "RING", 2);
    const ok = p.length === 2 && p[0].itemId === "r_on1" && p[1].itemId === "r_on2";
    console.log(`  戒指双槽已装备优先(不被背包高级顶替) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 槽位确实缺失时仍要能被护栏发现（收敛不等于放宽基础装备要求）。
  total++;
  {
    const oneRing = [
      { itemId: "w", itemSubType: "WEAPON", level: 5, equipped: true },
      { itemId: "a", itemSubType: "ARMOR", level: 5, equipped: true },
      { itemId: "b", itemSubType: "BELT", level: 5, equipped: true },
      { itemId: "n", itemSubType: "NECKLACE", level: 5, equipped: true },
      { itemId: "r1", itemSubType: "RING", level: 5, equipped: true },
    ];
    const picked = REGULAR_SLOTS.flatMap(([t, n]) => pickEquipmentSlots(oneRing, t, n));
    const ok = picked.length === 5 && pickEquipmentSlots(oneRing, "RING", 2).length === 1;
    console.log(`  真实缺槽仍可被护栏识别(单戒指=1) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 2026-12-14 回归：时装 0/1/2 件都放行（tomoon 卖装教训）；
  // loadoutMissing 仍是【诊断】函数：能列出常规缺口，但不再阻断构造。
  total++;
  {
    const six = [
      ["WEAPON", "w", 5], ["ARMOR", "a", 4], ["BELT", "b", 3],
      ["NECKLACE", "n", 6], ["RING", "r1", 7], ["RING", "r2", 8],
    ].map(([itemSubType, itemId, level]) => pickEquipmentSlots(
      [{ itemSubType, itemId, level, equipped: true }], itemSubType, 1)[0]);
    const ok = loadoutMissing(six, []).length === 0 &&      // 0 件时装放行（不进 missing）
               loadoutMissing(six, [{ equipped: true }]).length === 0 &&  // 1 件放行
               loadoutMissing(six, [{ equipped: true }, { equipped: true }]).length === 0 && // 2 件放行
               loadoutMissing(six.slice(0, 5), [{ equipped: true }]).length > 0; // 诊断仍能识别缺槽
    console.log(`  时装不设限+缺槽可诊断(不拦截) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 2026-12-14 回归：常规缺槽（背包也没有）时 buildSweepActionLive 仍能构造，
  // 不抛"装备不完整"；equipments 用剩下的即可，CP 交给链上降级兜底。
  total++;
  try {
    const partial = {
      equipmentIds: [Buffer.from("11".repeat(16), "hex"), Buffer.from("22".repeat(16), "hex")], // 仅 2 件武器
      costumeIds: [],
      ownedRuneIds: new Set(),
    };
    const b = buildSweepActionLive(partial, { runeSlots: [], stageId: 446 }, 446);
    const eqs = b.action.get("values").get("equipments");
    const ok = eqs.length === 2;
    console.log(`  缺槽(仅2件装备)仍可构造 sweep 不抛错 = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) {
    console.log(`  缺槽(仅2件装备)仍可构造 sweep 不抛错 = false (抛错:${String(e.message).slice(0, 60)})  FAIL`);
  }
  // stage→world 派生：401-450→9, 451-500→10, 1-50→1（降级时 worldId 必须跟着变）
  total++;
  {
    const cases = [[446, 9], [450, 9], [451, 10], [400, 8], [1, 1], [50, 1], [51, 2]];
    const ok = cases.every(([s, w]) => worldOfStage(s) === w);
    console.log(`  worldOfStage 派生(446→9,451→10,1→1) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // CP 降级场景：stage 下调后 buildSweepActionLive 的 worldId 必须重算
  total++;
  try {
    const loadout = { equipmentIds: [Buffer.from("11".repeat(16), "hex")], costumeIds: [], ownedRuneIds: new Set() };
    const b1 = buildSweepActionLive(loadout, { runeSlots: [], stageId: 446 }, 446);
    const b2 = buildSweepActionLive(loadout, { runeSlots: [], stageId: 430 }, 430);
    const b3 = buildSweepActionLive(loadout, { runeSlots: [], stageId: 450 }, 450);
    const b4 = buildSweepActionLive(loadout, { runeSlots: [], stageId: 451 }, 451);
    const ok = String(b1.action.get("values").get("worldId")) === "9" &&
      String(b2.action.get("values").get("worldId")) === "9" &&
      String(b3.action.get("values").get("worldId")) === "9" &&
      String(b4.action.get("values").get("worldId")) === "10";
    console.log(`  CP 降关卡后 worldId 重算(450→9,451→10) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) {
    console.log(`  CP 降关卡 worldId 重算 FAIL ${e.message}`);
  }
  // 失败诊断：不同异常名映射到正确修复动作
  total++;
  {
    const dc = [
      [["Nekoyume.Action.ItemDoesNotExistException"], "refresh_loadout"],
      [[null, "Nekoyume.Action.NotEnoughCombatPointException", null], "lower_stage"],
      [["Nekoyume.Action.InvalidStageException"], "lower_stage"],
      [["Nekoyume.Action.NotEnoughMaterialException"], "lower_stage"],
      [["Nekoyume.Exceptions.InvalidActionFieldException"], "lower_stage"],
      [[], "retry"],
      [["SomeWeirdException"], "retry"],
    ];
    const ok = dc.every(([ex, want]) => diagnoseSweepFailure(ex).action === want);
    console.log(`  diagnoseSweepFailure 异常→修复映射 = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // actionPoint 恒为 120 / apStoneCount 恒为 0（不因现场装备变化而漂移）
  total++;
  {
    const loadout = { equipmentIds: [Buffer.from("ab".repeat(16), "hex")], costumeIds: [], ownedRuneIds: new Set() };
    const built = buildSweepActionLive(loadout, { runeSlots: [], stageId: 446 }, 446);
    const v = built.action.get("values");
    const ok = String(v.get("actionPoint")) === String(SWEEP_AP_TARGET) && String(v.get("apStoneCount")) === "0";
    console.log(`  现场构造锁死 ${SWEEP_AP_TARGET}AP/0药水 = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // sweep 修复决策：SUCCESS 优先；链上 AP 已消耗也判 success（超时但其实成功）；
  // 未成功一律 repair（本轮立即修复重试，绝不"下轮再修"）；仅硬护栏触顶才 exhausted。
  const M = 6;
  const decisionCases = [
    [{ txStatus: "SUCCESS", chainAp: 120, attempt: 1, maxAttempts: M }, "success"],
    [{ txStatus: "SUCCESS", chainAp: null, attempt: 6, maxAttempts: M }, "success"],
    [{ txStatus: "FAILURE", chainAp: 0,   attempt: 2, maxAttempts: M }, "success"],
    [{ txStatus: "PENDING", chainAp: 119, attempt: 3, maxAttempts: M }, "success"],
    [{ txStatus: "INVALID", chainAp: 12,  attempt: 5, maxAttempts: M }, "success"],
    [{ txStatus: "FAILURE", chainAp: 120, attempt: 1, maxAttempts: M }, "repair"],
    [{ txStatus: "PENDING", chainAp: 120, attempt: 3, maxAttempts: M }, "repair"],
    [{ txStatus: "INVALID", chainAp: null,attempt: 2, maxAttempts: M }, "repair"],
    [{ txStatus: null,      chainAp: null,attempt: 1, maxAttempts: M }, "repair"], // 异常
    [{ txStatus: "FAILURE", chainAp: 120, attempt: 6, maxAttempts: M }, "exhausted"],
    [{ txStatus: "PENDING", chainAp: null,attempt: 6, maxAttempts: M }, "exhausted"],
    [{ txStatus: null,      chainAp: null,attempt: 6, maxAttempts: M }, "exhausted"],
    [{ txStatus: "PENDING", chainAp: NaN, attempt: 6, maxAttempts: M }, "exhausted"],
    [{ txStatus: "PENDING", chainAp: NaN, attempt: 2, maxAttempts: M }, "repair"],
  ];
  total += decisionCases.length;
  for (const [inp, expect] of decisionCases) {
    const got = sweepDecision(inp);
    const ok = got === expect;
    const tag = `sD(${inp.txStatus},ap=${String(inp.chainAp)},#${inp.attempt})`;
    console.log(`  ${tag} = ${got}  期望 ${expect}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // 每笔现场构造的 action 必须换新 id，否则重试会被链上判重复交易；其余字段保持一致
  total++;
  try {
    const loadout = { equipmentIds: [Buffer.from("11".repeat(16), "hex")], costumeIds: [], ownedRuneIds: new Set() };
    const b1 = buildSweepActionLive(loadout, { runeSlots: [], stageId: 446 }, 446).action;
    const b2 = buildSweepActionLive(loadout, { runeSlots: [], stageId: 446 }, 446).action;
    const id1 = Buffer.from(b1.get("values").get("id")).toString("hex");
    const id2 = Buffer.from(b2.get("values").get("id")).toString("hex");
    const ok = id1 !== id2 && id1.length === 32 && id2.length === 32 &&
      String(b1.get("values").get("stageId")) === String(b2.get("values").get("stageId")) &&
      String(b1.get("values").get("actionPoint")) === "120";
    console.log(`  现场构造两次 id 不同 = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) {
    console.log(`  现场构造两次 id FAIL ${e.message}`);
  }
  // 语义校验：默认 20 笔硬护栏（本轮内修到成功为止，非"6 次就等下轮"）；带 --sweep-attempts 时按传入值校验
  total++;
  {
    const expected = args.includes("--sweep-attempts")
      ? Math.max(1, Math.min(60, Math.trunc(numArg("--sweep-attempts", 20)))) : 20;
    const ok = SWEEP_MAX_ATTEMPTS === expected;
    console.log(`  sweep 硬护栏 ${SWEEP_MAX_ATTEMPTS} 笔（本轮修到成功为止，期望 ${expected}）  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  // ---- 多角色（同一 agent 下串行处理，绝不串号 / 抢 nonce）----
  total++;
  try {
    const ok = AVATARS.length === 3 &&
      new Set(AVATARS.map((a) => a.address.toLowerCase())).size === 3 &&
      AVATARS.every((a) => /^0x[0-9a-fA-F]{40}$/.test(a.address)) &&
      CFG.avatarAddress === AVATARS[0].address;
    console.log(`  默认三角色配置(3 个互异合法地址) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) { console.log(`  默认三角色配置 FAIL ${e.message}`); }
  total++;
  try {
    const p = parseAvatars(`a:0x${"1".repeat(40)}, b:0x${"2".repeat(40)}`);
    const ok = p.length === 2 && p[0].label === "a" && p[1].address === `0x${"2".repeat(40)}`;
    console.log(`  parseAvatars(名字:地址 + 逗号空白) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) { console.log(`  parseAvatars FAIL ${e.message}`); }
  total++;
  try {
    const q = parseAvatars(`0x${"a".repeat(40)}`);
    const ok = q.length === 1 && q[0].label === "avatar1";
    console.log(`  parseAvatars(纯地址自动命名) = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) { console.log(`  parseAvatars 纯地址 FAIL ${e.message}`); }
  total++;
  {
    let threw = false;
    try { parseAvatars("bad:0x1234"); } catch (_) { threw = true; }
    console.log(`  parseAvatars(非法地址必须报错) = ${threw}  ${threw ? "OK" : "FAIL"}`);
    if (threw) pass++;
  }
  total++;
  {
    const ok = taskKey(AVATARS[0], "daily") !== taskKey(AVATARS[1], "daily") &&
      taskKey(AVATARS[0], "daily") !== taskKey(AVATARS[0], "patrol");
    console.log(`  taskKey 按角色+奖励分键 = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }
  total++;
  try {
    const before = activeAddress();
    setActive(AVATARS[1]);
    const switched = activeAddress() === AVATARS[1].address;
    // 现场构造：切到 bnbyes 后 action 的 avatarAddress 必须是 bnbyes，绝不串回 bnb
    const loadout = { equipmentIds: [], costumeIds: [], ownedRuneIds: new Set() };
    const builtB = buildSweepActionLive(loadout, { runeSlots: [], stageId: 446 }, 446).action;
    const addrB = Buffer.from(builtB.get("values").get("avatarAddress")).toString("hex");
    const wantB = Buffer.from(Address.fromHex(AVATARS[1].address).toBytes()).toString("hex");
    setActive(AVATARS[0]);
    const builtA = buildSweepActionLive(loadout, { runeSlots: [], stageId: 446 }, 446).action;
    const addrA = Buffer.from(builtA.get("values").get("avatarAddress")).toString("hex");
    const wantA = Buffer.from(Address.fromHex(AVATARS[0].address).toBytes()).toString("hex");
    const restored = activeAddress() === before;
    const ok = switched && addrB === wantB && addrA === wantA && addrA !== addrB && restored;
    console.log(`  setActive 切换 + 现场构造 avatar 不串号 = ${ok}  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  } catch (e) { setActive(AVATARS[0]); console.log(`  多角色切换 FAIL ${e.message}`); }

  // WB 早期让车（用户 2026-12-20）：derive 必须与 WB 脚本一致（HMACSHA1），边界常量正确。
  {
    total++;
    const bossAddr = wbDerive(WB_RAID_CONST, "37");
    // 与 world-boss.mjs 同款 derive：season37 boss 地址应为固定 40 位 hex。
    const ok = /^0x[0-9a-f]{40}$/.test(bossAddr) && WB_EARLY_LEVEL === 50 && WB_YIELD_MAX_SEC === 120;
    console.log(`  WB让车 derive=${bossAddr} 边界=${WB_EARLY_LEVEL} 上限=${WB_YIELD_MAX_SEC}s  ${ok ? "OK" : "FAIL"}`);
    if (ok) pass++;
  }

  console.log(`  self-test: ${pass}/${total} 通过`);
  process.exit(pass === total ? 0 : 1);
}

// 每轮快照：tip + 角色状态 + 巡逻解锁块，全部取链上/权威接口
async function readWatchSnapshot() {
  const st = await getTip();
  let av;
  try { av = await getAvatarState(); }
  catch (_) { av = { dailyReceivedIndex: null, actionPoint: null, agentAddress: null }; }
  const unblock = {
    daily: av.dailyReceivedIndex === null ? null : av.dailyReceivedIndex + CFG.dailyInterval,
  };
  let patrolSource = "unknown";
  try {
    const p = await getPatrolUnblock();
    if (p.unblock > 0n) { unblock.patrol = p.unblock; patrolSource = p.source; }
    else unblock.patrol = null;
  } catch (_) { unblock.patrol = null; }
  return { st, av, unblock, patrolSource };
}

// 提交单项奖励；done=true 表示本 job 不再处理它。
// 只有 SUCCESS（或演练的 would_claim）算 done；确认未出终态/超时/失败/异常一律
// done=false，由调用方按链上状态复核重提（stop 保留兼容，恒为 false）。
async function watchClaim(reward, ctx, ub, snap) {
  const rec = { reward, typeId: TYPE_ID[reward], unblockBlock: Number(ub) };
  // WB 早期让车：与 WB 共用 signer，早期 boss<50 时 WB 每8~16秒连打，
  // 先等 WB 打一会儿（单次≤2分钟）再提交，避免同块撞 nonce 两边都失败。
  // 让车在任何提交（含 sweep）之前执行。
  const y = await yieldForWbEarly(reward);
  if (y.state) rec.wbYield = { bossLevel: y.state.bossLevel, early: y.state.early };
  // AP 满时先 sweep 消耗，仅日常奖励。放在 DRY 分支之前，演练也能显示意图。
  // sweep 内部会 confirmTx 等到终态，随后这里重新 getNonce，避免与 sweep 撞 nonce。
  const ap = snap?.av?.actionPoint ?? null;
  if (shouldSweep(reward, ap)) {
    rec.sweep = await spendApBySweep(ctx, ap);
    // sweep 已在内部"失败即诊断即修复直到成功"；只有成功(swept)才走到这里领日常。
    // AP 满时直接领日常是零收益还白耗一个 2550 块冷却周期，故未成功绝不领。
    if (!sweepAllowsClaim(rec.sweep.status)) {
      rec.status = "sweep_blocked";
      rec.msg = `日常暂不领：AP 满但本轮 sweep 硬护栏触顶仍未修成(${rec.sweep.status}/${rec.sweep.stopReason || "-"})；待唤醒立即重修，修成即领`;
      log({ level: "warn", reward, msg: rec.msg, sweep: rec.sweep.status, attempts: rec.sweep.attempts });
      return { rec, done: false };   // 不领日常；被再次唤醒时立即重新诊断修复
    }
  }
  if (DRY) {
    rec.status = "would_claim";
    rec.msg = "演练模式：已到期，本应提交交易（未提交）";
    log({ level: "info", reward, msg: rec.msg });
    return { rec, done: true };
  }
  try {
    const nonce = await getNonce(ctx.signer.toString());
    const actionValue = buildActionValue(reward, Address.fromHex(activeAddress()));
    const txId = await submitTx({
      account: ctx.account, pub: ctx.pub, signer: ctx.signer, nonce, actionValue,
    });
    rec.txId = txId;
    log({ level: "info", reward, msg: "交易已提交", txId, nonce: Number(nonce) });
    const r = await confirmTx(txId);
    rec.txStatus = r.txStatus;
    rec.blockIndex = r.blockIndex ?? null;
    if (r.txStatus === "SUCCESS") {
      rec.status = "claimed"; rec.msg = "领取成功";
      log({ level: "info", reward, msg: rec.msg, txId });
      return { rec, done: true };
    }
    if (r.txStatus === "PENDING") {
      // 确认超时 / 始终停留中间态：不锁定、不判成功，也不终止。
      // 下一轮直接重读链上解锁块：已刷新说明领到了，没刷新就重新提交。
      // 链上有幂等保护，重复提交最多成功一笔，其余 FAILURE 无副作用。
      rec.status = "pending";
      rec.msg = "已提交但确认未出终态，本轮不锁定；下轮按链上解锁块复核，未刷新则重提";
      log({ level: "warn", reward, msg: rec.msg, txId });
      return { rec, done: false, stop: false };
    }
    rec.status = "failed";
    rec.exceptionNames = r.exceptionNames;
    rec.msg = `交易 ${r.txStatus}` + (r.exceptionNames?.filter(Boolean).length
      ? `: ${r.exceptionNames.filter(Boolean).join(",")}` : "");
    log({ level: "error", reward, msg: rec.msg, txId });
    // 不 stop：一个奖励失败不该终止整个蹲守，继续按链上状态复核重提。
    return { rec, done: false, stop: false };
  } catch (e) {
    rec.status = "error"; rec.msg = String(e.message);
    log({ level: "error", reward, msg: "提交异常", detail: String(e.message) });
    return { rec, done: false, stop: false };
  }
}

async function watchMode() {
  const started = Date.now();
  const out = {
    network: "heimdall", avatar: activeAddress(), dryRun: DRY, mode: "watch",
    rewards: [], ok: true,
    config: {
      windowBlocks: Number(WATCH_WINDOW), pollFromBlocks: Number(POLL_FROM),
      pollSeconds: POLL_SEC, maxWatchSeconds: MAX_WATCH_MS / 1000,
      simulateDelta: SIM_DELTA === null ? null : Number(SIM_DELTA),
      sweepEnabled: SWEEP_ENABLED, apMax: AP_MAX, sweepApThreshold: SWEEP_AP_THRESHOLD,
      sweepApTarget: SWEEP_AP_TARGET, sweepMaxAttempts: SWEEP_MAX_ATTEMPTS, sweepRetryGapMs: SWEEP_RETRY_GAP_MS,
      sweepConfirmTries: SWEEP_CONFIRM_TRIES, sweepBudgetSec: SWEEP_BUDGET_MS / 1000,
    },
  };

  // 私钥与归属校验：与一次性模式同样严格的前置
  if (!CFG.privateKey && !DRY) {
    log({ level: "error", msg: "缺少私钥：请设置环境变量 NC_PRIVATE_KEY" });
    out.ok = false; out.error = "缺少 NC_PRIVATE_KEY";
    console.log(JSON.stringify(out)); process.exit(1);
  }
  let ctx = null;
  if (!DRY) {
    const hex = CFG.privateKey.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      out.ok = false; out.error = "私钥格式错误";
      console.log(JSON.stringify(out)); process.exit(1);
    }
    const account = RawPrivateKey.fromHex(hex);
    const pub = await account.getPublicKey();
    const signer = Address.deriveFrom(pub);
    ctx = { account, pub, signer };
    out.signer = signer.toString();
  }

  const results = new Map();
  const done = new Set();
  let first = true, simUnblock = null;

  while (true) {
    if (Date.now() - started > MAX_WATCH_MS) {
      out.status = "watch_timeout"; out.timedOut = true;
      out.msg = "达到本次 job 硬超时，退出由下一轮接力";
      log({ level: "warn", msg: out.msg });
      break;
    }

    let snap;
    try { snap = await readWatchSnapshot(); }
    catch (e) {
      log({ level: "warn", msg: "快照读取失败，稍后重试", detail: String(e.message) });
      if (DRY && SIM_DELTA === null) { out.status = "snapshot_error"; out.ok = false; break; }
      await sleepMs(Math.min(POLL_SEC, 15) * 1000);
      continue;
    }
    out.tip = Number(snap.st.tip); out.rpc = snap.st.rpc;
    out.patrolSource = snap.patrolSource;
    out.agentAddress = snap.av.agentAddress;
    if (!DRY && ctx && snap.av.agentAddress
        && ctx.signer.toString().toLowerCase() !== snap.av.agentAddress.toLowerCase()) {
      out.status = "aborted"; out.ok = false;
      out.error = "私钥与角色不匹配：已阻止提交";
      log({ level: "error", msg: out.error });
      break;
    }

    // 演练：解锁块固定在首轮 tip + N，之后每轮只读真实 tip，快速走完整循环
    if (DRY && SIM_DELTA !== null) {
      if (simUnblock === null) simUnblock = snap.st.tip + SIM_DELTA;
      for (const r of REWARDS) snap.unblock[r] = simUnblock;
    }

    const pending = REWARDS.filter((r) => !done.has(r));
    if (pending.length === 0) { out.status = "all_claimed"; break; }

    const info = pending.map((r) => {
      const ub = snap.unblock[r];
      const rem = ub === null ? null : (ub > snap.st.tip ? ub - snap.st.tip : 0n);
      return { r, ub, rem };
    });
    const valid = info.filter((x) => x.rem !== null);
    if (valid.length === 0) {
      out.status = "unknown";
      out.msg = "两个解锁块都读不到，保守不提交，退出等下一轮";
      log({ level: "warn", msg: out.msg });
      break;
    }
    const nearest = valid.reduce((a, x) => (x.ub < a.ub ? x : a));
    const minRem = valid.reduce((m, x) => (x.rem < m ? x.rem : m), valid[0].rem);
    out.nearestUnblockBlock = Number(nearest.ub);
    out.blocksRemaining = Number(minRem);

    if (first) {
      first = false;
      log({ level: "info", msg: "蹲守启动", tip: out.tip,
            nearestUnblockBlock: out.nearestUnblockBlock,
            blocksRemaining: Number(minRem), windowBlocks: Number(WATCH_WINDOW) });
    }
    if (minRem > WATCH_WINDOW) {
      out.status = "idle_skip";
      out.msg = `远离解锁窗口（最近还需 ${Number(minRem)} 块 ≈ ${(Number(minRem) * 8 / 3600).toFixed(1)} 小时），秒退`;
      break;
    }

    // 到期项：串行提交
    const due = valid.filter((x) => x.rem <= 0n);
    if (due.length) {
      let problem = false, unsettled = false;
      for (const x of due) {
        const { rec, done: isDone, stop } = await watchClaim(x.r, ctx, x.ub, snap);
        results.set(x.r, rec);
        if (isDone) done.add(x.r);
        else unsettled = true;
        if (stop) problem = true;
      }
      if (problem) { out.status = "claim_problem"; out.ok = false; break; }
      // 领完即止：若另一项也已进入轮询区/到期则继续，否则退出等下一周期
      const rest = REWARDS.filter((r) => !done.has(r)).map((r) => {
        const ub = snap.unblock[r];
        return ub === null ? null : Number(ub > snap.st.tip ? ub - snap.st.tip : 0n);
      }).filter((x) => x !== null);
      if (rest.length === 0 || Math.min(...rest) > Number(POLL_FROM)) {
        out.status = "claimed_and_stop";
        break;
      }
      // 有未决项（结果未定/失败）：节流一个轮询间隔再按链上状态复核重提，
      // 避免 0 秒空转刷 nonce。链上幂等保护，重复提交最多成功一笔。
      if (unsettled) await sleepMs(POLL_SEC * 1000);
      continue;
    }

    const sec = planSleepSec(minRem);
    const phase = minRem <= POLL_FROM ? "poll" : "sleep";
    log({ level: "watch", phase, remaining: Number(minRem), sleepSec: sec,
          msg: phase === "poll" ? "进入密集轮询区" : "按剩余区块数休眠等待" });
    if (DRY && SIM_DELTA === null) {
      out.status = "dry_plan";
      out.msg = `窗口内，本应 sleep ${sec}s 后重读链上（演练不真睡、不提交）`;
      break;
    }
    await sleepMs(sec * 1000);
  }

  out.rewards = REWARDS.map((r) => results.get(r) || {
    reward: r, typeId: TYPE_ID[r], status: done.has(r) ? "done" : "not_reached",
  });
  out.elapsedMs = Date.now() - started;
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

// ---------------- 自接力常驻模式（--daemon） ----------------
// 纯 GitHub 自维持链条的运行体：单个 job 守满时间预算（默认 5.5h，< 6h 上限），
// 期间跨越多个奖励周期，领完不退出；预算耗尽后正常交棒，由 workflow 接力 step
// 用 workflow_dispatch 触发下一个常驻 job（concurrency 组保证串行、无缝衔接）。
//
// 幂等：handled Map 记住「已成功领取过的解锁块」。链上/索引刷新有延迟，解锁块
// 未变大前暂不重复提交；只有读到严格更大的解锁块（新周期）才解锁重来。
// 判据只认链上，不认回执：confirmTx 只在 SUCCESS/FAILURE/INVALID 终态返回，
// INCLUDED/STAGING 一律继续轮询；超时/失败都不锁定，冷却后按链上状态复核重提。
// 锁带 TTL 兜底：到期链上仍未刷新就主动解锁，确实没领到则重新提交（链上幂等，
// 重复提交最多成功一笔），绝不因「怕重提」而错失整个领取周期。
async function daemonMode() {
  const started = Date.now();
  const out = {
    network: "heimdall", avatar: CFG.avatarAddress, dryRun: DRY, mode: "daemon",
    avatars: AVATARS.map((a) => ({ label: a.label, address: a.address })),
    rewards: [], ok: true, transientErrors: 0,
    config: {
      avatars: AVATARS.length,
      maxRunSeconds: MAX_RUN_MS / 1000,
      pollFromBlocks: Number(POLL_FROM), pollSeconds: POLL_SEC,
      daemonSleepCapSec: DAEMON_CAP_SEC, handledTtlMs: HANDLED_TTL_MS,
      simulateDelta: SIM_DELTA === null ? null : Number(SIM_DELTA),
      simulateTipStep: SIM_DELTA === null ? null : Number(SIM_TIP_STEP),
      simulateCycleBlocks: SIM_DELTA === null ? null : Number(SIM_CYCLE_BLOCKS),
      simulateApFull: SIM_AP_FULL,
      sweepEnabled: SWEEP_ENABLED, apMax: AP_MAX, sweepApThreshold: SWEEP_AP_THRESHOLD,
      sweepApTarget: SWEEP_AP_TARGET, sweepMaxAttempts: SWEEP_MAX_ATTEMPTS, sweepRetryGapMs: SWEEP_RETRY_GAP_MS,
      sweepConfirmTries: SWEEP_CONFIRM_TRIES, sweepBudgetSec: SWEEP_BUDGET_MS / 1000,
    },
  };

  // 私钥与归属前置校验（与一次性 / watch 同样严格）
  if (!CFG.privateKey && !DRY) {
    log({ level: "error", msg: "缺少私钥：请设置环境变量 NC_PRIVATE_KEY" });
    out.ok = false; out.error = "缺少 NC_PRIVATE_KEY";
    console.log(JSON.stringify(out)); process.exit(1);
  }
  let ctx = null;
  if (!DRY) {
    const hex = CFG.privateKey.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      out.ok = false; out.error = "私钥格式错误";
      console.log(JSON.stringify(out)); process.exit(1);
    }
    const account = RawPrivateKey.fromHex(hex);
    const pub = await account.getPublicKey();
    ctx = { account, pub, signer: Address.deriveFrom(pub) };
    out.signer = ctx.signer.toString();
  }

  // 幂等锁 / 结果 / 计数全部按「角色|奖励」分键，避免三个角色互相覆盖。
  // 三个角色共用同一 signer 与 nonce 队列，因此整轮循环严格串行 await：
  // 每笔交易提交前都重新取 nextTxNonce，绝不并发提交。
  const handled = new Map();     // taskKey -> { unblock, at }
  const retryAfter = new Map();  // taskKey -> ms（提交失败冷却）
  const results = new Map();     // taskKey -> 最后一次 rec
  const cycles = new Map();      // taskKey -> 本 job 内领取次数
  let simTip = null;
  const simUb = {};              // 演练用解锁块（仅主角色）
  let first = true, round = 0, handoff = "budget_exhausted";

  while (true) {
    if (Date.now() - started >= MAX_RUN_MS) { handoff = "budget_exhausted"; break; }

    // 离线演练只需验证决策闭环，固定只跑主角色，保持结果确定性。
    const loopAvatars = (DRY && SIM_DELTA !== null) ? AVATARS.slice(0, 1) : AVATARS;
    let minRem = null, waitingRefresh = 0, roundTip = null, snapOk = false;
    let aborted = false;

    for (const av of loopAvatars) {
      setActive(av);   // 之后所有链上查询 / 模板 / 交易构造都指向这个角色
      let snap;
      if (DRY && SIM_DELTA !== null) {
        snap = {
          st: { tip: simTip ?? 1000000n, rpc: "simulated" },
          av: { dailyReceivedIndex: null, agentAddress: null,
                actionPoint: SIM_AP_FULL ? AP_MAX : null },
          unblock: {}, patrolSource: "simulated",
        };
      } else {
        try {
          snap = await readWatchSnapshot();
        } catch (e) {
          if (DRY) {
            out.status = "snapshot_error"; out.ok = false;
            handoff = "snapshot_error"; aborted = true; break;
          }
          // 单个角色快照失败只跳过它本轮，绝不拖垮其它角色的领取
          log({ level: "warn", msg: "快照读取失败，跳过本角色本轮",
                avatar: av.label, detail: String(e.message) });
          continue;
        }
      }
      snapOk = true;
      if (roundTip === null) {
        roundTip = snap.st.tip;
        out.rpc = snap.st.rpc; out.patrolSource = snap.patrolSource;
        out.agentAddress = snap.av.agentAddress;
      }

      // 归属校验：每个角色每轮都做（三个角色同 agent，但绝不假设）
      if (!DRY && ctx && snap.av.agentAddress &&
          ctx.signer.toString().toLowerCase() !== snap.av.agentAddress.toLowerCase()) {
        out.status = "aborted"; out.ok = false; handoff = "aborted";
        out.error = `私钥与角色 ${av.label} 不匹配：已阻止提交`;
        log({ level: "error", msg: out.error, avatar: av.label });
        aborted = true; break;
      }

      // 演练：伪造 tip 每轮前进、解锁块在领取后跳到下一周期
      if (DRY && SIM_DELTA !== null) {
        if (simTip === null) {
          simTip = snap.st.tip;
          for (const r of REWARDS) simUb[taskKey(av, r)] = simTip + SIM_DELTA;
        } else {
          simTip += SIM_TIP_STEP;
        }
        snap.st.tip = simTip;
        for (const r of REWARDS) snap.unblock[r] = simUb[taskKey(av, r)];
      }
      if (first) {
        first = false;
        log({ level: "info", msg: "自接力常驻启动", tip: Number(snap.st.tip),
              avatars: AVATARS.map((a) => a.label),
              maxRunSeconds: MAX_RUN_MS / 1000, windowBlocks: Number(WATCH_WINDOW) });
      }

      for (const r of REWARDS) {
        const key = taskKey(av, r);
        const ub = snap.unblock[r];
        if (ub === null || ub === undefined) continue;   // unknown：保守跳过
        const h = handled.get(key);
        if (h && ub > h.unblock) {
          handled.delete(key);                           // 链上刷新出下一周期：解锁重来
        } else if (h) {
          // 宽限期内等索引刷新；超过 TTL 仍未刷新则主动解锁、按链上状态复核/重提。
          // 链上有幂等保护，重复提交最多成功一笔，其余 FAILURE 无副作用。
          if (Date.now() - h.at > HANDLED_TTL_MS) {
            handled.delete(key);
            log({ level: "warn", avatar: av.label, reward: r,
                  msg: "解锁块超过 TTL 仍未刷新，主动解锁并按链上状态复核/重提",
                  unblockBlock: Number(ub), tip: Number(snap.st.tip) });
          } else {
            waitingRefresh++;
            continue;
          }
        }
        if ((retryAfter.get(key) || 0) > Date.now()) continue;
        const rem = ub > snap.st.tip ? ub - snap.st.tip : 0n;
        if (minRem === null || rem < minRem) minRem = rem;

        if (rem <= 0n) {
          // 串行提交：watchClaim 内部 sweep → getNonce → submit → confirm 全程 await，
          // 与下一个角色的下一笔交易之间绝无并发，共享 nonce 队列不会撞车。
          const { rec } = await watchClaim(r, ctx, ub, snap);
          rec.avatar = av.label; rec.avatarAddress = av.address;
          results.set(key, rec);
          // 只有「领取成功」才锁定解锁块。确认未出终态 / 超时 / 失败一律不锁，
          // 冷却后按链上状态复核重提 —— 绝不错失一个周期。
          const settled = ["claimed", "would_claim"].includes(rec.status);
          if (settled) {
            handled.set(key, { unblock: ub, at: Date.now() });
            cycles.set(key, (cycles.get(key) || 0) + 1);
            if (DRY && SIM_DELTA !== null) simUb[key] = simTip + SIM_CYCLE_BLOCKS;
            log({ level: "daemon", phase: "claimed", avatar: av.label, reward: r,
                  status: rec.status, cycle: cycles.get(key),
                  unblockBlock: Number(ub), tip: Number(snap.st.tip) });
          } else {
            retryAfter.set(key, Date.now() + 60000);
            out.transientErrors++;
            log({ level: "warn", phase: "claim_retry", avatar: av.label, reward: r,
                  status: rec.status, msg: "提交未成功，冷却 60s 后重试" });
          }
        }
      }
      if (aborted) break;
    }
    if (aborted) break;
    if (!snapOk) {
      await sleepMs(Math.min(POLL_SEC, 15) * 1000);
      continue;
    }
    round++;
    out.tip = Number(roundTip);

    let sec, phase;
    if (minRem === null) {
      sec = Math.min(POLL_SEC, 60);
      phase = "wait_refresh";
      out.waitingRefresh = waitingRefresh;
    } else {
      sec = planSleepSec(minRem, DAEMON_CAP_SEC);
      phase = minRem <= POLL_FROM ? "poll" : "sleep";
    }
    log({ level: "daemon", phase, round, avatars: AVATARS.length,
          remaining: minRem === null ? null : Number(minRem),
          sleepSec: sec, cycles: Object.fromEntries(cycles),
          elapsedSec: Math.round((Date.now() - started) / 1000) });

    if (DRY && SIM_DELTA === null) {
      out.status = "dry_plan"; handoff = "dry_plan";
      out.msg = `演练（无模拟）：本应 sleep ${sec}s 并持续值守到 ${MAX_RUN_MS / 1000}s 预算耗尽后交棒；不真睡、不提交`;
      break;
    }
    const leftMs = MAX_RUN_MS - (Date.now() - started);
    await sleepMs(Math.max(0, Math.min(sec * 1000, leftMs)));
  }

  out.status = out.status || handoff;
  out.handoff = handoff;
  out.rounds = round;
  out.rewards = [];
  for (const av of AVATARS) {
    for (const r of REWARDS) {
      const key = taskKey(av, r);
      out.rewards.push({
        avatar: av.label, avatarAddress: av.address,
        reward: r, typeId: TYPE_ID[r], cycles: cycles.get(key) || 0,
        ...(results.get(key) || { status: "watching", msg: "本 job 未触及领取点" }),
      });
    }
  }
  out.avatars = AVATARS.map((a) => ({
    label: a.label, address: a.address,
    cycles: Object.fromEntries(REWARDS.map((r) => [r, cycles.get(taskKey(a, r)) || 0])),
  }));
  out.elapsedMs = Date.now() - started;
  out.msg = out.msg || (handoff === "budget_exhausted"
    ? "时间预算耗尽，正常交棒：由 workflow 接力 step 触发下一个常驻 job"
    : `退出：${handoff}`);
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

// ---------------- 三角色链上核对（--check-all，只读、绝不提交） ----------------
// 供 workflow 的 dry_run 分支使用：一次性列出每个角色的解锁块、剩余块数、AP、
// 归属，以及本轮若到期会触发哪些动作。不签名、不 stageTransaction、不接力。
async function checkAllMode() {
  const out = {
    network: "heimdall", mode: "check-all", dryRun: true,
    avatars: [], rewards: [], ok: true,
  };
  for (const av of AVATARS) {
    setActive(av);
    const rec = { label: av.label, avatar: av.address };
    try {
      const snap = await readWatchSnapshot();
      rec.tip = Number(snap.st.tip);
      rec.rpc = snap.st.rpc;
      rec.actionPoint = snap.av.actionPoint;
      rec.agentAddress = snap.av.agentAddress;
      rec.patrolSource = snap.patrolSource;
      rec.rewards = REWARDS.map((r) => {
        const ub = snap.unblock[r];
        const rem = ub == null ? null : Number(ub > snap.st.tip ? ub - snap.st.tip : 0n);
        return {
          reward: r, typeId: TYPE_ID[r],
          unblockBlock: ub == null ? null : Number(ub),
          blocksRemaining: rem,
          ready: ub != null && ub <= snap.st.tip,
          wouldSweep: r === "daily" && shouldSweep(r, snap.av.actionPoint),
        };
      });
    } catch (e) {
      rec.error = String(e.message);
      out.ok = false;
    }
    out.avatars.push(rec);
    log({ level: "info", msg: "角色链上核对", avatar: av.label,
          actionPoint: rec.actionPoint, agentAddress: rec.agentAddress,
          rewards: rec.rewards });
  }
  for (const a of out.avatars) {
    for (const r of a.rewards || []) out.rewards.push({ avatar: a.label, ...r });
  }
  out.msg = out.ok
    ? `已核对 ${AVATARS.length} 个角色，未提交任何交易`
    : "部分角色链上读取失败，未提交任何交易";
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

// ---------------- 主流程 ----------------
async function main() {
  if (args.includes("--self-test")) return selfTest();
  if (args.includes("--check-all")) return checkAllMode();
  if (DAEMON) return daemonMode();
  if (WATCH) return watchMode();
  const started = Date.now();
  const out = { network: "heimdall", avatar: activeAddress(), dryRun: DRY, rewards: [], ok: true };

  if (!CFG.privateKey && !DRY) {
    log({ level: "error", msg: "缺少私钥：请设置环境变量 NC_PRIVATE_KEY" });
    out.ok = false; out.error = "缺少 NC_PRIVATE_KEY";
    console.log(JSON.stringify(out)); process.exit(1);
  }

  let account = null, pub = null, signer = null;
  if (!DRY) {
    let hex = CFG.privateKey.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      log({ level: "error", msg: "私钥格式错误：需要 64 位十六进制（32 字节）" });
      out.ok = false; out.error = "私钥格式错误";
      console.log(JSON.stringify(out)); process.exit(1);
    }
    account = RawPrivateKey.fromHex(hex);
    pub = await account.getPublicKey();
    signer = Address.deriveFrom(pub);
    out.signer = signer.toString();
  }

  let state;
  try {
    state = await getTip();
    out.tip = Number(state.tip);
    out.rpc = state.rpc;
  } catch (e) {
    log({ level: "error", msg: "读取链上 tip 失败", detail: String(e.message) });
    out.ok = false; out.error = "读取 tip 失败";
    console.log(JSON.stringify(out)); process.exit(1);
  }

  // ---- 窗口早退：远离解锁点时只花 1 个 tip 请求就退出，不做归属校验/9CAPI 查询/构造交易 ----
  const skip = idleSkipDecision(state.tip);
  if (skip) {
    out.status = "idle_skip";
    out.windowBlocks = Number(WINDOW_BLOCKS);
    out.nearestUnblockBlock = skip.nearestUnblockBlock;
    out.blocksRemaining = skip.blocksRemaining;
    out.msg = skip.msg;
    out.elapsedMs = Date.now() - started;
    console.log(JSON.stringify(out));
    process.exit(0);
  }
  out.status = "checked";

  // 归属校验：私钥派生的 signer 必须等于角色链上的 agentAddress
  // （链上 ClaimPatrolReward / DailyReward 都会做 CheckAvatarAddrIsContainedInAgent，
  //  不匹配必然 FAILURE 并白耗 gas/nonce，故在本地提前拦截）
  let avatarState;
  try {
    avatarState = await getAvatarState();
    out.agentAddress = avatarState.agentAddress;
    if (!DRY && signer && avatarState.agentAddress) {
      if (signer.toString().toLowerCase() !== avatarState.agentAddress.toLowerCase()) {
        log({ level: "error", msg: "私钥与角色不匹配", signer: signer.toString(), agentAddress: avatarState.agentAddress });
        out.ok = false;
        out.error = "私钥与角色不匹配：该私钥对应的 agent 不是此角色的拥有者，已阻止提交";
        console.log(JSON.stringify(out)); process.exit(1);
      }
    }
  } catch (e) {
    log({ level: "warn", msg: "角色状态读取失败（归属校验跳过）", detail: String(e.message) });
    avatarState = { dailyReceivedIndex: null, agentAddress: null };
  }

  // 计算每种奖励的下次可领取区块
  const unblock = {};
  if (avatarState.dailyReceivedIndex === null) {
    unblock.daily = null;
    log({ level: "warn", msg: "日常领取状态不可用，跳过 daily 以免误判" });
  } else {
    unblock.daily = avatarState.dailyReceivedIndex + CFG.dailyInterval;
  }
  try { const p = await getPatrolUnblock(); unblock.patrol = p.unblock; out.patrolSource = p.source; }
  catch (e) { unblock.patrol = null; log({ level: "warn", msg: "巡逻状态读取失败", detail: String(e.message) }); }

  for (const reward of REWARDS) {
    const ub = unblock[reward];
    const rec = { reward, typeId: TYPE_ID[reward], unblockBlock: ub === null ? null : Number(ub) };
    if (ub === null) {
      rec.status = "unknown"; rec.msg = "无法判断解锁区块，跳过以免误提交";
      out.rewards.push(rec); continue;
    }
    rec.blocksRemaining = Number(ub > state.tip ? ub - state.tip : 0n);
    if (state.tip < ub) {
      rec.status = "not_ready";
      rec.msg = `未到时间，还需约 ${rec.blocksRemaining} 个区块（约 ${(rec.blocksRemaining * 8 / 3600).toFixed(1)} 小时）`;
      out.rewards.push(rec); continue;
    }
    rec.status = DRY ? "would_claim" : "claiming";
    out.rewards.push(rec);

    if (DRY) continue;

    // AP 满时先 sweep 消耗（仅日常奖励）；sweep 内部等到终态，随后重新 getNonce
    if (shouldSweep(reward, avatarState.actionPoint)) {
      rec.sweep = await spendApBySweep({ account, pub, signer }, avatarState.actionPoint);
      // sweep 已在本轮内失败即修直到成功；仅在硬护栏触顶仍未成功时不领日常
      // （AP 满直接领=零收益+白耗冷却），不刷 dailyRewardReceivedIndex。
      if (!sweepAllowsClaim(rec.sweep.status)) {
        rec.status = "sweep_blocked";
        rec.msg = `日常暂不领：AP 满但本轮 sweep 硬护栏触顶仍未修成(${rec.sweep.status}/${rec.sweep.stopReason || "-"})；修成即领`;
        out.ok = false;
        log({ level: "warn", reward, msg: rec.msg, sweep: rec.sweep.status, attempts: rec.sweep.attempts });
        continue;   // 跳过本轮日常提交，待唤醒立即重修
      }
    }

    // 提交（单笔单 action）
    try {
      const nonce = await getNonce(signer.toString());
      const actionValue = buildActionValue(reward, Address.fromHex(activeAddress()));
      const txId = await submitTx({ account, pub, signer, nonce, actionValue });
      rec.txId = txId;
      log({ level: "info", reward, msg: "交易已提交", txId, nonce: Number(nonce) });
      const result = await confirmTx(txId);
      rec.txStatus = result.txStatus;
      rec.blockIndex = result.blockIndex ?? null;
      if (result.txStatus === "SUCCESS") {
        rec.status = "claimed";
        rec.msg = "领取成功";
      } else {
        rec.status = "failed";
        rec.msg = `交易 ${result.txStatus}` + (result.exceptionNames?.filter(Boolean).length ? `: ${result.exceptionNames.filter(Boolean).join(",")}` : "");
        rec.exceptionNames = result.exceptionNames;
        out.ok = false;
      }
      log({ level: result.txStatus === "SUCCESS" ? "info" : "error", reward, msg: rec.msg, txId });
    } catch (e) {
      rec.status = "error"; rec.msg = String(e.message);
      out.ok = false;
      log({ level: "error", reward, msg: "提交异常", detail: String(e.message) });
    }
  }

  // ---- 维护解锁块缓存（供后续轮次窗口早退）----
  // 原则：宁可多跑一次完整检查，也绝不因缓存漏领。
  //  · 领取成功 → 链上状态已变，删缓存，下一轮强制完整检查刷新到下一周期
  //  · 全部 not_ready 且两个解锁块都有效 → 写缓存，之后可长时间早退
  //  · 其余（failed / error / unknown / 部分成功）→ 清缓存，下一轮继续完整检查重试
  if (!DRY) {
    const claimedAny = out.rewards.some((r) => r.status === "claimed");
    const allNotReady = out.rewards.length > 0 && out.rewards.every((r) => r.status === "not_ready");
    const d = unblock.daily, p = unblock.patrol;
    const bothValid = d && d > 0n && p && p > 0n;
    if (claimedAny) {
      try { fs.rmSync(STATE_FILE, { force: true }); } catch (_) {}
      out.cache = "cleared_after_claim";
    } else if (allNotReady && bothValid) {
      writeState({ version: 1, updatedAt: Date.now(), unblock: { daily: Number(d), patrol: Number(p) } });
      out.cache = "refreshed";
    } else {
      try { fs.rmSync(STATE_FILE, { force: true }); } catch (_) {}
      out.cache = "cleared_retry";
    }
  }

  out.elapsedMs = Date.now() - started;
  console.log(JSON.stringify(out));   // 结构化结果，供定时任务解析
  process.exit(out.ok ? 0 : 1);
}

main().catch((e) => {
  log({ level: "fatal", msg: String(e.stack || e.message) });
  console.log(JSON.stringify({ ok: false, error: String(e.message) }));
  process.exit(1);
});

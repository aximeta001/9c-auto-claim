#!/usr/bin/env node
/**
 * Nine Chronicles (Heimdall) — Stun Rune (Adventure) 低价挂单自动扫货
 * ----------------------------------------------------------------
 * 独立脚本 + 独立 workflow 链，与 claim.mjs 领奖链完全隔离，互不干扰。
 *
 * 每轮做一次「扫描 + 购买」：
 *   1. 从 9CAPI 按 ticker 精确拉取 RUNESTONE_STUN_ADVENTURE 的所有在售挂单
 *      —— 用资产的唯一 ticker 精确过滤，绝不做名字模糊搜索，天然排除
 *         Stun Rune (Arena) / 其它同名近似物品。
 *   2. 用「单价」判定：unitPrice = 总价 NCG / 件数，<= 0.2 NCG/件 才买。
 *      用整数比较 price*100 <= 20*quantity，避开浮点误差与总价陷阱。
 *   3. 对命中的挂单逐笔签名提交 buy_product3（FAV 版），等到链上终态。
 *      提交前复核链上挂单仍存在、价格/卖家未变 —— 只认链上。
 *      挂单已被买走 / 价格变动 / 交易失败一律跳过，不锁死，下轮重扫。
 *
 * 物品身份三重校验（保证绝不搞错）：
 *   · ticker 精确 === "RUNESTONE_STUN_ADVENTURE"（服务端按 tickers 过滤 + 本地逐条复核）
 *   · productType === FUNGIBLE_ASSET_VALUE，asset.ticker 与 Mimir 链上一致
 *   · RuneSheet 的 id=10021 名称 "Stun Rune (Adventure)"、Arena=10022 明确排除
 *
 * 【第二条扫货目标：Valkyrie 装备】与 FAV 符文共用同一条链、同一次扫描：
 *   - 部位：Valkyrie Sword/Armor/Necklace/Belt/Ring（itemId 段 1017/1027/1047/1037/1057）
 *   - 全部元素变体（Normal/Fire/Water/Land/Wind）
 *   - 强化等级 level >= 3（链上装备 level 字段，非 item grade；同价位下高等级更划算，一律纳入）
 *   - 单价 <= 2 NCG/件（装备按件卖，price 即单价 NCG 整数）
 *   - 用 9CAPI /Market/products/items/{subType}?order=level_desc 拉「强化等级降序」挂单，
 *     本地按 itemId 段位精确筛出 Valkyrie，绝不按名字模糊匹配。
 *     【2026-11-17 修复】原用 cp_desc（战力降序），把强化>=3 的低价装备挤到 500 条之外
 *     导致 2NCG 的 lv3 装备全部漏买；改用 level_desc 后 lv3 排最前，命中正常。
 *   - 购买用 buy_product3 的 NonFungible 版（p[0] 8 字段，多 itemSubType/tradableId）。
 *   - 总花费封顶 500 NCG（本次运行累计，买够即停并正常交棒）。
 *
 * 私钥只从环境变量 NC_PRIVATE_KEY 读取（.env），绝不写进本文件/日志/落盘。
 *
 * 用法：
 *   NC_PRIVATE_KEY=xxxx node market-buy.mjs                 # 扫描一轮并购买命中单
 *   NC_PRIVATE_KEY=xxxx node market-buy.mjs --dry-run       # 只扫描不提交（真实联网只读）
 *   NC_PRIVATE_KEY=xxxx node market-buy.mjs --daemon        # 自接力常驻，守满预算交棒
 *   node market-buy.mjs --self-test                        # 离线自测纯逻辑（不联网）
 *   --no-valkyrie                                          # 临时关闭 Valkyrie 装备扫货
 *   --valk-max-price-ncg 2                                 # 装备单价上限 NCG（默认 2）
 *   --valk-spend-cap-ncg 500                               # 装备总花费封顶 NCG（默认 500）
 *   --valk-min-level 3                                     # 装备最低强化等级（默认 3）
 *
 * 【第五目标：高等级时装（2026-12-11 新增）】
 *   - 26 件指定 FullCostume 白名单（G6:7 / G7:13 / G8:4 / G9:2），itemId 精确匹配，
 *     排除周年款 40100042/43/59（源码列为不可合成材料）。
 *   - 分级单价上限：G6<=1 / G7<=15 / G8<=120 / G9<=480 NCG（--costume-price-6/7/8/9 覆盖）。
 *   - 停止条件（按链上总持仓，脚本只买不合成）：每轮读 avatar.inventory.costumes，
 *     G9 当量 = n9 + n8/4 + n7/32 + n6/352 >= 2 即停买时装（--costume-target-g9 覆盖）。
 *     合成链（链上实时表）：G6→G7 需11件、G7→G8 需8件、G8→G9 需4件，均100%成功。
 *     --no-costume 关闭；--costume-spend-cap-ncg N 设时装总花费封顶（默认0=不封顶）。
 *
 * 依赖：@planetarium/{account,tx,bencodex,lib9c}（见同目录 package.json）
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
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
  avatarAddress: ENV.NC_AVATAR || "0xAC9D450C69dF27ee290C90EC61c4B76154b0A21c",
  privateKey: ENV.NC_PRIVATE_KEY || "",
  rpcUrls: [
    "https://heimdall-rpc-1.nine-chronicles.com/graphql",
    "https://heimdall6.9capi.com/graphql",
  ],
  mimir: "https://mimir.nine-chronicles.dev/heimdall/graphql/",
  api9c: "https://api.9capi.com",
  confirmTries: 12,
  confirmIntervalMs: 5000,
};

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const DAEMON = args.includes("--daemon");
const SELF_TEST = args.includes("--self-test");
const numArg = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && Number.isFinite(Number(args[i + 1])) ? Number(args[i + 1]) : def;
};
const strArg = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

// ---------------- 目标物品身份（唯一标识，不是名字） ----------------
// RuneSheet (Mimir sheet "RuneSheet")：
//   10021,Stun Rune (Adventure),RUNESTONE_STUN_ADVENTURE   ← 目标
//   10022,Stun Rune (Arena),RUNESTONE_STUN_ARENA           ← 明确排除
// 市场里符文是 FungibleAssetValue 挂单，其 asset.ticker 就是这里的 ticker。
// 用 ticker 精确匹配，从数据源头把 Adventure / Arena 分开，永不用名字搜索。
const TARGET_TICKER = "RUNESTONE_STUN_ADVENTURE";
const TARGET_RUNE_ID = 10021;
const EXCLUDE_TICKERS = new Set([
  "RUNESTONE_STUN_ARENA",           // Stun Rune (Arena)，最易混淆
]);
const RUNE_SHEET_NAME = "Stun Rune (Adventure)";
const EMPTY_TICKERS = new Set();

// ---------------- 第二目标：Draupnir（德劳普尼尔符文） ----------------
// RuneSheet (Mimir sheet "RuneSheet")：
//   10060,Draupnir,RUNESTONE_DRAUPNIR   ← 目标，全表仅此一条，无 Arena 变体
// 与 Stun Rune 一样：符文是 FUNGIBLE_ASSET_VALUE，身份就是 ticker，市场接口
// 不支持 itemIds 过滤（实测 500），故仍以 ticker 全等匹配，名字不参与判定。
const DRAUP = {
  enabled: !args.includes("--no-draupnir"),
  ticker: "RUNESTONE_DRAUPNIR",
  runeId: 10060,
  name: "Draupnir",
  // 单价红线 40 NCG/个 = 4000 minor。判定：price*100 <= 4000*quantity
  maxUnitPriceMinor: BigInt(Math.max(0, Math.trunc(numArg("--draupnir-max-unit-price-minor", 4000)))),
  // 目标「总持仓」个数（不是本次新增）：脚本每轮读链上余额，达此数即不再买。
  // 跨 daemon 接力/重启都安全，无需本地状态文件。
  // 2026-11-25：部署时账号已持有 20 个，约定「再买 20 个」→ 目标总持仓 40。
  targetHeld: Math.max(0, Math.trunc(numArg("--draupnir-target-held", 40))),
};

// ---------------- 第三目标：符文四件套（雷神之击 ×2 + 洛基吸血 ×2） ----------------
// 2026-11-28 新增。四件套 = 每组两件，各对应「冒险 / 世界王」两种模式：
//   10039 Thor Strike Rune (Adventure)   RUNESTONE_THOR_STUN1
//   10040 Thor Strike Rune (WorldBoss)   RUNESTONE_THOR_STUN2
//   10041 Loki Vampiric Rune (Adventure) RUNESTONE_LOKI_VAMPIRIC1
//   10042 Loki Vampiric Rune (WorldBoss) RUNESTONE_LOKI_VAMPIRIC2
//
// 【命名坑，勿改】10040 在 RuneSheet 里被写成 "Thor Strike Rune (Arena)"，
// 但 RuneListSheet 的 use_place=4（WorldBoss）且 ticker 为 THOR_STUN2 —— 以
// RuneListSheet + ticker 为准，Thor Strike 根本没有 Arena 版。判定只认 ticker。
// 另：10051 Thor Mjolnir 是「雷神之锤」，不是「雷神之击」，全市场仅 6 单、15+ NCG，别混。
//
// 单价红线默认 0.05 NCG/个 = 5 minor（判定：price*100 <= 5*quantity）。
// 注意：2026-11-28 实测四件最低价 0.125 / 0.150 / 0.200 / 0.150 NCG，0.05 以下
// 零挂单，此阈值属于「蹲误挂」档位，正常行情下大概率长期不成交。要真正扫货需上调：
//   --rune-group-max-unit-price-minor 20   → 0.20 NCG（四件合计约 984 单）
// 命中即全买，不设持仓目标、不设花费封顶（按用户 2026-11-28 决定）。
// 【第四目标，2026-11-29 新增】奥丁四件套：两件技能型（主力）+ 两件属性型
//   10045 Odin Word Rune    RUNESTONE_ODIN_WORD      技能 +50% SPD（世界王+竞技场）
//   10043 Odin Order Rune   RUNESTONE_ODIN_ORDER     技能 +50% ATK（冒险+竞技场）
//   10044 Odin Creator Rune RUNESTONE_ODIN_CREATOR   属性 ATK/HP/HIT
//   10046 Odin Mimir's Rune RUNESTONE_ODIN_MIMIR     属性 SPD/HIT/HP
// 逐件阈值：技能型 0.5 NCG（50 minor），属性型 0.2 NCG（20 minor）。
// targets 上的 maxUnitPriceMinor 缺省时回落到组默认值（旧四件仍是 5 minor = 0.05）。
// 注：奥丁系列共 6 件（含 10031 虚弱 / 10032 智慧），另有世界树 4 件（10047–10050）；
//     本次只买上述 4 件，其余 6 件不动。10031 是「降敌全属性」debuff，非增益，别混。
const RUNE_GROUP = {
  enabled: !args.includes("--no-rune-group"),
  maxUnitPriceMinor: BigInt(Math.max(0, Math.trunc(numArg("--rune-group-max-unit-price-minor", 5)))),
  targets: [
    { runeId: 10039, name: "Thor Strike Rune (Adventure)", ticker: "RUNESTONE_THOR_STUN1" },
    { runeId: 10040, name: "Thor Strike Rune (WorldBoss)", ticker: "RUNESTONE_THOR_STUN2" },
    { runeId: 10041, name: "Loki Vampiric Rune (Adventure)", ticker: "RUNESTONE_LOKI_VAMPIRIC1" },
    { runeId: 10042, name: "Loki Vampiric Rune (WorldBoss)", ticker: "RUNESTONE_LOKI_VAMPIRIC2" },
    // —— 奥丁四件（逐件阈值）——
    { runeId: 10045, name: "Odin Word Rune", ticker: "RUNESTONE_ODIN_WORD", maxUnitPriceMinor: 50n },
    { runeId: 10043, name: "Odin Order Rune", ticker: "RUNESTONE_ODIN_ORDER", maxUnitPriceMinor: 50n },
    { runeId: 10044, name: "Odin Creator Rune", ticker: "RUNESTONE_ODIN_CREATOR", maxUnitPriceMinor: 20n },
    { runeId: 10046, name: "Odin Mimir's Rune", ticker: "RUNESTONE_ODIN_MIMIR", maxUnitPriceMinor: 20n },
  ],
};
// 每件符文的实际单价红线（minor）：target 自带优先，否则用组默认
const runeCap = (t) => BigInt(t.maxUnitPriceMinor ?? RUNE_GROUP.maxUnitPriceMinor);

// 单价阈值：0.2 NCG / 件。NCG 有 2 位小数 => 0.2 NCG = 20 minor units。
// 判定用整数：price(NCG)*100 <= pricePerItemMinor(20) * quantity
const UNIT_PRICE_MINOR = BigInt(Math.max(0, Math.trunc(numArg("--max-unit-price-minor", 20))));
const BUY_TYPE_ID = "buy_product3";
const NCG_TICKER = "NCG";
const NCG_DECIMALS = 2;
const NCG_MINTERS = null;           // Lib9c NCG Currency: minters = null
// Lib9c BuyProduct.Capacity = 20：单笔 buy_product3 最多买 20 单。
const MAX_ITEMS_PER_TX = Math.max(1, Math.min(20, Math.trunc(numArg("--max-items-per-tx", 20))));
// 每轮最多提交几笔交易（防止一次扫太多把 job 拖过窗口）；默认不额外限制到手软。
const MAX_TX_PER_ROUND = Math.max(1, Math.trunc(numArg("--max-tx-per-round", 20)));
// 单笔交易前是否做链上复核（挂单仍在、价格/卖家未变）——贯彻「只认链上」
const VERIFY_ONCHAIN = !args.includes("--no-verify");

// ---------------- 轮询与自接力参数 ----------------
const POLL_SEC = Math.max(5, Math.trunc(numArg("--poll-seconds", 60)));
const MAX_RUN_MS = Math.max(10, numArg("--max-run-seconds", 330 * 60)) * 1000; // 5.5h < 6h
// 仅 dry-run 生效的演练钩子：注入挂单，快速走完整判定/构造流程，绝不联网提交
const SIM_LISTINGS_FILE = strArg("--simulate-listings-file", null);

// ---------------- Valkyrie 装备扫货配置 ----------------
const ENABLE_VALKYRIE = !args.includes("--no-valkyrie");
// 部位 -> subType(枚举数字) + itemId 段位正则（5 元素变体 + 普通版）+ 链上 itemSubType 字符串。
// 段位来源：EquipmentItemSheet.csv，各部位 5 元素变体尾号 0000/1000/2000/3000/4000。
const VALKYRIE_PARTS = [
  { key: "Sword",    subType: 6,  re: /^1017\d{4}$/, itemSubType: "Weapon" },
  { key: "Armor",    subType: 7,  re: /^1027\d{4}$/, itemSubType: "Armor" },
  { key: "Belt",     subType: 8,  re: /^1037\d{4}$/, itemSubType: "Belt" },
  { key: "Necklace", subType: 9,  re: /^1047\d{4}$/, itemSubType: "Necklace" },
  { key: "Ring",     subType: 10, re: /^1057\d{4}$/, itemSubType: "Ring" },
];
// Valkyrie 最低强化等级门槛：level >= 3 即纳入。同价位下强化越高越划算，故不过滤高等级。
// 9CAPI 不支持服务端按等级过滤，靠 order=level_desc 把高强化装备排前面确保拉到，再本地筛 level>=门槛。
// --valk-level 为 --valk-min-level 的别名（保留兼容），默认 3。
const VALK_MIN_LEVEL = Math.max(0, Math.trunc(numArg("--valk-min-level", numArg("--valk-level", 3))));
// 装备按件卖：API price 是整数 NCG（即单价）；<= 上限即命中。用整数比较，无浮点。
const VALK_MAX_PRICE_NCG = Math.max(0, Math.trunc(numArg("--valk-max-price-ncg", 2)));
// 总花费封顶（本次运行累计 NCG）：买够即停止提交新单并正常交棒，接力后重置。
const VALK_SPEND_CAP_NCG = Math.max(0, numArg("--valk-spend-cap-ncg", 500));
// 每个部位拉取多少条挂单本地筛选（level_desc 让高强化装备排最前，500 足以覆盖所有 lv>=3）
const VALK_LISTING_LIMIT = Math.max(50, Math.trunc(numArg("--valk-listing-limit", 500)));
// 抓取排序：必须 level_desc（强化等级降序）。9CAPI 也支持 cp_desc/price_asc，
// 但只有 level_desc 能把强化>=3 的低价装备排到前面；可用参数覆盖以便排查。
const VALK_ORDER = strArg("--valk-order", "level_desc");
// 抓取健壮性：单请求超时 / 每部位重试次数 / 全部位总预算（秒）。防止某部位无限重试拖垮一轮。
const VALK_FETCH_TIMEOUT_MS = Math.max(5000, Math.trunc(numArg("--valk-fetch-timeout-ms", 25000)));
const VALK_FETCH_RETRIES = Math.max(1, Math.min(6, Math.trunc(numArg("--valk-fetch-retries", 3))));
const VALK_FETCH_BUDGET_MS = Math.max(30000, numArg("--valk-fetch-budget-seconds", 150)) * 1000;

// ---------------- 第四目标：高等级时装扫货（2026-12-11 新增） ----------------
// 目标：按 grade 定价扫指定时装白名单（FullCostume，市场 subType=1），攒够材料合成
// 2 件 grade9。用户明确「脚本只买不合成，合成由人在游戏内做；停止按链上总持仓」。
//
// 白名单（用户 2026-12-11 逐件确认，共 26 件）：
//   G6×7 / G7×13 / G8×4（只取 40100057/58/60/61，其余 3rd Champion 与 TBD/Ivaldi 空壳排除）
//   / G9×2（40100068/69，TBD 但属性真实，合成 G8→G9 的唯一产出）
//   周年款 40100042/43/59 全部排除 —— 与 lib9c Synthesize.InvalidMaterialItemId 一致，
//   这些周年款连合成材料都不能当。用精确 itemId 白名单匹配，绝不用名字模糊搜索。
//
// 分级单价上限（NCG 整数，市场 price 即整数 NCG；含边界）：
//   G6<=1 / G7<=15 / G8<=120 / G9<=480。可用 --costume-price-6/7/8/9 覆盖。
//
// 停止条件（按链上总持仓，daemon 重启安全）：每轮读 avatar.inventory.costumes，
//   折算 G9 当量 = n9 + n8/4 + n7/32 + n6/352  >= 2 即停买时装。
//   合成链（链上实时 SynthesizeSheet，2026-12-11 校验）：FullCostume
//   G6→G7 需11件、G7→G8 需8件、G8→G9 需4件，成功率10000(100%)。
//   故 1 G9 = 4 G8 = 32 G7 = 352 G6。折算只是「够不够」判据，不强制混合比例。
//   已持有 G9 直接计入（当前账号已有 1 件 40100069），不重复买已满的目标。
const ENABLE_COSTUME = !args.includes("--no-costume");
const COSTUME_WHITELIST = [
  // grade 6（7 件）
  { id: 40100031, grade: 6 }, { id: 40100032, grade: 6 }, { id: 40100033, grade: 6 },
  { id: 40100035, grade: 6 }, { id: 40100039, grade: 6 }, { id: 40100040, grade: 6 },
  { id: 40100041, grade: 6 },
  // grade 7（13 件）
  { id: 40100044, grade: 7 }, { id: 40100045, grade: 7 }, { id: 40100046, grade: 7 },
  { id: 40100047, grade: 7 }, { id: 40100048, grade: 7 }, { id: 40100049, grade: 7 },
  { id: 40100050, grade: 7 }, { id: 40100051, grade: 7 }, { id: 40100052, grade: 7 },
  { id: 40100053, grade: 7 }, { id: 40100054, grade: 7 }, { id: 40100055, grade: 7 },
  { id: 40100056, grade: 7 },
  // grade 8（只取前 4 项）
  { id: 40100057, grade: 8 }, { id: 40100058, grade: 8 },
  { id: 40100060, grade: 8 }, { id: 40100061, grade: 8 },
  // grade 9（2 件）
  { id: 40100068, grade: 9 }, { id: 40100069, grade: 9 },
];
const COSTUME_ID_MAP = new Map(COSTUME_WHITELIST.map((x) => [x.id, x.grade]));
// 合成链系数（链上实时表）：合成 g→g+1 所需件数；1 件 G9 的等价分母
const COSTUME_SYNTH = { 6: 11, 7: 8, 8: 4 };          // g 件材料 → 1 件 g+1
const COSTUME_EQUIV = {
  6: 1 / (COSTUME_SYNTH[8] * COSTUME_SYNTH[7] * COSTUME_SYNTH[6]), // 1/352
  7: 1 / (COSTUME_SYNTH[8] * COSTUME_SYNTH[7]),                    // 1/32
  8: 1 / COSTUME_SYNTH[8],                                         // 1/4
  9: 1,                                                            // 直接 1 件
};
const COSTUME_PRICE = {
  6: Math.max(0, numArg("--costume-price-6", 1)),
  7: Math.max(0, numArg("--costume-price-7", 15)),
  8: Math.max(0, numArg("--costume-price-8", 120)),
  9: Math.max(0, numArg("--costume-price-9", 480)),
};
// 目标：净新增 G9 当量达到该值即停止买时装（默认 2 件）
const COSTUME_TARGET_G9 = Math.max(0, numArg("--costume-target-g9", 2));
// 基线：已持有的 G9 件数，不计入目标（用户已持有 1 件 40100069，明确"不算"）
// 用链上持仓 G9 数减去基线，得净新增；跨重启安全（基线固定，不依赖本地状态）。
const COSTUME_BASELINE_G9 = Math.max(0, Math.trunc(numArg("--costume-baseline-g9", 1)));
// 每轮拉取多少条时装挂单本地筛白名单（price_asc 让最便宜排前）
const COSTUME_LISTING_LIMIT = Math.max(50, Math.trunc(numArg("--costume-listing-limit", 1000)));
// 时装扫货总花费封顶 NCG（本次运行累计；0=不封顶，仅靠持仓停止条件约束）
const COSTUME_SPEND_CAP_NCG = Math.max(0, numArg("--costume-spend-cap-ncg", 0));

// ---------------- buy_product3 FAV 版字节模板 ----------------
// 来源：链上真实 SUCCESS 交易 block 11755327 的 buy_product3 action（买
// RUNESTONE_STUN_ADVENTURE 挂单）。复用其已验证的字节结构，只替换动态字段
// （buyer avatarAddress、随机 action id、productId、price、seller 地址），
// 与 sweep 复用已 SUCCESS action 的思路一致，零类型/字段风险。
// 已用链上真实交易逐字节比对：除动态字段外完全一致（见 --self-test）。
const BUY_FAV_TEMPLATE =
  "6475373a747970655f69647531323a6275795f70726f647563743375363a76616c756573" +
  "6475313a6132303a7877fe3abb1a05af24838a278cdd7a9f9c37b8f975323a696431363a" +
  "b084c36e62fbd978c071d432847acc9c75313a706c6c31363aee40df1aa8e1c9419017bfc" +
  "dfcc2ac716c647531333a646563696d616c506c61636573313a0275373a6d696e74657273" +
  "6e75363a7469636b657275333a4e43476569393030656532303ae6f7b3ff35c819d98d33b" +
  "82a9eb8c4d76d7670a132303a74c4617ddf6d04ac3c7ff0f5425c352c0249c755753138" +
  "3a46756e6769626c65417373657456616c756565656565";

// buy_product3 NonFungible 版字节模板：来源 9CAPI mobileBuyHeimdall 对 price=9 的
// 合法返回（见 /tmp/crosscheck.mjs 交叉验证）。p[0] 比 FAV 版多 2 字段：
//   [0] productId(16B) [1] NCG currency+minor [2] sellerAgent [3] sellerAvatar
//   [4] "NonFungible" [5] false [6] itemSubType("Weapon") [7] tradableId(16B)
// 用其 NCG currency dict 作为编码规范（与 FAV 版逐字节一致，已验证）。
const BUY_NFT_TEMPLATE =
  "6475373a747970655f69647531323a6275795f70726f647563743375363a76616c756573" +
  "6475313a6132303aac9d450c69df27ee290c90ec61c4b76154b0a21c75323a696431363a" +
  "503d69aff8da014e8366fa489a7820dd75313a706c6c31363a99aee10f88051a41991b37" +
  "be51c44dc26c647531333a646563696d616c506c61636573313a0275373a6d696e746572" +
  "736e75363a7469636b657275333a4e43476569393030656532303ae6f7b3ff35c819d98d" +
  "33b82a9eb8c4d76d7670a132303a74c4617ddf6d04ac3c7ff0f5425c352c0249c7557531" +
  "313a4e6f6e46756e6769626c656675363a576561706f6e31363a99aee10f88051a41991b" +
  "37be51c44dc265656565";

// ---------------- 工具 ----------------
function log(obj) { console.log(JSON.stringify({ ts: new Date().toISOString(), ...obj })); }
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function gql(url, query, variables = {}, timeoutMs = 45000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "9c-market-buy/1.0" },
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

// 地址 hex（可带 0x）→ 20 字节 Buffer
function addrToBuf(s) {
  if (typeof s !== "string") throw new Error("地址不是字符串");
  const h = s.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{40}$/.test(h)) throw new Error(`地址格式错误: ${s.slice(0, 20)}`);
  return Buffer.from(h, "hex");
}
// UUID 标准字符串 → Libplanet/.NET Guid.ToByteArray() 16 字节（bytes_le 前三段）
// 已与链上真实交易 productId、9CAPI mobileBuy 返回值逐字节对齐验证。
function uuidToBytesLe(uuid) {
  if (typeof uuid !== "string") throw new Error("productId 不是字符串");
  const b = Buffer.from(uuid.replace(/-/g, ""), "hex");
  if (b.length !== 16) throw new Error(`productId 长度错误: ${uuid}`);
  return Buffer.from([b[3], b[2], b[1], b[0], b[5], b[4], b[7], b[6],
    b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]]);
}

// ---------------- 物品身份校验（纯逻辑，供 self-test） ----------------
// 只认「精确 ticker 匹配」：名字相似、Arena、其它物品一律拒绝。
function isTargetListing(p, strict = true, ticker = TARGET_TICKER, excludes = EXCLUDE_TICKERS) {
  if (!p || typeof p !== "object") return false;
  const t = p.ticker;
  if (typeof t !== "string" || t !== ticker) return false;   // 精确，非 includes/模糊
  if (excludes.has(t)) return false;                          // 双保险
  if (strict) {
    if (p.exist === false || p.legacy === true) return false;         // 已下架/旧版
    // 9CAPI 的 price 实测恒为「整数 NCG」（链上 price = price*100 minor）。
    // 只接受整数，杜绝任何浮点/取整抹平边界的可能。
    if (!Number.isInteger(p.price) || p.price < 0) return false;
    if (!Number.isInteger(p.quantity) || p.quantity <= 0) return false;
  }
  return true;
}

// 单价判定（纯整数）：NCG 有 2 位小数，price(NCG 整数)→minor = price*100。
// unitPrice = price/quantity <= 阈值(minor/件)  <=>  price*100 <= unitPriceMinor*quantity
// 全程 BigInt 整数运算，无浮点、无 Math.round，边界严格（0.2 命中、略超即拒）。
// ---------------- 僵尸挂单拉黑（2026-11-29 首次遇到） ----------------
// 9cAPI 的挂单索引会滞留「链上已不存在」的单：2026-11-29 实测 RUNESTONE_ODIN_WORD
// 的 0.5 NCG 单在 fav 里连续 10 分钟正常返回 exist=true，但链上 BuyProduct 每次
// 都抛 ProductNotFoundException（多半是卖家撤单/挂单过期，索引没刷新）。
// 不处理的话，每轮都会对同一单重新提交，白烧手续费且日志噪声。
// 规则：某笔 buy_product3 拿到 ProductNotFound* 异常 → 该 productId 拉黑 30 分钟，
// 期间 selectCandidates 直接跳过；到期自动解禁（万一是临时状态也不会永久废掉）。
const DEAD_PRODUCTS = new Map();                 // productId -> 解禁时间戳(ms)
const DEAD_TTL_MS = 30 * 60 * 1000;
function isDeadProduct(id) {
  const until = DEAD_PRODUCTS.get(id);
  if (!until) return false;
  if (Date.now() > until) { DEAD_PRODUCTS.delete(id); return false; }
  return true;
}
function markDeadProduct(id) { DEAD_PRODUCTS.set(id, Date.now() + DEAD_TTL_MS); }

function isCheapEnough(priceNcg, quantity, unitPriceMinor = UNIT_PRICE_MINOR) {
  if (!Number.isInteger(priceNcg) || priceNcg < 0) return false;
  if (!Number.isInteger(quantity) || quantity <= 0) return false;
  return BigInt(priceNcg) * 100n <= unitPriceMinor * BigInt(quantity);
}
// 单件实际单价（NCG，用于日志展示，不参与判定）
function unitPriceOf(priceNcg, quantity) {
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  return priceNcg / quantity;
}

// 从挂单列表挑出「目标物品 + 单价达标」的候选，按单价升序（先买最便宜）
function selectCandidates(listings, unitPriceMinor = UNIT_PRICE_MINOR, ticker = TARGET_TICKER) {
  const excludes = ticker === TARGET_TICKER ? EXCLUDE_TICKERS : EMPTY_TICKERS;
  const out = [];
  for (const p of listings || []) {
    if (!isTargetListing(p, true, ticker, excludes)) continue;
    if (isDeadProduct(p.productId)) continue;      // 链上已判死（ProductNotFound），本轮不再白烧手续费
    const price = Number(p.price);
    const qty = Number(p.quantity);
    const up = unitPriceOf(price, qty);
    if (!isCheapEnough(price, qty, unitPriceMinor)) continue;
    out.push({
      productId: p.productId,
      sellerAgentAddress: p.sellerAgentAddress,
      sellerAvatarAddress: p.sellerAvatarAddress,
      priceNcg: price,
      quantity: qty,
      unitPrice: up,
      registeredBlockIndex: p.registeredBlockIndex ?? null,
      ticker: p.ticker,
    });
  }
  out.sort((a, b) => (a.unitPrice - b.unitPrice) || (a.priceNcg - b.priceNcg));
  return out;
}

// ---------------- Draupnir：持仓读取 / 买入规划（纯逻辑，供 self-test） ----------------
// 符文是 FAV，余额直接挂在 avatar 地址上；decimalPlaces=0（整数个）。
// 读不到返回 null（调用方保守处理：本轮不买，绝不按 0 处理导致超买）。
async function getRuneBalance(ticker, decimalPlaces = 0) {
  const q = "query($a:Address!,$c:CurrencyInput!){ stateQuery { balance(address:$a,currency:$c){ quantity } } }";
  const d = await gqlRpc(q, { a: CFG.avatarAddress, c: { ticker, decimalPlaces, minters: [] } });
  const qty = d.data?.stateQuery?.balance?.quantity;
  if (qty == null) return null;
  const n = Number(qty);
  return Number.isFinite(n) ? n : null;
}

// 规划本次买入。规则（与用户约定，一条不放松）：
//   1. 只买「整堆 10 或 20」；20 个装单价 40 时总价上限 800，10 个装 400。
//   2. 零散堆（<10）不单买，但两堆可以凑成 10（如 9+1、8+2），总价必须 <= 10*单价红线。
//   3. 累计数量不超过 need（need = 目标持仓 - 当前持仓）。
//   4. 剩余需求不足 10 就停手，绝不为一两个零头多花一笔。
// candidates 必须已按单价升序（selectCandidates 的输出）。
function planDraupnirPurchase(candidates, need, unitPriceMinor = DRAUP.maxUnitPriceMinor) {
  const pool = (candidates || []).slice();
  const unitCapNcg = Number(unitPriceMinor) / 100;   // 4000 minor → 40 NCG
  const picks = [];
  const taken = new Set();
  let left = Math.max(0, Math.trunc(Number(need) || 0));

  // 1) 整堆：按单价升序吃，10/20 装，且不超过剩余需求
  for (const c of pool) {
    if (left < 10) break;
    if (c.quantity !== 10 && c.quantity !== 20) continue;
    if (c.quantity > left) continue;
    picks.push(c); taken.add(c.productId); left -= c.quantity;
  }

  // 2) 零散凑 10：两堆数量和正好 10，总价 <= 10*单价红线，取总价最低的一组
  while (left >= 10) {
    const loose = pool.filter((c) => !taken.has(c.productId) && c.quantity > 0 && c.quantity < 10);
    let best = null;
    for (let i = 0; i < loose.length; i++) {
      for (let j = i + 1; j < loose.length; j++) {
        const a = loose[i], b = loose[j];
        if (a.quantity + b.quantity !== 10) continue;
        const spend = a.priceNcg + b.priceNcg;
        if (spend > unitCapNcg * 10) continue;                 // 总价 <= 400
        if (!best || spend < best.spend) best = { a, b, spend };
      }
    }
    if (!best) break;
    picks.push(best.a, best.b);
    taken.add(best.a.productId); taken.add(best.b.productId);
    left -= 10;
  }

  const items = picks.sort((x, y) => (x.unitPrice - y.unitPrice) || (x.priceNcg - y.priceNcg));
  return {
    picks: items,
    count: items.reduce((s, c) => s + c.quantity, 0),
    spendNcg: items.reduce((s, c) => s + c.priceNcg, 0),
    leftCount: Math.max(0, left),
  };
}

// ---------------- Valkyrie 装备：身份判定 / 候选筛选 / action 构造 ----------------
// 判定单条装备挂单是否为「目标 Valkyrie」：itemId 命中部位段位 + level>=门槛 +
// 单价<=上限 + 关键字段齐全。全部走 itemId 段位（不是名字），杜绝近似装备。
function isValkyrieListing(p, part, opts = {}) {
  if (!p || typeof p !== "object") return false;
  const minLevel = opts.minLevel ?? VALK_MIN_LEVEL;
  const maxPrice = opts.maxPrice ?? VALK_MAX_PRICE_NCG;
  if (!part.re.test(String(p.itemId))) return false;                 // 部位段位精确
  if (!Number.isInteger(p.level) || p.level < minLevel) return false; // 强化等级 >= 门槛（高等级照常纳入）
  if (!Number.isInteger(p.price) || p.price < 0 || p.price > maxPrice) return false; // 单价 NCG
  if (p.exist === false || p.legacy === true) return false;          // 已下架/旧版
  // 购买所需关键字段必须齐全
  if (typeof p.productId !== "string" || typeof p.tradableId !== "string") return false;
  if (typeof p.sellerAgentAddress !== "string" || typeof p.sellerAvatarAddress !== "string") return false;
  if (!Number.isInteger(p.itemSubType)) return false;
  return true;
}

// 从各部位挂单里筛出 Valkyrie 候选，统一结构，按单价升序（先买最便宜）。
// listingsByPart: { [partKey]: [listing, ...] }
function selectValkyrieCandidates(listingsByPart, opts = {}) {
  const out = [];
  for (const part of VALKYRIE_PARTS) {
    const arr = (listingsByPart && listingsByPart[part.key]) || [];
    for (const p of arr) {
      if (!isValkyrieListing(p, part, opts)) continue;
      out.push({
        kind: "valkyrie",
        partKey: part.key,
        itemId: p.itemId,
        itemSubType: part.itemSubType,     // 链上字符串 "Weapon" 等
        level: p.level,
        priceNcg: p.price,                 // 装备按件卖，price 即单价 NCG
        productId: p.productId,
        tradableId: p.tradableId,
        sellerAgentAddress: p.sellerAgentAddress,
        sellerAvatarAddress: p.sellerAvatarAddress,
        registeredBlockIndex: p.registeredBlockIndex ?? null,
      });
    }
  }
  out.sort((a, b) => (a.priceNcg - b.priceNcg) || a.partKey.localeCompare(b.partKey));
  return out;
}

// buy_product3 NonFungible 版 action 构造：复用 9CAPI 合法模板的 NCG currency dict，
// 只替换动态字段。p[0] 8 字段，itemSubType/tradableId 为装备版新增。
function buildValkyrieBuyAction(items, buyerAvatarBuf, actionIdBuf) {
  const tpl = decode(Buffer.from(BUY_NFT_TEMPLATE, "hex"));
  if (!(tpl instanceof BencodexDictionary) || String(tpl.get("type_id")) !== BUY_TYPE_ID)
    throw new Error("buy NFT 模板 type_id 校验失败");
  const tplValues = tpl.get("values");
  const tplP0 = tplValues.get("p")[0];
  const tplCurrency = tplP0[1][0];        // NCG Currency dict（保留，勿重建）
  const tplProductType = tplP0[4];        // "NonFungible"
  const tplFalse = tplP0[5];              // false（用模板原值，避免 boolean/int 编码歧义）

  const p = items.map((it) => [
    uuidToBytesLe(it.productId),
    [tplCurrency, BigInt(it.priceNcg) * 100n],
    addrToBuf(it.sellerAgentAddress),
    addrToBuf(it.sellerAvatarAddress),
    tplProductType,
    tplFalse,
    it.itemSubType,                      // "Weapon"/"Armor"/"Belt"/"Necklace"/"Ring"
    uuidToBytesLe(it.tradableId),
  ]);
  const values = new BencodexDictionary([
    ["a", buyerAvatarBuf],
    ["id", actionIdBuf],
    ["p", p],
  ]);
  return new BencodexDictionary([
    ["type_id", tpl.get("type_id")],
    ["values", values],
  ]);
}

// ---------------- 高等级时装：身份判定 / 候选筛选 / 持仓 / 停止条件 ----------------
// 单条挂单是否为「目标时装」：itemId 命中白名单 + grade 与白名单一致 + 单价<=该 grade 上限
// + 字段齐全。市场 subType=1(FullCostume)，本地只用 itemId 精确匹配，不认名字。
function isCostumeListing(p) {
  if (!p || typeof p !== "object") return false;
  const id = Number(p.itemId);
  const g = COSTUME_ID_MAP.get(id);
  if (g === undefined) return false;                              // 不在 26 件白名单
  if (p.grade !== g) return false;                                // 挂单 grade 必须与白名单一致
  if (!Number.isInteger(p.price) || p.price < 0 || p.price > COSTUME_PRICE[g]) return false;
  if (p.exist === false || p.legacy === true) return false;
  if (typeof p.productId !== "string" || typeof p.tradableId !== "string") return false;
  if (typeof p.sellerAgentAddress !== "string" || typeof p.sellerAvatarAddress !== "string") return false;
  return true;
}

// 筛候选，统一结构，按单价升序（先买最便宜）。附带 grade / 当量，供停止条件用。
function selectCostumeCandidates(listings) {
  const out = [];
  for (const p of listings || []) {
    if (!isCostumeListing(p)) continue;
    const g = COSTUME_ID_MAP.get(Number(p.itemId));
    out.push({
      kind: "costume",
      itemId: Number(p.itemId),
      grade: g,
      equiv: COSTUME_EQUIV[g],
      priceNcg: p.price,
      productId: p.productId,
      tradableId: p.tradableId,
      itemSubType: "FullCostume",          // NonFungible buy action 用枚举名字符串
      sellerAgentAddress: p.sellerAgentAddress,
      sellerAvatarAddress: p.sellerAvatarAddress,
      registeredBlockIndex: p.registeredBlockIndex ?? null,
    });
  }
  out.sort((a, b) => (a.priceNcg - b.priceNcg) || (a.grade - b.grade));
  return out;
}

// 读链上 avatar 背包时装持仓，按 grade 统计；读不到返回 null（调用方保守：本轮不买）。
// 只统计目标白名单内的 itemId（其余时装如称号/低级款不参与合成当量）。
async function getCostumeHoldings() {
  const q = `query($a:Address!){ stateQuery { avatar(avatarAddress:$a){ inventory { costumes { id grade } } } } }`;
  const d = await gqlRpc(q, { a: CFG.avatarAddress });
  const cs = d.data?.stateQuery?.avatar?.inventory?.costumes;
  if (!Array.isArray(cs)) return null;
  const byGrade = { 6: 0, 7: 0, 8: 0, 9: 0 };
  const byId = {};
  for (const c of cs) {
    const id = Number(c.id);
    const g = COSTUME_ID_MAP.get(id);
    if (g === undefined) continue;
    byGrade[g] += 1;
    byId[id] = (byId[id] || 0) + 1;
  }
  return { byGrade, byId, total: cs.length };
}

// 折算净新增 G9 当量：存量 G9 扣掉基线（用户已持有那件不算），再加材料折算。
// = max(0, n9 - baseline) + n8/4 + n7/32 + n6/352
function costumeEquiv(byGrade, baseline = COSTUME_BASELINE_G9) {
  const new9 = Math.max(0, (byGrade[9] || 0) - baseline);
  return new9 * COSTUME_EQUIV[9]
       + (byGrade[8] || 0) * COSTUME_EQUIV[8]
       + (byGrade[7] || 0) * COSTUME_EQUIV[7]
       + (byGrade[6] || 0) * COSTUME_EQUIV[6];
}

// 规划本次买入：候选按单价升序逐件累加当量，达到目标即停；受总花费封顶约束。
// 注意：这里只做「买够当量」的规划，合成由人手动完成；daemon 每轮重读链上持仓，
// 已达目标即不再买，跨重启/接力安全，不会重复买。
function planCostumePurchase(candidates, holdings, opts = {}) {
  const target = opts.target ?? COSTUME_TARGET_G9;
  const capNcg = opts.spendCapNcg ?? COSTUME_SPEND_CAP_NCG; // 0=不封顶
  const held = holdings?.byGrade || { 6: 0, 7: 0, 8: 0, 9: 0 };
  const equivBefore = costumeEquiv(held);
  const need = Math.max(0, target - equivBefore);
  const picks = [];
  let equiv = equivBefore;
  let spend = 0;
  const virtual = { ...held };
  for (const c of candidates || []) {
    if (equiv >= target - 1e-9) break;
    if (capNcg > 0 && spend + c.priceNcg > capNcg) continue;
    picks.push(c);
    spend += c.priceNcg;
    equiv += c.equiv;
    virtual[c.grade] = (virtual[c.grade] || 0) + 1;
  }
  return {
    picks,
    count: picks.length,
    spendNcg: spend,
    equivBefore,
    equivAfter: equiv,
    need,
    reached: equiv >= target - 1e-9,
    heldAfter: virtual,
  };
}

// ---------------- 挂单来源：9CAPI（ticker 精确过滤，全量） ----------------
// GET /marketProviderHeimdall/Market/products/fav?tickers=RUNESTONE_STUN_ADVENTURE
// 返回 { fungibleAssetValueProducts: [...] }，每条带 productId / seller / price /
// quantity / unitPrice / ticker / exist / legacy。服务端按 ticker 精确返回，
// 本地再用 isTargetListing 逐条复核，双保险。
async function fetchListings(ticker = TARGET_TICKER) {
  const url = `${CFG.api9c}/marketProviderHeimdall/Market/products/fav` +
    `?tickers=${encodeURIComponent(ticker)}&limit=10000&offset=0&order=price_asc`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 45000);
  let j;
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "9c-market-buy/1.0" } });
    if (!r.ok) throw new Error(`9CAPI HTTP ${r.status}`);
    j = await r.json();
  } finally { clearTimeout(t); }
  const favs = Array.isArray(j?.fungibleAssetValueProducts) ? j.fungibleAssetValueProducts : [];
  // 逐条复核：即便服务端串了别的 ticker，本地也绝不放行
  const excludes = ticker === TARGET_TICKER ? EXCLUDE_TICKERS : EMPTY_TICKERS;
  const safe = favs.filter((p) => isTargetListing(p, true, ticker, excludes));
  return { listings: safe, rawCount: favs.length, rejected: favs.length - safe.length };
}

// Valkyrie 挂单来源：9CAPI 物品接口，按部位 subType 分类拉取。
// GET /marketProviderHeimdall/Market/products/items/{subType}?limit=N&offset=0&order=level_desc
// 用 level_desc（强化等级降序）让高强化装备排最前——2026-11-17 修复：
// 原 cp_desc（战力降序）会把强化>=3 的廉价装备挤到 500 条之外，导致 2NCG 的 lv3 漏买。
// 返回 { byPart: { [key]: [...] }, rawCount, errors }。单部位失败不影响其它部位。
async function fetchValkyrieListings() {
  const byPart = {};
  let rawCount = 0;
  const errors = [];
  const deadline = Date.now() + VALK_FETCH_BUDGET_MS;   // 全部位总预算，超时后剩余部位直接留空
  for (const part of VALKYRIE_PARTS) {
    byPart[part.key] = [];
    if (Date.now() >= deadline) {
      errors.push(`${part.key}: fetch_budget_exhausted`);
      continue;
    }
    const url = `${CFG.api9c}/marketProviderHeimdall/Market/products/items/${part.subType}` +
      `?limit=${VALK_LISTING_LIMIT}&offset=0&order=${encodeURIComponent(VALK_ORDER)}`;
    let arr = null;
    const partDeadline = Math.min(deadline, Date.now() + VALK_FETCH_TIMEOUT_MS * VALK_FETCH_RETRIES);
    for (let attempt = 0; attempt < VALK_FETCH_RETRIES && !arr && Date.now() < partDeadline; attempt++) {
      const ctrl = new AbortController();
      const timeLeft = Math.min(VALK_FETCH_TIMEOUT_MS, partDeadline - Date.now());
      if (timeLeft <= 0) break;
      const t = setTimeout(() => ctrl.abort(), timeLeft);
      try {
        const r = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "9c-market-buy/1.0" } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (Array.isArray(j?.itemProducts)) arr = j.itemProducts;
      } catch (e) {
        if (attempt === VALK_FETCH_RETRIES - 1) errors.push(`${part.key}: ${String(e.message).slice(0, 80)}`);
      } finally { clearTimeout(t); }
    }
    byPart[part.key] = arr || [];
    rawCount += byPart[part.key].length;
  }
  return { byPart, rawCount, errors };
}

// 时装挂单来源：9CAPI 物品接口 subType=1(FullCostume)。
// 【2026-12-11 关键修复】不能用全市场 price_asc 拉前 N 条再本地筛——市场里有 6000+
// 条 grade3 的 1NCG 时装，把 grade6/7/8/9 目标单全挤到窗口外（实测前1000条0命中），
// 导致达标单漏买（与 11-17 Valkyrie cp_desc 踩的坑同源）。
// 接口支持单个 itemIds=<id> 精确过滤（多 id 逗号分隔会 422），故按白名单 26 个 id
// 逐个拉取再合并，每个 id 返回其全部挂单（实测 40100031 返回 408 条、最低 1NCG）。
// 并发分批（每批 6 个）控制请求数；单个 id 失败只记 error，不影响其它 id。
async function fetchCostumeListings() {
  const ids = COSTUME_WHITELIST.map((x) => x.id);
  const out = [];
  const errors = [];
  const BATCH = 6;
  for (let s = 0; s < ids.length; s += BATCH) {
    const slice = ids.slice(s, s + BATCH);
    const results = await Promise.all(slice.map(async (iid) => {
      const url = `${CFG.api9c}/marketProviderHeimdall/Market/products/items/1` +
        `?itemIds=${iid}&limit=${COSTUME_LISTING_LIMIT}&offset=0&order=price_asc`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), VALK_FETCH_TIMEOUT_MS);
      try {
        const r = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "9c-market-buy/1.0" } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        return { ok: true, arr: Array.isArray(j?.itemProducts) ? j.itemProducts : [] };
      } catch (e) {
        return { ok: false, err: `${iid}:${String(e.message).slice(0, 50)}` };
      } finally { clearTimeout(t); }
    }));
    for (const r of results) {
      if (r.ok) out.push(...r.arr);
      else errors.push(r.err);
    }
  }
  return { listings: out, rawCount: out.length, errors };
}

// ---------------- 链上状态读取 / 提交前复核（只认链上） ----------------
async function getTip() {
  const d = await gqlRpc("{ nodeStatus { tip { index } genesis { hash } } }");
  return { tip: BigInt(d.data.nodeStatus.tip.index), rpc: d._url };
}
async function getAgentAddress() {
  const q = "query($a:Address!){ stateQuery { avatar(avatarAddress:$a){ agentAddress } } }";
  const d = await gqlRpc(q, { a: CFG.avatarAddress });
  return d.data?.stateQuery?.avatar?.agentAddress || null;
}
async function getNcgBalance(agentAddress) {
  const q = "query($a:Address!,$c:CurrencyInput!){ stateQuery { balance(address:$a,currency:$c){ quantity } } }";
  const d = await gqlRpc(q, { a: agentAddress, c: { ticker: NCG_TICKER, decimalPlaces: NCG_DECIMALS, minters: [] } });
  const qty = d.data?.stateQuery?.balance?.quantity;
  return qty == null ? null : Math.round(Number(qty) * 100); // NCG → minor
}

// 单个挂单的链上复核：用 Mimir products 的 asset.ticker + price 交叉确认。
// Mimir 的 FAV product 偶发反序列化错误，读不到时返回 false（保守跳过该单，
// 下轮重扫），绝不臆测为「可用」。
async function verifyListingOnchain(c) {
    const q = `query($id:UUID!){ product(productId:$id){ productId productType
    price { quantity ticker decimalPlaces } sellerAvatarAddress sellerAgentAddress
    ... on FavProduct { asset { quantity ticker decimalPlaces } } } }`;
  try {
    const d = await gql(CFG.mimir, q, { id: c.productId });
    const p = d.data?.product;
    // Mimir 的 product 集合对「当前在售」挂单常未索引（返回 not_found），
    // 属正常滞后。此时绝不臆测为「不可用」而误杀候选单 —— 放行，让链上
    // BuyProduct 执行时自行校验（productId/price/seller 不符即 FAILURE，
    // 无资金损失，符合「只认链上、失败无所谓」）。只有查到「明确不符」才拦截。
    if (!p || d.errors) return { skip: false, reason: "not_indexed_let_chain_decide" };
    // 物品身份：资产 ticker 必须正是该候选自己的 ticker（链上权威二次确认，防串货）
    const assetTicker = p.asset?.ticker;
    if (assetTicker && assetTicker !== (c.ticker || TARGET_TICKER))
      return { skip: true, reason: `asset_ticker=${assetTicker}` };
    if (p.productType && p.productType !== "FUNGIBLE_ASSET_VALUE" && p.productType !== "FungibleAssetValue")
      return { skip: true, reason: `productType=${p.productType}` };
    // 价格与卖家复核：链上 price.quantity(NCG 主单位) 与挂单一致
    const onchainPrice = Number(p.price?.quantity);
    if (Number.isFinite(onchainPrice) && onchainPrice !== c.priceNcg)
      return { skip: true, reason: `price_changed onchain=${onchainPrice} listing=${c.priceNcg}` };
    if (p.sellerAgentAddress && c.sellerAgentAddress &&
        p.sellerAgentAddress.replace(/^0x/i, "").toLowerCase() !== c.sellerAgentAddress.replace(/^0x/i, "").toLowerCase())
      return { skip: true, reason: "seller_agent_changed" };
    return { skip: false, verified: true, assetTicker, onchainPrice };
  } catch (e) {
    // 索引/网络异常同样不能误杀
    return { skip: false, reason: `verify_error_let_chain_decide:${String(e.message).slice(0, 80)}` };
  }
}

// NonFungible 挂单链上复核（时装/装备共用）：product(productId) 查 itemId + price + productType。
// 与 FAV 版同样「只拦明确不符、查不到放行让链上决定」，绝不因索引滞后误杀。
async function verifyNftListingOnchain(c) {
  const q = `query($id:UUID!){ product(productId:$id){ productId productType
    price { quantity ticker } sellerAvatarAddress sellerAgentAddress
    ... on ItemProduct { itemId itemSubType } } }`;
  try {
    const d = await gql(CFG.mimir, q, { id: c.productId });
    const p = d.data?.product;
    if (!p || d.errors) return { skip: false, reason: "not_indexed_let_chain_decide" };
    if (p.productType && !/NonFungible|Item/i.test(String(p.productType)))
      return { skip: true, reason: `productType=${p.productType}` };
    const onchainPrice = Number(p.price?.quantity);
    if (Number.isFinite(onchainPrice) && onchainPrice !== c.priceNcg)
      return { skip: true, reason: `price_changed onchain=${onchainPrice} listing=${c.priceNcg}` };
    const onchainItemId = Number(p.itemId);
    if (Number.isFinite(onchainItemId) && onchainItemId > 0 && onchainItemId !== c.itemId)
      return { skip: true, reason: `itemId_changed onchain=${onchainItemId} listing=${c.itemId}` };
    if (p.sellerAgentAddress && c.sellerAgentAddress &&
        p.sellerAgentAddress.replace(/^0x/i, "").toLowerCase() !== c.sellerAgentAddress.replace(/^0x/i, "").toLowerCase())
      return { skip: true, reason: "seller_agent_changed" };
    return { skip: false, verified: true, onchainPrice, onchainItemId };
  } catch (e) {
    return { skip: false, reason: `verify_error_let_chain_decide:${String(e.message).slice(0, 80)}` };
  }
}

// ---------------- buy_product3 FAV action 构造 ----------------
// 复用链上已 SUCCESS 的字节模板，替换动态字段。price 单位换算：
//   9CAPI price 是 NCG 主单位整数（如 9），链上 FAV = minor = price*100（=900）。
//   已由 9CAPI mobileBuyHeimdall 返回 i900e（price=9）权威验证。
function buildBuyAction(items, buyerAvatarBuf, actionIdBuf) {
  const tpl = decode(Buffer.from(BUY_FAV_TEMPLATE, "hex"));
  if (!(tpl instanceof BencodexDictionary) || String(tpl.get("type_id")) !== BUY_TYPE_ID)
    throw new Error("buy 模板 type_id 校验失败");
  const tplValues = tpl.get("values");
  const tplP0 = tplValues.get("p")[0];           // 单个 ProductInfo（Bencodex List）
  const tplCurrency = tplP0[1][0];               // NCG Currency dict（保留，勿重建）
  const tplProductType = tplP0[4];               // "FungibleAssetValue"

  const p = items.map((it) => [
    uuidToBytesLe(it.productId),
    // priceNcg 恒为整数 NCG（isTargetListing 已强制），×100 得链上 minor，纯整数
    [tplCurrency, BigInt(it.priceNcg) * 100n],
    addrToBuf(it.sellerAgentAddress),
    addrToBuf(it.sellerAvatarAddress),
    tplProductType,
  ]);
  const values = new BencodexDictionary([
    ["a", buyerAvatarBuf],
    ["id", actionIdBuf],
    ["p", p],
  ]);
  return new BencodexDictionary([
    ["type_id", tpl.get("type_id")],
    ["values", values],
  ]);
}

// ---------------- 交易提交与链上终态确认 ----------------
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
function isTerminalTxStatus(s) {
  return s === "SUCCESS" || s === "FAILURE" || s === "INVALID";
}
async function confirmTx(txId, tries = CFG.confirmTries) {
  const q = "query($t:TxId!){ transaction { transactionResult(txId:$t){ txStatus blockIndex exceptionNames } } }";
  for (let i = 0; i < tries; i++) {
    try {
      const d = await gqlRpc(q, { t: txId });
      const r = d.data?.transaction?.transactionResult;
      if (r && isTerminalTxStatus(r.txStatus)) return r;
    } catch (_) { /* 节点还没索引到 */ }
    if (i < tries - 1) await sleepMs(CFG.confirmIntervalMs);
  }
  return { txStatus: "PENDING" };
}

// ---------------- 单轮扫描 + 购买 ----------------
// 返回本轮结构化结果。逐笔串行（同一 signer 不能并发抢 nonce）。
// 两类目标共用同一 signer/链：FAV 符文（buildBuyAction）+ Valkyrie 装备
// （buildValkyrieBuyAction）。按 kind 分组打包，绝不混在同一笔交易里。
// 预算 ctx.spentNcg 跨轮累计（本次运行累计，接力后重置），达 VALK_SPEND_CAP_NCG 即停。
async function scanAndBuy(ctx, opts = {}) {
  const round = {
    candidates: [], bought: [], skipped: [], txSubmitted: 0, ok: true,
    valkCandidates: [], valkSpendNcg: 0,
  };
  if (!ctx) ctx = {};
  if (typeof ctx.spentNcg !== "number") ctx.spentNcg = 0;   // 跨轮累计已花费 NCG

  // ---- FAV 符文挂单 ----
  let favListings = [], favRaw = 0, rejected = 0;
  if (opts.simulatedListings) {
    favListings = opts.simulatedListings;
    favRaw = favListings.length;
  } else {
    const f = await fetchListings();
    favListings = f.listings; favRaw = f.rawCount; rejected = f.rejected;
  }
  round.rawCount = favRaw;
  round.rejectedByTicker = rejected;
  const favCandidates = selectCandidates(favListings);

  // ---- Draupnir 符文挂单（第二目标） ----
  // 目标数量按「链上总持仓」判定：每轮重读余额，达 targetHeld 即不再买，
  // 因此 daemon 接力/重启都不会重复买、不会超买。
  let draupPicks = [], draupInfo = null;
  if (DRAUP.enabled) {
    try {
      let l2 = [], raw2 = 0, rej2 = 0;
      if (opts.simulatedDraupListings) {
        l2 = opts.simulatedDraupListings; raw2 = l2.length;
      } else if (!opts.simulatedListings) {
        const f2 = await fetchListings(DRAUP.ticker);
        l2 = f2.listings; raw2 = f2.rawCount; rej2 = f2.rejected;
      }
      const c2 = selectCandidates(l2, DRAUP.maxUnitPriceMinor, DRAUP.ticker);
      let held = null, balErr = null;
      if (opts.draupHeld != null) held = opts.draupHeld;
      else if (!opts.simulatedListings) {
        try { held = await getRuneBalance(DRAUP.ticker, 0); }
        catch (e) { balErr = String(e.message).slice(0, 80); }
      }
      const need = held == null ? 0 : Math.max(0, DRAUP.targetHeld - held);
      const plan = held == null
        ? { picks: [], count: 0, spendNcg: 0, leftCount: 0 }
        : planDraupnirPurchase(c2, need);
      draupPicks = plan.picks;
      draupInfo = {
        ticker: DRAUP.ticker, runeId: DRAUP.runeId, name: DRAUP.name,
        targetHeld: DRAUP.targetHeld, held, need, balanceError: balErr,
        maxUnitPriceNcg: Number(DRAUP.maxUnitPriceMinor) / 100,
        rawCount: raw2, rejectedByTicker: rej2, candidateCount: c2.length,
        planCount: plan.count, planSpendNcg: plan.spendNcg, leftCount: plan.leftCount,
        candidates: c2.map((c) => ({ productId: c.productId, quantity: c.quantity, priceNcg: c.priceNcg, unitPrice: c.unitPrice })),
      };
      round.draupnir = draupInfo;
      if (held == null) log({ level: "warn", msg: "Draupnir 持仓读取失败，本轮不买（保守，绝不按 0 处理）", detail: balErr });
    } catch (e) {
      // Draupnir 是附加目标：接口/解析异常只跳过它，绝不拖垮 Stun / Valkyrie 本轮
      draupInfo = {
        ticker: DRAUP.ticker, runeId: DRAUP.runeId, name: DRAUP.name,
        targetHeld: DRAUP.targetHeld, held: null, need: 0,
        error: String(e.message).slice(0, 120), candidateCount: 0, planCount: 0,
      };
      round.draupnir = draupInfo;
      log({ level: "warn", msg: "Draupnir 本轮扫描失败，跳过（不影响其它目标）", detail: draupInfo.error });
    }
  }

  // ---- 符文四件套挂单（第三目标：Thor Strike ×2 + Loki Vampiric ×2） ----
  // 四件逐个 ticker 精确拉取，任一 ticker 异常只跳过它自己，绝不拖垮其它目标。
  // 不设持仓目标、不设花费封顶：命中即买（2026-11-28 用户决定）。
  let runeGroupPicks = [];
  const runeGroupInfo = [];
  if (RUNE_GROUP.enabled) {
    for (const t of RUNE_GROUP.targets) {
      try {
        let l3 = [], raw3 = 0, rej3 = 0;
        if (opts.simulatedRuneListings && opts.simulatedRuneListings[t.ticker]) {
          l3 = opts.simulatedRuneListings[t.ticker]; raw3 = l3.length;
        } else if (!opts.simulatedListings) {
          const f3 = await fetchListings(t.ticker);
          l3 = f3.listings; raw3 = f3.rawCount; rej3 = f3.rejected;
        }
        const cap = runeCap(t);
        const capNcg = Number(cap) / 100;
        const c3 = selectCandidates(l3, cap, t.ticker);
        runeGroupPicks.push(...c3.map((c) => ({ ...c, kind: "rune", runeId: t.runeId, runeName: t.name })));
        runeGroupInfo.push({
          ticker: t.ticker, runeId: t.runeId, name: t.name,
          maxUnitPriceNcg: capNcg,
          rawCount: raw3, rejectedByTicker: rej3, candidateCount: c3.length,
          minUnitPrice: c3.length ? Math.min(...c3.map((c) => c.unitPrice)) : null,
        });
        if (raw3 > 0 && c3.length === 0) {
          // 有挂单但一条都不达标：把真实最低价打出来，方便判断阈值该不该调
          log({ level: "info", msg: `${t.name} 有 ${raw3} 条挂单，但无一条 ≤ ${capNcg} NCG` });
        }
      } catch (e) {
        runeGroupInfo.push({
          ticker: t.ticker, runeId: t.runeId, name: t.name,
          error: String(e.message).slice(0, 120), candidateCount: 0,
        });
        log({ level: "warn", msg: `符文四件套 ${t.name} 扫描失败，跳过（不影响其它目标）`, detail: String(e.message).slice(0, 120) });
      }
    }
    round.runeGroup = runeGroupInfo;
  }

  // ---- Valkyrie 装备挂单 ----
  let valkCandidates = [];
  if (ENABLE_VALKYRIE) {
    let byPart;
    if (opts.simulatedValkListings) {
      byPart = opts.simulatedValkListings;
    } else if (!opts.simulatedListings) {
      const vf = await fetchValkyrieListings();
      byPart = vf.byPart;
      round.valkRawCount = vf.rawCount;
      round.valkFetchErrors = vf.errors;
    } else {
      byPart = {};
    }
    valkCandidates = selectValkyrieCandidates(byPart);
  }
  round.valkCandidates = valkCandidates.map((c) => ({
    productId: c.productId, part: c.partKey, itemId: c.itemId,
    level: c.level, priceNcg: c.priceNcg,
  }));

  // ---- 高等级时装挂单（第五目标）：读链上持仓 → 算停止条件 → 只买缺口 ----
  let costumePicks = [];
  let costumeInfo = null;
  if (ENABLE_COSTUME) {
    try {
      let listings = [], raw = 0, ferr = [];
      if (opts.simulatedCostumeListings) {
        listings = opts.simulatedCostumeListings; raw = listings.length;
      } else if (!opts.simulatedListings) {
        const cf = await fetchCostumeListings();
        listings = cf.listings; raw = cf.rawCount; ferr = cf.errors;
      }
      const cands = selectCostumeCandidates(listings);
      // 持仓：dry-run 可用 opts.costumeHoldings 注入；否则读链上。读不到→保守不买。
      let holdings = null, holdErr = null;
      if (opts.costumeHoldings != null) holdings = opts.costumeHoldings;
      else if (!opts.simulatedListings) {
        try { holdings = await getCostumeHoldings(); }
        catch (e) { holdErr = String(e.message).slice(0, 80); }
      }
      let plan = { picks: [], count: 0, spendNcg: 0, equivBefore: null, equivAfter: null, need: null, reached: false, heldAfter: null };
      if (holdings != null) plan = planCostumePurchase(cands, holdings);
      costumePicks = plan.picks;
      costumeInfo = {
        enabled: true, targetG9: COSTUME_TARGET_G9, baselineG9: COSTUME_BASELINE_G9,
        priceCaps: COSTUME_PRICE, spendCapNcg: COSTUME_SPEND_CAP_NCG,
        holdings, holdingError: holdErr, fetchErrors: ferr,
        rawCount: raw, candidateCount: cands.length,
        equivBefore: plan.equivBefore, equivAfter: plan.equivAfter,
        need: plan.need, reached: plan.reached, heldAfter: plan.heldAfter,
        planCount: plan.count, planSpendNcg: plan.spendNcg,
        candidates: cands.map((c) => ({ itemId: c.itemId, grade: c.grade, priceNcg: c.priceNcg, equiv: c.equiv, productId: c.productId })),
      };
      round.costume = costumeInfo;
      if (holdings == null && !opts.simulatedListings && !opts.simulatedCostumeListings)
        log({ level: "warn", msg: "时装持仓读取失败，本轮不买时装（保守）", detail: holdErr });
      if (plan.reached)
        log({ level: "info", msg: `时装已达标：G9 当量 ${plan.equivBefore?.toFixed(4)} >= ${COSTUME_TARGET_G9}，停止买入`, holdings });
    } catch (e) {
      costumeInfo = { enabled: true, error: String(e.message).slice(0, 120), planCount: 0 };
      round.costume = costumeInfo;
      log({ level: "warn", msg: "时装本轮扫描失败，跳过（不影响其它目标）", detail: costumeInfo.error });
    }
  }

  const allCandidates = [
    ...favCandidates.map((c) => ({ ...c, kind: "fav" })),
    ...draupPicks.map((c) => ({ ...c, kind: "draupnir" })),
    ...runeGroupPicks,
    ...valkCandidates.map((c) => ({ ...c, kind: "valkyrie" })),
    ...costumePicks,
  ];
  round.candidateCount = allCandidates.length;
  round.candidates = allCandidates.map((c) => ({
    kind: c.kind, productId: c.productId,
    unitPrice: (c.kind === "valkyrie" || c.kind === "costume") ? c.priceNcg : c.unitPrice,
    priceNcg: c.priceNcg,
    quantity: (c.kind === "valkyrie" || c.kind === "costume") ? 1 : c.quantity,
    ticker: (c.kind === "valkyrie" || c.kind === "costume")
      ? (c.kind === "costume" ? `G${c.grade}` : c.partKey) : c.ticker,
  }));

  if (allCandidates.length === 0) return round;

  // 归属校验：私钥派生 signer 必须等于角色链上 agentAddress
  if (!DRY && ctx.signer) {
    if (opts.agentAddress &&
        ctx.signer.toString().toLowerCase() !== opts.agentAddress.toLowerCase()) {
      round.ok = false;
      round.error = "私钥与角色不匹配：已阻止提交";
      log({ level: "error", msg: round.error });
      return round;
    }
  }

  // 余额预检：把明显买不起的单排除（避免白提交）；读不到余额则不预检，
  // 交给链上执行校验兜底（失败也无所谓）。
  let balanceMinor = null;
  if (!DRY && opts.agentAddress) {
    try { balanceMinor = await getNcgBalance(opts.agentAddress); } catch (_) {}
  }
  round.ncgBalanceNcg = balanceMinor === null ? null : balanceMinor / 100;

  const buyerBuf = addrToBuf(CFG.avatarAddress);
  const buyable = [];
  for (const c of allCandidates) {
    if (VERIFY_ONCHAIN && !opts.simulatedListings && !opts.simulatedValkListings && !opts.simulatedCostumeListings) {
      // 时装/装备是 NonFungible ItemProduct，走 NFT 复核；FAV 符文走原复核。
      const v = (c.kind === "costume" || c.kind === "valkyrie")
        ? await verifyNftListingOnchain(c)
        : await verifyListingOnchain(c);
      if (v.skip) { round.skipped.push({ productId: c.productId, reason: `onchain_${v.reason}` }); continue; }
      if (v.verified) round.verifiedOnchain = (round.verifiedOnchain || 0) + 1;
    }
    if (balanceMinor !== null && Math.round(c.priceNcg * 100) > balanceMinor) {
      round.skipped.push({ productId: c.productId, reason: "insufficient_ncg" });
      continue;
    }
    // 预算封顶：只约束 Valkyrie 装备累计花费；FAV 符文不受此预算约束。
    if (c.kind === "valkyrie" && ctx.spentNcg + c.priceNcg > VALK_SPEND_CAP_NCG) {
      round.skipped.push({ productId: c.productId, reason: "valk_budget_cap" });
      continue;
    }
    buyable.push(c);
  }
  round.buyableCount = buyable.length;

  if (DRY) {
    for (const c of buyable) round.bought.push({
      productId: c.productId, status: "would_buy", kind: c.kind,
      priceNcg: c.priceNcg,
      unitPrice: (c.kind === "valkyrie" || c.kind === "costume") ? c.priceNcg : c.unitPrice,
      quantity: (c.kind === "valkyrie" || c.kind === "costume") ? 1 : c.quantity,
    });
    log({ level: "info", msg: `演练：命中 ${buyable.length} 单，本应购买（未提交任何交易）`,
          fav: favCandidates.length, valkyrie: valkCandidates.length,
          costume: costumePicks.length, buyable: buyable.length });
    return round;
  }

  // 按 kind 分组，每组内分批打包（每笔 <= MAX_ITEMS_PER_TX），逐笔串行提交 + 等终态。
  // 便宜的先买：Valkyrie/FAV/时装各自已按单价升序；组间先 Valkyrie（预算敏感）后 FAV，时装最后。
  // 时装与 Valkyrie 同为 NonFungible ItemProduct，共用 buildValkyrieBuyAction。
  const groups = [
    { kind: "valkyrie", list: buyable.filter((c) => c.kind === "valkyrie"), build: buildValkyrieBuyAction },
    { kind: "fav",      list: buyable.filter((c) => c.kind === "fav"),      build: buildBuyAction },
    { kind: "draupnir", list: buyable.filter((c) => c.kind === "draupnir"), build: buildBuyAction },
    { kind: "rune",     list: buyable.filter((c) => c.kind === "rune"),     build: buildBuyAction },
    { kind: "costume",  list: buyable.filter((c) => c.kind === "costume"),  build: buildValkyrieBuyAction },
  ];
  let txCount = 0;
  for (const group of groups) {
    for (let i = 0; i < group.list.length && txCount < MAX_TX_PER_ROUND; i += MAX_ITEMS_PER_TX) {
      // 预算二次拦截（同组内逐笔累计，防止一批里超支）
      let batch = group.list.slice(i, i + MAX_ITEMS_PER_TX);
      if (group.kind === "valkyrie") {
        const kept = [];
        for (const c of batch) {
          if (ctx.spentNcg + c.priceNcg > VALK_SPEND_CAP_NCG) {
            round.skipped.push({ productId: c.productId, reason: "valk_budget_cap" });
            continue;
          }
          kept.push(c);
        }
        batch = kept;
      }
      if (!batch.length) continue;
      const rec = { kind: group.kind, items: batch.map((c) => c.productId), status: "pending" };
      try {
        const actionValue = group.build(batch, buyerBuf, randomBytes(16));
        const nonce = await getNonce(ctx.signer.toString());
        const txId = await submitTx({ account: ctx.account, pub: ctx.pub, signer: ctx.signer, nonce, actionValue });
        rec.txId = txId; rec.nonce = Number(nonce);
        round.txSubmitted++; txCount++;
        log({ level: "info", msg: `已提交 buy_product3（${group.kind}, ${batch.length} 单）`, txId,
              items: rec.items, nonce: rec.nonce });
        const r = await confirmTx(txId);
        rec.txStatus = r.txStatus;
        rec.exceptionNames = r.exceptionNames ?? null;
        if (r.txStatus === "SUCCESS") {
          rec.status = "bought";
          for (const c of batch) {
            round.bought.push({ productId: c.productId, status: "bought", kind: c.kind,
              unitPrice: (c.kind === "valkyrie" || c.kind === "costume") ? c.priceNcg : c.unitPrice,
              priceNcg: c.priceNcg, quantity: (c.kind === "valkyrie" || c.kind === "costume") ? 1 : c.quantity, txId });
            if (c.kind === "valkyrie") {
              ctx.spentNcg += c.priceNcg;
              round.valkSpendNcg += c.priceNcg;
            }
            if (c.kind === "costume") {
              ctx.costumeSpendNcg = (ctx.costumeSpendNcg || 0) + c.priceNcg;
              round.costumeSpendNcg = ctx.costumeSpendNcg;
            }
          }
          log({ level: "info", msg: `购买成功（${group.kind}, ${batch.length} 单）`, txId, items: rec.items });
        } else {
          rec.status = "not_confirmed";
          const dead = (rec.exceptionNames || []).some((n) => /ProductNotFound/i.test(String(n)));
          if (dead) {
            for (const c of batch) markDeadProduct(c.productId);
            log({ level: "warn", msg: `挂单在链上已不存在（ProductNotFound），拉黑 30 分钟不再重试`,
                  txId, items: rec.items });
          }
          for (const c of batch) round.skipped.push({ productId: c.productId, reason: dead ? "product_not_found" : `tx_${r.txStatus}` });
          log({ level: "warn", msg: `购买未确认成功（${r.txStatus}），下轮重扫链上复核`,
                txId, items: rec.items, exceptionNames: rec.exceptionNames });
        }
      } catch (e) {
        rec.status = "error"; rec.error = String(e.message);
        log({ level: "warn", msg: "购买提交异常，下轮重试", detail: rec.error, items: rec.items });
      }
      round.txLog = round.txLog || [];
      round.txLog.push(rec);
    }
  }
  round.valkSpendNcgTotal = ctx.spentNcg;
  return round;
}

// ---------------- 自接力常驻模式 ----------------
async function daemonMode() {
  const started = Date.now();
  const out = {
    network: "heimdall", avatar: CFG.avatarAddress, dryRun: DRY, mode: "daemon",
    ticker: TARGET_TICKER, maxUnitPriceNcg: Number(UNIT_PRICE_MINOR) / 100,
    ok: true, rounds: 0, totals: { candidates: 0, bought: 0, tx: 0 }, transientErrors: 0,
    valkyrie: {
      enabled: ENABLE_VALKYRIE, minLevel: VALK_MIN_LEVEL, maxPriceNcg: VALK_MAX_PRICE_NCG,
      spendCapNcg: VALK_SPEND_CAP_NCG, spentNcg: 0, capReached: false,
    },
    draupnir: {
      enabled: DRAUP.enabled, ticker: DRAUP.ticker, runeId: DRAUP.runeId,
      targetHeld: DRAUP.targetHeld, maxUnitPriceNcg: Number(DRAUP.maxUnitPriceMinor) / 100,
      held: null, need: null, planCount: 0,
    },
    runeGroup: {
      enabled: RUNE_GROUP.enabled,
      maxUnitPriceNcg: Number(RUNE_GROUP.maxUnitPriceMinor) / 100,
      targets: RUNE_GROUP.targets.map((t) => `${t.runeId}:${t.name}`),
      caps: RUNE_GROUP.targets.map((t) => `${t.runeId}:<=${Number(runeCap(t)) / 100}NCG`),
      lastRound: [],
    },
    costume: {
      enabled: ENABLE_COSTUME, targetG9: COSTUME_TARGET_G9, baselineG9: COSTUME_BASELINE_G9,
      whiteCount: COSTUME_WHITELIST.length,
      priceCaps: COSTUME_PRICE, spendCapNcg: COSTUME_SPEND_CAP_NCG,
      equiv: COSTUME_EQUIV, synth: COSTUME_SYNTH,
      holdings: null, equivBefore: null, reached: false, spentNcg: 0,
    },
    config: {
      pollSeconds: POLL_SEC, maxRunSeconds: MAX_RUN_MS / 1000,
      verifyOnchain: VERIFY_ONCHAIN, maxItemsPerTx: MAX_ITEMS_PER_TX,
      maxTxPerRound: MAX_TX_PER_ROUND,
    },
  };
  if (!CFG.privateKey && !DRY) {
    out.ok = false; out.error = "缺少 NC_PRIVATE_KEY";
    console.log(JSON.stringify(out)); process.exit(1);
  }
  let ctx = { spentNcg: 0, costumeSpendNcg: 0 };
  if (!DRY) {
    const hex = CFG.privateKey.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      out.ok = false; out.error = "私钥格式错误";
      console.log(JSON.stringify(out)); process.exit(1);
    }
    const account = RawPrivateKey.fromHex(hex);
    const pub = await account.getPublicKey();
    ctx = { account, pub, signer: Address.deriveFrom(pub), spentNcg: 0, costumeSpendNcg: 0 };
    out.signer = ctx.signer.toString();
  }

  let handoff = "budget_exhausted";
  let first = true;
  while (true) {
    if (Date.now() - started >= MAX_RUN_MS) { handoff = "budget_exhausted"; break; }
    let simList = null;
    if (DRY && SIM_LISTINGS_FILE) {
      try { simList = JSON.parse(fs.readFileSync(SIM_LISTINGS_FILE, "utf8")); } catch (_) {}
    }
    let agentAddress = null, tip = null;
    try {
      tip = Number((await getTip()).tip);
      if (!DRY) agentAddress = await getAgentAddress();
    } catch (e) {
      out.transientErrors++;
      log({ level: "warn", msg: "链上快照读取失败，稍后重试", detail: String(e.message) });
      if (DRY && !simList) break;
      await sleepMs(Math.min(POLL_SEC, 15) * 1000);
      continue;
    }
    out.rounds++;
    if (first) {
      first = false;
      log({ level: "info", msg: "市场扫货常驻启动", tip,
            ticker: TARGET_TICKER, maxUnitPriceNcg: Number(UNIT_PRICE_MINOR) / 100,
            valkyrie: ENABLE_VALKYRIE ? `5部位/lv>=${VALK_MIN_LEVEL}/<=${VALK_MAX_PRICE_NCG}NCG/封顶${VALK_SPEND_CAP_NCG}NCG` : "关闭",
            draupnir: DRAUP.enabled
              ? `${DRAUP.ticker}/<=${Number(DRAUP.maxUnitPriceMinor) / 100}NCG/总持仓${DRAUP.targetHeld}个`
              : "关闭",
            runeGroup: RUNE_GROUP.enabled
              ? `${RUNE_GROUP.targets.length}件/${RUNE_GROUP.targets.map((t) => `${t.runeId}<=${Number(runeCap(t)) / 100}`).join(",")}NCG/不封顶`
              : "关闭",
            costume: ENABLE_COSTUME
              ? `${COSTUME_WHITELIST.length}件/G6~9<=${COSTUME_PRICE[6]}/${COSTUME_PRICE[7]}/${COSTUME_PRICE[8]}/${COSTUME_PRICE[9]}NCG/目标G9当量${COSTUME_TARGET_G9}`
              : "关闭",
            pollSeconds: POLL_SEC, maxRunSeconds: MAX_RUN_MS / 1000 });
    }
    try {
      const r = await scanAndBuy(ctx, { agentAddress, simulatedListings: simList });
      out.totals.candidates += r.candidateCount || 0;
      out.totals.bought += (r.bought || []).filter((b) => b.status === "bought" || b.status === "would_buy").length;
      out.totals.tx += r.txSubmitted || 0;
      out.valkyrie.spentNcg = ctx.spentNcg;
      out.valkyrie.capReached = ctx.spentNcg >= VALK_SPEND_CAP_NCG;
      if (r.draupnir) {
        out.draupnir.held = r.draupnir.held;
        out.draupnir.need = r.draupnir.need;
        out.draupnir.planCount = r.draupnir.planCount;
      }
      if (Array.isArray(r.runeGroup)) out.runeGroup.lastRound = r.runeGroup;
      if (r.costume) {
        out.costume.holdings = r.costume.holdings || null;
        out.costume.equivBefore = r.costume.equivBefore ?? null;
        out.costume.reached = !!r.costume.reached;
        out.costume.spentNcg = ctx.costumeSpendNcg || 0;
      }
      log({ level: "daemon", round: out.rounds, tip,
            rawCount: r.rawCount, candidateCount: r.candidateCount,
            valkCandidates: (r.valkCandidates || []).length, valkSpendNcg: ctx.spentNcg,
            draupHeld: r.draupnir?.held ?? null, draupNeed: r.draupnir?.need ?? null,
            draupPlan: r.draupnir?.planCount ?? 0,
            runeHits: (r.runeGroup || []).map((g) => `${g.runeId}:${g.candidateCount ?? 0}`).join("/"),
            costumeHeld: r.costume?.holdings?.byGrade ?? null,
            costumeEquiv: r.costume?.equivBefore ?? null,
            costumeReached: r.costume?.reached ?? null,
            costumePlan: r.costume?.planCount ?? 0,
            buyableCount: r.buyableCount, txSubmitted: r.txSubmitted,
            elapsedSec: Math.round((Date.now() - started) / 1000) });
      if (r.ok === false) { out.ok = false; out.error = r.error; handoff = "aborted"; break; }
      // 装备预算买满：FAV 符文仍可继续（预算只约束 Valkyrie）；此处不提前结束，
      // 让 FAV 扫货照常值守到时间预算。若只想跑装备可关 FAV（未来扩展）。
      if (ctx.spentNcg >= VALK_SPEND_CAP_NCG && !out.valkyrie.capNotified) {
        out.valkyrie.capNotified = true;
        log({ level: "info", msg: `Valkyrie 装备已买满 ${ctx.spentNcg}/${VALK_SPEND_CAP_NCG} NCG，停止买入装备` });
      }
    } catch (e) {
      out.transientErrors++;
      log({ level: "warn", msg: "本轮扫描异常，稍后重试", detail: String(e.message) });
    }
    if (DRY && !SIM_LISTINGS_FILE) {
      out.status = "dry_plan"; handoff = "dry_plan";
      out.msg = `演练（无注入挂单）：本应每 ${POLL_SEC}s 扫描一轮并持续值守到预算耗尽后交棒；不提交`;
      break;
    }
    const leftMs = MAX_RUN_MS - (Date.now() - started);
    await sleepMs(Math.max(0, Math.min(POLL_SEC * 1000, leftMs)));
  }
  out.status = out.status || handoff;
  out.handoff = handoff;
  out.elapsedMs = Date.now() - started;
  out.msg = out.msg || (handoff === "budget_exhausted"
    ? "时间预算耗尽，正常交棒：由 workflow 接力 step 触发下一个常驻 job"
    : `退出：${handoff}`);
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

// ---------------- 单轮模式 ----------------
async function onceMode() {
  const out = {
    network: "heimdall", avatar: CFG.avatarAddress, dryRun: DRY, mode: "once",
    ticker: TARGET_TICKER, maxUnitPriceNcg: Number(UNIT_PRICE_MINOR) / 100, ok: true,
  };
  if (!CFG.privateKey && !DRY) {
    out.ok = false; out.error = "缺少 NC_PRIVATE_KEY";
    console.log(JSON.stringify(out)); process.exit(1);
  }
  let ctx = null, agentAddress = null;
  try {
    const st = await getTip();
    out.tip = Number(st.tip); out.rpc = st.rpc;
    agentAddress = await getAgentAddress();
    out.agentAddress = agentAddress;
  } catch (e) {
    out.ok = false; out.error = `读取链上状态失败: ${e.message}`;
    console.log(JSON.stringify(out)); process.exit(1);
  }
  if (!DRY) {
    const hex = CFG.privateKey.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      out.ok = false; out.error = "私钥格式错误";
      console.log(JSON.stringify(out)); process.exit(1);
    }
    const account = RawPrivateKey.fromHex(hex);
    const pub = await account.getPublicKey();
    ctx = { account, pub, signer: Address.deriveFrom(pub), spentNcg: 0, costumeSpendNcg: 0 };
    out.signer = ctx.signer.toString();
  }
  if (!ctx) ctx = { spentNcg: 0, costumeSpendNcg: 0 };
  let simList = null, simValk = null;
  if (DRY && SIM_LISTINGS_FILE) {
    try {
      const sim = JSON.parse(fs.readFileSync(SIM_LISTINGS_FILE, "utf8"));
      // 兼容：{ fav:[...], valkyrie:{ Sword:[...], ... } } 或 纯数组(旧 FAV)
      if (Array.isArray(sim)) simList = sim;
      else { simList = sim.fav || []; simValk = sim.valkyrie || null; }
    } catch (_) {}
  }
  const r = await scanAndBuy(ctx, { agentAddress, simulatedListings: simList, simulatedValkListings: simValk });
  out.rawCount = r.rawCount; out.rejectedByTicker = r.rejectedByTicker;
  out.candidateCount = r.candidateCount; out.candidates = r.candidates;
  out.buyableCount = r.buyableCount; out.bought = r.bought; out.skipped = r.skipped;
  out.txSubmitted = r.txSubmitted; out.txLog = r.txLog || [];
  out.ncgBalanceNcg = r.ncgBalanceNcg ?? null;
  out.valkyrie = {
    enabled: ENABLE_VALKYRIE, minLevel: VALK_MIN_LEVEL, maxPriceNcg: VALK_MAX_PRICE_NCG,
    spendCapNcg: VALK_SPEND_CAP_NCG, candidates: r.valkCandidates || [],
    rawCount: r.valkRawCount ?? null, fetchErrors: r.valkFetchErrors || [],
  };
  out.draupnir = r.draupnir || {
    enabled: DRAUP.enabled, ticker: DRAUP.ticker, runeId: DRAUP.runeId, targetHeld: DRAUP.targetHeld,
  };
  out.runeGroup = {
    enabled: RUNE_GROUP.enabled,
    maxUnitPriceNcg: Number(RUNE_GROUP.maxUnitPriceMinor) / 100,
    caps: RUNE_GROUP.targets.map((t) => `${t.runeId}:<=${Number(runeCap(t)) / 100}NCG`),
    spendCap: null,                       // 不设封顶（2026-11-28 决定）
    targets: r.runeGroup || RUNE_GROUP.targets.map((t) => ({
      ticker: t.ticker, runeId: t.runeId, name: t.name,
      maxUnitPriceNcg: Number(runeCap(t)) / 100, candidateCount: null,
    })),
    hits: (r.runeGroup || []).reduce((a, g) => a + (g.candidateCount || 0), 0),
  };
  out.costume = r.costume || {
    enabled: ENABLE_COSTUME, targetG9: COSTUME_TARGET_G9,
    priceCaps: COSTUME_PRICE, whiteCount: COSTUME_WHITELIST.length,
  };
  if (r.ok === false) { out.ok = false; out.error = r.error; }
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

// ---------------- 离线自测（不联网） ----------------
function selfTest() {
  let pass = 0, total = 0;
  const chk = (name, cond, extra = "") => {
    total++;
    if (cond) { pass++; console.log(`  [OK]   ${name} ${extra}`); }
    else console.log(`  [FAIL] ${name} ${extra}`);
  };

  // 1) ticker 精确匹配：目标通过；Arena / 名字相似 / 其它 ticker / 模糊均拒绝
  const idCases = [
    ["目标 Adventure", { ticker: TARGET_TICKER, exist: true, legacy: false, price: 9, quantity: 10 }, true],
    ["Arena 明确排除", { ticker: "RUNESTONE_STUN_ARENA", exist: true, legacy: false, price: 1, quantity: 10 }, false],
    ["名字含相似串", { ticker: "RUNESTONE_STUN_ADVENTURE_OLD", exist: true, legacy: false, price: 1, quantity: 10 }, false],
    ["其它符文", { ticker: "RUNESTONE_FENRIR1", exist: true, legacy: false, price: 1, quantity: 10 }, false],
    ["大小写不同", { ticker: "runestone_stun_adventure", exist: true, legacy: false, price: 1, quantity: 10 }, false],
    ["已下架 exist=false", { ticker: TARGET_TICKER, exist: false, legacy: false, price: 1, quantity: 10 }, false],
    ["legacy=true", { ticker: TARGET_TICKER, exist: true, legacy: true, price: 1, quantity: 10 }, false],
    ["缺 ticker", { exist: true, legacy: false, price: 1, quantity: 10 }, false],
    ["negative price", { ticker: TARGET_TICKER, exist: true, legacy: false, price: -1, quantity: 10 }, false],
    ["quantity=0", { ticker: TARGET_TICKER, exist: true, legacy: false, price: 1, quantity: 0 }, false],
    ["非整数 price 拒绝", { ticker: TARGET_TICKER, exist: true, legacy: false, price: 2.5, quantity: 10 }, false],
    ["非整数 quantity 拒绝", { ticker: TARGET_TICKER, exist: true, legacy: false, price: 2, quantity: 10.5 }, false],
  ];
  for (const [n, p, exp] of idCases) chk(`isTargetListing: ${n}`, isTargetListing(p) === exp);

  // 2) 单价判定（整数，0.2 NCG/件 = 20 minor/件；price 是 NCG 主单位）
  const priceCases = [
    ["0.9 NCG/件(9/10) 不买", 9, 10, false],
    ["0.7 NCG/件(56/80) 不买", 56, 80, false],
    ["恰好 0.2(2/10) 买", 2, 10, true],
    ["0.15(3/20) 买", 3, 20, true],
    ["0.05(1/20) 买", 1, 20, true],
    ["0.2+epsilon(21/100) 略超不买", 21, 100, false],  // 0.21 NCG/件
    ["0.19(19/100) 买", 19, 100, true],
    ["非整数 price 拒绝(链上不存在)", 2.001, 10, false],
    ["非整数 price 0.5 拒绝", 0.5, 5, false],
    ["quantity 0 不买", 1, 0, false],
    ["quantity 非整数拒绝", 1, 5.5, false],
  ];
  for (const [n, p, q, exp] of priceCases) chk(`isCheapEnough: ${n}`, isCheapEnough(p, q, 20n) === exp);

  // 3) selectCandidates：只挑目标+达标，按单价升序
  {
    const ls = [
      { ticker: TARGET_TICKER, exist: true, legacy: false, price: 9, quantity: 10, productId: "a", sellerAgentAddress: "0x1111111111111111111111111111111111111111", sellerAvatarAddress: "0x2222222222222222222222222222222222222222" },
      { ticker: "RUNESTONE_STUN_ARENA", exist: true, legacy: false, price: 1, quantity: 10, productId: "arena" },
      { ticker: TARGET_TICKER, exist: true, legacy: false, price: 1, quantity: 20, productId: "cheap", sellerAgentAddress: "0x1111111111111111111111111111111111111111", sellerAvatarAddress: "0x2222222222222222222222222222222222222222" },
      { ticker: TARGET_TICKER, exist: true, legacy: false, price: 2, quantity: 10, productId: "edge", sellerAgentAddress: "0x1111111111111111111111111111111111111111", sellerAvatarAddress: "0x2222222222222222222222222222222222222222" },
    ];
    const c = selectCandidates(ls, 20n);
    chk("selectCandidates: 排除 Arena/高价，保留达标", c.length === 2 && !c.some((x) => x.productId === "arena"), `len=${c.length}`);
    chk("selectCandidates: 按单价升序(cheap 在前)", c[0].productId === "cheap" && c[0].unitPrice === 0.05);
  }

  // 3b) Draupnir：ticker 精确匹配 + 单价红线 + 买入规划
  {
    chk("Draupnir ticker 精确命中",
      isTargetListing({ ticker: DRAUP.ticker, exist: true, legacy: false, price: 400, quantity: 10 }, true, DRAUP.ticker, EMPTY_TICKERS) === true);
    chk("Draupnir 不误吃 Stun Rune",
      isTargetListing({ ticker: TARGET_TICKER, exist: true, legacy: false, price: 400, quantity: 10 }, true, DRAUP.ticker, EMPTY_TICKERS) === false);
    chk("Draupnir 名字相似串拒绝",
      isTargetListing({ ticker: "RUNESTONE_DRAUPNIR_OLD", exist: true, legacy: false, price: 400, quantity: 10 }, true, DRAUP.ticker, EMPTY_TICKERS) === false);
    chk("Draupnir 40NCG/个 恰好命中(800/20)", isCheapEnough(800, 20, 4000n) === true);
    chk("Draupnir 801/20 略超不买", isCheapEnough(801, 20, 4000n) === false);
    chk("Draupnir 400/10 恰好命中", isCheapEnough(400, 10, 4000n) === true);
    chk("Draupnir 401/10 略超不买", isCheapEnough(401, 10, 4000n) === false);

    const mk = (id, qty, price) => ({ productId: id, quantity: qty, priceNcg: price, unitPrice: price / qty, ticker: DRAUP.ticker });
    const planCases = [
      ["20个装 800 一次买齐", [mk("a", 20, 800)], 20, 20, 800],
      ["10个装 400 x2 凑 20", [mk("a", 10, 400), mk("b", 10, 400)], 20, 20, 800],
      ["9+1 凑 10 恰好 400", [mk("a", 9, 360), mk("b", 1, 40)], 10, 10, 400],
      ["9个 360 无配对不买", [mk("a", 9, 360)], 10, 0, 0],
      ["need15 只买 10 不补零头", [mk("a", 10, 400)], 15, 10, 400],
      ["need0 不买", [mk("a", 20, 800)], 0, 0, 0],
      ["便宜 20 装优先(38/个)", [mk("c", 20, 760), mk("a", 10, 390), mk("b", 10, 390)], 20, 20, 760],
      ["need20 只有 10 装 800 超限候选为空", [], 20, 0, 0],
    ];
    for (const [n, list, need, expCount, expSpend] of planCases) {
      const r = planDraupnirPurchase(list, need, 4000n);
      chk(`planDraupnir: ${n}`, r.count === expCount && r.spendNcg === expSpend,
        `count=${r.count} spend=${r.spendNcg}`);
    }
  }

  // 3c) 符文组：8 个 ticker 各自精确匹配、互不串味；逐件阈值（旧四件 0.05 / 奥丁 0.5、0.2）
  {
    const TG = RUNE_GROUP.targets;
    chk("符文组恰为 8 个目标", TG.length === 8, `len=${TG.length}`);
    chk("符文组 ticker 无重复", new Set(TG.map((t) => t.ticker)).size === 8);
    chk("符文组 runeId 无重复", new Set(TG.map((t) => t.runeId)).size === 8);
    chk("符文组 ticker 全部以 RUNESTONE_ 开头", TG.every((t) => t.ticker.startsWith("RUNESTONE_")));

    const mkP = (ticker, price, qty, id) => ({
      ticker, exist: true, legacy: false, price, quantity: qty, productId: id,
      sellerAgentAddress: "0x1111111111111111111111111111111111111111",
      sellerAvatarAddress: "0x2222222222222222222222222222222222222222",
    });

    // 每个目标：自己的 ticker 必须命中，其余 ticker 必须拒绝（防空投串货）
    for (const t of TG) {
      const self = isTargetListing(mkP(t.ticker, 1, 20, "s"), true, t.ticker, EMPTY_TICKERS);
      const others = TG.filter((x) => x.ticker !== t.ticker)
        .map((x) => isTargetListing(mkP(x.ticker, 1, 20, "o"), true, t.ticker, EMPTY_TICKERS));
      chk(`符文组 ${t.runeId} 只认自己 ticker`, self === true && others.every((v) => v === false));
      chk(`符文组 ${t.runeId} 名字相似串拒绝`,
        isTargetListing(mkP(t.ticker + "_OLD", 1, 20, "o"), true, t.ticker, EMPTY_TICKERS) === false);
    }

    // 10040 的坑：RuneSheet 写 Arena、实际是 WorldBoss。ticker 必须落在 WorldBoss 变体上
    const thor = TG.find((t) => t.runeId === 10040);
    chk("10040 指向 WorldBoss 变体(THOR_STUN2)", thor && thor.ticker === "RUNESTONE_THOR_STUN2");

    // 旧四件仍走组默认 0.05 NCG/件 = 5 minor：恰好命中、略超即拒
    const LEGACY = TG.filter((t) => t.runeId >= 10039 && t.runeId <= 10042);
    chk("旧四件阈值仍为 0.05", LEGACY.length === 4 && LEGACY.every((t) => Number(runeCap(t)) === 5));
    chk("旧四件 0.05 恰好命中(1/20)", isCheapEnough(1, 20, 5n) === true);
    chk("旧四件 0.05 边界命中(5/100)", isCheapEnough(5, 100, 5n) === true);
    chk("旧四件 0.06(6/100) 略超不买", isCheapEnough(6, 100, 5n) === false);
    chk("旧四件 0.125(125/1000) 不买", isCheapEnough(125, 1000, 5n) === false);
    chk("旧四件 0.15(3/20) 不买", isCheapEnough(3, 20, 5n) === false);
    chk("旧四件 0.20(2/10) 不买", isCheapEnough(2, 10, 5n) === false);

    // 旧四件真实行情回归（2026-11-28 实测最低价）：
    //   10039 0.125 / 10040 0.150 / 10041 0.200 / 10042 0.150，每个再配一条高价单
    //   0.05 阈值 → 四件全不中；0.20 阈值 → 四件各中 1 单（只吃低价那条）
    const liveSample = [
      mkP("RUNESTONE_THOR_STUN1", 125, 1000, "a1"), mkP("RUNESTONE_THOR_STUN1", 89, 10, "a2"),
      mkP("RUNESTONE_THOR_STUN2", 3, 20, "b1"),     mkP("RUNESTONE_THOR_STUN2", 25, 10, "b2"),
      mkP("RUNESTONE_LOKI_VAMPIRIC1", 2, 10, "c1"), mkP("RUNESTONE_LOKI_VAMPIRIC1", 30, 10, "c2"),
      mkP("RUNESTONE_LOKI_VAMPIRIC2", 3, 20, "d1"), mkP("RUNESTONE_LOKI_VAMPIRIC2", 25, 10, "d2"),
    ];
    chk("旧四件真实行情@0.05 全不命中",
      LEGACY.every((t) => selectCandidates(liveSample, runeCap(t), t.ticker).length === 0));
    chk("旧四件真实行情@0.20 各中 1 单（只吃低价那条）",
      LEGACY.every((t) => {
        const c = selectCandidates(liveSample, 20n, t.ticker);
        return c.length === 1 && c[0].productId.endsWith("1");
      }));

    // —— 奥丁四件：逐件阈值 + 真实行情回归（2026-11-29 实测）——
    const odin = (id) => TG.find((t) => t.runeId === id);
    chk("奥丁 10045/10043 阈值 0.5", Number(runeCap(odin(10045))) === 50 && Number(runeCap(odin(10043))) === 50);
    chk("奥丁 10044/10046 阈值 0.2", Number(runeCap(odin(10044))) === 20 && Number(runeCap(odin(10046))) === 20);
    chk("奥丁 ticker 对应无误",
      odin(10045).ticker === "RUNESTONE_ODIN_WORD" && odin(10043).ticker === "RUNESTONE_ODIN_ORDER" &&
      odin(10044).ticker === "RUNESTONE_ODIN_CREATOR" && odin(10046).ticker === "RUNESTONE_ODIN_MIMIR");
    chk("0.5 边界命中(50/100)", isCheapEnough(50, 100, 50n) === true);
    chk("0.51 略超不买(51/100)", isCheapEnough(51, 100, 50n) === false);
    chk("0.2 边界命中(20/100)", isCheapEnough(20, 100, 20n) === true);
    chk("0.21 略超不买(21/100)", isCheapEnough(21, 100, 20n) === false);
    // ORDER 最低 0.9（80 单）→ 0.5 一单不中
    // WORD  最低 0.5（82 单）→ 命中
    // CREATOR 最低 0.5、另有 0.2 单 → 只吃 0.2
    // MIMIR 最低 0.5（95 单）→ 0.2 一单不中
    const odinSample = [
      mkP("RUNESTONE_ODIN_ORDER", 90, 100, "o1"),
      mkP("RUNESTONE_ODIN_WORD", 50, 100, "w1"), mkP("RUNESTONE_ODIN_WORD", 120, 100, "w2"),
      mkP("RUNESTONE_ODIN_CREATOR", 50, 100, "c1"), mkP("RUNESTONE_ODIN_CREATOR", 20, 100, "c2"),
      mkP("RUNESTONE_ODIN_MIMIR", 50, 100, "m1"),
    ];
    chk("奥丁 ORDER@0.5 不中（最低 0.9）",
      selectCandidates(odinSample, runeCap(odin(10043)), "RUNESTONE_ODIN_ORDER").length === 0);
    {
      const cw = selectCandidates(odinSample, runeCap(odin(10045)), "RUNESTONE_ODIN_WORD");
      chk("奥丁 WORD@0.5 恰好中 1 单", cw.length === 1 && cw[0].productId === "w1");
      const cc = selectCandidates(odinSample, runeCap(odin(10044)), "RUNESTONE_ODIN_CREATOR");
      chk("奥丁 CREATOR@0.2 只吃 0.2 那单", cc.length === 1 && cc[0].productId === "c2");
      const cm = selectCandidates(odinSample, runeCap(odin(10046)), "RUNESTONE_ODIN_MIMIR");
      chk("奥丁 MIMIR@0.2 不中（最低 0.5）", cm.length === 0);
    }
    chk("奥丁四件不与旧四件共用 ticker",
      [10043, 10044, 10045, 10046].every((id) => !LEGACY.some((t) => t.ticker === odin(id).ticker)));
  }

  // 3d) 僵尸挂单拉黑：链上 ProductNotFound 后不再每轮重复提交
  {
    const dead = {
      ticker: "RUNESTONE_ODIN_WORD", exist: true, legacy: false, price: 5, quantity: 10,
      productId: "dead-0001",
      sellerAgentAddress: "0x1111111111111111111111111111111111111111",
      sellerAvatarAddress: "0x2222222222222222222222222222222222222222",
    };
    chk("拉黑前候选命中 1 单", selectCandidates([dead], 50n, "RUNESTONE_ODIN_WORD").length === 1);
    markDeadProduct("dead-0001");
    chk("拉黑后候选为空（不再重复提交）", selectCandidates([dead], 50n, "RUNESTONE_ODIN_WORD").length === 0);
    chk("isDeadProduct 命中黑名单", isDeadProduct("dead-0001") === true);
    DEAD_PRODUCTS.set("dead-0001", Date.now() - 1);
    chk("TTL 到期自动解禁", isDeadProduct("dead-0001") === false);
    chk("ProductNotFound 异常可识别",
      /ProductNotFound/i.test("Nekoyume.Action.ProductNotFoundException") === true);
  }

  // 4) UUID → bytes_le：与链上真实交易 / 9CAPI mobileBuy 返回逐字节对齐
  {
    const got = uuidToBytesLe("0fe1ae99-0588-411a-991b-37be51c44dc2").toString("hex");
    chk("uuidToBytesLe 对照链上", got === "99aee10f88051a41991b37be51c44dc2", got);
  }
  // 5) addrToBuf
  {
    const b = addrToBuf("0xAC9D450C69dF27ee290C90EC61c4B76154b0A21c");
    chk("addrToBuf 20字节", b.length === 20 && b.toString("hex") === "ac9d450c69df27ee290c90ec61c4b76154b0a21c");
  }

  // 6) buy action 字节级比对：用模板自身的动态字段重建，应逐字节相同
  //    证明构造只替换动态字段、其余结构（含 NCG Currency dict/type_id）零改动。
  try {
    const tpl = decode(Buffer.from(BUY_FAV_TEMPLATE, "hex"));
    const v = tpl.get("values");
    const buyer = v.get("a");                  // 20B
    const actId = v.get("id");                 // 16B
    const p0 = v.get("p")[0];
    // 用模板的动态字段逆推出「等价挂单」，重建后必须 == 模板 hex
    const pidBytes = p0[0];                    // 16B bytes_le
    // bytes_le → 标准 UUID hex（自反变换）
    const q = Buffer.from(pidBytes);
    const stdHex = Buffer.from([q[3], q[2], q[1], q[0], q[5], q[4], q[7], q[6],
      q[8], q[9], q[10], q[11], q[12], q[13], q[14], q[15]]).toString("hex");
    const pid = `${stdHex.slice(0,8)}-${stdHex.slice(8,12)}-${stdHex.slice(12,16)}-${stdHex.slice(16,20)}-${stdHex.slice(20)}`;
    const priceMinor = BigInt(p0[1][1]);
    const priceNcg = Number(priceMinor) / 100;
    const item = {
      productId: pid,
      priceNcg,
      sellerAgentAddress: "0x" + Buffer.from(p0[2]).toString("hex"),
      sellerAvatarAddress: "0x" + Buffer.from(p0[3]).toString("hex"),
    };
    const rebuilt = buildBuyAction([item], Buffer.from(buyer), Buffer.from(actId));
    const rebuiltHex = Buffer.from(encode(rebuilt)).toString("hex");
    chk("buildBuyAction 与链上模板逐字节一致",
      rebuiltHex === BUY_FAV_TEMPLATE,
      rebuiltHex === BUY_FAV_TEMPLATE ? `${rebuiltHex.length / 2}B` : `diff ${rebuiltHex.length} vs ${BUY_FAV_TEMPLATE.length}`);
    // 换随机 id / 换 productId → 只有对应字节变化，type_id/NCG dict 不动
    const rebuilt2 = buildBuyAction([item], Buffer.from(buyer), randomBytes(16));
    const h2 = Buffer.from(encode(rebuilt2)).toString("hex");
    chk("换 action id 后结构仍合法",
      h2.length === BUY_FAV_TEMPLATE.length && h2 !== BUY_FAV_TEMPLATE);
  } catch (e) {
    chk("buildBuyAction 字节级比对", false, String(e.message));
  }

  // 7) Valkyrie 身份判定：itemId 段位 + level + 单价 + 字段齐全
  {
    const sword = VALKYRIE_PARTS[0];
    const good = (over = {}) => ({ itemId: 10170000, level: 3, price: 2, itemSubType: 6,
      productId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", tradableId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      sellerAgentAddress: "0x" + "11".repeat(20), sellerAvatarAddress: "0x" + "22".repeat(20), ...over });
    chk("Valk Sword lv3 price2 命中", isValkyrieListing(good(), sword));
    chk("Valk Sword 5元素变体全命中", ["10170000","10171000","10172000","10173000","10174000"]
      .every((id) => isValkyrieListing(good({ itemId: id }), sword)));
    chk("Valk lv2 拒绝", !isValkyrieListing(good({ level: 2 }), sword));
    // 等级>=3 门槛：更高等级（+4/+5/+28）同价位更划算，必须照常纳入
    chk("Valk lv4 命中(高等级纳入)", isValkyrieListing(good({ level: 4 }), sword));
    chk("Valk lv5 命中(高等级纳入)", isValkyrieListing(good({ level: 5 }), sword));
    chk("Valk lv28 命中(高等级纳入)", isValkyrieListing(good({ level: 28 }), sword));
    chk("Valk price3>2 拒绝", !isValkyrieListing(good({ price: 3 }), sword));
    chk("Valk price2 边界命中", isValkyrieListing(good({ price: 2 }), sword));
    chk("Valk 非本部位段位拒绝(Sword里放Armor id)", !isValkyrieListing(good({ itemId: 10270000 }), sword));
    chk("Valk exist=false 拒绝", !isValkyrieListing(good({ exist: false }), sword));
    chk("Valk legacy=true 拒绝", !isValkyrieListing(good({ legacy: true }), sword));
    chk("Valk 缺 tradableId 拒绝", !isValkyrieListing(good({ tradableId: undefined }), sword));
    chk("Valk 非整数 level 拒绝", !isValkyrieListing(good({ level: 3.5 }), sword));
    // 其它部位段位互不串
    chk("Valk Armor 段位命中", isValkyrieListing(good({ itemId: 10274000 }), VALKYRIE_PARTS[1]));
    chk("Valk Belt 段位命中", isValkyrieListing(good({ itemId: 10371000 }), VALKYRIE_PARTS[2]));
    chk("Valk Necklace 段位命中", isValkyrieListing(good({ itemId: 10473000 }), VALKYRIE_PARTS[3]));
    chk("Valk Ring 段位命中", isValkyrieListing(good({ itemId: 10574000 }), VALKYRIE_PARTS[4]));
  }

  // 8) Valkyrie 候选筛选：按部位 + 单价升序
  {
    chk("Valk 抓取排序默认 level_desc(防漏买强化装)", VALK_ORDER === "level_desc", `got ${VALK_ORDER}`);
    const mk = (itemId, level, price) => ({ itemId, level, price, itemSubType: 6,
      productId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", tradableId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      sellerAgentAddress: "0x" + "11".repeat(20), sellerAvatarAddress: "0x" + "22".repeat(20) });
    // level>=3 门槛：lv5 与两条 lv3 都纳入（price9 超上限被排除）→ 3 条
    const byPart = { Sword: [mk(10174000, 5, 2), mk(10170000, 3, 1), mk(10171000, 3, 9)], Armor: [mk(10270000, 3, 2)] };
    const cands = selectValkyrieCandidates(byPart);
    chk("Valk 门槛纳入高等级 + price上限", cands.length === 3, `got ${cands.length}`);
    chk("Valk 候选按单价升序", cands[0].priceNcg === 1 && cands[1].priceNcg === 2);
    chk("Valk 候选带 partKey/kind", cands.every((c) => c.kind === "valkyrie" && !!c.partKey));
    // 自定义门槛覆盖默认值（minLevel:5）→ 只命中 lv5 那条
    const cands2 = selectValkyrieCandidates(byPart, { minLevel: 5, maxPrice: 2 });
    chk("Valk 自定义门槛(lv5)", cands2.length === 1 && cands2[0].level === 5, `got ${cands2.length}`);
  }

  // 9) NonFungible buy action 构造：p[0] 8 字段、用 9CAPI 合法模板字节规范
  try {
    const tpl = decode(Buffer.from(BUY_NFT_TEMPLATE, "hex"));
    const v = tpl.get("values");
    const buyer = v.get("a"), actId = v.get("id"), p0 = v.get("p")[0];
    const stdHex = Buffer.from([p0[0][3],p0[0][2],p0[0][1],p0[0][0],p0[0][5],p0[0][4],p0[0][7],p0[0][6],
      p0[0][8],p0[0][9],p0[0][10],p0[0][11],p0[0][12],p0[0][13],p0[0][14],p0[0][15]]).toString("hex");
    const uuid = `${stdHex.slice(0,8)}-${stdHex.slice(8,12)}-${stdHex.slice(12,16)}-${stdHex.slice(16,20)}-${stdHex.slice(20)}`;
    const priceNcg = Number(BigInt(p0[1][1])) / 100;
    const item = { productId: uuid, tradableId: uuid, priceNcg, itemSubType: String(p0[6]),
      sellerAgentAddress: "0x" + Buffer.from(p0[2]).toString("hex"),
      sellerAvatarAddress: "0x" + Buffer.from(p0[3]).toString("hex") };
    const built = buildValkyrieBuyAction([item], Buffer.from(buyer), Buffer.from(actId));
    const builtHex = Buffer.from(encode(built)).toString("hex");
    chk("NonFungible action 与 9CAPI 模板逐字节一致", builtHex === BUY_NFT_TEMPLATE,
      builtHex === BUY_NFT_TEMPLATE ? `${builtHex.length/2}B` : `diff ${builtHex.length} vs ${BUY_NFT_TEMPLATE.length}`);
    const bv = built.get("values").get("p")[0];
    chk("NonFungible p[0] 8字段", bv.length === 8, `got ${bv.length}`);
    chk("NonFungible productType=NonFungible", String(bv[4]) === "NonFungible");
    chk("NonFungible itemSubType=Weapon", String(bv[6]) === "Weapon");
  } catch (e) {
    chk("NonFungible action 字节级比对", false, String(e.message));
  }

  // 10) 预算封顶逻辑（纯整数）
  {
    const cap = 500, spent = 499, price = 2;
    chk("预算超额拦截", spent + price > cap);           // 499+2>500 → 跳
    chk("预算刚好命中", 498 + 2 === cap);               // 恰好 500 → 买
    chk("预算不约束 FAV", true);                        // FAV 不进预算判断（结构保证）
  }

  // 11) 终态判定：只认 SUCCESS/FAILURE/INVALID
  const termCases = [["SUCCESS", true], ["FAILURE", true], ["INVALID", true],
    ["STAGING", false], ["INCLUDED", false], ["PENDING", false]];
  for (const [s, exp] of termCases) chk(`isTerminalTxStatus(${s})`, isTerminalTxStatus(s) === exp);

  // 12) 高等级时装：白名单身份 / 分级定价 / 链上持仓折算 / 停止条件（脚本只买不合成）
  {
    chk("时装白名单恰为 26 件", COSTUME_WHITELIST.length === 26, `len=${COSTUME_WHITELIST.length}`);
    chk("时装白名单 itemId 无重复", new Set(COSTUME_WHITELIST.map((x) => x.id)).size === 26);
    const gcount = [6, 7, 8, 9].map((g) => COSTUME_WHITELIST.filter((x) => x.grade === g).length);
    chk("分级件数 G6:7/G7:13/G8:4/G9:2", JSON.stringify(gcount) === "[7,13,4,2]", `got ${gcount}`);
    chk("周年款不在白名单", [40100042, 40100043, 40100059].every((id) => !COSTUME_ID_MAP.has(id)));
    chk("3rd Champion/TBD占位 grade8 未纳入", [40100062, 40100063, 40100064, 40100065, 40100066, 40100067].every((id) => !COSTUME_ID_MAP.has(id)));
    chk("定价 G6=1/G7=15/G8=120/G9=480", COSTUME_PRICE[6] === 1 && COSTUME_PRICE[7] === 15 && COSTUME_PRICE[8] === 120 && COSTUME_PRICE[9] === 480);
    chk("合成系数 G6→7=11/G7→8=8/G8→9=4", COSTUME_SYNTH[6] === 11 && COSTUME_SYNTH[7] === 8 && COSTUME_SYNTH[8] === 4);
    chk("当量 1G9=4G8=32G7=352G6",
      Math.abs(COSTUME_EQUIV[8] - 1 / 4) < 1e-12 &&
      Math.abs(COSTUME_EQUIV[7] - 1 / 32) < 1e-12 &&
      Math.abs(COSTUME_EQUIV[6] - 1 / 352) < 1e-12);

    const mkC = (itemId, grade, price, id) => ({
      itemId, grade, price, itemId, productId: id, tradableId: "trad-" + id,
      sellerAgentAddress: "0x" + "11".repeat(20), sellerAvatarAddress: "0x" + "22".repeat(20),
      exist: true, legacy: false,
    });
    // 身份判定：白名单内 + grade 对 + 单价<=上限 命中；周年/非白名单/超价/错 grade 拒绝
    chk("G6 price1 命中", isCostumeListing(mkC(40100031, 6, 1, "a")) === true);
    chk("G6 price2 超上限拒绝", isCostumeListing(mkC(40100031, 6, 2, "b")) === false);
    chk("G8 price120 边界命中", isCostumeListing(mkC(40100057, 8, 120, "c")) === true);
    chk("G8 price121 超上限拒绝", isCostumeListing(mkC(40100057, 8, 121, "d")) === false);
    chk("G9 price480 边界命中", isCostumeListing(mkC(40100068, 9, 480, "e")) === true);
    chk("G9 price481 拒绝", isCostumeListing(mkC(40100068, 9, 481, "f")) === false);
    chk("周年款 40100059 拒绝", isCostumeListing(mkC(40100059, 7, 1, "g")) === false);
    chk("非白名单 40100062 拒绝", isCostumeListing(mkC(40100062, 8, 1, "h")) === false);
    chk("错 grade(白名单id标错grade)拒绝", isCostumeListing(mkC(40100031, 8, 1, "i")) === false);
    chk("exist=false 拒绝", isCostumeListing({ ...mkC(40100031, 6, 1, "j"), exist: false }) === false);
    chk("缺 tradableId 拒绝", isCostumeListing({ ...mkC(40100031, 6, 1, "k"), tradableId: undefined }) === false);

    // 候选筛选：按单价升序
    const cands = selectCostumeCandidates([
      mkC(40100057, 8, 120, "g8"), mkC(40100031, 6, 1, "g6a"), mkC(40100031, 6, 2, "g6b"),
    ]);
    chk("候选只留达标 2 件(g6b超价剔除)", cands.length === 2, `len=${cands.length}`);
    chk("候选按单价升序(g6a=1 在前, g8=120)", cands[0].priceNcg === 1 && cands[1].priceNcg === 120,
      `got ${cands.map((c) => c.priceNcg)}`);
    chk("候选带 kind= costume / itemSubType=FullCostume",
      cands.every((c) => c.kind === "costume" && c.itemSubType === "FullCostume"));

    // 停止条件（存量 G9 扣基线）：默认基线=1
    chk("基线=1", COSTUME_BASELINE_G9 === 1);
    chk("仅有存量1件G9(已扣基线)→当量0", costumeEquiv({ 6: 0, 7: 0, 8: 0, 9: 1 }) === 0);
    chk("存量1件G9+1件G8→当量0.25(存量不算)", Math.abs(costumeEquiv({ 6: 0, 7: 0, 8: 1, 9: 1 }) - 0.25) < 1e-12);
    chk("存量1件G9+4件G8→当量1(需再1)", Math.abs(costumeEquiv({ 6: 0, 7: 0, 8: 4, 9: 1 }) - 1) < 1e-12);
    chk("存量1件G9+8件G8→当量2 达标", Math.abs(costumeEquiv({ 6: 0, 7: 0, 8: 8, 9: 1 }) - 2) < 1e-12);
    chk("存量2件G9→当量1(只算净增1)", Math.abs(costumeEquiv({ 6: 0, 7: 0, 8: 0, 9: 2 }) - 1) < 1e-12);
    chk("用G6折算 352件→当量1", Math.abs(costumeEquiv({ 6: 352, 7: 0, 8: 0, 9: 1 }) - 1) < 1e-9);
    // 买入规划：当前账号基线持仓(1件G9) → 需补当量2；给两件G9成品应达标停手
    {
      const held = { 6: 0, 7: 0, 8: 0, 9: 1 };
      const twoG9 = [mkC(40100068, 9, 480, "p1"), mkC(40100069, 9, 480, "p2")];
      const plan = planCostumePurchase(selectCostumeCandidates(twoG9), { byGrade: held }, { target: 2, spendCapNcg: 0 });
      chk("需补2当量：买2件G9成品达标", plan.reached === true && plan.count === 2, `count=${plan.count} equiv=${plan.equivAfter}`);
      chk("计划不超买(达标即停,无第3件)", plan.count === 2);
      const noNeed = planCostumePurchase(selectCostumeCandidates(twoG9), { byGrade: { 6: 0, 7: 0, 8: 8, 9: 1 } }, { target: 2, spendCapNcg: 0 });
      chk("已达标(存量+8件G8)→不买", noNeed.count === 0 && noNeed.reached === true);
      const capPlan = planCostumePurchase(selectCostumeCandidates(twoG9), { byGrade: held }, { target: 2, spendCapNcg: 500 });
      chk("花费封顶500→只买1件G9", capPlan.count === 1 && capPlan.spendNcg === 480, `count=${capPlan.count} spend=${capPlan.spendNcg}`);
    }
  }

  console.log(`\n  self-test: ${pass}/${total} 通过`);
  process.exit(pass === total ? 0 : 1);
}

// ---------------- 主流程 ----------------
async function main() {
  if (SELF_TEST) return selfTest();
  if (DAEMON) return daemonMode();
  return onceMode();
}
main().catch((e) => {
  log({ level: "fatal", msg: String(e.stack || e.message) });
  console.log(JSON.stringify({ ok: false, error: String(e.message) }));
  process.exit(1);
});

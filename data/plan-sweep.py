#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Sweep 备料规划（幂等）：读链上快照，算「补齐全部未完成食物收藏」的材料缺口，
用整数规划求最省 AP 的关卡场次，输出 sweep 队列供 sweep-materials.mjs 执行。

输入： data/snapshot.json （_snapshot.mjs 生成）
       data/ConsumableItemRecipeSheet.csv / CollectionSheet-chain-latest.csv / StageSheet.csv
输出： data/sweep_queue.json    —— [{stage, stones, ap, runs, gapMat}]
       data/sweep_plan.json     —— 元信息

幂等：gap = 补齐全部收藏所需的材料 − 链上当前材料库存。已到账食物会先扣除
（need_food − foods），所以 sweep 后再规划缺口会自然缩小，不会重复刷。
"""
import csv, json, os, sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
COEF = 0.8          # 质押 8 折
AP_PER_STONE = 120  # 每瓶药水恢复满 120 AP
MAX_STONES_PER_TX = 100  # 单笔 apStoneCount 上限
RUNS_PER_STONE = int(AP_PER_STONE / 5 * COEF)  # 每瓶可刷场数（cost_ap=5 → 4 AP → 30 场）


def load(p):
    with open(p, encoding="utf-8-sig") as f:
        return json.load(f)


def main():
    snap = load(os.path.join(HERE, "snapshot.json"))
    inv = {int(k): v for k, v in snap["materials"].items()}
    foods = {int(k): v for k, v in snap["foods"].items()}
    active = set(snap["activeCollections"])

    # 配方
    rec = {}
    with open(os.path.join(HERE, "ConsumableItemRecipeSheet.csv"), encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            mats = {}
            for i in range(1, 5):
                mi = r.get(f"material_item_id_{i}", "").strip()
                mc = r.get(f"material_item_count_{i}", "").strip()
                if mi and mc:
                    mats[int(mi)] = int(mc)
            rec[int(r["result_consumable_item_id"])] = {"recipe": int(r["id"]), "mats": mats}

    # 未完成食物收藏
    rows = {}
    with open(os.path.join(HERE, "CollectionSheet-chain-latest.csv"), encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            try:
                cid = int(r["id"])
            except (ValueError, TypeError):
                continue
            reqs = []
            for i in range(1, 7):
                iid = r.get(f"item_id{i}", "").strip()
                cnt = r.get(f"count{i}", "").strip()
                if iid and cnt:
                    try:
                        ii, cc = int(iid), int(cnt)
                    except ValueError:
                        continue
                    if ii in rec and cc > 0:
                        reqs.append((ii, cc))
            if reqs and cid not in active:
                rows[cid] = reqs

    # 全部补齐需要的食物 → 扣除已有库存 → 材料需求 → 净缺口
    need_food = defaultdict(int)
    for cid, reqs in rows.items():
        for iid, cnt in reqs:
            need_food[iid] += cnt
    to_craft = {iid: max(0, need - foods.get(iid, 0)) for iid, need in need_food.items()}
    need_mat = defaultdict(int)
    for iid, cnt in to_craft.items():
        for m, c in rec[iid]["mats"].items():
            need_mat[m] += cnt * c
    gap = {m: max(0, need_mat[m] - inv.get(m, 0)) for m in need_mat}
    gap = {m: g for m, g in gap.items() if g > 0}

    # 材料 -> 关卡掉落期望（考虑 ratio/min/max）
    stage_drop = defaultdict(dict)
    stage_ap = {}
    with open(os.path.join(HERE, "StageSheet.csv"), encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            st = int(r["id"])
            stage_ap[st] = int(r.get("cost_ap", 0) or 0)
            for i in range(1, 11):
                it = r.get(f"item{i}", "").strip()
                if not it or int(it) not in gap:
                    continue
                ratio = float(r.get(f"item{i}_ratio", 0) or 0)
                mn = int(r.get(f"item{i}_min", 0) or 0)
                mx = int(r.get(f"item{i}_max", 0) or 0)
                exp = ratio * (mn + mx) / 2
                if exp > 0:
                    stage_drop[st][int(it)] = stage_drop[st].get(int(it), 0) + exp

    # 整数规划求最小 AP（scipy milp），带纯 Python 贪心兜底
    stages = sorted(stage_drop)
    mats = sorted(gap)
    plan = None
    try:
        import numpy as np
        from scipy.optimize import milp, LinearConstraint, Bounds
        c = np.array([stage_ap[s] * COEF for s in stages], float)
        A = np.zeros((len(mats), len(stages)))
        for j, s in enumerate(stages):
            for mid, exp in stage_drop[s].items():
                A[mats.index(mid), j] = exp
        b = np.array([gap[m] for m in mats], float)
        res = milp(c=c, integrality=np.ones(len(stages)), bounds=Bounds(0, np.inf),
                   constraints=LinearConstraint(A, lb=b, ub=np.inf), options={"time_limit": 60})
        if res.success:
            plan = {s: int(round(x)) for s, x in zip(stages, res.x) if x > 0.5}
    except Exception as e:
        print("MILP_UNAVAILABLE", str(e)[:100], file=sys.stderr)

    if plan is None:
        # 贪心兜底：每步选单位 AP 有效贡献最大的关卡
        rem = dict(gap)
        plan = defaultdict(int)
        for _ in range(200000):
            if not any(v > 0 for v in rem.values()):
                break
            best, bestscore = None, 0
            for s in stages:
                score = sum(min(exp, rem.get(m, 0)) for m, exp in stage_drop[s].items())
                score /= max(stage_ap[s] * COEF, 1)
                if score > bestscore:
                    bestscore, best = score, s
            if best is None:
                break
            plan[best] += 1
            for m, exp in stage_drop[best].items():
                if rem.get(m, 0) > 0:
                    rem[m] -= exp
        plan = dict(plan)

    # 生成 sweep 队列：每关场次 -> 药水瓶数（上限 100 瓶/笔，超出拆多笔）
    queue = []
    for st in sorted(plan, key=lambda x: -plan[x]):
        runs = plan[st]
        if runs <= 0:
            continue
        left = runs
        while left > 0:
            this_runs = min(left, MAX_STONES_PER_TX * RUNS_PER_STONE)
            stones = (this_runs + RUNS_PER_STONE - 1) // RUNS_PER_STONE
            queue.append({"stage": st, "stones": stones, "ap": 0, "runs": this_runs})
            left -= this_runs
    total_ap = sum(int(plan[s] * stage_ap[s] * COEF) for s in plan)
    total_runs = sum(plan.values())

    json.dump(queue, open(os.path.join(HERE, "sweep_queue.json"), "w"), ensure_ascii=False)
    meta = {
        "readAt": snap.get("readAt"), "tip": snap.get("tip"),
        "unfinishedFoodCollections": len(rows), "gap": gap,
        "totalRuns": total_runs, "totalAP": total_ap,
        "stonesNeeded": round(total_ap / AP_PER_STONE, 1),
        "txCount": len(queue),
        "plan": {str(k): v for k, v in sorted(plan.items(), key=lambda x: -x[1])},
    }
    json.dump(meta, open(os.path.join(HERE, "sweep_plan.json"), "w"), ensure_ascii=False, indent=1)
    print("SWEEP_PLAN_OK", json.dumps({
        "queueLen": len(queue), "totalRuns": total_runs, "totalAP": total_ap,
        "stonesNeeded": meta["stonesNeeded"], "gap": gap, "plan": meta["plan"],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()

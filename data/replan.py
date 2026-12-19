#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
食物收藏制造队列规划（幂等，可反复运行）。

输入：
  data/snapshot.json              —— 由 _snapshot.mjs 生成的链上实时快照
  data/ConsumableItemRecipeSheet.csv
  data/CollectionSheet-chain-latest.csv

输出：
  data/craft_queue.json           —— 本次待制造队列（按收藏顺序，已扣除链上已有食物）
  data/craft_plan.json            —— 规划元信息（供 workflow 判断是否还需要继续）

幂等性：每次都从链上最新快照重算。已到账的食物（foods）和已激活的收藏
（activeCollections）会自动扣除，因此重启 job 不会重复制造，天然实现断点续接。
"""
import csv, json, os, sys
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))


def load(p):
    with open(p, encoding="utf-8-sig") as f:
        return json.load(f)


def main():
    snap = load(os.path.join(HERE, "snapshot.json"))
    inv = {int(k): v for k, v in snap["materials"].items()}
    foods = {int(k): v for k, v in snap["foods"].items()}
    active = set(snap["activeCollections"])

    # 配方表：result_consumable_item_id -> {recipe, mats}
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

    # 未完成食物收藏（只保留引用了可制造料理、且未激活的）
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

    # 贪心分配现有材料（按收藏 id 顺序）
    stock = dict(inv)
    made = {}
    completed = []
    partial = []
    for cid, reqs in sorted(rows.items()):
        ok = True
        for iid, need in reqs:
            have = foods.get(iid, 0) + made.get(iid, 0)
            to_make = max(0, need - have)
            can = to_make
            if to_make > 0:
                for m, c in rec[iid]["mats"].items():
                    can = min(can, stock.get(m, 0) // c)
            for m, c in rec[iid]["mats"].items():
                stock[m] = stock.get(m, 0) - can * c
            made[iid] = made.get(iid, 0) + can
            after = foods.get(iid, 0) + made.get(iid, 0)
            if after < need:
                ok = False
        (completed if ok else partial).append(cid)

    # 生成按收藏顺序的队列：foods 里已有的不再造；made 是本轮贪心可造上限
    remaining = {k: v for k, v in made.items() if v > 0}
    q = []
    for cid, reqs in sorted(rows.items()):
        for iid, need in reqs:
            have = foods.get(iid, 0)
            todo = min(max(0, need - have), remaining.get(iid, 0))
            for _ in range(todo):
                q.append({
                    "item": iid,
                    "recipe": rec[iid]["recipe"],
                    "mats": rec[iid]["mats"],
                    "collection": cid,
                })
                remaining[iid] -= 1

    with open(os.path.join(HERE, "craft_queue.json"), "w") as f:
        json.dump(q, f)
    meta = {
        "readAt": snap.get("readAt"),
        "tip": snap.get("tip"),
        "nonce": snap.get("nonce"),
        "unfinishedFoodCollections": len(rows),
        "canCompleteNow": completed,
        "queueLen": len(q),
        "byItem": dict(Counter(x["item"] for x in q)),
        "partial": partial,
    }
    with open(os.path.join(HERE, "craft_plan.json"), "w") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)

    print("REPLAN_OK", json.dumps({
        "queueLen": len(q),
        "unfinishedFoodCollections": len(rows),
        "canCompleteNow": len(completed),
        "byItem": meta["byItem"],
        "tip": snap.get("tip"),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()

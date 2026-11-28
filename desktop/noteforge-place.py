#!/usr/bin/env python3
"""给 NoteForge 的节奏草稿补 placement3 的 X。

输入 draft-events.json，输出一份带 x 的 JSON；RPE 的桌面 CLI 调它。
"""
import json
import sys
from pathlib import Path

root = Path(sys.argv[1]).resolve()
source = Path(sys.argv[2])
target = Path(sys.argv[3])
sys.path.insert(0, str(root))

from noteforge.placement.model import M
from noteforge.placement.apply import layout
import torch

events = json.loads(source.read_text(encoding='utf-8'))['events']
if not events:
    raise SystemExit('draft-events.json 里没有事件')

net = M()
net.load_state_dict(torch.load(root / 'noteforge/placement/placement3.pt', map_location='cpu'))
net.eval()
placed = layout(events, net, T=1., seed=0)
if len(placed) != len(events):
    raise SystemExit(f'placement3 只返回 {len(placed)}/{len(events)} 个音符，拒绝静默丢音符')
for event in placed:
    event['onset_us'] = event.pop('t_us')
target.write_text(json.dumps({'events': placed}, ensure_ascii=False), encoding='utf-8')

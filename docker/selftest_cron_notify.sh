#!/bin/bash
# cron_notify.py 自检：先造一次失败（应推送），再跑成功（应推「恢复」）。
set -u
echo "--- 1) 失败路径：应立刻收到一条「例程失败：通知自检」 ---"
/app/venv/bin/python /app/tools/cron_notify.py --job selftest --name 通知自检 \
  --log /data/selftest.log -- bash -c 'echo "模拟失败：HANA 源端连接超时"; exit 3'
echo
echo "--- 2) 成功路径：应收到一条「例程恢复：通知自检」 ---"
/app/venv/bin/python /app/tools/cron_notify.py --job selftest --name 通知自检 \
  --log /data/selftest.log -- bash -c 'echo all good; exit 0'
echo
echo "--- 3) 连续失败的节流验证：再失败一次，不该重复推送 ---"
/app/venv/bin/python /app/tools/cron_notify.py --job selftest --name 通知自检 \
  --log /data/selftest.log -- bash -c 'echo "第二次失败"; exit 5'
echo
echo "--- 状态文件 ---"
cat /data/.cron_notify.json

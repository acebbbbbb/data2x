#!/usr/bin/env python3
"""DATA2X 容器内运维定时任务调度器（P1-02）。

为什么不用 Debian cron：
  - 镜像以非 root（uid/gid 10001）运行；实测 Debian 12 cron 拒绝非 root：先报
    `can't open or create /var/run/crond.pid: Permission denied`，把 /run 换成
    10001 可写的 tmpfs 后仍报 `seteuid: Operation not permitted`；BusyBox 的
    crond 在 Debian 上也没有该 applet。
  - 同一份 crontab 只能在 control/all 角色启动（entrypoint 先做角色闸门），
    再加 `/data/.locks/scheduler.lock` 的跨进程 flock 保证同一数据卷最多一个
    调度器；每条任务再由 data2x-cron-run 用 `/data/.locks/<name>.lock` 做
    跨进程互斥（防同任务重叠执行）。

crontab 格式（/etc/data2x/crontab，不是系统 cron）：
  - 空行 / `#` 注释忽略；
  - `KEY=VALUE` 环境变量行（可带引号），对子进程生效；
  - 任务行：5 个时间字段（分 时 日 月 周）+ 命令（**没有 user 字段**，
    命令统一以当前容器用户 uid 10001 运行；支持 * , - / 以及 `*/n`）。
  - 日/周字段都受限时按 Vixie cron 的 OR 语义；任一以 * 开头时两者都需匹配。

子进程超时回收：每个任务从启动起最多运行 DATA2X_CRON_TASK_TIMEOUT_SECONDS
（默认 21600 秒 = 6 小时；也可写在 crontab 的环境变量行）。到点先发 SIGTERM，
5 秒后仍未退出则 SIGKILL，并 kill 整个进程组（shell=True 启动的 bash 及其子进程），
避免一次卡死的 verify/refresh 永久占住任务锁。

退出码：0 正常停止/已有调度器持锁（本实例不调度）；2 crontab 配置错误。
"""
from __future__ import annotations

import fcntl
import os
import re
import signal
import subprocess
import sys
import time
from datetime import datetime

DEFAULT_CRONTAB = "/etc/data2x/crontab"
RANGES = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)]
ENV_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$")
DEFAULT_TASK_TIMEOUT_SECONDS = 21600.0
_SIGKILL = getattr(signal, "SIGKILL", signal.SIGTERM)


class CronConfigError(Exception):
    pass


def parse_field(expr: str, lo: int, hi: int, is_dow: bool) -> frozenset:
    values = set()
    for part in expr.split(","):
        part = part.strip()
        if not part:
            raise CronConfigError(f"空列表项：{expr!r}")
        step = 1
        if "/" in part:
            base, step_s = part.split("/", 1)
            if not step_s.isdigit() or int(step_s) <= 0:
                raise CronConfigError(f"步长非法：{part!r}")
            step = int(step_s)
        else:
            base = part
        if base == "*":
            start, end = lo, hi
        elif "-" in base:
            a, b = base.split("-", 1)
            if not (a.isdigit() and b.isdigit()):
                raise CronConfigError(f"范围非法：{part!r}")
            start, end = int(a), int(b)
        elif base.isdigit():
            start = end = int(base)
        else:
            raise CronConfigError(f"字段非法：{part!r}（不支持月份/星期英文名）")
        if start < lo or end > hi or start > end:
            raise CronConfigError(f"取值越界：{part!r}（允许 {lo}-{hi}）")
        for v in range(start, end + 1, step):
            values.add(v % 7 if is_dow else v)
    return frozenset(values)


class Task:
    def __init__(self, line_no: int, fields: list, command: str):
        self.line_no = line_no
        self.fields = fields  # 原始字符串
        self.command = command
        self.sets = [
            parse_field(fields[i], *RANGES[i], is_dow=(i == 4)) for i in range(5)
        ]

    def matches(self, now: datetime) -> bool:
        minute, hour, dom, month, dow = self.sets
        if now.minute not in minute or now.hour not in hour or now.month not in month:
            return False
        python_dow = (now.weekday() + 1) % 7  # 周一=1..周六=6，周日=0
        dom_star = self.fields[2].strip().startswith("*")
        dow_star = self.fields[4].strip().startswith("*")
        dom_ok = now.day in dom
        dow_ok = python_dow in dow
        if dom_star and dow_star:
            return True
        if dom_star:
            return dow_ok
        if dow_star:
            return dom_ok
        return dom_ok or dow_ok

    def describe(self) -> str:
        return " ".join(self.fields) + " " + self.command


def load_crontab(path: str):
    env: dict = {}
    tasks: list = []
    try:
        with open(path, "r", encoding="utf-8") as f:
            lines = f.readlines()
    except OSError as e:
        raise CronConfigError(f"读不到 crontab {path}：{e}")
    for i, raw in enumerate(lines, 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = ENV_RE.match(line)
        if m and not line[0].isdigit() and not line.startswith("*"):
            name, val = m.group(1), m.group(2).strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                val = val[1:-1]
            env[name] = val
            continue
        parts = line.split(None, 5)
        if len(parts) != 6:
            raise CronConfigError(
                f"crontab 第 {i} 行格式非法（应为 5 个时间字段 + 命令，无 user 字段，"
                f"每行一个任务；不支持 % 换行）：{line!r}"
            )
        tasks.append(Task(i, parts[:5], parts[5].strip()))
    if not tasks:
        raise CronConfigError(f"crontab {path} 中没有任何任务（fail-closed）")
    return env, tasks


def acquire_leader_lock(lock_path: str):
    os.makedirs(os.path.dirname(lock_path), exist_ok=True)
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o660)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return None
    os.ftruncate(fd, 0)
    os.write(fd, f"pid={os.getpid()} role={os.environ.get('DATA2X_SERVICE', '?')} at={int(time.time())}\n".encode())
    return fd


def _task_timeout_seconds(env=None):
    """DATA2X_CRON_TASK_TIMEOUT_SECONDS（crontab env 行优先，其次进程环境，默认 6 小时）。"""
    raw = ""
    if env and "DATA2X_CRON_TASK_TIMEOUT_SECONDS" in env:
        raw = str(env.get("DATA2X_CRON_TASK_TIMEOUT_SECONDS") or "").strip()
    if not raw:
        raw = (os.environ.get("DATA2X_CRON_TASK_TIMEOUT_SECONDS") or "").strip()
    if not raw:
        return DEFAULT_TASK_TIMEOUT_SECONDS
    try:
        val = float(raw)
    except ValueError:
        val = -1.0
    if val <= 0:
        print(
            f"[cron] DATA2X_CRON_TASK_TIMEOUT_SECONDS={raw!r} 非法，使用默认 "
            f"{DEFAULT_TASK_TIMEOUT_SECONDS:g} 秒",
            file=sys.stderr,
            flush=True,
        )
        return DEFAULT_TASK_TIMEOUT_SECONDS
    return val


def _signal_tree(p, sig):
    """给任务进程组发信号（shell=True 时 bash 与它派生的子进程一起回收）。"""
    if os.name == "nt":
        try:
            p.kill()
        except Exception:
            pass
        return
    try:
        os.killpg(os.getpgid(p.pid), sig)
    except Exception:
        try:
            p.send_signal(sig)
        except Exception:
            pass


def _reap_children(children, task_timeout, now_ts):
    """每个调度 tick 调用：回收已结束的子进程，并对超过 task_timeout 的任务发信号。

    children[pid] = [Popen, 计划分钟, 行号, 启动时间, 超时后 SIGKILL 时刻(None=未超时)]。
    先 SIGTERM，5 秒后仍未退出再 SIGKILL（整组），随后由 poll() 回收并移除。
    """
    for pid in list(children.keys()):
        p, k, line_no, started_at, kill_at = children[pid]
        rc = p.poll()
        if rc is not None:
            print(f"[cron] 子进程结束 pid={pid} 任务#{line_no} 计划={k} exit={rc}", flush=True)
            del children[pid]
            continue
        if kill_at is None:
            if task_timeout > 0 and now_ts - started_at >= task_timeout:
                print(
                    f"[cron] 任务#{line_no} pid={pid} 超过 {task_timeout:g}s 未结束，发送 SIGTERM 请求退出",
                    file=sys.stderr,
                    flush=True,
                )
                _signal_tree(p, signal.SIGTERM)
                children[pid][4] = now_ts + 5.0
        elif now_ts >= kill_at:
            print(
                f"[cron] 任务#{line_no} pid={pid} SIGTERM 后 5s 仍未退出，SIGKILL 回收",
                file=sys.stderr,
                flush=True,
            )
            _signal_tree(p, _SIGKILL)
            children[pid][4] = float("inf")  # 已强杀，等下一轮 poll 回收


def main() -> int:
    crontab = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("DATA2X_CRONTAB", DEFAULT_CRONTAB)
    try:
        env, tasks = load_crontab(crontab)
    except CronConfigError as e:
        print(f"[cron] 配置错误：{e}", file=sys.stderr, flush=True)
        return 2

    job_env = os.environ.copy()
    job_env.update(env)
    if "TZ" in env:
        os.environ["TZ"] = env["TZ"]
        try:
            time.tzset()
        except AttributeError:
            pass

    lock_dir = os.environ.get("DATA2X_LOCK_DIR", "/data/.locks")
    leader_path = os.environ.get("DATA2X_CRON_LEADER_LOCK", os.path.join(lock_dir, "scheduler.lock"))
    try:
        leader_fd = acquire_leader_lock(leader_path)
    except OSError as e:
        print(f"[cron] 无法打开调度器锁 {leader_path}：{e}", file=sys.stderr, flush=True)
        return 2
    if leader_fd is None:
        print(
            f"[cron] 未启动调度：另一个调度器已持有 {leader_path}（同一数据卷只允许一个 cron 调度器；本实例仅提供 API/其它角色）",
            flush=True,
        )
        return 0

    role = os.environ.get("DATA2X_SERVICE", "?")
    task_timeout = _task_timeout_seconds(env)
    tzname = time.strftime("%Z")
    print(
        f"[cron] 启动：role={role} data2x-scheduler（DATA2X_ENABLE_CRON={os.environ.get('DATA2X_ENABLE_CRON', 'auto')}，"
        f"任务 {len(tasks)} 条，时区 {tzname}，crontab={crontab}，leader_lock={leader_path}，"
        f"单任务超时={task_timeout:g}s）",
        flush=True,
    )
    for t in tasks:
        print(f"[cron] 任务#{t.line_no}：{t.describe()}", flush=True)

    stop = {"flag": False}

    def _on_signal(signum, _frame):
        stop["flag"] = True

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    children = {}
    last_key = datetime.now().strftime("%Y-%m-%d %H:%M")
    while not stop["flag"]:
        now = datetime.now()
        key = now.strftime("%Y-%m-%d %H:%M")
        if key != last_key:
            last_key = key
            for t in tasks:
                try:
                    due = t.matches(now)
                except Exception as e:  # 理论上 parse 阶段已排除；保守不让调度器崩
                    print(f"[cron] 任务#{t.line_no} 匹配异常：{e}", file=sys.stderr, flush=True)
                    continue
                if due:
                    print(f"[cron] 到点 {key}：任务#{t.line_no} {t.describe()}", flush=True)
                    try:
                        popen_kwargs = {}
                        if os.name == "nt":
                            popen_kwargs["creationflags"] = getattr(
                                subprocess, "CREATE_NEW_PROCESS_GROUP", 0
                            )
                        else:
                            popen_kwargs["start_new_session"] = True
                        p = subprocess.Popen(
                            t.command,
                            shell=True,
                            executable="/bin/bash",
                            env=job_env,
                            close_fds=True,
                            **popen_kwargs,
                        )
                        # [进程, 计划分钟, 行号, 启动时间, 超时后 SIGKILL 时刻(None=未超时)]
                        children[p.pid] = [p, key, t.line_no, time.time(), None]
                    except OSError as e:
                        print(f"[cron] 任务#{t.line_no} 启动失败：{e}", file=sys.stderr, flush=True)
        _reap_children(children, task_timeout, time.time())
        time.sleep(0.3)

    if children:
        print(f"[cron] 收到停止信号，等待 {len(children)} 个在跑任务最多 5s…", flush=True)
        deadline = time.time() + 5
        while children and time.time() < deadline:
            for pid in list(children.keys()):
                p, k, line_no = children[pid][:3]
                rc = p.poll()
                if rc is not None:
                    print(f"[cron] 子进程结束 pid={pid} 任务#{line_no} exit={rc}", flush=True)
                    del children[pid]
            time.sleep(0.2)
        for pid in list(children.keys()):
            p, k, line_no = children[pid][:3]
            print(f"[cron] 停止等待超时：SIGTERM 任务#{line_no} pid={pid}", file=sys.stderr, flush=True)
            _signal_tree(p, signal.SIGTERM)
        deadline = time.time() + 3
        while children and time.time() < deadline:
            for pid in list(children.keys()):
                p = children[pid][0]
                rc = p.poll()
                if rc is not None:
                    print(f"[cron] 子进程结束 pid={pid} exit={rc}", flush=True)
                    del children[pid]
            time.sleep(0.2)
        for pid in list(children.keys()):
            p, k, line_no = children[pid][:3]
            print(f"[cron] 停止等待仍超时：SIGKILL 任务#{line_no} pid={pid}", file=sys.stderr, flush=True)
            _signal_tree(p, _SIGKILL)
            try:
                p.wait(timeout=5)
            except Exception:
                pass
            del children[pid]
    print("[cron] 调度器退出", flush=True)
    try:
        os.close(leader_fd)
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)

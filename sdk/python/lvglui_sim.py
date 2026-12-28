"""Zero-install LVGLUI virtual-clock simulator helper (lvglui-sim-v1).

`lvglui render --sim "python -u script.py"` automatically appends this
directory to PYTHONPATH, so scripts only need:

    from lvglui_sim import send, push, wait

Pure Python standard library; no third-party dependencies.
"""

import atexit
import json
import os
import sys

_state = {"done": False, "crashed": False, "tick": False, "aborted": False}


def _write(obj):
    try:
        sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        return True
    except (BrokenPipeError, OSError, ValueError):
        _state["aborted"] = True
        return False


def _read_ack():
    line = sys.stdin.readline()
    if not line:
        _state["aborted"] = True
        return None
    try:
        ack = json.loads(line)
    except ValueError:
        _state["aborted"] = True
        return None
    if not isinstance(ack, dict):
        _state["aborted"] = True
        return None
    return ack


def send(values=None, **kwargs):
    merged = {}
    if values is not None:
        merged.update(values)
    merged.update(kwargs)
    _write({"set": merged})


def set_values(values=None, **kwargs):
    send(values, **kwargs)


def push(topic, value):
    _write({"push": {"topic": topic, "value": value}})


def emit(set=None, push=None, at=None, wait=None):
    msg = {}
    if set is not None:
        msg["set"] = set
    if push is not None:
        msg["push"] = push
    if at is not None:
        msg["at"] = at
    if wait is not None:
        msg["wait"] = int(wait)
    ok = _write(msg)
    if not ok:
        return False
    if wait is None:
        return True
    ack = _read_ack()
    if ack is None:
        return False
    return not bool(ack.get("done"))


def wait(ms):
    _write({"wait": int(ms)})
    ack = _read_ack()
    if ack is None:
        return False
    return not bool(ack.get("done"))


def done():
    if _state["done"]:
        return
    _state["done"] = True
    _write({"done": True})


def run_tick(handler, interval=None):
    _state["tick"] = True
    hello = {"hello": "tick"}
    if interval is not None:
        hello["interval"] = int(interval)
    _write(hello)
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        try:
            msg = json.loads(line)
        except ValueError:
            _state["aborted"] = True
            break
        if not isinstance(msg, dict):
            _state["aborted"] = True
            break
        result = handler(msg.get("t", 0), msg.get("dt", 0), msg.get("events") or [])
        if not _write(result if isinstance(result, dict) else {}):
            break
        if msg.get("done"):
            break


def _env_int(name, default):
    raw = os.environ.get(name)
    if raw is None:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def seed():
    return _env_int("LVGLUI_SEED", 1)


def duration_ms():
    return _env_int("LVGLUI_DURATION_MS", 5000)


def tick_ms():
    return _env_int("LVGLUI_TICK_MS", 33)


def _on_exit():
    if not _state["done"] and not _state["crashed"] and not _state["tick"] and not _state["aborted"]:
        done()
    try:
        sys.stdout.flush()
    except (BrokenPipeError, OSError, ValueError):
        pass


def _on_uncaught(exc_type, exc, tb):
    _state["crashed"] = True
    _original_hook(exc_type, exc, tb)


def _guarded_exit(code=None):
    if code is not None:
        if isinstance(code, bool):
            failed = bool(code)
        elif isinstance(code, int):
            failed = code != 0
        else:
            failed = True
        if failed:
            _state["crashed"] = True
    _original_exit(code)


_original_hook = sys.excepthook
sys.excepthook = _on_uncaught
_original_exit = sys.exit
sys.exit = _guarded_exit
atexit.register(_on_exit)

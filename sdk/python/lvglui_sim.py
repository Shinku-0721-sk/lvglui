"""Zero-install LVGLUI virtual-clock simulator helper (lvglui-sim-v1).

`lvglui render --sim "python -u script.py"` automatically appends this
directory to PYTHONPATH, so scripts only need:

    from lvglui_sim import send, push, wait

Pure Python standard library; no third-party dependencies.
"""

import atexit
import copy
import inspect
import json
import os
import sys

def _configure_stdio_utf8():
    for stream in (sys.stdin, sys.stdout):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


_configure_stdio_utf8()

_state = {
    "done": False,
    "crashed": False,
    "tick": False,
    "aborted": False,
    "last_events": [],
    "unread_events": [],
}


def _require_nonneg_int(value, name):
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{name} must be an integer, got {type(value).__name__}")
    if value < 0:
        raise ValueError(f"{name} must be >= 0, got {value}")
    return value


def _write(obj):
    payload = json.dumps(obj, separators=(",", ":"), allow_nan=False) + "\n"
    try:
        sys.stdout.write(payload)
        sys.stdout.flush()
        return True
    except (BrokenPipeError, OSError, ValueError):
        _state["aborted"] = True
        return False


def _extract_events(obj):
    raw = obj.get("events") if isinstance(obj, dict) else None
    if not isinstance(raw, list):
        return []
    return copy.deepcopy(raw)


def _record_events(raw_events):
    cloned = copy.deepcopy(raw_events) if isinstance(raw_events, list) else []
    _state["last_events"] = cloned
    if cloned:
        _state["unread_events"].extend(copy.deepcopy(cloned))
    return cloned


def last_events():
    return copy.deepcopy(_state["last_events"])


def poll_events():
    out = copy.deepcopy(_state["unread_events"])
    _state["unread_events"] = []
    return out


def _read_ack():
    line = sys.stdin.readline()
    if not line:
        _state["aborted"] = True
        _state["last_events"] = []
        return None
    try:
        ack = json.loads(line)
    except ValueError:
        _state["aborted"] = True
        _state["last_events"] = []
        return None
    if not isinstance(ack, dict):
        _state["aborted"] = True
        _state["last_events"] = []
        return None
    _record_events(ack.get("events"))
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
        msg["at"] = _require_nonneg_int(at, "at")
    if wait is not None:
        msg["wait"] = _require_nonneg_int(wait, "wait")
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
    ms = _require_nonneg_int(ms, "wait")
    if not _write({"wait": ms}):
        _state["last_events"] = []
        return False
    ack = _read_ack()
    if ack is None:
        return False
    return not bool(ack.get("done"))


def done():
    if _state["done"]:
        return
    _state["done"] = True
    _write({"done": True})


def _call_tick_handler(handler, t, dt, events):
    ev_copy = copy.deepcopy(events)
    try:
        sig = inspect.signature(handler)
    except (TypeError, ValueError):
        return handler(t, dt, ev_copy)
    positional = []
    has_varargs = False
    for param in sig.parameters.values():
        if param.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD):
            positional.append(param)
        elif param.kind == inspect.Parameter.VAR_POSITIONAL:
            has_varargs = True
    n = len(positional)
    if has_varargs or n >= 3:
        return handler(t, dt, ev_copy)
    if n == 2:
        return handler(t, dt)
    if n == 1:
        return handler(t)
    return handler()


def run_tick(handler, interval=None):
    _state["tick"] = True
    hello = {"hello": "tick"}
    if interval is not None:
        hello["interval"] = _require_nonneg_int(interval, "interval")
    if not _write(hello):
        return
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
        events = _record_events(_extract_events(msg))
        result = _call_tick_handler(handler, msg.get("t", 0), msg.get("dt", 0), events)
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

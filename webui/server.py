#!/usr/bin/env python3
"""Local web UI for the Day Trader skill pack. Standard library only.

    python3 webui/server.py                      # http://127.0.0.1:8765, files in ~/day-trader/trader/
    python3 webui/server.py --workdir ~/trading  # keep the trader/ folder somewhere else
    python3 webui/server.py --port 9000 --no-browser

The page runs the same scripts you would run by hand (scan.py, entry.py, exit.py,
timemachine.py, size.py, check.py, ...) and shows what they wrote to trader/.

It never places an order. The broker tab only renders the tickets; placing one
still goes through /trader-broker in Claude, your typed yes, and Claude's own
Allow once / Deny card. There is no route here that can approve or place anything.

It listens on 127.0.0.1 only, checks the Host header (DNS rebinding) and asks
every write request for a custom header (cross-site requests cannot send one).
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
STATIC = os.path.join(HERE, "static")
FIX = os.path.join(ROOT, "tests", "fixtures")
EXAMPLE_CONFIG = os.path.join(ROOT, "trader-budget", "config.example.json")

UI_HEADER = "X-Trader-UI"
MAX_LINES = 4000
MAX_BODY = 256 * 1024

# ---------------------------------------------------------------- demo data
# The demo replays the README's trade: TSLA, Monday October 19 2026, from the
# offline fixtures the test suite uses. Same numbers as the README, no network.
DEMO = {
    "symdir": os.path.join(FIX, "trader-scanner", "symdir"),
    "daily": os.path.join(FIX, "trader-scanner", "daily-spark-2026-10-19.json"),
    "wall": os.path.join(FIX, "trader-scanner", "wall5m-2026-10-19.json.gz"),
    "news": os.path.join(FIX, "trader-news"),
    "entry": os.path.join(FIX, "trader-entry", "TSLA-2026-10-19-5m.json"),
    "tm": os.path.join(FIX, "trader-timemachine", "TSLA-60d5m.json.gz"),
    "quotes": os.path.join(FIX, "trader-alerts"),
    "analyst": os.path.join(FIX, "trader-analyst"),
    "pelosi": os.path.join(FIX, "trader-pelosi", "2026FD.zip"),
}
DEMO_NOW = "2026-10-19 10:16"


def demo_daily_symbols():
    try:
        with open(DEMO["daily"], encoding="utf-8") as fh:
            doc = json.load(fh)
        return ",".join(r["symbol"] for r in doc["spark"]["result"])
    except (OSError, ValueError, KeyError, TypeError):
        return "TSLA,KO"


# ---------------------------------------------------------------- parameters
SYMBOL_RE = re.compile(r"^[A-Z][A-Z0-9.\-]{0,9}$")
HHMM_RE = re.compile(r"^([01]?\d|2[0-3]):[0-5]\d$")
STOP_RE = re.compile(r"^(or-mid|or-low|(price|pct|atr):\d+(\.\d+)?)$")
TARGET_RE = re.compile(r"^(\d+(\.\d+)?R|price:\d+(\.\d+)?)$")
MEMBER_RE = re.compile(r"^[A-Za-z][A-Za-z .'\-]{0,39}$")


class BadParam(ValueError):
    pass


def _symbols(value, name):
    if isinstance(value, str):
        value = re.split(r"[\s,]+", value.strip())
    if not isinstance(value, list):
        raise BadParam("%s: a list of tickers" % name)
    out = []
    for v in value:
        if not isinstance(v, str) or not v.strip():
            continue
        s = v.strip().upper()
        if not SYMBOL_RE.match(s):
            raise BadParam("%s: %r is not a ticker" % (name, v))
        if s not in out:
            out.append(s)
    if len(out) > 200:
        raise BadParam("%s: at most 200 tickers" % name)
    return out


def _number(value, name, lo, hi, integer=False):
    try:
        n = int(value) if integer else float(value)
    except (TypeError, ValueError):
        raise BadParam("%s: not a number" % name)
    if integer and isinstance(value, float) and value != int(value):
        raise BadParam("%s: a whole number" % name)
    if n != n or n < lo or n > hi:
        raise BadParam("%s: between %s and %s" % (name, lo, hi))
    return str(n)


def convert(spec, name, value):
    """One parameter, checked against its spec, as argv strings."""
    kind = spec["kind"]
    flag = spec.get("flag", "--" + name.replace("_", "-"))
    if kind == "flag":
        if not isinstance(value, bool):
            raise BadParam("%s: true or false" % name)
        return [flag] if value else []
    if kind == "symbol":
        if not isinstance(value, str) or not SYMBOL_RE.match(value.strip().upper()):
            raise BadParam("%s: not a ticker" % name)
        vals = [value.strip().upper()]
    elif kind == "symbols":
        syms = _symbols(value, name)
        if not syms:
            return []
        vals = [",".join(syms)] if spec.get("style") == "comma" else syms
    elif kind in ("number", "int"):
        vals = [_number(value, name, spec.get("min", 0), spec.get("max", 1e9), kind == "int")]
    elif kind == "choice":
        if value not in spec["choices"]:
            raise BadParam("%s: one of %s" % (name, ", ".join(spec["choices"])))
        vals = [value]
    elif kind == "pattern":
        if not isinstance(value, str) or not spec["re"].match(value.strip()):
            raise BadParam("%s: %s" % (name, spec.get("hint", "bad format")))
        vals = [value.strip()]
    else:  # pragma: no cover - a spec typo
        raise BadParam("%s: unknown kind" % name)
    if spec.get("positional"):
        return vals
    return [flag] + vals


HHMM = {"kind": "pattern", "re": HHMM_RE, "hint": "HH:MM, New York time"}

# Every command the page can run. Nothing outside this table can be started,
# and trader-broker is limited to "show": no approve, result, fill or flatten.
# "soft": the tools exit 1 for "no trigger" or "nothing rang" as well as for
# errors; the rule says when a 1 is a plain answer rather than a failure.
ACTIONS = {
    "clock": {
        "script": "trader-alerts/alerts.py", "args": ["clock", "--json"], "json": True,
        "quick": True, "soft": ("json", None, "market closed"), "params": {}, "demo": ["--now", DEMO_NOW],
    },
    "scan_universe": {
        "script": "trader-scanner/scan.py", "args": ["universe"], "params": {},
        "demo": ["--offline", DEMO["symdir"]],
    },
    "scan_daily": {
        "script": "trader-scanner/scan.py", "args": ["daily", "--show", "25"],
        "params": {
            "symbols": {"kind": "symbols", "style": "comma"},
            "min_price": {"kind": "number", "max": 100000},
            "min_volume": {"kind": "int", "max": 10 ** 10},
            "limit": {"kind": "int", "min": 1, "max": 20000},
        },
        "demo": ["--symbols", "@daily_symbols", "--offline", DEMO["daily"], "--now", "2026-10-19 09:00",
                 "--min-volume", "0"],
    },
    "scan_orb": {
        "script": "trader-scanner/scan.py", "args": ["orb", "--show", "25"],
        "params": {
            "symbols": {"kind": "symbols", "style": "comma"},
            "at": HHMM,
            "or_minutes": {"kind": "int", "min": 5, "max": 120},
            "min_price": {"kind": "number", "max": 100000},
            "min_volume": {"kind": "int", "max": 10 ** 10},
            "limit": {"kind": "int", "min": 1, "max": 20000},
        },
        "demo": ["--offline", DEMO["wall"], "--now", "2026-10-19 10:15", "--min-price", "0"],
    },
    "news": {
        "script": "trader-news/news.py", "args": ["--json"], "json": True,
        "params": {
            "tickers": {"kind": "symbols"},
            "hours": {"kind": "number", "min": 0.1, "max": 24 * 30},
            "all": {"kind": "flag"},
            "no_sec": {"kind": "flag"},
        },
        "demo": ["--offline", DEMO["news"], "--now", "2026-10-19T10:15:00-04:00", "--no-sec", "--dry-run"],
    },
    "entry_check": {
        "script": "trader-entry/entry.py", "args": ["check"], "tail": ["--write"],
        "soft": ("written", "entry.json", "no trigger yet"),
        "params": {
            "symbol": {"kind": "symbol", "positional": True, "required": True},
            "setup": {"kind": "choice", "choices": ["orb", "level"]},
            "level": {"kind": "number", "max": 10 ** 7},
            "or_minutes": {"kind": "int", "min": 5, "max": 120},
            "interval": {"kind": "choice", "choices": ["5m", "1m"]},
        },
        "demo": ["--offline", DEMO["entry"], "--now", "2026-10-19 10:15"],
    },
    "entry_watch": {
        "script": "trader-entry/entry.py", "args": ["watch"],
        "soft": ("text", r"EXPIRED|without a trigger|market closed today", "ended without a trigger"),
        "params": {
            "symbol": {"kind": "symbol", "positional": True, "required": True},
            "setup": {"kind": "choice", "choices": ["orb", "level"]},
            "level": {"kind": "number", "max": 10 ** 7},
            "or_minutes": {"kind": "int", "min": 5, "max": 120},
            "interval": {"kind": "choice", "choices": ["5m", "1m"]},
            "every": {"kind": "int", "min": 10, "max": 600},
            "until": HHMM,
        },
        "demo": ["--offline", DEMO["entry"], "--now", "2026-10-19 09:50", "--every", "10"],
    },
    "exit_plan": {
        "script": "trader-exit/exit.py", "args": ["plan"], "tail": ["--write"],
        "params": {
            "stop": {"kind": "pattern", "re": STOP_RE, "hint": "or-mid, or-low, price:X, pct:X or atr:K"},
            "target": {"kind": "pattern", "re": TARGET_RE, "hint": "1R, 1.5R, 2R or price:X"},
            "flat_by": HHMM,
        },
        "demo": ["--now", DEMO_NOW],
    },
    "timemachine": {
        "script": "trader-timemachine/timemachine.py", "args": ["run"], "tail": ["--write"],
        "params": {
            "replays": {"kind": "int", "min": 100, "max": 50000},
            "seed": {"kind": "int", "max": 10 ** 9},
            "until": HHMM,
        },
        "demo": ["--offline", DEMO["tm"], "--now", DEMO_NOW],
    },
    "budget": {
        "script": "trader-budget/size.py", "args": [], "tail": ["--write"],
        "params": {"budget": {"kind": "number", "min": 1, "max": 10 ** 9}},
        "demo": ["--now", DEMO_NOW],
    },
    "risk": {
        "script": "trader-risk/check.py", "args": [], "params": {},
        "demo": ["--now", DEMO_NOW],
    },
    "tickets": {
        "script": "trader-broker/ticket.py", "args": ["show", "--json"], "json": True, "quick": True,
        "params": {}, "demo": ["--now", DEMO_NOW],
    },
    "alerts_from_plan": {
        "script": "trader-alerts/alerts.py", "args": ["add", "--from-plan"], "params": {},
    },
    "alerts_add": {
        "script": "trader-alerts/alerts.py", "args": ["add"],
        "params": {
            "symbol": {"kind": "symbol"},
            "above": {"kind": "number", "max": 10 ** 7},
            "below": {"kind": "number", "max": 10 ** 7},
            "at": HHMM,
            "opening_bell": {"kind": "flag"},
        },
        "one_of": ["above", "below", "at", "opening_bell"],
    },
    "alerts_check": {
        "script": "trader-alerts/alerts.py", "args": ["check", "--json"], "json": True, "quick": True,
        "soft": ("json", None, "nothing rang"),
        "params": {}, "demo": ["--offline", DEMO["quotes"], "--now", "2026-10-19 10:15"],
    },
    "analyst": {
        "script": "trader-analyst/facts.py", "args": ["--json"], "json": True,
        "params": {
            "tickers": {"kind": "symbols", "positional": True, "required": True},
            "quarters": {"kind": "int", "min": 1, "max": 20},
        },
        "demo": ["--offline", DEMO["analyst"]],
    },
    "pelosi": {
        "script": "trader-pelosi/ptr.py", "args": ["index", "--json"], "json": True,
        "params": {
            "member": {"kind": "pattern", "re": MEMBER_RE, "hint": "a last name, e.g. pelosi"},
            "year": {"kind": "int", "min": 2008, "max": 2100},
            "limit": {"kind": "int", "min": 1, "max": 500},
        },
        "demo": ["--offline", DEMO["pelosi"], "--year", "2026"],
    },
}


def build_argv(name, params, demo):
    """The exact argv for one action, or BadParam. No shell is ever involved."""
    if name not in ACTIONS:
        raise BadParam("unknown action %r" % name)
    spec = ACTIONS[name]
    params = params or {}
    if not isinstance(params, dict):
        raise BadParam("params must be an object")
    unknown = sorted(set(params) - set(spec["params"]))
    if unknown:
        raise BadParam("unknown parameter(s): %s" % ", ".join(unknown))
    positional, options = [], []
    for key, pspec in spec["params"].items():
        value = params.get(key)
        if value is None or value == "" or value == []:
            if pspec.get("required"):
                raise BadParam("%s is required" % key)
            continue
        if demo and key in ("symbols",) and name.startswith("scan_"):
            continue  # the demo charts are fixed
        out = convert(pspec, key, value)
        if pspec.get("required") and not out:
            raise BadParam("%s is required" % key)
        (positional if pspec.get("positional") else options).extend(out)
    if spec.get("one_of"):
        given = [k for k in spec["one_of"] if params.get(k) not in (None, "", False)]
        if len(given) != 1:
            raise BadParam("give exactly one of: %s" % ", ".join(spec["one_of"]))
    argv = [sys.executable, os.path.join(ROOT, spec["script"])] + list(spec["args"]) + positional + options
    if demo:
        extra = list(spec.get("demo", []))
        if "@daily_symbols" in extra:
            extra[extra.index("@daily_symbols")] = demo_daily_symbols()
        # a flag the user set wins over the demo's default for the same flag
        # (but never over --now or --offline: the demo stays on saved data)
        kept, i = [], 0
        while i < len(extra):
            flag = extra[i]
            has_value = i + 1 < len(extra) and not extra[i + 1].startswith("--")
            step = 2 if has_value else 1
            if not (flag in options and flag not in ("--now", "--offline")):
                kept.extend(extra[i:i + step])
            i += step
        argv += kept
    argv += list(spec.get("tail", []))
    return argv


# ---------------------------------------------------------------- jobs
class Job(object):
    def __init__(self, action, argv, cwd, json_out, soft=None):
        self.id = uuid.uuid4().hex[:12]
        self.soft = soft
        self.note = None
        self.action = action
        self.argv = argv
        self.cwd = cwd
        self.json_out = json_out
        self.lines = []
        self.status = "running"
        self.code = None
        self.result = None
        self.started = time.time()
        self.ended = None
        self.proc = None
        self.lock = threading.Lock()

    def add(self, line):
        with self.lock:
            self.lines.append(line.rstrip("\n"))
            if len(self.lines) > MAX_LINES:
                del self.lines[: len(self.lines) - MAX_LINES]

    def command(self):
        shown = []
        for a in self.argv[1:]:
            a = a.replace(ROOT + os.sep, "")
            shown.append(a if re.match(r"^[\w.,:/@=+\-]+$", a) else json.dumps(a))
        return "python3 " + " ".join(shown)

    def view(self, since=0):
        with self.lock:
            return {"id": self.id, "action": self.action, "command": self.command(), "status": self.status,
                    "code": self.code, "note": self.note, "lines": self.lines[since:], "next": len(self.lines),
                    "result": self.result if self.status != "running" else None,
                    "seconds": round((self.ended or time.time()) - self.started, 1)}

    def run(self):
        env = dict(os.environ, PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8")
        try:
            self.proc = subprocess.Popen(
                self.argv, cwd=self.cwd, env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE if self.json_out else subprocess.STDOUT,
                universal_newlines=True, encoding="utf-8", errors="replace", bufsize=1)
        except OSError as e:
            self.add("could not start: %s" % e)
            self._finish(127)
            return
        out = []
        if self.json_out:
            t = threading.Thread(target=self._pump, args=(self.proc.stderr,), daemon=True)
            t.start()
            out.append(self.proc.stdout.read())
            t.join()
        else:
            self._pump(self.proc.stdout)
        code = self.proc.wait()
        if self.json_out:
            text = "".join(out)
            try:
                self.result = json.loads(text) if text.strip() else None
            except ValueError:
                for line in text.splitlines():
                    self.add(line)
        if code == 1 and self.soft and self._soft_ok():
            self.note = self.soft[2]
            code_status = "done"
        else:
            code_status = None
        self._finish(code, code_status)

    def _soft_ok(self):
        kind, arg, _ = self.soft
        if kind == "json":
            return self.result is not None
        if kind == "written":
            try:
                return os.path.getmtime(os.path.join(self.cwd, "trader", arg)) >= self.started - 1
            except OSError:
                return False
        if kind == "text":
            with self.lock:
                return any(re.search(arg, line) for line in self.lines[-5:])
        return False

    def _pump(self, stream):
        for line in iter(stream.readline, ""):
            self.add(line)
        stream.close()

    def _finish(self, code, status=None):
        with self.lock:
            self.code = code
            if self.status == "stopping":
                self.status = "stopped"
            else:
                self.status = status or ("done" if code == 0 else "failed")
            self.ended = time.time()

    def stop(self):
        with self.lock:
            if self.status != "running" or not self.proc:
                return False
            self.status = "stopping"
        self.proc.terminate()
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        return True


class App(object):
    """What the server knows: the folders, the mode and the jobs."""

    def __init__(self, workdir):
        self.workdir = os.path.abspath(os.path.expanduser(workdir))
        self.mode = "live"
        self.jobs = {}
        self.current = None  # the one long job that may write to trader/
        self.lock = threading.Lock()
        for mode in ("live", "demo"):
            self.ensure(mode)

    def cwd(self, mode=None):
        mode = mode or self.mode
        return os.path.join(self.workdir, ".demo") if mode == "demo" else self.workdir

    def trader(self, mode=None):
        return os.path.join(self.cwd(mode), "trader")

    def ensure(self, mode):
        t = self.trader(mode)
        os.makedirs(t, exist_ok=True)
        cfg = os.path.join(t, "config.json")
        if not os.path.exists(cfg):
            shutil.copyfile(EXAMPLE_CONFIG, cfg)

    def busy(self):
        j = self.current
        return j if j is not None and j.status in ("running", "stopping") else None

    def start(self, action, params):
        spec = ACTIONS.get(action)
        if spec is None:
            raise BadParam("unknown action %r" % action)
        argv = build_argv(action, params, self.mode == "demo")
        with self.lock:
            if not spec.get("quick") and self.busy():
                return None, "another job is running (%s); stop it or wait" % self.busy().action
            job = Job(action, argv, self.cwd(), bool(spec.get("json")), spec.get("soft"))
            self.jobs[job.id] = job
            if not spec.get("quick"):
                self.current = job
            # keep the last 50 jobs
            for old in sorted(self.jobs.values(), key=lambda j: j.started)[:-50]:
                if old.status not in ("running", "stopping"):
                    del self.jobs[old.id]
        threading.Thread(target=job.run, daemon=True).start()
        return job, None

    def set_mode(self, mode):
        if mode not in ("live", "demo"):
            raise BadParam("mode is live or demo")
        with self.lock:
            if self.busy():
                return "a job is running; stop it first"
            self.mode = mode
        self.ensure(mode)
        return None

    # -------------------------------------------------- state files
    FILES = {
        "watchlist": "watchlist.json", "entry": "entry.json", "plan": "plan.json",
        "timemachine": "timemachine.json", "orders": "orders.json", "risk": "state/risk.json",
        "alerts": "alerts.json", "config": "config.json", "prices": "prices.json",
        "portfolio": "portfolio.json",
    }

    def state(self):
        t = self.trader()
        files = {}
        for key, rel in self.FILES.items():
            path = os.path.join(t, rel)
            try:
                with open(path, encoding="utf-8") as fh:
                    doc = json.load(fh)
                mtime = os.path.getmtime(path)
            except (OSError, ValueError):
                continue
            if key == "timemachine" and isinstance(doc, dict) and isinstance(doc.get("mc"), dict):
                doc["mc"]["sample_paths"] = (doc["mc"].get("sample_paths") or [])[:40]
            files[key] = {"doc": doc, "mtime": mtime}
        busy = self.busy()
        return {"mode": self.mode, "workdir": self.cwd(), "trader": t, "files": files,
                "running": busy.view(len(busy.lines)) if busy else None,
                "sec_user_agent_env": bool(os.environ.get("SEC_USER_AGENT"))}

    def save_config(self, doc):
        if not isinstance(doc, dict):
            raise BadParam("the config is a JSON object")
        with open(EXAMPLE_CONFIG, encoding="utf-8") as fh:
            example = json.load(fh)
        for k, v in doc.items():
            if not isinstance(k, str) or not re.match(r"^[a-z][a-z0-9_]{0,40}$", k):
                raise BadParam("bad key %r" % k)
            ref = example.get(k)
            if isinstance(ref, bool):
                if not isinstance(v, bool):
                    raise BadParam("%s: true or false" % k)
            elif isinstance(ref, (int, float)):
                if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0:
                    raise BadParam("%s: a number, 0 or more" % k)
            elif isinstance(ref, list):
                if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
                    raise BadParam("%s: a list of text" % k)
            elif isinstance(ref, str):
                if not isinstance(v, str) or len(v) > 200:
                    raise BadParam("%s: text" % k)
                if re.match(r"^(no_entries_|flat_by)", k) and not HHMM_RE.match(v):
                    raise BadParam("%s: HH:MM" % k)
            elif not isinstance(v, (str, int, float, bool, list, type(None))):
                raise BadParam("%s: a plain value" % k)
        path = os.path.join(self.trader(), "config.json")
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, indent=2)
            fh.write("\n")
        os.replace(tmp, path)


# ---------------------------------------------------------------- HTTP
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}
CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
       "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")


class Handler(BaseHTTPRequestHandler):
    server_version = "TraderUI/1"
    app = None  # set by serve()

    def log_message(self, fmt, *args):  # quiet: only errors
        if args and str(args[1] if len(args) > 1 else "").startswith(("4", "5")):
            sys.stderr.write("%s %s\n" % (self.command, fmt % args))

    # ---------------------------------------------- guards
    def _host_ok(self):
        port = self.server.server_address[1]
        host = (self.headers.get("Host") or "").lower()
        return host in ("127.0.0.1:%d" % port, "localhost:%d" % port)

    def _write_ok(self):
        if self.headers.get(UI_HEADER) != "1":
            return False
        origin = self.headers.get("Origin")
        if origin:
            port = self.server.server_address[1]
            return origin in ("http://127.0.0.1:%d" % port, "http://localhost:%d" % port)
        return True

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.end_headers()
        self.wfile.write(body)

    def _error(self, code, msg):
        self._send(code, {"error": msg})

    def _body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if n < 0 or n > MAX_BODY:
            raise BadParam("body too large")
        raw = self.rfile.read(n) if n else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:
            raise BadParam("body is not JSON")

    # ---------------------------------------------- routes
    def do_GET(self):
        if not self._host_ok():
            return self._error(403, "bad Host header")
        url = urlparse(self.path)
        if url.path in STATIC_FILES:
            name, ctype = STATIC_FILES[url.path]
            try:
                with open(os.path.join(STATIC, name), "rb") as fh:
                    return self._send(200, fh.read(), ctype)
            except OSError:
                return self._error(404, "missing %s" % name)
        if url.path == "/api/state":
            return self._send(200, self.app.state())
        if url.path == "/api/actions":
            return self._send(200, {k: {"params": sorted(v["params"]), "quick": bool(v.get("quick"))}
                                    for k, v in ACTIONS.items()})
        m = re.match(r"^/api/jobs/([0-9a-f]{12})$", url.path)
        if m:
            job = self.app.jobs.get(m.group(1))
            if not job:
                return self._error(404, "no such job")
            try:
                since = max(0, int(parse_qs(url.query).get("since", ["0"])[0]))
            except ValueError:
                since = 0
            return self._send(200, job.view(since))
        return self._error(404, "not found")

    def do_POST(self):
        if not self._host_ok():
            return self._error(403, "bad Host header")
        if not self._write_ok():
            return self._error(403, "refused: requests come from this page only (%s header, same origin)" % UI_HEADER)
        url = urlparse(self.path)
        try:
            body = self._body()
            if url.path == "/api/run":
                if not isinstance(body, dict):
                    raise BadParam("body is an object")
                job, busy = self.app.start(body.get("action"), body.get("params"))
                if busy:
                    return self._error(409, busy)
                return self._send(200, job.view())
            m = re.match(r"^/api/jobs/([0-9a-f]{12})/stop$", url.path)
            if m:
                job = self.app.jobs.get(m.group(1))
                if not job:
                    return self._error(404, "no such job")
                return self._send(200, {"stopped": job.stop()})
            if url.path == "/api/mode":
                err = self.app.set_mode((body or {}).get("mode") if isinstance(body, dict) else None)
                if err:
                    return self._error(409, err)
                return self._send(200, self.app.state())
            if url.path == "/api/config":
                self.app.save_config(body)
                return self._send(200, {"saved": True})
        except BadParam as e:
            return self._error(400, str(e))
        except Exception as e:  # a bug here should answer, not drop the connection
            sys.stderr.write("webui: %s: %r\n" % (url.path, e))
            return self._error(500, "server error: %s" % e)
        return self._error(404, "not found")


def serve(workdir, port, open_browser=True):
    app = App(workdir)
    Handler.app = app
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    httpd.daemon_threads = True
    url = "http://127.0.0.1:%d/" % httpd.server_address[1]
    print("Day Trader UI on %s" % url)
    print("Working folder: %s (trader/ files land here; the demo uses %s)" % (app.workdir, app.cwd("demo")))
    print("This page never places orders. Ctrl+C to stop.")
    sys.stdout.flush()
    if open_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        for job in list(app.jobs.values()):
            job.stop()
        httpd.server_close()


def main(argv=None):
    ap = argparse.ArgumentParser(description="Local web UI for the Day Trader skill pack.")
    ap.add_argument("--workdir", default=os.environ.get("TRADER_WORKDIR", "~/day-trader"),
                    help="folder whose trader/ subfolder holds your files (default ~/day-trader)")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true", help="do not open a browser tab")
    a = ap.parse_args(argv)
    serve(a.workdir, a.port, not a.no_browser)


if __name__ == "__main__":
    main()

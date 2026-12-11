"""The local web UI (webui/server.py): what it may run, how it checks input, and
the README's TSLA trade end to end through its HTTP API, offline."""

import http.client
import json
import os
import re
import shutil
import tempfile
import threading
import time
import unittest

from _load import ROOT
import importlib.util

spec = importlib.util.spec_from_file_location("trader_webui", os.path.join(ROOT, "webui", "server.py"))
web = importlib.util.module_from_spec(spec)
spec.loader.exec_module(web)


def argv_tail(name, params=None, demo=False):
    """The argv after `python3 <script>`, with the repo path shortened."""
    return [a.replace(ROOT + os.sep, "") for a in web.build_argv(name, params or {}, demo)[2:]]


class Argv(unittest.TestCase):
    def test_only_the_table_runs(self):
        with self.assertRaises(web.BadParam):
            web.build_argv("rm", {}, False)
        with self.assertRaises(web.BadParam):
            web.build_argv("entry_check", {"symbol": "TSLA", "offline": "/etc"}, False)

    def test_the_broker_can_only_show(self):
        broker = [k for k, v in web.ACTIONS.items() if "trader-broker" in v["script"]]
        self.assertEqual(broker, ["tickets"])
        self.assertEqual(web.ACTIONS["tickets"]["args"][0], "show")
        self.assertFalse(web.ACTIONS["tickets"]["params"])
        for v in web.ACTIONS.values():
            for word in ("approve", "result", "fill", "flatten"):
                self.assertNotIn(word, v["args"])

    def test_tickers_are_checked(self):
        for bad in ("TSLA; rm -rf /", "$(id)", "--offline", "", "TOOLONGTICKER1"):
            with self.assertRaises(web.BadParam, msg=bad):
                web.build_argv("entry_check", {"symbol": bad}, False)
        self.assertEqual(argv_tail("entry_check", {"symbol": " tsla "}), ["check", "TSLA", "--write"])
        self.assertEqual(argv_tail("news", {"tickers": "aapl, KO ko"}), ["--json", "--tickers", "AAPL", "KO"])
        self.assertEqual(argv_tail("scan_orb", {"symbols": ["tsla", "brk.b"]}),
                         ["orb", "--show", "25", "--symbols", "TSLA,BRK.B"])

    def test_numbers_times_and_rules(self):
        self.assertEqual(argv_tail("exit_plan", {"stop": "or-mid", "target": "1.5R", "flat_by": "15:30"}),
                         ["plan", "--stop", "or-mid", "--target", "1.5R", "--flat-by", "15:30", "--write"])
        for params in ({"stop": "or-mid; ls"}, {"target": "1R --write /etc/x"}, {"flat_by": "25:00"}):
            with self.assertRaises(web.BadParam, msg=params):
                web.build_argv("exit_plan", params, False)
        with self.assertRaises(web.BadParam):
            web.build_argv("timemachine", {"replays": 10 ** 9}, False)
        with self.assertRaises(web.BadParam):
            web.build_argv("timemachine", {"replays": "many"}, False)
        self.assertEqual(argv_tail("timemachine", {"replays": 500, "seed": 7}),
                         ["run", "--replays", "500", "--seed", "7", "--write"])

    def test_alerts_take_exactly_one_trigger(self):
        with self.assertRaises(web.BadParam):
            web.build_argv("alerts_add", {"symbol": "TSLA"}, False)
        with self.assertRaises(web.BadParam):
            web.build_argv("alerts_add", {"symbol": "TSLA", "above": 1, "below": 2}, False)
        self.assertEqual(argv_tail("alerts_add", {"symbol": "TSLA", "above": 370.04}),
                         ["add", "--symbol", "TSLA", "--above", "370.04"])

    def test_demo_pins_saved_data_and_the_clock(self):
        tail = argv_tail("entry_check", {"symbol": "TSLA"}, demo=True)
        self.assertIn("--offline", tail)
        self.assertEqual(tail[tail.index("--now") + 1], "2026-10-19 10:15")
        self.assertEqual(tail[-1], "--write")
        # a user flag wins over the demo's default, but --now and --offline stay
        tail = argv_tail("scan_orb", {"min_price": 5}, demo=True)
        self.assertEqual(tail.count("--min-price"), 1)
        self.assertEqual(tail[tail.index("--min-price") + 1], "5.0")
        self.assertIn("--offline", tail)
        for name, spec in web.ACTIONS.items():
            for a in spec.get("demo", []):
                if a.startswith(os.sep):
                    self.assertTrue(os.path.exists(a), "%s demo file %s" % (name, a))


class Server(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.app = web.App(cls.tmp)
        web.Handler.app = cls.app
        web.Handler.log_message = lambda *a: None  # keep the test output clean
        cls.httpd = web.ThreadingHTTPServer(("127.0.0.1", 0), web.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def call(self, method, path, body=None, headers=None):
        h = {"Host": "127.0.0.1:%d" % self.port, "Content-Type": "application/json", "X-Trader-UI": "1"}
        h.update(headers or {})
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        c.request(method, path, None if body is None else json.dumps(body), h)
        r = c.getresponse()
        raw = r.read()
        c.close()
        try:
            return r.status, json.loads(raw)
        except ValueError:
            return r.status, raw

    def run_action(self, action, params=None):
        code, job = self.call("POST", "/api/run", {"action": action, "params": params or {}})
        self.assertEqual(code, 200, job)
        for _ in range(600):
            code, v = self.call("GET", "/api/jobs/%s" % job["id"])
            if v["status"] not in ("running", "stopping"):
                return v
            time.sleep(0.05)
        self.fail("%s never finished" % action)

    def test_guards(self):
        self.assertEqual(self.call("GET", "/api/state", headers={"Host": "evil.example:%d" % self.port})[0], 403)
        self.assertEqual(self.call("POST", "/api/run", {"action": "clock"}, {"X-Trader-UI": "0"})[0], 403)
        self.assertEqual(self.call("POST", "/api/run", {"action": "clock"}, {"Origin": "http://evil.example"})[0], 403)
        self.assertEqual(self.call("GET", "/../server.py")[0], 404)
        code, page = self.call("GET", "/")
        self.assertEqual(code, 200)
        self.assertIn(b"<!DOCTYPE html>", page)
        self.assertEqual(self.call("POST", "/api/config", {"paper": "yes"})[0], 400)
        self.assertEqual(self.call("POST", "/api/config", {"flat_by": "4pm"})[0], 400)
        self.assertEqual(self.call("POST", "/api/mode", {"mode": "real-money"})[0], 400)

    def test_the_readme_trade_through_the_api(self):
        self.assertEqual(self.call("POST", "/api/mode", {"mode": "demo"})[0], 200)
        try:
            for action, params in (("entry_check", {"symbol": "TSLA"}), ("exit_plan", {"stop": "or-mid", "target": "1R"}),
                                   ("timemachine", {}), ("budget", {}), ("risk", {})):
                v = self.run_action(action, params)
                self.assertEqual(v["status"], "done", (action, v["lines"][-5:]))
            files = self.call("GET", "/api/state")[1]["files"]
            self.assertEqual(files["entry"]["doc"]["status"], "triggered")
            plan = files["plan"]["doc"]
            self.assertEqual((plan["entry"], plan["stop"], plan["target"]), (364.18, 358.32, 370.04))
            mc = files["timemachine"]["doc"]["mc"]
            self.assertEqual((mc["p_target"], mc["p_stop"], mc["p_neither"]), (0.2938, 0.2548, 0.4514))
            self.assertLessEqual(len(mc["sample_paths"]), 40)  # trimmed for the page
            self.assertEqual(files["orders"]["doc"]["orders"][0]["qty"], "8")
            self.assertEqual(files["risk"]["doc"]["pass"], 1)
            tickets = self.run_action("tickets")
            self.assertEqual(tickets["result"][0]["tool_input"]["stop_loss_stop_price"], "358.32")
            self.assertTrue(tickets["result"][0]["ready"])
            # "nothing rang" exits 1 but is an answer, not a failure
            self.assertEqual(self.run_action("alerts_from_plan")["status"], "done")
            v = self.run_action("alerts_check")
            self.assertEqual((v["status"], v["code"], v["note"]), ("done", 1, "nothing rang"))
            # a real error stays a failure
            v = self.run_action("entry_check", {"symbol": "NVDA"})
            self.assertEqual(v["status"], "failed")
            # the demo keeps its own folder
            self.assertTrue(os.path.isfile(os.path.join(self.tmp, ".demo", "trader", "plan.json")))
            self.assertFalse(os.path.exists(os.path.join(self.tmp, "trader", "plan.json")))
        finally:
            self.call("POST", "/api/mode", {"mode": "live"})

    def test_config_round_trip(self):
        cfg = self.call("GET", "/api/state")[1]["files"]["config"]["doc"]
        self.assertIs(cfg["paper"], True)
        cfg["max_loss_per_trade_usd"] = 40
        self.assertEqual(self.call("POST", "/api/config", cfg)[0], 200)
        self.assertEqual(self.call("GET", "/api/state")[1]["files"]["config"]["doc"]["max_loss_per_trade_usd"], 40)


class Static(unittest.TestCase):
    def test_no_em_dashes_and_no_inline_script(self):
        for name in os.listdir(os.path.join(ROOT, "webui", "static")):
            with open(os.path.join(ROOT, "webui", "static", name), encoding="utf-8") as fh:
                text = fh.read()
            self.assertNotIn("\u2014", text, name)
            if name.endswith(".html"):
                self.assertNotRegex(text, r"<script>(?!</script>)|\son[a-z]+=\"", name)  # the CSP forbids both

    def test_the_page_never_writes_html_from_data(self):
        with open(os.path.join(ROOT, "webui", "static", "app.js"), encoding="utf-8") as fh:
            src = fh.read()
        self.assertNotRegex(src, r"\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write")
        self.assertNotIn("eval(", src)


if __name__ == "__main__":
    unittest.main()

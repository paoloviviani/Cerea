"""The `tools` module (code mode, ADR 0141) and the daemon's clock around it, standard library only.

A thread plays the chat: it reads request files from the bridge folder (MCP JSON-RPC requests, ADR
0166) and writes JSON-RPC responses with MCP tool results.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
TMP = tempfile.mkdtemp(prefix="tools-test-")
os.environ.setdefault("EXECD_OUTPUT_ROOT", os.path.join(TMP, "output"))
os.environ.setdefault("EXECD_MOUNT_ROOT", os.path.join(TMP, "data"))
os.environ.setdefault("EXECD_CWD", TMP)
sys.path.insert(0, str(HERE))
import cerea_tools  # noqa: E402
import execd  # noqa: E402

RUN = "run1"


#: Responses the chat's run tool server wrote (runTools/golden.spec.ts generates the file, and fails
#: when it is stale): the stand-in chat answers with these, so this module is tested against the
#: server's own output and not against answers built by hand.
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "run_tool_responses.json")) as _f:
    GOLDEN = json.load(_f)


def golden(case: str, request: dict | None = None) -> dict:
    """The golden response of `case`, under the request's id (the server answers under the one it got)."""
    return {**json.loads(json.dumps(GOLDEN[case]["response"])), **({"id": request["id"]} if request else {})}


def text(request: dict) -> dict:
    """An answer with only text, "plain"."""
    return golden("text_only", request)


class FakeChat:
    """Answers each request with `answer(request)` after `delay` seconds, `max_parallel` at a time."""

    def __init__(self, bridge: str, answer, delay: float = 0.0):
        self.bridge, self.answer, self.delay = bridge, answer, delay
        self.stop = threading.Event()
        self.seen: list[dict] = []
        self.concurrent = 0
        self.peak = 0
        self.lock = threading.Lock()
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.handled: set[str] = set()

    def start(self):
        self.thread.start()
        return self

    def loop(self):
        while not self.stop.is_set():
            for name in sorted(os.listdir(self.bridge)):
                if name.startswith("req-") and name not in self.handled:
                    self.handled.add(name)
                    threading.Thread(target=self.serve, args=(name,), daemon=True).start()
            time.sleep(0.01)

    def serve(self, name: str):
        with open(os.path.join(self.bridge, name), "rb") as f:
            request = json.loads(f.read())
        with self.lock:
            self.seen.append(request)
            self.concurrent += 1
            self.peak = max(self.peak, self.concurrent)
        time.sleep(self.delay)
        reply = self.answer(request)
        if reply is not None and "jsonrpc" not in reply:
            raise AssertionError(f"the stand-in chat must answer in JSON-RPC: {reply}")
        with self.lock:
            self.concurrent -= 1
        res = os.path.join(self.bridge, name.replace("req-", "res-"))
        with open(res + ".tmp", "wb") as f:
            f.write(json.dumps(reply).encode())
        os.replace(res + ".tmp", res)


class Tools(unittest.TestCase):
    def setUp(self):
        self.bridge = tempfile.mkdtemp(prefix="bridge-", dir=TMP)
        cerea_tools.BRIDGE_DIR = self.bridge
        self.i = execd.Interpreter()
        with open(os.path.join(self.bridge, "active"), "w") as f:
            f.write(RUN)
        self.chat: FakeChat | None = None

    def tearDown(self):
        if self.chat:
            self.chat.stop.set()

    def run_code(self, code: str, timeout: float = 10, bridge: str | None = RUN):
        # Each run has its own id, as the chat makes one per run: request files are never reused.
        if bridge == RUN:
            self.n = getattr(self, "n", 0) + 1
            bridge = f"{RUN}-{self.n}"
            with open(os.path.join(self.bridge, "active"), "w") as f:
                f.write(bridge)
        return self.i.run(code, timeout, None, None, bridge)

    def serve(self, answer, delay=0.0):
        if self.chat:
            self.chat.stop.set()
        self.chat = FakeChat(self.bridge, answer, delay).start()
        return self.chat

    def call_golden(self, case: str) -> dict:
        """`tools.call` of the golden case, answered with its golden response: what the model gets."""
        chat = self.serve(lambda r: golden(case, r))
        r = self.run_code(f"x = tools.call('{case}'); print(repr(x))")
        self.assertTrue(r["ok"], r)
        # The request the client sends is the one the golden response was made for.
        sent = {k: v for k, v in chat.seen[0].items() if k != "id"}
        self.assertEqual(sent, {k: v for k, v in GOLDEN[case]["request"].items() if k != "id"})
        return r

    def test_call_returns_structured_content_or_text(self):
        self.assertEqual(self.call_golden("structured_object")["stdout"], "{'n': 2}\n")
        self.assertEqual(self.call_golden("text_only")["stdout"], "'plain'\n")

    def test_a_structured_result_that_is_not_an_object_comes_back_as_it_was(self):
        self.assertEqual(self.call_golden("structured_list")["stdout"], "[1, 2, 3]\n")
        # 0 is a result, not an absent one.
        self.assertEqual(self.call_golden("structured_zero")["stdout"], "0\n")
        # null is no structured result: the model gets the text.
        self.assertEqual(self.call_golden("structured_null")["stdout"], "'t'\n")

    def test_the_request_carries_the_name_and_arguments(self):
        chat = self.serve(lambda r: text(r))
        self.run_code("tools.call('send', to='x', n=3)")
        seen = chat.seen[0]
        self.assertEqual((seen["jsonrpc"], seen["method"]), ("2.0", "tools/call"))
        self.assertEqual((seen["params"]["name"], seen["params"]["arguments"]), ("send", {"to": "x", "n": 3}))
        self.assertIsInstance(seen["id"], int)

    def list_golden(self, case: str) -> list:
        self.serve(lambda r: golden(case, r))
        r = self.run_code("import json; print(json.dumps(tools.list()))")
        self.assertTrue(r["ok"], r)
        return json.loads(r["stdout"])

    def test_list_returns_the_tools_as_the_chat_offered_them(self):
        self.assertEqual(
            self.list_golden("list_with_parameters"),
            [{"name": "t", "description": "d", "parameters": {"type": "object", "properties": {"x": {"type": "number"}}}}],
        )
        # A tool without a schema has no `parameters` key.
        self.assertEqual(self.list_golden("list_without_parameters"), [{"name": "bare", "description": "no schema"}])

    def test_list_gives_the_parameters_unchanged_whatever_their_shape(self):
        self.assertEqual(self.list_golden("list_empty_parameters"), [{"name": "empty", "parameters": {}}])
        self.assertEqual(
            self.list_golden("list_parameters_without_type"),
            [{"name": "untyped", "parameters": {"properties": {"x": {"type": "string"}}}}],
        )
        self.assertEqual(self.list_golden("list_parameters_not_an_object"), [{"name": "odd", "parameters": None}])

    def test_a_protocol_error_is_a_tool_error_with_the_chats_message(self):
        self.serve(lambda r: golden("jsonrpc_error", r))
        r = self.run_code(
            "try:\n    tools.call('a')\nexcept tools.ToolError as e:\n    print(type(e).__name__, e)"
        )
        self.assertEqual(r["stdout"], "ToolError resources/list is not served for a run\n", r)

    def test_errors_become_typed_exceptions_with_the_chats_message(self):
        for kind, cls in (
            ("unavailable", "ToolsUnavailable"),
            ("refused", "ToolRefused"),
            ("declined", "ToolDeclined"),
            ("limit", "ToolLimit"),
            ("failed", "ToolError"),
        ):
            self.serve(lambda r, kind=kind: golden(f"error_{kind}", r))
            r = self.run_code(
                f"try:\n    tools.call('x')\nexcept tools.{cls} as e:\n    print(type(e).__name__, e)"
            )
            self.assertEqual(r["stdout"], f"{cls} msg {kind}\n", r)

    def test_without_a_live_run_the_tools_are_unavailable(self):
        r = self.run_code("tools.call('a')", bridge=None)
        self.assertFalse(r["ok"])
        self.assertIn("ToolsUnavailable", r["error"])

    def test_a_run_that_ends_unblocks_a_waiting_call(self):
        def end_the_run_and_answer_late(request):
            # Ended once the call is here: a fixed delay could end it before the code made the call.
            os.unlink(os.path.join(self.bridge, "active"))
            time.sleep(5)
            return text(request)

        self.serve(end_the_run_and_answer_late)
        r = self.run_code("tools.call('slow')")
        self.assertIn("the run ended", r["error"])

    def test_the_runs_time_limit_stops_while_a_call_waits(self):
        self.serve(lambda r: text(r), delay=1.5)
        r = self.run_code("print(tools.call('slow'))", timeout=1)
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["stdout"], "plain\n")

    def test_code_still_times_out_when_it_loops_between_calls(self):
        self.serve(lambda r: text(r))
        r = self.run_code("tools.call('a')\nwhile True:\n    pass", timeout=1)
        self.assertIsNotNone(r["timeout"])

    def test_per_call_overhead_is_measured(self):
        """Sandbox-side file round trip only (the stand-in chat polls every 10 ms). The chat side's
        manager latency is measured on a real stack by the evaluation, not here."""
        self.serve(lambda r: text(r))
        r = self.run_code(
            "import time\n"
            "t = time.perf_counter()\n"
            "for i in range(40): tools.call('a', i=i)\n"
            "print((time.perf_counter() - t) / 40 * 1000)\n",
            timeout=30,
        )
        self.assertTrue(r["ok"], r)
        per_call_ms = float(r["stdout"].strip())
        print(f"\n[overhead] sequential call: {per_call_ms:.1f} ms")
        self.assertLess(per_call_ms, 250)

    def test_calls_overlap(self):
        chat = self.serve(lambda r: text(r), delay=0.4)
        started = time.monotonic()
        r = self.run_code(
            "import asyncio\n"
            "async def main():\n"
            "    return await asyncio.gather(*[tools.acall(f'n{i}') for i in range(4)])\n"
            "print(asyncio.run(main()))"
        )
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["stdout"], "['plain', 'plain', 'plain', 'plain']\n")
        self.assertGreaterEqual(chat.peak, 3)
        self.assertLess(time.monotonic() - started, 1.4)

    def test_a_request_for_another_run_is_not_this_runs(self):
        # The daemon names the run; code cannot answer to another one.
        chat = self.serve(lambda r: text(r))
        self.run_code("tools.call('a')", bridge="other")
        self.assertEqual(chat.seen, [])

    def test_oversized_arguments_are_refused_before_they_are_written(self):
        r = self.run_code("tools.call('a', blob='x' * 1_000_000)")
        self.assertIn("ToolLimit", r["error"])
        self.assertEqual([n for n in os.listdir(self.bridge) if n.startswith("req-")], [])

    def test_the_tools_name_is_there_without_an_import(self):
        self.assertEqual(self.run_code("tools.__name__")["result"], "cerea_tools")
        self.assertEqual(self.run_code("import tools; tools.__name__")["ok"], True)


class BridgeWait(unittest.TestCase):
    def test_wait_prints_the_request_and_ends_with_the_run(self):
        import subprocess

        bridge = tempfile.mkdtemp(prefix="bridge-", dir=TMP)
        env = {**os.environ, "EXECD_BRIDGE_DIR": bridge}
        with open(os.path.join(bridge, "active"), "w") as f:
            f.write("r")
        with open(os.path.join(bridge, "req-r-1.json"), "w") as f:
            f.write('{"jsonrpc": "2.0",\n "id": 1, "method": "tools/list"}')
        out = subprocess.run([sys.executable, str(HERE / "bridge.py"), "wait", "r", "1", "5"], env=env, capture_output=True)
        self.assertEqual((out.returncode, json.loads(out.stdout)["method"]), (0, "tools/list"))
        out = subprocess.run([sys.executable, str(HERE / "bridge.py"), "wait", "r", "2", "0.2"], env=env, capture_output=True)
        self.assertEqual(out.returncode, 3)
        os.unlink(os.path.join(bridge, "active"))
        out = subprocess.run([sys.executable, str(HERE / "bridge.py"), "wait", "r", "2", "5"], env=env, capture_output=True)
        self.assertEqual(out.returncode, 4)


if __name__ == "__main__":
    unittest.main()

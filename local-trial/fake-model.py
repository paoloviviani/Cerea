#!/usr/bin/env python3
"""Stand-in for llama-server on machines that cannot run it: same address, same key, fixed answer."""
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
port = int(sys.argv[sys.argv.index("--port") + 1]); key = os.environ["STANDIN_KEY"]
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body, kind="application/json"):
        self.send_response(code); self.send_header("content-type", kind); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        ok = self.headers.get("authorization") == "Bearer " + key
        self.send(200 if ok else 401, b'{"data":[{"id":"org/standin","object":"model"}]}')
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if self.headers.get("authorization") != "Bearer " + key: return self.send(401, b"{}")
        base = {"id": "x", "created": int(time.time()), "model": "local-model"}; use = {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}
        if not body.get("stream"):
            return self.send(200, json.dumps({**base, "object": "chat.completion", "usage": use, "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "Standin Rome"}}]}).encode())
        c = [{**base, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"role": "assistant", "content": "Standin Rome"}, "finish_reason": None}]},
             {**base, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}, {**base, "object": "chat.completion.chunk", "choices": [], "usage": use}]
        self.send(200, ("".join(f"data: {json.dumps(x)}\n\n" for x in c) + "data: [DONE]\n\n").encode(), "text/event-stream")
ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()

"""Scripted OpenAI Chat Completions server for driving pi/oppi deterministically.

usage: python mock_llm.py PORT SCRIPT.json RECORD_DIR

SCRIPT.json is a list of assistant turns, served in order (one per request):
  {"tool_calls": [{"name": "bash", "arguments": {...}}, ...]}   or   {"content": "final answer"}
Optional turn keys:
  "error": {"message": "...", "status": 400}   -> answer with an HTTP error instead of a completion
  "finish": "length"                            -> finish_reason "length"
  "completion_tokens": n                       -> usage.completion_tokens (default 99999 for a length stop, else 10)
  "thinking": "..."                             -> reasoning_content (a thinking block, no text)
Every request body is saved to RECORD_DIR/req-<n>.json. Streaming (SSE) and non-streaming are both supported.
"""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT, SCRIPT, RECORD = int(sys.argv[1]), json.loads(Path(sys.argv[2]).read_text()), Path(sys.argv[3])
RECORD.mkdir(parents=True, exist_ok=True)
lock = threading.Lock()
state = {"n": 0}


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"data": [{"id": "mock"}]}).encode())

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        with lock:
            n = state["n"]
            state["n"] += 1
        (RECORD / f"req-{n:03d}.json").write_text(json.dumps(body, indent=1))
        turn = SCRIPT[n] if n < len(SCRIPT) else {"content": "done"}
        if turn.get("error"):
            err = turn["error"]
            status = err.get("status", 400)
            payload = json.dumps({"error": {"message": err.get("message", "invalid_request_error"), "type": "invalid_request_error"}}).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        calls = [
            {"index": i, "id": f"call_{n}_{i}", "type": "function",
             "function": {"name": c["name"], "arguments": c["arguments"] if isinstance(c["arguments"], str) else json.dumps(c["arguments"])}}
            for i, c in enumerate(turn.get("tool_calls", []))
        ]
        finish = turn.get("finish", "tool_calls" if calls else "stop")
        usage = {"prompt_tokens": len(json.dumps(body)) // 4,
                 "completion_tokens": turn.get("completion_tokens", 99_999 if finish == "length" else 10),
                 "total_tokens": len(json.dumps(body)) // 4 + 10}
        if body.get("stream"):
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            delta = {"role": "assistant"}
            if turn.get("thinking"):
                delta["reasoning_content"] = turn["thinking"]
            if turn.get("content"):
                delta["content"] = turn["content"]
            if calls:
                delta["tool_calls"] = calls
            for chunk in ({"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                          {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
                          {"choices": [], "usage": usage}):
                chunk.update(id=f"m{n}", object="chat.completion.chunk", model="mock")
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            msg = {"role": "assistant", "content": turn.get("content")}
            if turn.get("thinking"):
                msg["reasoning_content"] = turn["thinking"]
            if calls:
                msg["tool_calls"] = [{k: v for k, v in c.items() if k != "index"} for c in calls]
            out = {"id": f"m{n}", "object": "chat.completion", "model": "mock",
                   "choices": [{"index": 0, "message": msg, "finish_reason": finish}], "usage": usage}
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(out).encode())


ThreadingHTTPServer(("0.0.0.0", PORT), H).serve_forever()

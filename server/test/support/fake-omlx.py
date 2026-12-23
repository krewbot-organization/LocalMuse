"""Private service for fault injection in KrewBot's device RPC tests only."""
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def arg(name):
    return sys.argv[sys.argv.index(name) + 1]


base = Path(arg("--base-path"))
assert base == Path.home() / ".omlx"
assert os.environ["HF_HUB_OFFLINE"] == "1"
assert "KREWBOT_UPDATE_CHANNEL" not in os.environ
assert os.environ["OMLX_API_KEY"] not in sys.argv
assert sys.flags.isolated and sys.flags.dont_write_bytecode
assert arg("--max-concurrent-requests") in {"1", "2"}
assert "--no-hf-cache" in sys.argv and "--headless" in sys.argv
settings = json.loads((base / "model_settings.json").read_text())["models"]["weights"]
assert settings["trust_remote_code"] and settings["max_context_window"] in (49152, 65536)
weights = Path(arg("--model-dir")) / "weights"
assert (weights / "tokenizer.py").read_text() == "reviewed"
assert not (weights / "extra.py").exists()
cache = Path(arg("--paged-ssd-cache-dir"))
cache.mkdir(exist_ok=True)
(cache / "window").write_text(str(settings["max_context_window"]))
(cache / "concurrency").write_text(arg("--max-concurrent-requests"))
(cache / "guard").write_text(arg("--memory-guard") if "--memory-guard" in sys.argv else "default")


class Service(BaseHTTPRequestHandler):
    def reply(self, body, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        if self.headers.get("Authorization") != "Bearer " + os.environ["OMLX_API_KEY"]:
            return self.reply({}, 401)
        if self.path == "/v1/models":
            return self.reply({"data": [{"id": "weights"}]})
        if self.path == "/v1/models/weights/load":
            for _ in range(1000):
                if not (cache / "hold-load").exists():
                    break
                time.sleep(.01)
            self.server.loaded = True
            return self.reply({"model_id": "weights"})
        if not self.server.loaded:
            return self.reply({}, 409)
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert data["model"] == "weights"
        assert not {"cache_prompt", "id_slot"} & data.keys()
        if self.path == "/v1/tokenize":
            if "no-seed-room" in str(data["messages"]) and "Summary of the earlier conversation" in str(data["messages"]):
                return self.reply({"count": 67000})
            if "oversized-framing" in str(data["messages"]):
                return self.reply({"count": 67000 if "stream" in data else 5000})
            if "large-but-fits" in str(data["messages"]) and "stream" not in data:
                return self.reply({"count": 62000 if len(data["messages"]) == 1 else 63500})
            return self.reply({"count": settings["max_context_window"] - 6})
        assert self.path == "/v1/chat/completions"
        if not data["stream"]:
            if (cache / "exit-warming").exists():
                (cache / "exit-warming").unlink()
                os._exit(1)
            if (cache / "hold-warm").exists():
                (cache / "warming").touch()
                for _ in range(1000):
                    if not (cache / "hold-warm").exists():
                        break
                    time.sleep(.01)
            assert data["max_tokens"] == 1
            if any("[KrewBot] Your memory, as this chat started" in str(m.get("content")) for m in data["messages"]):
                (cache / "hydrated").touch()
            if data["messages"][-1].get("content") == "A":
                (cache / "branched").touch()
                if (cache / "fail-second").exists():
                    (cache / "second-erred").touch()
                    return self.reply({"error": "failed second read"}, 400)
                if (cache / "error-in-body").exists():
                    (cache / "second-erred").touch()
                    return self.reply({"error": "failed second read"})
            (cache / "warmed").touch()
            return self.reply({"choices": [{"message": {"content": "."}}], "usage": {"prompt_tokens": 4000, "prompt_tokens_details": {"cached_tokens": 0}}})
        assert data["return_progress"] and data["max_tokens"] <= 6
        prompt = str(data["messages"][-1])
        summary = "For this summary" in prompt
        if summary:
            (cache / "summary-request").touch()
        headings = ["## Objective", "## Requirements", "## Decisions", "## Work State", "### Completed",
                    "### Active", "### Blocked", "## Next Move", "## Relevant Files", "## Important Context"]
        template = "\n\n".join(h + "\n- (none)" for h in headings)
        if "cancel-queued" in prompt:
            (cache / "cancelled-reached").touch()
        if (cache / "hold-summary").exists():
            (cache / "summarizing").touch()
            for _ in range(1000):
                if not (cache / "hold-summary").exists():
                    break
                time.sleep(.01)
        if "hold-slot" in prompt:
            for _ in range(1000):
                if not (cache / "hold").exists():
                    break
                time.sleep(.01)
        if (cache / "persistent-http-refusal").exists():
            return self.reply({"error": {"omlx_code": "prefill_memory_exceeded"}}, 400)
        if not (cache / "refused").exists():
            (cache / "refused").touch()
            return self.reply({"error": {"omlx_code": "prefill_memory_exceeded"}}, 400)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        if (cache / "lost-usage").exists():
            (cache / "lost-usage").unlink()
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            for delta, reason in [({"role": "assistant", "content": "Finished."}, None), ({}, "stop")]:
                event = {"id": "chatcmpl-app", "object": "chat.completion.chunk", "created": 1,
                         "model": "weights", "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                frame = ("data: " + json.dumps(event) + "\n\n").encode()
                self.wfile.write(("%x\r\n" % len(frame)).encode() + frame + b"\r\n")
            self.wfile.flush()
            time.sleep(.1)
            return
        self.end_headers()
        for name in ("truncate", "pause-after-text", "exit-after-text"):
            if not (cache / name).exists():
                continue
            (cache / name).unlink()
            chunk = {"id": "chatcmpl-app", "object": "chat.completion.chunk", "created": 1, "model": "weights",
                     "choices": [{"index": 0, "delta": {"role": "assistant", "content": template + " incomplete" if summary else "Half written..."}, "finish_reason": None}]}
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
            self.wfile.flush()
            if name == "pause-after-text":
                (cache / "writing").touch()
                time.sleep(10)
            if name == "exit-after-text":
                os._exit(1)
            return
        if (cache / "persistent-refusal").exists():
            self.wfile.write(b'data: {"error":{"omlx_code":"prefill_memory_aborted"}}\n\n')
            return
        if (cache / "stream-refusal").exists():
            (cache / "stream-refusal").unlink()
            self.wfile.write(b'data: {"error":{"omlx_code":"prefill_memory_aborted"}}\n\n')
            return
        if (cache / "tool-before-eof").exists():
            (cache / "tool-before-eof").unlink()
            self.wfile.write(b'data: {"choices":[{"delta":{"tool_calls":[{"id":"already-started"}]}}]}\n\n')
            return
        if (cache / "double-crash").exists():
            self.wfile.write(b'data: {"choices":[],"prompt_progress":{"processed":200}}\n\n')
            self.wfile.flush()
            (cache / ("one" if "double one" in prompt else "two")).touch()
            for _ in range(500):
                if (cache / "one").exists() and (cache / "two").exists():
                    (cache / "both-reading").touch()
                    (cache / "double-crash").unlink(missing_ok=True)
                    os._exit(1)
                time.sleep(.01)
            return
        if (cache / "crash-before-output").exists():
            (cache / "crash-before-output").unlink()
            self.wfile.write(b'data: {"choices":[],"prompt_progress":{"processed":200}}\n\n')
            self.wfile.flush()
            os._exit(1)
        for delta, reason in [({"role": "assistant", "content": template if summary else "Recovered."}, None), ({}, "stop")]:
            event = {"id": "chatcmpl-app", "object": "chat.completion.chunk", "created": 1,
                     "model": "weights", "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        cached = 0 if (cache / "cache-miss").exists() else 3000
        usage = {"prompt_tokens": 4000, "completion_tokens": 2, "total_tokens": 4002,
                 "prompt_tokens_details": {"cached_tokens": cached}}
        event = json.dumps({"choices": [], "usage": usage}).encode()
        split = event.index(b"cached_tokens") + 4
        self.wfile.write(b"data: " + event[:split])
        self.wfile.flush()
        self.wfile.write(event[split:] + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")

    do_POST = do_GET


server = ThreadingHTTPServer(("127.0.0.1", int(arg("--port"))), Service)
server.loaded = False
server.serve_forever()

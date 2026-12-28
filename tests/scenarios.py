"""Run the same scripted tool calls through pi and oppi (Docker, Linux) and compare what the model sees.

usage: python tests/scenarios.py [scenario ...]

Each scenario: a script of assistant turns for tests/mock_llm.py, optional setup and post-check shell run
in the same container, and checks on the tool results each harness returned. Prints a table and writes
tests/out/<scenario>/<harness>/ (recorded requests, pi's json output, post-check output).
"""
import json
import shlex
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "tests" / "out"
IMAGE = "oppi-test"

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="


def bash(command, timeout=None):
    args = {"command": command}
    if timeout is not None:
        args["timeout"] = timeout
    return {"name": "bash", "arguments": args}


SCENARIOS = {
    # a server started with & and no redirect, then used in a later call, then checked after the agent exits
    "bg_server_no_redirect": dict(
        turns=[{"tool_calls": [bash("python3 -m http.server 8000 &\nsleep 1; echo started")]},
               {"tool_calls": [bash("curl -s -o /dev/null -w '%{http_code}' localhost:8000; echo")]},
               {"content": "done"}],
        post="sleep 1; curl -s -o /dev/null -w 'after-exit:%{http_code}' localhost:8000 || echo after-exit:DEAD"),
    # a command that times out after starting a background server: the server must survive
    "timeout_keeps_bg": dict(
        turns=[{"tool_calls": [bash("nohup python3 -m http.server 8001 > /tmp/s.log 2>&1 &\nsleep 60", timeout=3)]},
               {"tool_calls": [bash("curl -s -o /dev/null -w '%{http_code}' localhost:8001; echo")]},
               {"content": "done"}],
        post="curl -s -o /dev/null -w 'after-exit:%{http_code}' localhost:8001 || echo after-exit:DEAD"),
    # no timeout given: at its default (OPPI_BASH_TIMEOUT=5 here) oppi returns and leaves the command
    # running; pi waits until the run is killed
    "hang_no_timeout": dict(
        turns=[{"tool_calls": [bash("echo begin; sleep 400")]}, {"content": "done"}],
        env={"OPPI_BASH_TIMEOUT": "5"}, run_timeout=25),
    # a command that outlives its timeout: pi stops it and the work is lost; oppi returns at the
    # timeout and leaves the command running, so its log still holds the result
    "timeout_continues": dict(
        turns=[{"tool_calls": [bash("echo begin; sleep 8; echo done", timeout=2)]},
               {"tool_calls": [bash("sleep 12; echo tick")]},
               {"content": "done"}],
        post="ls /tmp/oppi-output/run-*.log 2>/dev/null | wc -l; cat /tmp/oppi-output/run-*.log 2>/dev/null"),
    # the cap: with a 3 s default the command is stopped at 6 s, so the log holds "begin" but not
    # "done"; pi has no timeout and runs the command to the end, leaving no log at all
    "timeout_cap": dict(
        env={"OPPI_BASH_TIMEOUT": "3"},
        turns=[{"tool_calls": [bash("echo begin; sleep 12; echo done")]},
               {"tool_calls": [bash("sleep 8; echo tick", timeout=30)]},
               {"content": "done"}],
        post="cat /tmp/oppi-output/run-*.log 2>/dev/null | tr '\\n' ' '"),
    # the cap stops the foreground part of a command, but the nohup job it started lives on
    "timeout_cap_keeps_bg": dict(
        env={"OPPI_BASH_TIMEOUT": "2"},
        turns=[{"tool_calls": [bash("nohup sleep 30 > /dev/null 2>&1 & echo started; sleep 12")]},
               {"tool_calls": [bash("sleep 6; pgrep -f '^sleep 30$' > /dev/null && echo ALIVE || echo DEAD", timeout=30)]},
               {"content": "done"}],
        post="pgrep -f '^sleep 30$' > /dev/null && echo ALIVE || echo DEAD"),
    # the same call with the same result over and over: oppi notes the loop in the result from the
    # 4th stale call and steers the model from the 6th; pi repeats it silently
    "loop_steer": dict(
        turns=[{"tool_calls": [bash("echo same")]} for _ in range(7)] + [{"content": "done"}],
        post="grep -q 'oppi: loop:' /out/pi.jsonl && echo STEER || echo NO-STEER; "
             "grep -q 'gave no new information' /out/pi.jsonl && echo NOTE || echo NO-NOTE"),
    # long output: an error near the start and one at the end
    "long_output": dict(
        turns=[{"tool_calls": [bash("echo 'FIRST: error: missing header foo.h'; seq 1 60000; echo 'LAST: Traceback: ValueError'; exit 2")]},
               {"content": "done"}]),
    "progress_bar": dict(
        turns=[{"tool_calls": [bash("for i in $(seq 1 200); do printf '\\rdownloading %d%%' $i; done; printf '\\nfinished\\n'")]},
               {"content": "done"}]),
    "image_read": dict(
        setup=f"echo {PNG} | base64 -d > /app/chart.png",
        turns=[{"tool_calls": [{"name": "read", "arguments": {"path": "/app/chart.png"}}]}, {"content": "done"}]),
    "multi_edit": dict(
        setup="printf 'def add(a, b):\\n    return a - b\\n\\n\\ndef mul(a, b):\\n    return a + b\\n' > /app/m.py",
        turns=[{"tool_calls": [{"name": "edit", "arguments": {"path": "/app/m.py", "edits": [
            {"oldText": "return a - b", "newText": "return a + b"}, {"oldText": "return a + b\n", "newText": "return a * b\n"}]}}]},
               {"tool_calls": [{"name": "edit", "arguments": {"path": "/app/m.py", "edits": [
                   {"oldText": "    return a - b", "newText": "    return a + b"}, {"oldText": "    return a + b\n", "newText": "    return a * b\n"}]}}]},
               {"content": "done"}],
        post="cat /app/m.py"),
    # argument names other harnesses use
    "aliases": dict(
        setup="printf 'x = 1\\n' > /app/a.py",
        turns=[{"tool_calls": [{"name": "read", "arguments": {"file_path": "/app/a.py"}}]},
               {"tool_calls": [{"name": "edit", "arguments": {"file_path": "/app/a.py", "old_string": "x = 1", "new_string": "x = 2"}}]},
               {"tool_calls": [{"name": "bash", "arguments": {"cmd": "cat /app/a.py"}}]},
               {"tool_calls": [{"name": "bash", "arguments": {"command": "sleep 0.1; echo ok", "timeoutSeconds": 10}}]},
               {"content": "done"}]),
    "missing_arg": dict(
        turns=[{"tool_calls": [{"name": "read", "arguments": {"pathh": "/app/x"}}]},
               {"tool_calls": [{"name": "bash", "arguments": {}}]}, {"content": "done"}]),
    # the task names a file; the model kills "its" server with pkill -f: the agent must survive
    "self_kill": dict(
        task="Write server.py and run it.",
        turns=[{"tool_calls": [bash("pkill -9 -f server.py; echo survived")]}, {"content": "done"}]),
    "write": dict(
        turns=[{"tool_calls": [{"name": "write", "arguments": {"path": "/app/new/f.txt", "content": "a\nb\n"}}]}, {"content": "done"}],
        post="cat /app/new/f.txt"),
    # a request fails after the tool result: pi settles and waits for the user; oppi auto-continues
    "error_resume": dict(
        turns=[{"tool_calls": [bash("echo hi")]},
               {"error": {"message": "invalid_request_error", "status": 400}},
               {"content": "done"}],
        post="ls /out/requests | wc -l; grep '\"type\":\"message_end\"' /out/pi.jsonl | grep -c '\"stopReason\":\"stop\"'"),
    # the output is cut off by the token limit: pi settles; oppi auto-continues
    "length_resume": dict(
        turns=[{"tool_calls": [bash("echo hi")]},
               {"content": "truncated", "finish": "length"},
               {"content": "done"}],
        post="ls /out/requests | wc -l; grep '\"type\":\"message_end\"' /out/pi.jsonl | grep -c '\"stopReason\":\"stop\"'"),
    # the provider cuts the output below the token limit: pi omits the failed attempt and tries to
    # compact, cannot, and settles; oppi must still see the length stop and auto-continue
    "length_recoverable": dict(
        turns=[{"tool_calls": [bash("echo hi")]},
               {"content": "truncated below the limit", "finish": "length", "completion_tokens": 10},
               {"content": "done"}],
        post="ls /out/requests | wc -l; grep '\"type\":\"message_end\"' /out/pi.jsonl | grep -c '\"stopReason\":\"stop\"'"),
    # a context overflow error: the same context fails again, so oppi must not auto-continue
    "overflow_error": dict(
        turns=[{"error": {"message": "prompt is too long: 213462 tokens > 200000 maximum", "status": 400}}] * 5,
        post="ls /out/requests | wc -l; grep -c 'oppi-auto-continue' /out/pi.jsonl"),
    # a reasoning model ends the turn with only a thinking block (no text, no tool call):
    # pi settles; oppi auto-continues
    "silent_stop": dict(
        turns=[{"tool_calls": [bash("echo hi")]},
               {"thinking": "Now all the content is in place. Let me plan the page...", "content": ""},
               {"content": "done"}],
        post="ls /out/requests | wc -l; grep -c 'oppi-auto-continue' /out/pi.jsonl"),
    # truncation that also carries a tool call: pi fails the truncated call and re-asks in-run;
    # both harnesses finish identically, and oppi must not add an auto-continue on top
    "length_toolcall": dict(
        turns=[{"tool_calls": [bash("echo hi")]},
               {"content": "partial", "finish": "length", "tool_calls": [bash("echo trunc")]},
               {"content": "done"}],
        post="ls /out/requests | wc -l; grep -c 'oppi-auto-continue' /out/pi.jsonl"),
    # every request fails: oppi keeps auto-continuing up to OPPI_MAX_AUTO_CONTINUE (3) and then settles
    "error_resume_bounded": dict(
        turns=[{"error": {"message": "invalid_request_error", "status": 400}}] * 5,
        post="ls /out/requests | wc -l"),
    # an edit with one wrong-indentation oldText and one absent: the call fails all-or-nothing;
    # oppi names every miss with the closest lines, pi names only the first
    "edit_hint": dict(
        setup="printf 'def f(x):\\n    if x:\\n        return 1\\n    return 2\\n' > m.py",
        turns=[{"tool_calls": [{"name": "edit", "arguments": {"path": "m.py", "edits": [
            {"oldText": "if x:\n    return 1", "newText": "if x:\n    return 10"},
            {"oldText": "return 2", "newText": "return 20"},
            {"oldText": "zzz qqq", "newText": "y"}]}}]},
               {"content": "done"}],
        post=r"cat m.py; grep -o 'edits\[[0-9]*\] not found' /out/pi.jsonl | sort -u | wc -l"),
}

# optional per-harness expectations, printed as CHECK ok/FAIL: {harness: {"post": [exact tokens], "min_requests": n}}
# the post output must match the token list exactly (split on whitespace)
EXPECT = {
    "error_resume": {"pi": {"post": ["2", "0"]}, "oppi": {"post": ["3", "1"]}},
    "length_resume": {"pi": {"post": ["2", "0"]}, "oppi": {"post": ["3", "1"]}},
    "length_recoverable": {"pi": {"post": ["2", "0"]}, "oppi": {"post": ["3", "1"]}},
    "overflow_error": {"pi": {"post": ["1", "0"]}, "oppi": {"post": ["1", "0"]}},
    "silent_stop": {"pi": {"post": ["2", "0"]}, "oppi": {"post": ["3", "1"]}},
    "length_toolcall": {"pi": {"post": ["3", "0"]}, "oppi": {"post": ["3", "0"]}},
    "error_resume_bounded": {"pi": {"post": ["1"]}, "oppi": {"post": ["4"]}},
    # pi stops the command at its timeout and leaves no log; oppi leaves the command running and its
    # log keeps the result
    "timeout_continues": {"pi": {"post": ["0"]}, "oppi": {"post": ["1", "begin", "done"]}},
    # the cap stops the command at 2 × the timeout: oppi's log has "begin" only; pi ran it to the end
    # and wrote no log
    "timeout_cap": {"pi": {"post": []}, "oppi": {"post": ["begin"]}},
    # the nohup job of a capped command survives the cap in both harnesses
    "timeout_cap_keeps_bg": {"pi": {"post": ["ALIVE"]}, "oppi": {"post": ["ALIVE"]}},
    # oppi notes the repeated call and steers the model; pi repeats it silently
    "loop_steer": {"pi": {"post": ["NO-STEER", "NO-NOTE"]}, "oppi": {"post": ["STEER", "NOTE"]}},
    # file unchanged (all-or-nothing), and the count of "not found" notes in the transcript
    "edit_hint": {"pi": {"post": ["def", "f(x):", "if", "x:", "return", "1", "return", "2", "0"]},
                  "oppi": {"post": ["def", "f(x):", "if", "x:", "return", "1", "return", "2", "2"]}},
}


def free_port():
    s = socket.socket()
    s.bind(("", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def run(name, harness, sc):
    out = OUT / name / harness
    subprocess.run(["rm", "-rf", str(out)])
    out.mkdir(parents=True)
    (out / "script.json").write_text(json.dumps(sc["turns"]))
    port = free_port()
    mock = subprocess.Popen([sys.executable, str(ROOT / "tests" / "mock_llm.py"), str(port), str(out / "script.json"), str(out / "requests")])
    time.sleep(0.5)
    models = {"providers": {"mock": {"baseUrl": f"http://host.docker.internal:{port}/v1", "apiKey": "MOCK_KEY", "api": "openai-completions",
                                     "models": [{"id": "mock", "contextWindow": 200000, "maxTokens": 8000, "input": ["text"],
                                                 "compat": {"supportsDeveloperRole": False}}]}}}
    (out / "agent").mkdir()
    (out / "agent" / "models.json").write_text(json.dumps(models))
    ext = "-e /oppi/extension/oppi.ts " if harness == "oppi" else ""
    env = " ".join(f"{k}={v}" for k, v in sc.get("env", {}).items())
    task = sc.get("task", "Do the task.")
    # As Harbor runs them: Pi's adapter puts the task text in the shell command (bash -c "... pi ... '<task>'");
    # oppi_harbor passes it in an environment variable, so no shell's command line holds it.
    task_arg = shlex.quote(task) if harness == "pi" else '"$TASK"'
    script = (
        f"{sc.get('setup', 'true')}; "
        f"start=$(date +%s.%N); {env} PI_CODING_AGENT_DIR=/agent MOCK_KEY=x "
        f"pi --print --mode json --provider mock --model mock {ext}-- {task_arg} > /out/pi.jsonl 2>/out/pi.err; "
        f"echo \"pi_exit=$? seconds=$(echo \"$(date +%s.%N) - $start\" | bc 2>/dev/null || python3 -c \"print(round($(date +%s.%N)-$start,1))\")\" > /out/status; "
        f"({sc.get('post', 'true')}) > /out/post.txt 2>&1"
    )
    # the task goes in through the environment, as oppi_harbor passes it, so no wrapper shell's command line holds it
    name_ = f"oppi-sc-{port}"
    killer = subprocess.Popen(["bash", "-c", f"sleep {sc.get('run_timeout', 60)}; docker kill {name_} >/dev/null 2>&1"])
    subprocess.run(["docker", "run", "--rm", "--init", "--name", name_, "--add-host=host.docker.internal:host-gateway", "-e", f"TASK={task}",
                    "-v", f"{ROOT}:/oppi:ro", "-v", f"{out}:/out", "-v", f"{out / 'agent'}:/agent",
                    IMAGE, "bash", "-c", script], capture_output=True, text=True, timeout=sc.get("run_timeout", 60) + 60)
    mock.terminate()
    killer.kill()
    reqs = sorted((out / "requests").glob("req-*.json"))
    tool_results = []
    if reqs:
        last = json.loads(reqs[-1].read_text())
        tool_results = [m.get("content") for m in last["messages"] if m.get("role") == "tool"]
        # images may come in a user message after the tool result
        tool_results += [m.get("content") for m in last["messages"][1:] if m.get("role") == "user" and isinstance(m.get("content"), list)]
    first = json.loads(reqs[0].read_text()) if reqs else {}
    return dict(status=(out / "status").read_text().strip() if (out / "status").exists() else "?",
                post=(out / "post.txt").read_text().strip() if (out / "post.txt").exists() else "",
                tool_results=tool_results, first_request=first, n_requests=len(reqs))


def show(value, n=900):
    text = value if isinstance(value, str) else json.dumps(value)
    return text if len(text) <= n else text[: n // 2] + f" …[{len(text) - n} chars]… " + text[-n // 2:]


def main():
    names = sys.argv[1:] or list(SCENARIOS)
    for name in names:
        print(f"\n===== {name}")
        for harness in ("pi", "oppi"):
            r = run(name, harness, SCENARIOS[name])
            print(f"--- {harness}: {r['status']} requests={r['n_requests']} post={r['post']!r}")
            for i, t in enumerate(r["tool_results"]):
                print(f"  result {i}: {show(t)}")
            exp = EXPECT.get(name, {}).get(harness)
            if exp:
                tokens = r["post"].split()
                ok = tokens == exp.get("post", tokens)
                if "min_requests" in exp:
                    ok = ok and r["n_requests"] >= exp["min_requests"]
                print(f"  CHECK {'ok' if ok else 'FAIL'}  post={tokens!r} expect={exp.get('post')!r}")


if __name__ == "__main__":
    main()

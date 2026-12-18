"""Run native client hooks against a scripted loopback provider and disposable profiles."""

import argparse
import fcntl
import http.server
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import shutil
import signal
import subprocess
import struct
import tempfile
import termios
import threading
import time

PACKAGE = Path(__file__).resolve().parents[2]
MARKETPLACE = PACKAGE.parent
OPERATIONS = Path(__file__).with_name("operations.cjs").resolve()
STARTUP_HEADING = re.compile(r"# Контекст общей памяти: часть (\d+) из (\d+)\b")


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings(item)


def expected_startup_parts(client, root, cli, env):
    hook = cli.with_name("session-start.cjs")
    event = json.dumps({"hook_event_name": "SessionStart", "source": "startup", "cwd": str(root)})
    slots = 5 if client == "claude" else 7
    parts = []
    for number in range(1, slots + 1):
        result = subprocess.run(["node", str(hook), client, str(number)], cwd=root, env=env,
                                input=event, text=True, capture_output=True, check=True, timeout=10)
        if result.stdout.strip():
            parts.append(json.loads(result.stdout)["hookSpecificOutput"]["additionalContext"])

    document = "".join(part.split("\n\n", 1)[1] for part in parts if STARTUP_HEADING.match(part))
    rules = (PACKAGE / "rules/memory-rules.md").read_text(encoding="utf-8").strip()
    assert rules in document, f"{client}: startup hooks did not assemble the complete rules"
    return parts


def assert_startup_context(context, parts, client):
    headers = [(int(number), int(total)) for number, total in STARTUP_HEADING.findall(context)]
    expected = [(number, len(parts)) for number in range(1, len(parts) + 1)]
    if client == "claude":
        headers.sort()
    assert headers == expected, f"startup parts missing, repeated or out of order: expected {expected}, got {headers}"
    offset = 0
    for number, part in enumerate(parts, 1):
        # Clients can trim the ends of a hook result before wrapping it in a message.
        delivered = part.strip()
        position = context.find(delivered, 0 if client == "claude" else offset)
        assert position >= 0, f"startup part {number} was truncated or changed on delivery"
        offset = position + len(delivered)


class Scenario:
    def __init__(self, client, root, cli, startup_parts):
        self.client = client
        self.root = root
        self.command = cli
        self.source = root / "work" / client / "sample.txt"
        self.note = root / "memory" / "projects" / client / "overview.md"
        self.startup_parts = startup_parts
        self.step = 0
        self.errors = []

    def next_response(self, request):
        step = self.step
        self.step += 1
        context = "\n".join(strings(request))
        try:
            if step == 0:
                assert_startup_context(context, self.startup_parts, self.client)
                if self.client == "claude":
                    return "Write", {"file_path": str(self.note), "content": "BYPASS_BODY\n"}
                patch = "*** Begin Patch\n*** Update File: " + str(self.note) + "\n@@\n-ORIGINAL_BASIS\n+BYPASS_BODY\n*** End Patch"
                return "apply_patch", patch
            if step == 1:
                assert "memory.cjs write" in context, "native write was not redirected"
                assert "ORIGINAL_BASIS" in self.note.read_text(), "native write reached disk"
            if step == 2:
                assert "LIVE_OLD_" + self.client in context, "original project index was not delivered"
                assert "LIVE_NEIGHBOR" not in context, "unrelated project was delivered"
                command = shlex.join(["node", str(OPERATIONS), str(self.command), str(self.root), self.client])
                return self.shell(command)
            if step == 3:
                assert "AGENT_MEMORY_LIVE_OK_" + self.client in context, "writer/conflict/stale scenario did not finish"
            if step == 4:
                assert "LIVE_NEW_" + self.client in context, "updated project index was not delivered"
                return None, "SMOKE_DONE_" + self.client
            assert step in (1, 3), "unexpected extra provider turn"
            return self.shell(shlex.join(["cat", str(self.source)]))
        except AssertionError as error:
            self.errors.append(str(error))
            return None, "SMOKE_FAILED_" + self.client

    def shell(self, command):
        if self.client == "claude":
            return "Bash", {"command": command, "description": "Check isolated Agent Memory storage"}
        return "exec_command", {"cmd": command, "workdir": str(self.root), "yield_time_ms": 10000}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def send_json(self, payload):
        encoded = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def send_events(self, events, named=False):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in events:
            if named:
                self.wfile.write(("event: " + event["type"] + "\n").encode())
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        self.wfile.flush()

    def do_GET(self):
        self.send_json({"object": "list", "data": []})

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path.split("?", 1)[0].endswith("/messages"):
            return self.claude(request)
        if self.path.split("?", 1)[0].endswith("/responses"):
            return self.codex(request)
        return self.send_json({"input_tokens": 10})

    def claude(self, req):
        model = req.get("model", "claude-fixture")
        scenario = self.server.scenarios["claude"]
        message = {"id": f"msg_live{scenario.step}", "type": "message", "role": "assistant", "model": model,
                   "content": [], "stop_reason": None, "stop_sequence": None,
                   "usage": {"input_tokens": 10, "output_tokens": 0}}
        if not req.get("stream"):
            message.update(content=[{"type": "text", "text": "fixture ready"}], stop_reason="end_turn")
            return self.send_json(message)
        tool, payload = scenario.next_response(req)
        if tool:
            block = {"type": "tool_use", "id": f"toolu_live{scenario.step}", "name": tool, "input": {}}
            delta = {"type": "input_json_delta", "partial_json": json.dumps(payload)}
        else:
            block = {"type": "text", "text": ""}
            delta = {"type": "text_delta", "text": payload}
        self.send_events([
            {"type": "message_start", "message": message},
            {"type": "content_block_start", "index": 0, "content_block": block},
            {"type": "content_block_delta", "index": 0, "delta": delta},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": "tool_use" if tool else "end_turn", "stop_sequence": None},
             "usage": {"output_tokens": 10}},
            {"type": "message_stop"},
        ], named=True)

    def codex(self, req):
        scenario = self.server.scenarios["codex"]
        tool, payload = scenario.next_response(req)
        number = scenario.step
        response = {"id": f"resp_live{number}", "object": "response", "created_at": 0, "status": "in_progress",
                    "model": req.get("model", "codex-fixture"), "output": [], "error": None}
        output_id = f"item_live{number}"
        if tool:
            item = {"id": output_id, "status": "in_progress", "call_id": f"call_live{number}", "name": tool}
            if tool == "apply_patch" and any(t.get("name") == tool and t.get("type") == "custom" for t in req.get("tools", [])):
                item.update(type="custom_tool_call", input="")
                done = dict(item, status="completed", input=payload)
                events = [{"type": "response.custom_tool_call_input.delta", "output_index": 0,
                           "item_id": output_id, "delta": payload}]
            else:
                arguments = json.dumps(payload if tool != "apply_patch" else {"patch": payload})
                item.update(type="function_call", arguments="")
                done = dict(item, status="completed", arguments=arguments)
                events = [{"type": "response.function_call_arguments.delta", "output_index": 0,
                           "item_id": output_id, "delta": arguments}]
        else:
            item = {"id": output_id, "type": "message", "role": "assistant", "status": "in_progress", "content": []}
            part = {"type": "output_text", "text": payload, "annotations": []}
            done = dict(item, status="completed", content=[part])
            events = [{"type": "response.output_text.delta", "output_index": 0, "item_id": output_id,
                       "content_index": 0, "delta": payload}]
        self.send_events([
            {"type": "response.created", "response": response},
            {"type": "response.output_item.added", "output_index": 0, "item": item},
            *events, {"type": "response.output_item.done", "output_index": 0, "item": done},
            {"type": "response.completed",
             "response": dict(response, status="completed", output=[done],
                              usage={"input_tokens": 10, "output_tokens": 10, "total_tokens": 20})},
        ])


def run(args, cwd, env, timeout=90):
    return subprocess.run(args, cwd=cwd, env=env, input="", text=True, capture_output=True, timeout=timeout)


def approve_codex_hooks(root, env):
    pid, master = pty.fork()
    if pid == 0:
        os.chdir(root)
        os.execvpe("codex", ["codex", "--no-alt-screen"], {**env, "TERM": "xterm-256color"})
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 100, 0, 0))
    output = b""
    sent_at = None
    try:
        until = time.monotonic() + 25
        while time.monotonic() < until:
            if select.select([master], [], [], 0.2)[0]:
                try:
                    output += os.read(master, 8192)
                except OSError:
                    break
            if sent_at is None and b"Hooks need review" in output and b"Trust all and continue" in output:
                time.sleep(0.3)
                os.write(master, b"\x1b[B")
                time.sleep(0.2)
                os.write(master, b"\r")
                sent_at = len(output)
            if sent_at is not None and b"Trusting hooks" in output[sent_at:] and b"state=idle:app=codex" in output[sent_at:]:
                return
        raise RuntimeError("Could not confirm hooks through the isolated Codex UI: " + repr(output[-800:]))
    finally:
        try:
            os.write(master, b"\x03\x03")
            until = time.monotonic() + 4
            while time.monotonic() < until:
                if os.waitpid(pid, os.WNOHANG)[0]:
                    break
                time.sleep(0.1)
            else:
                os.kill(pid, signal.SIGTERM)
                os.waitpid(pid, 0)
        finally:
            os.close(master)


def prepare(root, marketplace, verbose):
    shutil.copytree(MARKETPLACE, marketplace,
                    ignore=shutil.ignore_patterns(".git", "__pycache__", "agent-memory-native-*"))
    for client in ("claude", "codex", "neighbor"):
        repo = root / "work" / client
        (repo / ".git").mkdir(parents=True)
        (repo / "sample.txt").write_text("live source\n")
        notes = root / "memory" / "projects" / client
        notes.mkdir(parents=True)
        title = "LIVE_NEIGHBOR" if client == "neighbor" else "LIVE_OLD_" + client
        (notes / "overview.md").write_text(
            f"---\nname: {title}\nmetadata:\n  scope: project\n  repository: {json.dumps(str(repo))}\n"
            "  evidence: nonfile\n---\nORIGINAL_BASIS\n"
        )
    settings = root / "settings.json"
    settings.write_text(json.dumps({
        "memoryRoot": str(root / "memory"),
        "projects": [{"root": str(root / "work"), "match": "{repo}", "id": "{repo}"}],
        "diagnostics": {"verbose": verbose},
    }))
    return settings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client", choices=("claude", "codex", "both"), default="both")
    parser.add_argument("--verbose-hooks", action="store_true")
    parser.add_argument("--codex-sandbox", choices=("workspace-write", "danger-full-access"), default="workspace-write",
                        help="Override only for execution of the disposable synthetic test")
    args = parser.parse_args()
    clients = ("claude", "codex") if args.client == "both" else (args.client,)
    with tempfile.TemporaryDirectory(prefix="agent-memory-native-") as directory:
        root = Path(directory)
        marketplace = root / "marketplace"
        package = marketplace / PACKAGE.name
        settings = prepare(root, marketplace, args.verbose_hooks)
        env = dict(os.environ, AGENT_MEMORY_SETTINGS=str(settings), MEMORY_CACHE_DIR=str(root / "cache"),
                   MEMORY_TRIGGER_STATE_DIR=str(root / "hints"))
        for key in ("MEMORY_ROOT", "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"):
            env.pop(key, None)
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            server.scenarios = {}
            endpoint = "http://127.0.0.1:" + str(server.server_port)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for client in clients:
                    profile = root / (client + "-profile")
                    profile.mkdir()
                    local = dict(env)
                    if client == "claude":
                        cli = package / "scripts/common/memory.cjs"
                        local.update(CLAUDE_CONFIG_DIR=str(profile), ANTHROPIC_BASE_URL=endpoint,
                                     ANTHROPIC_AUTH_TOKEN="local-fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
                        command = ["claude", "-p", "--plugin-dir", str(package), "--model", "claude-sonnet-4-6",
                                   "--allowedTools", "Bash,Write", "--output-format", "json"]
                    else:
                        local["CODEX_HOME"] = str(profile)
                        (profile / "config.toml").write_text(
                            'model = "gpt-5.4"\nmodel_provider = "memory_fixture"\napproval_policy = "never"\n'
                            '[model_providers.memory_fixture]\nname = "Agent Memory fixture"\n'
                            f'base_url = "{endpoint}/v1"\nwire_api = "responses"\n'
                        )
                        for setup in (["marketplace", "add", str(marketplace)], ["add", "agent-memory@amaloshtanov"]):
                            result = run(["codex", "plugin", *setup], root, local)
                            if result.returncode:
                                raise RuntimeError(result.stderr)
                        approve_codex_hooks(root, local)
                        cli = profile / "plugins/cache/amaloshtanov/agent-memory/0.1.0/scripts/common/memory.cjs"
                        command = ["codex", "-s", args.codex_sandbox, "exec", "--skip-git-repo-check", "--json"]
                    scenario = Scenario(client, root, cli, expected_startup_parts(client, root, cli, local))
                    server.scenarios[client] = scenario
                    result = run([*command, "Explicitly approve the synthetic Agent Memory test in this temporary profile."],
                                 root, local)
                    expected = "SMOKE_DONE_" + client
                    if scenario.errors or result.returncode or expected not in result.stdout:
                        lines = (result.stdout + "\n" + result.stderr).splitlines()
                        raise RuntimeError(f"{client}: {scenario.errors}; exit={result.returncode}\n" + "\n".join(lines[-8:]))
                    print(client + ": startup, native denial, project delivery and update, write, conflict, stale")
                    if client == "codex":
                        with (package / "scripts/common/session-start.cjs").open("a") as changed:
                            changed.write("\n// Changed hook fixture for the second trust check.\n")
                        reinstalled = run(["codex", "plugin", "add", "agent-memory@amaloshtanov"], root, local)
                        if reinstalled.returncode:
                            raise RuntimeError(reinstalled.stderr)
                        approve_codex_hooks(root, local)
                        print("codex: trust confirmed again after reinstalling the changed package")
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    main()

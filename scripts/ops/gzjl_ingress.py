"""Check the real HTTPS route and restore only a missing gateway attachment."""

import json
import subprocess as sp
import sys
import time


def ready():
    result = sp.run([
        "/usr/bin/curl", "-q", "--noproxy", "*", "-fs", "--max-time", "4",
        "--resolve", "gz.jianxiaoh.cn:443:127.0.0.1", "--max-filesize", "4096",
        "https://gz.jianxiaoh.cn/readyz",
    ], capture_output=True, timeout=6)
    try:
        return result.returncode == 0 and json.loads(result.stdout).get("status") == "ready"
    except (ValueError, AttributeError):
        return False


def docker(*args):
    return sp.check_output(["/usr/bin/docker", *args], text=True, timeout=5).strip()


def reconnect(project, network="gzjl_https", backend="gzjl-web-prod1"):
    gateway = project + "-web-1"
    net, = json.loads(docker("network", "inspect", network))
    if net["Name"] != network or not net["Internal"] or net["Driver"] != "bridge":
        raise RuntimeError("unexpected ingress network")
    names = {c["Name"] for c in net["Containers"].values()}
    if backend not in names:
        raise RuntimeError("production web missing on ingress network")
    if gateway in names:
        return False

    fmt = ('{{.Id}} {{.Name}} {{.State.Running}} '
           '{{index .Config.Labels "com.docker.compose.project"}} '
           '{{index .Config.Labels "com.docker.compose.service"}}')
    cid, _, identity = docker("container", "inspect", "-f", fmt, gateway).partition(" ")
    if identity != f"/{gateway} true {project} web":
        raise RuntimeError("unexpected gateway identity or state")
    # Immutable IDs avoid acting on a replacement during a concurrent rollout.
    docker("network", "connect", net["Id"], cid)
    return True


def check(project):
    if ready():
        return "ready"
    if not reconnect(project):
        raise RuntimeError("HTTPS not ready with both endpoints present")
    time.sleep(1)
    if not ready():
        raise RuntimeError("gateway reattached but HTTPS not ready")
    return "gateway reattached, HTTPS ready"


def watch(project):
    last = None
    reported = 0
    while True:
        try:
            state = check(project)
        except (OSError, sp.SubprocessError, RuntimeError, ValueError, KeyError) as exc:
            state = f"ERROR: {exc}"
        now = time.monotonic()
        if state != last or (state.startswith("ERROR") and now - reported >= 300):
            print(state, flush=True)
            last, reported = state, now
        time.sleep(15)


if __name__ == "__main__":
    watch(sys.argv[1])

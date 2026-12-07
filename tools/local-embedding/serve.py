"""Loopback embedding service started by codeintel embed_serve. Python standard library only."""
import contextlib
import hashlib
import hmac
import http.client
import http.server
import json
import math
import os
from pathlib import Path
import re
import secrets
import signal
import select
import socket
import sys
import threading
import tempfile
import time
import urllib.parse
import uuid
from process_tree import OwnedProcess


def socket_deadline(sock, deadline, direction):
    def interrupt():
        with contextlib.suppress(OSError):
            sock.shutdown(direction)
    timer = threading.Timer(max(0, deadline - time.monotonic()), interrupt)
    timer.daemon = True
    timer.start()
    return timer


class CpuBackend:
    def __init__(self, cfg, stopping):
        self.cfg = cfg
        self.stopping = stopping
        self.finished = threading.Event()
        self.cancel_lock = threading.Lock()
        self.alias = "codeintel-" + uuid.uuid4().hex
        self.socket_dir = None
        if os.name == "nt":
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                self.port = sock.getsockname()[1]
            listen = ["--host", "127.0.0.1", "--port", str(self.port)]
        else:
            self.socket_dir = tempfile.TemporaryDirectory(prefix="ci-llama-")
            self.socket_path = os.path.join(self.socket_dir.name, "api.sock")
            listen = ["--host", self.socket_path]
        self.cancelled = False
        env = os.environ.copy()
        env["LLAMA_API_KEY"] = secrets.token_urlsafe(32)
        self.authorization = "Bearer " + env["LLAMA_API_KEY"]
        if cfg["backendDir"]:
            variable = "PATH" if os.name == "nt" else "LD_LIBRARY_PATH"
            env[variable] = os.pathsep.join([cfg["backendDir"], *(part for part in env.get(variable, "").split(os.pathsep) if part)])
        self.process = OwnedProcess([
            cfg["llamaServer"], "-m", cfg["modelPath"], "--alias", self.alias, *listen,
            "--embeddings", "--pooling", cfg["pooling"], "--device", "none", "-ngl", "0", "--no-op-offload", "--no-kv-offload",
            "-t", str(cfg["threads"]), "-tb", str(cfg["threads"]), "-np", "1",
            "-c", str(cfg["contextTokens"]), "-b", str(cfg["contextTokens"]), "-ub", str(cfg["contextTokens"]),
            "--cache-ram", "0", "--no-warmup",
        ], env)
        # Install cancellation before starting the private model readiness/probe exchange.
        self.guard = threading.Thread(target=self.watch_stopping, daemon=True)
        try:
            self.guard.start()
            start = time.monotonic()
            while not stopping.is_set() and self.process.poll() is None and time.monotonic() - start < 120:
                try:
                    if self.models_ready():
                        break
                except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):
                    pass
                time.sleep(.1)
            else:
                raise RuntimeError("private llama-server did not load the requested model")
            self.check_auth_required()
            self.embed(cfg["queryPrefix"] + "find a function")
        except BaseException:
            self.close()
            raise

    @contextlib.contextmanager
    def private_connection(self, timeout):
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", getattr(self, "port", None), timeout=timeout)) as client:
            if self.socket_dir is None:
                client.connect()
                until = time.monotonic() + min(timeout, .3)
                while not self.process.job.owns_tcp_peer(client.sock):
                    if time.monotonic() >= until or self.process.poll() is not None:
                        raise OSError("private endpoint is not owned by the CPU worker")
                    time.sleep(.01)
            else:
                client.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                client.sock.settimeout(timeout)
                client.sock.connect(self.socket_path)
            yield client

    def check_auth_required(self):
        deadline = time.monotonic() + 1
        with self.private_connection(1) as client:
            timer = socket_deadline(client.sock, deadline, socket.SHUT_RDWR)
            try:
                probe = json.dumps({"model": self.alias, "input": ["ready"]}).encode()
                client.request("POST", "/v1/embeddings", probe, {"Content-Type": "application/json",
                                                               "Authorization": "Bearer invalid-readiness-key"})
                if client.getresponse().status not in (401, 403):
                    raise RuntimeError("private llama-server requires enforced API-key authentication")
            finally:
                timer.cancel()

    def models_ready(self):
        deadline = time.monotonic() + 1
        with self.private_connection(1) as client:
            timer = socket_deadline(client.sock, deadline, socket.SHUT_RDWR)
            try:
                client.request("GET", "/v1/models", headers={"Authorization": self.authorization})
                resp = client.getresponse()
                if resp.status != 200:
                    return False
                body = resp.read(65537)
                if len(body) > 65536:
                    return False
                models = json.loads(body)["data"]
                return any(isinstance(m, dict) and m.get("id") == self.alias for m in models)
            finally:
                timer.cancel()

    def embed(self, text, *, deadline=None):
        if self.stopping.is_set() or self.process.poll() is not None:
            raise RuntimeError("private llama-server exited")
        body = json.dumps({"model": self.alias, "input": [text], "encoding_format": "float"}).encode()
        until = deadline if deadline is not None else time.monotonic() + 120
        timeout = min(120, until - time.monotonic())
        if timeout <= 0:
            raise TimeoutError("CPU embedding deadline")
        try:
            with self.private_connection(timeout) as client:
                timer = socket_deadline(client.sock, until, socket.SHUT_RDWR)
                try:
                    client.request("POST", "/v1/embeddings", body, {"Content-Type": "application/json",
                                                                   "Authorization": self.authorization})
                    resp = client.getresponse()
                    if resp.status == 400:
                        raise ValueError("private llama-server rejected embedding input")
                    if resp.status != 200:
                        raise RuntimeError("private llama-server embedding request failed")
                    data = bytearray()
                    while time.monotonic() < until:
                        fragment = resp.read1(8192)
                        if not fragment:
                            break
                        data.extend(fragment)
                        if len(data) > self.cfg["dim"] * 100 + 16_384:
                            raise RuntimeError("CPU embedding response too large")
                    if time.monotonic() >= until:
                        raise TimeoutError("CPU embedding deadline")
                    rows = json.loads(data)["data"]
                finally:
                    timer.cancel()
        except (OSError, http.client.HTTPException):
            # A disconnected private request has no cancellation acknowledgement.
            self.cancel()
            raise
        if len(rows) != 1 or rows[0].get("index") != 0:
            raise RuntimeError("invalid llama-server response")
        vector = rows[0]["embedding"]
        if len(vector) != self.cfg["dim"] or not math.isclose(sum(v*v for v in vector), 1.0, abs_tol=.002):
            raise RuntimeError("invalid embedding shape or norm")
        return vector

    def health(self):
        try:
            return {"ready": self.process.poll() is None and self.models_ready()}
        except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):
            return {"ready": False}

    def close(self):
        self.finished.set()
        self.cancel()
        if self.guard.ident is not None:
            self.guard.join()
        if self.socket_dir is not None:
            self.socket_dir.cleanup()

    def watch_stopping(self):
        while not self.finished.wait(.05):
            if self.stopping.is_set():
                self.cancel()
                return

    def cancel(self):
        with self.cancel_lock:
            if not self.cancelled:
                self.cancelled = True
                self.process.close()


JSON_SPACE = re.compile(r"[ \t\r\n]*")


def decode_request(body):
    """Parse only the fixed embedding request grammar; never build a generic JSON tree."""
    data = body.decode('utf-8')
    offset = 0

    def peek():
        nonlocal offset
        offset = JSON_SPACE.match(data, offset).end()
        return data[offset:offset + 1]

    def expect(char):
        nonlocal offset
        if peek() != char:
            raise ValueError("unexpected embedding request token")
        offset += 1

    def string():
        nonlocal offset
        expect('"')
        value, offset = json.decoder.scanstring(data, offset, True)
        return value

    out = {}
    expect('{')
    while True:
        key = string()
        if key not in ('key', 'kind', 'texts') or key in out:
            raise ValueError("unknown or repeated embedding field")
        expect(':')
        if key == 'texts':
            expect('[')
            texts = []
            if peek() != ']':
                while True:
                    if len(texts) >= 256:
                        raise ValueError("too many embedding inputs")
                    texts.append(string())
                    if peek() != ',':
                        break
                    expect(',')
            expect(']')
            out[key] = texts
        else:
            out[key] = string()
        if peek() != ',':
            break
        expect(',')
    expect('}')
    if peek():
        raise ValueError("trailing embedding request data")
    return out


class BoundedEmbeddingServer(http.server.ThreadingHTTPServer):
    request_queue_size = 8
    daemon_threads = False

    def __init__(self, address, cfg, stopping, *, bind_and_activate=True,
                 handlers=8, jobs=4, max_bytes=160 * 1024 * 1024, read_seconds=5, work_seconds=300):
        self.cfg = cfg
        self.stopping = stopping
        self.backend = None
        self.address_family = socket.AF_INET6 if address[0] == "::1" else socket.AF_INET
        self.lifecycle = threading.RLock()
        self.connections = threading.BoundedSemaphore(handlers)
        self.active_connections = set()
        self.jobs = threading.BoundedSemaphore(jobs)
        self.compute = threading.Lock()
        self.reservation_lock = threading.Lock()
        self.reserved = 0
        self.max_bytes = max_bytes
        self.read_seconds = read_seconds
        self.work_seconds = work_seconds
        token = cfg.get("credential", "")
        if not isinstance(token, str) or not token.isascii() or not 32 <= len(token) <= 256:
            raise ValueError("embedding service credential is required")
        self.authorization = ("Bearer " + token).encode()
        super().__init__(address, EmbeddingRequest, bind_and_activate=bind_and_activate)

    def process_request(self, request, client_address):
        with self.lifecycle:
            if self.stopping.is_set():
                return self.shutdown_request(request)
            if self.connections.acquire(blocking=False):
                self.active_connections.add(request)
                try:
                    return super().process_request(request, client_address)
                except BaseException:
                    self.active_connections.discard(request)
                    self.connections.release()
                    raise
        with contextlib.suppress(OSError):
            request.settimeout(.05)
            request.sendall(b"HTTP/1.0 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        return self.shutdown_request(request)

    def process_request_thread(self, request, client_address):
        try:
            if self.stopping.is_set():
                return self.shutdown_request(request)
            super().process_request_thread(request, client_address)
        finally:
            with self.lifecycle:
                self.active_connections.discard(request)
                self.connections.release()

    def activate_when_running(self):
        with self.lifecycle:
            if self.stopping.is_set():
                return False
            self.server_activate()
            return not self.stopping.is_set()

    def stop_accepting(self):
        with self.lifecycle:
            self.stopping.set()
            self.socket.close()
            for connection in self.active_connections:
                with contextlib.suppress(OSError):
                    connection.shutdown(socket.SHUT_RDWR)

    def reserve(self, size):
        with self.reservation_lock:
            if self.reserved + size > self.max_bytes:
                return False
            self.reserved += size
            return True

    def release(self, size):
        with self.reservation_lock:
            self.reserved -= size


class EmbeddingRequest(http.server.BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(self.server.read_seconds)
        self.read_timer = threading.Timer(self.server.read_seconds, self.stop_reading)
        self.read_timer.daemon = True
        self.read_timer.start()

    def stop_reading(self):
        with contextlib.suppress(OSError):
            self.connection.shutdown(socket.SHUT_RD)

    def handle(self):
        if not self.server.stopping.is_set():
            super().handle()

    def finish(self):
        self.read_timer.cancel()
        super().finish()

    def log_message(self, fmt, *args):
        pass

    def reply(self, status, value, *, deadline=None):
        data = json.dumps(value, separators=(",", ":"), allow_nan=False).encode()
        if deadline is not None and time.monotonic() >= deadline:
            return self.reply(503, {"error": "embedding request expired"})
        timer = socket_deadline(self.connection, deadline, socket.SHUT_WR) if deadline is not None else None
        self.close_connection = True
        try:
            with contextlib.suppress(OSError):
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(data)
        finally:
            if timer:
                timer.cancel()

    def authorized(self):
        values = self.headers.get_all("Authorization", [])
        if len(values) == 1 and hmac.compare_digest(values[0].encode(), self.server.authorization):
            return True
        self.reply(401, {"error": "authorization required"})
        return False

    def do_GET(self):
        if self.path != "/health":
            return self.reply(404, {"error": "unknown endpoint"})
        if not self.authorized():
            return
        cfg = self.server.cfg
        health = self.server.backend.health()
        self.reply(200 if health["ready"] else 503, {"key": cfg["key"], "space": cfg["space"],
            "model": cfg["model"], "dim": cfg["dim"], "device": cfg["device"],
            "gpuPercent": cfg["gpuPercent"] if cfg["device"] == "cuda" else None,
            "maxGpuTemperatureC": cfg["maxGpuTemperatureC"] if cfg["device"] == "cuda" else None, **health})

    def can_compute(self, deadline):
        if self.server.stopping.is_set() or time.monotonic() >= deadline:
            return False
        try:
            if hasattr(select, "poll"):
                poller = select.poll()
                poller.register(self.connection, select.POLLERR | select.POLLHUP | select.POLLNVAL)
                return not poller.poll(0)
            # EOF on the read half can be a valid request whose sender is still reading the reply.
            return self.connection.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR) == 0
        except OSError:
            return False

    def do_POST(self):
        if self.path != "/embed":
            return self.reply(404, {"error": "unknown endpoint"})
        if not self.authorized():
            return
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdigit() or len(lengths[0]) > 8 \
                or self.headers.get("Transfer-Encoding") is not None:
            return self.reply(400, {"error": "invalid request framing"})
        length = int(lengths[0])
        if not 0 < length <= 8 * 1024 * 1024:
            return self.reply(413, {"error": "invalid request size"})
        server = self.server
        if server.stopping.is_set() or not server.jobs.acquire(blocking=False):
            return self.reply(503, {"error": "embedding service busy"})
        # Reserve input, decoded objects, and a conservative maximum output before reading.
        reservation = 16 * length + 256 * server.cfg["dim"] * 96 + 64 * 1024
        try:
            if reservation > server.max_bytes:
                return self.reply(413, {"error": "embedding request exceeds memory budget"})
            if not server.reserve(reservation):
                return self.reply(503, {"error": "embedding memory budget in use"})
            try:
                self.embed_request(length, time.monotonic() + server.work_seconds)
            finally:
                server.release(reservation)
        finally:
            server.jobs.release()

    def embed_request(self, length, deadline):
        cfg = self.server.cfg
        try:
            body = self.rfile.read(length)
            if len(body) != length:
                return self.reply(400, {"error": "incomplete request"})
            self.read_timer.cancel()
            payload = decode_request(body)
            if payload.get("key") != cfg["key"]:
                return self.reply(409, {"error": "embedding profile mismatch"})
            texts = payload.get("texts")
            if not isinstance(texts, list) or not 0 < len(texts) <= 256:
                raise ValueError("expected 1..256 texts")
            if not all(isinstance(t, str) for t in texts):
                raise ValueError("expected text strings")
            kind = payload.get("kind")
            if kind not in ("query", "document"):
                raise ValueError("invalid role")
            prefix = cfg["queryPrefix"] if kind == "query" else cfg["documentPrefix"]
            prepared = [prefix + text for text in texts]
            if any(not 0 < len(text.encode("utf-8")) <= 100_000 for text in prepared):
                raise ValueError("invalid input byte length")
            result = []
            for text in prepared:
                while self.can_compute(deadline):
                    if self.server.compute.acquire(timeout=.1):
                        break
                else:
                    return self.reply(503, {"error": "embedding request stopped"})
                try:
                    if not self.can_compute(deadline):
                        return self.reply(503, {"error": "embedding request stopped"})
                    vector = self.server.backend.embed(text, deadline=deadline)
                    if len(vector) != cfg["dim"] or not all(math.isfinite(v) for v in vector):
                        raise RuntimeError("invalid embedding response")
                    result.append(vector)
                finally:
                    self.server.compute.release()
            if not self.can_compute(deadline):
                return self.reply(503, {"error": "embedding request expired"})
            self.reply(200, {"key": cfg["key"], "embeddings": result}, deadline=deadline)
        except (ValueError, KeyError, TypeError, RecursionError):
            self.reply(400, {"error": "invalid embedding request"})
        except (OSError, RuntimeError):
            self.reply(503, {"error": "embedding backend unavailable"})


def start(cfg):
    stopping = threading.Event()
    signal_requested = False
    server = None
    def stop():
        if server is None:
            stopping.set()
        else:
            server.stop_accepting()
    def request_stop(*_):
        nonlocal signal_requested
        signal_requested = True
    def watch_signals():
        while not stopping.wait(.05):
            if signal_requested:
                stop()
                return
    def watch_parent():
        while os.read(sys.stdin.fileno(), 1):
            pass
        stop()
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    threading.Thread(target=watch_signals, daemon=True).start()
    threading.Thread(target=watch_parent, daemon=True).start()
    endpoint = urllib.parse.urlsplit(cfg["url"])
    if endpoint.hostname not in ("127.0.0.1", "::1") or endpoint.scheme != "http" or not endpoint.port:
        raise ValueError("a loopback HTTP address is required")
    weights = Path(cfg["modelPath"])
    digest = hashlib.sha256()
    with weights.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            if stopping.is_set():
                return
            digest.update(block)
    if digest.hexdigest() != cfg["sha256"]:
        raise ValueError("GGUF SHA256 mismatch for " + cfg["model"])
    server = BoundedEmbeddingServer((endpoint.hostname, endpoint.port), cfg, stopping, bind_and_activate=False)
    try:
        if stopping.is_set():
            return
        # Reserve the address, but accept connections only after the backend has passed its real embed probe.
        server.server_bind()
        if stopping.is_set():
            return
        try:
            if cfg["device"] == "cpu":
                server.backend = CpuBackend(cfg, stopping)
            elif cfg["device"] == "cuda":
                from gpu import CudaBackend
                server.backend = CudaBackend(cfg, stopping)
            else:
                raise ValueError("unsupported device")
        except RuntimeError:
            if stopping.is_set():
                return
            raise
        if not server.activate_when_running():
            return
        print(f"CodeIntel embedding service ready at {cfg['url']} ({cfg['model']}, {cfg['device']})", file=sys.stderr, flush=True)
        server.timeout = .2
        while not stopping.is_set():
            try:
                server.handle_request()
            except ValueError:
                # The listener may close before the selector registers it.
                if not stopping.is_set() or server.fileno() != -1:
                    raise
    except OSError:
        if not stopping.is_set():
            raise
    finally:
        server.stop_accepting()
        try:
            if server.backend is not None:
                server.backend.cancel()
        finally:
            try:
                server.server_close()
            finally:
                if server.backend is not None:
                    server.backend.close()


if __name__ == "__main__":
    try:
        start(json.loads(sys.stdin.buffer.readline()))
    except Exception as exc:
        print(f"CodeIntel embedding service: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)

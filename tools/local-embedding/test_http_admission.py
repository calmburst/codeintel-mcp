import concurrent.futures
import hashlib
import http.client
import http.server
import json
import signal
import socket
import socketserver
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from serve import BoundedEmbeddingServer, CpuBackend, decode_request, start


class AdmissionTest(unittest.TestCase):
    def test_listener_closing_before_selector_registration_is_a_clean_stop(self):
        test = self
        handlers = {}
        def capture_handler(signum, handler):
            handlers[signum] = handler

        class StopBeforeRegistering(BoundedEmbeddingServer):
            def __init__(self, address, *args, **kwargs):
                super().__init__((address[0], 0), *args, **kwargs)

            def handle_request(self):
                handlers[signal.SIGTERM](signal.SIGTERM, None)
                test.assertFalse(self.stopping.is_set())
                self.stop_accepting()
                return super().handle_request()

        with TemporaryDirectory() as temporary:
            weights = Path(temporary) / 'mock.gguf'
            weights.write_bytes(b'mock weights')
            cfg = {'url': 'http://127.0.0.1:1', 'modelPath': str(weights), 'model': 'mock',
                   'sha256': hashlib.sha256(weights.read_bytes()).hexdigest(),
                   'device': 'cpu', 'credential': 't' * 40}
            with patch('serve.BoundedEmbeddingServer', StopBeforeRegistering), patch('serve.CpuBackend') as backend, \
                 patch('serve.signal.signal', side_effect=capture_handler), patch('serve.threading.Thread'):
                start(cfg)
                backend.return_value.close.assert_called_once_with()
                def stop_during_startup(_config, stopping):
                    stopping.set()
                    raise RuntimeError('mock CPU model startup cancelled')

                backend.side_effect = stop_during_startup
                start(cfg)

    def test_stop_disconnects_socket_between_admission_and_http_handling(self):
        stopping = threading.Event()
        admitted = threading.Event()
        resume = threading.Event()
        incoming, peer = socket.socketpair()
        token = 't' * 40
        server = BoundedEmbeddingServer(('127.0.0.1', 0), {'credential': token}, stopping)
        server.backend = Mock()
        original = http.server.ThreadingHTTPServer.process_request_thread

        def delayed_handler(instance, request, client_address):
            admitted.set()
            if not resume.wait(2):
                raise RuntimeError('test did not release HTTP handler')
            original(instance, request, client_address)

        with peer, patch.object(http.server.ThreadingHTTPServer, 'process_request_thread', delayed_handler):
            try:
                peer.settimeout(2)
                peer.sendall(f'GET /health HTTP/1.0\r\nAuthorization: Bearer {token}\r\n\r\n'.encode())
                server.process_request(incoming, ('127.0.0.1', 0))
                self.assertTrue(admitted.wait(2))
                server.stop_accepting()
                try:
                    self.assertEqual(peer.recv(1), b'')
                except ConnectionResetError:
                    pass
            finally:
                resume.set()
                server.server_close()
                incoming.close()
        self.assertFalse(server.active_connections)
        server.backend.health.assert_not_called()

    def test_cpu_startup_probe_is_cancelled_before_readiness(self):
        stopping = threading.Event()
        closed = threading.Event()
        started = threading.Event()
        process = SimpleNamespace(poll=lambda: None, close=closed.set)
        cfg = {'backendDir': '', 'llamaServer': 'mock', 'modelPath': 'mock', 'pooling': 'mean',
               'threads': 1, 'contextTokens': 4096, 'queryPrefix': ''}

        def fake_probe(_backend, _query):
            started.set()
            if not closed.wait(2):
                raise RuntimeError('probe remained active')
            raise RuntimeError('probe cancelled')

        with patch('serve.OwnedProcess', return_value=process), patch.object(CpuBackend, 'models_ready', return_value=True), \
             patch.object(CpuBackend, 'check_auth_required'), \
             patch('serve.uuid.uuid4', return_value=SimpleNamespace(hex='startup')), patch.object(CpuBackend, 'embed', fake_probe):
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                startup = pool.submit(CpuBackend, cfg, stopping)
                try:
                    self.assertTrue(started.wait(2))
                finally:
                    stopping.set()
                with self.assertRaisesRegex(RuntimeError, 'probe cancelled'):
                    startup.result(timeout=3)

    def test_cpu_private_listener_uses_its_own_credential(self):
        calls = []
        class FakeLlama(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_GET(self):
                self.respond({'data': [{'id': self.server.alias}]})
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                self.respond({'data': [{'index': 0, 'embedding': [1.0]}]})
            def respond(self, payload):
                ok = self.headers.get('Authorization') == 'Bearer ' + self.server.key
                calls.append((self.path, ok))
                self.send_response(200 if ok else 401)
                self.end_headers()
                self.wfile.write(json.dumps(payload).encode())
        def launch(args, env):
            if '--port' in args:
                server = http.server.ThreadingHTTPServer(('127.0.0.1', int(args[args.index('--port')+1])), FakeLlama)
            else:
                class LocalServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
                    pass
                server = LocalServer(args[args.index('--host')+1], FakeLlama)
            server.alias = args[args.index('--alias')+1]
            server.key = env['LLAMA_API_KEY']
            self.assertTrue(server.key and server.key not in args)
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            def close():
                server.shutdown()
                thread.join()
                server.server_close()
            return SimpleNamespace(poll=lambda: None, close=close, job=SimpleNamespace(owns_tcp_peer=lambda sock: True))
        cfg = dict(backendDir='', llamaServer='fixture', modelPath='fixture', pooling='mean', threads=1,
                   contextTokens=128, queryPrefix='', dim=1)
        with patch('serve.OwnedProcess', side_effect=launch):
            backend = CpuBackend(cfg, threading.Event())
            try:
                self.assertEqual(backend.health(), {'ready': True})
                self.assertEqual(calls, [('/v1/models', True), ('/v1/embeddings', False),
                                         ('/v1/embeddings', True), ('/v1/models', True)])
            finally:
                backend.close()

    def test_request_decoder_accepts_only_the_fixed_wire_shape(self):
        message = b'{"key":"local","texts":["one","two"],"kind":"document"}'
        self.assertEqual(decode_request(message)['texts'], ['one', 'two'])
        for invalid in (b'{"texts":[[]]}', b'{"other":{}}', b'{"key":"first","key":"second"}'):
            with self.assertRaises(ValueError):
                decode_request(invalid)

    def test_auth_admission_health_and_release(self):
        started = threading.Event()
        release = threading.Event()
        stopping = threading.Event()
        token = 't' * 40
        cfg = {'credential': token, 'key': 'profile', 'space': 'test-space', 'model': 'test-model',
               'dim': 2, 'device': 'cpu', 'queryPrefix': '', 'documentPrefix': ''}

        class Backend:
            calls = 0

            def health(self):
                return {'ready': True}

            def embed(self, text, *, deadline):
                self.calls += 1
                started.set()
                if not release.wait(5):
                    raise RuntimeError('test did not release backend')
                return [1.0, 0.0]

        server = BoundedEmbeddingServer(('127.0.0.1', 0), cfg, stopping, handlers=4, jobs=1)
        server.backend = Backend()
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        payload = json.dumps({'key': 'profile', 'kind': 'document', 'texts': ['ordinary test']})

        def request(path='/embed', auth=True):
            client = http.client.HTTPConnection(*server.server_address, timeout=4)
            try:
                client.request('GET' if path == '/health' else 'POST', path,
                               None if path == '/health' else payload,
                               {'Authorization': 'Bearer ' + token} if auth else {})
                response = client.getresponse()
                return response.status, json.loads(response.read())
            finally:
                client.close()

        try:
            self.assertEqual(request(auth=False)[0], 401)
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                active = pool.submit(request)
                try:
                    self.assertTrue(started.wait(3))
                    self.assertEqual(request()[0], 503)
                    self.assertEqual(request('/health')[0], 200)
                    self.assertEqual(server.backend.calls, 1)
                finally:
                    release.set()
                self.assertEqual(active.result()[1]['embeddings'], [[1.0, 0.0]])
            self.assertEqual(request()[0], 200)
            self.assertEqual(server.backend.calls, 2)
            stopping.set()
            incoming, peer = socket.socketpair()
            try:
                peer.settimeout(1)
                server.process_request(incoming, ('127.0.0.1', 0))
                self.assertEqual(peer.recv(1), b'')
                self.assertEqual(server.backend.calls, 2)
            finally:
                peer.close()
        finally:
            release.set()
            stopping.set()
            server.shutdown()
            server.server_close()
            thread.join(3)
        self.assertEqual(server.reserved, 0)


if __name__ == '__main__':
    unittest.main()

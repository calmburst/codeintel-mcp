# Ollama-совместимый HTTP-шим для jina-code-embeddings через sentence-transformers.
# Зачем: официальный GGUF jina-code не несёт embedding/pooling-метаданных, и Ollama отказывается
# («server does not support embeddings»). ST применяет ПРАВИЛЬНЫЙ last-token pooling из конфига модели.
# Текст уже приходит с jina-инструкцией (её добавляет codeintel ollama.mjs, ветка /jina/), поэтому
# шим НЕ добавляет свой prompt — только кодирует и L2-нормализует (dot == cosine на стороне codeintel).
import json, os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from sentence_transformers import SentenceTransformer

MODEL_ID = os.environ.get("JINA_MODEL", "jinaai/jina-code-embeddings-1.5b")
PORT = int(os.environ.get("JINA_PORT", "11435"))

print(f"[shim] loading {MODEL_ID} on cuda ...", flush=True)
model = SentenceTransformer(MODEL_ID, device="cuda", trust_remote_code=True)
# Ограничиваем контекст: дефолт jina 32768 → длинные чанки токенизируются непомерно и батч не укладывается
# в 120с-таймаут codeintel (откат на поштучный эмбеддинг). 2048 токенов покрывают тела функций; ST усекает сам.
model.max_seq_length = int(os.environ.get("JINA_MAX_SEQ", "2048"))
model.half()  # fp16: ~2x быстрее на RTX 4060 и вдвое меньше VRAM; длинные батчи перестают упираться в таймаут
DIM = model.get_sentence_embedding_dimension()
print(f"[shim] loaded. dim={DIM} max_seq={model.max_seq_length}", flush=True)


class H(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path.startswith("/api/version"):
            self._send(200, {"version": "jina-shim-1"})
        elif self.path.startswith("/api/tags"):
            self._send(200, {"models": [{"name": "jina-code-1.5b", "model": "jina-code-1.5b"}]})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        ln = int(self.headers.get("content-length", 0))
        body = json.loads(self.rfile.read(ln) or b"{}")
        if not self.path.startswith("/api/embed"):
            self._send(404, {"error": "not found"})
            return
        inp = body.get("input") or body.get("prompt") or []
        if isinstance(inp, str):
            inp = [inp]
        # prompt="" — перебить любой default-prompt модели; инструкция уже внутри текста (см. ollama.mjs /jina/).
        bs = int(os.environ.get("JINA_BATCH", "8"))  # меньший под-батч → ниже пик VRAM (OOM на 8ГБ); на значения не влияет
        embs = model.encode(inp, prompt="", normalize_embeddings=True, batch_size=bs, convert_to_numpy=True)
        self._send(200, {"embeddings": [e.tolist() for e in embs]})

    def log_message(self, *a):
        pass


print(f"[shim] serving on http://127.0.0.1:{PORT}", flush=True)
ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()

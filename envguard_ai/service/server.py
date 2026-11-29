"""
EnvGuard anomaly-detection HTTP service (metadata only).

    python -m envguard_ai.service.server          # from the repo root
    PORT=8001 python -m envguard_ai.service.server

POST /score   { "event": {...}, "recent_events": [...], "user_profile": {...} }
GET  /health

Uses only the Python standard library for HTTP, so the sole dependencies are the
model's own (scikit-learn, pandas, numpy, joblib). The service is stateless; the
Node server supplies the user's recent audit metadata with every request.
"""
import json
import os
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

warnings.filterwarnings("ignore")

from envguard_ai.src.inference import EnvGuardAnomalyDetector  # noqa: E402

DETECTOR = EnvGuardAnomalyDetector()
ALLOWED_EVENT_KEYS = {"user_id", "timestamp", "event_type", "environment", "ip_address", "status"}


def sanitize(event):
    """Defence in depth: keep ONLY the metadata fields the model is allowed to see."""
    return {k: v for k, v in (event or {}).items() if k in ALLOWED_EVENT_KEYS}


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"status": "ok", "model": "isolation_forest", "threshold": DETECTOR.threshold})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/score":
            return self._send(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            data = json.loads(self.rfile.read(length) or b"{}")
            event = sanitize(data.get("event"))
            if not event.get("user_id"):
                return self._send(400, {"error": "event.user_id is required"})
            recent = [sanitize(e) for e in data.get("recent_events") or []]
            result = DETECTOR.predict_anomaly(event, recent, data.get("user_profile"))
            self._send(200, result)
        except Exception as exc:  # noqa: BLE001
            self._send(500, {"error": str(exc)})

    def log_message(self, fmt, *args):  # quiet
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8001"))
    print(f"EnvGuard anomaly service listening on http://127.0.0.1:{port}")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()

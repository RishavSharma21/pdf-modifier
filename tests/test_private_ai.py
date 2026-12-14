import hashlib

from fastapi.testclient import TestClient
from backend.app.main import app
from backend.app.api import private_ai, endpoints


def test_private(monkeypatch):
    monkeypatch.setenv("AI_WORKER_HASH", hashlib.sha256(b"worker").hexdigest())
    monkeypatch.setattr(endpoints.service, 'get_pdf_text', lambda sid: "Demo")
    payload = dict(sessionId='abc', messages=[dict(role='user', content='Hi')])
    with TestClient(app) as client:
        def chat():
            return client.post('/api/pdf/chat',json=payload).text
        assert 'Friday 1.8 is offline' in chat()
        with client.websocket_connect('/api/pdf/private-worker') as socket:
            socket.send_text("worker")
            socket.send_json({"ping":True})
            assert socket.receive_json()["pong"]
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor() as pool:
                result = pool.submit(chat)
                job = socket.receive_json()
                socket.send_json(dict(id=job["id"], answer="Local answer"))
                assert result.result() == "Local answer"
        assert 'Friday 1.8 is offline' in chat()

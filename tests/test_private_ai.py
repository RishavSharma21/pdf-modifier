import hashlib
from unittest.mock import AsyncMock
from fastapi.testclient import TestClient
from backend.app.main import app
from backend.app.api import private_ai, endpoints


def test_private(monkeypatch):
    for key, value in [('AI_OWNER_HASH','owner'), ('AI_WORKER_HASH','worker')]:
        monkeypatch.setenv(key, hashlib.sha256(value.encode()).hexdigest())
    monkeypatch.delenv('GEMINI_API_KEY', raising=False)
    monkeypatch.setattr(endpoints.service, 'get_pdf_text', lambda sid: "Demo")
    payload = dict(sessionId='abc', messages=[dict(role='user', content='Hi')])
    headers = {'x-pdf-owner':'owner'}
    with TestClient(app) as client:
        for route in ['chat','ai-review','suggest']:
            assert client.post('/api/pdf/'+route,json=payload, headers={"X-PDF-Model":"local"}).status_code == 403
        def chat():
            return client.post('/api/pdf/chat',headers=headers,json=payload).text
        assert 'Mac unavailable' in chat()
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
        monkeypatch.setattr(private_ai, "cloud", AsyncMock(return_value=("Cloud answer","gemini")))
        assert chat() == "Cloud answer"
        private_ai.counts.clear()
        for _ in range(3):
            assert client.post('/api/pdf/chat',json=payload).text == "Cloud answer"
        assert client.post('/api/pdf/chat',json=payload).status_code == 429

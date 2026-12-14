"""One authenticated owner and one outbound Mac connection per API process."""
import asyncio
import hashlib
import hmac
import os
import uuid

import httpx
from fastapi import Header, HTTPException, WebSocket, WebSocketDisconnect

worker = None
pending = {}
busy = asyncio.Lock()


def valid(value, name):
    expected = os.getenv(name, "")
    return bool(value and expected) and hmac.compare_digest(
        hashlib.sha256(value.encode()).hexdigest(), expected
    )


def owner(x_pdf_owner: str = Header(default="")):
    if not valid(x_pdf_owner, "AI_OWNER_HASH"):
        raise HTTPException(403, "Private AI. Enter your PDF AI access code.")


async def connect(ws: WebSocket):
    global worker
    if ws.headers.get("origin"):
        return await ws.close(code=1008)
    await ws.accept()
    try:
        token = await asyncio.wait_for(ws.receive_text(), 8)
        if not valid(token, "AI_WORKER_HASH"):
            return await ws.close(code=1008)
        previous, worker = worker, ws
        if previous:
            await previous.close()
        while True:
            data = await ws.receive_json()
            if worker is not ws:
                break
            if data.get("ping"):
                await ws.send_json({"pong": True})
                continue
            future = pending.get(data.get("id"))
            if future and not future.done():
                future.set_result(data.get("answer"))
    except (WebSocketDisconnect, RuntimeError, TimeoutError, ValueError):
        pass
    finally:
        if worker is ws:
            worker = None
            for future in pending.values():
                if not future.done():
                    future.set_result(None)


async def cloud(payload, timeout):
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise HTTPException(503, "Mac unavailable. Add GEMINI_API_KEY on Render to enable cloud fallback.")
    model = os.getenv("GEMINI_MODEL", "gemini-3.1-flash-lite")
    messages = payload["messages"]
    config = {"maxOutputTokens": 4096}
    if payload.get("format"):
        config.update(responseMimeType="application/json", responseJsonSchema=payload["format"])
    body = {
        "systemInstruction": {"parts": [{"text": messages[0]["content"]}]},
        "contents": [{"role": "model" if m["role"] == "assistant" else "user",
                      "parts": [{"text": m["content"]}]} for m in messages[1:]],
        "generationConfig": config,
    }
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                headers={"x-goog-api-key": key}, json=body)
            response.raise_for_status()
            parts = response.json()["candidates"][0]["content"]["parts"]
            answer = "".join(p.get("text", "") for p in parts if not p.get("thought"))
            if not answer.strip():
                raise ValueError()
            return answer, model
    except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError):
        raise HTTPException(502, "Gemini unavailable. Check the server key, model and quota.") from None


async def generate(payload, timeout=60):
    if busy.locked():
        raise HTTPException(429, "Another AI request is running. Try again shortly.")
    async with busy:
        ws = worker
        if ws:
            job = uuid.uuid4().hex
            future = pending[job] = asyncio.get_running_loop().create_future()
            try:
                await ws.send_json({"id": job, "messages": payload["messages"],
                                    "format": payload.get("format")})
                answer = await asyncio.wait_for(future, min(timeout, 90))
                if isinstance(answer, str) and answer.strip():
                    return answer, "llama3.2:3b"
            except (TimeoutError, RuntimeError, WebSocketDisconnect, OSError):
                pass
            finally:
                pending.pop(job, None)
        return await cloud(payload, timeout)

"""One authenticated owner and one outbound Mac connection per API process."""
import asyncio
import hashlib
import hmac
import os
import uuid
import time
from contextvars import ContextVar
from fastapi import Request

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


choice = ContextVar("choice", default="guest")
counts = {}


def authorized(code):
    if valid(code, "AI_OWNER_HASH"):
        return True
    key = os.getenv("AI_OWNER_HASH", "")
    expiry, nonce, signature = (code.split(".") + ["", ""])[:3]
    if not key or not code.isascii() or len(expiry) != 10 or not expiry.isdigit():
        return False
    expected = hmac.new(key.encode(), f"invite:{expiry}:{nonce}".encode(), "sha256").hexdigest()
    return int(expiry) > time.time() and hmac.compare_digest(signature, expected)


async def check_access(x_pdf_owner: str = Header(default="")):
    if not authorized(x_pdf_owner):
        raise HTTPException(403, "Invalid or expired access code.")
    return {"local": worker is not None}


async def owner(request: Request, x_pdf_owner: str = Header(default=""), x_pdf_model: str = Header(default="auto")):
    if x_pdf_owner:
        await check_access(x_pdf_owner)
        choice.set(x_pdf_model if x_pdf_model in ("local", "gemini") else "auto")
        return
    if x_pdf_model == "local" or not os.getenv("AI_OWNER_HASH"):
        raise HTTPException(403, "Enter an invite code to use the local model.")
    day = int(time.time() // 86400)
    if counts.get("day") != day:
        counts.clear()
        counts.update(day=day, total=0, calls=0)
    address = request.client.host if request.client else "unknown"
    ip = hashlib.sha256(address.encode()).hexdigest()
    if counts.get(ip, 0) >= 3 or counts["total"] >= 30:
        raise HTTPException(429, "Free AI limit reached. Choose AI access at the top to request a code.")
    counts[ip] = counts.get(ip, 0) + 1
    counts["total"] += 1
    choice.set("guest")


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
        mode = choice.get()
        if mode == "guest":
            if counts.get("calls", 0) >= 40 or sum(len(m["content"]) for m in payload["messages"]) > 42000:
                raise HTTPException(429, "Free AI capacity exceeded. Request full access.")
            counts["calls"] += 1
        ws = worker if mode in ("auto", "local") else None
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
        if mode == "local":
            raise HTTPException(503, "Local Mac unavailable. Switch to Gemini in AI access.")
        return await cloud(payload, timeout)

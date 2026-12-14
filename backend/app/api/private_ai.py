"""Public Friday AI with one authenticated outbound Mac connection per API process."""
import asyncio
import hashlib
import hmac
import os
import uuid





from fastapi import HTTPException, WebSocket, WebSocketDisconnect

worker = None
pending = {}
busy = asyncio.Lock()


def valid(value, name):
    expected = os.getenv(name, "")
    return bool(value and expected) and hmac.compare_digest(
        hashlib.sha256(value.encode()).hexdigest(), expected
    )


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
        raise HTTPException(503, "Friday 1.8 is offline. Please try again when the host Mac is connected.")

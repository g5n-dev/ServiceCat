"""The call state machine. Transports and AT drivers can be substituted."""
import asyncio
import contextlib
import json
import re
import time

from .media import Clip, Flow, capture, play

PHONE = re.compile(r"\+[1-9][0-9]{6,14}")


async def bridge(ws, modem, allowed):
    if json.loads(await asyncio.wait_for(ws.recv(), 5)) != {"type": "ready", "version": 1}:
        raise ValueError("unsupported protocol")
    state = "idle"
    call = None
    recording = playback = chunks = clip = current = flow = None
    missing_since = None

    async def halt(task):
        if task:
            if not task.cancelling():
                task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    async def ended():
        nonlocal state, call, recording, playback, chunks, current, flow, clip
        await halt(recording)
        await halt(playback)
        if flow:
            await halt(flow.notification)
        recording = playback = chunks = current = flow = clip = None
        await ws.send(json.dumps({"type": "ended", "callId": call}))
        state, call = "idle", None

    async def poll():
        nonlocal state, missing_since
        status = await modem.status()
        if state == "idle":
            if status == 4:
                await ws.send('{"type":"ring"}')
                state = "pending"
            elif status is not None:
                raise ConnectionError("modem already busy")
        elif state != "pending":
            if status is None:
                if state == "dialing" and missing_since is None:
                    missing_since = time.monotonic()
                if missing_since is None or time.monotonic() - missing_since >= 2:
                    await ended()
            elif status == 0 and state in {"dialing", "answering"}:
                missing_since = None
                state = "connected"
                await ws.send(json.dumps({"type": "connected", "callId": call}))
            elif status not in {"dialing": (2, 3), "answering": (4,),
                                "ringing": (4,), "connected": (0,)}[state]:
                raise ConnectionError("unexpected modem status")
            else:
                missing_since = None

    try:
        async with asyncio.TaskGroup() as tasks:
            tick = 0
            while True:
                if time.monotonic() >= tick:
                    await poll()
                    tick = time.monotonic() + 0.75
                try:
                    raw = await asyncio.wait_for(ws.recv(), max(.001, tick - time.monotonic()))
                except TimeoutError:
                    continue
                if isinstance(raw, bytes):
                    if chunks is None:
                        raise ValueError("bad media frame")
                    chunks.receive(raw)
                    continue
                msg = json.loads(raw)
                action = msg["type"]
                if action == "dial" and state == "idle":
                    number = msg["number"]
                    if not PHONE.fullmatch(number) or number not in allowed or await modem.status() is not None:
                        raise ValueError("dial refused")
                    call, state = msg["callId"], "dialing"
                    missing_since = None
                    await modem.at("ATD" + number + ";")
                elif action == "ringing" and state == "pending":
                    call, state = msg["callId"], "ringing"
                elif not call or msg["callId"] != call:
                    raise ValueError("stale call")
                elif action == "answer" and state == "ringing" and await modem.status() == 4:
                    state = "answering"
                    await modem.at("ATA")
                elif action == "hangup":
                    if current:
                        current.interrupt()
                    await modem.at("ATH")
                    if await modem.status() is not None:
                        raise ConnectionError("hangup not confirmed")
                    await ended()
                elif action == "stream" and state == "connected" and not recording:
                    if "flow" in msg:
                        flow = Flow(ws, tasks, call, msg["flow"])
                    recording = tasks.create_task(capture(ws, flow))
                elif action == "captured" and flow:
                    flow.confirm(msg["frames"])
                elif action == "flow" and flow:
                    flow.update(msg["flow"])
                elif action == "play" and recording and (not playback or playback.done()):
                    clip = msg["clipId"]
                    current = chunks = Clip(clip, flow.window if flow else None)
                    current.task = playback = tasks.create_task(play(ws, msg, chunks))
                    if flow:
                        flow.bind(current)
                elif action == "playEnd" and chunks is not None and msg["clipId"] == clip:
                    if not chunks.received or chunks.received != msg["bytes"]:
                        raise ValueError("truncated audio")
                    if not chunks.stopped:
                        chunks.reader.feed_eof()
                    chunks = None
                elif action in ("hold", "resume"):
                    if msg["clipId"] == clip and current:
                        current.pause(action == "hold")
                elif action == "stop":
                    if msg["clipId"] == clip:
                        await halt(playback)
                        playback = chunks = current = None
                        if flow:
                            flow.clip = None
                else:
                    raise ValueError("unexpected message")
    finally:
        if state != "idle":
            await modem.at("ATH")

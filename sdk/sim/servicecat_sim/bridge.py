"""The call state machine. Transports and AT drivers can be substituted."""
import asyncio
import contextlib
import json
import re
import time

from websockets.exceptions import ConnectionClosedError

from .media import Flow, capture
from .playback import MAX_CLIP, PCM24, Clip, play
from .transport import send

PHONE = re.compile(r"\+[1-9][0-9]{6,14}")


def _broken_link(error):
    if isinstance(error, BaseExceptionGroup):
        return all(_broken_link(item) for item in error.exceptions)
    return (isinstance(error, ConnectionClosedError) and error.rcvd is None
            and (error.sent is None or error.sent.code == 1011))


class _EndedCall:
    """Drain in-flight packets until the next ordered dial/ringing boundary."""
    def __init__(self, call_id, chunks):
        self.call_id = call_id
        self.clip_id = chunks.clip_id if chunks else None
        self.received = chunks.received if chunks else 0

    def control(self, msg):
        action = msg["type"]
        if action == "play":
            self.clip_id = msg["clipId"]
            self.received = 0
        elif action in ("playEnd", "stop"):
            if self.clip_id == msg["clipId"]:
                self.clip_id = None
        elif action not in ("captured", "flow", "hold", "resume", "stream", "answer", "hangup", "recovery"):
            raise ValueError("unexpected message for ended call")

    def discard(self, raw):
        # Binary messages carry no call ID. Only an open, previously announced
        # clip can own these bytes. Never retain the audio or acknowledge it.
        if not self.clip_id or not raw or self.received + len(raw) > MAX_CLIP:
            raise ValueError("bad media frame")
        self.received += len(raw)


async def bridge(ws, modem, allowed, *, pcm24=False, handoff=None, timeout=None):
    if json.loads(await asyncio.wait_for(ws.recv(), 5)) != {"type": "ready", "version": 1}:
        raise ValueError("unsupported protocol")
    state = "idle"
    call = retired = None
    recording = playback = chunks = clip = current = flow = None
    missing_since = None

    if handoff and handoff.deadline is not None:
        grant = json.loads(await asyncio.wait_for(ws.recv(), 3))
        if not await handoff.still_connected(modem):
            raise ConnectionError("line changed")
        call, state = handoff.call, "connected"
        handoff.accept(grant, call, modem.active_line, resumed=True)
        if timeout is not None:
            timeout.reschedule(None)

    async def halt(task):
        if task:
            if not task.cancelling():
                task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    async def ended():
        nonlocal state, call, retired, recording, playback, chunks, current, flow, clip
        if handoff:
            handoff.clear()
        retired = _EndedCall(call, chunks)
        if current:
            current.interrupt()
        await halt(recording)
        await halt(playback)
        if flow:
            await halt(flow.notification)
        recording = playback = chunks = current = flow = clip = None
        await send(ws, json.dumps({"type": "ended", "callId": call}))
        state, call = "idle", None

    async def poll():
        nonlocal state, missing_since
        status = await modem.status()
        if state == "idle":
            if status == 4:
                await send(ws, '{"type":"ring"}')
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
                await send(ws, json.dumps({"type": "connected", "callId": call}))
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
                    if retired:
                        retired.discard(raw)
                        continue
                    if chunks is None:
                        raise ValueError("bad media frame")
                    chunks.receive(raw)
                    continue
                msg = json.loads(raw)
                action = msg["type"]
                if retired and msg.get("callId") == retired.call_id:
                    retired.control(msg)
                elif action == "dial" and state == "idle":
                    number = msg["number"]
                    if not PHONE.fullmatch(number) or number not in allowed or await modem.status() is not None:
                        raise ValueError("dial refused")
                    call, state, retired = msg["callId"], "dialing", None
                    missing_since = None
                    await modem.at("ATD" + number + ";")
                elif action == "ringing" and state == "pending":
                    call, state, retired = msg["callId"], "ringing", None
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
                elif action == "recovery" and handoff and state == "connected" and not recording:
                    handoff.accept(msg, call, modem.active_line, resumed=False)
                elif action == "stream" and state == "connected" and not recording:
                    if "flow" in msg:
                        flow = Flow(ws, tasks, call, msg["flow"])
                    recording = tasks.create_task(capture(ws, flow))
                elif action == "captured" and flow:
                    flow.confirm(msg["frames"])
                elif action == "flow" and flow:
                    flow.update(msg["flow"])
                elif action == "play" and recording and (not playback or playback.done()):
                    direct = msg.get("mime") == PCM24
                    if direct and not (pcm24 and flow):
                        raise ValueError("unnegotiated PCM playback")
                    clip = msg["clipId"]
                    current = chunks = Clip(clip, flow.window if flow else None)
                    current.task = playback = tasks.create_task(play(ws, msg, chunks))
                    if flow:
                        flow.bind(current)
                elif action == "playEnd" and chunks is not None and msg["clipId"] == clip:
                    if (not chunks.received or chunks.received != msg["bytes"]
                            or (direct and chunks.received % 2)):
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
    except BaseExceptionGroup as errors:
        # A clean close, protocol error, cancelled process or failed child must
        # still hang up. Only a broken transport can enter bounded recovery.
        if (handoff and state == "connected" and handoff.call == call
                and _broken_link(errors)):
            handoff.disconnected()
        raise
    finally:
        if state != "idle" and not (handoff and handoff.deadline is not None):
            await modem.at("ATH")

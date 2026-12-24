"""ServiceCat AT + ALSA bridge for a dedicated Linux cellular modem (Python 3.11+)."""
import asyncio
import contextlib
import json
import os
import re
import signal
import time
from urllib.parse import urlsplit

import serial
from websockets.asyncio.client import connect

PHONE = re.compile(r"\+[1-9][0-9]{6,14}")
PCM = ["-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", "16000"]


class Direct(connect):
    def process_redirect(self, exc):
        return exc  # Never forward the bearer or accept commands after a redirect.


class Modem:
    def __init__(self, port):
        self.port = port

    def exchange(self, command):
        self.port.reset_input_buffer()
        self.port.write((command + "\r").encode("ascii"))
        end = time.monotonic() + 4
        lines = []
        while time.monotonic() < end:
            line = self.port.readline(512).decode("ascii", "ignore").strip()
            if line == "OK":
                return lines
            if line in {"NO CARRIER", "BUSY", "NO ANSWER"}:
                if command.startswith("AT+CLCC"):
                    continue
                raise ConnectionError("call unavailable")
            if "ERROR" in line:
                raise ConnectionError("modem rejected AT request")
            if line:
                lines.append(line)
        raise TimeoutError("AT timeout")

    async def at(self, command):
        # Serialize AT operations even if cancellation races a pending read.
        task = asyncio.create_task(asyncio.to_thread(self.exchange, command))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            await task
            raise

    async def status(self):
        lines = await self.at("AT+CLCC")
        rows = [line for line in lines if line.startswith("+CLCC:")]
        if not rows:
            return None
        if len(rows) != 1:
            raise ConnectionError("requires single-call mode")
        match = re.match(r"\+CLCC:\s*\d+,\s*[01],\s*([0-5]),\s*0,", rows[0])
        if not match:
            raise ConnectionError("requires a voice call")
        return int(match[1])


async def terminate(process):
    if process.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            process.kill()
    if process.stdout:
        await process.stdout.read()
    await process.wait()


async def capture(ws):
    proc = await asyncio.create_subprocess_exec(
        "arecord", "-D", os.environ["SIM_CAPTURE"], *PCM, "--buffer-time=80000",
        "--period-time=20000", stdout=asyncio.subprocess.PIPE, limit=3200,
    )
    try:
        while True:
            await ws.send(await proc.stdout.readexactly(640))
    finally:
        await terminate(proc)


class Clip(asyncio.StreamReader):
    # Suspend only the playback process. Capture and call control stay live.
    player = None
    paused = False

    def pause(self, value):
        self.paused = value
        if self.player and self.player.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                self.player.send_signal(signal.SIGSTOP if value else signal.SIGCONT)


async def play(ws, msg, chunks):
    # Decode only inline audio via stdin. Both directions stay open during playback.
    rd, wr = os.pipe()
    try:
        player = await asyncio.create_subprocess_exec(
            "aplay", "-D", os.environ["SIM_PLAYBACK"], *PCM, "--buffer-time=80000",
            "--period-time=20000", stdin=rd,
        )
        try:
            chunks.player = player
            if chunks.paused:
                chunks.pause(True)
            decoder = await asyncio.create_subprocess_exec(
                "ffmpeg", "-loglevel", "error", "-protocol_whitelist", "pipe",
                "-format_whitelist", "mp3,wav,ogg,matroska,webm,aac,flac",
                "-analyzeduration", "50000", "-probesize", "32768",
                "-i", "pipe:0", "-vn", "-f", "s16le", "-ar", "16000",
                "-ac", "1", "pipe:1", stdin=asyncio.subprocess.PIPE, stdout=wr,
            )
            os.close(wr)
            wr = None
            try:
                while chunk := await chunks.read(16384):
                    decoder.stdin.write(chunk)
                    await decoder.stdin.drain()
                decoder.stdin.close()
                if await decoder.wait() or await player.wait():
                    raise ConnectionError("ALSA playback failed")
                await ws.send(json.dumps({"type": "played", "clipId": msg["clipId"],
                                          "callId": msg["callId"]}))
            finally:
                await terminate(decoder)
        finally:
            await terminate(player)
    finally:
        os.close(rd)
        if wr is not None:
            os.close(wr)


async def bridge(ws, modem, allowed):
    if json.loads(await asyncio.wait_for(ws.recv(), 5)) != {"type": "ready", "version": 1}:
        raise ValueError("unsupported protocol")
    state = "idle"
    call = None
    recording = playback = chunks = clip = current = None
    missing_since = None

    async def halt(task):
        if task:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    async def ended():
        nonlocal state, call, recording, playback, chunks, current
        await halt(recording)
        await halt(playback)
        recording = playback = chunks = current = None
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
                    if chunks is None or not raw or received + len(raw) > 8388608:
                        raise ValueError("bad media frame")
                    received += len(raw)
                    chunks.feed_data(raw)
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
                    await modem.at("ATH")
                    if await modem.status() is not None:
                        raise ConnectionError("hangup not confirmed")
                    await ended()
                elif action == "stream" and state == "connected" and not recording:
                    recording = tasks.create_task(capture(ws))
                elif action == "play" and recording and (not playback or playback.done()):
                    received = 0
                    clip = msg["clipId"]
                    current = chunks = Clip()
                    playback = tasks.create_task(play(ws, msg, chunks))
                elif action == "playEnd" and chunks is not None and msg["clipId"] == clip:
                    if not received or received != msg["bytes"]:
                        raise ValueError("truncated audio")
                    chunks.feed_eof()
                    chunks = None
                elif action in ("hold", "resume"):
                    if msg["clipId"] == clip and current:
                        current.pause(action == "hold")
                elif action == "stop":
                    if msg["clipId"] == clip:
                        await halt(playback)
                        playback = chunks = current = None
                else:
                    raise ValueError("unexpected message")
    finally:
        if state != "idle":
            await modem.at("ATH")


async def main():
    url = os.environ["SIM_URL"]
    target = urlsplit(url)
    if target.scheme != "wss" and not (
        target.scheme == "ws" and target.hostname in {"127.0.0.1", "::1", "localhost"}
    ):
        raise ValueError("WSS required")
    token = os.environ.pop("SIM_TOKEN")
    allowed = {s for s in os.environ.pop("SIM_ALLOW_DIAL", "").split(",") if s}
    if not all(PHONE.fullmatch(s) for s in allowed):
        raise ValueError("expected E.164 allowlist")
    for name in ("SIM_AT", "SIM_CAPTURE", "SIM_PLAYBACK"):
        if not os.environ[name]:
            raise ValueError(name + " required")
    task = asyncio.current_task()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, task.cancel)
    while True:
        try:
            with serial.Serial(os.environ["SIM_AT"], int(os.getenv("SIM_BAUD", "115200")),
                               timeout=0.2, write_timeout=1, exclusive=True) as port:
                modem = Modem(port)
                await modem.at("AT")
                if "+CPIN: READY" not in await modem.at("AT+CPIN?"):
                    raise ConnectionError("SIM unavailable")
                await modem.at("ATS0=0")  # No autonomous answer.
                if await modem.status() not in (None, 4):
                    raise ConnectionError("modem busy")
                async with Direct(url, compression=None, max_size=16384, ping_interval=5,
                                  ping_timeout=8, close_timeout=2,
                                  additional_headers={"Authorization": "Bearer " + token}) as ws:
                    await ws.send('{"type":"capabilities","pause":true}')
                    await bridge(ws, modem, allowed)
        except Exception as error:
            # Exception details can contain bearer headers or numbers.
            print("SIM disconnected:", type(error).__name__, flush=True)
        await asyncio.sleep(3)


if __name__ == "__main__":
    with contextlib.suppress(asyncio.CancelledError):
        asyncio.run(main())

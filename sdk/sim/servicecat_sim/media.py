"""Bounded duplex media for a Linux terminal. No serial or cloud SDK dependency."""
import asyncio
import contextlib
import fcntl
import json
import math
import os
import signal
import time
from struct import iter_unpack

from .uplink import ACK_FRAMES, MAX_FRAMES, UploadWindow

PCM = ["-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", "16000"]
MAX_CLIP = 8 * 1024 * 1024


async def send(ws, packet):
    # On a persistent stall terminate this connection, never replay buffered
    # audio on a new call. Local capture is independent of this await.
    async with asyncio.timeout(3):
        await ws.send(packet)


class Gate:
    """Mirror speech.ts onset and release using 20 ms, 16 kHz mono S16LE."""
    def __init__(self, config):
        self.attack = config["attackMs"]
        self.end = config.get("endMs", 480)
        self.threshold = config["threshold"]
        self.adaptive = config.get("adaptive", True)
        self.sustain = config.get("sustainRatio", 1)
        if not (20 <= self.attack <= 500 and 200 <= self.end <= 2000
                and .003 <= self.threshold <= .2 and .5 <= self.sustain <= 1):
            raise ValueError("invalid speech gate")
        self.floor = .003
        self.duration = self.quiet = 0
        self.speaking = False

    def sample(self, frame):
        rms = math.sqrt(sum(s * s for s, in iter_unpack("<h", frame)) / 320) / 32768
        level = self.threshold
        if self.adaptive:
            level = max(level, min(self.floor * 2.8, .09))
        if self.speaking:
            self.duration += 20
            self.quiet = 0 if rms > level * self.sustain else self.quiet + 20
            if self.quiet >= self.end or self.duration >= 20000:
                self.duration = self.quiet = 0
                self.speaking = False
        elif rms > level:
            self.duration += 20
            self.speaking = self.duration >= self.attack
        else:
            self.duration = 0
            self.floor = self.floor * .96 + rms * .04
        return self.speaking


class Flow:
    """Call-local credits. A blocked writer retains at most one successor frame."""
    def __init__(self, ws, tasks, call_id, config):
        self.ws, self.tasks, self.call_id = ws, tasks, call_id
        self.sent = self.confirmed = self.dropped = 0
        self.ready = asyncio.Event()
        self.frame = self.clip = self.notification = None
        self.uplink = None
        self.update(config)

    def update(self, config):
        self.window = config["windowBytes"]
        self.limit = config["uploadFrames"]
        if not (type(self.window) is int and 1 <= self.window <= 65536
                and type(self.limit) is int and ACK_FRAMES <= self.limit <= 100
                and config["mode"] in {"immediate", "off", "semantic"}):
            raise ValueError("invalid media window")
        self.limit = min(self.limit, MAX_FRAMES)
        if config.get("adaptiveUpload") is not True:
            self.uplink = None
        elif not self.uplink or self.uplink.ceiling != self.limit:
            self.uplink = UploadWindow(self.limit)
        self.gate = Gate(config) if config["mode"] == "immediate" else None
        if self.clip:
            self.clip.window = self.window

    def bind(self, clip):
        self.clip = clip
        # A previous reply may still be crossing the network at speech onset.
        if self.gate and self.gate.speaking:
            self.interrupt()

    def interrupt(self):
        start = time.monotonic()
        if self.clip and self.clip.interrupt():
            if self.notification and not self.notification.done():
                self.notification.cancel()
            self.notification = self.tasks.create_task(self.report(self.clip, start))

    async def report(self, clip, start):
        packet = {"type": "barge", "callId": self.call_id, "clipId": clip.clip_id}
        if clip.player:
            # Measure process exit, not remote delivery or speaker drain.
            with contextlib.suppress(TimeoutError):
                async with asyncio.timeout(.15):
                    await clip.player.wait()
                packet["stopMs"] = round((time.monotonic() - start) * 1000)
        await send(self.ws, json.dumps(packet))

    def confirm(self, frames):
        if type(frames) is not int or not self.confirmed <= frames <= self.sent:
            raise ValueError("invalid capture acknowledgement")
        if self.uplink and self.confirmed != frames:
            self.uplink.acknowledge(frames)
        self.confirmed = frames

    @property
    def target(self):
        return self.uplink.target if self.uplink else self.limit

    def offer(self, frame):
        if self.gate and self.gate.sample(frame):
            self.interrupt()
        if self.sent - self.confirmed >= self.target:
            self.dropped += 1
            return
        if self.frame is not None:
            self.dropped += 1
        self.frame = frame
        self.ready.set()

    async def upload(self):
        while True:
            await self.ready.wait()
            self.ready.clear()
            while self.frame is not None:
                # A policy update or ACK may shrink the target while the
                # previous write is pending. Never replay an expired frame.
                if self.sent - self.confirmed >= self.target:
                    self.frame = None
                    self.dropped += 1
                    break
                if self.dropped:
                    dropped, self.dropped = self.dropped, 0
                    await send(self.ws, json.dumps({"type": "gap", "callId": self.call_id,
                                                    "dropped": dropped}))
                    continue
                if self.uplink and self.uplink.reported != self.target:
                    self.uplink.reported = self.target
                    await send(self.ws, json.dumps({"type": "uplink", "callId": self.call_id,
                                                    "frames": self.target}))
                    continue
                frame, self.frame = self.frame, None
                self.sent += 1
                if self.uplink:
                    self.uplink.sent(self.sent)
                await send(self.ws, frame)


async def terminate(process):
    if process.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            process.kill()
    if process.stdout:
        await process.stdout.read()
    await process.wait()


async def capture(ws, flow=None):
    proc = await asyncio.create_subprocess_exec(
        "arecord", "-D", os.environ["SIM_CAPTURE"], *PCM, "--buffer-time=80000",
        "--period-time=20000", stdout=asyncio.subprocess.PIPE, limit=3200,
    )
    try:
        async with asyncio.TaskGroup() as tasks:
            if flow:
                tasks.create_task(flow.upload())
            while True:
                frame = await proc.stdout.readexactly(640)
                if flow:
                    flow.offer(frame)
                    # readexactly can return several already-buffered frames
                    # without yielding. Give the writer a chance between them.
                    await asyncio.sleep(0)
                else:
                    await send(ws, frame)
    finally:
        await terminate(proc)


class Clip:
    """Playback state retained until stop, so late binary frames can be discarded."""
    def __init__(self, clip_id, window=None):
        self.reader = asyncio.StreamReader()
        self.clip_id = clip_id
        self.window = window
        self.player = self.task = None
        self.received = self.consumed = 0
        self.stopped = self.completed = False
        self.running = asyncio.Event()
        self.running.set()

    def receive(self, chunk):
        if not chunk or self.received + len(chunk) > MAX_CLIP:
            raise ValueError("bad media frame")
        self.received += len(chunk)
        if self.stopped:
            return
        if self.window and self.received - self.consumed > self.window:
            raise ValueError("playback window exceeded")
        self.reader.feed_data(chunk)

    def interrupt(self):
        if self.stopped or self.completed or not self.task or self.task.done():
            return False
        self.stopped = True
        self.reader = None
        # Stop ALSA synchronously before waiting for a cloud command, decoder
        # cleanup, capture credits, or even an available network write.
        if self.player and self.player.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                self.player.kill()
        self.task.cancel()
        return True

    def pause(self, value):
        if self.stopped:
            return
        if value:
            self.running.clear()
        else:
            self.running.set()
        if self.player and self.player.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                self.player.send_signal(signal.SIGSTOP if value else signal.SIGCONT)


def small_pipe(pipe):
    # Linux can round up to its page size. An unprivileged container may
    # forbid resizing, in which case the application window still applies.
    with contextlib.suppress(OSError):
        fcntl.fcntl(pipe, fcntl.F_SETPIPE_SZ, 4096)


async def play(ws, msg, chunks):
    rd, wr = os.pipe()
    try:
        if chunks.window:
            small_pipe(wr)
        player = await asyncio.create_subprocess_exec(
            "aplay", "-D", os.environ["SIM_PLAYBACK"], *PCM, "--buffer-time=80000",
            "--period-time=20000", stdin=rd,
        )
        try:
            chunks.player = player
            if not chunks.running.is_set():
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
                if chunks.window:
                    transport = decoder.stdin.transport
                    transport.set_write_buffer_limits(high=0)
                    small_pipe(transport.get_extra_info("pipe"))
                ref = {"clipId": msg["clipId"], "callId": msg["callId"]}
                while chunk := await chunks.reader.read(16384):
                    await chunks.running.wait()
                    decoder.stdin.write(chunk)
                    await decoder.stdin.drain()
                    if chunks.window:
                        await chunks.running.wait()
                        chunks.consumed += len(chunk)
                        await send(ws, json.dumps({"type": "consumed", **ref, "bytes": chunks.consumed}))
                decoder.stdin.close()
                if await decoder.wait() or await player.wait():
                    raise ConnectionError("ALSA playback failed")
                chunks.completed = True
                await send(ws, json.dumps({"type": "played", **ref}))
            finally:
                await terminate(decoder)
        finally:
            await terminate(player)
    finally:
        os.close(rd)
        if wr is not None:
            os.close(wr)

"""Capture, speech onset, and call-local network credits."""
import asyncio
import contextlib
import json
import math
import os
import time
from struct import iter_unpack

from .playback import Clip, MAX_CLIP, play  # Preserve the 0.3 media import path.
from .transport import pcm_options, send, terminate
from .uplink import ACK_FRAMES, MAX_FRAMES, UploadWindow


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
        if self.frame is not None:
            self.dropped += 1
            self.frame = None
        if self.sent - self.confirmed >= self.target:
            self.dropped += 1
            return
        self.frame = frame
        self.ready.set()

    async def _gap(self):
        dropped, self.dropped = self.dropped, 0
        await send(self.ws, json.dumps({"type": "gap", "callId": self.call_id,
                                         "dropped": dropped}))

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
                # At most one gap and one target report before each frame.
                # Otherwise an offer during every slow gap write can starve
                # media forever. Forward the freshest frame and carry any
                # additional loss count to the next boundary.
                announced = bool(self.dropped)
                if announced:
                    await self._gap()
                if self.uplink and self.uplink.reported != self.target:
                    self.uplink.reported = self.target
                    await send(self.ws, json.dumps({"type": "uplink", "callId": self.call_id,
                                                    "frames": self.target}))
                    if not announced and self.dropped:
                        await self._gap()
                if self.frame is None:
                    break
                if self.sent - self.confirmed >= self.target:
                    continue  # Drop via the credit guard above.
                frame, self.frame = self.frame, None
                self.sent += 1
                if self.uplink:
                    self.uplink.sent(self.sent)
                await send(self.ws, frame)


async def capture(ws, flow=None):
    proc = await asyncio.create_subprocess_exec(
        "arecord", "-D", os.environ["SIM_CAPTURE"], *pcm_options(16000),
        stdout=asyncio.subprocess.PIPE, limit=3200,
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

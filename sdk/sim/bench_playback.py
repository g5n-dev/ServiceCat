"""Local decoder benchmark. Read silence into a byte sink, never a physical device."""
import asyncio
import io
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time
import wave
from unittest.mock import patch

from servicecat_sim.playback import PCM24, Clip, play

# Both paths have the same replacement player and real subprocess pipes.
SINK = """import sys, time
first = sys.stdin.buffer.read1(8192)
stamp = time.monotonic_ns()
print(stamp, len(first) + len(sys.stdin.buffer.read()))
"""


def payloads():
    silence = bytes(48000)
    container = io.BytesIO()
    with wave.open(container, "wb") as f:
        f.setparams((1, 2, 24000, 0, "NONE", ""))
        f.writeframes(silence)
    return {"audio/wav": container.getvalue(), PCM24: silence}


class LocalSender:
    """Start with one application window. Replenish only on decoder ACKs."""
    def __init__(self, payload, clip):
        self.payload = payload
        self.clip = clip
        self.sent = 0
        self.played = False
        self.fill()

    def fill(self):
        while self.sent < len(self.payload):
            available = self.clip.window - (self.sent - self.clip.consumed)
            if not available:
                return
            part = self.payload[self.sent:self.sent + min(available, 2048)]
            self.clip.receive(part)
            self.sent += len(part)
            if self.sent == len(self.payload):
                self.clip.reader.feed_eof()

    async def send(self, message):
        ack = json.loads(message)
        if ack["type"] == "consumed":
            self.fill()
        elif ack["type"] == "played":
            self.played = True


async def measure(mime, payload):
    spawn = asyncio.create_subprocess_exec
    clip = Clip("segment", 8192)
    wire = LocalSender(payload, clip)
    with tempfile.TemporaryFile() as receipt:
        async def launch(program, *args, **options):
            if program == "aplay":
                return await spawn(sys.executable, "-S", "-c", SINK, stdout=receipt, **options)
            if program != "ffmpeg":
                raise ValueError("unexpected subprocess")
            return await spawn(program, *args, **options)

        with patch.dict(os.environ, SIM_PLAYBACK="no-device"), patch("asyncio.create_subprocess_exec", launch):
            async with asyncio.timeout(5):
                start = time.monotonic_ns()
                await play(wire, {"callId": "call", "clipId": clip.clip_id, "mime": mime}, clip)
        receipt.seek(0)
        stamp, size = map(int, receipt.read().split())
        if not wire.played or clip.consumed != len(payload) or size != (48000 if mime == PCM24 else 32000):
            raise ValueError("incomplete delivery")
        return round((stamp - start) / 1e6, 3)


async def main():
    payload = payloads()
    rows = {key: [] for key in payload}
    for iteration in range(11):
        for mime in (reversed(payload) if iteration % 2 else payload):
            ms = await measure(mime, payload[mime])
            if iteration:
                rows[mime].append(ms)
    print(json.dumps({
        "python": sys.version.split()[0], "windowBytes": 8192,
        "firstPipeReadMs": rows,
        "medianMs": {name: round(statistics.median(values), 3) for name, values in rows.items()},
        "ffmpeg": subprocess.check_output(["ffmpeg", "-version"], text=True).splitlines()[0],
    }, indent=2))


if __name__ == "__main__":
    asyncio.run(main())

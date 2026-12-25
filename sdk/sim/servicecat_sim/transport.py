"""Shared process lifetime and bounded WebSocket writes."""
import asyncio
import contextlib


def pcm_options(rate):
    return ["-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", str(rate),
            "--buffer-time=80000", "--period-time=20000"]


async def send(ws, packet):
    # On a persistent stall terminate this connection, never replay buffered
    # audio on a new call. Local capture is independent of this await.
    async with asyncio.timeout(3):
        await ws.send(packet)


async def terminate(process):
    if process.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            process.kill()
    if process.stdout:
        await process.stdout.read()
    await process.wait()

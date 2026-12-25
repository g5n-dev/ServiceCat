"""Own one ordered clip, its subprocesses and its consumption receipts."""
import asyncio
import contextlib
import fcntl
import json
import os
import signal

from .transport import pcm_options, send, terminate

MAX_CLIP = 8 * 1024 * 1024
PCM24 = "audio/pcm;rate=24000"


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


@contextlib.asynccontextmanager
async def _pipeline(chunks, direct):
    # Raw PCM needs only aplay. Other formats keep the FFmpeg restrictions and
    # conversion to 16 kHz. The parent never keeps a second reader alive.
    async with contextlib.AsyncExitStack() as stack:
        rd = wr = decoder = None
        try:
            if not direct:
                rd, wr = os.pipe()
                if chunks.window:
                    small_pipe(wr)
            player = await asyncio.create_subprocess_exec(
                "aplay", "-D", os.environ["SIM_PLAYBACK"], *pcm_options(24000 if direct else 16000),
                stdin=asyncio.subprocess.PIPE if direct else rd,
            )
            stack.push_async_callback(terminate, player)
            chunks.player = player
            if not chunks.running.is_set():
                chunks.pause(True)
            if not direct:
                decoder = await asyncio.create_subprocess_exec(
                    "ffmpeg", "-loglevel", "error", "-protocol_whitelist", "pipe",
                    "-format_whitelist", "mp3,wav,ogg,matroska,webm,aac,flac",
                    "-analyzeduration", "50000", "-probesize", "32768",
                    "-i", "pipe:0", "-vn", "-f", "s16le", "-ar", "16000",
                    "-ac", "1", "pipe:1", stdin=asyncio.subprocess.PIPE, stdout=wr,
                )
                stack.push_async_callback(terminate, decoder)
        finally:
            if rd is not None:
                os.close(rd)
            if wr is not None:
                os.close(wr)
        sink = (decoder or player).stdin
        if chunks.window:
            sink.transport.set_write_buffer_limits(high=0)
            small_pipe(sink.transport.get_extra_info("pipe"))
        yield sink, player, decoder


async def _supervise(process, name, chunks):
    # Process failures must wake a stalled media reader or a paused writer.
    code = await process.wait()
    if code and not chunks.stopped:
        raise ConnectionError(name + " failed")


async def play(ws, msg, chunks):
    ref = {"clipId": msg["clipId"], "callId": msg["callId"]}
    direct = msg.get("mime") == PCM24
    async with _pipeline(chunks, direct) as (sink, player, decoder):
        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(_supervise(player, "ALSA playback", chunks))
            if decoder:
                tasks.create_task(_supervise(decoder, "FFmpeg decoding", chunks))
            while chunk := await chunks.reader.read(16384):
                await chunks.running.wait()
                sink.write(chunk)
                await sink.drain()
                if chunks.window:
                    await chunks.running.wait()
                    chunks.consumed += len(chunk)
                    await send(ws, json.dumps({"type": "consumed", **ref, "bytes": chunks.consumed}))
            sink.close()
    chunks.completed = True
    await send(ws, json.dumps({"type": "played", **ref}))

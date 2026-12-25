"""Exercise the Linux bridge on a pseudo-TTY without a cellular modem."""
import asyncio
import json
import os
import pty
import sys
import unittest
import tempfile
from unittest.mock import patch
from pathlib import Path

import serial

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sdk" / "sim"))
from gateway import Modem, bridge
from servicecat_sim.cli import media_headers
from servicecat_sim.media import Clip, Flow, Gate
from servicecat_sim.playback import PCM24, play


class Wire:
    def __init__(self):
        self.inbox = asyncio.Queue()
        self.outbox = asyncio.Queue()

    async def recv(self):
        packet = await self.inbox.get()
        return packet if isinstance(packet, bytes) else json.dumps(packet)

    async def send(self, message):
        self.outbox.put_nowait(message if isinstance(message, bytes) else json.loads(message))


class TestGateway(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        server, slave = pty.openpty()
        port = serial.Serial(os.ttyname(slave), timeout=.1)
        os.close(slave)
        self.addCleanup(os.close, server)
        self.addCleanup(port.close)
        self.commands = []
        self.status = None
        self.wire = Wire()
        self.modem = Modem(port)
        self.sent = asyncio.Queue()
        self.dial = {"type": "dial", "number": "+15550100123", "callId": "test-id"}

        def respond():
            command = os.read(server, 1024).decode("ascii").strip()
            self.commands.append(command)
            self.sent.put_nowait(command)
            response = ""
            if command == "AT+CLCC" and self.status is not None:
                response = f"+CLCC: 1,0,{self.status},0,0\r\n"
            elif command.startswith("ATD"):
                self.status = 2
            elif command == "ATA":
                self.status = 0
            elif command == "ATH":
                self.status = None
            os.write(server, (response + "OK\r\n").encode("ascii"))

        loop = asyncio.get_running_loop()
        loop.add_reader(server, respond)
        self.addCleanup(loop.remove_reader, server)
        self.wire.inbox.put_nowait({"type": "ready", "version": 1})

    async def test_dial_disconnect(self):
        self.wire.inbox.put_nowait(self.dial)
        task = asyncio.create_task(bridge(self.wire, self.modem, {self.dial["number"]}))
        async with asyncio.timeout(3):
            while not (await self.sent.get()).startswith("ATD"):
                pass
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual(self.commands[-2:], ["ATD+15550100123;", "ATH"])

    async def test_denied(self):
        self.wire.inbox.put_nowait(self.dial)
        with self.assertRaises(ExceptionGroup) as group:
            await bridge(self.wire, self.modem, set())
        self.assertEqual(str(group.exception.exceptions[0]), "dial refused")
        self.assertFalse(any(x.startswith("ATD") for x in self.commands))

    async def test_remote_end_drains_late_ack_and_media_then_reuses_connection(self):
        self.status = 4
        ws = self.wire
        opened = asyncio.Queue()
        captures = asyncio.Queue()
        config = dict(windowBytes=8192, uploadFrames=16, mode="off", adaptiveUpload=True)

        async def recording(ws, flow):
            captures.put_nowait(flow)
            await flow.upload()

        async def playing(ws, msg, chunks):
            opened.put_nowait(chunks)
            await asyncio.Future()

        def feed(action, call="first", **fields):
            ws.inbox.put_nowait(dict(type=action, callId=call, **fields))

        with patch("servicecat_sim.bridge.capture", recording), patch("servicecat_sim.bridge.play", playing):
            async with asyncio.timeout(7), asyncio.TaskGroup() as tasks:
                task = tasks.create_task(bridge(ws, self.modem, {self.dial["number"]}))
                self.assertEqual(await ws.outbox.get(), {"type": "ring"})
                feed("ringing")
                feed("answer")
                self.assertEqual(await ws.outbox.get(), {"type": "connected", "callId": "first"})
                feed("stream", flow=config)
                original = await captures.get()
                for _ in range(4):
                    original.offer(bytes(640))
                    self.assertEqual(await ws.outbox.get(), bytes(640))
                feed("play", clipId="a")
                previous = await opened.get()
                ws.inbox.put_nowait(b"one")
                self.status = None  # Remote end via CLCC while the ACK is still in flight.
                self.assertEqual(await ws.outbox.get(), {"type": "ended", "callId": "first"})
                self.assertTrue(previous.stopped)
                self.assertTrue(previous.task.cancelled())
                self.assertEqual(previous.received, 3)
                feed("captured", frames=4)
                feed("flow", flow=config)
                feed("hold", clipId="a")
                ws.inbox.put_nowait(b"two")
                feed("resume", clipId="a")
                feed("playEnd", clipId="a", bytes=6)
                feed("play", clipId="b")
                ws.inbox.put_nowait(b"three")
                feed("stop", clipId="b")
                feed("hangup")
                ws.inbox.put_nowait(self.dial)
                while not (await self.sent.get()).startswith("ATD"):
                    pass
                self.status = 0
                self.assertEqual(await ws.outbox.get(), {"type": "connected", "callId": "test-id"})
                self.assertNotIn("ATH", self.commands)
                self.assertEqual(original.confirmed, 0)
                feed("stream", "test-id", flow=config)
                fresh = await captures.get()
                self.assertEqual((fresh.sent, fresh.confirmed), (0, 0))
                feed("play", "test-id", clipId="c")
                current = await opened.get()
                self.assertEqual(current.clip_id, "c")
                ws.inbox.put_nowait(b"fresh")
                self.assertEqual(await current.reader.readexactly(5), b"fresh")
                feed("hangup", "test-id")
                self.assertEqual(await ws.outbox.get(), {"type": "ended", "callId": "test-id"})
                task.cancel()

    async def test_drain_rejects_unclaimed_media_and_unrelated_calls(self):
        for packets, reason in [
            ([b"no-clip"], "bad media frame"),
            ([dict(type="captured", callId="unknown", frames=4)], "stale call"),
            ([self.dial], "unexpected message for ended call"),
            ([dict(type="play", callId="test-id", clipId="a"),
              {**self.dial, "callId": "second"}, b"orphan"], "bad media frame"),
        ]:
            with self.subTest(reason=reason):
                ws = Wire()
                ws.inbox.put_nowait({"type": "ready", "version": 1})
                ws.inbox.put_nowait(self.dial)
                ws.inbox.put_nowait({"type": "hangup", "callId": "test-id"})
                for packet in packets:
                    ws.inbox.put_nowait(packet)
                async with asyncio.timeout(3):
                    with self.assertRaises(ExceptionGroup) as group:
                        await bridge(ws, self.modem, {self.dial["number"]})
                self.assertEqual(str(group.exception.exceptions[0]), reason)

    async def test_duplex_pipes(self):
        # Replace the physical sound card and codec with byte streams.
        self.status = 4
        ws = self.wire
        spawn = asyncio.create_subprocess_exec
        with tempfile.TemporaryDirectory() as tmp:
            sink = Path(tmp) / "received"
            commands = {
                "arecord": "import os,time; os.write(1,bytes(640)); time.sleep(30)",
                "ffmpeg": "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())",
                "aplay": "import sys; open(sys.argv[1], 'wb').write(sys.stdin.buffer.read())",
            }

            async def transport(program, *args, **kwargs):
                return await spawn(sys.executable, "-c", commands[program], sink, **kwargs)

            with patch.dict(os.environ, SIM_CAPTURE="in", SIM_PLAYBACK="out"), \
                 patch("asyncio.create_subprocess_exec", transport):
                async with asyncio.timeout(8):
                    task = asyncio.create_task(bridge(ws, self.modem, set()))
                    self.assertEqual(await ws.outbox.get(), {"type": "ring"})
                    for action in ("ringing", "answer"):
                        ws.inbox.put_nowait({"type": action, "callId": "c"})
                    self.assertEqual(await ws.outbox.get(), {"type": "connected", "callId": "c"})
                    ws.inbox.put_nowait({"type": "stream", "callId": "c"})
                    self.assertEqual(await ws.outbox.get(), bytes(640))
                    ws.inbox.put_nowait({"type": "play", "callId": "c", "clipId": "k", "mime": "audio/mpeg"})
                    ws.inbox.put_nowait({"type": "hold", "callId": "c", "clipId": "k"})
                    ws.inbox.put_nowait(b"ab")
                    ws.inbox.put_nowait(b"cd")
                    ws.inbox.put_nowait({"type": "playEnd", "callId": "c", "clipId": "k", "bytes": 4})
                    await asyncio.sleep(.08)
                    self.assertTrue(ws.outbox.empty())
                    ws.inbox.put_nowait({"type": "resume", "callId": "c", "clipId": "k"})
                    self.assertEqual(await ws.outbox.get(), {"type": "played", "callId": "c", "clipId": "k"})
                    self.assertEqual(sink.read_bytes(), b"abcd")
                    ws.inbox.put_nowait({"type": "hangup", "callId": "c"})
                    self.assertEqual(await ws.outbox.get(), {"type": "ended", "callId": "c"})
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task

    async def test_flow_ack_releases_only_current_bytes(self):
        self.status = 4
        ws = self.wire
        spawn = asyncio.create_subprocess_exec
        players = []
        capture_flow = asyncio.Future()

        async def recording(_ws, flow):
            capture_flow.set_result(flow)
            await asyncio.Future()

        async def transport(program, *args, **kwargs):
            # A process blocked in read until stop or EOF, no hardware.
            proc = await spawn(sys.executable, "-c", "import sys; sys.stdin.buffer.read()", **kwargs)
            if program == "aplay":
                players.append(proc)
            return proc

        config = dict(windowBytes=8192, uploadFrames=16, mode="semantic",
                      threshold=.012, attackMs=60, endMs=480, adaptive=True, sustainRatio=1)
        ref = dict(callId="c", clipId="k")

        def feed(action, **data):
            ws.inbox.put_nowait({**ref, "type": action, **data})

        with patch.dict(os.environ, SIM_PLAYBACK="out"), \
             patch("servicecat_sim.bridge.capture", recording), \
             patch("asyncio.create_subprocess_exec", transport):
            async with asyncio.timeout(8):
                task = asyncio.create_task(bridge(ws, self.modem, set()))
                self.assertEqual(await ws.outbox.get(), {"type": "ring"})
                for action in ("ringing", "answer"):
                    feed(action)
                self.assertEqual(await ws.outbox.get(), {"type": "connected", "callId": "c"})
                feed("stream", flow=config)
                flow = await capture_flow
                feed("play", mime="audio/mpeg")
                feed("hold")
                ws.inbox.put_nowait(bytes(1024))
                await asyncio.sleep(.1)
                self.assertTrue(ws.outbox.empty())
                feed("resume")
                self.assertEqual(await ws.outbox.get(), {**ref, "type": "consumed", "bytes": 1024})
                ws.inbox.put_nowait(bytes(512))
                self.assertEqual(await ws.outbox.get(), {**ref, "type": "consumed", "bytes": 1536})
                self.assertIsNone(flow.gate)
                feed("flow", flow={**config, "mode": "immediate"})
                while not flow.gate:
                    await asyncio.sleep(.001)
                # Opaque, high-energy test bytes. The wire has no upload
                # credits. Local interruption still kills the blocked player.
                flow.sent = flow.limit
                active = bytes([17]) * 640
                for _ in range(2):
                    flow.offer(active)
                self.assertFalse(flow.clip.stopped)
                flow.offer(active)
                self.assertTrue(flow.clip.stopped)
                packet = await ws.outbox.get()
                self.assertGreaterEqual(packet.pop("stopMs"), 0)
                self.assertEqual(packet, {**ref, "type": "barge"})
                self.assertIsNotNone(players[0].returncode)
                self.assertIsNone(flow.clip.reader)
                ws.inbox.put_nowait(bytes(512))
                feed("playEnd", bytes=2048)
                feed("stop")
                feed("captured", frames=16)
                feed("flow", flow={**config, "mode": "off"})
                feed("play", clipId="next", mime="audio/mpeg")
                feed("stop")  # A late stop for the previous clip.
                ws.inbox.put_nowait(b"ab")
                feed("playEnd", bytes=2, clipId="next")
                self.assertEqual(await ws.outbox.get(),
                                 {**ref, "clipId": "next", "type": "consumed", "bytes": 2})
                self.assertEqual(await ws.outbox.get(), {**ref, "clipId": "next", "type": "played"})
                self.assertEqual(flow.confirmed, 16)
                self.assertIsNone(flow.gate)
                feed("hangup")
                self.assertEqual(await ws.outbox.get(), {"type": "ended", "callId": "c"})
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task

    async def test_flow_gap_precedes_fresh_frame_and_no_credit_spoofing(self):
        async with asyncio.timeout(2), asyncio.TaskGroup() as tasks:
            flow = Flow(self.wire, tasks, "call", dict(windowBytes=8192, uploadFrames=4, mode="off"))
            task = tasks.create_task(flow.upload())
            for _ in range(4):
                flow.offer(bytes(640))
                self.assertEqual(await self.wire.outbox.get(), bytes(640))
            for _ in range(5000):
                flow.offer(bytes(640))
            self.assertIsNone(flow.frame)
            self.assertTrue(self.wire.outbox.empty())
            with self.assertRaises(ValueError):
                flow.confirm(5)
            flow.confirm(4)
            flow.offer(bytes(640))
            self.assertEqual(await self.wire.outbox.get(), {"type": "gap", "callId": "call", "dropped": 5000})
            self.assertEqual(await self.wire.outbox.get(), bytes(640))
            self.assertEqual(flow.sent, 5)
            self.assertEqual(flow.dropped, 0)
            task.cancel()

    async def test_adaptive_20ms_capture_and_batched_ack(self):
        # Simulate delayed ACKs without sleeping or comparing two host clocks.
        # Each sequence wraps the timestamp ring more than three times.
        for delay_ms, target in ((10, 6), (50, 8), (100, 10), (200, 16)):
            with self.subTest(delay_ms=delay_ms), patch("servicecat_sim.uplink.monotonic_ns") as clock:
                async with asyncio.timeout(3), asyncio.TaskGroup() as tasks:
                    cfg = dict(windowBytes=8192, uploadFrames=16, mode="off", adaptiveUpload=True)
                    flow = Flow(self.wire, tasks, "c", cfg)
                    writer = tasks.create_task(flow.upload())
                    reports, pending = [], []
                    for index in range(1, 65):
                        now = index * 20
                        while pending and pending[0][0] <= now:
                            receipt, frames = pending.pop(0)
                            clock.return_value = receipt * 1_000_000
                            flow.confirm(frames)
                            flow.confirm(frames)  # Duplicate ACK cannot adjust the target.
                        clock.return_value = now * 1_000_000
                        flow.offer(bytes(640))
                        self.assertEqual(flow.dropped, 0)
                        packet = await self.wire.outbox.get()
                        if isinstance(packet, dict):
                            reports.append(packet)
                            packet = await self.wire.outbox.get()
                        self.assertEqual(packet, bytes(640))
                        if index % 4 == 0:
                            pending.append((now + delay_ms, index))
                        self.assertLessEqual(flow.sent - flow.confirmed, flow.target)
                    self.assertEqual(flow.target, target)
                    self.assertEqual(reports, [] if target == 16 else [
                        {"type": "uplink", "callId": "c", "frames": target}
                    ])
                    writer.cancel()

    async def test_adaptive_shrink_pressure_recovery_and_renegotiation(self):
        with patch("servicecat_sim.uplink.monotonic_ns") as clock:
            async with asyncio.timeout(3), asyncio.TaskGroup() as tasks:
                cfg = dict(windowBytes=8192, uploadFrames=16, mode="off", adaptiveUpload=True)
                flow = Flow(self.wire, tasks, "c", cfg)
                writer = tasks.create_task(flow.upload())
                reports = []

                async def emit():
                    flow.offer(bytes(640))
                    packet = await self.wire.outbox.get()
                    while isinstance(packet, dict):
                        reports.append(packet)
                        packet = await self.wire.outbox.get()
                    self.assertEqual(packet, bytes(640))

                clock.return_value = 0
                for _ in range(3):
                    for _ in range(4):
                        await emit()
                    flow.confirm(flow.sent)
                self.assertEqual(reports, [])  # Wait until a binary frame is pending.
                self.assertEqual(flow.target, 6)
                flow.update(cfg)
                for _ in range(6):
                    await emit()
                for _ in range(200):
                    flow.offer(bytes(640))
                self.assertEqual(flow.dropped, 200)
                self.assertEqual(flow.sent - flow.confirmed, 6)
                clock.return_value = 800_000_000
                flow.confirm(16)
                self.assertEqual(flow.target, 16)
                await emit()
                self.assertEqual(reports, [
                    {"type": "uplink", "callId": "c", "frames": 6},
                    {"type": "gap", "callId": "c", "dropped": 200},
                    {"type": "uplink", "callId": "c", "frames": 16},
                ])
                await emit()
                flow.confirm(20)
                for _ in range(6):
                    for _ in range(4):
                        await emit()
                    flow.confirm(flow.sent)
                    self.assertEqual(flow.target, 16)
                for _ in range(4):
                    await emit()
                flow.confirm(flow.sent)
                self.assertEqual(flow.target, 6)
                flow.update({**cfg, "adaptiveUpload": False})
                await emit()
                self.assertEqual(flow.target, 16)
                self.assertEqual(len(reports), 3)
                flow.update({**cfg, "uploadFrames": 4})
                for _ in range(3):
                    await emit()
                flow.offer(bytes(640))
                self.assertEqual(flow.sent - flow.confirmed, 4)
                self.assertEqual(flow.dropped, 1)
                self.assertEqual(len(reports), 3)
                writer.cancel()

    async def test_blocked_writer_retains_only_latest_frame(self):
        blocked = asyncio.Event()
        release = asyncio.Event()
        ws = self.wire
        transmit = ws.send

        async def network(data):
            blocked.set()
            await release.wait()
            await transmit(data)

        ws.send = network
        async with asyncio.timeout(2), asyncio.TaskGroup() as tasks:
            flow = Flow(ws, tasks, "call", dict(windowBytes=8192, uploadFrames=16, mode="off"))
            upload = tasks.create_task(flow.upload())
            flow.offer(bytes(640))
            await blocked.wait()
            for _ in range(500):
                flow.offer(bytes(640))
            latest = b"x" + bytes(639)
            flow.offer(latest)
            release.set()
            self.assertEqual(await ws.outbox.get(), bytes(640))
            self.assertEqual(await ws.outbox.get(), {"type": "gap", "callId": "call", "dropped": 500})
            self.assertEqual(await ws.outbox.get(), latest)
            self.assertTrue(ws.outbox.empty())
            upload.cancel()

    async def test_gate_release_and_downlink_budget(self):
        gate = Gate(dict(threshold=.012, attackMs=60, adaptive=True, endMs=480))
        for _ in range(3):
            gate.sample(bytes([17]) * 640)
        for _ in range(23):
            self.assertTrue(gate.sample(bytes(640)))
        self.assertFalse(gate.sample(bytes(640)))
        clip = Clip("clip", 8192)
        clip.receive(bytes(8192))
        with self.assertRaisesRegex(ValueError, "window"):
            clip.receive(b"x")

    async def test_slow_gap_does_not_starve_uplink(self):
        ws = self.wire
        output = ws.send
        replacement_count = 0

        async def slow(packet):
            nonlocal replacement_count
            if isinstance(packet, str) and replacement_count < 10:
                # A newer frame arrives before each marker reaches the wire.
                replacement_count += 1
                flow.offer(bytes([replacement_count]) * 640)
                await asyncio.sleep(0)
            await output(packet)

        ws.send = slow
        async with asyncio.timeout(2), asyncio.TaskGroup() as tasks:
            flow = Flow(ws, tasks, "c", dict(windowBytes=8192, uploadFrames=16, mode="off"))
            flow.offer(bytes(640))
            flow.offer(bytes(640))
            writer = tasks.create_task(flow.upload())
            for n in range(11):
                if n:
                    flow.offer(bytes(640))
                self.assertEqual(await ws.outbox.get(), {"type": "gap", "callId": "c", "dropped": 1})
                self.assertEqual(await ws.outbox.get(), bytes([n + 1 if n < 10 else 0]) * 640)
            self.assertEqual((flow.sent, flow.dropped), (11, 0))
            self.assertTrue(ws.outbox.empty())
            writer.cancel()

    async def test_failed_player_or_decoder_unblocks_stalled_read(self):
        spawn = asyncio.create_subprocess_exec
        for name, mime, message in [
            ("aplay", PCM24, "ALSA playback failed"),
            ("aplay", "audio/wav", "ALSA playback failed"),
            ("ffmpeg", "audio/wav", "FFmpeg decoding failed"),
        ]:
            with self.subTest(name=name, mime=mime):
                children = []

                async def transport(program, *args, **kwargs):
                    code = "raise SystemExit(2)" if program == name else "import sys;sys.stdin.buffer.read()"
                    proc = await spawn(sys.executable, "-c", code, **kwargs)
                    children.append(proc)
                    return proc

                clip = Clip("s", 8192)
                # No playEnd and no more frames. A dead sink must still release
                # all child processes instead of waiting for the cloud timeout.
                with patch.dict(os.environ, SIM_PLAYBACK="out"), \
                     patch("asyncio.create_subprocess_exec", transport):
                    async with asyncio.timeout(3):
                        with self.assertRaises(ExceptionGroup) as failed:
                            await play(self.wire, dict(callId="c", clipId="s", mime=mime), clip)
                self.assertIn(message, [str(exc) for exc in failed.exception.exceptions])
                self.assertTrue(all(child.returncode is not None for child in children))
                self.assertFalse(clip.completed)
                self.assertTrue(self.wire.outbox.empty())

    async def test_pcm24_direct_drains_before_end_and_stops_locally(self):
        self.status = 4
        ws = self.wire
        spawn = asyncio.create_subprocess_exec
        programs = []
        capture_flow = asyncio.Future()

        async def recording(_ws, flow):
            capture_flow.set_result(flow)
            await asyncio.Future()

        async def transport(program, *args, **kwargs):
            self.assertEqual(program, "aplay")
            self.assertEqual(args[args.index("-r") + 1], "24000")
            self.assertEqual(args[args.index("-f") + 1], "S16_LE")
            # Read the first bytes immediately and leave the pipe open.
            code = ("import sys; data=sys.stdin.buffer.read(640);"
                    "open(sys.argv[1],'wb').write(data);sys.stdin.buffer.read()")
            proc = await spawn(sys.executable, "-c", code, sink, **kwargs)
            programs.append(proc)
            return proc

        def feed(kind, **fields):
            ws.inbox.put_nowait(dict(type=kind, callId="call", **fields))

        config = dict(windowBytes=8192, uploadFrames=16, mode="immediate",
                      threshold=.012, attackMs=60)
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, SIM_PLAYBACK="out"), \
             patch("servicecat_sim.bridge.capture", recording), \
             patch("asyncio.create_subprocess_exec", transport):
            sink = Path(tmp) / "sink"
            async with asyncio.timeout(6), asyncio.TaskGroup() as tasks:
                task = tasks.create_task(bridge(ws, self.modem, set(), pcm24=True))
                self.assertEqual(await ws.outbox.get(), {"type": "ring"})
                feed("ringing")
                feed("answer")
                self.assertEqual(await ws.outbox.get(), {"type": "connected", "callId": "call"})
                feed("stream", flow=config)
                flow = await capture_flow
                feed("play", clipId="a", mime=PCM24)
                ws.inbox.put_nowait(bytes(640))
                self.assertEqual(await ws.outbox.get(),
                                 dict(type="consumed", callId="call", clipId="a", bytes=640))
                while not sink.exists() or sink.stat().st_size != 640:
                    await asyncio.sleep(.005)
                self.assertEqual(sink.read_bytes(), bytes(640))
                self.assertIsNone(programs[0].returncode)
                feed("playEnd", clipId="a", bytes=640)
                self.assertEqual(await ws.outbox.get(), dict(type="played", callId="call", clipId="a"))
                feed("play", clipId="b", mime=PCM24)
                ws.inbox.put_nowait(bytes(640))
                self.assertEqual(await ws.outbox.get(),
                                 dict(type="consumed", callId="call", clipId="b", bytes=640))
                flow.interrupt()
                stopped = await ws.outbox.get()
                self.assertEqual((stopped["type"], stopped["clipId"]), ("barge", "b"))
                self.assertIsNotNone(programs[-1].returncode)
                ws.inbox.put_nowait(bytes(640))
                feed("stop", clipId="b")
                feed("hangup")
                self.assertEqual(await ws.outbox.get(), {"type": "ended", "callId": "call"})
                self.assertEqual(len(programs), 2)
                task.cancel()

    async def test_pcm24_requires_explicit_opt_in_flow_and_complete_samples(self):
        self.assertNotIn("X-ServiceCat-Audio", media_headers("fixture", False))
        self.assertEqual(media_headers("fixture", True)["X-ServiceCat-Audio"], "pcm24-v1")
        for opt_in, flow, error in [
            (False, True, "unnegotiated PCM playback"),
            (True, False, "unnegotiated PCM playback"),
            (True, True, "truncated audio"),
        ]:
            self.status = 4
            ws = Wire()
            ws.inbox.put_nowait(dict(type="ready", version=1))

            async def blocked(*args):
                await asyncio.Future()

            with self.subTest(opt_in=opt_in, flow=flow), patch("servicecat_sim.bridge.capture", blocked), \
                 patch("servicecat_sim.bridge.play", blocked):
                async with asyncio.timeout(4):
                    task = asyncio.create_task(bridge(ws, self.modem, set(), pcm24=opt_in))
                    self.assertEqual(await ws.outbox.get(), {"type": "ring"})
                    for action in ("ringing", "answer"):
                        ws.inbox.put_nowait(dict(type=action, callId="c"))
                    self.assertEqual(await ws.outbox.get(), {"type": "connected", "callId": "c"})
                    stream = dict(type="stream", callId="c")
                    if flow:
                        stream["flow"] = dict(windowBytes=8192, uploadFrames=16, mode="off")
                    ws.inbox.put_nowait(stream)
                    ws.inbox.put_nowait(dict(type="play", clipId="a", callId="c", mime=PCM24))
                    ws.inbox.put_nowait(bytes(3))
                    ws.inbox.put_nowait(dict(type="playEnd", clipId="a", callId="c", bytes=3))
                    with self.assertRaises(ExceptionGroup) as failed:
                        await task
                    self.assertEqual(str(failed.exception.exceptions[0]), error)
                    self.assertEqual(self.commands[-1], "ATH")

    async def test_incoming(self):
        self.status = 4
        task = asyncio.create_task(bridge(self.wire, self.modem, set()))
        async with asyncio.timeout(5):
            self.assertEqual(await self.wire.outbox.get(), {"type": "ring"})
            self.assertNotIn("ATA", self.commands)
            for action in ["ringing", "answer"]:
                self.wire.inbox.put_nowait({"type": action, "callId": "inbound"})
            self.assertEqual(await self.wire.outbox.get(), {"type": "connected", "callId": "inbound"})
            self.wire.inbox.put_nowait({"type": "hangup", "callId": "inbound"})
            self.assertEqual(await self.wire.outbox.get(), {"type": "ended", "callId": "inbound"})
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual(self.commands.count("ATA"), 1)
        self.assertEqual(self.commands.count("ATH"), 1)


    async def test_recover_current_line_without_redial(self):
        from contextlib import asynccontextmanager
        from websockets.exceptions import ConnectionClosedError
        from servicecat_sim.cli import serve

        other = Wire()
        other.inbox.put_nowait({"type": "ready", "version": 1})
        call = self.dial["callId"]
        headers = []
        started = asyncio.Queue()

        @asynccontextmanager
        async def direct(_url, **opts):
            headers.append(opts["additional_headers"])
            yield self.wire if len(headers) == 1 else other

        async def capture(ws, _flow):
            started.put_nowait(ws)
            await asyncio.Future()

        async def through_loss():
            item = await self.wire.inbox.get()
            if item == "broken":
                raise ConnectionClosedError(None, None)
            return json.dumps(item)

        self.wire.recv = through_loss
        async with asyncio.timeout(6):
            with patch("servicecat_sim.cli.Direct", direct), patch("servicecat_sim.bridge.capture", capture):
                task = asyncio.create_task(serve("ws://127.0.0.1", "test", self.modem,
                                                 {self.dial["number"]}, False, True))
                self.wire.inbox.put_nowait(self.dial)
                while not (await self.sent.get()).startswith("ATD"):
                    pass
                self.status = 0
                await self.wire.outbox.get()  # capabilities
                self.assertEqual(await self.wire.outbox.get(), {"type": "connected", "callId": call})
                for idx, ws in enumerate([self.wire, other]):
                    ws.inbox.put_nowait({"type": "recovery", "callId": call,
                                        "ticket": str(idx) * 64, "resumed": bool(idx)})
                    ws.inbox.put_nowait({"type": "stream", "callId": call})
                    self.assertIs(await started.get(), ws)
                    if not idx:
                        self.wire.inbox.put_nowait("broken")
                self.assertEqual(len(headers), 2)
                self.assertNotIn("X-ServiceCat-Resume", headers[0])
                self.assertEqual(headers[1]["X-ServiceCat-Resume"], "0" * 64)
                self.assertEqual(self.commands.count("ATH"), 0)
                self.assertEqual(self.commands.count("ATD" + self.dial["number"] + ";"), 1)
                other.inbox.put_nowait({"type": "hangup", "callId": call})
                await other.outbox.get()
                self.assertEqual(await other.outbox.get(), {"type": "ended", "callId": call})
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                self.assertEqual(self.commands.count("ATH"), 1)

    async def test_handoff_rejects_changed_call_or_duplicate_ticket(self):
        from servicecat_sim.handoff import Handoff
        handoff = Handoff()
        self.status = 0
        await self.modem.status()
        msg = {"type": "recovery", "ticket": "a" * 64, "callId": "x", "resumed": False}
        handoff.accept(msg, "x", self.modem.active_line, resumed=False)
        handoff.disconnected()
        self.assertTrue(await handoff.still_connected(self.modem))
        old = {**msg, "resumed": True}
        with self.assertRaises(ValueError):
            handoff.accept(old, "x", self.modem.active_line, resumed=True)
        with self.assertRaises(ValueError):
            handoff.accept({**old, "ticket": "b" * 64}, "x", "another-line", resumed=True)
        self.status = 4
        self.assertFalse(await handoff.still_connected(self.modem))


if __name__ == "__main__":
    unittest.main()

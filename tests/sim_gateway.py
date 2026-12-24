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
from servicecat_sim.media import Clip, Flow, Gate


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


if __name__ == "__main__":
    unittest.main()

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

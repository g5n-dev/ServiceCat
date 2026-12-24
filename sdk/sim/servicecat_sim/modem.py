"""Dedicated AT control for a single-call cellular modem."""
import asyncio
import re
import time


class Modem:
    def __init__(self, port):
        self.port = port
        self.active_line = None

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
        self.active_line = None
        lines = await self.at("AT+CLCC")
        rows = [line for line in lines if line.startswith("+CLCC:")]
        if not rows:
            return None
        if len(rows) != 1:
            raise ConnectionError("requires single-call mode")
        match = re.match(r"\+CLCC:\s*\d+,\s*[01],\s*([0-5]),\s*0,", rows[0])
        if not match:
            raise ConnectionError("requires a voice call")
        if match[1] == "0":
            # Retain the exact call slot, direction and any supplied peer data
            # only in this process. Never include the modem line in a log.
            self.active_line = rows[0]
        return int(match[1])

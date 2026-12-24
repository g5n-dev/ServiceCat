"""One-use, process-local continuity for a single established physical call."""
import asyncio
import re


class Handoff:
    def __init__(self):
        self.clear()

    def clear(self):
        self.call = self.ticket = self.line = self.deadline = None

    def disconnected(self):
        # No audio, AT commands or conversation content are buffered for replay.
        self.deadline = asyncio.get_running_loop().time() + 12

    def accept(self, msg, call, line, *, resumed):
        token = msg.get("ticket")
        if (msg.get("type") != "recovery" or not call or msg.get("callId") != call
                or msg.get("resumed") is not resumed or not line
                or not isinstance(token, str) or not re.fullmatch("[a-f0-9]{64}", token)
                or token == self.ticket or (self.call is not None) != resumed
                or resumed and (self.call != call or self.line != line)):
            raise ValueError("invalid handoff")
        self.call, self.line, self.ticket = call, line, token
        self.deadline = None

    async def still_connected(self, modem):
        return await modem.status() == 0 and self.line == modem.active_line

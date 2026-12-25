"""Connect a dedicated Linux modem to its registered gateway endpoint."""
import asyncio
import contextlib
import os
import signal
from urllib.parse import urlsplit

import serial
from websockets.asyncio.client import connect

from .bridge import PHONE, bridge
from .handoff import Handoff
from .modem import Modem
from .transport import send


def media_headers(token, pcm24):
    headers = {"Authorization": "Bearer " + token, "X-ServiceCat-Media": "flow-v1"}
    if pcm24:
        headers["X-ServiceCat-Audio"] = "pcm24-v1"
    return headers


class Direct(connect):
    def process_redirect(self, exc):
        return exc  # Never forward the bearer or accept commands after a redirect.


async def serve(url, token, modem, allowed, pcm24, recover):
    # Keep exclusive serial ownership throughout recovery. The same trusted
    # endpoint may route a reconnect to a different application instance.
    handoff = Handoff() if recover else None
    try:
        while True:
            headers = media_headers(token, pcm24)
            if handoff:
                headers["X-ServiceCat-Handoff"] = "v1"
                if handoff.deadline is not None:
                    if (asyncio.get_running_loop().time() >= handoff.deadline
                            or not await handoff.still_connected(modem)):
                        raise ConnectionError("handoff expired")
                    headers["X-ServiceCat-Resume"] = handoff.ticket
            try:
                async with asyncio.timeout_at(handoff and handoff.deadline) as limit:
                    async with Direct(url, compression=None, max_size=16384, ping_interval=5,
                                      ping_timeout=8, close_timeout=2, max_queue=4, write_limit=4096,
                                      additional_headers=headers) as ws:
                        await send(ws, '{"type":"capabilities","pause":true}')
                        await bridge(ws, modem, allowed, pcm24=pcm24, handoff=handoff, timeout=limit)
            except Exception:
                if not handoff or handoff.deadline is None:
                    raise
                await asyncio.sleep(.5)
    finally:
        if handoff and handoff.deadline is not None and await handoff.still_connected(modem):
            await modem.at("ATH")


async def main():
    url = os.environ["SIM_URL"]
    target = urlsplit(url)
    if target.scheme != "wss" and not (
        target.scheme == "ws" and target.hostname in {"127.0.0.1", "::1", "localhost"}
    ):
        raise ValueError("WSS required")
    token = os.environ.pop("SIM_TOKEN")
    pcm24 = os.environ.get("SIM_PCM24", "1") == "1"
    allowed = {s for s in os.environ.pop("SIM_ALLOW_DIAL", "").split(",") if s}
    if not all(PHONE.fullmatch(s) for s in allowed):
        raise ValueError("expected E.164 allowlist")
    for name in ("SIM_AT", "SIM_CAPTURE", "SIM_PLAYBACK"):
        if not os.environ[name]:
            raise ValueError(name + " required")
    task = asyncio.current_task()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, task.cancel)
    while True:
        try:
            with serial.Serial(os.environ["SIM_AT"], int(os.getenv("SIM_BAUD", "115200")),
                               timeout=0.2, write_timeout=1, exclusive=True) as port:
                modem = Modem(port)
                await modem.at("AT")
                if "+CPIN: READY" not in await modem.at("AT+CPIN?"):
                    raise ConnectionError("SIM unavailable")
                await modem.at("ATS0=0")  # No autonomous answer.
                if await modem.status() not in (None, 4):
                    raise ConnectionError("modem busy")
                await serve(url, token, modem, allowed, pcm24, os.getenv("SIM_HANDOFF") == "1")
        except Exception as error:
            # Exception details can contain bearer headers or numbers.
            print("SIM disconnected:", type(error).__name__, flush=True)
        await asyncio.sleep(3)


def run():
    with contextlib.suppress(asyncio.CancelledError):
        asyncio.run(main())

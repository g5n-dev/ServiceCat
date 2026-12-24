"""Adaptive uplink credit for 20 ms frames and cumulative server receipts."""
from collections import deque
from time import monotonic_ns

ACK_FRAMES = 4
MAX_FRAMES = 16
FRAME_NS = 20_000_000


class UploadWindow:
    """Track delivery delay without storing audio or comparing remote clocks."""

    def __init__(self, ceiling):
        self.ceiling = self.target = self.reported = ceiling
        self.sent_at = [None] * MAX_FRAMES
        self.recent = deque(maxlen=8)

    def sent(self, frame):
        # A valid outstanding frame can never be more than MAX_FRAMES
        # behind. Ring entries belong only to this call and negotiation.
        self.sent_at[frame % MAX_FRAMES] = monotonic_ns()

    def acknowledge(self, frame):
        # Timestamp the last frame in the cumulative ACK, not the oldest
        # one, to exclude time waiting for the four-frame batch to fill.
        stamp = self.sent_at[frame % MAX_FRAMES]
        if stamp is None:
            return  # This frame predates negotiation.
        self.recent.append(max(0, monotonic_ns() - stamp))
        if len(self.recent) < 3:
            return

        # Retain headroom for a jitter spike, and round to an even number
        # to avoid a control message on every 20 ms timing boundary.
        flight = (max(self.recent) + FRAME_NS - 1) // FRAME_NS
        needed = ACK_FRAMES + flight + 1
        self.target = min(self.ceiling, needed + needed % 2)

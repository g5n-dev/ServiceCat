"""Compatibility entry point for deployments that invoke python gateway.py."""
from servicecat_sim import Modem, bridge
from servicecat_sim.cli import main, run

__all__ = ["Modem", "bridge", "main"]

if __name__ == "__main__":
    run()

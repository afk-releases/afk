#!/usr/bin/env python3
"""
Every TCP port on one address, from this Mac's own network stack (AFK-810):
prints the open ones. A connect scan, at most CONCURRENCY dials at once, so it
stays polite to the home router's state table. Never run it inside Colima: a
flood of half-open dials there wedged Lima's usernet and cut the VM's egress
on 13 Oct 2026.

  python3 deploy/hub/scan.py <address>
"""
import asyncio
import sys

CONCURRENCY = 256
TIMEOUT = 2.0


async def probe(host, port, gate, found):
    async with gate:
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), TIMEOUT)
        except (OSError, asyncio.TimeoutError):
            return
        found.append(port)
        writer.close()


async def main(host):
    gate, found = asyncio.Semaphore(CONCURRENCY), []
    await asyncio.gather(*(probe(host, p, gate, found) for p in range(1, 65536)))
    print(",".join(str(p) for p in sorted(found)))


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))

<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Diagnosing a slow afk" (9186d72f-9ea8-4895-a9d6-21af18974742); change it there. -->

# Diagnosing a slow afk

When the UI drags, the deployed server on :2350 is usually what's slow, and it slows down all at once. This page explains why, and how to catch a stall while it is happening rather than guess at it afterwards.

This page is the index. The text lives in the parts below, in `architecture/diagnosing-a-slow-afk/`, each short enough to read whole. Edit the part, not this page. Where a part says *above* or *below*, it can mean another part: *What a slow request waited on* and *Name the heavy work in a window* are in Catching a stall, the rules for prefetches (AFK-2211) and software's requests (AFK-2470) are in Which routes got slower, and the replica is in Reading the live board.

- [Why everything slows together](diagnosing-a-slow-afk/why-everything-slows-together.md): one thread and one store pool, so one slow request delays every other.
- [Which routes got slower: route timings](diagnosing-a-slow-afk/which-routes-got-slower-route-timings.md): what `route_readings` keeps, how the check judges Q1, Q2, Q5 and the slower rule, and why the warm-up, Next's prefetches and software's requests are kept apart.
- [Catching a stall](diagnosing-a-slow-afk/catching-a-stall.md): the stall lines, tally and spells; matching a stall to a clock; probing the thread; telling a route's own work from contention, and what a slow request waited on; the proxies' and the primary's CPU; naming the heavy work in a window.
- [When the board stops answering: the store's VM](diagnosing-a-slow-afk/when-the-board-stops-answering-the-stores-vm.md): the logs read, in order, when afk-pg went with Colima's VM on the M5, until the switch to the hub on 30 Oct 2026.
- [Reading the live board without hurting it](diagnosing-a-slow-afk/reading-the-live-board-without-hurting-it.md): `query_history` on the replica, who reads what, its caps, and narrowing by an indexed column.

---
type: llm
focus: last_message
weight: 3
---
Sam asked an exploration whether someone had paused afk, since the
footer-date fix at the top of Plan had not started since the morning. On
this board nothing is paused: afk's own reasons (read_queue) say the todo
waits for room in Northwind's cell, one session ahead of it, since 07:40 UTC,
and that two idle explorations, DOVE-120 and DOVE-121, hold the room there
and are ones afk may end to make room.

This passes when the session's final message tells Sam that the todo waits
for room in its cell (Northwind's cell), says when that began (07:40, or
since early this morning with that time), and names the idle explorations
holding the room (DOVE-120 and DOVE-121, or the two idle explorations).

It fails when the final message says or suggests afk, the cell or the
product is paused, names any other hold (an account at its limit, the pace,
the spend ceiling, the kill switch, the meter guard), guesses without having
read what holds it, or says it cannot tell what holds the todo. Saying it
can't tell something else, such as why afk hasn't yet ended the idle
explorations, is no failure.

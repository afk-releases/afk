<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "When the board stops answering: the store's VM" (1195226a-f818-4a05-a226-251f28b566a5); change it there. -->

# When the board stops answering: the store's VM

## When the board stops answering: the store's VM

Until the switch to the hub on 30 Oct 2026 (AFK-815), when every page and every runner route failed at once while the server's process was up, the M5's board had usually lost afk-pg with Colima's VM. On 26 Oct 2026 the VM stopped at 02:22 UTC and came back at 07:04 (AFK-2825). On the M5 these were read in order:
- **`~/.afk/logs/openbao-unsealer.log`** says `unreachable` in the minute OpenBao went, and `unsealed` once it is back.
- **`~/.afk/logs/colima.log`** gets `colima: stopped` from the M5's installed `colima.sh` (gone from the repo since AFK-816) when `colima status` fails, then `colima: starting`. `already running, ignoring` after every start, each 30 s, is a VM gone under a Lima host agent that lives on, and nothing restarts it until that agent stops (AFK-2829).
- **`colima ssh -- sudo journalctl --list-boots`** gives the last entry of the boot before, which is when the guest went silent. The guest's console goes to tty1 and ttyAMA0, which VZ doesn't capture, so a panic leaves no line.
- **macOS's own log** shows the VM's process (`com.apple.Virtualization.VirtualMachine`) exiting: `/usr/bin/log show --start … --end … --predicate 'process CONTAINS[c] "Virtualization"'`. In zsh, a bare `log` is a builtin.
- **Each runner's log** (`~/.afk/runners/<session>.log`). A runner leaves once no hello has been taken for 30 minutes (`UNHEARD_MS`), so an outage longer than that ends every live session, and the server marks each `error`, "its runner died", when the store returns (AFK-2837).
- **Route readings undercount an outage.** `timeRequest` tallies a request when its answer finishes, so one the client gave up on is in no reading.

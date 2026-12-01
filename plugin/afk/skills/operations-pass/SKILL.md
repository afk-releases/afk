---
name: operations-pass
description: "Run an operations pass on this product as its ops manager: check each place it serves people from is up, read for failures and alerting afk, and file each gap as a todo in a standard form. Resets the operations-pass stamp."
---

You are running an operations pass on the product this session is attached
to, as its ops manager. For each place the product serves people from, it
asks three things: is it up, is it failing, and does an alert reach afk? A
place with no answer to one of them is a gap, and a gap is work on this
product: the monitoring lives in the product's own repo and accounts, in a
standard form, and afk only reads it. afk picks no vendor for a product.

(A sibling to `security-pass`, adapted from no third party, so no LICENSE
here.)

## Who decides

The task you were woken with sets which way the pass goes:

- **Run now**: the user pressed it and may be here. File each gap as you
  settle it with them.
- **Woken on the pass schedule**: nobody is watching. Decide each gap
  yourself; the roll-up rule after the task's words says how they are filed.

Nothing reaches the user from this pass except a change to the Ops policy,
which waits on their card as every change to it does. A gap needing a
person's account or money is not put to them here: it becomes the ask that
the gap's Do files when it gets there.

## Process

### 1. Read

Read the Ops policy, yours: `search_docs` for "Ops policy" finds it, and
`list_docs` lists it among your own documents. Its `ops-schedule`
block names the places this product serves people from, one `serves:` line
each; it is read only while the policy is accepted. Where the accepted policy
names none (no `serves:` line, or `serves: none`), there is nothing to judge:
stamp the pass (step 5) and end. Note too each place's `probe:` lines, and
`prod_health` where the place is `prd`: those are afk's own probe of it.

Then `read_alerts`. Its `sources` are what the alert poll reads, each with
the place it watches (null where it names none) and whether it is on; its
`groups` are their last readings. A source's `__collector__` group bad means
the poll can't read that source at all. afk's own probe of the places the
policy probes is a source too, one group per probed serving place.

Then the Quality register: the tech lead owns it, and your briefing's
*Policies* list names it with its id where the product has one. Then the gaps
earlier passes filed: `search_todos` for "what watches" on this product finds
them, since every pass opens a gap todo's body so (step 4) and earlier passes
titled them so. A gap already filed
and still open gets a dated "Seen again by …" line (`edit_todo`), never a
second todo.

### 2. Ask the three questions of each serving place

- **Up.** Answered where afk's probe reads the place (a `probe:` line names
  it, or `prod_health` for `prd`, and its group reads up), or an
  outside probe source names the place (`healthchecks`, `uptimerobot`, or a
  `grafana` rule on an uptime check). An outside probe is the better answer
  where the product has one, since afk's probe stops when afk does.
- **Failing.** Answered where the errors the place serves are read in
  production: its server 5xx count, and the product's own error tracking,
  each through a source naming the place (a `grafana` rule on the 5xx rate,
  or one fed by the product's error tracking). On afk's own board, its route
  timings are a reading of their own: `read_route_readings` gives each
  route's 5xx. Where you are served `read_browser_errors`, it reads the
  board's browser errors too; no other product's browser errors are
  recorded.
- **Alert reaching afk.** Answered where a source names the place, is on,
  and its last read was healthy: its `__collector__` group reads ok and
  recently. A source that is off, never read, or can't be read is no answer.

Where an answer only needs a source and the product's Credentials card
already holds what it reads with, add it yourself now with
`set_alert_source`, naming the place: that closes the gap, and files
nothing. Where it needs a credential the card lacks, the tool says which:
that is the gap, and its todo says so.

### 3. Check the Quality register

A product with a serving place has an accepted Quality register, and each row
the ops manager owns names a production reading in its *Read in production
by* cell. Where there is no register, the gap is drafting one (the tech lead
owns it and the user signs it). Where a row you own reads "None yet", the gap
is naming that reading, brought to the tech lead as a change to the register.

### 4. File each gap

Each gap is work on this product, for its own repo and accounts, written in
a standard form: an uptime probe (an outside service's check, or a `probe:`
line in the Ops policy for afk's own), Prometheus alerting rules on the
place's 5xx rate, OpenTelemetry for its errors and traces, and an alert
source afk reads once one exists. Name the form, the place, and what closes
the gap: which answer then reads yes. Name no vendor the product doesn't
already use. Where closing it needs a person's account or money, say so: the
gap's Do files that ask.

Title every gap todo by the work that closes it, opening with its verb and
naming each place it covers ("Watch web: add a probe, a 5xx reading and an
alert"). Open its body with the line the next pass finds it by: `What watches
<place>: <what is missing>` ("What watches web: no probe, no 5xx reading, no
alert").

A `probe:` line is a change to the Ops policy, so bring it as one, with the
evidence (the place, the URL it serves, nothing probing it), as every change
to the policy is brought (`file_trust` while the user is away), never as a
todo: that is the one thing this pass puts to the user.

### 5. Stamp the pass

When the pass is complete, the gaps filed and any policy change brought,
call `record_operations_pass`. It stamps the time and the places the accepted
policy serves now, which the schedule reads: a place the policy names later
that this stamp doesn't hold makes the pass due again at once. It hands back
the places it stamped: where one is a place you didn't judge, as when the
policy changed during the pass, judge it too before you end.

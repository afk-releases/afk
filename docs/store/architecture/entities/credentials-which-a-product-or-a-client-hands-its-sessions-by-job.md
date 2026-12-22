<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Credentials, which a product or a client hands its sessions by job" (d0f19ee7-946e-48f1-a6d7-1cd3dd386870); change it there. -->

# Credentials, which a product or a client hands its sessions by job

## Credentials, which a product or a client hands its sessions by job

A **credential** (AFK-438, epic AFK-435) is one file and its reach: an
environment variable, the file it names under
`~/.afk/credentials/<product-slug>/` at mode 600 (directories 700), and the
jobs it reaches (`credentials.jobs`, a JSON array of `CREDENTIAL_JOBS`, which
is every session job on a product, `SESSION_CREDENTIAL_JOBS`: Do and the
altitude jobs, never the client's own, a click op's driver (AFK-10220), afk's go-ahead check (AFK-10942) or, from the `hub` delivery that carried AFK-14297's change at 10:47 UTC on 22 Dec 2026, a filed conversation's reader at a client (`conversation`), which are handed no credential; and one job no session has,
`alert_poll`, *afk's alert poll*, AFK-1934). The row holds the path, never the contents.

A credential ticked for `alert_poll` alone is held by afk's server and handed
to no session, so it reaches no pod. It is where an alert source's key goes
when it reaches more than its own product, such as a monitoring account's
key that also reads another product's monitors. The poll reads the
`alert_poll` copy first, as that job, and otherwise the ops manager's
(`alert-poll-sweep.ts`). `signing_identity` takes only session jobs, and so does a declared tool's
step, save `afk`: afk itself, with no session, which a staging place's step
may list for a soak's restarts (AFK-5515). It names no credential job: a tool
afk calls runs as the credential its step names, as any call does.

A Grafana source's base URL is a credential too, `GRAFANA_URL`, which the
person who pastes `GRAFANA_API_TOKEN` enters beside it, for the same jobs
(AFK-2877). No session chooses where afk's server sends a product's token:
`set_alert_source` takes no address, and refuses a grafana source while
`GRAFANA_URL` is missing, isn't https, carries a user, query or fragment, or
names or resolves to a loopback, private, link-local or cluster address
(`alert-collectors/address.ts`). The poll reads `GRAFANA_URL` from the card
at every read, else a base URL a person stored through `POST
/api/alert-sources`, runs the same check before each fetch and refuses
redirects.
On an afk on OpenBao (the real board from the release carrying AFK-643),
`file_path` holds a reference instead,
`openbao:working/<scope>/products/<id>/{job}/<VAR>#<tag>` (or `clients/<id>`).
The tag, eight random hex characters (`refTag`), tells apart two rows of one
variable on one owner, each for jobs the other doesn't reach (AFK-4005), so
the second no longer fails `file_path`'s UNIQUE; no copy's path carries it
(`refPathForJob` drops it), and an untagged reference written before
resolves as before. The content is kept once per job it reaches, and a spawn reads it as the session
into `~/.afk/session-secrets/<session>/credentials/`. An account's
`token_path` likewise holds `openbao:afk/accounts/<slug>`. Rows still naming
a file keep working, and the real board moves them in at boot. See
[OpenBao](../openbao.md).

It belongs to a product or to a client, never both (AFK-607): exactly one
of `product_id` and `client_id` is set, a CHECK since migration 90. A
client's credential reaches its jobs on every product the client owns, and
its file lives under `~/.afk/credentials/clients/<client-slug>/`. It is for
what is one per client, such as a client's agent certificate, which
migration 90 lifted from that client's product to the client itself, with its
file and its Ops manager job. Two credentials reaching one product may share
a variable, a Do's kubeconfig and the ops manager's, but never a variable
and a job, counting the product's own and its client's: the store refuses
that, naming whose credential already gives it, since SQLite cannot index
inside the array. Gone with its owner.

A product's credential may also name todos (`credentials.todos`, a JSON
array of todo ids, migration 96, AFK-1780): it then reaches only the Dos on
those todos, the one job a session on a todo has, and the Verify of a Do on
one of them (AFK-1893), which reruns that Do's proof. From the `hub` delivery that carried AFK-11002's change at 16:58 UTC on 27 Nov 2026, afk's server also types it into a page for a click op only where the ask that carries the click op, or an open todo that needs that ask, is one of those todos (`credentialForClickOp` in `store/credentials.ts`); until then a click op types the first row of its variable, the product's before the client's, whatever todos the row names. A Verify sits at
product altitude with job `verify`, so it is tied to its todo through the
round it claimed (`sessionTodo`, `verifications.session_id`); a release or
plan Verify claims no round and gets none of them. Where a Verify's own
job is given the same variable, the todo's wins. The store refuses todos on
a client's credential, todos on another product, and todos beside any job
but Do; the API and the card take and answer refs. One naming no todo
reaches its jobs as before. On OpenBao its content is kept once per todo it
names, at `working/<scope>/products/<id>/todo-<todoId>/<VAR>` where a job's
copy would sit (`credentialCopies` in `credential-files.ts`), never under
`…/do/`. A session's own token reads only its job's path, so no Do's token
reaches it: afk reads that copy at the Do's spawn by logging in as the
todo's identity (job `todo-<todoId>`, which the templated session policy
reads as it reads a job, so no policy change was needed), and writes it into
that Do's own directory. A cell's egress gateway never injects such a key,
since its orders are by product and job: `writeGatewayCredentials` skips it,
the Do's pod keeps the real file, and the orders drop a copy written before
the credential named todos. From the `hub` delivery that carried AFK-12269's change at 10:29 UTC on 30 Nov 2026, a retired row naming todos keeps its variable out of a job's gateway only until a live row naming no todos gives that variable to the job (`todoScopedVars` in `gateway/orders.ts`, read per job): from then that row is written, injected and kept by the dropped sweep like any other, and until then the copy written before the naming stays out of the orders. The one-variable-per-job rule below counts it
like any other. Narrowing a credential already on the card while giving it
new content (the card's PATCH with `todos` and `content`, a person's act on
the card) goes through `narrowCredential` (AFK-2102): the row
changes first, the copies it no longer reaches (the job copies) are removed,
and only then is the new content written, into the todos' copies alone, so
the key is never where every Do of the product reads it. Where anything after
the row fails, the copies just written are removed and the row is put back;
the job copies are never rewritten, so one already removed stays gone until
the content is saved again. From the `hub` delivery that carried AFK-12112's
change at 09:06 UTC on 1 Dec 2026, each of those two row writes goes through `moveCredentialReach`
(`store/credentials.ts`), which under the row's lock sets a reach only where
the row still holds the one it was read at (its jobs, its todos, and whether
it is retired), the guard in the UPDATE's own WHERE, and checks a live reach
for a clash as `setCredentialJobs` does. So a change made from a row read
before someone else moved it is refused (`ReachMoved`, a 409 asking to reload
the Credentials card on Settings) and writes nothing, and the put-back restores the row's jobs, todos
and `retired_at` together, a retired row staying retired at its old reach and
stamp, but only where the row still holds what the change wrote: over a
todo's close or another change landing meanwhile it writes nothing, and the
person still gets the copies' error, while the copies the change added are
already deleted: so the row as that writer left it can still name one, and a
copy whose delete failed could be left that no row named (AFK-12590), until the
`hub` delivery that carried AFK-12590's change at 12:05 UTC on 1 Dec 2026. Since
that delivery a settle takes the put-back's place: `narrowCredential` records which copies it wrote and deleted, and where
the copies fail, `settleCredentialReach` (`store/credentials.ts`) locks the
row, reads its todos' states and writes it once, where `settledReach`
(`domain/credentials.ts`) puts it, with nothing slow inside the lock. Where the
row moved only by closes (a close's lapse retiring it included), or not at
all, that is the reach before the change, less every todo now closed, whether
its close met the row or not, and every todo or job whose copy the change
deleted; a row left naming no open todo, or naming no todos and no job, is
retired as it stood. So a key narrowed from every Do to a todo that closes
meanwhile settles wide again on its job copy. Where another change moved the
row, that change stands, less the todos this change added whose copies it
never wrote. A retired row stays retired, and one whose settled reach would
clash with a row of its variable made meanwhile (a live wide row for its job,
made after a close's lapse retired it) stays as it stands, retired. Then each
copy the change touched that neither the settled row nor another row of its
owner and variable names is deleted, and one whose delete fails again is
logged and left. From that delivery too, a retired row naming no todos
reaches no session and is typed for no click op, and a new live row of the
same owner and variable naming no todos and sharing one of its jobs is
refused until a person removes it, since the two would share that job's copy
path.

From the `hub` delivery that carried AFK-12591's change at 05:47 UTC on 2 Dec 2026, every write of a
row and its OpenBao copies records itself on the row in the same write that
starts it (`credentials.change`, JSON, and `change_at`, the store's clock):
an add (`createChangingCredential`, inserted with it), a change of reach
(`moveCredentialReach` given the change, naming the reach it moved from),
Replace file, and a Remove or `credential_reach`'s `retire`
(`claimCredentialChange`; a Remove retires the row in the same write, so it
reaches no session while `removeCredentialRow` discards its copies, then
deletes it). A write carrying new content (an add, Replace file, a change of
reach with content) first stages the content in a segment of the row's path
named after no job (`change-<hex>`), which no session's token reads, and the
record names it. While any row of an owner's variable carries a record, every
other write of that variable is refused (a 409 in `ReachMoved`'s manner on
the card, the tool's own refusal from `credential_reach`), so two changes of
one key never run their copy work at once (AFK-12637); `endCredentialChange`
clears the record once the copies follow, and the settle clears it where they
fail. A client's change of jobs goes through `narrowCredential` too, in place
of `setCredentialJobs` and `moveCredentialJobs`. A record a restart leaves
standing is finished by the credential changes sweep
(`credential-changes-sweep.ts`, a clock each minute on the leader) once it is
older than 15 minutes by the store's clock, past the slowest copy work: it
restamps the record so no other tick takes it, writes each copy the row names
from the staged copy, or for a change of reach alone from a copy of the reach
it moved from, reading each back equal, deletes the old reach's copies no row
of the variable names (for a change of reach alone only where a copy the row
names reads the same), then the staged copy, and clears the record; for a
Remove it discards the row's copies and deletes the row. Each finish writes a
settings write with no person, `by: "afk"`. One that fails keeps its fresh
stamp and is tried again a bound later. A todo's lapse at its close records
nothing. A copy that no row names and no record holds, such as a timed-out
write landing late, is left as before (AFK-12640).

A product's ops manager moves a row's reach between todos with
`credential_reach` (`tools/credential-reach.ts`, AFK-7275), never a person's
card. `list` gives the product's rows that name todos, with their jobs and
the todos' states, and the variables whose rows name none, never a value or a
path. `add` puts on a row the todo of a Do whose question was routed to this
product's ops manager: the call names the todo and the question's exact text,
and the tool finds it in a `questions_routed` event carrying that Do's
session as `asker` (`routedAskers`), or a deferred question held for the ops
manager (`heldQuestionsAsked`), so a question routed before the asker was
recorded is refused and the Do asks again. `remove` takes todos off a row,
and `retire` removes the row and its copies (`removeCredential`,
`discardCredentialContent`) once every todo it names has closed; taking off
the last todo retires the row the same way and is refused while one is open,
so the tool never leaves a row reaching every Do of its jobs. It moves copies
through `narrowCredential` with the row's own jobs, so the content is copied
inside afk and no session reads it. From the `hub` delivery that carried
AFK-12112's change at 09:06 UTC on 1 Dec 2026, `add` and `remove` write the new todos only where the row
still names what the call read, so a todo's close landing in between is never
undone, and are otherwise refused, telling the ops manager to `list` again. It refuses a client's credential, a row
naming no todos, another product's todo, a closed todo, a hold or a todo the
ops manager filed, and any call whose `reaches` says the key reaches a
delivered environment, which nothing on a row records. Each change writes
`setting_writes` as the card's PATCH and DELETE do
(`product.credential.update` or `.remove`) with no person, and a value naming
the ops manager's session, the question and its askers, `reaches`, and the
todos before and after. From the `hub` delivery that carried AFK-12652's change at 20:42 UTC on 4 Dec 2026, the refusal of a hold or a todo the ops manager filed (`ownTodoRefusal`) names where that move goes instead, a person's setting: an ask whose step is the key's Change reach on Settings, or, with click ops on, a click op on Settings that changes the key's reach (`OWN_TODO_ROUTE`). The tool's description says the same, and so does the ops manager's sourcing clause (`keyAskRule` in `preambles.ts`), which tells it never to try `add` first; a question routed to the ops manager from a todo one of its sessions filed says so (`filed` on `roleRoutedQuestionsMessage`, set in `routeBatchToRole`), both reading whether the role filed the todo from `filedByRole` in `filed-by-role.ts`.

From the `hub` delivery that carried AFK-11139's change at 08:12 UTC on 30 Nov 2026, a todo's reach on a row lapses at its close (`lapseClosedTodoCredentials` in `credential-lapse.ts`, called from the close hook in `session-manager.ts` beside ending the todo's Dos, so every close that comes through `store/bound/todo-writes.ts` takes it). In one transaction that locks each row naming the todo (`lapseTodoCredentials` in `store/credentials.ts`), the todo comes off a row where another todo on it is still open, and the server then removes that todo's own OpenBao copy; where the removal fails, the todo goes back on the row after its open ones (`restoreCredentialTodo`), so no copy is left that no row names. A row left with no open todo is retired instead (`credentials.retired_at`): it keeps its todos, its jobs and its content, and reaches no session, a reopened todo's included, since a row naming no todos would reach every session of its jobs. Each row afk moves writes `product.credential.update` with no person, `by: "afk"`, the todo and the action. From that delivery, too, a todo reaches a row only while it is open, so a row whose todos closed before it reaches nothing either, and the card reads a row Retired, its line as `Do on AFK-1005, closed`, where it is retired or every todo it names has closed. A retired row gives no job anything and is typed for no click op (`credentialForClickOp` skips it), but a new row or a change of reach naming a todo that a retired row of the same variable names is refused until a person removes that row, since the two would share one copy's path. A change of reach locks the row (`setCredentialJobs` reads it `FOR UPDATE`), so it and a lapse order against each other. A person's Change reach on the card revives a retired row (`setCredentialJobs` clears `retired_at`; from the `hub` delivery that carried AFK-12112's change at 09:06 UTC on 1 Dec 2026, `moveCredentialReach` does, and puts it back retired where the copies' move fails), Replace file rewrites its kept key, and Remove deletes the row and its key. `credential_reach`'s `list` marks a retired row `retired`, `add` and `remove` refuse it, and `retire` removes it and its key.

A Do's `wait_for` on a credential lifts only once a row of the variable
reaches it (`credentialOnCard` with the waiting todo): one reaching `do`
that names no todos or names the Do's own. From the `hub` delivery that carried AFK-11139's and AFK-11740's changes at 08:12 UTC on 30 Nov 2026, `credentialOnCard` skips a retired row, for a Do's wait and an ask's check alike. A row naming only other todos
keeps it waiting, so the Do revives once `credential_reach` adds its todo,
and its next spawn holds the key. An ask's own credential check is read as
before.

An ask's paste slot (`pasteKey`, `ask-paste.ts`) never narrows a row: it
picks its row by the slot's jobs and todos, never the variable alone
(`rowForSlot`, AFK-4005). Where no row of the variable reaches any of the
slot's jobs it adds one, as the card's **+ Credential** does; a row reaching
exactly the slot's jobs and todos has its content replaced in place; anything
else (a row reaching some of them beside other jobs, a row reaching every Do
under a slot naming todos, or the slot's jobs split over rows) is refused,
naming the row to change or remove on the card, and nothing is written. From
the `hub` delivery that carried AFK-11740's change at 08:12 UTC on 30 Nov 2026, a retired row touches no
slot: where no live row of the variable reaches any of the slot's jobs, a
retired row reaching exactly the slot's jobs and todos has the key written
into it while still retired, and is then revived through `setCredentialJobs`
with its own jobs and todos, as Change reach revives one (`storeKey`); a
refusal there refuses the paste with 409, naming the row. From the `hub`
delivery that carried AFK-12112's change at 09:06 UTC on 1 Dec 2026, the revive goes through
`moveCredentialReach`, so it applies only while the row is still retired at
the reach the paste read, with the clash check in the same transaction;
where a Change reach moved it meanwhile, the paste is refused with 409 naming
the row and what it reaches now, and the person saves the key again. The revive writes
`product.credential.update` with the action `revived by paste` and the person
who pasted, or `revived by keep_from_page` and the driving session for a
click op's kept key. Any other retired row is left as a new row leaves it, so
a slot for another todo adds a row of its own. An
ask's credential check under a key slot for its variable passes only once a
row reaches all the slot's jobs and todos, so another job's row of the same
variable leaves it open. `file_ask` and `show_ask_working` refuse a
credential check with no paste slot on a variable already on that card,
since it would pass the moment the ask is filed. From the `hub` delivery that carried AFK-12269's change at 10:29 UTC on 30 Nov 2026, a retired row doesn't count there (`assertCheckWaits` in `tools/ops-manager.ts`), so a slotless check on a variable whose only row is retired is filed.

A session is handed the credentials on its product, and on its product's
client, that reach its job, and for a Do or a Do's Verify those naming its
todo (`credentialsForSession`, from the session row's altitude, attachment,
job and, for a Verify, its round). A product moved under another client is not checked
against that client's credentials, so where both give a variable to the
job, the product's own wins. Each is
checked on disk at every spawn, in `start()` beside the account, and given
to `sessionEnv()` as the variable set to the file's path. The variables sit
over the login shell's and under afk's own, and `readEnvVar` refuses
`PATH`, `HOME` and anything prefixed `CLAUDE_`, `ANTHROPIC_` or `AFK_`. A
missing or empty file fails the spawn, naming the variable, the job and the
file, with no fallback to the shell's. A variable no credential gives the
job is the shell's, as before. A session on no product gets nothing. The
briefing names the variables and the job, never a path (`credentialsLine` in `preambles.ts`, which every Do and every kind of Verify handed credentials hears). From the `hub` delivery that carried AFK-11587's change at 18:33 UTC on 8 Dec 2026, that line also tells the session that only the program using a credential opens its file, never `cat`, `head` or a filter of its own, and that a credential's shape is read as lengths and booleans, never as a printed prefix or line. Until AFK-1010 the
classifier was told whose file is whose (`PLATFORM_CREDENTIALS_ENVIRONMENT`),
a backstop on the M5, where every session ran as one OS user. In a cell, each session's files are in its own pod's memory
(`/afk-secrets`), and no route from one pod reaches another's: AFK-1934 holds
each product's list to reaching that product alone.

The directory is the instance's own home's `credentials/` (`CREDENTIALS_DIR`):
`~/.afk/credentials/` on the M5's real board until the switch, `/data/afk/credentials/` on a
hub (the real board's included once restored there, AFK-1930), and a copy's
own home otherwise (AFK-1224), so a credential added through a scratch
server goes when its home goes. A row keeps the path it was written at.
The product's Settings has a Credentials card that adds, changes reach (its
jobs and, on a product, the todos it names, shown on its row as
`Do on AFK-1005`), replaces the file (in place, so a running session reading the path sees the
new one) and removes; the client's Settings has the same card
(`Credentials.tsx`, one component for both), behind
`/api/clients/<id>/credentials`. Either API answers with the variable, the
jobs and `writtenAt`, never the path or the contents. A product's card
also shows its client's, read-only and closed by default under "From
<client> · N" with *Edit on the client*, a link to the client's card, the one place they
are edited, which
the product route's GET answers as `client` beside `credentials`.

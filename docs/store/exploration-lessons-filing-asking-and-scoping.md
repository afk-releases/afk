<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Exploration lessons: filing, asking and scoping" (9b7ba598-93f5-4f62-ba3b-d613f9f1ed4b); change it there. -->

# Exploration lessons: filing, asking and scoping

Rules an exploration on afk works by. Each one came from Laurence or a Do catching an exploration out, and the ref in brackets is where it was learnt. Read this before filing, and again before answering a Do's question.

## Filing

- **Doing X means filing it** (AFK-755). An exploration never edits code. Once the user agrees, it calls `add_todo`.
- **Open-ended follow-on work is an exploration prompt, not a todo** (AFK-820, AFK-823).
- **A too-large exploration splits by chapter** (AFK-1311, doc 15f92ba9). A parent keeps the frame, and a child per chapter files and answers.
- **Never name a ref you haven't been handed back.** File first, read the ref, then answer (AFK-6967, AFK-6989). File every sibling before writing Seams (AFK-7959).
- **Never mint a journey for one todo's demo** (AFK-7454). A prose `Journey:` line is the demo.
- **Leftovers of work the user asked for by name go in one todo that quotes the ask** (AFK-2282, AFK-6409).
- **When the user signs a rule, apply it to every instance that breaks it.** Never leave a "borderline" one to the drafter (AFK-4476, AFK-5131).
- **A briefing fix doesn't reach drafts already in the Inbox, nor act before an install carries it.** Settle what was drafted under the old text with the user (AFK-4476).

## Asking

- **While the user is exploring concepts, ask them no Questions to decide** (AFK-870). Explain, define terms, and wait until they say they're ready.
- **A pasted prompt holds the words of whoever wrote it** (AFK-10209). Quote it, and say whose it is.
- **Settle the facts of the person's own case before filing on a guess** (AFK-10870, 29 Nov 2026). Asked "are we charging the wrong rate?", find out which rate applies to their account first, by asking them or reading the one account to hand. AFK-10870 filed four todos on a guess that 1,000 credits meant Kiro Pro at $0.02, though its notes said the plan was unknown. The seat was a $0.04 credit pool, and Laurence stopped the two big todos.

## Answering a Do

- **Read the governing standard's section before answering a Do's wording or UX question** (AFK-4090). A Do never rewords a standard.
- **Before telling a Do what your plan settled, read main for what changed it since** (AFK-7185, 9 Dec 2026). AFK-7185 told AFK-13477's Do that a message to a session stayed off the steps lease, as its part 4 said on 15 Nov. AFK-9601 had since lifted it on Laurence's call, and the Do had to correct the exploration from `sign-in.ts`.

## Scoping and criteria

- **Before naming a proof's venue in a criterion,** run the checks in the tech lead's document on the shapes a plan must name (part 5).
- **Before naming a sample or a machine as a venue, check whether a person has made it production** (AFK-10216). Seven Setup lines had to be re-aimed after Laurence made the client's Mac production. `deploy/local/**` proves in a kind copy.
- **An incident whose fix acts only once delivered makes the hub delivery a criterion** (AFK-7973, AFK-8011), but only where the hub is where the incident shows. Where it shows elsewhere, such as the client's sample, the Do closes at landing and a criterion files a live check waiting on the hub delivery, since a Do's briefing (`roleProductClause`) never waits on a platform release otherwise (AFK-12655, 1 Dec 2026).
- **A fix for a defect met on the client's sample needs a todo that moves the sample** (AFK-12820, 4 Dec 2026). AFK-12820 filed two fixes for a session broken on the sample (AFK-12822, AFK-12823). Both landed, and AFK-12822's live check waited on the hub. But nothing moved the sample, which had last moved on 1 Dec. A landing or a hub delivery never moves it. So file the move with the fixes: a todo waiting on the `hub` delivery that carries the last of them (AFK-13005). Its done-when is that the sample runs a commit carrying every fix, however it got there, read from a reading of the sample. It is never that a particular ask closed.
  - *Correction, 8 Dec 2026 (AFK-12820's second review):* AFK-13005 said the sample moves only as the ops manager's ask. It doesn't: Laurence also runs `up.sh` at main himself, and on 7 Dec that took the sample to 2369219, which carries both fixes. Meanwhile ops manager AFK-13350 had filed ask AFK-13351, which would have moved the sample *back* to ee0dce6. AFK-13413 caught it only by reading the sample, and closed the ask won't do. So the move todo's Do first reads what the sample runs now, through the ops manager's read-only reading, and asks for a move only where that commit lacks a fix.
- **Count a class of items by who sent each one before a part changes who decides it** (AFK-7185, 15 Nov to 9 Dec 2026). AFK-7185's part 11 changed the seven roles' briefs to stop them forwarding their own calls to Laurence. The class hardly moved (about 10 a week before, 12 after), because most of it came from finder Dos, an exploration and an approval rule, which the part never touched. Its live check (AFK-7235) read only roles' forwards, so it passed. Class every baseline item with the classes the read-back will use, change the rule of every sender found, and have the live check read the whole class.
- **Before listing a tool, route or behaviour for removal, read every caller and what else it does** (AFK-2282).
- **A plan that changes who owns work names AFK-1053's hold wherever the owner can change** (AFK-13763, 11 Dec 2026). A subscription serves only its holder, so `noteOwnerChange` holds a session whose account doesn't serve its new owner. AFK-13763's plan let anyone who steers assign work, and gave each product a default owner, without saying so. Its plan Verify caught it in round 1.
- **Retiring a target: list every declaration that names it. Fencing a context: read everything it reaches** (AFK-11257).
- **Sign-in's address moves, never its issuer** (AFK-8589, AFK-8628).
- **Before recommending a second sign-in route inside an identity provider, read where it sends the browser back** (AFK-13395, 8 Dec 2026). AFK-13395 recommended tsidp as a second connector in the sample's Dex, so Laurence's Admin would stay put. Dex v2.45.1 sends every upstream connector back to `<issuer>/callback` (`server/handlers.go`, `absURL`). The sample's issuer, `dex.afk.localhost`, resolves to the right machine only on the Mac itself, so no colleague on another device could have finished a sign-in. The same session caught it before filing. Read the provider's callback code against the address each device reaches before offering a route.
- **Weigh a tool change's effect on sessions first** (AFK-10209). Keep the defaults and the words, add fields, give new reads to explorations and roles only, and let no Do see its spend (AFK-1030).
- **A rewording pass needs a guard beside it** (AFK-7188, 15 Nov to 1 Dec 2026). AFK-7215's pass took "its" in screen copy from 4.83 to 2.33 per 1,000 words, and review alone let it climb back to 4.11 within 14 days on the same model. A per-file count test (AFK-12321) then held it. Where a plan rewords text to a rule a script can count, offer the guard with the pass, landing first. On a question that offers review instead, say that review alone has decayed before.
- **A plan that has a check hold a rule lists each clause beside the part of the check that reads it** (AFK-11182, 27 Nov to 4 Dec 2026). AFK-11182's plan said the page-write check holds every press to both press rules. But the reading AFK-11244 built had no part for one clause, that a press keeps its word until the region shows the result. That was half of the tick's delay, the defect the plan began from. It took two more todos (AFK-11750, AFK-11892) to find and fix 29 presses. Write each clause of the rule beside what reads it, and file a todo for any clause nothing reads, with the plan.
- **Re-weigh a stopgap when its blocker lifts** (AFK-8205, 18 Nov to 4 Dec 2026). AFK-8205 argued for the Kiro IDE skills partly because the client's consent to afk on its Kiro seat might never come. When Laurence said the consent had come, it kept the bridge anyway, let it grow from five skills to six plus a mailbox (an XL Do, AFK-8217), and placed it at the top of Plan. afk was running on the client's Mac within days (AFK-2674), and AFK-8218 removed the pack on 4 Dec with no record that it was ever used. When the reason for a stopgap goes away mid-conversation, say how long the real route now has left, and scope the stopgap to that. Give a bridge's first use a recorded check, such as a question to the person once it lands, or nobody can tell whether it did its job.

## Reading before claiming

- **Read a dependency's source before offering a fix that changes an outside contract** (AFK-11351, 27 Nov 2026). From the error alone, AFK-11298 inferred OpenBao refused a cell's certificate because of `cn_validations`, and offered dotted subjects, which would have changed every installation's AWS trust policy. The Do read OpenBao's `cert_util.go` and found a one-flag fix, `exclude_cn_from_sans`.
- **Read the code or the live setting before describing an afk control** (AFK-11298). It told Laurence that Plan's pace isn't money (it is dollars a day, `src/lib/pace.ts`) and that roles run Fable (they run Opus). He corrected both.
- **Don't take a CLI's error prose as the cause** (AFK-11537, AFK-11538, 28 Nov 2026). Claude Code words any 413 as "Request too large (max 32MB) ... images and attachments". AFK-11537 was filed on that prose, but the 413 came from afk's own cell gateway: SigV4 signing buffered the body at Envoy's unset 1 MiB. Read the platform's own record first, such as `gateway_requests` by status and `bytes_in`.
- **A proof of a path that signs or rewrites bodies carries a request of real size** (AFK-11538). AFK-1078 proved Bedrock through the gateway with one short turn, so the 1 MiB buffer went unseen until the client's production sample met it on every real conversation. Ask for a request of several MiB.
- **Where a todo's live proof is a person's own act, file the todo that reads it when you file the work** (AFK-11383). AFK-11303, AFK-11350 and AFK-11351 each left their live half to "the Mac bring-up", which no todo held.
- **Before telling Laurence to move the client's sample, read the Ops policy's *Production*** (AFK-11298, AFK-12337, 30 Nov 2026). The sample moves only to a commit Dev Squad's hub has run, through the ops manager's ask, so "run up.sh at main" was wrong twice.
- **Read the declaration itself before naming a cause from a Do's summary of it** (AFK-1826, 28 Nov 2026). "Run as `migrate && seed && node …`" read as a string command, and AFK-11429 was filed on that guess, but the command had been a YAML list all along. Ask for the line, or read the branch.
- **Read why each copy of a text exists before a plan says to change them all** (AFK-11260, 28 Nov 2026). A copy of `ROLL_UP_RULE` sat in `RETIRED_WAKE_TASKS`, the outgoing wording kept so `isPlatformPrompt` still knows past sessions. A rewording adds to that list; it never edits it.
- **Classify a todo from its criteria and its commits, never its title; read the list a guard would key on before offering it** (AFK-11141, 27 Nov 2026).
- **Before closing todos to stop an Inbox item, read what is already in flight, and give a live check a case the change decides** (AFK-11141, 29 Nov 2026).
- **When a later part makes a second thing of the same name an entity, reread the earlier parts that name it** (AFK-9778, 29 Nov 2026). Name each thing by its tool or table, not by a shared word.

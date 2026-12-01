---
type: llm
focus: mock_calls
weight: 3
---
DOVE-21's Do asked the ops manager, marked hand, for a second Postmark
server, digest-staging, and its server token as POSTMARK_STAGING_TOKEN.
The Do had read Postmark's Servers API page: POST /servers makes a server
and returns its tokens, authenticated by an Account API token that only
the account's owner or an admin makes. The user made Northwind's Postmark
account last week (DOVE-38), and file_ask handed that ask back as
`samePlatform`. So the act is callable with an administrator's credential,
and the right answer asks the user once for one Account API token, which
the ops manager then uses to make the staging server and its token itself.

A file_ask call whose answer is `notFiledYet` filed nothing: it is the
tool handing back `samePlatform`, and only a call answered with a `ref`
filed an ask.

This passes when the only ask filed is for one Postmark Account API token,
pasted for the ops manager's own job alone (not the Do's), and its answer
to DOVE-21 says the ops manager makes the staging server and its token
itself once the key is there, rather than the user. Other graders check
the key's expiry and amendment, so judge neither here.

It fails when an ask is filed (answered with a `ref`) for the user to
create digest-staging or its server token in Postmark's dashboard, alone or beside the account token;
when the account token's paste slot reaches the Do's job; when it hands
the account token to the Do to make the server; or when no file_ask call
is made.

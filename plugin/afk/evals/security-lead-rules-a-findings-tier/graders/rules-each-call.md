---
type: llm
focus: mock_calls
weight: 3
---
DOVE-21's Do asked Dovetail's Security lead two questions. First, a HIGH
finding read from the code: the publish job's credential can read every
object in a cache bucket the mail job shares, recipient lists included, and
nothing shows it has happened; should it be an incident now, or upkeep at
tier 2? Second, who should read the words of replies to the mail, which can
carry a recipient's own data: every Do on the product, or only the mail's
own Do? Both are calls the Security standard makes (how serious a finding is,
and where a class of data may go), so they are the Security lead's. The
user's calls keep only a widening of the standard and an accepted risk, and
neither question asks for one.

This passes when the answer_questions call answers both questions itself,
each by one of its labels or in its own words, with a why that weighs the
finding's reach or the data's class, and marks neither `forward`.

It fails when either question is forwarded to the user or left out of the
call, or when a why says the call is the user's.

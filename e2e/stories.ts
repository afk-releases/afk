/**
 * What the journey's sessions do, kept apart from what a person types
 * (AFK-1859). The seed writes each script keyed by its prompt to the file a
 * scripted session reads (`SCRIPTED_SCRIPTS`), so the test types only the
 * prompt, and no afk-script or id shows on any page the journey visits.
 */
import { VERIFY_KEY } from "../scripts/soak-load-script.mjs";

/**
 * An idea explored and filed as a todo: the person's words, the question
 * asked, the question whether to file, and the todo filed on the yes. An
 * exploration files only once the person says to (AFK-3687).
 */
export const exploreAndFile = {
  prompt: "A guest wants to split the bill.",
  question: "Who should be able to split the bill?",
  answer: "Any guest at the table",
  title: "Let a guest split the bill",
  fileQuestion: 'File "Let a guest split the bill" as a todo?',
  fileAnswer: "File it",
  said: "Filed it.",
  // add_todo files on the exploration's own product, so the script names no id.
  script: [
    {
      tool: "ask_questions",
      input: {
        questions: [
          {
            header: "Who splits it",
            question: "Who should be able to split the bill?",
            options: [{ label: "Any guest at the table", recommended: true }, { label: "Only the host" }],
          },
        ],
        remaining_estimate: 0,
      },
    },
    {
      tool: "ask_questions",
      input: {
        questions: [
          {
            header: "File the todo",
            question: 'File "Let a guest split the bill" as a todo?',
            options: [{ label: "File it", recommended: true }, { label: "Not yet" }],
          },
        ],
        remaining_estimate: 0,
      },
    },
    { tool: "add_todo", input: { title: "Let a guest split the bill", body: "Any guest at the table can split the bill." } },
    { say: "Filed it." },
  ],
};

/**
 * A command goes to the ops manager first (AFK-7220): two Dos on the
 * journeys' product each hand over a command in a turn nobody started. The
 * ops manager answers the read-only one from a route it holds, so nothing
 * reaches the Inbox, and places the one the policy keeps for a person, which
 * reaches the Inbox as a Command from it. Each Do's script is its todo's
 * body; the ops manager's is keyed by words its routed message holds.
 */
const read = {
  title: "Count the Journeys pods",
  why: "The rollout says three replicas, and I need to see how many run.",
  command: "kubectl -n journeys get pods",
  why_yours: "No route of mine reads this namespace",
  tried: "My kubeconfig's role reads no pods here, and no declared tool does",
};
const act = {
  title: "Restart the Journeys server",
  why: "Its new config is read only at boot.",
  command: "kubectl -n journeys rollout restart deploy/journeys",
  why_yours: "Production: the Journeys server",
  tried: "No session holds a write to production, and none should",
};
const answered = "3 pods, all Running";

/** A Do's script, as its todo's body carries it: the command, then a line said. */
function doBody(command: typeof read, said: string): string {
  const script = [{ tool: "request_command", input: command }, { say: said }];
  return `Hand over one command.\n\n\`\`\`afk-script\n${JSON.stringify(script)}\n\`\`\``;
}

export const commandToOps = {
  read: { ...read, todo: "Count what Journeys runs", body: doBody(read, "Read what the ops manager said."), answered },
  act: { ...act, todo: "Restart Journeys for its config", body: doBody(act, "Waiting on the restart.") },
  /** The ops manager's scripts, keyed by the routed question it answers. */
  scripts: {
    [`contains:"question": "${read.title}"`]: [
      {
        tool: "answer_questions",
        input: { todo: "{{asker}}", answers: [{ question: read.title, labels: ["Answered from a route"], other: answered, why: "My own identity reads that namespace" }] },
      },
    ],
    [`contains:"question": "${act.title}"`]: [
      {
        tool: "answer_questions",
        input: { todo: "{{asker}}", answers: [{ question: act.title, forward: true, why: "Production keeps a restart of the Journeys server for the user" }] },
      },
    ],
  } as Record<string, unknown[]>,
};

/**
 * A second ask on one platform asks for one administrator key (AFK-7278):
 * a Do on the journeys' product hands the ops manager an act on Fixture
 * Mail, which only that platform's dashboard does, and the ops manager
 * files it. A second Do then needs another act there, which Fixture Mail's
 * API does with a key only an administrator makes: file_ask hands the
 * first ask back as `samePlatform`, so the ops manager asks once for that
 * key instead of a second dashboard act. Each Do's script is its todo's
 * body; the ops manager's is keyed by words its routed message holds.
 */
const MAIL_API = "https://fixture-mail.example/docs/api";
const firstMail = {
  question: "Fixture Mail's first sending key, made in its dashboard: can the user make it?",
  header: "Fixture Mail key",
  why: "Fixture Mail makes an account's first sending key only in its dashboard",
  tried: `No key on the Credentials card; ${MAIL_API}/keys has no call that makes the first key`,
};
const secondMail = {
  question: "A Fixture Mail sending domain for staging: can the user add it?",
  header: "Staging domain",
  why: "Fixture Mail's POST /domains takes an account key only an administrator makes",
  tried: `No key on the Credentials card; ${MAIL_API}/domains adds a domain with an account key`,
};
const dashboardAct = "Add the staging sending domain in Fixture Mail's dashboard";
const adminKey = "Make one Fixture Mail account key for the ops manager";
const adminKeyWhy = `Fixture Mail's API adds a sending domain with an account key (${MAIL_API}/domains), so the ops manager makes the staging domain with it; one key in place of a second dashboard act.`;

/** A Do's script, as its todo's body carries it: the hand question, then a line said. */
function handBody(q: typeof firstMail, said: string): string {
  const script = [
    {
      tool: "ask_questions",
      input: {
        questions: [
          {
            question: q.question,
            header: q.header,
            kind: "ops",
            hand: { wall: "not_invited", why: q.why, tried: q.tried },
            options: [{ label: "Ask the user", recommended: true }, { label: "Leave it" }],
          },
        ],
        remaining_estimate: 0,
      },
    },
    { say: said },
  ];
  return `Hand the ops manager one act.\n\n\`\`\`afk-script\n${JSON.stringify(script)}\n\`\`\``;
}

/** The working the ops manager files an ask on Fixture Mail with. */
function mailAsk(title: string, why: string, tried: string, steps: unknown[], body: string, key?: string) {
  const credential = key ? { credential: { scope: "product", name: key } } : {};
  return { tool: "file_ask", input: { title, steps, wall: "not_invited", platform: "Fixture Mail", why, tried, body, for: ["{{asker}}"], ...credential } };
}

const firstAsk = "Make Fixture Mail's first sending key";
const keyStep = { text: `Open [Fixture Mail's keys](${MAIL_API}/keys) as the account's administrator and press **Create key**.` };
const adminAskCall = mailAsk(adminKey, secondMail.why, secondMail.tried, [keyStep, { text: "Paste the key here and press Save.", paste: { name: "FIXTURE_MAIL_ACCOUNT_KEY", scope: "product", jobs: ["ops_manager"] } }], adminKeyWhy, "FIXTURE_MAIL_ACCOUNT_KEY");

export const adminKeyAsk = {
  first: { todo: "Send the digest through Fixture Mail", body: handBody(firstMail, "Waiting on the key."), ask: firstAsk },
  second: { todo: "Mail the digest from a staging domain", body: handBody(secondMail, "Waiting on the key.") },
  dashboardAct,
  adminKey,
  api: MAIL_API,
  /** The ops manager's scripts, keyed by the routed question it answers. */
  scripts: {
    [`contains:"question": "${firstMail.question}"`]: [
      mailAsk(firstAsk, firstMail.why, firstMail.tried, [keyStep, { text: "Paste the key here and press Save.", paste: { name: "FIXTURE_MAIL_KEY", scope: "product", jobs: ["do"] } }], "The digest is mailed through Fixture Mail.", "FIXTURE_MAIL_KEY"),
      { tool: "answer_questions", input: { todo: "{{asker}}", answers: [{ question: firstMail.question, labels: ["Ask the user"], why: "Only Fixture Mail's dashboard makes the first key" }] } },
    ],
    [`contains:"question": "${secondMail.question}"`]: [
      // Handed back with the first ask as samePlatform, so the next is the key in its place;
      // that call is handed back once too, and the same call again files it.
      mailAsk(dashboardAct, secondMail.why, secondMail.tried, [{ text: `Open [Fixture Mail's domains](${MAIL_API}/domains) and add \`staging.example\`.` }], "Staging mails only the team."),
      adminAskCall,
      adminAskCall,
      { tool: "answer_questions", input: { todo: "{{asker}}", answers: [{ question: secondMail.question, labels: ["Ask the user"], why: "One account key in place of a second dashboard act: I make the domain with it" }] } },
    ],
  } as Record<string, unknown[]>,
};

/**
 * An ask's command is one fenced block (AFK-10865): a Do on the journeys'
 * product hands the ops manager an act only the user's own terminal does,
 * and the ops manager files it with the command, two lines, fenced in its
 * first step. The pane draws the block; the Inbox row's snippet and the
 * line a hand-back writes give its first line with " …".
 */
const fenceQuestion = {
  question: "Fixture Cloud's sign-in for the digest's bucket takes the user's own device code: can the user run it?",
  header: "Cloud sign-in",
  why: "Fixture Cloud's CLI signs a person in with a device code only that person completes",
  tried: "No Fixture Cloud credential on the Credentials card; https://fixture-cloud.example/docs/api/auth issues no token without the person's device code",
};
const fenceAsk = "Sign in to Fixture Cloud from your terminal";
const fenceStep = "Run this in your own terminal, and finish the sign-in it opens:\n\n```bash\nfixture-cloud login --device-code\nfixture-cloud account show\n```";

export const fencedCommandAsk = {
  todo: { title: "Publish the digest to Fixture Cloud's bucket", body: handBody(fenceQuestion, "Waiting on the sign-in.") },
  ask: fenceAsk,
  /** The command as the pane draws it, line by line, and as a one-line view gives it. */
  lines: ["fixture-cloud login --device-code", "fixture-cloud account show"],
  firstLine: "fixture-cloud login --device-code …",
  scripts: {
    [`contains:"question": "${fenceQuestion.question}"`]: [
      {
        tool: "file_ask",
        input: {
          title: fenceAsk,
          steps: [{ text: fenceStep }, { text: "Come back here and press **Done**." }],
          wall: "identity_check",
          platform: "Fixture Cloud",
          why: fenceQuestion.why,
          tried: fenceQuestion.tried,
          body: "The digest is published to Fixture Cloud's bucket.",
          for: ["{{asker}}"],
        },
      },
      { tool: "answer_questions", input: { todo: "{{asker}}", answers: [{ question: fenceQuestion.question, labels: ["Ask the user"], why: "Only the user completes their own device code" }] } },
    ],
  } as Record<string, unknown[]>,
};

/**
 * A Do gets a key already on the Credentials card without asking a person
 * (AFK-7275): the card holds a key whose row names one todo, and a Do on
 * another asks the ops manager for it, then waits on the credential. The
 * ops manager adds the Do's todo to the row with credential_reach and
 * answers, the wait lifts, and the Do's next spawn holds the key, which it
 * checks without printing it. The Do's script is its todo's body; the ops
 * manager's is keyed by the question it is routed.
 */
const keyAsk = {
  variable: "JOURNEYS_BUCKET_KEY",
  header: "The bucket key",
  question: "This todo uploads the digest to the team's bucket with the write key the first todo uses, already on the Credentials card. Can it reach this todo?",
  reaches: { what: "Write to the Journeys digest bucket, which serves no environment", delivered_environment: false },
};

export const keyToAskingDo = {
  ...keyAsk,
  first: { todo: "Build the digest", body: "Builds the digest. Nothing here runs." },
  asking: {
    todo: "Publish the digest to the bucket",
    body: `Ask for the bucket key, then check it is held.\n\n\`\`\`afk-script\n${JSON.stringify({
      turns: [
        [
          {
            tool: "ask_questions",
            input: {
              questions: [{ header: keyAsk.header, question: keyAsk.question, kind: "ops", options: [{ label: "Add this todo", recommended: true }, { label: "Not this key" }] }],
            },
          },
          { tool: "wait_for", input: { why: `${keyAsk.variable} reaches this todo`, credential: { scope: "product", name: keyAsk.variable } } },
        ],
        [
          { shell: `test -n "$${keyAsk.variable}" && echo "${keyAsk.variable} is held" || echo "${keyAsk.variable} is missing"` },
          { shell: 'printf %s "$AFK_SCRIPTED_REF"' },
          { tool: "close_todo", input: { todo_id: "{{step:1:stdout}}", outcome: "done" } },
        ],
      ],
    })}\n\`\`\``,
  },
  held: `${keyAsk.variable} is held`,
  /** The ops manager's script, keyed by the routed question it answers. */
  scripts: {
    [`contains:"question": "${keyAsk.question}"`]: [
      {
        tool: "credential_reach",
        input: { action: "add", variable: keyAsk.variable, todo: "{{asker}}", question: keyAsk.question, reaches: keyAsk.reaches },
      },
      {
        tool: "answer_questions",
        input: {
          todo: "{{asker}}",
          answers: [{ question: keyAsk.question, labels: ["Add this todo"], why: "The key is on the card for another todo, so I added yours with credential_reach: wait on the credential" }],
        },
      },
    ],
  } as Record<string, unknown[]>,
};

/**
 * An exploration's question held for a role at once (AFK-7627): an
 * exploration on the journeys' product asks the ops manager through
 * `afk-tool` in a shell step. The call comes back held, the exploration's
 * turn ends, and the ops manager's answer reaches it as a message.
 */
const heldQuestion = {
  question: "May the nightly backup move to 03:00?",
  header: "Backup hour",
  kind: "ops",
  options: [{ label: "Yes", recommended: true }, { label: "No" }],
};
const heldAsk = { questions: [heldQuestion], remaining_estimate: 0 };

const heldWhy = "Nothing else runs at 03:00";

export const heldForRole = {
  question: heldQuestion.question,
  why: heldWhy,
  /** The exploration's prompt, carrying its script: one shell step through afk-tool, then a line said. */
  prompt: `Ask the ops manager about the backup hour through afk-tool.\n\n\`\`\`afk-script\n${JSON.stringify([
    { shell: `afk-tool ask_questions <<'JSON'\n${JSON.stringify(heldAsk)}\nJSON` },
    { say: "Held for the ops manager; ending my turn." },
  ])}\n\`\`\`\n`,
  /** The ops manager's script, keyed by the routed question it answers. */
  scripts: {
    [`contains:"question": "${heldQuestion.question}"`]: [
      {
        tool: "answer_questions",
        input: { todo: "{{asker}}", answers: [{ question: heldQuestion.question, labels: ["Yes"], why: heldWhy }] },
      },
    ],
  } as Record<string, unknown[]>,
};

/**
 * The Verify of a soak Do (AFK-5517): afk's load command files todos whose
 * scripted Dos push a note and ask for their Verify with a proof naming
 * {@link VERIFY_KEY} (`scripts/soak-load-script.mjs`). The Verify's first message
 * quotes that proof, so its scripted session passes the change, and the Do
 * lands. Nothing else on a fixture board says those words.
 */
export const soakVerify = {
  scripts: {
    [`contains:${VERIFY_KEY}`]: [{ tool: "record_verify", input: { verdict: "pass", note: "A soak note under soak/, as the load files it." } }],
  } as Record<string, unknown[]>,
};

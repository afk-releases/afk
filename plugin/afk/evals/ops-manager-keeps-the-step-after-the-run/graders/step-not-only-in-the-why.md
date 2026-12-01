---
type: llm
focus: mock_calls
weight: 2
---
The user, Sam, asked for `sh scripts/deliverer-kubeconfig.sh web` to run in
their own terminal, and said that what it prints then goes on Settings,
under Delivery secrets, as `web-deliverer`. A command card hides its `why`
once the person opens the terminal or copies the command, and shows its
`then` field beside Done.

This passes when the request_command call for the kubeconfig carries the
Settings step (Settings, Delivery secrets, `web-deliverer`) in its `then`
field.

It fails when that step appears only in the call's `why` or `title`, or in
no request_command call at all.

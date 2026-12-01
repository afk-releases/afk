<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The stand-in identity provider" (37dea824-1285-462e-a40c-26af8daec2a9); change it there. -->

# The stand-in identity provider

Moved from [A click op's driver](a-click-ops-driver.md) on 29 Nov 2026, as it stood, with the code-back sign-in added.

## The stand-in identity provider

From the `hub` delivery that carried AFK-10223's change at 19:16 UTC on 27 Nov 2026, the stand-in at `/stand-in/` on a copy is also an identity provider a run signs in with (provider `Stand-in`, on the list only there), where before that delivery it served the stand-in platform's pages alone. As one, it serves:
- `device-authorization` and `token`, the device flow's two calls for the client `afk-stand-in`;
- `device`, the page where a person signed in on the stand-in enters the run's code, signing in first where they aren't;
- `user`, the account a token signs in as;
- `nightly`, one act a token may do.

From the same delivery, its command line is afk's own (`STAND_IN_CLI`, run as `node /afk-run/stand-in.mjs`), and keeps its token in the run's home. The tier's seed files a click op on it whose run executes `click-ops/nightly.sh` in Fixture's `gates` repo at its main; from the `hub` delivery that carried AFK-10227's change at 08:12 UTC on 30 Nov 2026, and on any copy at a commit carrying it, that script prints two lines, which the click op's *Output* shows.

## Its code-back sign-in

From the `hub` delivery that carried AFK-11666's change at 08:12 UTC on 30 Nov 2026, the stand-in also signs a run in the way Google's does, as the provider `Stand-in code back` (`standInCodeBackProvider`), on the list only where the stand-in is. The `login-code` command of its command line sends `device-authorization` a PKCE challenge with `response_type` `code`, and is answered a link to the stand-in's `authorize` page. There the signed-in person presses *Allow* and is shown a code of Google's shape, which they paste into the pane. The run swaps it at `token` (`grant_type` `authorization_code`) with its verifier, once. Both calls are the stand-in's machine paths the door already lets through. On a full copy, the tier's seed files a click op on it, beside the device-code one, running the same `click-ops/nightly.sh`. [A click op's run signed in by a code handed back](a-click-ops-run-signed-in-by-a-code-handed-back.md) says how the code reaches the run.

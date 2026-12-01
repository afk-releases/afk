/**
 * How long an idle connection between the door and afk's servers lasts
 * (AFK-5409). Envoy pools its connections to a server, and a server closes
 * one left idle past its keep-alive, Node's 5 s unless told otherwise. Where
 * the server closes first, Envoy can send a request down a connection the
 * server is closing, and answers it 503 at once, a cut no server counts:
 * `UC upstream_reset_before_response_started{connection_termination}` in
 * `door_causes`. So the door closes an idle connection first, at
 * `DOOR_IDLE_MS` (`afk-hub.toServer` in the hub chart's `_fence.tpl`), and
 * every server it reaches keeps one well past that, at `SERVER_KEEP_ALIVE_MS`:
 * Next's through `KEEP_ALIVE_TIMEOUT` in `images/hub/Dockerfile`, and the
 * design origin's and the terminal server's in their own code. The margin
 * also covers a hold of the server's thread, through which its keep-alive
 * timers fire late, all at once, on connections the door still sends down.
 */
export const DOOR_IDLE_MS = 60_000;
export const SERVER_KEEP_ALIVE_MS = 75_000;

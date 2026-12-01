<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Providers" (1549b2e3-037d-4311-8ca5-bb4f8f514b82); change it there. -->

# Providers

What each Claude provider gives afk's sessions. AFK-838 measured these facts on CLI 2.1.296 (Agent SDK 0.3.296), on 13 Oct 2026. It ran one-off SDK runs with afk's own session options (`scripts/provider-probe.mjs`, with `scripts/sts-session.mjs` and `scripts/bedrock-profiles.mjs`), on an Anthropic API key and on Amazon Bedrock, with the subscription as the baseline. The record has every run. The plan that uses them is AFK-837's (Plan: afk on any provider). How afk's accounts use them is *How afk's accounts use each provider*, below.

This page is the index. The document lives in the parts below, in `architecture/providers/`, each short enough to read whole, in the order this page carried them. Edit the part, not this page. Where a part says *above* or *below*, it means in this list's order.

- [Providers: the floor, afk's accounts, at a glance and an API key](providers/providers-the-floor-afks-accounts-at-a-glance-and-an-api-key.md): *The floor*, *How afk's accounts use each provider* (with scripted and keyless accounts), *At a glance* and *An API key*.
- [Providers: Amazon Bedrock](providers/providers-amazon-bedrock.md): its credentials, its models with the 27 Oct 2026 survey of `devsquad-afk-bedrock`, auto mode, bypass in a cell, and the cache, cost and messaging.
- [Providers: Foundry, mods and the classifier, Agent Platform, errors and cost](providers/providers-foundry-mods-and-the-classifier-agent-platform-errors-and-cost.md): *Microsoft Foundry*, *Mods and the classifier*, *Google Cloud's Agent Platform*, *Errors, by kind* and *Cost and the bill*.

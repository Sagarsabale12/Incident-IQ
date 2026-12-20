# Incident-IQ implementation plan

Incident-IQ helps software support agents turn incoming bug reports into actionable tickets. The demo follows a requester reporting a bug, an agent reviewing AI triage and resolving it, and the requester reading the resolution.

## Scope

- Requester and agent sign-in with seeded accounts.
- Ticket filing, requester ticket history, and an agent board with search, filters, and assignment.
- A ticket drawer with public replies, internal notes, status history, and resolution. A requester can reopen their own resolved ticket.
- Agent-triggered OpenRouter suggestions for priority and tags. The agent reviews or edits suggestions before applying them.
- A reproducible setup, seeded examples, tests, and a documented demonstration.

Attachments, notifications, ticket integrations, automatic routing, and SLA reporting are follow-up features.

## Dashboard

Use a sidebar, status columns, and a right-side details drawer inspired by the supplied references. Incident-IQ uses its own typography, color palette, and ticket layout. The board has Open, In Progress, Waiting for Requester, and Resolved columns. Cards display ticket reference, title, priority, tags, and owner. On narrow screens the drawer fills the viewport and the board scrolls horizontally.

## Architecture and data

React with Vite handles the UI. Express runs the JSON API and serves the production React build. Mongoose persists users, tickets, and messages in MongoDB. Server-side sessions use a MongoDB session store. Ticket history is embedded so state changes and their history can be saved together. A MongoDB counter issues unique ticket numbers.

| Area | API |
| --- | --- |
| Session | Sign in, sign out, and check the current user under `/api/auth` |
| Ticket workflow | Create, list, read, and edit under `/api/tickets`. Requesters can reopen their own resolved tickets. |
| Conversation | List and add ticket messages with server-side visibility checks |
| AI triage | Generate a suggestion and apply a reviewed suggestion through separate agent-only routes |

Validate inputs and enforce ownership and roles in the API. An agent must provide a resolution summary to resolve a ticket. Requesters can access only their own tickets and public replies.

## OpenRouter triage

The server sends ticket text and optional bug details to a configured model that supports structured output. Limit results to an approved tag list and four priorities based on impact. Require a short explanation and a flag for missing information. Validate the model response before saving it.

Save suggestions separately from applied fields and reject outdated approvals after an agent changes the ticket. On a timeout, rate limit, invalid response, or missing configuration, retain manual editing. Keep the API key in server environment variables and use synthetic demo reports. [OpenRouter Quickstart](https://openrouter.ai/docs/quickstart)

## Build sequence

1. Set up the MERN project, configuration, MongoDB connection, seed script, and sign-in. Open the repository in Code0 and verify the configured OpenRouter model with a synthetic ticket.
2. Build ticket creation, requester access, board filters, ticket assignment, status changes, and resolution. Complete a ticket in the browser before adding AI.
3. Add the details drawer, message visibility, ticket history, and reviewed AI triage. Exercise both success and fallback.
4. Test API validation, persistence, role permissions, triage output, and conflicts. Run the build and the full browser workflow from a fresh install. Record practical limitations in the README.
5. Capture board and drawer screenshots or a demo video. Finish setup and run instructions, confirm the public repository and demo links work while signed out, and submit through the hackathon channel.

## Acceptance checks

- A requester can create and reopen an eligible ticket and cannot read another requester's ticket or any internal note.
- An agent can find, assign, reply to, and resolve a ticket. The activity history survives reloads.
- OpenRouter suggestions change applied ticket fields only after review. Invalid output and provider errors leave the previous values intact.
- A fresh checkout can install, seed, build, and run using the README.

## Code0 evidence

Record three to five real activities in the README and optionally in a separate log. For each entry include the task, what Code0 helped with, how you independently verified the result, and the outcome. Good candidates are tracing ticket creation, reviewing ownership rules, validating OpenRouter responses, and debugging status transitions. [Code0 extension](https://marketplace.visualstudio.com/items?itemName=frigga.code0)

## Final investigation workflow

The AI Investigation panel displays current evidence and preserves prior investigations and previously saved manual findings. Ticket editing applies AI recommendations as a draft underneath explicit agent edits. Replies enter the existing composer through a review action. The API keeps reply sending, incident approval and ticket resolution under agent control.

MongoDB stores conversation and private investigations separately. A substantive new reply or authorized note invalidates the investigation revision. The next explicit analysis uses the latest bounded context. A version fence discards work generated from a superseded snapshot. Internal notes are opt-in for investigation context, and model-generated public wording uses public context when private evidence was supplied.

Published articles and related tickets come from MongoDB. Agent suggestions use active and P1 assignment counts. The worker uses request deduplication, per-ticket throttling, timeouts and bounded provider retries. If OpenRouter cannot deliver valid output, the panel labels evidence-based fallback guidance and the ticket remains editable.

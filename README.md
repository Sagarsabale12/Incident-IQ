# IncidentIQ

**AI-assisted incident management and IT support desk built with the MERN stack.**

IncidentIQ helps employees report software issues and enables support agents to prioritize, assign, investigate and resolve tickets in a centralized workspace. AI assists with ticket analysis and response drafting, while agents retain control over decisions.

Developed for the Frigga Cloud Software Developer Intern technical assessment.

## Features

### Requester workspace

- Secure registration and sign-in.
- Create tickets with descriptions and optional file attachments.
- Track ticket status, priority, assignment and public replies.
- Receive real-time notifications and SLA updates.
- Browse published Knowledge Base articles.
- Reopen unresolved issues and rate support after resolution.
- Use a floating AI assistant for support questions and ticket drafting.

### Support agent workspace

- Action Center with critical tickets, unassigned work, SLA risks and agent workloads.
- Kanban-style support board with Open, In Progress, Waiting for Requester and Resolved statuses.
- AI-assisted investigation, priority, classification, assignment and reply recommendations.
- Public replies, private internal notes and activity history.
- Related-ticket linking, major incident coordination and optional postmortems.
- Markdown Knowledge Base article management and publication.
- Performance reports, SLA tracking, satisfaction metrics and CSV/print export.

## Technology stack

| Layer | Technologies |
| --- | --- |
| Frontend | React, JavaScript, Vite, CSS |
| Backend | Node.js, Express.js, REST APIs |
| Database | MongoDB, Mongoose |
| Authentication | express-session, connect-mongo, HTTP-only cookies, scrypt |
| Validation | Zod |
| AI | OpenRouter API |
| Real-time updates | Server-Sent Events (SSE) |
| Reporting and content | Recharts, React Markdown, Multer |
| Development and testing | VS Code, Git, GitHub Actions, Code0, Codex, Playwright Core |

## Architecture

```mermaid
flowchart TD
    R[Requester workspace] --> UI[React frontend]
    A[Agent workspace] --> UI
    UI -->|REST API| API[Express backend]
    API -->|SSE updates| UI
    API --> AUTH[Authentication and authorization]
    AUTH --> SERVICES[Ticket, incident, SLA and knowledge services]
    SERVICES --> DB[(MongoDB)]
    SERVICES --> AI[AI investigation and assistant]
    SERVICES --> FILES[Private attachment storage]
    AI --> OR[OpenRouter API]
```

The React frontend communicates with role-scoped Express APIs. Mongoose manages persistent records, including users, tickets, messages, sessions, notifications, knowledge articles and incidents. Attachments are stored privately on disk with metadata in MongoDB.

### Project structure

```text
Incident-IQ/
├── client/src/          # React components and workspace features
├── server/              # API, models and application services
│   └── test/            # Automated regression and browser tests
├── shared/              # Shared validation definitions
├── .github/workflows/   # CI configuration
├── .env.example         # Example configuration
├── package.json         # Dependencies and scripts
├── vite.config.js       # Frontend configuration
└── README.md
```

## Application workflow

1. The requester submits a title, description and optional attachments.
2. An agent selects **Analyze ticket with AI** on the Support Board. The investigation checks the conversation, authorized findings, previous analysis and relevant support records.
3. The drawer fills applicable priority, assignee, category and tags as editable drafts. **Restore saved value** rejects an individual recommendation, **Discard AI changes** clears the suggested fields, and **Save changes** persists the agent?s choices.
4. **Use draft in conversation** inserts the proposed public reply into the existing composer. The agent edits and sends it and can then set **Waiting for Requester**.
5. A substantive reply or new support finding makes the previous analysis outdated. Select **Analyze ticket with AI** again to reevaluate. Record verified findings using the internal note?s **Share with AI as a verified finding** option.
6. Review the resolution summary and manually save the resolved status after verifying the fix. The requester can reopen the ticket or rate the resolution.

### AI investigation

The panel distinguishes **Needs information**, **Investigation required** and **Solution available**. It shows evidence, labels possible causes as hypotheses and suggests specific checks. Assignment recommendations use active and critical ticket counts from MongoDB. They do not infer agent availability. Related-ticket links and incident declarations require agent approval. Knowledge Base recommendations come from relevant published articles.

Analysis uses a bounded conversation snapshot, request deadlines, optional configured fallback models and validated structured output. The background worker deduplicates runs and checks the ticket version before publishing a result. Provider failures can produce labeled local guidance. The floating assistant uses role-scoped ticket data and public conversation history for conversational help.

### Verify the workflow

Build with `npm run build`. Set `MONGO_TEST_URI` to an isolated MongoDB instance and `TEST_BROWSER_EXECUTABLE` to a Chromium or Chrome executable, then run `npm test`. The integration tests create and drop randomly named test databases. The browser and integration suites use simulated provider output or local fallback guidance.

For a separate live check, run `npm run ai:check -- --updated-only`. It uses synthetic data and makes at most two OpenRouter requests. The response must pass local schema validation and produce the expected evidence-based outcome. The final verification returned `SOLUTION_AVAILABLE` with zero outstanding questions in one real OpenRouter request. Earlier probes encountered rejected structured output and HTTP 429.

## Getting started

### Prerequisites

- Node.js 22.12 or later, npm and Git.
- For a fresh clone, a separate MongoDB installation or an existing deployment. CI uses MongoDB Community Server 8.0. See the installation instructions for [Windows](https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-windows/) or [Linux and macOS](https://www.mongodb.com/docs/v8.0/administration/install-community/).
- Optional: OpenRouter API key and MongoDB Compass.

### 1. Install dependencies

Clone the repository using GitHub's **Code** menu, enter the project root and run:

```sh
npm install
```

### 2. Configure environment variables

On a fresh clone, copy `.env.example` to a private `.env` file (`Copy-Item .env.example .env` in PowerShell or `cp .env.example .env` in a POSIX shell). If you already have a private `.env`, keep it. If `server/.env` exists, it takes precedence over the root file. Environment variables already set in the shell take precedence over either file. Keep private environment files out of Git.

```dotenv
MONGODB_URI=mongodb://127.0.0.1:27028/incident_iq
HOST=127.0.0.1
PORT=3001
SESSION_SECRET=replace-with-a-long-random-value
OPENROUTER_API_KEY=
OPENROUTER_MODEL=
```

Generate a session secret with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` and replace the placeholder in your private `.env`. Configure an OpenRouter key and supported model to use live AI features. Manual ticket workflows work with both OpenRouter values empty.

### 3. Start MongoDB and the application

**Existing bundled Windows installation.** Keep `.local/mongod.exe`, `.local/mongo-preview` and your backups in place. With `MONGODB_URI=mongodb://127.0.0.1:27028/incident_iq`, `npm run dev` automatically starts MongoDB using the existing data directory or verifies that the running instance uses that directory. Startup stops if the database files are incomplete or the listener cannot be verified.

**Fresh clone or separately managed MongoDB.** Start your MongoDB service and set `MONGODB_URI` to its connection string, including the database name. A fresh clone can start with an empty database. If you want a standalone instance, run these commands from the project root in PowerShell and leave the terminal running. Use the installed executable's full path if `mongod` is outside your PATH.

```powershell
New-Item -ItemType Directory -Force .local/mongo-dev | Out-Null
mongod --dbpath .local/mongo-dev --bind_ip 127.0.0.1 --port 27029
```

In a POSIX shell, create the directory with `mkdir -p .local/mongo-dev`, then run the same `mongod` command. For this example, set `MONGODB_URI=mongodb://127.0.0.1:27029/incident_iq` in your private `.env`. If port `27029` is in use, choose another unused port and update both the command and the URI.

From the project root, run the app. If you started MongoDB in the foreground, use a second terminal.

```sh
npm run dev
```

| Service | URL |
| --- | --- |
| React frontend | http://localhost:5173 |
| Express backend | http://127.0.0.1:3001 |

Use the frontend URL printed by Vite.

### 4. Try both roles

Register a requester account. For local development only, the active server environment can explicitly enable support agent registration:

```dotenv
NODE_ENV=development
ALLOW_AGENT_REGISTRATION=true
```

Restart the application after changing configuration. Use separate normal browser tabs on the same origin to sign in as a requester and an agent. Public production registration must remain restricted to requesters.

### Production build

```sh
npm run build
npm start
```

Open the backend URL printed at startup to use the built frontend. Production deployment requires appropriate database configuration, secrets and HTTPS. For a local production-mode check, set `NODE_ENV=production` in the active environment before running `npm start`. Public registration is limited to requester accounts in production mode.

## AI-assisted development with Code0

I used the [Code0 VS Code extension](https://marketplace.visualstudio.com/items?itemName=frigga.code0) with Codex as its provider during the final development and validation phase for the following activities:

| Activity | How Code0 helped | Outcome |
| --- | --- | --- |
| Architecture and API flow | Traced React entry points, API calls, Express routes and Mongoose models. | Documented the MERN architecture and ticket request lifecycle. |
| Authentication and database review | Examined session middleware, password helpers and model relationships. | Clarified role-specific sessions, salted scrypt hashing and MongoDB relationships. |
| AI integration review | Analyzed investigation context, structured response validation and fallback paths. | Documented AI reliability mechanisms and provider error handling. |
| Code quality and debugging | Reviewed ticket validation, drawer loading and concurrency controls. | Identified duplicated validation constraints and a partial-loading improvement; documented HTTP 409 conflict handling. |
| Test coverage assessment | Inspected registration, workflow, platform, investigation and browser tests. | Mapped existing coverage and identified additional edge-case testing opportunities. |

**Verification:** The manual demonstration covered independent requester/agent sessions, ticket creation, attachments, ticket updates, notification display and Action Center filtering. Code0 activities were source-level reviews, with runtime testing tracked separately. The key modules reviewed included `server/app.js`, `server/models.js`, `server/openrouter.js`, `server/investigations.js`, `client/src/tickets.jsx` and `server/test/`.

## Testing and security

Run the automated tests and build from the project root. To include the database and Chromium integration tests, start a disposable MongoDB instance using its own data directory and an unused port. The example below assumes that instance is on port `27029`. The tests create and drop their own databases. Set `TEST_BROWSER_EXECUTABLE` to the full path of an installed Chromium-based browser such as Chrome or Edge.

```powershell
$env:MONGO_TEST_URI = 'mongodb://127.0.0.1:27029'
$env:TEST_BROWSER_EXECUTABLE = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
npm run build
npm test
```

In a POSIX shell, export the same variables with your local paths before running the commands. Without `MONGO_TEST_URI`, the database tests are skipped. The browser test also requires `TEST_BROWSER_EXECUTABLE` and a built `dist/` directory. GitHub Actions runs the database tests and build. The browser test runs locally with the configuration above.

The application uses signed HTTP-only session cookies, salted password hashes, role-scoped API access, ownership checks and permission-checked attachments. Agent-only notes remain restricted. Keep credentials, private environment files, database backups and confidential data outside version control.

## Demonstration

Watch the IncidentIQ project demonstration covering the requester and support agent workflows, AI-assisted investigation, automatic ticket classification, ticket resolution, SLA management, reporting, Knowledge Base and other key features.

[▶ Watch the IncidentIQ Demonstration Video](https://drive.google.com/file/d/11tb58IiSGLqdLSciiJGPw2rIWb30hN-A/view?usp=drivesdk)

The Chromium test also verifies the ticket lifecycle on desktop and checks the interface on a mobile viewport.
## Known limitations and future work

- Live AI generation depends on OpenRouter model routing, response validity and quota. Local fallback is available when a live investigation fails.
- Reconcile report date ranges and category consistency.
- Improve partial-loading resilience and expand targeted regression tests.
- Add production agent provisioning and operational hardening before public deployment.

## Author

**Sagar Ashok Sabale**

Independent MERN application developed for the Frigga Cloud Software Developer Intern assessment.

# Vestry backend

Backend API for Vestry, a parish financial record keeping application.

## Stack

- Node.js 26 LTS, TypeScript, Express 5
- PostgreSQL with Prisma ORM 7 (latest generally available major line)
- PostgreSQL-backed Express sessions
- Resend for email, Cloudflare R2 through its S3-compatible API

## Local setup

1. Use Node.js 26 or newer and npm.
2. Install dependencies with `npm install`.
3. Copy `.env.example` to `.env` and replace the placeholder credentials.
4. Generate the Prisma client with `npm run db:generate`.
5. Apply the development schema with `npm run db:migrate`.
6. Start the API with `npm run dev`.

## Free pilot hosting: Supabase + Render

The repository includes a Render Blueprint at `render.yaml` for the Express API. It uses the free Render web service in Frankfurt; the service sleeps after 15 minutes without requests, so expect a cold start when it wakes. This is suitable for a pilot, not dependable production service for official financial records.

1. Create a Supabase project in Frankfurt and save the database password. In the Supabase dashboard's **Connect** dialog, copy the **Session pooler** URI (port `5432`). Render's free service uses IPv4, so use this pooler rather than Supabase's IPv6-only direct endpoint. Keep the connection string secret and use the URI with SSL enabled (`sslmode=require`).
2. Before deploying the API, set `DATABASE_URL` locally to that URI and apply the checked-in migrations with `npm run db:deploy`. This avoids running schema migrations automatically every time the free service starts. Do not use `db:migrate` against production; it is for local development.
3. Push this repository to GitHub, then create a Render **Blueprint** from the repository. Render reads `render.yaml`; provide the requested values in its dashboard. Render generates `SESSION_SECRET` for you. For the first deployment, temporary valid callback URLs can be used for the Google and Facebook callback variables if the final Render URL is not known yet.
4. After Render assigns the API URL, set the Google and Facebook OAuth redirect URIs to `https://<your-render-host>/api/v1/auth/google/callback` and `https://<your-render-host>/api/v1/auth/facebook/callback`. Update the matching callback URL variables in Render and redeploy. Set `APP_ORIGIN` to the exact frontend origin (scheme and host, no trailing slash); keep it as your frontend's local origin only while developing locally.
5. Configure Resend's API key and verified sender, and Cloudflare R2 credentials, bucket, and public base URL in Render. Never commit `.env` or put provider secrets in `render.yaml`.
6. Check `https://<your-render-host>/api/v1/health`, then use `POST /api/v1/setup` once to create the parish and first chairman.

The Supabase Free plan can pause after a week of low activity and does not include automatic backups. Render's free API can take about a minute to wake after sleeping. Keep independent, tested database exports before entering real parish records, and move to a plan with managed backups and suitable uptime before relying on Vestry for official records. See [Supabase project pausing](https://supabase.com/docs/guides/platform/free-project-pausing), [Supabase connection methods](https://supabase.com/docs/guides/database/connecting-to-postgres), and [Render free service limits](https://render.com/docs/free).

The health endpoint is `GET /api/v1/health`.

Initial setup is exposed through `POST /api/v1/setup` with `parishName`, `name`, `email`, and `password`. The first successful request creates the parish and chairman in one transaction, then starts a server-side session. `GET /api/v1/setup/status` reports whether setup is still available. Passwords must be 12 to 128 characters.

The chairman can create and review invitations at `POST /api/v1/invitations` and `GET /api/v1/invitations`. Invitation acceptance uses `POST /api/v1/invitations/accept` with the emailed token; new users provide a name and password. Invitation links expire after 7 days and can be accepted once.

Current role holders are visible at `GET /api/v1/parish/roles`. The current chairman changes a holder with `POST /api/v1/parish/roles/:role/transfer` and `{ "userId": "..." }`. Replacement invitations transfer a filled minister or treasurer role when accepted. Role history and transfers are audited, and the outgoing holder's sessions are invalidated.

All signed-in roles can read the profile at `GET /api/v1/parish/profile`. Only the chairman can change the church name and court details (`synodName`, `presbyteryName`, and `congregationName`) with `PATCH /api/v1/parish/profile`, upload a PNG/JPEG/WebP logo with `PUT /api/v1/parish/profile/logo` (raw image body, maximum 5 MB), or remove it with `DELETE /api/v1/parish/profile/logo`. Logo objects are stored in Cloudflare R2 and served through `R2_PUBLIC_BASE_URL`.

Sign in with `POST /api/v1/auth/login`, Google at `GET /api/v1/auth/google`, or Facebook at `GET /api/v1/auth/facebook`. First-time social sign-in must match an active invitation. Existing password or invitation-created accounts can link providers while signed in at `GET /api/v1/auth/google/link` or `/api/v1/auth/facebook/link`. `GET /api/v1/auth/me` returns the current account and parish; `POST /api/v1/auth/logout` ends the current session. OAuth-only users can set a password with `POST /api/v1/auth/password`.

## Financial API

All signed-in parish roles can view financial entries. Only the treasurer can create income, create expense batches, correct income, delete an expense or batch before either approver has acted, and mark an approved batch paid. A Chairman or Minister approval/rejection applies to the entire batch. Both roles must approve before payment; either role can reject the whole batch. Once either role acts, the batch and its expenses cannot be deleted. Rejected entries remain recorded.

- `GET /api/v1/financial/income?from=YYYY-MM-DD&to=YYYY-MM-DD`
- `POST /api/v1/financial/income` with `occurredAt`, `category`, `description`, and a positive decimal `amount` string.
- `POST /api/v1/financial/income/:id/corrections` with `entryType` (`REVERSAL` or `ADJUSTMENT`), `occurredAt`, `description`, and a signed decimal `amount` string.
- `GET /api/v1/financial/expenses?from=YYYY-MM-DD&to=YYYY-MM-DD`
- `POST /api/v1/financial/expense-batches` with `{ "expenses": [{ "expenseDate", "category", "description", "payee", "amount" }] }`. Submit 1 to 100 expense rows as one approval batch.
- `GET /api/v1/financial/expense-batches?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=50&offset=0` lists batches. Date filters select batches with at least one expense in the period; the result includes every expense in each selected batch.
- `GET /api/v1/financial/expense-batches/:id` returns a batch, all its expenses, and its approval decisions.
- `DELETE /api/v1/financial/expense-batches/:id` deletes the full batch only before either approving role has acted. An individual expense can also be removed with `DELETE /api/v1/financial/expenses/:id` before an approval decision.
- `POST /api/v1/financial/expense-batches/:id/approvals` with `decision` (`APPROVED` or `REJECTED`). If the user holds both approving roles, include `role` (`CHAIRMAN` or `MINISTER`). Each role can act once per batch. Both roles must approve; one rejection rejects all expenses in the batch.
- `POST /api/v1/financial/expense-batches/:id/paid` marks every expense in an approved batch as paid in one transaction, with the same payment timestamp and Treasurer.
- `POST /api/v1/financial/expenses` still accepts one expense and creates a one-expense batch. The existing `/expenses/:id/approvals` and `/expenses/:id/paid` routes also apply to the full batch when that expense belongs to a batch.

Amounts are JSON strings to avoid floating-point rounding. `from` and `to` date filters are inclusive.

## Reports

- `GET /api/v1/reports/income-expenditure?from=YYYY-MM-DD&to=YYYY-MM-DD` returns income and paid expenditure grouped by category, totals, and surplus or deficit.
- `GET /api/v1/reports/journal?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=500&offset=0` returns chronological transaction lines and period totals. Income and corrections use signed amounts; paid expenses appear as negative amounts. The journal reports net movement, not a running balance, because no opening cash balance has been provided.
- `GET /api/v1/reports/income-expenditure.pdf?from=YYYY-MM-DD&to=YYYY-MM-DD` downloads the income and expenditure account PDF.
- `GET /api/v1/reports/journal.pdf?from=YYYY-MM-DD&to=YYYY-MM-DD` downloads the complete journal PDF for the selected period.
- `GET /api/v1/court-returns/d1.pdf?sunday=YYYY-MM-DD&financialSecretaryName=...` or `GET /api/v1/court-returns/d1.docx?sunday=YYYY-MM-DD&financialSecretaryName=...` downloads the D1 weekly return.
- `GET /api/v1/court-returns/d2.pdf?sunday=YYYY-MM-DD` or `GET /api/v1/court-returns/d2.docx?sunday=YYYY-MM-DD` downloads the three-page D2 return for General Assembly, Synod, and Presbytery.

All four court-return downloads are available to any signed-in parish role: chairman, minister, or treasurer. D1 and D2 each have PDF and Word (`.docx`) versions. D2 contains separate pages for General Assembly, Synod, and Presbytery. The income/expenditure and journal PDF downloads are also available to all three roles; they include the parish name, current parish logo when configured, selected dates, report totals, and page numbering. The PDF journal includes all paid expenses and recorded income/corrections in chronological order; the JSON journal remains paginated.

D1/D2 court returns accept a Sunday collection date and derive its ISO week number. They use only these standard income categories: Plate offering, Freewill offering, Tithe, Special thanksgiving, Mid-week service, Sunday School, and Others. Custom categories can still be recorded, but are deliberately excluded from D1/D2 totals and percentage calculations. The D2 rates are 15% for General Assembly, 9% for Synod, and 6% for Presbytery, each calculated against the selected standard-category total. The app generates matching numeric and written amounts. Cash, cheque, and receipt fields remain blank for the Treasurer to complete manually.

Before generating court returns, the Chairman must set `synodName`, `presbyteryName`, and `congregationName` through `PATCH /api/v1/parish/profile`. Current Chairman, Treasurer, and Minister names are filled from active role assignments. The report generation date is printed for signatories; signature lines remain blank. The Sunday date determines the form week number. For D1, the client may prompt for an optional Financial Secretary name and pass `financialSecretaryName`; leave it empty to keep that field blank. The income category picker can obtain its standard and existing custom choices from `GET /api/v1/financial/income/categories`.

Report date boundaries use Africa/Lagos time. Expenses are included by their payment timestamp and only after their status is `PAID`.

## Agreed product rules represented in the foundation

- One installation contains one parish.
- The first successful setup signup becomes the chairman; the setup operation can only succeed once.
- Parish financial amounts use NGN.
- Parish roles are chairman, minister, and treasurer.
- A user can have linked password and OAuth identities.
- Role assignments are time-bounded so changes can be retained.
- Invitations are tied to a parish and a role.
- Sessions are persisted in PostgreSQL. A new sign-in increments the user's session version and invalidates that user's previous sessions. Role transfers also invalidate affected users' sessions.
- Parish financial amounts use exact two-decimal NGN values.
- Income rows are permanent; reversals use negative amounts and adjustments record a signed difference, linked to the original entry when applicable.
- Expense batches retain one Chairman and one Minister decision. Batch payment marks every included expense paid atomically. Database constraints prevent deleting an acted-on batch or its expenses.
- Expense categories and custom income categories are free text supplied by the treasurer. The income category picker can also load the built-in court-return categories from `GET /api/v1/financial/income/categories`.
- D1/D2 weekly court returns use only the seven standard categories documented above; custom income categories do not affect their totals or percentage calculations.


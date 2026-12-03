import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { passport } from "./auth/passport.js";
import { Pool } from "pg";
import helmet from "helmet";
import { env } from "./config/env.js";
import { authRouter } from "./routes/auth.routes.js";
import { financialRouter } from "./routes/financial.routes.js";
import { expenseBatchesRouter } from "./routes/expense-batches.routes.js";
import { invitationsRouter } from "./routes/invitations.routes.js";
import { reportsRouter } from "./routes/reports.routes.js";
import { parishRouter } from "./routes/parish.routes.js";
import { courtReturnsRouter } from "./routes/court-returns.routes.js";
import { setupRouter } from "./routes/setup.routes.js";

const app = express();
const PgSession = connectPgSimple(session);
const sessionPool = new Pool({ connectionString: env.DATABASE_URL });

if (env.NODE_ENV === "production") app.set("trust proxy", 1);

app.disable("x-powered-by");
app.use(helmet());
app.use(cors({ origin: env.APP_ORIGIN, credentials: true }));
app.use(express.json({ limit: "1mb" }));
app.use(
  session({
    name: "vestry.sid",
    secret: env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: new PgSession({ pool: sessionPool, tableName: "user_sessions", createTableIfMissing: true }),
    cookie: {
      httpOnly: true,
      secure: env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 1000 * 60 * 60 * 24 * 7,
    },
  }),
);
app.use(passport.initialize());

app.get("/api/v1/health", rateLimit({ limit: 60, windowMs: 60_000 }), (_req, res) => {
  res.status(200).json({ status: "ok", service: "vestry-api" });
});

app.use("/api/v1/setup", setupRouter);
app.use("/api/v1/invitations", invitationsRouter);
app.use("/api/v1/auth", authRouter);
app.use("/api/v1/financial/expense-batches", expenseBatchesRouter);
app.use("/api/v1/financial", financialRouter);
app.use("/api/v1/reports", reportsRouter);
app.use("/api/v1/court-returns", courtReturnsRouter);
app.use("/api/v1/parish", parishRouter);

app.use((_req, res) => {
  res.status(404).json({ error: { code: "NOT_FOUND", message: "Resource not found" } });
});

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(error);
  const status = requestErrorStatus(error);
  const code = status === 413 ? "PAYLOAD_TOO_LARGE" : status === 400 ? "BAD_REQUEST" : "INTERNAL_SERVER_ERROR";
  const message = status === 413 ? "Request body is too large" : status === 400 ? "Request body is invalid" : "An unexpected error occurred";
  res.status(status).json({ error: { code, message } });
});

function requestErrorStatus(error: unknown): number {
  if (typeof error === "object" && error !== null && "status" in error && typeof error.status === "number" && error.status >= 400 && error.status < 500) {
    return error.status;
  }
  return 500;
}

export async function closeAppResources(): Promise<void> {
  await sessionPool.end();
}

export { app };


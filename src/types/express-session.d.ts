import "express-session";

declare module "express-session" {
  interface SessionData {
    userId?: string;
    parishId?: string;
    sessionVersion?: number;
    oauthLinkUserId?: string;
  }
}


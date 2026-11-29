import type { Request } from "express";

export async function startUserSession(
  req: Request,
  user: { id: string; parishId: string; sessionVersion: number },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    req.session.regenerate((error) => (error ? reject(error) : resolve()));
  });

  req.session.userId = user.id;
  req.session.parishId = user.parishId;
  req.session.sessionVersion = user.sessionVersion;

  await new Promise<void>((resolve, reject) => {
    req.session.save((error) => (error ? reject(error) : resolve()));
  });
}

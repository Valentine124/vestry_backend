import { Resend } from "resend";
import { env } from "../config/env.js";

const resend = new Resend(env.RESEND_API_KEY);

export async function sendParishInvitation(input: {
  email: string;
  parishName: string;
  role: "MINISTER" | "TREASURER";
  invitationUrl: string;
}): Promise<void> {
  const roleName = input.role === "MINISTER" ? "Minister" : "Treasurer";
  const parishName = escapeHtml(input.parishName);
  const invitationUrl = escapeHtml(input.invitationUrl);
  const { error } = await resend.emails.send({
    from: env.RESEND_FROM_EMAIL,
    to: input.email,
    subject: `Invitation to join ${input.parishName} on Vestry`,
    text: `You have been invited to join ${input.parishName} as ${roleName}. Accept your invitation within 7 days: ${input.invitationUrl}`,
    html: `<p>You have been invited to join <strong>${parishName}</strong> as ${roleName}.</p><p><a href="${invitationUrl}">Accept invitation</a></p><p>This link expires in 7 days.</p>`,
  });

  if (error) {
    throw new Error(`Resend could not deliver the invitation: ${error.message}`);
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character] ?? character;
  });
}


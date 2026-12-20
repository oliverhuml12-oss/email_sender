// Re-reads a mailbox's Gmail "Send mail as" addresses. Admin only.
// POST { mailbox_id } -> { aliases: [{ email, name }] }
import { refreshSendAs } from "../lib/gmail.ts";
import { adminClient, adminUserId, corsHeaders, errorMessage, json } from "../lib/util.ts";

export default async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const db = adminClient();
  if (!(await adminUserId(req, db))) return json({ error: "Not signed in as the admin" }, 401);
  try {
    const { mailbox_id } = await req.json();
    const { data: mb } = await db.from("mailboxes").select("id, status").eq("id", mailbox_id).maybeSingle();
    if (!mb) return json({ error: "Mailbox not found" }, 404);
    if (mb.status === "disconnected") return json({ error: "That mailbox is disconnected. Reconnect it first." }, 400);
    return json({ aliases: await refreshSendAs(db, mb.id) });
  } catch (e) {
    console.error(e);
    return json({ error: errorMessage(e) }, 500);
  }
}

import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { accessToken, GmailAuthError, resolveFrom, SendAsError, type SendAsAlias, sendEmail } from "./gmail.ts";
import { type BounceType, domainAcceptsMail, invalidAddressReason } from "./bounce.ts";
import { renderEmail } from "./render.ts";
import { errorMessage, FUNCTIONS_URL } from "./util.ts";

export type Settings = {
  app_url: string | null;
  alert_email: string | null;
  footer_html: string;
  footer_text: string;
  timezone: string;
};

export async function loadSettings(db: SupabaseClient): Promise<Settings> {
  const { data, error } = await db.from("settings").select("*").eq("id", 1).single();
  if (error) throw error;
  return data as Settings;
}

export function unsubscribeLinks(settings: Settings, sendId: string) {
  const oneClick = `${FUNCTIONS_URL}/track/u/${sendId}`;
  const page = settings.app_url ? `${settings.app_url.replace(/\/$/, "")}/unsubscribe?t=${sendId}` : oneClick;
  return { page, oneClick };
}

type Send = { id: string; campaign_id: string; contact_id: string; mailbox_id: string };
type Mailbox = { id: string; email: string; display_name: string | null; send_as?: SendAsAlias[] | null };

/** Render and send one claimed row from `sends`. Never throws. */
export async function deliverSend(db: SupabaseClient, send: Send, mailbox: Mailbox, settings: Settings) {
  try {
    const [{ data: contact }, { data: campaign }] = await Promise.all([
      db.from("contacts").select("*").eq("id", send.contact_id).single(),
      db.from("campaigns").select("*, templates(*)").eq("id", send.campaign_id).single(),
    ]);
    if (!contact || !campaign) throw new Error("Contact or campaign no longer exists");

    const { data: suppressed } = await db.from("suppression").select("email").eq("email", contact.email).maybeSingle();
    if (suppressed || ["bounced", "unsubscribed"].includes(contact.status)) {
      await db.from("sends").update({ status: "skipped", error: "Address is suppressed" }).eq("id", send.id);
      return { send: send.id, result: "skipped" };
    }

    // Skip addresses that can't receive email before sending, so they never count as bounces.
    const junk = invalidAddressReason(contact.email);
    const accepts = junk ? true : await domainAcceptsMail(contact.email.split("@")[1]);
    if (junk || accepts === false) {
      const type: BounceType = junk ? "invalid" : "no_mailserver";
      const reason = junk ?? `The domain ${contact.email.split("@")[1]} doesn't exist or takes no email (checked before sending)`;
      await db.from("sends").update({ status: "skipped", error: reason, bounce_type: type, bounce_reason: reason }).eq("id", send.id);
      await suppressContact(db, contact.id, contact.email, "bounced", type);
      return { send: send.id, result: "skipped", error: reason };
    }

    const { index: variant, version: t } = await pickVariant(db, send.campaign_id, campaign.templates);
    const links = unsubscribeLinks(settings, send.id);
    const rendered = renderEmail(
      { subject: t.subject, html: t.html, text_body: t.text_body, footer_html: settings.footer_html, footer_text: settings.footer_text },
      contact,
      {
        unsubscribeUrl: links.page,
        clickUrl: campaign.track_clicks ? (i) => `${FUNCTIONS_URL}/track/c/${send.id}/${i}` : undefined,
        pixelUrl: campaign.track_opens ? `${FUNCTIONS_URL}/track/o/${send.id}` : undefined,
      },
    );

    const token = await accessToken(db, mailbox.id);
    const from = await resolveFrom(db, mailbox, campaign.from_email, token);
    const sent = await sendEmail(token, {
      ...from,
      to: contact.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      unsubscribeUrl: links.oneClick,
    });

    await db.from("sends").update({
      status: "sent",
      sent_at: new Date().toISOString(),
      subject: rendered.subject,
      variant,
      links: rendered.links,
      gmail_message_id: sent.id,
      gmail_thread_id: sent.threadId,
      error: null,
    }).eq("id", send.id);
    if (contact.status === "new") await db.from("contacts").update({ status: "emailed" }).eq("id", contact.id);
    return { send: send.id, result: "sent" };
  } catch (e) {
    if (e instanceof GmailAuthError) {
      // Mailbox lost access: put the email back in the queue so it goes out after reconnecting.
      await db.from("sends").update({ status: "queued", claimed_at: null, error: errorMessage(e) }).eq("id", send.id);
      return { send: send.id, result: "requeued", error: errorMessage(e) };
    }
    if (e instanceof SendAsError) {
      // The From alias disappeared: keep the email queued and pause the campaign instead of failing every contact.
      await db.from("sends").update({ status: "queued", claimed_at: null, error: errorMessage(e) }).eq("id", send.id);
      await db.from("campaigns").update({ status: "paused" }).eq("id", send.campaign_id).eq("status", "active");
      return { send: send.id, result: "requeued", error: errorMessage(e) };
    }
    await db.from("sends").update({ status: "failed", error: errorMessage(e).slice(0, 500) }).eq("id", send.id);
    return { send: send.id, result: "failed", error: errorMessage(e) };
  }
}

type Version = { subject: string; html: string; text_body: string | null };
type TemplateRow = Version & { variants?: Partial<Version>[] | null };

/**
 * A/B testing: choose which version of the template this email goes out as.
 * Random among the versions sent least so far in this campaign, so the split stays even.
 */
export async function pickVariant(db: SupabaseClient, campaignId: string, t: TemplateRow) {
  const versions: Version[] = [
    { subject: t.subject, html: t.html, text_body: t.text_body },
    ...(Array.isArray(t.variants) ? t.variants : [])
      .filter((v) => v && typeof v.subject === "string" && v.subject.trim())
      .map((v) => ({ subject: v.subject!, html: v.html ?? "", text_body: v.text_body ?? null })),
  ];
  if (versions.length === 1) return { index: 0, version: versions[0] };

  const counts = await Promise.all(versions.map(async (_v, i) => {
    const { count } = await db.from("sends").select("id", { count: "exact", head: true })
      .eq("campaign_id", campaignId).eq("status", "sent").eq("variant", i);
    return count ?? 0;
  }));
  const min = Math.min(...counts);
  const least = counts.flatMap((n, i) => (n === min ? [i] : []));
  const index = least[Math.floor(Math.random() * least.length)];
  return { index, version: versions[index] };
}

/** Stop emailing an address everywhere (bounce or unsubscribe). */
export async function suppressContact(
  db: SupabaseClient,
  contactId: string,
  email: string,
  reason: "bounced" | "unsubscribed",
  bounceType?: BounceType,
) {
  await db.from("suppression").upsert({ email, reason }, { onConflict: "email", ignoreDuplicates: true });
  await db.from("contacts").update({ status: reason, ...(bounceType ? { bounce_type: bounceType } : {}) }).eq("id", contactId);
  await db.from("sends").update({ status: "skipped", error: reason === "bounced" ? "Address bounced" : "Unsubscribed" })
    .eq("contact_id", contactId).eq("status", "queued");
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Empty, Field, Modal, PageHeader, useToast } from "../components/ui";
import { dateTime, isEmail } from "../lib/format";
import { renderEmail } from "../lib/render";
import { STARTERS, VARIABLES } from "../lib/starters";
import { callFunction, fromOptions, supabase, variantLetter, type Mailbox, type Settings, type Template, type TemplateVersion } from "../lib/supabase";

/** One version of the email being edited (A, B, …). */
type Version = { subject: string; html: string; text_body: string };
/** The template being edited: versions[0] is variant A (the template's own columns), the rest are B, C, … */
type Draft = { id?: string; name: string; versions: Version[] };
/** What the Send test modal needs: the version currently shown. */
type TestContent = { subject: string; html: string; text_body: string };

const MAX_VARIANTS = 10;

const SAMPLE = { email: "jana.novakova@example.com", first_name: "Jana", last_name: "Nováková", company: "Example s.r.o.", fields: {} };
const BLANK_VERSION: Version = { subject: "", html: "", text_body: "" };
const BLANK: Draft = { name: "", versions: [{ ...BLANK_VERSION }] };

function toDraft(t: Partial<Template> & { name: string }): Draft {
  const extra = (Array.isArray(t.variants) ? t.variants : []) as TemplateVersion[];
  return {
    id: t.id,
    name: t.name,
    versions: [
      { subject: t.subject ?? "", html: t.html ?? "", text_body: t.text_body ?? "" },
      ...extra.map((v) => ({ subject: v.subject ?? "", html: v.html ?? "", text_body: v.text_body ?? "" })),
    ],
  };
}

export default function Templates({ userEmail }: { userEmail: string }) {
  const toast = useToast();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState<string>("");
  const [settings, setSettings] = useState<Settings | null>(null);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [view, setView] = useState<"desktop" | "mobile" | "text">("desktop");
  const [testing, setTesting] = useState(false);
  const [starter, setStarter] = useState(false);
  const [active, setActive] = useState(0);
  const htmlRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    const { data } = await supabase.from("templates").select("*").order("updated_at", { ascending: false });
    setTemplates((data ?? []) as Template[]);
    return (data ?? []) as Template[];
  }, []);

  useEffect(() => {
    load().then((t) => { if (t[0]) open(t[0]); });
    supabase.from("settings").select("*").eq("id", 1).single().then(({ data }) => setSettings(data as Settings));
    supabase.from("mailboxes").select("*").neq("status", "disconnected").then(({ data }) => setMailboxes((data ?? []) as Mailbox[]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function open(t: Template | Draft) {
    const d = "versions" in t ? t : toDraft(t);
    setDraft(d);
    setSaved(JSON.stringify(d));
    setActive(0);
  }

  const dirty = draft ? JSON.stringify(draft) !== saved : false;
  const cur: Version | null = draft ? draft.versions[Math.min(active, draft.versions.length - 1)] : null;

  /** Change a field of the version being shown. */
  function setCur(patch: Partial<Version>) {
    if (!draft) return;
    const i = Math.min(active, draft.versions.length - 1);
    setDraft({ ...draft, versions: draft.versions.map((v, j) => (j === i ? { ...v, ...patch } : v)) });
  }

  /** Set how many A/B variants the template has. New ones start as a copy of the one being shown. */
  function setVariantCount(n: number) {
    if (!draft || !cur) return;
    n = Math.max(1, Math.min(MAX_VARIANTS, Math.round(n) || 1));
    const now = draft.versions.length;
    if (n === now) return;
    if (n > now) {
      const added = Array.from({ length: n - now }, () => ({ ...cur }));
      setDraft({ ...draft, versions: [...draft.versions, ...added] });
      setActive(now);
    } else {
      const dropped = draft.versions.slice(n).map((_v, k) => variantLetter(n + k)).join(", ");
      if (!confirm(`Remove variant ${dropped}?`)) return;
      setDraft({ ...draft, versions: draft.versions.slice(0, n) });
      setActive((a) => Math.min(a, n - 1));
    }
  }

  function removeVariant(i: number) {
    if (!draft || draft.versions.length < 2 || !confirm(`Remove variant ${variantLetter(i)}? The later ones move up a letter.`)) return;
    setDraft({ ...draft, versions: draft.versions.filter((_v, j) => j !== i) });
    setActive((a) => (a >= i ? Math.max(0, a - 1) : a));
  }

  const preview = useMemo(() => {
    if (!cur || !settings) return null;
    return renderEmail(
      { subject: cur.subject, html: cur.html, text_body: cur.text_body, footer_html: settings.footer_html, footer_text: settings.footer_text },
      SAMPLE,
      { unsubscribeUrl: "#unsubscribe" },
    );
  }, [cur, settings]);

  async function save() {
    if (!draft) return;
    if (!draft.name.trim()) return toast("Give the template a name.", "bad");
    const empty = draft.versions.findIndex((v) => !v.subject.trim());
    if (empty >= 0) {
      setActive(empty);
      return toast(draft.versions.length > 1 ? `Variant ${variantLetter(empty)} needs a subject.` : "Give the template a subject.", "bad");
    }
    const clean = (v: Version) => ({ subject: v.subject, html: v.html, text_body: v.text_body.trim() ? v.text_body : null });
    const [a, ...rest] = draft.versions.map(clean);
    const row = { name: draft.name.trim(), ...a, variants: rest, updated_at: new Date().toISOString() };
    const res = draft.id
      ? await supabase.from("templates").update(row).eq("id", draft.id).select().single()
      : await supabase.from("templates").insert(row).select().single();
    if (res.error) return toast(res.error.message, "bad");
    toast("Template saved.");
    const keep = active;
    open(res.data as Template);
    setActive(keep);
    load();
  }

  async function remove() {
    if (!draft?.id || !confirm(`Delete "${draft.name}"?`)) return;
    const { error } = await supabase.from("templates").delete().eq("id", draft.id);
    if (error) return toast(error.message.includes("foreign key") ? "A campaign uses this template, so it can't be deleted." : error.message, "bad");
    const t = await load();
    if (t[0]) open(t[0]); else setDraft(null);
  }

  function insertVar(key: string) {
    if (!cur) return;
    const el = htmlRef.current;
    const token = `{{${key}}}`;
    if (!el) return setCur({ html: cur.html + token });
    const { selectionStart: a, selectionEnd: b } = el;
    const html = cur.html.slice(0, a) + token + cur.html.slice(b);
    setCur({ html });
    requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = a + token.length; });
  }

  function trySwitch(next: () => void) {
    if (dirty && !confirm("Discard unsaved changes?")) return;
    next();
  }

  return (
    <>
      <PageHeader
        title="Templates"
        sub="Paste a designed HTML email or write a simple one. {{variables}} are filled in per contact."
        actions={<button className="btn btn-primary" onClick={() => trySwitch(() => setStarter(true))}>New template</button>}
      />
      <div className="split">
        <aside className="list-nav card">
          {templates.length === 0 && <p className="muted small pad">No templates yet.</p>}
          {templates.map((t) => (
            <div key={t.id} className={`list-nav-item ${draft?.id === t.id ? "on" : ""}`}>
              <button onClick={() => trySwitch(() => open(t))}>
                <span>{t.name}</span>
                <span className="muted small">{(t.variants?.length ?? 0) > 0 ? `${(t.variants?.length ?? 0) + 1} variants · ` : ""}{dateTime(t.updated_at)}</span>
              </button>
            </div>
          ))}
        </aside>

        {!draft || !cur ? (
          <section className="card grow">
            <Empty title="No template selected">Create one with “New template”. You can start from a design or paste your own HTML.</Empty>
          </section>
        ) : (
          <div className="editor grow">
            <section className="card editor-form">
              <div className="row gap">
                <Field label="Name"><input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="e.g. Cold intro v1" /></Field>
              </div>
              <div className="variant-bar">
                <label className="variant-count">
                  <span className="small"><b>A/B variants</b></span>
                  <input type="number" min={1} max={MAX_VARIANTS} value={draft.versions.length} onChange={(e) => setVariantCount(Number(e.target.value))} />
                </label>
                {draft.versions.length > 1 && (
                  <div className="segmented">
                    {draft.versions.map((v, i) => (
                      <button key={i} className={i === active ? "on" : ""} onClick={() => setActive(i)} title={v.subject || "No subject"}>
                        Variant {variantLetter(i)}
                      </button>
                    ))}
                  </div>
                )}
                {draft.versions.length > 1 && (
                  <button className="btn btn-danger-ghost btn-s" onClick={() => removeVariant(active)}>Remove {variantLetter(active)}</button>
                )}
              </div>
              <p className="muted small variant-note">
                {draft.versions.length > 1
                  ? `Each contact gets one variant, picked at random and kept evenly split. Compare replies per variant on the campaign page.`
                  : "Set 2 or more to A/B test: each contact gets one version at random, and the campaign page shows which performs best."}
              </p>
              <Field label={draft.versions.length > 1 ? `Subject (variant ${variantLetter(active)})` : "Subject"}><input value={cur.subject} onChange={(e) => setCur({ subject: e.target.value })} placeholder="Quick question about {{company}}" /></Field>
              <div className="var-chips">
                <span className="muted small">Insert:</span>
                {VARIABLES.map((v) => <button key={v.key} className="chip" onClick={() => insertVar(v.key)} title={`{{${v.key}}}`}>{v.label}</button>)}
                <span className="muted small">Fallback: {"{{first_name | there}}"}</span>
              </div>
              <Field label="HTML" hint="Table-based HTML with inline styles renders best. If there's no {{unsubscribe_url}}, the footer from Settings is added automatically.">
                <textarea ref={htmlRef} className="code" rows={18} spellCheck={false} wrap="off" value={cur.html} onChange={(e) => setCur({ html: e.target.value })} />
              </Field>
              <details>
                <summary className="small">Plain-text version {cur.text_body.trim() ? "(custom)" : "(generated automatically)"}</summary>
                <Field label="Plain text" hint="Leave empty to generate it from the HTML. Every email is sent with both versions.">
                  <textarea rows={8} value={cur.text_body} onChange={(e) => setCur({ text_body: e.target.value })} />
                </Field>
              </details>
              <div className="editor-actions">
                {draft.id && <button className="btn btn-danger-ghost" onClick={remove}>Delete</button>}
                {draft.id && <button className="btn" onClick={() => open({ ...draft, id: undefined, name: `${draft.name} (copy)` })}>Duplicate</button>}
                <button className="btn" onClick={() => setTesting(true)} disabled={!cur.subject}>{draft.versions.length > 1 ? `Send test of ${variantLetter(active)}` : "Send test"}</button>
                <button className="btn btn-primary" onClick={save} disabled={!dirty && !!draft.id}>{dirty || !draft.id ? "Save" : "Saved"}</button>
              </div>
            </section>

            <section className="card preview">
              <div className="preview-head">
                <div className="segmented">
                  <button className={view === "desktop" ? "on" : ""} onClick={() => setView("desktop")}>Desktop</button>
                  <button className={view === "mobile" ? "on" : ""} onClick={() => setView("mobile")}>Mobile</button>
                  <button className={view === "text" ? "on" : ""} onClick={() => setView("text")}>Plain text</button>
                </div>
                <span className="muted small">Sample: Jana Nováková, Example s.r.o.</span>
              </div>
              <div className="inbox-line">
                <b>{preview?.subject || <span className="muted">No subject</span>}</b>
              </div>
              {view === "text" ? (
                <pre className="text-preview">{preview?.text}</pre>
              ) : (
                <div className={`frame-wrap ${view}`}>
                  <iframe title="Email preview" sandbox="" srcDoc={preview?.html ?? ""} />
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {starter && (
        <Modal title="New template" onClose={() => setStarter(false)}>
          <div className="starter-list">
            {STARTERS.map((s) => (
              <button key={s.name} className="starter" onClick={() => { open({ name: s.name.split(" (")[0], versions: [{ subject: s.subject, html: s.html, text_body: "" }] }); setStarter(false); }}>
                <b>{s.name}</b>
                <span className="muted small">{s.note}</span>
              </button>
            ))}
            <button className="starter" onClick={() => { open({ ...BLANK, versions: [{ ...BLANK_VERSION }] }); setStarter(false); }}>
              <b>Blank</b>
              <span className="muted small">Paste HTML you designed elsewhere (or that Claude built for you).</span>
            </button>
          </div>
        </Modal>
      )}

      {testing && cur && (
        <TestModal draft={cur} mailboxes={mailboxes} defaultTo={userEmail} onClose={() => setTesting(false)} />
      )}
    </>
  );
}

function TestModal({ draft, mailboxes, defaultTo, onClose }: { draft: TestContent; mailboxes: Mailbox[]; defaultTo: string; onClose: () => void }) {
  const toast = useToast();
  const [to, setTo] = useState(defaultTo);
  const senders = fromOptions(mailboxes);
  const [sender, setSender] = useState(senders[0]?.value ?? "");
  const chosen = senders.find((o) => o.value === sender);
  const [busy, setBusy] = useState(false);

  async function send() {
    setBusy(true);
    try {
      await callFunction("send-test", { mailbox_id: chosen?.mailbox_id, from_email: chosen?.from_email, to, subject: draft.subject, html: draft.html, text_body: draft.text_body || null });
      toast(`Test sent to ${to}.`);
      onClose();
    } catch (e) {
      toast((e as Error).message, "bad");
    }
    setBusy(false);
  }

  return (
    <Modal title="Send a test email" onClose={onClose}>
      {mailboxes.length === 0 ? (
        <p className="error">Connect a mailbox in Settings first.</p>
      ) : (
        <>
          <Field label="From">
            <select value={sender} onChange={(e) => setSender(e.target.value)}>
              {senders.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          <Field label="To" hint="Sends the current editor content, filled with the sample contact. Subject starts with [TEST].">
            <input type="email" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <p className="muted small">Tip: send to a Gmail and an Outlook address to check where it lands (Primary, Promotions or Spam).</p>
        </>
      )}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !chosen || !isEmail(to)} onClick={send}>{busy ? "Sending…" : "Send test"}</button>
      </div>
    </Modal>
  );
}

// Works out why an email bounced, and checks before sending whether a domain takes email at all.

export type BounceType = "invalid" | "no_mailserver" | "mailbox" | "blocked" | "server" | "other";

const BY_KEYWORD: [BounceType, RegExp][] = [
  ["invalid", /user unknown|unknown user|no such user|user not found|recipient not found|unknown recipient|invalid recipient|recipient address rejected: (user unknown|unknown|undeliverable|does not exist)|address not found|couldn'?t be found|does ?n[o']t exist|not exist|nonexistent|non-existent|no mailbox here|mailbox (not found|unavailable|does not exist)|invalid (mailbox|address)|account (does not exist|not found)|neexistuje|nezn[áa]m[ýáa] (adres|u[žz]ivatel|p[řr][íi]jemce)/i],
  ["no_mailserver", /domain (not found|does not exist|name not found)|host (or domain name )?not found|no mx|unrouteable|dns (error|lookup|failure)|nxdomain|name or service not known|no such domain/i],
  ["mailbox", /mailbox (is )?full|over ?quota|quota exceeded|exceeded .*quota|insufficient (storage|space)|(account|mailbox|user) (is )?(disabled|inactive|suspended|deactivated|blocked by the owner)|no longer (active|in use|available)|schr[áa]nka je pln[áa]/i],
  ["blocked", /spam|blocked|block ?list|black ?list|blacklist|spamhaus|barracuda|policy|reputation|(not|n'?t) (set up|authorized|allowed|permitted) to (receive|send)|access denied|message rejected|rejected (for|due|by|because)|dmarc|unauthenticated|content (rejected|filter)|refused/i],
  ["server", /misconfigured|timed? ?out|connection (refused|reset|lost|closed)|temporar|try again later|too many|loop|remote server|server (error|problem|failure)|unavailable/i],
];

function byStatusCode(code: string): BounceType | null {
  if (/^5\.1\.(1|10|0)$/.test(code)) return "invalid";
  if (/^5\.1\.(2|3)$/.test(code) || code === "5.4.4") return "no_mailserver";
  if (/^5\.2\.[12]$/.test(code)) return "mailbox";
  if (/^5\.7\.\d+$/.test(code)) return "blocked";
  if (/^[45]\.4\.\d+$/.test(code) || /^[45]\.3\.\d+$/.test(code)) return "server";
  return null;
}

/** Classifies a bounce from its subject and full text (including the delivery-status part). */
export function classifyBounce(subject: string, text: string): { type: BounceType; reason: string } {
  const all = `${subject}\n${text}`;
  const diag = all.match(/^\s*Diagnostic-Code:\s*(?:smtp;\s*)?(.+(?:\n[ \t]+.+)*)/im)?.[1]?.replace(/\s+/g, " ").trim();
  // The receiving server's own code ("550 5.7.1 ...") is more specific than the report's Status line, so it wins.
  const status = (diag ?? "").match(/\b([245]\.\d{1,3}\.\d{1,3})\b/)?.[1]
    ?? all.match(/\b5\d\d[ -]#?(5\.\d{1,3}\.\d{1,3})\b/)?.[1]
    ?? all.match(/^\s*Status:\s*([245]\.\d{1,3}\.\d{1,3})/im)?.[1];
  // "Relay denied" for its own domain means the recipient's mail server is misconfigured.
  let type: BounceType | null = /relay(ing)? (denied|not permitted|access denied)|(don'?t|do not|not) relay/i.test(diag ?? all) ? "server" : null;
  if (!type && status) type = byStatusCode(status);
  if (!type) {
    // Keywords: check the server's own message first, then the whole text.
    for (const hay of [diag ?? "", all]) {
      type = BY_KEYWORD.find(([, re]) => re.test(hay))?.[0] ?? null;
      if (type) break;
    }
  }
  // Prefer the receiving server's own words: Diagnostic-Code, or a line with an SMTP code like "550 5.1.1 ...".
  const smtpLine = all.match(/(?:said:\s*)?\b[45]\d\d[ -]#?[45]\.\d{1,3}\.\d{1,3}\b.*$/m)?.[0]?.trim();
  const reason = (diag ?? smtpLine ?? firstSentence(text) ?? subject).slice(0, 300);
  return { type: type ?? "other", reason };
}

function firstSentence(text: string): string | null {
  const line = text.split(/\n/).map((l) => l.trim()).find((l) => l.length > 25 && !/^(content-|mime|--|reporting-mta|received|arrival)/i.test(l));
  return line ?? null;
}

// --- Before sending ---

const NOT_AN_ADDRESS = /\.(png|jpe?g|gif|webp|svg|bmp|ico|css|js|pdf|zip|mp4|webm)$|@\d+x\./i;

/** Obvious scraping junk: image file names, example domains, missing parts. */
export function invalidAddressReason(email: string): string | null {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(e)) return "Not a valid email address";
  if (NOT_AN_ADDRESS.test(e)) return "Looks like a file name, not an email address";
  if (/@(example\.(com|org|net)|domain\.(com|cz)|email\.com|sentry\.io|wixpress\.com|sentry-next\.wixpress\.com)$/.test(e)) {
    return "Placeholder or system address, not a real inbox";
  }
  return null;
}

const dnsCache = new Map<string, Promise<boolean | null>>();

async function dns(name: string, type: "MX" | "A" | "AAAA") {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`DNS ${res.status}`);
  return await res.json() as { Status: number; Answer?: { type: number; data: string }[] };
}

/** true = the domain can receive email, false = it can't, null = couldn't tell (send anyway). */
export function domainAcceptsMail(domain: string): Promise<boolean | null> {
  const d = domain.toLowerCase();
  if (!dnsCache.has(d)) {
    dnsCache.set(d, (async () => {
      try {
        const mx = await dns(d, "MX");
        if (mx.Status === 3) return false; // NXDOMAIN: the domain doesn't exist
        if (mx.Status !== 0) return null;
        const records = (mx.Answer ?? []).filter((a) => a.type === 15);
        if (records.length) return !records.every((r) => /^\d+\s+\.?$/.test(r.data.trim())); // "0 ." = null MX, takes no mail
        // No MX: mail goes to the domain's own address, if it has one.
        const [a, aaaa] = await Promise.all([dns(d, "A"), dns(d, "AAAA")]);
        return (a.Answer ?? []).some((r) => r.type === 1) || (aaaa.Answer ?? []).some((r) => r.type === 28);
      } catch {
        return null;
      }
    })());
  }
  return dnsCache.get(d)!;
}

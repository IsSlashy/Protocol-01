"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Check } from "lucide-react";
import { useT, useLocale } from "@/i18n";

/**
 * WaitlistJoin: the /waitlist form panel (#join), or its success panel.
 *
 * Since 2026-09-30 the panel sits in the lower field of the page's masthead
 * (./WaitlistHero.tsx), on the masthead's paper; the overline, the
 * title and the lede are the masthead's. The panel itself is unchanged in
 * behaviour.
 *
 * The wiring was cloned from components/WaitlistForm.tsx, deliberately, line for
 * line: the same POST, the same body shape, the same client pre-check, the same
 * error mapping, the same honeypot, the same `?src=` campaign effect. That old
 * component was deleted on 2026-09-23, and its DOM test was ported to
 * __tests__/waitlist/WaitlistJoin.test.tsx, which asserts this form.
 *
 * Things that look cosmetic here and are not:
 *
 *  - `locale` is POSTed. lib/waitlist/email.ts picks the confirmation email's
 *    language from it, so dropping it emails every French signup in English.
 *  - `interest` is omitted from the body when the select is empty. The empty
 *    option therefore keeps value="" and the spread stays conditional.
 *  - the honeypot is off-screen, not display:none (bots skip those), and out of
 *    both the tab order and the a11y tree. A non-empty `website` makes
 *    app/api/waitlist/route.ts answer a fake { ok: true } and store nothing.
 *  - the form carries noValidate so the browser never pre-empts EMAIL_RE and
 *    the error line stays the one the reader sees.
 *  - the aria-live region is rendered whether or not there is an error, so a
 *    screen reader announces the change instead of a new node appearing.
 *  - the id="join" on the panel is the target of the foot exit in
 *    ./WaitlistExits.tsx and of any /waitlist#join link.
 *
 * `source` defaults to "waitlist-page", which sanitizeSource accepts as-is and
 * which adds one `wl:src:waitlist-page` counter to the admin breakdown. A
 * campaign link (/waitlist?src=x) still overrides it.
 */

type Interest = "mobile" | "extension" | "sdk";
type Status = "idle" | "submitting" | "success" | "error";
type ErrorKey = "errorInvalid" | "errorRateLimited" | "errorServer";

// Mirrors the server-side pre-validation. Deliberately loose: the backend is the
// source of truth, this only catches obvious typos before a round-trip.
const EMAIL_RE = /^\S+@\S+\.\S+$/;

export default function WaitlistJoin({
  source = "waitlist-page",
}: {
  source?: string;
}) {
  const t = useT();
  const { locale } = useLocale();

  // A campaign link (/waitlist?src=x) overrides the on-page origin so a channel
  // can be measured on its own. The server sanitizes it again.
  const [campaign, setCampaign] = useState<string | null>(null);
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get("src");
    if (raw) setCampaign(raw.toLowerCase().replace(/[^a-z0-9_.:/-]/g, "").slice(0, 32) || null);
  }, []);

  const [email, setEmail] = useState("");
  const [interest, setInterest] = useState<Interest | "">("");
  const [website, setWebsite] = useState(""); // honeypot, stays empty for humans
  const [status, setStatus] = useState<Status>("idle");
  const [errorKey, setErrorKey] = useState<ErrorKey>("errorServer");

  const submitting = status === "submitting";
  const hasError = status === "error";

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;

    if (!EMAIL_RE.test(email.trim())) {
      setErrorKey("errorInvalid");
      setStatus("error");
      return;
    }

    setStatus("submitting");
    try {
      const res = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.trim(),
          ...(interest ? { interest } : {}),
          source: campaign ?? source,
          locale,
          website,
        }),
      });

      if (res.ok) {
        setStatus("success");
        return;
      }

      let error = "";
      try {
        const data = await res.json();
        error = typeof data?.error === "string" ? data.error : "";
      } catch {
        // Non-JSON error body, fall through to the generic message.
      }

      if (error === "invalid_email") setErrorKey("errorInvalid");
      else if (error === "rate_limited") setErrorKey("errorRateLimited");
      else setErrorKey("errorServer");
      setStatus("error");
    } catch {
      // Network failure, treat like a generic server error.
      setErrorKey("errorServer");
      setStatus("error");
    }
  }

  if (status === "success") {
    /* The form is replaced, not decorated: the seal is the tick. */
    return (
      <div
        id="join"
        className="styx-panel cx-waitlist-panel"
        role="status"
        aria-live="polite"
      >
        <div className="styx-panel-head">
          <p className="styx-form-ok">{t("waitlist.badge")}</p>
        </div>
        <div className="styx-panel-body">
          <p style={{ margin: "0 0 1rem", lineHeight: 1 }}>
            <Check
              size={22}
              strokeWidth={1.5}
              style={{ color: "var(--styx-accent)" }}
              aria-hidden="true"
            />
          </p>
          <h2 className="styx-h3">{t("waitlist.successTitle")}</h2>
          <p className="styx-card-note">{t("waitlist.successBody")}</p>
          <p className="styx-note" style={{ marginTop: "0.9rem" }}>
            {t("waitlist.successNote")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div id="join" className="styx-panel cx-waitlist-panel">
      <div className="styx-panel-body">
        <form onSubmit={handleSubmit} noValidate className="styx-stack">
          <div className="styx-field">
            <label className="styx-label" htmlFor="waitlist-email">
              {t("waitlist.emailLabel")}
            </label>
            <input
              id="waitlist-email"
              className="styx-input"
              type="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t("waitlist.emailPlaceholder")}
              aria-label={t("waitlist.emailLabel")}
              aria-invalid={hasError}
              disabled={submitting}
            />
          </div>

          {/* Honeypot: off-screen (not display:none, which some bots skip) and
              hidden from assistive tech + tab order. Real users never fill it.
              Copied verbatim, and deliberately unstyled. */}
          <input
            type="text"
            name="website"
            tabIndex={-1}
            autoComplete="off"
            aria-hidden="true"
            value={website}
            onChange={(e) => setWebsite(e.target.value)}
            style={{ position: "absolute", left: "-9999px", width: "1px", height: "1px", overflow: "hidden" }}
          />

          <div className="styx-field">
            <label className="styx-label" htmlFor="waitlist-interest">
              {t("waitlist.interestLabel")}
            </label>
            {/* The values are whitelisted by INTERESTS in lib/waitlist/validate.ts,
                and the empty one must stay "" so `interest` is omitted from the
                request body. */}
            <select
              id="waitlist-interest"
              className="styx-select"
              value={interest}
              onChange={(e) => setInterest(e.target.value as Interest | "")}
              aria-label={t("waitlist.interestLabel")}
              disabled={submitting}
            >
              <option value="">{t("waitlist.interestNone")}</option>
              <option value="mobile">{t("waitlist.interestMobile")}</option>
              <option value="extension">{t("waitlist.interestExtension")}</option>
              <option value="sdk">{t("waitlist.interestSdk")}</option>
            </select>
          </div>

          {/* Status region, always present so screen readers announce changes
              rather than an insertion. Amber, the colour for something the
              reader must not miss. */}
          <div aria-live="polite" style={{ minHeight: "1.25rem" }}>
            {hasError && <p className="styx-form-error">{t(`waitlist.${errorKey}`)}</p>}
          </div>

          <button
            type="submit"
            className="styx-btn"
            disabled={submitting}
            style={{ width: "100%" }}
          >
            {submitting ? (
              <>
                <span className="styx-dot" aria-hidden="true" />
                {t("waitlist.submitting")}
              </>
            ) : (
              t("waitlist.submit")
            )}
          </button>
        </form>
      </div>
    </div>
  );
}

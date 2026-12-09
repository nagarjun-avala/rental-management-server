/**
 * Reads the parts of DATABASE_URL that matter for diagnosing slow connections, without
 * ever exposing the password. Used for the boot log and warnings in lib/prisma.ts.
 */
export type DbUrlInfo = {
  host: string;
  sslmode: string | null;
  /** A Render External Database URL (…render.com). Inside Render, use the Internal URL instead. */
  renderExternal: boolean;
  /** A Render Internal Database URL (a bare host like dpg-abc123-a, private network, no TLS needed). */
  renderInternal: boolean;
};

export function describeDbUrl(url: string | undefined): DbUrlInfo | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const host = u.hostname;
    return {
      host,
      sslmode: u.searchParams.get("sslmode"),
      renderExternal: /\.render\.com$/i.test(host),
      renderInternal: /^dpg-[a-z0-9]+-[a-z]$/i.test(host),
    };
  } catch {
    return null;
  }
}

/** Advice to log at boot, or null when the URL looks fine. */
export function dbUrlAdvice(info: DbUrlInfo | null, onRender: boolean): string | null {
  if (!info || !onRender) return null;
  if (info.renderExternal) {
    return (
      "DATABASE_URL is Render's External Database URL. Inside Render that goes over the public internet with TLS, " +
      "so every new connection is slow. Use the Internal Database URL (same region as this service) instead."
    );
  }
  return null;
}

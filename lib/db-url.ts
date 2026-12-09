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
      "DATABASE_URL is a Render External Database URL. From a Render service in the same region, " +
      "the Internal Database URL is faster (private network, no TLS)."
    );
  }
  return null;
}

export type DbTimings = {
  /** Opening one raw connection (TCP + TLS + login): network distance plus handshake. */
  connectMs: number;
  /** One `SELECT 1` round trip on an open connection: almost pure network distance. */
  rttMs: number;
  /** CPU this process used while Prisma opened its pool (on a tiny instance this dominates). */
  prismaCpuMs: number;
  /** Wall time for Prisma to open its pool. */
  prismaMs: number;
};

/** What the startup timings say about why the database feels slow, or null when they look healthy. */
export function diagnoseDbTimings(t: DbTimings): string | null {
  const hints: string[] = [];
  if (t.rttMs > 40) {
    hints.push(
      `each database round trip takes ${t.rttMs}ms, so the database is far from this server ` +
        "(same region is usually under 5ms); run the server and the database in the same region",
    );
  } else if (t.connectMs > 1_500) {
    hints.push(`opening a connection takes ${t.connectMs}ms though round trips are fast, so the database or its pooler is slow to accept connections`);
  }
  // Wall time far above the CPU used means we were waiting on the network; wall time close to
  // CPU-on-a-full-core x10 means the instance is CPU-starved (Render free = 0.1 CPU).
  if (t.prismaCpuMs > 0 && t.prismaMs > 1_000 && t.prismaCpuMs * 3 >= t.prismaMs * 0.25) {
    hints.push(
      `starting the database client used ${t.prismaCpuMs}ms of CPU and took ${t.prismaMs}ms, so this instance is short of CPU ` +
        "(a larger instance type speeds up every request)",
    );
  }
  return hints.length ? `Database is slow: ${hints.join("; ")}.` : null;
}

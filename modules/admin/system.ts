/**
 * Versions of everything that is deployed, for the admin console footer: this API plus the tenant and owner apps.
 * The frontends publish theirs at APP_VERSION_PATH; we ask from here (not from the browser) so there is no CORS to set up,
 * and keep the answer for a few minutes so opening pages doesn't hit the other apps every time.
 */
import { Router } from "express";
import { APP_VERSION_PATH, type AdminVersionsDTO, type AppVersionDTO } from "../../contracts";
import { config } from "../../config";
import { version } from "../../package.json";

export const adminSystemRouter = Router();

const CACHE_MS = 5 * 60_000;
const TIMEOUT_MS = 3_000;
let cached: { at: number; value: AdminVersionsDTO } | null = null;

const shortCommit = (sha: string | undefined) => (sha ? sha.slice(0, 7) : null);

/** Render sets RENDER_GIT_COMMIT on every deploy. */
export function apiVersion(): AppVersionDTO {
  return { version, commit: shortCommit(process.env.RENDER_GIT_COMMIT) };
}

async function appVersion(baseUrl: string): Promise<AppVersionDTO | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}${APP_VERSION_PATH}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Partial<AppVersionDTO>;
    if (typeof body.version !== "string") return null;
    return { version: body.version.slice(0, 40), commit: typeof body.commit === "string" ? body.commit.slice(0, 12) : null };
  } catch {
    return null;
  }
}

adminSystemRouter.get("/versions", async (_req, res) => {
  if (!cached || Date.now() - cached.at > CACHE_MS) {
    const [tenant, owner] = await Promise.all([appVersion(config.TENANT_APP_URL), appVersion(config.OWNER_APP_URL)]);
    const value = { api: apiVersion(), tenant, owner };
    // Don't hold on to a miss (an app asleep or mid-deploy) for the full five minutes.
    cached = { at: tenant && owner ? Date.now() : Date.now() - CACHE_MS + 30_000, value };
  }
  res.json(cached.value);
});

/** Tests only. */
export function forgetVersions() {
  cached = null;
}

import { fetchProviderJson } from "./http";

const GRANTS_API = "https://api.openai.com/v1/dashboard/billing/credit_grants";
const ONBOARDING_LOGIN_API = "https://api.openai.com/v1/dashboard/onboarding/login";
const OAUTH_TOKEN_API = "https://auth.openai.com/api/accounts/oauth/token";
const OAUTH_CLIENT_ID = "app_2SKx67EdpoN0G6j64rFvigXD";
const OAUTH_RESOURCE = "https://api.openai.com/v1";
const ORGANIZATION_ID = /^org-[A-Za-z0-9_-]{1,128}$/;
const USER_ID = /^user-[A-Za-z0-9_-]{1,128}$/;
const SESSION_KEY = /^sess-[A-Za-z0-9._~+/-]+$/;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
const MAX_TOKEN_LENGTH = 8_192;
const MAX_DEVICE_ID_LENGTH = 512;
const ACCOUNT_HASH = /^[0-9a-f]{64}$/;
const REFRESH_MARGIN_MS = 3 * 60_000;
const MILLISECONDS_PER_SECOND = 1000;

export interface PlatformCredentials {
  accessToken: string;
  refreshToken: string;
  deviceId: string;
}

export interface OpenAILogin extends PlatformCredentials {
  account: string;
  session: string;
  organization: string;
  accessExpiresAt: number;
}

export interface OpenAISession {
  sessionKey: string;
  organization: string;
}

export interface RefreshedToken {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
}

export function isPlatformCredentials(value: unknown): value is PlatformCredentials {
  return (
    isRecord(value) &&
    isToken(value.accessToken) &&
    isToken(value.refreshToken) &&
    isHeaderSafe(value.deviceId, MAX_DEVICE_ID_LENGTH)
  );
}

export function isOpenAILogin(value: unknown): value is OpenAILogin {
  return (
    isRecord(value) &&
    isPlatformCredentials(value) &&
    typeof value.account === "string" &&
    ACCOUNT_HASH.test(value.account) &&
    typeof value.session === "string" &&
    ACCOUNT_HASH.test(value.session) &&
    typeof value.organization === "string" &&
    ORGANIZATION_ID.test(value.organization) &&
    typeof value.accessExpiresAt === "number" &&
    Number.isFinite(value.accessExpiresAt) &&
    value.accessExpiresAt >= 0
  );
}

export async function exchangeSession(
  accessToken: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<OpenAISession> {
  const authorization = `Bearer ${accessToken}`;
  let body: Record<string, unknown>;
  try {
    body = await fetchProviderJson(
      ONBOARDING_LOGIN_API,
      { headers: { Authorization: authorization }, secrets: [accessToken, authorization] },
      signal,
      timeoutMs,
      "OpenAI sign-in",
      { method: "POST", body: {} },
    );
  } catch {
    throw new Error("Unable to sign in to OpenAI Platform.");
  }
  const user = isRecord(body.user) ? body.user : undefined;
  const session = user && isRecord(user.session) ? user.session : undefined;
  const key = session?.sensitive_id;
  if (typeof key !== "string" || !SESSION_KEY.test(key))
    throw new Error("Unable to sign in to OpenAI Platform.");
  const organization = user && receivingOrganization(user.orgs);
  if (!organization) throw new Error("Could not identify the receiving organization.");
  return { sessionKey: key, organization };
}

function receivingOrganization(orgs: unknown): string | undefined {
  const data = isRecord(orgs) && Array.isArray(orgs.data) ? orgs.data : [];
  const organizations = data.filter(isOrganization);
  const personal = organizations.find((org) => org.personal === true);
  return (personal ?? organizations[0])?.id;
}

function isOrganization(value: unknown): value is { id: string; personal: unknown } {
  return isRecord(value) && typeof value.id === "string" && ORGANIZATION_ID.test(value.id);
}

export async function refreshAccessToken(
  refreshToken: string,
  deviceId: string,
  signal: AbortSignal,
  timeoutMs: number,
  nowMs = Date.now(),
): Promise<RefreshedToken> {
  try {
    const body = await fetchProviderJson(
      OAUTH_TOKEN_API,
      { headers: deviceId ? { "oai-did": deviceId } : {}, secrets: [] },
      signal,
      timeoutMs,
      "OpenAI sign-in refresh",
      {
        method: "POST",
        body: {
          client_id: OAUTH_CLIENT_ID,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
          resource: OAUTH_RESOURCE,
        },
      },
    );
    const accessToken = body.access_token;
    if (!isToken(accessToken)) throw new Error("Missing OpenAI access token.");
    const rotated = body.refresh_token;
    const expiresIn = body.expires_in;
    return {
      accessToken,
      refreshToken: isToken(rotated) ? rotated : refreshToken,
      accessExpiresAt: accessExpiryMs(
        accessToken,
        typeof expiresIn === "number" && Number.isFinite(expiresIn) ? expiresIn : 0,
        nowMs,
      ),
    };
  } catch {
    throw new Error("Unable to refresh the OpenAI Platform sign-in.");
  }
}

export async function fetchCreditGrants(
  token: string,
  organization: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const authorization = `Bearer ${token}`;
  try {
    return await fetchProviderJson(
      GRANTS_API,
      {
        headers: { Authorization: authorization, "OpenAI-Organization": organization },
        secrets: [token, authorization, organization],
      },
      signal,
      timeoutMs,
      "Credit grants",
      {
        validateResponse(headers, body) {
          const subject = headers.get("OpenAI-Organization");
          if (subject !== null && subject !== organization && !USER_ID.test(subject))
            throw new Error("Invalid Credit grants organization header.");
          verifyOrganization(body, organization);
        },
      },
    );
  } catch {
    throw new Error("Unable to verify OpenAI Credit grants.");
  }
}

export function accessExpiryMs(accessToken: string, expiresInSeconds = 0, nowMs = Date.now()) {
  const jwt = jwtExpiryMs(accessToken);
  if (jwt > 0) return jwt;
  return expiresInSeconds > 0 ? nowMs + expiresInSeconds * MILLISECONDS_PER_SECOND : 0;
}

export function isAccessTokenUsable(accessExpiresAt: number, nowMs: number): boolean {
  return !(accessExpiresAt > 0) || nowMs + REFRESH_MARGIN_MS < accessExpiresAt;
}

function organizationIdOf(organization: unknown): string | undefined {
  if (typeof organization === "string") return organization;
  if (isRecord(organization) && typeof organization.id === "string") return organization.id;
  return undefined;
}

function verifyOrganization(body: Record<string, unknown>, expected: string) {
  const id = organizationIdOf(body.organization);
  if (
    (Object.hasOwn(body, "organization_id") && body.organization_id !== expected) ||
    (Object.hasOwn(body, "organization") && id !== expected)
  )
    throw new Error("Conflicting Credit grants organization.");
  for (const field of Object.values(body)) {
    if (field !== null && typeof field === "object")
      verifyOrganization(field as Record<string, unknown>, expected);
  }
}

function jwtExpiryMs(token: string): number {
  const payload = token.split(".")[1];
  if (!payload) return 0;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return 0;
  }
  const exp = isRecord(claims) ? claims.exp : undefined;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) return 0;
  return exp > 1e12 ? exp : exp * MILLISECONDS_PER_SECOND;
}

function isToken(value: unknown): value is string {
  return isHeaderSafe(value, MAX_TOKEN_LENGTH) && value !== "";
}

function isHeaderSafe(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    (value === "" || (value.length <= maxLength && VISIBLE_ASCII.test(value)))
  );
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

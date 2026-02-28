import { randomBytes } from "node:crypto";

// iFlow OAuth configuration
const IFLOW_OAUTH_CLIENT_ID = "10009311001";
const IFLOW_OAUTH_CLIENT_SECRET = "4Z3YjXycVsQvyGF1etiNlIBB4RsqSDtW";
const IFLOW_OAUTH_REDIRECT_URI = "https://iflow.cn/oauth/code-display";

// iFlow OAuth endpoints
const IFLOW_AUTHORIZE_URL = "https://iflow.cn/oauth";
const IFLOW_TOKEN_URL = "https://iflow.cn/oauth/token";
const IFLOW_USER_INFO_URL = "https://iflow.cn/api/oauth/getUserInfo";

function getBasicAuthHeader(): string {
  const credentials = Buffer.from(`${IFLOW_OAUTH_CLIENT_ID}:${IFLOW_OAUTH_CLIENT_SECRET}`).toString(
    "base64",
  );
  return `Basic ${credentials}`;
}

function generateState(): string {
  return randomBytes(32).toString("hex");
}

function toFormUrlEncoded(data: Record<string, string>): string {
  return Object.entries(data)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}

export interface IflowOAuthToken {
  access: string;
  refresh: string;
  expires: number;
  apiKey: string;
  userId?: string;
  userName?: string;
}

export interface IflowOAuthAuthorization {
  state: string;
  authorizationUrl: string;
}

export function buildAuthorizationUrl(state: string): string {
  const params = new URLSearchParams({
    loginMethod: "phone",
    type: "phone",
    redirect: IFLOW_OAUTH_REDIRECT_URI,
    state: state,
    client_id: IFLOW_OAUTH_CLIENT_ID,
  });
  return `${IFLOW_AUTHORIZE_URL}?${params.toString()}`;
}

export async function requestOAuthCode(): Promise<IflowOAuthAuthorization> {
  const state = generateState();
  const authorizationUrl = buildAuthorizationUrl(state);
  return { state, authorizationUrl };
}

export async function exchangeCodeForTokens(
  code: string,
  signal?: AbortSignal,
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: getBasicAuthHeader(),
    },
    body: toFormUrlEncoded({
      grant_type: "authorization_code",
      code: code,
      redirect_uri: IFLOW_OAUTH_REDIRECT_URI,
      client_id: IFLOW_OAUTH_CLIENT_ID,
      client_secret: IFLOW_OAUTH_CLIENT_SECRET,
    }),
  };
  if (signal) {
    init.signal = signal;
  }

  const response = await fetch(IFLOW_TOKEN_URL, init);

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Token exchange failed: ${response.status} ${error}`);
  }

  const data = (await response.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    token_type: string;
    scope: string;
  };

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
  };
}

export async function getUserInfo(
  accessToken: string,
  signal?: AbortSignal,
): Promise<{
  apiKey: string;
  userId: string;
  userName: string;
}> {
  const init: RequestInit = {
    method: "GET",
  };
  if (signal) {
    init.signal = signal;
  }

  const response = await fetch(`${IFLOW_USER_INFO_URL}?accessToken=${accessToken}`, init);

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Get user info failed: ${response.status} ${error}`);
  }

  const result = (await response.json()) as {
    success: boolean;
    data?: {
      apiKey: string;
      userId: string;
      userName: string;
    };
    message?: string;
  };

  if (!result.success || !result.data) {
    throw new Error(`Get user info failed: ${result.message ?? "Unknown error"}`);
  }

  return result.data;
}

export async function refreshIflowToken(
  refreshToken: string,
  signal?: AbortSignal,
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: getBasicAuthHeader(),
    },
    body: toFormUrlEncoded({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: IFLOW_OAUTH_CLIENT_ID,
      client_secret: IFLOW_OAUTH_CLIENT_SECRET,
    }),
  };
  if (signal) {
    init.signal = signal;
  }

  const response = await fetch(IFLOW_TOKEN_URL, init);

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Token refresh failed: ${response.status} ${error}`);
  }

  const data = (await response.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    token_type: string;
    scope: string;
  };

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: data.expires_in,
  };
}

export async function loginIflowOAuth(params: {
  openUrl: (url: string) => Promise<void>;
  note: (message: string, title?: string) => Promise<void>;
  progress: { update: (message: string) => void; stop: (message?: string) => void };
  promptCode: () => Promise<string>;
}): Promise<IflowOAuthToken> {
  const oauth = await requestOAuthCode();

  const noteLines = [
    `Open ${oauth.authorizationUrl} to approve access.`,
    "Please login with your phone number.",
    "After authorization, you will receive a code.",
  ];
  await params.note(noteLines.join("\n"), "iFlow OAuth");

  try {
    await params.openUrl(oauth.authorizationUrl);
  } catch {
    // Fall back to manual copy/paste if browser open fails.
  }

  params.progress.update("Waiting for authorization code...");

  // Wait for user to paste authorization code
  const code = await params.promptCode();

  params.progress.update("Exchanging code for tokens...");

  // Exchange code for tokens
  const tokens = await exchangeCodeForTokens(code);

  params.progress.update("Getting user info and API key...");

  // Get user info and apiKey
  const userInfo = await getUserInfo(tokens.accessToken);

  params.progress.stop("iFlow OAuth complete");

  // Calculate expiry time (current time + expires_in seconds - 5 min buffer)
  const expiresAt = Date.now() + tokens.expiresIn * 1000 - 5 * 60 * 1000;

  return {
    access: tokens.accessToken,
    refresh: tokens.refreshToken,
    expires: expiresAt,
    apiKey: userInfo.apiKey,
    userId: userInfo.userId,
    userName: userInfo.userName,
  };
}

export async function refreshIflowCredentials(
  credentials: { access: string; refresh: string; expires: number },
  signal?: AbortSignal,
): Promise<IflowOAuthToken> {
  const tokens = await refreshIflowToken(credentials.refresh, signal);

  // Get new apiKey with new access token
  const userInfo = await getUserInfo(tokens.accessToken, signal);

  const expiresAt = Date.now() + tokens.expiresIn * 1000 - 5 * 60 * 1000;

  return {
    access: tokens.accessToken,
    refresh: tokens.refreshToken,
    expires: expiresAt,
    apiKey: userInfo.apiKey,
  };
}

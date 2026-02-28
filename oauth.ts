// iFlow OAuth configuration
const IFLOW_OAUTH_CLIENT_ID = "10009311001";
const IFLOW_OAUTH_CLIENT_SECRET = "4Z3YjXycVsQvyGF1etiNlIBB4RsqSDtW";
const IFLOW_OAUTH_REDIRECT_URI = "https://iflow.cn/oauth/code-display";

// iFlow OAuth endpoints
const IFLOW_AUTHORIZE_URL = "https://iflow.cn/oauth";
const IFLOW_TOKEN_URL = "https://iflow.cn/oauth/token";
const IFLOW_USER_INFO_URL = "https://iflow.cn/api/oauth/getUserInfo";

export function getBasicAuthHeader(): string {
  const credentials = Buffer.from(`${IFLOW_OAUTH_CLIENT_ID}:${IFLOW_OAUTH_CLIENT_SECRET}`).toString(
    "base64",
  );
  return `Basic ${credentials}`;
}

export function toFormUrlEncoded(data: Record<string, string>): string {
  return Object.entries(data)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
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

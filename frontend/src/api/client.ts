import type {
  AvailablePlugin,
  DownloadJob,
  HistoryEntry,
  HomeResponse,
  InstalledExtension,
  InstallResult,
  LibraryItem,
  MediaDetail,
  Profile,
  ProgressRequest,
  ProviderInfo,
  RepositoryRef,
  SearchResponse,
  StartDownloadRequest,
  StreamLink,
  UpdateAllSummary,
  UpdateProfileRequest,
} from "../types";

// In dev Vite proxies to the backend (see vite.config.ts), hence the relative base.
const BASE = "/api/v1";

/** Raised on 401s: the login gate intercepts it and shows the sign-in screen. */
export class UnauthorizedError extends Error {
  constructor() {
    super("Authentication required");
    this.name = "UnauthorizedError";
  }
}

/**
 * Raised on non-OK responses. `code` (when the backend sends one) classifies the failure
 * so the UI can show a localized, actionable message instead of a raw backend string —
 * e.g. "unresolved" for a scraper that couldn't get a playable source.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Raised by login when too many failed attempts came from this address. */
export class LoginBlockedError extends Error {
  constructor(
    readonly reason: "throttled" | "banned",
    readonly retryAfterSec?: number,
  ) {
    super(reason === "banned" ? "Login blocked" : "Too many attempts");
    this.name = "LoginBlockedError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      if (body.error) message = body.error;
      code = body.code;
    } catch {
      /* non-JSON body: keep the generic message */
    }
    throw new ApiError(message, code);
  }
  return res.json() as Promise<T>;
}

const getJson = <T>(path: string) => request<T>(path);

// ---- Current profile (multi-user) ----
// The selection lives in localStorage; the /library/* calls send it as X-Profile-Id.

const PROFILE_KEY = "cs_profile";

export function getProfileId(): string | null {
  return localStorage.getItem(PROFILE_KEY);
}

export function setProfileId(id: string | null) {
  if (id) localStorage.setItem(PROFILE_KEY, id);
  else localStorage.removeItem(PROFILE_KEY);
}

function profileHeaders(extra?: Record<string, string>): Record<string, string> {
  const id = getProfileId();
  return { ...(extra ?? {}), ...(id ? { "X-Profile-Id": id } : {}) };
}

// ---- Avatar cache-busting ----
// The uploaded avatar is always served from the same URL, so after a re-upload the
// browser would keep showing the cached image unless the URL changes.

const AVATAR_VERSION_PREFIX = "cs_avatar_v_";

function avatarVersion(id: string): string {
  return localStorage.getItem(AVATAR_VERSION_PREFIX + id) ?? "0";
}

function bumpAvatarVersion(id: string) {
  localStorage.setItem(AVATAR_VERSION_PREFIX + id, String(Date.now()));
}

let cachedStreamToken: { token: string | null; expiresAt: number | null } | null = null;

async function getStreamToken(): Promise<string | null> {
  const nowSec = Date.now() / 1000;
  const stillFresh =
    cachedStreamToken && (cachedStreamToken.expiresAt == null || cachedStreamToken.expiresAt - 300 > nowSec);
  if (stillFresh) return cachedStreamToken!.token;
  cachedStreamToken = await getJson<{ token: string | null; expiresAt: number | null }>("/auth/stream-token");
  return cachedStreamToken.token;
}

export const api = {
  auth: {
    status: () =>
      getJson<{ authRequired: boolean; authenticated: boolean }>("/auth/status"),
    // dedicated fetch: here a 401 means "wrong password", not "login needed".
    login: async (password: string) => {
      const res = await fetch(`${BASE}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          retryAfter?: string;
        };
        if (body.code === "throttled" || body.code === "banned") {
          throw new LoginBlockedError(body.code, Number(body.retryAfter) || undefined);
        }
        throw new Error(body.error ?? "Sign-in failed");
      }
      return (await res.json()) as { authenticated: boolean };
    },
    logout: () => request<{ authenticated: boolean }>("/auth/logout", { method: "POST" }),
  },

  providers: () => getJson<ProviderInfo[]>("/providers"),

  home: (providerId: string, page = 1) =>
    getJson<HomeResponse>(`/providers/${providerId}/home?page=${page}`),

  search: (q: string, provider?: string) =>
    getJson<SearchResponse>(
      `/search?q=${encodeURIComponent(q)}${provider ? `&provider=${provider}` : ""}`,
    ),

  detail: (providerId: string, id: string) =>
    getJson<MediaDetail>(
      `/providers/${providerId}/detail?id=${encodeURIComponent(id)}`,
    ),

  links: (providerId: string, id: string) =>
    getJson<StreamLink[]>(
      `/providers/${providerId}/links?id=${encodeURIComponent(id)}`,
    ),

  // ---- Extension management ----
  extensions: {
    repos: () => getJson<RepositoryRef[]>("/extensions/repos"),
    addRepo: (url: string) =>
      request<RepositoryRef>("/extensions/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      }),
    removeRepo: (url: string) =>
      request<{ removed: string }>(
        `/extensions/repos?url=${encodeURIComponent(url)}`,
        { method: "DELETE" },
      ),
    catalog: () => getJson<AvailablePlugin[]>("/extensions"),
    installed: () => getJson<InstalledExtension[]>("/extensions/installed"),
    install: (internalName: string) =>
      request<InstallResult>(`/extensions/${internalName}/install`, { method: "POST" }),
    update: (internalName: string) =>
      request<InstallResult | { upToDate: boolean }>(
        `/extensions/${internalName}/update`,
        { method: "POST" },
      ),
    uninstall: (internalName: string) =>
      request<{ uninstalled: string }>(`/extensions/${internalName}`, {
        method: "DELETE",
      }),
    updateAll: () => request<UpdateAllSummary>("/extensions/update-all", { method: "POST" }),
  },

  // ---- Profiles (multi-user) ----
  profiles: {
    list: () => getJson<Profile[]>("/profiles"),
    create: (name: string, color?: string, avatar?: string) =>
      request<Profile>("/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, color, avatar }),
      }),
    update: (id: string, req: UpdateProfileRequest) =>
      request<Profile>(`/profiles/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req),
      }),
    remove: (id: string) =>
      request<{ deleted: string }>(`/profiles/${id}`, { method: "DELETE" }),
    uploadAvatar: async (id: string, file: File) => {
      const form = new FormData();
      form.append("file", file);
      const profile = await request<Profile>(`/profiles/${id}/avatar`, { method: "POST", body: form });
      bumpAvatarVersion(id);
      return profile;
    },
    deleteAvatar: async (id: string) => {
      const profile = await request<Profile>(`/profiles/${id}/avatar`, { method: "DELETE" });
      bumpAvatarVersion(id);
      return profile;
    },
    avatarUrl: (id: string) => `${BASE}/profiles/${id}/avatar?v=${avatarVersion(id)}`,
  },

  // ---- User library, per-profile via X-Profile-Id ----
  library: {
    watchlist: () =>
      request<LibraryItem[]>("/library/watchlist", { headers: profileHeaders() }),
    addWatchlist: (item: Omit<LibraryItem, "addedAt">) =>
      request<LibraryItem>("/library/watchlist", {
        method: "POST",
        headers: profileHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(item),
      }),
    removeWatchlist: (providerId: string, mediaId: string) =>
      request<{ removed: string }>(
        `/library/watchlist?providerId=${encodeURIComponent(providerId)}&mediaId=${encodeURIComponent(mediaId)}`,
        { method: "DELETE", headers: profileHeaders() },
      ),
    continueWatching: () =>
      request<HistoryEntry[]>("/library/history?continue=true", {
        headers: profileHeaders(),
      }),
    /** Media fully watched (every episode finished), most recent first. */
    completed: () =>
      request<HistoryEntry[]>("/library/history?completed=true", {
        headers: profileHeaders(),
      }),
    // 204 → no saved position: return null.
    progress: async (providerId: string, episodeId: string) => {
      const res = await fetch(
        `${BASE}/library/progress?providerId=${encodeURIComponent(providerId)}&episodeId=${encodeURIComponent(episodeId)}`,
        { headers: profileHeaders() },
      );
      if (res.status === 204) return null;
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      return (await res.json()) as HistoryEntry;
    },
    /** All progress entries of a series/movie (for the "resume SxEy" in the detail page). */
    mediaProgress: (providerId: string, mediaId: string) =>
      request<HistoryEntry[]>(
        `/library/media-progress?providerId=${encodeURIComponent(providerId)}&mediaId=${encodeURIComponent(mediaId)}`,
        { headers: profileHeaders() },
      ),
    recordProgress: (req: ProgressRequest) =>
      request<HistoryEntry>("/library/progress", {
        method: "POST",
        headers: profileHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(req),
      }),
  },

  /** Short-lived signed token so a copied stream/download link works outside the browser
   * session (VLC, curl, download managers). Null when auth is disabled. Cached in-module
   * until close to expiry, since every "copy link"/"download" click needs one. */
  streamToken: () => getStreamToken(),

  // ---- HLS→MP4 reconstruction jobs (episode "download" button on non-progressive sources) ----
  downloads: {
    // Returns the full job, not just its id: the backend may hand back an already
    // running/ready job for the same episode instead of a fresh one (see StartDownloadRequest).
    start: (req: StartDownloadRequest) =>
      request<DownloadJob>("/downloads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req),
      }),
    status: (jobId: string) => getJson<DownloadJob>(`/downloads/${jobId}`),
    cancel: (jobId: string) => request<{ canceled: string }>(`/downloads/${jobId}`, { method: "DELETE" }),
  },
};

/**
 * Streaming proxy URL: the browser cannot set Referer/User-Agent, so every stream
 * goes through /api/v1/stream, which injects the StreamLink's headers.
 */
export function streamProxyUrl(link: StreamLink): string {
  const params = new URLSearchParams({ url: link.url });
  if (Object.keys(link.headers ?? {}).length > 0) {
    params.set("headers", JSON.stringify(link.headers));
  }
  return `${BASE}/stream?${params.toString()}`;
}

/**
 * Absolute proxy URL meant to leave the browser (copy link / direct `<a download>`): unlike
 * [streamProxyUrl] it can carry a signed `token` (so it works without the session cookie,
 * e.g. pasted into VLC) and a `filename` (so a progressive download gets a sane name instead
 * of the generic "stream").
 */
export function externalStreamUrl(
  link: StreamLink,
  opts: { token?: string | null; filename?: string } = {},
): string {
  const params = new URLSearchParams({ url: link.url });
  if (Object.keys(link.headers ?? {}).length > 0) {
    params.set("headers", JSON.stringify(link.headers));
  }
  if (opts.token) params.set("token", opts.token);
  if (opts.filename) params.set("filename", opts.filename);
  return new URL(`${BASE}/stream?${params.toString()}`, window.location.origin).toString();
}

/** Absolute URL to download a finished reconstruction job's file. */
export function downloadFileUrl(jobId: string, token?: string | null): string {
  const qs = token ? `?token=${encodeURIComponent(token)}` : "";
  return new URL(`${BASE}/downloads/${jobId}/file${qs}`, window.location.origin).toString();
}

/**
 * Routes a poster/thumbnail through the backend instead of hotlinking the provider's CDN
 * directly from the browser: the backend resolves via DNS-over-HTTPS, so posters keep loading
 * even when the client's own network blocks/hijacks DNS for that domain (common for
 * streaming-site CDNs on some ISPs/mobile carriers, and easy to hit over a VPN). Same-origin,
 * so the session cookie (if auth is enabled) is sent automatically — no token needed.
 */
export function proxiedImageUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  return `${BASE}/image?url=${encodeURIComponent(url)}`;
}

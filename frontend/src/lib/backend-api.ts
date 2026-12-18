/**
 * Client for the Mericet FastAPI backend.
 * All requests use the stored access token (localStorage) for auth.
 */

/**
 * Configuration Error thrown when environment variables are missing in deployed environments.
 */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

/**
 * Detects whether the code is running in a local developer environment.
 */
export function isLocalEnvironment(): boolean {
  if (typeof window === "undefined" || !window.location) {
    return true; // Node.js / test / SSR defaults to local
  }
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host.endsWith(".local");
}

/**
 * Resolves the backend API base URL with strict environment separation:
 * - When VITE_BACKEND_URL is explicitly set: use it.
 * - When running locally: fall back to http://localhost:8000.
 * - When running in a deployed environment (e.g. Vercel Preview/Prod) without VITE_BACKEND_URL:
 *   FAIL CLOSED. Never silently route Preview traffic to the production backend.
 */
export function resolveBackendBaseUrl(): string {
  const envUrl = typeof import.meta !== "undefined" ? import.meta.env?.VITE_BACKEND_URL : undefined;
  if (envUrl && envUrl.trim() !== "") {
    return envUrl.trim();
  }
  if (isLocalEnvironment()) {
    return "http://localhost:8000";
  }
  return "";
}

export function getActiveBackendUrl(): string {
  const url = resolveBackendBaseUrl();
  if (!url) {
    throw new ConfigurationError(
      "Backend API URL (VITE_BACKEND_URL) is not configured for this preview or deployed environment. " +
      "Please configure VITE_BACKEND_URL in your Vercel Project Settings (Preview scope) to point to your dedicated staging backend."
    );
  }
  return url;
}

const API_BASE_URL = resolveBackendBaseUrl();

const ACCESS_TOKEN_KEY = "access_token";
const REFRESH_TOKEN_KEY = "refresh_token";

function getStoredToken(): string | null {
  if (typeof localStorage === "undefined") return null;
  return localStorage.getItem(ACCESS_TOKEN_KEY) || sessionStorage.getItem(ACCESS_TOKEN_KEY);
}

function getAuthHeaders(): HeadersInit {
  const token = getStoredToken();
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

// Singleton refresh promise — prevents multiple concurrent refresh attempts
let refreshingPromise: Promise<string | null> | null = null;

async function tryRefreshToken(): Promise<string | null> {
  const refreshToken = localStorage.getItem(REFRESH_TOKEN_KEY) || sessionStorage.getItem(REFRESH_TOKEN_KEY);
  if (!refreshToken) return null;
  const persist = Boolean(localStorage.getItem(ACCESS_TOKEN_KEY));
  try {
    // Route through backend — no direct Supabase call needed
    const res = await fetch(`${API_BASE_URL}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.session) return null;
    const storage = persist ? localStorage : sessionStorage;
    const otherStorage = persist ? sessionStorage : localStorage;
    otherStorage.removeItem(ACCESS_TOKEN_KEY);
    otherStorage.removeItem(REFRESH_TOKEN_KEY);
    storage.setItem(ACCESS_TOKEN_KEY, data.session.access_token);
    if (data.session.refresh_token) storage.setItem(REFRESH_TOKEN_KEY, data.session.refresh_token);
    return data.session.access_token;
  } catch {
    return null;
  }
}

/**
 * Drop-in replacement for fetch() that automatically refreshes the access
 * token on 401 and retries the original request once.
 * On a second 401 (refresh failed), clears tokens and redirects to /login.
 */
async function fetchWithAuth(url: string, options: RequestInit = {}): Promise<Response> {
  if (!API_BASE_URL && !isLocalEnvironment()) {
    throw new ConfigurationError(
      "Backend API URL (VITE_BACKEND_URL) is not configured for this preview or deployed environment. " +
      "Please configure VITE_BACKEND_URL in your Vercel Project Settings (Preview scope) to point to your dedicated staging backend."
    );
  }
  let res: Response;
  try {
    res = await fetch(url, options);
  } catch (err: unknown) {
    const isNetwork =
      err instanceof TypeError ||
      (err as Error)?.name === "TypeError" ||
      (err as Error)?.message?.toLowerCase().includes("fetch");
    if (isNetwork) {
      throw new Error(
        `Backend service unreachable at ${API_BASE_URL}. Ensure the backend API server is running on port 8000.`
      );
    }
    throw err;
  }

  if (res.status !== 401) return res;

  // Deduplicate concurrent refresh calls
  if (!refreshingPromise) {
    refreshingPromise = tryRefreshToken().finally(() => { refreshingPromise = null; });
  }
  const newToken = await refreshingPromise;

  if (!newToken) {
    localStorage.removeItem(ACCESS_TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
    sessionStorage.removeItem(ACCESS_TOKEN_KEY);
    sessionStorage.removeItem(REFRESH_TOKEN_KEY);
    // Avoid hijacking window during preview or public viewing
    if (
      typeof window !== "undefined" &&
      window.location.pathname !== "/login" &&
      window.location.pathname !== "/vault-preview" &&
      !window.location.pathname.startsWith("/profile/")
    ) {
      window.location.href = "/login";
    }
    return res;
  }

  // Retry with refreshed token
  try {
    return await fetch(url, {
      ...options,
      headers: {
        ...(options.headers || {}),
        "Content-Type": "application/json",
        Authorization: `Bearer ${newToken}`,
      },
    });
  } catch (err: unknown) {
    const isNetwork =
      err instanceof TypeError ||
      (err as Error)?.name === "TypeError" ||
      (err as Error)?.message?.toLowerCase().includes("fetch");
    if (isNetwork) {
      throw new Error(
        `Backend service unreachable at ${API_BASE_URL}. Ensure the backend API server is running on port 8000.`
      );
    }
    throw err;
  }
}

async function handleResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    if (res.status === 401) {
      throw new Error("Unauthorized: Invalid or expired session. Please sign in again.");
    }
    if (res.status === 403) {
      throw new Error("Forbidden: You do not have permission to perform this action.");
    }
    if (res.status === 404) {
      throw new Error(`Endpoint not found (404): ${res.url}`);
    }
    if (res.status >= 500) {
      const err = await res.json().catch(() => ({ detail: res.statusText }));
      const msg = typeof err.detail === "string" ? err.detail : "Internal server error.";
      throw new Error(`Backend Error (${res.status}): ${msg}`);
    }
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    // Sentinel from require_auth: the CALLER's own account is suspended (not
    // to be confused with viewing someone else's suspended profile, which
    // returns a normal human-readable message and shouldn't log anyone out).
    if (err.detail === "ACCOUNT_SUSPENDED") {
      localStorage.removeItem(ACCESS_TOKEN_KEY);
      localStorage.removeItem(REFRESH_TOKEN_KEY);
      sessionStorage.removeItem(ACCESS_TOKEN_KEY);
      sessionStorage.removeItem(REFRESH_TOKEN_KEY);
      if (window.location.pathname !== "/suspended") {
        window.location.href = "/suspended";
      }
    }
    throw new Error(typeof err.detail === "string" ? err.detail : JSON.stringify(err.detail));
  }
  const text = await res.text();
  return text ? JSON.parse(text) : ({} as T);
}

// --- Auth ---
const auth = {
  checkUsername: (username: string): Promise<{ available: boolean }> =>
    fetch(`${API_BASE_URL}/auth/check-username?username=${encodeURIComponent(username)}`)
      .then(handleResponse<{ available: boolean }>),
};

// --- Profile ---
const profile = {
  getMyProfile: () =>
    fetchWithAuth(`${API_BASE_URL}/profile/me`, { headers: getAuthHeaders() }).then(handleResponse),
  getProfile: (username: string) =>
    fetchWithAuth(`${API_BASE_URL}/profile/${encodeURIComponent(username)}`, { headers: getAuthHeaders() }).then(handleResponse),
  updateProfile: (data: Record<string, unknown>) =>
    fetchWithAuth(`${API_BASE_URL}/profile/me`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  updatePrivacy: (data: {
    email_visible?: boolean;
    phone_visible?: boolean;
    birthday_visible?: boolean;
    location_visible?: boolean;
    work_history_visible?: boolean;
    connections_visible?: boolean;
    activity_status_visible?: boolean;
  }) =>
    fetchWithAuth(`${API_BASE_URL}/profile/privacy`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  uploadAvatar: (file: File): Promise<{ avatar_url: string }> => {
    const form = new FormData();
    form.append("file", file);
    const token = localStorage.getItem("access_token");
    return fetch(`${API_BASE_URL}/profile/upload-avatar`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    }).then((r) => handleResponse(r)) as Promise<{ avatar_url: string }>;
  },
  uploadCover: (file: File): Promise<{ cover_url: string }> => {
    const form = new FormData();
    form.append("file", file);
    const token = localStorage.getItem("access_token");
    return fetch(`${API_BASE_URL}/profile/upload-cover`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    }).then((r) => handleResponse(r)) as Promise<{ cover_url: string }>;
  },
  removeAvatar: (): Promise<{ message: string }> =>
    fetchWithAuth(`${API_BASE_URL}/profile/me/avatar`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  removeCover: (): Promise<{ message: string }> =>
    fetchWithAuth(`${API_BASE_URL}/profile/me/cover`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  addWorkExperience: (data: Record<string, unknown>) =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  updateWorkExperience: (id: string, data: Record<string, unknown>) =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/${id}`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  deleteWorkExperience: (id: string) =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/${id}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  addEducation: (data: Record<string, unknown>) =>
    fetchWithAuth(`${API_BASE_URL}/profile/education`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  updateEducation: (id: string, data: Record<string, unknown>) =>
    fetchWithAuth(`${API_BASE_URL}/profile/education/${id}`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  deleteEducation: (id: string) =>
    fetchWithAuth(`${API_BASE_URL}/profile/education/${id}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  addSkill: (skillName: string) =>
    fetchWithAuth(`${API_BASE_URL}/profile/skills`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ skill: skillName }),
    }).then(handleResponse),
  deleteSkill: (skillId: string) =>
    fetchWithAuth(`${API_BASE_URL}/profile/skills/${skillId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
};

// --- Posts ---
const posts = {
  getFeed: (feedType: "for_you" | "following", limit: number, offset: number) =>
    fetchWithAuth(
      `${API_BASE_URL}/posts?feed_type=${feedType}&limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Post[]>),
  getPost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${encodeURIComponent(postId)}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<import('@/types/api').Post>),
  getUserPosts: async (username: string, limit: number, offset: number): Promise<import('@/types/api').PostsResponse> => {
    const list = await fetchWithAuth(
      `${API_BASE_URL}/posts/user/${encodeURIComponent(username)}?limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Post[]>);
    return { posts: Array.isArray(list) ? list : [] };
  },
  createPost: (data: {
    content: string;
    post_type?: string;
    visibility?: string;
    media?: Array<{ url: string; media_type: string; thumbnail_url?: string | null }>;
    poll?: {
      question: string;
      options: Array<{ option_text: string; display_order: number }>;
      ends_at?: string;
    };
    scheduled_at?: string;
    is_draft?: boolean;
  }) =>
    fetchWithAuth(`${API_BASE_URL}/posts`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  updatePost: (
    postId: string,
    data: {
      content?: string;
      visibility?: "public" | "connections";
      scheduled_at?: string | null;
      media?: Array<{ url: string; media_type: "image" | "video" | "link"; thumbnail_url?: string | null }>;
    }
  ) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${encodeURIComponent(postId)}`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  deletePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${encodeURIComponent(postId)}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  hidePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${encodeURIComponent(postId)}/hide`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  unhidePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${encodeURIComponent(postId)}/hide`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  moderatorHidePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${encodeURIComponent(postId)}/moderate/hide`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  moderatorUnhidePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${encodeURIComponent(postId)}/moderate/unhide`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  likePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${postId}/like`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  unlikePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${postId}/like`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  getLikers: (postId: string, limit = 50, offset = 0) =>
    fetchWithAuth(
      `${API_BASE_URL}/posts/${encodeURIComponent(postId)}/likes?limit=${limit}&offset=${offset}`
    ).then(handleResponse<{ likers: import('@/types/api').User[]; count: number }>),

  addComment: (postId: string, content: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${postId}/comments`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ content }),
    }).then(handleResponse),
  repost: (postId: string, comment?: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${postId}/repost`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: comment ? JSON.stringify({ comment }) : undefined,
    }).then(handleResponse),
  unrepost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${postId}/repost`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  savePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${postId}/save`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  unsavePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${postId}/save`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  getSavedPosts: async (limit: number, offset: number): Promise<import('@/types/api').Post[]> => {
    const list = await fetchWithAuth(
      `${API_BASE_URL}/posts/saved/all?limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Post[]>);
    return Array.isArray(list) ? list : [];
  },
  updateComment: (commentId: string, content: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/comments/${commentId}`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify({ content }),
    }).then(handleResponse),
  deleteComment: (commentId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/comments/${commentId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  getComments: async (postId: string, limit: number, offset: number): Promise<import('@/types/api').CommentsResponse> => {
    const raw = await fetchWithAuth(
      `${API_BASE_URL}/posts/${postId}/comments?limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse);
    if (raw && typeof raw === 'object' && 'comments' in (raw as object)) {
      const page = raw as { comments: import('@/types/api').Comment[]; total: number };
      return { comments: page.comments ?? [], total: page.total ?? 0 };
    }
    return { comments: Array.isArray(raw) ? (raw as import('@/types/api').Comment[]) : [], total: 0 };
  },
  votePoll: (postId: string, optionId: string) =>
    fetchWithAuth(`${API_BASE_URL}/posts/${postId}/poll/vote`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ option_id: optionId }),
    }).then(handleResponse),
};

// --- Connections ---
const connections = {
  getConnections: (status: string, limit: number, offset: number) =>
    fetchWithAuth(
      `${API_BASE_URL}/connections?status=${status}&limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(async (res) => {
      const data = await handleResponse<unknown[]>(res);
      const list: import('@/types/api').Connection[] = Array.isArray(data) ? (data as import('@/types/api').Connection[]) : [];
      return { connections: list };
    }) as Promise<import('@/types/api').ConnectionsResponse>,
  getConnectionStatus: (userId: string) =>
    fetchWithAuth(`${API_BASE_URL}/connections/check/by-id/${encodeURIComponent(userId)}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<{ status: string; connection_id?: string; is_requester?: boolean; can_connect?: boolean }>),
  sendRequest: (receiverId: string) =>
    fetchWithAuth(`${API_BASE_URL}/connections`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ receiver_id: receiverId }),
    }).then(handleResponse),
  respondToRequest: (connectionId: string, accept: boolean) =>
    fetchWithAuth(`${API_BASE_URL}/connections/${connectionId}`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify({ status: accept ? "accepted" : "declined" }),
    }).then(handleResponse),
  removeConnection: (connectionId: string) =>
    fetchWithAuth(`${API_BASE_URL}/connections/${connectionId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  getSuggestions: (limit: number) =>
    fetchWithAuth(`${API_BASE_URL}/connections/suggestions?limit=${limit}`, {
      headers: getAuthHeaders(),
    }).then(async (res) => {
      const data = await handleResponse<unknown>(res);
      const suggestions: import('@/types/api').User[] = Array.isArray(data) ? data : ((data as { suggestions?: import('@/types/api').User[] })?.suggestions ?? []);
      return { suggestions };
    }) as Promise<import('@/types/api').SuggestionsResponse>,
  blockUser: (otherUserId: string) =>
    fetchWithAuth(`${API_BASE_URL}/connections/block/${encodeURIComponent(otherUserId)}`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  unblockUser: (otherUserId: string) =>
    fetchWithAuth(`${API_BASE_URL}/connections/unblock/${encodeURIComponent(otherUserId)}`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  getConnectionNote: (targetUserId: string) =>
    fetchWithAuth(`${API_BASE_URL}/connections/notes/${targetUserId}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<{ note: string | null }>),
  saveConnectionNote: (targetUserId: string, note: string) =>
    fetchWithAuth(`${API_BASE_URL}/connections/notes/${targetUserId}`, {
      method: "PUT",
      headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ note }),
    }).then(handleResponse),
};

// --- Messages ---
async function getConversationWithUser(otherUserId: string): Promise<{ id: string } | null> {
  const list = await fetchWithAuth(`${API_BASE_URL}/messages/conversations`, {
    headers: getAuthHeaders(),
  }).then(handleResponse<Array<{ id: string; user?: { id?: string }; participants?: Array<{ id?: string; user_id?: string }> }>>);
  const arr = Array.isArray(list) ? list : [];
  const conv = arr.find(
    (c) =>
      c.user?.id === otherUserId ||
      c.participants?.some((p) => (p.id || p.user_id) === otherUserId)
  );
  return conv ? { id: conv.id } : null;
}

const messages = {
  getConversations: async (_limit?: number, _offset?: number) => {
    const list = await fetchWithAuth(`${API_BASE_URL}/messages/conversations`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<import('@/types/api').Conversation[]>);
    return { conversations: Array.isArray(list) ? list : [] } as import('@/types/api').ConversationsResponse;
  },
  getMessages: async (otherUserId: string, limit: number, offset: number) => {
    const conv = await getConversationWithUser(otherUserId);
    if (!conv) return { messages: [] } as import('@/types/api').MessagesResponse;
    const list = await fetchWithAuth(
      `${API_BASE_URL}/messages/conversations/${conv.id}/messages?limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Message[]>);
    return { messages: Array.isArray(list) ? list : [] } as import('@/types/api').MessagesResponse;
  },
  getMessagesByConversationId: async (conversationId: string, limit: number, offset: number) => {
    const list = await fetchWithAuth(
      `${API_BASE_URL}/messages/conversations/${conversationId}/messages?limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Message[]>);
    return { messages: Array.isArray(list) ? list : [] } as import('@/types/api').MessagesResponse;
  },
  sendMessage: (recipientId: string, content: string, conversationId?: string, metadata?: Record<string, unknown>) =>
    fetchWithAuth(`${API_BASE_URL}/messages`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ receiver_id: recipientId, content, ...(conversationId ? { conversation_id: conversationId } : {}), ...(metadata ? { metadata } : {}) }),
    }).then(handleResponse),
  editMessage: (messageId: string, content: string) =>
    fetchWithAuth(`${API_BASE_URL}/messages/messages/${messageId}`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify({ content }),
    }).then(handleResponse),
  deleteMessage: (messageId: string) =>
    fetchWithAuth(`${API_BASE_URL}/messages/messages/${messageId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  markAsRead: (messageId: string) =>
    fetchWithAuth(`${API_BASE_URL}/messages/messages/${messageId}/read`, {
      method: "PUT",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  markConversationAsRead: async (otherUserId: string) => {
    const conv = await getConversationWithUser(otherUserId);
    if (!conv) return;
    return fetchWithAuth(`${API_BASE_URL}/messages/conversations/${conv.id}/read`, {
      method: "PUT",
      headers: getAuthHeaders(),
    }).then(handleResponse);
  },
  markConversationAsReadById: (conversationId: string) =>
    fetchWithAuth(`${API_BASE_URL}/messages/conversations/${conversationId}/read`, {
      method: "PUT",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  deleteConversation: async (otherUserId: string) => {
    const conv = await getConversationWithUser(otherUserId);
    if (!conv) return;
    return fetchWithAuth(`${API_BASE_URL}/messages/conversations/${conv.id}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse);
  },
  getUnreadCount: () =>
    fetchWithAuth(`${API_BASE_URL}/messages/unread-count`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<{ count: number }>),

  toggleReaction: (messageId: string, emoji: string) =>
    fetchWithAuth(`${API_BASE_URL}/messages/messages/${messageId}/reactions`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ emoji }),
    }).then(handleResponse<{ action: "added" | "removed"; emoji: string; data?: { id: string; user_id: string; emoji: string; created_at: string } }>),

  removeReaction: (messageId: string, emoji: string) =>
    fetchWithAuth(`${API_BASE_URL}/messages/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),

  togglePin: (conversationId: string) =>
    fetchWithAuth(`${API_BASE_URL}/messages/conversations/${conversationId}/pin`, {
      method: "PATCH",
      headers: getAuthHeaders(),
    }).then(handleResponse<{ is_pinned: boolean }>),
};

// --- Notifications ---
const notifications = {
  getNotifications: async (limit: number, offset: number, unreadOnly?: boolean): Promise<import('@/types/api').NotificationsResponse> => {
    const list = await fetchWithAuth(
      `${API_BASE_URL}/notifications?limit=${limit}&offset=${offset}&unread_only=${unreadOnly ?? false}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Notification[]>);
    return { notifications: Array.isArray(list) ? list : [] };
  },
  getUnreadCount: () =>
    fetchWithAuth(`${API_BASE_URL}/notifications/unread-count`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<{ count: number }>),
  markAsRead: (notificationId: string) =>
    fetchWithAuth(`${API_BASE_URL}/notifications/${notificationId}/read`, {
      method: "PUT",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  markAllAsRead: () =>
    fetchWithAuth(`${API_BASE_URL}/notifications/read-all`, {
      method: "PUT",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  deleteNotification: (notificationId: string) =>
    fetchWithAuth(`${API_BASE_URL}/notifications/${notificationId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  muteUser: (userId: string) =>
    fetchWithAuth(`${API_BASE_URL}/notifications/mute/${userId}`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  unmuteUser: (userId: string) =>
    fetchWithAuth(`${API_BASE_URL}/notifications/mute/${userId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  getMuteStatus: (userId: string) =>
    fetchWithAuth(`${API_BASE_URL}/notifications/mute/status/${userId}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<{ is_muted: boolean }>),
};

// --- Search ---
const search = {
  searchAll: async (q: string, limit?: number): Promise<import('@/types/api').SearchResponse> => {
    const data = await fetchWithAuth(
      `${API_BASE_URL}/search/all?q=${encodeURIComponent(q)}&users_limit=${limit ?? 20}&posts_limit=${limit ?? 20}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<{ users?: { results: import('@/types/api').User[] }; posts?: { results: import('@/types/api').Post[] }; messages?: { results: import('@/types/api').MessageSearchResult[] }; saved?: { results: import('@/types/api').Post[] } }>);
    return {
      users: data.users?.results ?? [],
      posts: data.posts?.results ?? [],
      messages: data.messages?.results ?? [],
      saved: data.saved?.results ?? [],
    };
  },
  searchUsers: async (q: string, limit: number, _offset?: number): Promise<import('@/types/api').SearchResponse> => {
    const data = await fetchWithAuth(
      `${API_BASE_URL}/search/users?q=${encodeURIComponent(q)}&limit=${limit}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<{ results: import('@/types/api').User[]; count?: number }>);
    return { users: Array.isArray(data.results) ? data.results : [] };
  },
  searchPosts: async (q: string, limit: number, _offset?: number): Promise<import('@/types/api').SearchResponse> => {
    const data = await fetchWithAuth(
      `${API_BASE_URL}/search/posts?q=${encodeURIComponent(q)}&limit=${limit}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<{ results: import('@/types/api').Post[]; count?: number }>);
    return { posts: Array.isArray(data.results) ? data.results : [] };
  },
  searchMessages: async (q: string, limit: number): Promise<import('@/types/api').SearchResponse> => {
    const data = await fetchWithAuth(
      `${API_BASE_URL}/search/messages?q=${encodeURIComponent(q)}&limit=${limit}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<{ results: import('@/types/api').MessageSearchResult[]; count?: number }>);
    return { messages: Array.isArray(data.results) ? data.results : [] };
  },
  searchSaved: async (q: string, limit: number): Promise<import('@/types/api').SearchResponse> => {
    const data = await fetchWithAuth(
      `${API_BASE_URL}/search/saved?q=${encodeURIComponent(q)}&limit=${limit}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<{ results: import('@/types/api').Post[]; count?: number }>);
    return { saved: Array.isArray(data.results) ? data.results : [] };
  },
  searchSuggestions: async (q: string, limit: number) => {
    return fetchWithAuth(
      `${API_BASE_URL}/search/suggestions?q=${encodeURIComponent(q)}&limit=${limit}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<{ suggestions?: import('@/types/api').SearchSuggestion[] }>);
  },
  searchCompanies: async (q: string, limit: number): Promise<import('@/types/api').CompanySearchResult[]> => {
    const data = await fetchWithAuth(
      `${API_BASE_URL}/search/companies?q=${encodeURIComponent(q)}&limit=${limit}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<{ results?: import('@/types/api').CompanySearchResult[] }>);
    return Array.isArray(data.results) ? data.results : [];
  },
};

// --- Saves (Folders + Bookmarks) ---
const saves = {
  getFolders: () =>
    fetchWithAuth(`${API_BASE_URL}/saves/folders`, { headers: getAuthHeaders() })
      .then(handleResponse<Array<{ id: string; folder_name: string; description?: string; color: string; post_count: number; created_at: string; updated_at: string }>>),

  createFolder: (data: { folder_name: string; description?: string; color?: string }) =>
    fetchWithAuth(`${API_BASE_URL}/saves/folders`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse<{ message: string; data: { id: string; folder_name: string; color: string; post_count: number } }>),

  updateFolder: (folderId: string, data: { folder_name?: string; description?: string; color?: string }) =>
    fetchWithAuth(`${API_BASE_URL}/saves/folders/${folderId}`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),

  deleteFolder: (folderId: string) =>
    fetchWithAuth(`${API_BASE_URL}/saves/folders/${folderId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),

  saveToFolder: (postId: string, folderId?: string) =>
    fetchWithAuth(`${API_BASE_URL}/saves/posts/${postId}`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ folder_id: folderId ?? null }),
    }).then(handleResponse),

  unsavePost: (postId: string) =>
    fetchWithAuth(`${API_BASE_URL}/saves/posts/${postId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),

  getAllSaved: async (limit: number, offset: number): Promise<import('@/types/api').Post[]> => {
    const list = await fetchWithAuth(
      `${API_BASE_URL}/saves/all?limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Post[]>);
    return Array.isArray(list) ? list : [];
  },

  getUnsorted: async (limit: number, offset: number): Promise<import('@/types/api').Post[]> => {
    const list = await fetchWithAuth(
      `${API_BASE_URL}/saves/unsorted?limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Post[]>);
    return Array.isArray(list) ? list : [];
  },

  getFolderPosts: async (folderId: string, limit: number, offset: number) => {
    const data = await fetchWithAuth(
      `${API_BASE_URL}/saves/folder/${folderId}/posts?limit=${limit}&offset=${offset}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<{ folder: { id: string; folder_name: string; color: string; description?: string }; posts: import('@/types/api').Post[] }>);
    return data;
  },

  searchSaved: async (q: string, folderId?: string): Promise<import('@/types/api').Post[]> => {
    const params = new URLSearchParams({ q });
    if (folderId) params.append("folder_id", folderId);
    const list = await fetchWithAuth(
      `${API_BASE_URL}/saves/search?${params.toString()}`,
      { headers: getAuthHeaders() }
    ).then(handleResponse<import('@/types/api').Post[]>);
    return Array.isArray(list) ? list : [];
  },

  togglePublic: (folderId: string, isPublic: boolean) =>
    fetchWithAuth(`${API_BASE_URL}/saves/folders/${folderId}/public`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify({ is_public: isPublic }),
    }).then(handleResponse),

  getPublicFolder: (shareToken: string) =>
    fetchWithAuth(`${API_BASE_URL}/saves/public/${shareToken}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse),

  followFolder: (folderId: string) =>
    fetchWithAuth(`${API_BASE_URL}/saves/folders/${folderId}/follow`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),

  unfollowFolder: (folderId: string) =>
    fetchWithAuth(`${API_BASE_URL}/saves/folders/${folderId}/follow`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),

  getFollowing: async () => {
    const list = await fetchWithAuth(`${API_BASE_URL}/saves/following`, {
      headers: getAuthHeaders(),
    }).then(handleResponse);
    return Array.isArray(list) ? list : [];
  },
};

// --- Follows ---
const follows = {
  follow: (userId: string) =>
    fetchWithAuth(`${API_BASE_URL}/follows/${userId}`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  unfollow: (userId: string) =>
    fetchWithAuth(`${API_BASE_URL}/follows/${userId}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse),
  status: (userId: string) =>
    fetchWithAuth(`${API_BASE_URL}/follows/status/${userId}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<{ is_following: boolean }>),
  listFollowers: (limit = 50, offset = 0) =>
    fetchWithAuth(`${API_BASE_URL}/follows/followers?limit=${limit}&offset=${offset}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<import('@/types/api').User[]>),
  listFollowing: (limit = 50, offset = 0) =>
    fetchWithAuth(`${API_BASE_URL}/follows/following?limit=${limit}&offset=${offset}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<import('@/types/api').User[]>),
};

// --- Reports ---
const reports = {
  moderatorStatus: () =>
    fetchWithAuth(`${API_BASE_URL}/reports/moderator/status`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<{ can_moderate: boolean }>),
  createReport: (data: {
    target_type: "post" | "user";
    target_id: string;
    reason: string;
    details?: string;
  }) =>
    fetchWithAuth(`${API_BASE_URL}/reports`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse),
  getMyReports: (limit = 50, offset = 0) =>
    fetchWithAuth(`${API_BASE_URL}/reports/mine?limit=${limit}&offset=${offset}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse),
  getQueue: (status: "pending" | "reviewed" | "resolved" | "dismissed" = "pending", limit = 50, offset = 0) =>
    fetchWithAuth(`${API_BASE_URL}/reports/queue?status=${status}&limit=${limit}&offset=${offset}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse),
  updateStatus: (reportId: string, status: "pending" | "reviewed" | "resolved" | "dismissed") =>
    fetchWithAuth(`${API_BASE_URL}/reports/${encodeURIComponent(reportId)}`, {
      method: "PATCH",
      headers: getAuthHeaders(),
      body: JSON.stringify({ status }),
    }).then(handleResponse),
};

// --- Reviews ---
export interface ReviewAuthor {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
  avatar_url?: string | null;
  headline?: string | null;
}
export interface Review {
  id: string;
  user_id: string;
  rating: number;
  content: string;
  status: "pending" | "approved" | "rejected";
  is_featured: boolean;
  created_at: string;
  updated_at: string;
  user?: ReviewAuthor | null;
}

const reviews = {
  submit: (rating: number, content: string) =>
    fetchWithAuth(`${API_BASE_URL}/reviews`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ rating, content }),
    }).then(handleResponse<Review>),
  getMine: () =>
    fetchWithAuth(`${API_BASE_URL}/reviews/mine`, {
      headers: getAuthHeaders(),
    }).then((res) => (res.status === 404 ? null : handleResponse<Review>(res))),
  getPublic: (limit = 12) =>
    fetch(`${API_BASE_URL}/reviews/public?limit=${limit}`).then(handleResponse<Review[]>),
  getQueue: (status: "pending" | "approved" | "rejected" = "pending", limit = 50, offset = 0) =>
    fetchWithAuth(`${API_BASE_URL}/reviews/queue?status=${status}&limit=${limit}&offset=${offset}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<Review[]>),
  updateStatus: (reviewId: string, data: { status?: "approved" | "rejected"; is_featured?: boolean }) =>
    fetchWithAuth(`${API_BASE_URL}/reviews/${encodeURIComponent(reviewId)}`, {
      method: "PATCH",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse<Review>),
};

// --- Admin (role management) ---
export interface AdminUser {
  id: string;
  username?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  avatar_url?: string | null;
  headline?: string | null;
  role?: "user" | "moderator" | "admin";
  suspended_at?: string | null;
  suspended_reason?: string | null;
}

const admin = {
  getStatus: () =>
    fetchWithAuth(`${API_BASE_URL}/admin/status`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<{ is_admin: boolean }>),
  getModerators: () =>
    fetchWithAuth(`${API_BASE_URL}/admin/moderators`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<AdminUser[]>),
  updateRole: (userId: string, role: "user" | "moderator" | "admin") =>
    fetchWithAuth(`${API_BASE_URL}/admin/users/${encodeURIComponent(userId)}/role`, {
      method: "PATCH",
      headers: getAuthHeaders(),
      body: JSON.stringify({ role }),
    }).then(handleResponse<AdminUser>),
  getSuspended: () =>
    fetchWithAuth(`${API_BASE_URL}/admin/suspended`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<AdminUser[]>),
  suspendUser: (userId: string, reason?: string) =>
    fetchWithAuth(`${API_BASE_URL}/admin/users/${encodeURIComponent(userId)}/suspend`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ reason }),
    }).then(handleResponse<AdminUser>),
  unsuspendUser: (userId: string) =>
    fetchWithAuth(`${API_BASE_URL}/admin/users/${encodeURIComponent(userId)}/unsuspend`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse<AdminUser>),
};

const media = {
  upload: async (file: File): Promise<{ url: string }> => {
    const formData = new FormData();
    formData.append("file", file);
    const token = typeof localStorage !== "undefined" ? localStorage.getItem(ACCESS_TOKEN_KEY) : null;
    const res = await fetchWithAuth(`${API_BASE_URL}/media/upload`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: formData,
    });
    return handleResponse<{ url: string }>(res);
  },
};


const vault = {
  getMyItems: (category?: string, limit: number = 100, offset: number = 0): Promise<VaultItem[]> =>
    fetchWithAuth(`${API_BASE_URL}/vault?limit=${limit}&offset=${offset}${category ? `&category=${encodeURIComponent(category)}` : ""}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<VaultItem[]>),
  getUserItems: (userId: string, category?: string, limit: number = 100, offset: number = 0): Promise<VaultItem[]> =>
    fetchWithAuth(`${API_BASE_URL}/vault/user/${encodeURIComponent(userId)}?limit=${limit}&offset=${offset}${category ? `&category=${encodeURIComponent(category)}` : ""}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<VaultItem[]>),
  getItem: (itemId: string): Promise<VaultItem> =>
    fetchWithAuth(`${API_BASE_URL}/vault/${encodeURIComponent(itemId)}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<VaultItem>),
  createItem: (data: Partial<VaultItem>): Promise<VaultItem> =>
    fetchWithAuth(`${API_BASE_URL}/vault`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse<VaultItem>),
  updateItem: (itemId: string, data: Partial<VaultItem>): Promise<VaultItem> =>
    fetchWithAuth(`${API_BASE_URL}/vault/${encodeURIComponent(itemId)}`, {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse<VaultItem>),
  deleteItem: (itemId: string): Promise<{ message: string; id: string }> =>
    fetchWithAuth(`${API_BASE_URL}/vault/${encodeURIComponent(itemId)}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse<{ message: string; id: string }>),
  verifyItem: (itemId: string, payload: { proof_type: string; evidence: Record<string, unknown> }): Promise<VerificationResponse> =>
    fetchWithAuth(`${API_BASE_URL}/vault/${encodeURIComponent(itemId)}/verify`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(payload),
    }).then(handleResponse<VerificationResponse>),
  getConnectedTools: (): Promise<ConnectedTool[]> =>
    fetchWithAuth(`${API_BASE_URL}/vault/tools/list`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<ConnectedTool[]>),
  connectTool: (provider: string, handle: string): Promise<ConnectedTool> =>
    fetchWithAuth(`${API_BASE_URL}/vault/tools`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ provider, handle }),
    }).then(handleResponse<ConnectedTool>),
  disconnectTool: (toolId: string): Promise<{ message: string; id: string }> =>
    fetchWithAuth(`${API_BASE_URL}/vault/tools/${encodeURIComponent(toolId)}`, {
      method: "DELETE",
      headers: getAuthHeaders(),
    }).then(handleResponse<{ message: string; id: string }>),
  syncLivingGraph: (): Promise<{ message: string; result: { synced_tools: number; highlights_created: number; errors: string[] } }> =>
    fetchWithAuth(`${API_BASE_URL}/vault/living-graph/sync`, {
      method: "POST",
      headers: getAuthHeaders(),
    }).then(handleResponse<{ message: string; result: { synced_tools: number; highlights_created: number; errors: string[] } }>),
};

const workVerification = {
  searchCoworkers: (company: string): Promise<import('@/types/api').CoworkerProfile[]> =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/coworkers/search?company=${encodeURIComponent(company)}`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<import('@/types/api').CoworkerProfile[]>),

  verifyAuto: (experienceId: string, data: { evidence_text: string; document_hash?: string }): Promise<import('@/types/api').WorkExperience> =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/${encodeURIComponent(experienceId)}/verify/auto`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse<import('@/types/api').WorkExperience>),

  requestAdmin: (experienceId: string, data: { admin_identifier: string }): Promise<{ message: string; request_id: string; status: string }> =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/${encodeURIComponent(experienceId)}/verify/admin`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse<{ message: string; request_id: string; status: string }>),

  requestP2P: (experienceId: string, peer_ids: string[]): Promise<{ message: string; request_id: string; status: string; approvals_required: number; approvals_received: number }> =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/${encodeURIComponent(experienceId)}/verify/p2p`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ peer_ids }),
    }).then(handleResponse<{ message: string; request_id: string; status: string; approvals_required: number; approvals_received: number }>),

  respondP2P: (data: { request_id: string; key_image: string; signature: Record<string, unknown> }): Promise<{ message: string; approvals_received: number; approvals_required: number; status: string; is_verified: boolean }> =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/p2p/respond`, {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify(data),
    }).then(handleResponse<{ message: string; approvals_received: number; approvals_required: number; status: string; is_verified: boolean }>),

  getVerificationStatus: (experienceId: string): Promise<import('@/types/api').WorkVerificationStatusInfo> =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/${encodeURIComponent(experienceId)}/verification-status`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<import('@/types/api').WorkVerificationStatusInfo>),

  getPendingApprovals: (): Promise<Record<string, unknown>[]> =>
    fetchWithAuth(`${API_BASE_URL}/profile/work-experience/pending-approvals`, {
      headers: getAuthHeaders(),
    }).then(handleResponse<Record<string, unknown>[]>),
};

export const backendApi = {
  auth,
  profile,
  posts,
  connections,
  messages,
  notifications,
  search,
  saves,
  follows,
  reports,
  reviews,
  admin,
  media,
  vault,
  workVerification,
};

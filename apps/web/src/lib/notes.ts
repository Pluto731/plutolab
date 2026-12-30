import { API_URL } from "@/lib/api";
import { getAccessToken } from "@/lib/auth";

export interface NoteSummary {
  id: string;
  title: string;
  excerpt: string;
  tags: string[];
  created_at: string;
  updated_at: string;
}

export interface NotePublic {
  id: string;
  title: string;
  content: string;
  tags: string[];
  created_at: string;
  updated_at: string;
}

export interface TagWithCount {
  name: string;
  count: number;
}

function authHeaders(): Record<string, string> {
  const token = getAccessToken();
  const base: Record<string, string> = { "Content-Type": "application/json" };
  if (token) base.Authorization = `Bearer ${token}`;
  return base;
}

function detailMessage(data: unknown, fallback: string): string {
  const detail = (data as { detail?: unknown } | null)?.detail;
  return typeof detail === "string" ? detail : fallback;
}

export async function listNotes(tag?: string): Promise<NoteSummary[]> {
  const qs = tag ? `?tag=${encodeURIComponent(tag)}` : "";
  const res = await fetch(`${API_URL}/api/v1/notes${qs}`, { headers: authHeaders() });
  if (!res.ok) throw new Error(`notes ${res.status}`);
  return res.json() as Promise<NoteSummary[]>;
}

export async function listTags(): Promise<TagWithCount[]> {
  const res = await fetch(`${API_URL}/api/v1/notes/tags`, { headers: authHeaders() });
  if (!res.ok) throw new Error(`tags ${res.status}`);
  return res.json() as Promise<TagWithCount[]>;
}

/** B.3: 跨笔记全文搜索 (ILIKE title + content). q 为空时不要调此接口. */
export async function searchNotes(q: string): Promise<NoteSummary[]> {
  const res = await fetch(
    `${API_URL}/api/v1/notes/search?q=${encodeURIComponent(q)}`,
    { headers: authHeaders() },
  );
  if (!res.ok) throw new Error(`search ${res.status}`);
  return res.json() as Promise<NoteSummary[]>;
}

export async function getNote(id: string): Promise<NotePublic> {
  const res = await fetch(`${API_URL}/api/v1/notes/${id}`, { headers: authHeaders() });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(detailMessage(data, "加载失败"));
  return data as NotePublic;
}

export function normalizeNoteTitle(title: string): string {
  return title.trim() || "无标题笔记";
}

export function hasNoteChanges(
  note: Pick<NotePublic, "title" | "content">,
  title: string,
  content: string,
): boolean {
  return (
    content !== note.content || (title !== note.title && normalizeNoteTitle(title) !== note.title)
  );
}

export async function createNote(
  body: { title: string; content?: string },
  signal?: AbortSignal,
): Promise<NotePublic> {
  const res = await fetch(`${API_URL}/api/v1/notes`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
    signal,
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(detailMessage(data, "创建失败"));
  if (
    !data ||
    typeof data !== "object" ||
    !("id" in data) ||
    typeof data.id !== "string" ||
    !data.id.trim()
  ) {
    throw new Error("未能确认创建结果，请先检查笔记列表。");
  }
  return data as NotePublic;
}

export async function updateNote(
  id: string,
  body: { title?: string; content?: string },
): Promise<NotePublic> {
  const res = await fetch(`${API_URL}/api/v1/notes/${id}`, {
    method: "PATCH",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(detailMessage(data, "保存失败"));
  return data as NotePublic;
}

/** 兜底"载入示例笔记" — 注册时后端已自动建一条, 此处给"删了想再要"用.
 *  模板内容由后端 `core/sample_note.py` 维护 (source of truth).
 */
export async function createSampleNote(): Promise<NotePublic> {
  const res = await fetch(`${API_URL}/api/v1/notes/sample`, {
    method: "POST",
    headers: authHeaders(),
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(detailMessage(data, "载入示例失败"));
  return data as NotePublic;
}

export async function deleteNote(id: string): Promise<void> {
  const res = await fetch(`${API_URL}/api/v1/notes/${id}`, {
    method: "DELETE",
    headers: authHeaders(),
  });
  if (!res.ok && res.status !== 204) {
    const data: unknown = await res.json().catch(() => null);
    throw new Error(detailMessage(data, "删除失败"));
  }
}

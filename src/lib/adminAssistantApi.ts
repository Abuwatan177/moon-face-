import { supabase } from './supabase';
import { getBackendBaseUrl, invalidateAssistantStoreCaches } from './api';

export type AssistantPendingAction = {
  id: string;
  type: string;
  preview: {
    title?: string;
    product?: Record<string, unknown>;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    key?: string;
    value?: unknown;
    action?: string;
    target?: string;
    changed_at?: string;
  };
  expires_at: string;
};

export type AssistantReply = {
  reply: string;
  pending_actions: AssistantPendingAction[];
  pending_action?: AssistantPendingAction;
  images?: { url: string; label: string }[];
};

async function request<T>(path: string, body: unknown) {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const token = data.session?.access_token;
  if (!token) throw new Error('انتهت جلسة الدخول. سجّل الدخول مجدداً.');
  let response: Response;
  try {
    response = await fetch(`${getBackendBaseUrl()}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
  } catch {
    throw new Error('تعذر الاتصال بالخادم. تحقق من الإنترنت وحاول مجدداً.');
  }
  const result = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) {
    if (response.status === 504) {
      throw new Error('تعذّر إنهاء الدفعة الحالية. لم تُطبّق تغييراتها؛ أعد المحاولة أو قسّم الطلب.');
    }
    throw new Error(result.error || `تعذر تنفيذ الطلب (HTTP ${response.status}).`);
  }
  return result;
}

export function sendAssistantMessage(
  message: string,
  attachedUrls: string[],
  history: { role: 'user' | 'model'; text: string; images?: { mimeType: string; data: string }[] }[] = [],
  batchId?: string,
  attachedImages: { mimeType: string; data: string }[] = [],
) {
  return request<AssistantReply>('/api/admin/assistant/chat', { message, attachedUrls, history, batchId, attachedImages }).then((result) => ({
    ...result,
    pending_actions: result.pending_actions || (result.pending_action ? [result.pending_action] : []),
  }));
}

export function confirmAssistantAction(id: string) {
  return request<{ ok: boolean; preview: AssistantPendingAction['preview'] }>('/api/admin/assistant/confirm', { id }).then((result) => {
    invalidateAssistantStoreCaches();
    window.dispatchEvent(new Event('moon-face:assistant-change-confirmed'));
    return result;
  });
}

export function confirmAssistantActions(ids: string[]) {
  return request<{ ok: boolean; confirmed_count: number }>('/api/admin/assistant/confirm', { ids }).then((result) => {
    invalidateAssistantStoreCaches();
    window.dispatchEvent(new Event('moon-face:assistant-change-confirmed'));
    return result;
  });
}

export function cancelAssistantAction(id: string) {
  return request<{ ok: boolean }>('/api/admin/assistant/cancel', { id });
}

export function requestUndoPreview() {
  return request<{ pending_action?: AssistantPendingAction; message?: string }>('/api/admin/assistant/undo', {});
}

export async function transcribeArabicAudio(blob: Blob) {
  if (!blob.size) throw new Error('لم يتم التقاط صوت. سجّل عبارة قصيرة ثم أعد المحاولة.');
  if (blob.size > 10 * 1024 * 1024) throw new Error('التسجيل طويل أو حجمه كبير. سجّل مقطعاً أقصر.');
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const token = data.session?.access_token;
  if (!token) throw new Error('انتهت جلسة الدخول. سجّل الدخول مجدداً.');
  let response: Response;
  try {
    response = await fetch(`${getBackendBaseUrl()}/api/admin/assistant/transcribe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': blob.type || 'audio/webm' },
      body: blob,
      cache: 'no-store',
    });
  } catch {
    throw new Error('تعذر الاتصال بخدمة تحويل الصوت. تحقق من الإنترنت وحاول مجدداً.');
  }
  const result = await response.json().catch(() => ({})) as { text?: string; error?: string };
  if (!response.ok || !result.text) throw new Error(result.error || 'تعذر تحويل الصوت إلى نص.');
  return result.text;
}

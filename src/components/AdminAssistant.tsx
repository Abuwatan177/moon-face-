import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Check, ChevronDown, LoaderCircle, Mic, Paperclip, Plus, Send, Undo2, X } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { isImageFile, optimizeImageForUpload } from '../utils/optimizeImage';
import { saveUploadedMedia } from '../lib/api';
import {
  cancelAssistantAction,
  confirmAssistantAction,
  confirmAssistantActions,
  requestUndoPreview,
  sendAssistantMessage,
  type AssistantPendingAction,
} from '../lib/adminAssistantApi';
import { useArabicSpeechRecognition } from '../hooks/useArabicSpeechRecognition';

type Attachment = { id: string; url?: string; name: string; progress: number; error?: string; preview?: string; file?: File };
type PendingCard = { action: AssistantPendingAction; status: 'pending' | 'confirmed' | 'cancelled'; busy: boolean };
type ChatMessage = { id: string; role: 'owner' | 'assistant'; text: string; attachments?: Attachment[]; actions?: PendingCard[] };
type AssistantRequestChunk = { message: string; urls: string[] };

function isVideoFile(file: File) {
  return file.type.startsWith('video/') || /\.(?:mp4|webm|mov|ogv|m4v|mpeg|3gp|3g2)$/i.test(file.name);
}

function videoMimeType(file: File) {
  if (file.type.startsWith('video/')) return file.type;
  const extension = file.name.split('.').pop()?.toLowerCase();
  return ({
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    ogv: 'video/ogg',
    m4v: 'video/x-m4v',
    mpeg: 'video/mpeg',
    '3gp': 'video/3gpp',
    '3g2': 'video/3gpp2',
  } as Record<string, string>)[extension || ''] || '';
}

function parseExternalLinks(value: string) {
  const candidates = value.match(/https?:\/\/[^\s,،;؛]+/giu) || [];
  if (!candidates.length) throw new Error('ألصق رابطاً كاملاً يبدأ بـ http:// أو https://.');
  if (candidates.length > 20) throw new Error('أضف 20 رابطاً أو أقل في كل مرة.');
  return [...new Set(candidates.map((candidate) => {
    let raw = candidate.replace(/[.!?؟،؛,]+$/u, '');
    if (raw.endsWith(')') && (raw.match(/\(/g) || []).length < (raw.match(/\)/g) || []).length) raw = raw.slice(0, -1);
    if (raw.endsWith(']') && (raw.match(/\[/g) || []).length < (raw.match(/\]/g) || []).length) raw = raw.slice(0, -1);
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`الرابط غير صالح: ${raw}`);
    }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
      throw new Error('استخدم روابط HTTP أو HTTPS صالحة دون بيانات دخول.');
    }
    if (url.href.length > 2048) throw new Error('أحد الروابط أطول من الحد المسموح.');
    return url.href;
  }))];
}

function splitAssistantRequest(message: string, urls: string[]): AssistantRequestChunk[] {
  const lines = message.split(/\r?\n/);
  const prefix: string[] = [];
  const blocks: string[][] = [];
  let currentBlock: string[] = [];
  let foundList = false;
  for (const line of lines) {
    if (/^\s*(?:[-*•]|\d{1,3}[.)、-])\s+/.test(line)) {
      if (currentBlock.length) blocks.push(currentBlock);
      currentBlock = [line];
      foundList = true;
    } else if (foundList) currentBlock.push(line);
    else prefix.push(line);
  }
  if (currentBlock.length) blocks.push(currentBlock);

  const urlGroups = Array.from({ length: Math.ceil(urls.length / 3) }, (_, index) => urls.slice(index * 3, index * 3 + 3));
  const hasItemList = blocks.length > 1;
  if (!hasItemList && urlGroups.length <= 1) return [{ message, urls }];

  const itemsPerChunk = hasItemList
    ? Math.max(1, Math.min(3, Math.ceil(blocks.length / Math.max(1, urlGroups.length))))
    : 0;
  const itemGroups = hasItemList
    ? Array.from({ length: Math.ceil(blocks.length / itemsPerChunk) }, (_, index) => blocks.slice(index * itemsPerChunk, index * itemsPerChunk + itemsPerChunk))
    : [];
  const count = Math.max(itemGroups.length, urlGroups.length);
  return Array.from({ length: count }, (_, index) => {
    let chunkMessage = message;
    if (itemGroups.length) {
      const selectedItems = itemGroups[Math.min(index, itemGroups.length - 1)];
      chunkMessage = [...prefix, ...selectedItems.flat()].join('\n').trim();
      if (index >= itemGroups.length) {
        chunkMessage += '\n\nهذه الدفعة تكمل الروابط المرفقة بالطلب؛ لا تكرر أي تغييرات سبق تجهيزها.';
      }
    } else if (index > 0) {
      chunkMessage += '\n\nعالج روابط هذه الدفعة فقط، ولا تكرر أي تغييرات أخرى سبق تجهيزها.';
    }
    return { message: chunkMessage, urls: urlGroups[index] || [] };
  });
}

function ProductSummary({ product }: { product: Record<string, unknown> }) {
  if (!Object.keys(product).length) return <p className="text-xs text-[#74705f]">غير موجود قبل هذا التغيير</p>;
  const title = String(product.nameAr || product.name || 'منتج');
  const image = typeof product.image === 'string' ? product.image : '';
  return (
    <div className="flex items-center gap-3">
      {image && <img src={image} alt="" className="size-14 rounded-lg border border-[#e1ddd2] object-cover" />}
      <div className="min-w-0">
        <p className="truncate font-bold">{title}</p>
        <p className="text-xs text-[#74705f]">{product.category ? `التصنيف: ${String(product.category)}` : ''}{product.price !== undefined ? ` · ₪${String(product.price)}` : ''}</p>
        {product.stock !== undefined && <p className="text-xs text-[#74705f]">المخزون: {String(product.stock)}</p>}
      </div>
    </div>
  );
}

function ActionPreview({ card, onConfirm, onCancel, controls = true }: { card: PendingCard; onConfirm: () => void; onCancel: () => void; controls?: boolean }) {
  const { action, status, busy } = card;
  const preview = action.preview;
  const heroMedia = Array.isArray(preview.after?.media) ? preview.after.media[0] as { type?: string; url?: string } : undefined;
  return (
    <section className="mt-3 rounded-xl border border-[#c7c5ad] bg-[#fbfaf6] p-3 text-sm" aria-label="معاينة إجراء">
      <div className="flex items-start justify-between gap-2">
        <h4 className="font-bold text-[#3B2A22]">{preview.title || 'معاينة تغيير'}</h4>
        {status !== 'pending' && <span className="shrink-0 text-xs text-[#68704b]">{status === 'confirmed' ? 'تم التأكيد' : 'تم الإلغاء'}</span>}
      </div>
      {preview.product && <div className="mt-2"><ProductSummary product={preview.product} /></div>}
      {heroMedia?.url && (
        <div className="mt-2 overflow-hidden rounded-lg bg-[#e8e7da]">
          {heroMedia.type === 'video'
            ? <video src={heroMedia.url} controls className="max-h-36 w-full object-contain" />
            : <img src={heroMedia.url} alt="معاينة البانر" className="max-h-36 w-full object-contain" />}
        </div>
      )}
      {preview.before && preview.after && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          {[['قبل', preview.before], ['بعد', preview.after]].map(([label, state]) => (
            <div key={label as string} className="rounded-lg bg-white p-2">
              <p className="mb-1 text-[11px] text-[#74705f]">{label as string}</p>
              <ProductSummary product={state as Record<string, unknown>} />
            </div>
          ))}
        </div>
      )}
      {preview.before && preview.after && !preview.before.id && (
        <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
          <pre className="overflow-auto rounded-lg bg-white p-2 text-right" dir="rtl">{JSON.stringify(preview.before, null, 2)}</pre>
          <pre className="overflow-auto rounded-lg bg-white p-2 text-right" dir="rtl">{JSON.stringify(preview.after, null, 2)}</pre>
        </div>
      )}
      {preview.key && <p className="mt-2 text-xs text-[#74705f]">الإعداد: {preview.key}</p>}
      {preview.value !== undefined && !preview.before && <pre className="mt-2 overflow-auto rounded-lg bg-white p-2 text-xs">{JSON.stringify(preview.value, null, 2)}</pre>}
      {preview.target && <p className="mt-2 text-xs text-[#74705f]">التغيير: {preview.action} · {preview.target}</p>}
      {status === 'pending' && controls && (
        <div className="mt-3 flex gap-2">
          <button type="button" disabled={busy} onClick={onConfirm} className="inline-flex min-h-11 items-center gap-1 rounded-lg bg-[#563C2E] px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
            {busy ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />} تأكيد
          </button>
          <button type="button" disabled={busy} onClick={onCancel} className="min-h-11 rounded-lg border border-[#c7c5ad] px-4 py-2 text-xs font-bold disabled:opacity-50">إلغاء</button>
        </div>
      )}
    </section>
  );
}

export default function AdminAssistant() {
  const { user, profile } = useAuth();
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([
    { id: 'welcome', role: 'assistant', text: 'مرحباً! أستطيع مساعدتك في قراءة بيانات المتجر وتجهيز تغييرات لمراجعتها قبل تطبيقها.' },
  ]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [linkDraft, setLinkDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [error, setError] = useState('');
  const [viewportMetrics, setViewportMetrics] = useState({ height: 0, keyboardInset: 0 });
  const fileInput = useRef<HTMLInputElement>(null);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const assistantBottom = open
    ? `calc(${viewportMetrics.keyboardInset}px + env(safe-area-inset-bottom) + 0.75rem)`
    : 'calc(env(safe-area-inset-bottom) + 1.25rem)';
  const assistantHeight = viewportMetrics.height
    ? `min(680px, calc(${viewportMetrics.height}px - env(safe-area-inset-top) - env(safe-area-inset-bottom) - 1.5rem))`
    : 'min(680px, calc(100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom) - 1.5rem))';
  const speech = useArabicSpeechRecognition((transcript) => {
    setMessage((current) => `${current}${current.trim() ? ' ' : ''}${transcript}`);
  });
  useEffect(() => () => {
    attachmentsRef.current.forEach((item) => { if (item.preview) URL.revokeObjectURL(item.preview); });
  }, []);
  useEffect(() => {
    const viewport = window.visualViewport;
    const updateViewport = () => {
      const height = viewport?.height || window.innerHeight;
      const offsetTop = viewport?.offsetTop || 0;
      const layoutHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
      setViewportMetrics({ height, keyboardInset: Math.max(0, layoutHeight - height - offsetTop) });
    };
    updateViewport();
    viewport?.addEventListener('resize', updateViewport);
    viewport?.addEventListener('scroll', updateViewport);
    window.addEventListener('resize', updateViewport);
    return () => {
      viewport?.removeEventListener('resize', updateViewport);
      viewport?.removeEventListener('scroll', updateViewport);
      window.removeEventListener('resize', updateViewport);
    };
  }, []);

  if (!user || !profile?.is_store_owner) return null;

  const addActionCards = (actions: AssistantPendingAction[]) => actions.map((action) => ({ action, status: 'pending' as const, busy: false }));

  const uploadAttachment = async (id: string, file: File) => {
    setAttachments((current) => current.map((item) => item.id === id
      ? { ...item, url: undefined, error: undefined, progress: 0 }
      : item));
    try {
      if (!isImageFile(file) && !isVideoFile(file)) throw new Error('اختر صورة أو فيديو بصيغة مدعومة.');
      if (file.size > 100 * 1024 * 1024) throw new Error('حجم الملف يتجاوز 100MB. اختر ملفاً أصغر.');
      const uploadBlob = isImageFile(file)
        ? await optimizeImageForUpload(file)
        : new Blob([file], { type: videoMimeType(file) || file.type });
      const url = await saveUploadedMedia(uploadBlob, file.name, false, (progress) => {
        setAttachments((current) => current.map((item) => item.id === id ? { ...item, progress } : item));
      });
      const parsedUrl = new URL(url);
      if (parsedUrl.protocol !== 'https:') throw new Error('تعذر الحصول على رابط تخزين HTTPS دائم لهذا الملف.');
      setAttachments((current) => current.map((item) => item.id === id
        ? { ...item, url: parsedUrl.href, error: undefined, progress: 100 }
        : item));
      setError('');
    } catch (cause) {
      const causeMessage = cause instanceof Error ? cause.message : '';
      const uploadError = /[\u0600-\u06ff]/u.test(causeMessage)
        ? causeMessage
        : `تعذر رفع ${file.name}. تحقق من صيغة الملف والاتصال ثم أعد المحاولة.`;
      setAttachments((current) => current.map((item) => item.id === id
        ? { ...item, url: undefined, error: uploadError }
        : item));
      setError(uploadError);
    }
  };

  const addFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files || []);
    event.target.value = '';
    const files = selected.map((file) => ({
      file,
      id: crypto.randomUUID(),
      preview: isImageFile(file) ? URL.createObjectURL(file) : undefined,
    }));
    setAttachments((current) => [...current, ...files.map(({ file, id, preview }) => ({ id, name: file.name, progress: 0, preview, file }))]);
    const queue = [...files];
    const uploadNext = async () => {
      while (queue.length) {
        const entry = queue.shift();
        if (!entry) return;
        await uploadAttachment(entry.id, entry.file);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, () => uploadNext()));
  };

  const addLink = () => {
    try {
      const urls = parseExternalLinks(linkDraft);
      setAttachments((current) => {
        const existingUrls = new Set(current.map((item) => item.url).filter((url): url is string => Boolean(url)));
        return [
          ...current,
          ...urls.filter((url) => !existingUrls.has(url)).map((url) => ({
            id: crypto.randomUUID(),
            name: new URL(url).hostname,
            url,
            progress: 100,
          })),
        ];
      });
      setLinkDraft('');
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'الرابط غير صالح.');
    }
  };

  const removeAttachment = (id: string) => {
    setAttachments((current) => {
      const attachment = current.find((item) => item.id === id);
      if (attachment?.preview) URL.revokeObjectURL(attachment.preview);
      return current.filter((item) => item.id !== id);
    });
  };

  const send = async () => {
    const readyAttachments = attachments.filter((item) => item.url && !item.error);
    if (!message.trim() && !readyAttachments.length) return;
    if (attachments.some((item) => !item.url && !item.error)) {
      setError('انتظر اكتمال رفع الملفات قبل الإرسال.');
      return;
    }
    if (attachments.some((item) => item.error)) {
      setError('أعد رفع المرفقات الفاشلة أو أزلها قبل الإرسال.');
      return;
    }
    const text = message.trim().length ? message : 'يرجى مراجعة الوسائط المرفقة.';
    const history = messages
      .filter((item) => item.id !== 'welcome')
      .slice(-4)
      .map((item) => ({ role: item.role === 'owner' ? 'user' as const : 'model' as const, text: item.text }));
    const urls = readyAttachments.map((item) => item.url!);
    const chunks = splitAssistantRequest(text, urls);
    const batchId = chunks.length > 1 ? crypto.randomUUID() : undefined;
    const collectedActions: AssistantPendingAction[] = [];
    const collectedReplies: string[] = [];
    setBusy(true);
    setProgressText(chunks.length > 1 ? `جاري تجهيز الدفعة 1 من ${chunks.length}...` : 'جاري تجهيز الرد...');
    setError('');
    setMessages((current) => [...current, {
      id: crypto.randomUUID(), role: 'owner', text,
      attachments: readyAttachments.map(({ id, name, url }) => ({ id, name, url, progress: 100 })),
    }]);
    setMessage('');
    attachments.forEach((item) => { if (item.preview) URL.revokeObjectURL(item.preview); });
    setAttachments([]);
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        setProgressText(chunks.length > 1
          ? `جاري تجهيز الدفعة ${index + 1} من ${chunks.length}...`
          : 'جاري تجهيز الرد...');
        const result = await sendAssistantMessage(chunks[index].message, chunks[index].urls, history, batchId);
        collectedActions.push(...result.pending_actions);
        if (result.reply && !result.pending_actions.length) collectedReplies.push(result.reply);
      }
      const reply = collectedActions.length
        ? `جهزت ${collectedActions.length} معاينة للتغييرات المطلوبة. راجعها ثم أكّدها معاً.`
        : collectedReplies.join('\n') || 'تمت مراجعة الطلب.';
      setMessages((current) => [...current, {
        id: crypto.randomUUID(), role: 'assistant', text: reply,
        actions: addActionCards(collectedActions),
      }]);
    } catch (cause) {
      if (collectedActions.length) {
        setMessages((current) => [...current, {
          id: crypto.randomUUID(),
          role: 'assistant',
          text: `جهزت ${collectedActions.length} معاينة حتى الآن. راجعها قبل التأكيد؛ أُعيد طلبك إلى خانة الكتابة لإكمال الدفعات المتبقية.`,
          actions: addActionCards(collectedActions),
        }]);
      }
      setMessage(message);
      setAttachments(readyAttachments.map(({ id, name, url }) => ({ id, name, url, progress: 100 })));
      setError(cause instanceof Error ? cause.message : 'تعذر الاتصال بالمساعد. حاول مرة أخرى.');
    } finally {
      setBusy(false);
      setProgressText('');
      requestAnimationFrame(() => messagesEnd.current?.scrollIntoView({ behavior: 'smooth' }));
    }
  };

  const updateAction = (id: string, change: Partial<PendingCard>) => {
    setMessages((current) => current.map((item) => ({
      ...item,
      actions: item.actions?.map((card) => card.action.id === id ? { ...card, ...change } : card),
    })));
  };

  const updateActions = (ids: string[], change: Partial<PendingCard>) => {
    const idSet = new Set(ids);
    setMessages((current) => current.map((item) => ({
      ...item,
      actions: item.actions?.map((card) => idSet.has(card.action.id) ? { ...card, ...change } : card),
    })));
  };

  const confirm = async (action: AssistantPendingAction) => {
    updateAction(action.id, { busy: true });
    setError('');
    try {
      await confirmAssistantAction(action.id);
      updateAction(action.id, { busy: false, status: 'confirmed' });
      setMessages((current) => [...current, { id: crypto.randomUUID(), role: 'assistant', text: 'تم تطبيق التغيير وتسجيله في سجل المراجعة.' }]);
    } catch (cause) {
      updateAction(action.id, { busy: false });
      setError(cause instanceof Error ? cause.message : 'تعذر تأكيد التغيير.');
    }
  };

  const confirmAll = async (cards: PendingCard[]) => {
    const pending = cards.filter((card) => card.status === 'pending');
    const ids = pending.map((card) => card.action.id);
    if (ids.length < 2) return;
    updateActions(ids, { busy: true });
    setBusy(true);
    setError('');
    try {
      const batchSize = 5;
      const batchCount = Math.ceil(ids.length / batchSize);
      for (let offset = 0; offset < ids.length; offset += batchSize) {
        const batchIds = ids.slice(offset, offset + batchSize);
        const batchNumber = Math.floor(offset / batchSize) + 1;
        setProgressText(`جاري تطبيق الدفعة ${batchNumber} من ${batchCount}...`);
        await confirmAssistantActions(batchIds);
        updateActions(batchIds, { busy: false, status: 'confirmed' });
      }
      setMessages((current) => [...current, { id: crypto.randomUUID(), role: 'assistant', text: `تم تطبيق التغييرات وتسجيل ${ids.length} تغييرات في سجل المراجعة.` }]);
    } catch (cause) {
      updateActions(ids, { busy: false });
      setError(cause instanceof Error ? cause.message : 'تعذر تأكيد مجموعة التغييرات.');
    } finally {
      setBusy(false);
      setProgressText('');
    }
  };

  const cancel = async (action: AssistantPendingAction) => {
    updateAction(action.id, { busy: true });
    setError('');
    try {
      await cancelAssistantAction(action.id);
      updateAction(action.id, { busy: false, status: 'cancelled' });
    } catch (cause) {
      updateAction(action.id, { busy: false });
      setError(cause instanceof Error ? cause.message : 'تعذر إلغاء المعاينة.');
    }
  };

  const undo = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await requestUndoPreview();
      setMessages((current) => [...current, {
        id: crypto.randomUUID(), role: 'assistant',
        text: result.pending_action ? 'هذه معاينة التراجع عن آخر تعديل. لن يُستعاد التغيير قبل التأكيد.' : result.message || 'لا يوجد تغيير سابق.',
        actions: result.pending_action ? addActionCards([result.pending_action]) : [],
      }]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'تعذر تجهيز التراجع.');
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="fixed z-[140]" dir="rtl" style={{ left: 'max(env(safe-area-inset-left), 0.75rem)', bottom: assistantBottom }}>
      {!open ? (
        <button type="button" onClick={() => setOpen(true)} aria-label="فتح مساعد المتجر" className="flex size-14 items-center justify-center rounded-full bg-[#563C2E] text-white shadow-xl transition hover:scale-105">
          <Bot size={25} />
        </button>
      ) : (
        <section
          className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-[#d3d4bf] bg-[#f7f6f0] text-[#3B2A22] shadow-2xl"
          style={{
            height: assistantHeight,
            width: 'min(420px, calc(100vw - env(safe-area-inset-left) - env(safe-area-inset-right) - 1.5rem))',
          }}
        >
          <header className="flex items-center justify-between bg-[#563C2E] px-4 py-3 text-white">
            <div className="flex items-center gap-2"><Bot size={20} /><div><h2 className="font-bold">مساعد المتجر</h2><p className="text-[11px] text-white/75">خاص بمالك المتجر</p></div></div>
            <div className="flex items-center gap-1">
              <button type="button" disabled={busy} onClick={() => void undo()} className="grid size-11 place-items-center rounded-lg hover:bg-white/10 disabled:opacity-50" aria-label="التراجع عن آخر تغيير" title="التراجع عن آخر تغيير"><Undo2 size={17} /></button>
              <button type="button" onClick={() => { speech.cancel(); setOpen(false); }} className="grid size-11 place-items-center rounded-lg hover:bg-white/10" aria-label="تصغير المساعد"><ChevronDown size={20} /></button>
            </div>
          </header>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3" aria-live="polite">
            {messages.map((item) => (
              <article key={item.id} className={`max-w-[94%] rounded-2xl px-3 py-2.5 text-sm ${item.role === 'owner' ? 'ml-auto bg-[#e8e7da]' : 'mr-auto bg-white shadow-sm'}`}>
                <p className="whitespace-pre-wrap">{item.text}</p>
                {item.attachments?.length ? <div className="mt-2 flex flex-wrap gap-2">{item.attachments.map((file) => {
                  const image = file.url && /\.(?:png|jpe?g|webp|gif|avif|heic|heif)(?:[?#]|$)/i.test(file.url);
                  const video = file.url && /\.(?:mp4|webm|mov|ogv|m4v|mpeg|3gp|3g2)(?:[?#]|$)/i.test(file.url);
                  return image
                    ? <img key={file.id} src={file.url} alt={file.name} className="size-12 rounded-lg object-cover" />
                    : video
                      ? <video key={file.id} src={file.url} muted playsInline preload="metadata" aria-label={file.name} className="size-12 rounded-lg bg-[#e8e7da] object-cover" />
                      : <span key={file.id} className="max-w-40 truncate rounded-lg bg-white/70 px-2 py-1 text-xs">{file.name}</span>;
                })}</div> : null}
                {item.actions?.length === 1 && <ActionPreview card={item.actions[0]} onConfirm={() => void confirm(item.actions![0].action)} onCancel={() => void cancel(item.actions![0].action)} />}
                {(item.actions?.length || 0) > 1 && (
                  <section className="mt-3 rounded-xl border border-[#c7c5ad] bg-[#fbfaf6] p-3" aria-label="معاينة مجموعة تغييرات">
                    <h4 className="mb-2 font-bold text-[#3B2A22]">معاينة جماعية · {item.actions!.length} تغييرات</h4>
                    {item.actions!.map((card) => <ActionPreview key={card.action.id} card={card} onConfirm={() => undefined} onCancel={() => undefined} controls={false} />)}
                    {item.actions!.some((card) => card.status === 'pending') && (
                      <button type="button" disabled={item.actions!.some((card) => card.busy)} onClick={() => void confirmAll(item.actions!)} className="mt-3 inline-flex min-h-11 items-center gap-1 rounded-lg bg-[#563C2E] px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
                        {item.actions!.some((card) => card.busy) ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />} تأكيد الكل
                      </button>
                    )}
                  </section>
                )}
              </article>
            ))}
            {busy && <div className="flex items-center gap-2 text-xs text-[#74705f]"><LoaderCircle size={15} className="animate-spin" /> {progressText || 'جارٍ تجهيز الرد...'}</div>}
            <div ref={messagesEnd} />
          </div>

          {error && <p role="alert" className="mx-3 mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{error}</p>}
          {speech.error && <p role="alert" className="mx-3 mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{speech.error}</p>}
          {attachments.length > 0 && (
            <div className="mx-3 mb-2 flex max-h-24 flex-wrap gap-2 overflow-y-auto">
              {attachments.map((item) => (
                <div key={item.id} className="relative flex max-w-full items-center gap-2 rounded-lg border border-[#d3d4bf] bg-white px-2 py-1 text-xs">
                  {item.preview && <img src={item.preview} alt="" className="size-8 rounded object-cover" />}
                  <span className="max-w-24 truncate">{item.name}</span>
                  {item.error
                    ? <span role="status" title={item.error} className="max-w-36 truncate text-red-700">{item.error}</span>
                    : item.url ? <span className="text-green-700">جاهز</span> : <span>{item.progress > 0 ? `${item.progress}%` : 'جاري التجهيز'}</span>}
                  {item.error && item.file && <button type="button" onClick={() => void uploadAttachment(item.id, item.file!)} className="min-h-11 rounded-md px-2 font-bold text-[#563C2E] underline">إعادة</button>}
                  <button type="button" disabled={!item.url && !item.error} onClick={() => removeAttachment(item.id)} aria-label="إزالة المرفق" className="grid size-11 shrink-0 place-items-center rounded-md disabled:opacity-30"><X size={16} /></button>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={(event: FormEvent) => { event.preventDefault(); void send(); }} className="space-y-2 border-t border-[#d3d4bf] bg-white p-3">
            <div className="flex gap-2">
              <input value={linkDraft} onChange={(event) => setLinkDraft(event.target.value)} onKeyDown={(event) => {
                if (event.key === 'Enter') { event.preventDefault(); addLink(); }
              }} type="text" inputMode="url" autoCapitalize="off" autoCorrect="off" dir="ltr" aria-label="روابط خارجية" placeholder="ألصق رابطاً أو عدة روابط" className="min-w-0 flex-1 rounded-lg border border-[#d3d4bf] px-3 py-2 text-xs outline-none focus:border-[#777b56]" />
              <button type="button" onClick={addLink} disabled={!linkDraft.trim()} aria-label="إضافة الروابط" className="grid size-11 shrink-0 place-items-center rounded-lg bg-[#efeee6] disabled:opacity-50"><Plus size={17} /></button>
            </div>
            <div className="flex items-end gap-2">
              <textarea value={message} onChange={(event) => setMessage(event.target.value)} enterKeyHint="send" onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send(); }
              }} rows={2} placeholder="اكتب طلبك بالعربية..." className="min-h-12 min-w-0 flex-1 resize-none rounded-xl border border-[#d3d4bf] px-3 py-2 text-sm outline-none focus:border-[#777b56]" />
              <input ref={fileInput} type="file" accept="image/*,video/*,.heic,.heif,.webp,.jpg,.jpeg,.png,.mp4,.mov,.webm,.m4v" multiple className="hidden" onChange={(event) => void addFiles(event)} />
              <button type="button" onClick={() => fileInput.current?.click()} aria-label="إرفاق صور أو فيديو" className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#efeee6] active:scale-95"><Paperclip size={18} /></button>
              <button type="button" disabled={speech.transcribing} aria-pressed={speech.recording} onClick={() => { speech.clearError(); void speech.start(); }} aria-label={speech.recording ? 'إيقاف التسجيل' : 'بدء التسجيل الصوتي'} className={`grid size-11 shrink-0 place-items-center rounded-xl active:scale-95 ${speech.recording ? 'bg-red-100 text-red-800' : 'bg-[#efeee6]'} disabled:opacity-50`}>
                {speech.transcribing ? <LoaderCircle size={18} className="animate-spin" /> : <Mic size={18} />}
              </button>
              <button type="submit" disabled={busy || (!message.trim() && !attachments.some((item) => item.url))} aria-label="إرسال" className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#563C2E] text-white active:scale-95 disabled:opacity-40"><Send size={17} /></button>
            </div>
            <p className="text-[10px] text-[#827d6d]">الصور والفيديوهات تُرفع إلى التخزين أولاً؛ لن تُرسل الملفات نفسها إلى المساعد.</p>
          </form>
        </section>
      )}
    </div>,
    document.body,
  );
}

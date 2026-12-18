import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Check, ChevronDown, LoaderCircle, Mic, Paperclip, Plus, Send, Undo2, X } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { isImageFile, optimizeImageForUpload } from '../utils/optimizeImage';
import { saveUploadedMedia } from '../lib/api';
import {
  cancelAssistantAction,
  confirmAssistantAction,
  requestUndoPreview,
  sendAssistantMessage,
  type AssistantPendingAction,
} from '../lib/adminAssistantApi';
import { useArabicSpeechRecognition } from '../hooks/useArabicSpeechRecognition';

type Attachment = { id: string; url?: string; name: string; progress: number; error?: string; preview?: string };
type PendingCard = { action: AssistantPendingAction; status: 'pending' | 'confirmed' | 'cancelled'; busy: boolean };
type ChatMessage = { id: string; role: 'owner' | 'assistant'; text: string; attachments?: Attachment[]; actions?: PendingCard[] };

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

function ActionPreview({ card, onConfirm, onCancel }: { card: PendingCard; onConfirm: () => void; onCancel: () => void }) {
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
      {preview.value && !preview.before && <pre className="mt-2 overflow-auto rounded-lg bg-white p-2 text-xs">{JSON.stringify(preview.value, null, 2)}</pre>}
      {preview.target && <p className="mt-2 text-xs text-[#74705f]">التغيير: {preview.action} · {preview.target}</p>}
      {status === 'pending' && (
        <div className="mt-3 flex gap-2">
          <button type="button" disabled={busy} onClick={onConfirm} className="inline-flex items-center gap-1 rounded-lg bg-[#563C2E] px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
            {busy ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />} تأكيد
          </button>
          <button type="button" disabled={busy} onClick={onCancel} className="rounded-lg border border-[#c7c5ad] px-3 py-2 text-xs font-bold disabled:opacity-50">إلغاء</button>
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
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const speech = useArabicSpeechRecognition((transcript) => {
    setMessage((current) => `${current}${current.trim() ? ' ' : ''}${transcript}`);
  });
  useEffect(() => () => {
    attachmentsRef.current.forEach((item) => { if (item.preview) URL.revokeObjectURL(item.preview); });
  }, []);

  if (!user || !profile?.is_store_owner) return null;

  const addActionCards = (actions: AssistantPendingAction[]) => actions.map((action) => ({ action, status: 'pending' as const, busy: false }));

  const addFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files || []);
    event.target.value = '';
    const remaining = Math.max(0, 12 - attachments.length);
    const files = selected.slice(0, remaining);
    if (files.length < selected.length) setError('يمكن إرفاق 12 ملفاً أو رابطاً كحد أقصى في الرسالة.');
    for (const file of files) {
      const id = crypto.randomUUID();
      const preview = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
      setAttachments((current) => [...current, { id, name: file.name, progress: 0, preview }]);
      try {
        if (!isImageFile(file) && !file.type.startsWith('video/')) throw new Error('اختر صورة أو فيديو.');
        const uploadBlob = isImageFile(file) ? await optimizeImageForUpload(file) : file;
        const url = await saveUploadedMedia(uploadBlob, file.name, false, (progress) => {
          setAttachments((current) => current.map((item) => item.id === id ? { ...item, progress } : item));
        });
        if (!url.startsWith('https://')) throw new Error('يجب تهيئة التخزين السحابي لرفع مرفقات المساعد.');
        setAttachments((current) => current.map((item) => item.id === id ? { ...item, url, progress: 100 } : item));
      } catch (cause) {
        setAttachments((current) => current.map((item) => item.id === id ? { ...item, error: cause instanceof Error ? cause.message : 'تعذر رفع الملف.' } : item));
      }
    }
  };

  const addLink = () => {
    if (attachments.length >= 12) {
      setError('يمكن إرفاق 12 ملفاً أو رابطاً كحد أقصى في الرسالة.');
      return;
    }
    try {
      const url = new URL(linkDraft.trim());
      if (url.protocol !== 'https:') throw new Error('يجب أن يبدأ الرابط بـ HTTPS.');
      setAttachments((current) => [...current, { id: crypto.randomUUID(), name: url.hostname, url: url.href, progress: 100 }]);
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
    const text = message.trim() || 'يرجى مراجعة الوسائط المرفقة.';
    setBusy(true);
    setError('');
    setMessages((current) => [...current, {
      id: crypto.randomUUID(), role: 'owner', text,
      attachments: readyAttachments.map(({ id, name, url }) => ({ id, name, url, progress: 100 })),
    }]);
    setMessage('');
    attachments.forEach((item) => { if (item.preview) URL.revokeObjectURL(item.preview); });
    setAttachments([]);
    try {
      const result = await sendAssistantMessage(text, readyAttachments.map((item) => item.url!));
      setMessages((current) => [...current, {
        id: crypto.randomUUID(), role: 'assistant', text: result.reply,
        actions: addActionCards(result.pending_actions || []),
      }]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'تعذر الاتصال بالمساعد. حاول مرة أخرى.');
    } finally {
      setBusy(false);
      requestAnimationFrame(() => messagesEnd.current?.scrollIntoView({ behavior: 'smooth' }));
    }
  };

  const updateAction = (id: string, change: Partial<PendingCard>) => {
    setMessages((current) => current.map((item) => ({
      ...item,
      actions: item.actions?.map((card) => card.action.id === id ? { ...card, ...change } : card),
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
    <div className="fixed bottom-5 left-5 z-[140]" dir="rtl">
      {!open ? (
        <button type="button" onClick={() => setOpen(true)} aria-label="فتح مساعد المتجر" className="flex size-14 items-center justify-center rounded-full bg-[#563C2E] text-white shadow-xl transition hover:scale-105">
          <Bot size={25} />
        </button>
      ) : (
        <section className="flex h-[min(680px,calc(100dvh-2.5rem))] w-[min(420px,calc(100vw-2.5rem))] flex-col overflow-hidden rounded-2xl border border-[#d3d4bf] bg-[#f7f6f0] text-[#3B2A22] shadow-2xl">
          <header className="flex items-center justify-between bg-[#563C2E] px-4 py-3 text-white">
            <div className="flex items-center gap-2"><Bot size={20} /><div><h2 className="font-bold">مساعد المتجر</h2><p className="text-[11px] text-white/75">خاص بمالك المتجر</p></div></div>
            <div className="flex items-center gap-1">
              <button type="button" disabled={busy} onClick={() => void undo()} className="grid size-9 place-items-center rounded-lg hover:bg-white/10 disabled:opacity-50" aria-label="التراجع عن آخر تغيير" title="التراجع عن آخر تغيير"><Undo2 size={17} /></button>
              <button type="button" onClick={() => { speech.stop(); setOpen(false); }} className="grid size-9 place-items-center rounded-lg hover:bg-white/10" aria-label="تصغير المساعد"><ChevronDown size={20} /></button>
            </div>
          </header>

          <div className="flex-1 space-y-3 overflow-y-auto p-3" aria-live="polite">
            {messages.map((item) => (
              <article key={item.id} className={`max-w-[94%] rounded-2xl px-3 py-2.5 text-sm ${item.role === 'owner' ? 'ml-auto bg-[#e8e7da]' : 'mr-auto bg-white shadow-sm'}`}>
                <p className="whitespace-pre-wrap">{item.text}</p>
                {item.attachments?.length ? <div className="mt-2 flex flex-wrap gap-2">{item.attachments.map((file) => file.url && /\.(?:png|jpe?g|webp|gif)(?:[?#]|$)/i.test(file.url) ? <img key={file.id} src={file.url} alt={file.name} className="size-12 rounded-lg object-cover" /> : <span key={file.id} className="rounded-lg bg-white/70 px-2 py-1 text-xs">{file.name}</span>)}</div> : null}
                {item.actions?.map((card) => <ActionPreview key={card.action.id} card={card} onConfirm={() => void confirm(card.action)} onCancel={() => void cancel(card.action)} />)}
              </article>
            ))}
            {busy && <div className="flex items-center gap-2 text-xs text-[#74705f]"><LoaderCircle size={15} className="animate-spin" /> جارٍ تجهيز الرد...</div>}
            <div ref={messagesEnd} />
          </div>

          {error && <p role="alert" className="mx-3 mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{error}</p>}
          {speech.error && <p role="alert" className="mx-3 mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">{speech.error}</p>}
          {attachments.length > 0 && (
            <div className="mx-3 mb-2 flex max-h-24 flex-wrap gap-2 overflow-y-auto">
              {attachments.map((item) => (
                <div key={item.id} className="relative flex items-center gap-2 rounded-lg border border-[#d3d4bf] bg-white px-2 py-1 text-xs">
                  {item.preview && <img src={item.preview} alt="" className="size-8 rounded object-cover" />}
                  <span className="max-w-24 truncate">{item.name}</span>
                  {item.error ? <span className="text-red-700">{item.error}</span> : item.url ? <span className="text-green-700">جاهز</span> : <span>{item.progress}%</span>}
                  <button type="button" disabled={!item.url && !item.error} onClick={() => removeAttachment(item.id)} aria-label="إزالة المرفق" className="disabled:opacity-30"><X size={14} /></button>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={(event: FormEvent) => { event.preventDefault(); void send(); }} className="space-y-2 border-t border-[#d3d4bf] bg-white p-3">
            <div className="flex gap-2">
              <input value={linkDraft} onChange={(event) => setLinkDraft(event.target.value)} type="url" inputMode="url" placeholder="ألصق رابط صورة أو فيديو" className="min-w-0 flex-1 rounded-lg border border-[#d3d4bf] px-3 py-2 text-xs outline-none focus:border-[#777b56]" />
              <button type="button" onClick={addLink} disabled={!linkDraft.trim()} aria-label="إضافة الرابط" className="grid size-9 shrink-0 place-items-center rounded-lg bg-[#efeee6] disabled:opacity-50"><Plus size={17} /></button>
            </div>
            <div className="flex items-end gap-2">
              <textarea value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send(); }
              }} rows={2} placeholder="اكتب طلبك بالعربية..." className="min-h-12 flex-1 resize-none rounded-xl border border-[#d3d4bf] px-3 py-2 text-sm outline-none focus:border-[#777b56]" />
              <input ref={fileInput} type="file" accept="image/*,video/*" multiple className="hidden" onChange={(event) => void addFiles(event)} />
              <button type="button" onClick={() => fileInput.current?.click()} aria-label="إرفاق صور أو فيديو" className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#efeee6]"><Paperclip size={18} /></button>
              <button type="button" disabled={speech.transcribing} onClick={() => { speech.clearError(); void speech.start(); }} aria-label={speech.recording ? 'إيقاف التسجيل' : 'بدء التسجيل الصوتي'} className={`grid size-10 shrink-0 place-items-center rounded-xl ${speech.recording ? 'bg-red-100 text-red-800' : 'bg-[#efeee6]'} disabled:opacity-50`}>
                {speech.transcribing ? <LoaderCircle size={18} className="animate-spin" /> : <Mic size={18} />}
              </button>
              <button type="submit" disabled={busy || (!message.trim() && !attachments.some((item) => item.url))} aria-label="إرسال" className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#563C2E] text-white disabled:opacity-40"><Send size={17} /></button>
            </div>
            <p className="text-[10px] text-[#827d6d]">الصور والفيديوهات تُرفع إلى التخزين أولاً؛ لن تُرسل الملفات نفسها إلى المساعد.</p>
          </form>
        </section>
      )}
    </div>,
    document.body,
  );
}

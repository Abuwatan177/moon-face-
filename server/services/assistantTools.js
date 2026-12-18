import { z } from 'zod';

const ASSISTANT_DB_TIMEOUT_MS = 5000;
const CONTEXT_CACHE_TTL_MS = 60_000;

export const assistantWebUrl = z.string().url().refine((value) => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && Boolean(url.hostname) && !url.username && !url.password;
}, 'أدخل رابط HTTP أو HTTPS صالحاً دون بيانات دخول.');
const webUrl = assistantWebUrl;
const shortText = (max) => z.string().trim().min(1).max(max);

let cachedCategories = null;
let categoriesCacheExpiresAt = 0;

export async function withAssistantDbTimeout(query, timeoutMs = ASSISTANT_DB_TIMEOUT_MS) {
  const controller = new AbortController();
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(Object.assign(new Error('انتهت مهلة الاتصال بقاعدة البيانات. حاول مرة أخرى.'), { status: 504 }));
      controller.abort();
    }, timeoutMs);
  });
  try {
    const request = typeof query.abortSignal === 'function' ? query.abortSignal(controller.signal) : query;
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timeoutId);
  }
}

const schemas = {
  get_store_summary: z.object({ period: z.enum(['7d', '30d', '90d']).default('30d') }).strict(),
  search_products: z.object({
    query: z.string().trim().max(160).nullish().transform((query) => query ?? ''),
  }).strict(),
  list_products: z.object({
    status: z.enum(['draft', 'published']).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }).strict(),
  list_categories: z.object({}).strict(),
  get_site_settings: z.object({ section: z.enum(['storefront']).optional() }).strict(),
  create_product_draft: z.object({
    name: shortText(160),
    price: z.number().finite().min(0).max(10_000_000),
    description: z.string().trim().max(4000).default(''),
    category_id: shortText(160),
    stock: z.number().int().min(0).max(1_000_000),
    image_urls: z.array(webUrl).min(1),
    video_url: webUrl.optional(),
  }).strict(),
  publish_product: z.object({ product_id: z.number().int().positive() }).strict(),
  update_product: z.object({
    product_id: z.number().int().positive(),
    name: shortText(160).optional(),
    price: z.number().finite().min(0).max(10_000_000).optional(),
    description: z.string().trim().max(4000).optional(),
    category_id: shortText(160).optional(),
    stock: z.number().int().min(0).max(1_000_000).optional(),
    is_active: z.boolean().optional(),
  }).strict().refine((data) => Object.keys(data).some((key) => key !== 'product_id'), 'أدخل حقلاً واحداً على الأقل للتعديل.'),
  attach_product_media: z.object({
    product_id: z.number().int().positive(),
    media_urls: z.array(webUrl).min(1),
    set_main_url: webUrl.optional(),
  }).strict(),
  update_banner: z.object({
    slot: z.enum(['hero']),
    media_url: webUrl,
    media_type: z.enum(['image', 'video']),
    link_url: webUrl.optional(),
    headline: z.string().trim().max(180).optional(),
    subheadline: z.string().trim().max(500).optional(),
  }).strict(),
  update_site_setting: z.object({
    key: z.enum(['promo_bar', 'contact', 'sections']),
    value: z.unknown(),
  }).strict(),
  undo_last_change: z.object({}).strict(),
};

const toolDefinitions = [
  { name: 'get_store_summary', description: 'عرض ملخص المبيعات والطلبات والمخزون المنخفض للفترة المحددة.', parameters: { type: 'object', properties: { period: { type: 'string', enum: ['7d', '30d', '90d'] } }, required: ['period'], additionalProperties: false } },
  { name: 'search_products', description: 'البحث في المنتجات بالاسم أو الوصف أو التصنيف. اترك query فارغاً أو احذفه لعرض كل المنتجات.', parameters: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false } },
  { name: 'list_products', description: 'عرض المنتجات مع الأسماء والأسعار والمخزون والحالة ومعرف التصنيف. استخدمها لطلبات كل المنتجات أو قوائم الأسعار؛ أضف status أو limit فقط عند طلبهما.', parameters: { type: 'object', properties: { status: { type: 'string', enum: ['draft', 'published'] }, limit: { type: 'integer', minimum: 1, maximum: 500 } }, additionalProperties: false } },
  { name: 'list_categories', description: 'عرض التصنيفات المتاحة ومعرفاتها الحالية.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_site_settings', description: 'قراءة إعدادات المتجر الحالية.', parameters: { type: 'object', properties: { section: { type: 'string', enum: ['storefront'] } }, additionalProperties: false } },
  { name: 'create_product_draft', description: 'اقتراح إنشاء منتج جديد كمسودة؛ لا يتم الحفظ إلا بعد التأكيد.', parameters: { type: 'object', properties: { name: { type: 'string' }, price: { type: 'number' }, description: { type: 'string' }, category_id: { type: 'string' }, stock: { type: 'integer' }, image_urls: { type: 'array', items: { type: 'string' } }, video_url: { type: 'string' } }, required: ['name', 'price', 'description', 'category_id', 'stock', 'image_urls'], additionalProperties: false } },
  { name: 'publish_product', description: 'اقتراح نشر مسودة منتج بعد معاينة التغيير.', parameters: { type: 'object', properties: { product_id: { type: 'integer' } }, required: ['product_id'], additionalProperties: false } },
  { name: 'update_product', description: 'اقتراح تعديل منتج؛ لا يتم التغيير قبل التأكيد.', parameters: { type: 'object', properties: { product_id: { type: 'integer' }, name: { type: 'string' }, price: { type: 'number' }, description: { type: 'string' }, category_id: { type: 'string' }, stock: { type: 'integer' }, is_active: { type: 'boolean' } }, required: ['product_id'], additionalProperties: false } },
  { name: 'attach_product_media', description: 'اقتراح إرفاق صور أو فيديو إلى منتج.', parameters: { type: 'object', properties: { product_id: { type: 'integer' }, media_urls: { type: 'array', items: { type: 'string' } }, set_main_url: { type: 'string' } }, required: ['product_id', 'media_urls'], additionalProperties: false } },
  { name: 'update_banner', description: 'اقتراح تحديث صورة/فيديو ومحتوى بانر الواجهة الرئيسية.', parameters: { type: 'object', properties: { slot: { type: 'string', enum: ['hero'] }, media_url: { type: 'string' }, media_type: { type: 'string', enum: ['image', 'video'] }, link_url: { type: 'string' }, headline: { type: 'string' }, subheadline: { type: 'string' } }, required: ['slot', 'media_url', 'media_type'], additionalProperties: false } },
  { name: 'update_site_setting', description: 'اقتراح تعديل إعداد storefront مسموح به فقط.', parameters: { type: 'object', properties: { key: { type: 'string', enum: ['promo_bar', 'contact', 'sections'] }, value: { type: 'object' } }, required: ['key', 'value'], additionalProperties: false } },
  { name: 'undo_last_change', description: 'اقتراح التراجع عن آخر تعديل مسجل؛ يتطلب تأكيداً.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
];

const settingSchemas = {
  promo_bar: z.object({
    enabled: z.boolean(),
    text: z.string().trim().max(240),
    backgroundColor: z.string().regex(/^#[0-9a-f]{6}$/i),
    textColor: z.string().regex(/^#[0-9a-f]{6}$/i),
    linkUrl: z.union([z.literal(''), webUrl]),
  }).strict(),
  contact: z.object({
    whatsappNumber: z.string().trim().max(32).regex(/^(?:\+?[0-9][0-9\s()-]{4,30})?$/, 'أدخل رقم واتساب مع رمز الدولة، دون رابط.'),
    feedbackEmail: z.union([z.literal(''), z.string().email().max(254)]),
  }).strict(),
  sections: z.object({
    offersEnabled: z.boolean(),
    tutorialsConfigured: z.boolean(),
    reelsConfigured: z.boolean(),
  }).strict(),
};

const editableSettingsContext = {
  promo_bar: 'enabled:boolean, text:string <=240, backgroundColor:#RRGGBB, textColor:#RRGGBB, linkUrl:HTTP/HTTPS URL or empty',
  contact: 'whatsappNumber:string <=32, feedbackEmail:email or empty',
  sections: 'offersEnabled:boolean, tutorialsConfigured:boolean, reelsConfigured:boolean',
};

function isGenericProductListQuery(query) {
  const normalized = String(query || '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[\u064B-\u065F\u0670ـ]/g, '')
    .replace(/[،,؟?!؛:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(?:(?:اعرضلي|اعرض|اظهر|ارني|وريني|ورجيني|اعطيني|show|list|get|display|قائمة|سعر|[اأإآ]سعار(?:هم|ها)?)\s+)?(?:(?:كل|جميع|كافة|all|every)\s+)?(?:المنتجات?|products?)(?:\s+(?:كلها|كلهم|جميعها|all))?(?:\s+(?:الموجودة|الموجود))?(?:\s+(?:(?:في\s+)?(?:ب)?(?:ال)?متجر|in\s+(?:the\s+)?store))?(?:\s+(?:(?:و)?(?:[اأإآ]سعار(?:هم|ها)?|ال[اأإآ]سعار)|(?:and\s+)?prices?))?$/i.test(normalized);
}

const actionTypes = new Set([
  'create_product_draft',
  'publish_product',
  'update_product',
  'attach_product_media',
  'update_banner',
  'update_site_setting',
  'undo_last_change',
]);

async function loadCatalog(supabase) {
  const { data, error } = await withAssistantDbTimeout(
    supabase.from('store_settings').select('value').eq('key', 'products').maybeSingle(),
  );
  if (error) throw error;
  return Array.isArray(data?.value) ? data.value : [];
}

function categoryEntries(catalog) {
  const names = [...new Set(catalog.map((product) => String(product.category || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return names.map((name) => ({ id: name, name }));
}

async function loadSiteSettings(supabase) {
  const [{ data, error }, { data: contentRow, error: contentError }] = await Promise.all([
    withAssistantDbTimeout(supabase.from('site_settings').select('key,section,value,updated_at').eq('section', 'storefront').order('key')),
    withAssistantDbTimeout(supabase.from('store_settings').select('value').eq('key', 'site_content').maybeSingle()),
  ]);
  if (error) throw error;
  if (contentError) throw contentError;
  const stored = new Map((data || []).map((row) => [row.key, row]));
  const legacy = contentRow?.value || {};
  const defaults = {
    promo_bar: { enabled: false, text: '', backgroundColor: '#563C2E', textColor: '#FFFFFF', linkUrl: '' },
    contact: { whatsappNumber: legacy.whatsappNumber || '', feedbackEmail: legacy.feedbackEmail || '' },
    sections: {
      offersEnabled: legacy.offersEnabledConfigured ? legacy.offersEnabled === true : true,
      tutorialsConfigured: legacy.tutorialsConfigured === true,
      reelsConfigured: legacy.reelsConfigured === true,
    },
    hero: legacy.hero || {},
  };
  return Object.entries(defaults).map(([key, fallback]) => {
    const row = stored.get(key);
    return { key, section: 'storefront', value: row?.value ?? fallback, updated_at: row?.updated_at || null };
  });
}

function imageUrl(value) {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  return [value.finalUrl, value.previewUrl, value.url, value.img].find((url) => typeof url === 'string' && url.trim())?.trim() || '';
}

function productImageUrls(product) {
  const urls = new Set();
  const add = (value) => {
    const url = imageUrl(value);
    if (url && !/^(?:blob:|data:)/i.test(url)) urls.add(url);
  };
  add(product.image);
  for (const image of Array.isArray(product.images) ? product.images : []) add(image);
  for (const media of Array.isArray(product.media) ? product.media : []) {
    if (media?.type === 'image') add(media.url);
  }
  for (const color of Array.isArray(product.colors) ? product.colors : []) {
    add(color?.image);
    for (const image of Array.isArray(color?.images) ? color.images : []) add(image);
    for (const media of Array.isArray(color?.media) ? color.media : []) {
      if (media?.type === 'image') add(media.url);
    }
  }
  return urls;
}

export async function getStoreCatalogCounts(supabase) {
  const catalog = await loadCatalog(supabase);
  const publishedProducts = catalog.filter((product) => product.isArchived !== true && product.status !== 'draft');
  const images = new Set(publishedProducts.flatMap((product) => [...productImageUrls(product)]));
  return { product_count: publishedProducts.length, image_count: images.size };
}

async function getCachedCategories(supabase) {
  if (cachedCategories && Date.now() < categoriesCacheExpiresAt) return cachedCategories;
  const categories = categoryEntries(await loadCatalog(supabase));
  cachedCategories = categories;
  categoriesCacheExpiresAt = Date.now() + CONTEXT_CACHE_TTL_MS;
  return categories;
}

export function clearAssistantContextCache() {
  cachedCategories = null;
  categoriesCacheExpiresAt = 0;
}

export async function createAssistantBatchState(supabase, actorId, batchId, settings) {
  const state = {
    batchId,
    catalog: undefined,
    settings: settings.map((setting) => ({ ...setting })),
    expiredActionsCleaned: false,
  };
  if (!batchId) return state;

  const { data, error } = await withAssistantDbTimeout(
    supabase.from('assistant_pending_actions')
      .select('action_type,payload,created_at')
      .eq('actor_id', actorId).eq('batch_id', batchId)
      .is('confirmed_at', null).is('canceled_at', null).gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: true }).order('id', { ascending: true }),
  );
  if (error) throw error;
  for (const action of data || []) {
    const { targetTable, targetId, nextState } = action.payload || {};
    if (targetTable === 'store_settings' && targetId === 'products' && Array.isArray(nextState)) {
      state.catalog = nextState;
    } else if (targetTable === 'site_settings' && typeof targetId === 'string' && nextState) {
      const current = state.settings.find((setting) => setting.key === targetId);
      const updated = { key: targetId, ...nextState, updated_at: action.created_at };
      if (current) Object.assign(current, updated);
      else state.settings.push(updated);
    }
  }
  return state;
}

async function persistPending(supabase, actorId, actionType, payload, preview, batchState) {
  if (!batchState?.expiredActionsCleaned) {
    const { error: cleanupError } = await withAssistantDbTimeout(
      supabase.from('assistant_pending_actions').delete().lt('expires_at', new Date().toISOString()),
    );
    if (cleanupError) throw cleanupError;
    if (batchState) batchState.expiredActionsCleaned = true;
  }
  const { data, error } = await withAssistantDbTimeout(supabase.from('assistant_pending_actions').insert({
    actor_id: actorId,
    batch_id: batchState?.batchId || null,
    action_type: actionType,
    payload,
    preview,
  }).select('id,expires_at').single());
  if (error) throw error;
  return { id: data.id, type: actionType, preview, expires_at: data.expires_at };
}

function productById(catalog, id) {
  return catalog.findIndex((product) => Number(product.id) === id);
}

function assistantProductSummary(product) {
  return {
    id: product.id ?? null,
    name: String(product.name || product.nameAr || ''),
    price: product.price ?? null,
    stock: Number.isInteger(product.stock) ? product.stock : null,
    status: product.status || 'published',
    category_id: product.category_id ?? product.category ?? null,
    isArchived: Boolean(product.isArchived),
  };
}

function undoPreview(change) {
  let before = change.new_state;
  let after = change.previous_state;
  if (change.target_table === 'store_settings' && Array.isArray(before) && Array.isArray(after)) {
    const ids = new Set([...before, ...after].map((product) => Number(product.id)));
    const changedId = [...ids].find((id) => {
      const current = before.find((product) => Number(product.id) === id);
      const previous = after.find((product) => Number(product.id) === id);
      return JSON.stringify(current) !== JSON.stringify(previous);
    });
    before = before.find((product) => Number(product.id) === changedId) || {};
    after = after.find((product) => Number(product.id) === changedId) || {};
  }
  return {
    title: 'التراجع عن آخر تعديل',
    action: change.action_type,
    target: change.target_id,
    changed_at: change.created_at,
    before,
    after,
  };
}

function assertCategoryExists(catalog, categoryId) {
  if (!categoryEntries(catalog).some((category) => category.id === categoryId)) {
    throw new Error('التصنيف غير موجود. اعرض التصنيفات الحالية واختر معرفاً منها.');
  }
}

async function createCatalogPending(context, actionType, makeNext, preview, currentCatalog) {
  const { supabase, actorId, batchState } = context;
  const previous = currentCatalog || await getWriteCatalog(context);
  const next = makeNext(previous);
  const pendingAction = await persistPending(supabase, actorId, actionType, {
    targetTable: 'store_settings',
    targetId: 'products',
    expectedState: previous,
    nextState: next,
  }, preview, batchState);
  if (batchState) batchState.catalog = next;
  return { pending_action: pendingAction };
}

async function getWriteCatalog(context) {
  if (!context.batchState) return loadCatalog(context.supabase);
  if (!context.batchState.catalog) context.batchState.catalog = await loadCatalog(context.supabase);
  return context.batchState.catalog;
}

async function createSettingPending(context, actionType, key, nextValue, preview) {
  const { supabase, actorId, batchState } = context;
  let previous;
  if (batchState?.settings) {
    const row = batchState.settings.find((setting) => setting.key === key);
    previous = row?.updated_at ? { section: row.section, value: row.value } : null;
  } else {
    const { data, error } = await withAssistantDbTimeout(
      supabase.from('site_settings').select('section,value').eq('key', key).maybeSingle(),
    );
    if (error) throw error;
    previous = data ? { section: data.section, value: data.value } : null;
  }
  const next = { section: 'storefront', value: nextValue };
  const pendingAction = await persistPending(supabase, actorId, actionType, {
    targetTable: 'site_settings',
    targetId: key,
    expectedState: previous,
    nextState: next,
  }, preview, batchState);
  if (batchState?.settings) {
    const row = batchState.settings.find((setting) => setting.key === key);
    const updated = { key, ...next, updated_at: new Date().toISOString() };
    if (row) Object.assign(row, updated);
    else batchState.settings.push(updated);
  }
  return { pending_action: pendingAction };
}

async function runTool(name, input, context) {
  const { supabase, actorId, batchState } = context;
  const args = schemas[name]?.parse(input);
  if (!args) throw new Error('الأداة المطلوبة غير متاحة.');
  if (name === 'get_store_summary') {
    const days = Number(args.period.slice(0, -1)) * (args.period.endsWith('d') ? 1 : 7);
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const catalogPromise = loadCatalog(supabase);
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await withAssistantDbTimeout(
        supabase.from('orders').select('status,products_total,created_at,order_total:payload->>total')
          .gte('created_at', since).order('created_at', { ascending: true }).range(offset, offset + 999),
      );
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
      if (rows.length >= 100_000) throw new Error('عدد الطلبات كبير جداً لإعداد ملخص دقيق لهذه الفترة.');
    }
    const catalog = await catalogPromise;
    const completed = rows.filter((order) => order.status === 'delivered');
    const sales = completed.reduce((sum, order) => sum + Number(order.order_total ?? order.products_total ?? 0), 0);
    const lowStock = catalog.filter((product) => product.isArchived !== true && product.status !== 'draft'
      && Number.isInteger(product.stock) && product.stock <= 5).length;
    return { period: args.period, sales: Math.round(sales * 100) / 100, delivered_order_count: completed.length, order_count: rows.length, low_stock_count: lowStock, low_stock_threshold: 5 };
  }
  if (name === 'search_products') {
    const catalog = await loadCatalog(supabase);
    const query = isGenericProductListQuery(args.query) ? '' : args.query.toLocaleLowerCase();
    const matches = query
      ? catalog.filter((product) => [product.name, product.nameAr, product.description, product.category, product.category_id]
        .some((value) => String(value || '').toLocaleLowerCase().includes(query))).slice(0, 30)
      : catalog;
    return matches.map(assistantProductSummary);
  }
  if (name === 'list_products') {
    const catalog = await loadCatalog(supabase);
    const matches = args.status
      ? catalog.filter((product) => (product.status || 'published') === args.status)
      : catalog;
    return (args.limit ? matches.slice(0, args.limit) : matches).map(assistantProductSummary);
  }
  if (name === 'list_categories') return categoryEntries(await loadCatalog(supabase));
  if (name === 'get_site_settings') {
    const rows = await loadSiteSettings(supabase);
    return args.section ? rows.filter((row) => row.section === args.section) : rows;
  }
  if (name === 'create_product_draft') {
    const catalog = await getWriteCatalog(context);
    assertCategoryExists(catalog, args.category_id);
    const id = Math.max(0, ...catalog.map((product) => Number(product.id) || 0)) + 1;
    const media = args.image_urls.map((url) => ({ type: 'image', url }));
    if (args.video_url) media.push({ type: 'video', url: args.video_url });
    const product = {
      id, name: args.name, nameAr: args.name, category: args.category_id, description: args.description,
      price: args.price, originalPrice: args.price, stock: args.stock, status: 'draft',
      colorName: '', rating: 0, reviews: 0, badge: '', image: args.image_urls[0],
      images: args.image_urls.map((img) => ({ color: '', img })), media, sizes: [], colors: [],
    };
    const pending = await createCatalogPending(context, name, (current) => {
      if (current.some((item) => Number(item.id) === id)) throw new Error('تغيرت قائمة المنتجات. أعد المحاولة.');
      return [...current, product];
    }, { title: 'مسودة منتج جديدة', product }, catalog);
    return pending;
  }
  if (name === 'publish_product' || name === 'update_product' || name === 'attach_product_media') {
    const catalog = await getWriteCatalog(context);
    const index = productById(catalog, args.product_id);
    if (index < 0) throw new Error('لم يتم العثور على المنتج.');
    const before = catalog[index];
    let after;
    let previewTitle;
    if (name === 'publish_product') {
      if (before.isArchived) throw new Error('لا يمكن نشر منتج مؤرشف؛ استعده من لوحة الإدارة أولاً.');
      if (before.status === 'published') throw new Error('المنتج منشور بالفعل.');
      after = { ...before, status: 'published' };
      previewTitle = 'نشر المنتج';
    } else if (name === 'update_product') {
      if (args.category_id) assertCategoryExists(catalog, args.category_id);
      after = { ...before };
      if (args.name !== undefined) { after.name = args.name; after.nameAr = args.name; }
      if (args.price !== undefined) after.price = args.price;
      if (args.description !== undefined) after.description = args.description;
      if (args.category_id !== undefined) after.category = args.category_id;
      if (args.stock !== undefined) after.stock = args.stock;
      if (args.is_active !== undefined) after.status = args.is_active ? 'published' : 'draft';
      previewTitle = 'تعديل بيانات المنتج';
    } else {
      const currentMedia = Array.isArray(before.media) ? before.media : [];
      const currentImages = Array.isArray(before.images) ? before.images : [];
      if (args.set_main_url && !args.media_urls.includes(args.set_main_url)
        && before.image !== args.set_main_url
        && !currentImages.some((image) => image.img === args.set_main_url)) {
        throw new Error('يجب اختيار الصورة الرئيسية من وسائط المنتج الحالية أو المرفقة.');
      }
      const newMedia = args.media_urls.map((url) => ({ type: /\.(mp4|webm|mov|ogv|m4v|mpeg|3gp|3g2)(?:[?#]|$)/i.test(url) ? 'video' : 'image', url }));
      after = { ...before, media: [...currentMedia, ...newMedia] };
      if (args.set_main_url) {
        after.image = args.set_main_url;
        after.images = [{ color: '', img: args.set_main_url }, ...currentImages.filter((image) => image.img !== args.set_main_url)];
      }
      previewTitle = 'إرفاق وسائط بالمنتج';
    }
    const next = [...catalog];
    next[index] = after;
    return createCatalogPending(context, name, (current) => {
      const currentIndex = productById(current, args.product_id);
      if (currentIndex < 0) throw new Error('لم يتم العثور على المنتج.');
      const updated = [...current];
      updated[currentIndex] = after;
      return updated;
    }, { title: previewTitle, before, after }, catalog);
  }
  if (name === 'update_banner') {
    const settings = batchState?.settings || await loadSiteSettings(supabase);
    const row = settings.find((setting) => setting.key === 'hero');
    const currentHero = row?.value || {};
    const nextHero = {
      ...currentHero,
      media: [{ type: args.media_type, url: args.media_url }],
      image: args.media_type === 'image' ? args.media_url : '',
      ...(args.link_url !== undefined ? { linkUrl: args.link_url } : {}),
      ...(args.headline !== undefined ? { titleLine1: args.headline } : {}),
      ...(args.subheadline !== undefined ? { description: args.subheadline } : {}),
    };
    return createSettingPending(context, name, 'hero', nextHero, { title: 'تحديث بانر الواجهة', before: currentHero, after: nextHero });
  }
  if (name === 'update_site_setting') {
    const value = settingSchemas[args.key].parse(args.value);
    const settings = batchState?.settings || await loadSiteSettings(supabase);
    const current = settings.find((setting) => setting.key === args.key)?.value;
    return createSettingPending(context, name, args.key, value, {
      title: 'تحديث إعدادات المتجر', key: args.key, before: current, after: value,
    });
  }
  if (name === 'undo_last_change') {
    const { data: latest, error } = await withAssistantDbTimeout(supabase.from('change_logs')
      .select('id,action_type,target_table,target_id,previous_state,new_state,created_at')
      .eq('actor_id', actorId).is('undone_at', null).neq('action_type', 'undo')
      .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle());
    if (error) throw error;
    if (!latest) return { message: 'لا يوجد تغيير سابق يمكن التراجع عنه.' };
    return {
      pending_action: await persistPending(supabase, actorId, name, { changeId: latest.id }, undoPreview(latest)),
    };
  }
  throw new Error('الأداة المطلوبة غير متاحة.');
}

export async function executeAssistantTool(name, rawInput, context) {
  const parsed = schemas[name]?.safeParse(rawInput);
  if (!parsed?.success) {
    const error = parsed?.error?.issues?.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('؛ ') || 'مدخلات غير صالحة.';
    throw Object.assign(new Error(error), { status: 400 });
  }
  try {
    return await runTool(name, parsed.data, context);
  } catch (error) {
    if (error instanceof z.ZodError) throw Object.assign(new Error(error.issues.map((issue) => issue.message).join('؛ ')), { status: 400 });
    throw error;
  }
}

export async function confirmAssistantAction(supabase, actorId, pendingId) {
  const parsedIdResult = z.string().uuid().safeParse(pendingId);
  if (!parsedIdResult.success) throw Object.assign(new Error('معرف المعاينة غير صالح.'), { status: 400 });
  const parsedId = parsedIdResult.data;
  const { data: pending, error } = await withAssistantDbTimeout(supabase.from('assistant_pending_actions')
    .select('id,actor_id,action_type,payload,preview,expires_at,confirmed_at,canceled_at')
    .eq('id', parsedId).eq('actor_id', actorId).maybeSingle());
  if (error) throw error;
  if (!pending || pending.confirmed_at || pending.canceled_at || new Date(pending.expires_at).getTime() <= Date.now()) {
    throw Object.assign(new Error('انتهت صلاحية المعاينة أو لم تعد متاحة. أعد إرسال الطلب.'), { status: 409 });
  }
  if (!actionTypes.has(pending.action_type)) throw new Error('نوع الإجراء غير مسموح.');
  if (pending.action_type === 'undo_last_change') {
    const { data, error: undoError } = await withAssistantDbTimeout(supabase.rpc('assistant_undo_last_change', {
      p_actor_id: actorId,
      p_change_id: pending.payload.changeId,
    }));
    if (undoError) throw undoError;
    if (!data) throw Object.assign(new Error('لا يوجد تغيير سابق يمكن التراجع عنه.'), { status: 409 });
  } else {
    const { targetTable, targetId, expectedState, nextState } = pending.payload;
    if (!['store_settings', 'site_settings'].includes(targetTable) || !['products', 'promo_bar', 'contact', 'sections', 'hero'].includes(targetId)) {
      throw new Error('وجهة التغيير غير مسموحة.');
    }
    const { error: applyError } = await withAssistantDbTimeout(supabase.rpc('assistant_apply_change', {
      p_actor_id: actorId,
      p_action_type: pending.action_type,
      p_target_table: targetTable,
      p_target_id: targetId,
      p_previous_state: expectedState,
      p_new_state: nextState,
    }));
    if (applyError) {
      if (applyError.code === '40001') throw Object.assign(new Error('تغيرت بيانات المتجر منذ إنشاء المعاينة. أعد إرسال الطلب لمراجعة أحدث البيانات.'), { status: 409 });
      throw applyError;
    }
  }
  const { error: consumeError } = await withAssistantDbTimeout(supabase.from('assistant_pending_actions')
    .update({ confirmed_at: new Date().toISOString() })
    .eq('id', parsedId).eq('actor_id', actorId).is('confirmed_at', null).is('canceled_at', null));
  if (consumeError) throw consumeError;
  clearAssistantContextCache();
  return { ok: true, preview: pending.preview };
}

export async function confirmAssistantActions(supabase, actorId, pendingIds) {
  const parsedIds = z.array(z.string().uuid()).min(1).max(50).safeParse(pendingIds);
  if (!parsedIds.success || new Set(parsedIds.data || []).size !== parsedIds.data?.length) {
    throw Object.assign(new Error('قائمة المعاينات غير صالحة.'), { status: 400 });
  }
  if (parsedIds.data.length === 1) return confirmAssistantAction(supabase, actorId, parsedIds.data[0]);
  const { data, error } = await withAssistantDbTimeout(
    supabase.rpc('assistant_confirm_pending_batch', {
      p_actor_id: actorId,
      p_pending_ids: parsedIds.data,
    }),
    30_000,
  );
  if (error) {
    if (error.code === '40001' || error.code === 'P0001') {
      throw Object.assign(new Error('تعذر تأكيد المجموعة لأن إحدى المعاينات انتهت أو تغيرت بيانات المتجر. أعد إرسال الطلب لمراجعة أحدث البيانات.'), { status: 409 });
    }
    throw error;
  }
  clearAssistantContextCache();
  return { ok: true, confirmed_count: Number(data?.confirmed_count) || parsedIds.data.length };
}

export async function cancelAssistantAction(supabase, actorId, pendingId) {
  const parsedIdResult = z.string().uuid().safeParse(pendingId);
  if (!parsedIdResult.success) throw Object.assign(new Error('معرف المعاينة غير صالح.'), { status: 400 });
  const parsedId = parsedIdResult.data;
  const { data, error } = await withAssistantDbTimeout(supabase.from('assistant_pending_actions')
    .update({ canceled_at: new Date().toISOString() })
    .eq('id', parsedId).eq('actor_id', actorId).is('confirmed_at', null).is('canceled_at', null)
    .select('id').maybeSingle());
  if (error) throw error;
  if (!data) throw Object.assign(new Error('المعاينة غير موجودة أو انتهت صلاحيتها.'), { status: 404 });
  return { ok: true };
}

export async function getAssistantContext(supabase) {
  const [categories, settings] = await Promise.all([getCachedCategories(supabase), loadSiteSettings(supabase)]);
  return {
    categories,
    editable_settings: editableSettingsContext,
    settings,
  };
}

export const assistantToolDefinitions = toolDefinitions.map((tool) => ({
  type: 'function',
  function: tool,
}));

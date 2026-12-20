import { z } from 'zod';

const ASSISTANT_DB_TIMEOUT_MS = 5000;
const CONTEXT_CACHE_TTL_MS = 60_000;
const sizeAvailabilitySchema = z.union([
  z.array(z.object({ size: z.string().trim().max(80), available: z.boolean() }).strict())
    .max(30)
    .transform((entries) => Object.fromEntries(entries.map(({ size, available }) => [size, available]))),
  z.record(z.string().max(80), z.boolean()),
]);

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
  get_site_settings: z.object({ section: z.enum(['storefront', 'content', 'loyalty', 'wheel']).optional() }).strict(),
  create_product_draft: z.object({
    name: shortText(160),
    price: z.number().finite().min(0).max(10_000_000),
    description: z.string().trim().max(4000).default(''),
    category_id: shortText(160),
    stock: z.number().int().min(0).max(1_000_000),
    image_urls: z.array(webUrl).min(1),
    video_url: webUrl.optional(),
    original_price: z.number().finite().min(0).max(10_000_000).optional(),
    product_type: shortText(100).optional(),
    badge: z.string().trim().max(80).optional(),
    color_name: z.string().trim().max(100).optional(),
    sizes: z.array(z.object({ name: shortText(80), available: z.boolean() }).strict()).max(30).optional(),
    colors: z.array(z.object({
      name: shortText(80),
      available: z.boolean(),
      image: z.union([z.literal(''), webUrl]).optional(),
      customColor: z.string().trim().max(40).optional(),
      images: z.array(webUrl).max(30).optional(),
      media: z.array(z.object({ type: z.enum(['image', 'video']), url: webUrl }).strict()).max(30).optional(),
      sizeAvailability: sizeAvailabilitySchema.optional(),
    }).strict()).max(30).optional(),
  }).strict(),
  publish_product: z.object({ product_id: z.number().int().positive() }).strict(),
  update_product: z.object({
    product_id: z.number().int().positive(),
    name: shortText(160).optional(),
    nameAr: shortText(160).optional(),
    price: z.number().finite().min(0).max(10_000_000).optional(),
    originalPrice: z.number().finite().min(0).max(10_000_000).optional(),
    description: z.string().trim().max(4000).optional(),
    category_id: shortText(160).optional(),
    productType: shortText(100).optional(),
    colorName: z.string().trim().max(100).optional(),
    badge: z.string().trim().max(80).optional(),
    stock: z.number().int().min(0).max(1_000_000).optional(),
    is_active: z.boolean().optional(),
    isArchived: z.boolean().optional(),
    sizes: z.array(z.object({ name: shortText(80), available: z.boolean() }).strict()).max(30).optional(),
    colors: z.array(z.object({
      name: shortText(80),
      available: z.boolean(),
      image: z.union([z.literal(''), webUrl]).optional(),
      customColor: z.string().trim().max(40).optional(),
      images: z.array(webUrl).max(30).optional(),
      media: z.array(z.object({ type: z.enum(['image', 'video']), url: webUrl }).strict()).max(30).optional(),
      sizeAvailability: sizeAvailabilitySchema.optional(),
    }).strict()).max(30).optional(),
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
  create_category: z.object({ name: shortText(100) }).strict(),
  rename_category: z.object({ name: shortText(100), new_name: shortText(100) }).strict(),
  delete_category: z.object({ name: shortText(100) }).strict(),
  list_orders: z.object({
    status: z.enum(['new', 'cancelled', 'postponed', 'delivered', 'exchanged']).optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }).strict(),
  update_order_status: z.object({
    order_id: z.number().int().positive(),
    status: z.enum(['new', 'cancelled', 'postponed', 'delivered', 'exchanged']),
  }).strict(),
  update_order_details: z.object({
    order_id: z.number().int().positive(),
    customer_name: shortText(120).optional(),
    customer_phone: shortText(40).optional(),
    customer_address: shortText(500).optional(),
    region: shortText(120).optional(),
  }).strict().refine((data) => Object.keys(data).some((key) => key !== 'order_id'), 'أدخل تفصيلاً واحداً على الأقل للتعديل.'),
  get_admin_activity: z.object({
    kind: z.enum(['all', 'comments', 'likes', 'saves', 'feedback']).default('all'),
    limit: z.number().int().min(1).max(100).default(30),
  }).strict(),
  moderate_product_comment: z.object({ comment_id: z.string().uuid(), approved: z.boolean() }).strict(),
  delete_product_comment: z.object({ comment_id: z.string().uuid() }).strict(),
  update_store_content: z.object({
    key: z.enum([
      'offersEnabled', 'productTypes', 'productTypeCovers', 'storeLogo', 'whatsappNumber', 'feedbackEmail',
      'tutorialsConfigured', 'reelsConfigured', 'tutorials', 'reels', 'collectionVideo', 'policies',
      'collections', 'hero', 'story',
    ]),
    value: z.unknown(),
  }).strict(),
  update_loyalty_config: z.object({ value: z.unknown() }).strict(),
  update_wheel_config: z.object({ value: z.unknown() }).strict(),
  prepare_store_notification: z.object({
    title: z.string().trim().max(80).default('Moon Face'),
    message: shortText(500),
  }).strict(),
  undo_last_change: z.object({}).strict(),
};

const toolDefinitions = [
  { name: 'get_store_summary', description: 'عرض ملخص المبيعات والطلبات والمخزون المنخفض للفترة المحددة.', parameters: { type: 'object', properties: { period: { type: 'string', enum: ['7d', '30d', '90d'] } }, required: ['period'], additionalProperties: false } },
  { name: 'search_products', description: 'البحث في المنتجات بالاسم أو الوصف أو التصنيف. أعد كل تفاصيل المنتجات المطابقة بما فيها الصور والألوان والأسعار والمخزون والتصنيف.', parameters: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false } },
  { name: 'list_products', description: 'عرض تفاصيل المنتجات بما فيها روابط الصور والوسائط والألوان والأسعار والوصف والمخزون والحالة والتصنيف. استخدمها لقراءة كتالوج المتجر، ويمكن تحديد status أو limit إذا طلب المالك ذلك.', parameters: { type: 'object', properties: { status: { type: 'string', enum: ['draft', 'published'] }, limit: { type: 'integer' } }, additionalProperties: false } },
  { name: 'list_categories', description: 'عرض التصنيفات المتاحة ومعرفاتها الحالية.' },
  { name: 'get_site_settings', description: 'قراءة إعدادات الواجهة أو المحتوى أو الولاء أو عجلة الحظ الحالية.', parameters: { type: 'object', properties: { section: { type: 'string', enum: ['storefront', 'content', 'loyalty', 'wheel'] } }, additionalProperties: false } },
  { name: 'create_product_draft', description: 'اقتراح إنشاء مسودة منتج بكل التفاصيل: الأسعار والخصم والنوع والشارة والألوان والمقاسات والوسائط.', parameters: { type: 'object', properties: { name: { type: 'string' }, price: { type: 'number' }, description: { type: 'string' }, category_id: { type: 'string' }, stock: { type: 'integer' }, image_urls: { type: 'array', items: { type: 'string' } }, video_url: { type: 'string' }, original_price: { type: 'number' }, product_type: { type: 'string' }, badge: { type: 'string' }, color_name: { type: 'string' }, sizes: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, available: { type: 'boolean' } }, required: ['name', 'available'] } }, colors: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, available: { type: 'boolean' }, image: { type: 'string' }, customColor: { type: 'string' }, images: { type: 'array', items: { type: 'string' } }, media: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['image', 'video'] }, url: { type: 'string' } }, required: ['type', 'url'] } }, sizeAvailability: { type: 'array', items: { type: 'object', properties: { size: { type: 'string' }, available: { type: 'boolean' } }, required: ['size', 'available'] } } }, required: ['name', 'available'] } } }, required: ['name', 'price', 'description', 'category_id', 'stock', 'image_urls'], additionalProperties: false } },
  { name: 'publish_product', description: 'اقتراح نشر مسودة منتج بعد معاينة التغيير.', parameters: { type: 'object', properties: { product_id: { type: 'integer' } }, required: ['product_id'], additionalProperties: false } },
  { name: 'update_product', description: 'اقتراح تعديل كل تفاصيل المنتج المدعومة، بما فيها الاسم والسعر والخصم والوصف والتصنيف والنوع والمخزون والشارة والألوان والمقاسات والأرشفة.', parameters: { type: 'object', properties: { product_id: { type: 'integer' }, name: { type: 'string' }, nameAr: { type: 'string' }, price: { type: 'number' }, originalPrice: { type: 'number' }, description: { type: 'string' }, category_id: { type: 'string' }, productType: { type: 'string' }, colorName: { type: 'string' }, badge: { type: 'string' }, stock: { type: 'integer' }, is_active: { type: 'boolean' }, isArchived: { type: 'boolean' }, sizes: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, available: { type: 'boolean' } }, required: ['name', 'available'] } }, colors: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, available: { type: 'boolean' }, image: { type: 'string' }, customColor: { type: 'string' }, images: { type: 'array', items: { type: 'string' } }, media: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['image', 'video'] }, url: { type: 'string' } }, required: ['type', 'url'] } }, sizeAvailability: { type: 'array', items: { type: 'object', properties: { size: { type: 'string' }, available: { type: 'boolean' } }, required: ['size', 'available'] } } }, required: ['name', 'available'] } } }, required: ['product_id'], additionalProperties: false } },
  { name: 'attach_product_media', description: 'اقتراح إرفاق صور أو فيديو إلى منتج.', parameters: { type: 'object', properties: { product_id: { type: 'integer' }, media_urls: { type: 'array', items: { type: 'string' } }, set_main_url: { type: 'string' } }, required: ['product_id', 'media_urls'], additionalProperties: false } },
  { name: 'update_banner', description: 'اقتراح تحديث صورة/فيديو ومحتوى بانر الواجهة الرئيسية.', parameters: { type: 'object', properties: { slot: { type: 'string', enum: ['hero'] }, media_url: { type: 'string' }, media_type: { type: 'string', enum: ['image', 'video'] }, link_url: { type: 'string' }, headline: { type: 'string' }, subheadline: { type: 'string' } }, required: ['slot', 'media_url', 'media_type'], additionalProperties: false } },
  { name: 'update_site_setting', description: 'اقتراح تعديل إعداد storefront مسموح به فقط. أرسل value كسلسلة JSON لكائن الإعداد.', parameters: { type: 'object', properties: { key: { type: 'string', enum: ['promo_bar', 'contact', 'sections'] }, value: { type: 'string' } }, required: ['key', 'value'], additionalProperties: false } },
  { name: 'create_category', description: 'إنشاء تصنيف/نوع منتج جديد مع معاينة قبل الحفظ.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'rename_category', description: 'إعادة تسمية تصنيف/نوع منتج وتحديث المنتجات المرتبطة به بعد التأكيد.', parameters: { type: 'object', properties: { name: { type: 'string' }, new_name: { type: 'string' } }, required: ['name', 'new_name'], additionalProperties: false } },
  { name: 'delete_category', description: 'حذف تصنيف/نوع منتج غير مستخدم من إعدادات المتجر بعد التأكيد.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'list_orders', description: 'قراءة الطلبات وتفاصيلها، مع مرشح حالة وحد أقصى اختياري.', parameters: { type: 'object', properties: { status: { type: 'string', enum: ['new', 'cancelled', 'postponed', 'delivered', 'exchanged'] }, limit: { type: 'integer' } }, additionalProperties: false } },
  { name: 'update_order_status', description: 'اقتراح تغيير حالة طلب؛ لا يتغير حتى تأكيد المالك.', parameters: { type: 'object', properties: { order_id: { type: 'integer' }, status: { type: 'string', enum: ['new', 'cancelled', 'postponed', 'delivered', 'exchanged'] } }, required: ['order_id', 'status'], additionalProperties: false } },
  { name: 'update_order_details', description: 'اقتراح تعديل اسم العميل أو هاتفه أو عنوانه أو منطقته في الطلب بعد معاينة التغيير.', parameters: { type: 'object', properties: { order_id: { type: 'integer' }, customer_name: { type: 'string' }, customer_phone: { type: 'string' }, customer_address: { type: 'string' }, region: { type: 'string' } }, required: ['order_id'], additionalProperties: false } },
  { name: 'get_admin_activity', description: 'قراءة تفاعلات العملاء: التعليقات والإعجابات والحفظ ورسائل المتجر.', parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['all', 'comments', 'likes', 'saves', 'feedback'] }, limit: { type: 'integer' } }, additionalProperties: false } },
  { name: 'moderate_product_comment', description: 'اقتراح اعتماد تعليق منتج أو إخفائه بعد تأكيد المالك.', parameters: { type: 'object', properties: { comment_id: { type: 'string' }, approved: { type: 'boolean' } }, required: ['comment_id', 'approved'], additionalProperties: false } },
  { name: 'delete_product_comment', description: 'اقتراح حذف تعليق مع حفظ حالته السابقة لسجل المراجعة والتراجع.', parameters: { type: 'object', properties: { comment_id: { type: 'string' } }, required: ['comment_id'], additionalProperties: false } },
  { name: 'update_store_content', description: 'اقتراح تعديل حقل محدد من محتوى الواجهة. value نص يحتوي JSON عند تعديل قيمة غير نصية (مثال: "true" أو "[\\"عبايات\\"]" أو "{\\"title\\":\\"نص\\"}").', parameters: { type: 'object', properties: { key: { type: 'string', enum: ['offersEnabled', 'productTypes', 'productTypeCovers', 'storeLogo', 'whatsappNumber', 'feedbackEmail', 'tutorialsConfigured', 'reelsConfigured', 'tutorials', 'reels', 'collectionVideo', 'policies', 'collections', 'hero', 'story'] }, value: { type: 'string' } }, required: ['key', 'value'], additionalProperties: false } },
  { name: 'update_loyalty_config', description: 'اقتراح تعديل قواعد كسب واستبدال نقاط الولاء والحملات. أرسل value كسلسلة JSON لكائن الإعداد.', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } },
  { name: 'update_wheel_config', description: 'اقتراح تعديل عجلة الحظ والشرائح والجوائز والاحتمالات. أرسل value كسلسلة JSON لكائن الإعداد.', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } },
  { name: 'prepare_store_notification', description: 'إنشاء معاينة إشعار لجميع المشتركين؛ لن يرسل إلا بعد تأكيد المالك.', parameters: { type: 'object', properties: { title: { type: 'string' }, message: { type: 'string' } }, required: ['message'], additionalProperties: false } },
  { name: 'undo_last_change', description: 'اقتراح التراجع عن آخر تعديل مسجل؛ يتطلب تأكيداً.' },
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

const contentUrl = z.string().trim().max(2048).refine((value) => value === ''
  || value.startsWith('/') && !value.startsWith('//')
  || assistantWebUrl.safeParse(value).success, 'أدخل رابطاً آمناً صالحاً.');
const mediaEntrySchema = z.object({
  type: z.enum(['image', 'video']),
  url: contentUrl,
}).strict();
const contentSchemas = {
  offersEnabled: z.boolean(),
  productTypes: z.array(shortText(100)).max(100).refine((values) => new Set(values.map((value) => value.toLocaleLowerCase())).size === values.length, 'أسماء التصنيفات يجب أن تكون فريدة.'),
  productTypeCovers: z.record(z.string().trim().min(1).max(100), z.object({
    image: contentUrl,
    positionX: z.number().min(0).max(100),
    positionY: z.number().min(0).max(100),
    zoom: z.number().min(100).max(180),
  }).strict()),
  storeLogo: contentUrl,
  whatsappNumber: z.string().trim().max(32).regex(/^(?:\+?[0-9][0-9\s()-]{4,30})?$/),
  feedbackEmail: z.union([z.literal(''), z.string().email().max(254)]),
  tutorialsConfigured: z.boolean(),
  reelsConfigured: z.boolean(),
  tutorials: z.object({
    title: z.string().trim().max(120),
    entries: z.array(z.object({
      type: z.enum(['image', 'video']),
      url: contentUrl,
      title: z.string().trim().max(180),
      description: z.string().trim().max(1000),
    }).strict()).max(100),
  }).strict(),
  reels: z.object({
    title: z.string().trim().max(120),
    entries: z.array(z.object({
      id: shortText(160),
      url: assistantWebUrl,
      productId: z.number().int().positive(),
      caption: z.string().trim().max(500),
    }).strict()).max(100),
  }).strict(),
  collectionVideo: z.object({ url: contentUrl, hidden: z.boolean() }).strict(),
  policies: z.object({
    delivery: z.string().trim().max(5000),
    exchange: z.string().trim().max(5000),
    returns: z.string().trim().max(5000),
  }).strict(),
  collections: z.array(z.object({
    title: z.string().trim().max(120),
    titleAr: z.string().trim().max(120),
    subtitle: z.string().trim().max(300),
    image: contentUrl,
    items: z.string().trim().max(2000),
  }).strict()).max(50),
  hero: z.object({
    eyebrow: z.string().trim().max(180),
    titleLine1: z.string().trim().max(180),
    titleLine2: z.string().trim().max(180),
    titleLine3: z.string().trim().max(180),
    description: z.string().trim().max(2000),
    primaryButton: z.string().trim().max(120),
    linkUrl: z.union([z.literal(''), assistantWebUrl]).optional(),
    image: contentUrl,
    media: z.array(mediaEntrySchema).max(30),
  }).strict(),
  story: z.object({
    eyebrow: z.string().trim().max(180),
    title: z.string().trim().max(180),
    highlight: z.string().trim().max(180),
    description: z.string().trim().max(2000),
    image: contentUrl,
    secondaryImage: contentUrl,
    features: z.array(z.object({
      title: z.string().trim().max(180),
      description: z.string().trim().max(1000),
    }).strict()).max(20),
  }).strict(),
};

function parseJsonSchemaValue(schema, value) {
  const direct = schema.safeParse(value);
  if (direct.success) return direct.data;
  if (typeof value !== 'string') return schema.parse(value);
  try {
    return schema.parse(JSON.parse(value));
  } catch {
    return schema.parse(value);
  }
}

function parseStoreContentValue(key, value) {
  return parseJsonSchemaValue(contentSchemas[key], value);
}

const loyaltyConfigSchema = z.object({
  pointsPerCurrency: z.number().finite().min(0).max(1000),
  currencyValuePerPoint: z.number().finite().min(0.0001).max(100),
  campaigns: z.array(z.object({
    id: shortText(100),
    label: shortText(120),
    matchField: z.enum(['productType', 'category', 'name']),
    matchValue: shortText(160),
    multiplier: z.number().finite().min(1).max(100),
    startsAt: z.string().datetime().optional(),
    endsAt: z.string().datetime().optional(),
  }).strict()).max(100),
}).strict();

const wheelConfigSchema = z.object({
  enabled: z.boolean(),
  slices: z.array(z.object({
    id: shortText(100),
    label: shortText(120),
    probability: z.number().finite().positive().max(100),
    rewardType: z.enum(['discount', 'points', 'none']),
    rewardValue: z.number().finite().min(0).max(100_000),
    color: z.string().regex(/^#[0-9a-f]{6}$/i),
  }).strict()).min(2).max(12).refine((slices) => Math.abs(slices.reduce((sum, slice) => sum + slice.probability, 0) - 100) <= 0.01, 'مجموع احتمالات العجلة يجب أن يساوي 100%.'),
}).strict().refine((config) => config.slices.every((slice) => (
  slice.rewardType !== 'discount' || slice.rewardValue <= 100
) && (
  slice.rewardType !== 'points' || Number.isInteger(slice.rewardValue) && slice.rewardValue >= 1
)), 'قيمة الجائزة غير صالحة.');

const actionTypes = new Set([
  'create_product_draft',
  'publish_product',
  'update_product',
  'attach_product_media',
  'update_banner',
  'update_site_setting',
  'create_category',
  'rename_category',
  'delete_category',
  'update_order_status',
  'update_order_details',
  'moderate_product_comment',
  'delete_product_comment',
  'update_store_content',
  'update_loyalty_config',
  'update_wheel_config',
  'send_store_notification',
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
  const names = [...new Set([
    ...catalog.map((product) => String(product.category || '').trim()),
    ...catalog.map((product) => String(product.productType || '').trim()),
  ].filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return names.map((name) => ({ id: name, name }));
}

async function loadStoreValue(supabase, key) {
  const { data, error } = await withAssistantDbTimeout(
    supabase.from('store_settings').select('value').eq('key', key).maybeSingle(),
  );
  if (error) throw error;
  return data?.value ?? null;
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
  const [catalog, siteContent] = await Promise.all([
    loadCatalog(supabase),
    loadStoreValue(supabase, 'site_content'),
  ]);
  const declared = Array.isArray(siteContent?.productTypes) ? siteContent.productTypes : [];
  const categories = [...new Map([
    ...categoryEntries(catalog),
    ...declared.filter((name) => typeof name === 'string' && name.trim()).map((name) => ({ id: name, name })),
  ].map((category) => [category.id, category])).values()].sort((a, b) => a.name.localeCompare(b.name));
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
    storeValues: {},
    orderStates: {},
    orderDetailsStates: {},
    commentStates: {},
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
    } else if (targetTable === 'store_settings' && typeof targetId === 'string') {
      state.storeValues[targetId] = nextState;
    } else if (targetTable === 'site_settings' && typeof targetId === 'string' && nextState) {
      const current = state.settings.find((setting) => setting.key === targetId);
      const updated = { key: targetId, ...nextState, updated_at: action.created_at };
      if (current) Object.assign(current, updated);
      else state.settings.push(updated);
    } else if (targetTable === 'orders' && typeof targetId === 'string') {
      if (action.action_type === 'update_order_details') state.orderDetailsStates[targetId] = nextState;
      else state.orderStates[targetId] = nextState;
    } else if (targetTable === 'product_comments' && typeof targetId === 'string') {
      state.commentStates[targetId] = nextState;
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
  const colors = (Array.isArray(product.colors) ? product.colors : []).map((color) => ({
    name: String(color.name || ''),
    available: color.available !== false,
    image: typeof color.image === 'string' ? color.image : '',
    images: Array.isArray(color.images) ? color.images.filter((url) => typeof url === 'string') : [],
    media: Array.isArray(color.media)
      ? color.media.filter((media) => media && typeof media.url === 'string').map(({ type, url }) => ({ type, url }))
      : [],
  }));
  const images = Array.isArray(product.images)
    ? product.images.map((image) => typeof image === 'string'
      ? image
      : image && typeof image.img === 'string' ? { color: image.color || '', img: image.img } : null).filter(Boolean)
    : [];
  const media = Array.isArray(product.media)
    ? product.media.filter((item) => item && typeof item.url === 'string').map(({ type, url }) => ({ type, url }))
    : [];
  return {
    id: product.id ?? null,
    name: String(product.name || product.nameAr || ''),
    price: product.price ?? null,
    originalPrice: product.originalPrice ?? null,
    description: String(product.description || ''),
    stock: Number.isInteger(product.stock) ? product.stock : null,
    status: product.status || 'published',
    category_id: product.category_id ?? product.category ?? null,
    productType: product.productType ?? null,
    isArchived: Boolean(product.isArchived),
    image: typeof product.image === 'string' ? product.image : '',
    images,
    media,
    colors,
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

function categoriesFrom(catalog, siteContent) {
  const declared = Array.isArray(siteContent?.productTypes) ? siteContent.productTypes : [];
  return [...new Map([
    ...categoryEntries(catalog),
    ...declared.filter((name) => typeof name === 'string' && name.trim()).map((name) => ({ id: name, name })),
  ].map((category) => [category.id, category])).values()];
}

function assertCategoryExists(catalog, categoryId, siteContent = {}) {
  if (!categoriesFrom(catalog, siteContent).some((category) => category.id === categoryId)) {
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

async function getWriteStoreValue(context, key) {
  const storeValues = context.batchState?.storeValues;
  if (storeValues && Object.hasOwn(storeValues, key)) return storeValues[key] || {};
  const value = await loadStoreValue(context.supabase, key);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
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

async function createStoreValuePending(context, actionType, key, nextValue, preview, currentValue) {
  const { supabase, actorId, batchState } = context;
  const storeValues = batchState?.storeValues;
  const hasStagedValue = storeValues && Object.hasOwn(storeValues, key);
  const previous = currentValue !== undefined
    ? currentValue
    : hasStagedValue ? storeValues[key] : await loadStoreValue(supabase, key);
  const pendingAction = await persistPending(supabase, actorId, actionType, {
    targetTable: 'store_settings',
    targetId: key,
    expectedState: previous,
    nextState: nextValue,
  }, preview, batchState);
  if (storeValues) storeValues[key] = nextValue;
  return { pending_action: pendingAction };
}

async function createOrderStatusPending(context, orderId, status) {
  const { supabase, actorId, batchState } = context;
  const key = String(orderId);
  let previous = batchState?.orderStates?.[key];
  if (previous === undefined) {
    const { data, error } = await withAssistantDbTimeout(
      supabase.from('orders').select('id,status').eq('id', orderId).maybeSingle(),
    );
    if (error) throw error;
    if (!data) throw new Error('لم يتم العثور على الطلب.');
    previous = { status: data.status };
  }
  const next = { status };
  const pendingAction = await persistPending(supabase, actorId, 'update_order_status', {
    targetTable: 'orders',
    targetId: key,
    expectedState: previous,
    nextState: next,
  }, { title: `تحديث حالة الطلب #${orderId}`, before: previous, after: next }, batchState);
  if (batchState?.orderStates) batchState.orderStates[key] = next;
  return { pending_action: pendingAction };
}

async function createOrderDetailsPending(context, orderId, changes) {
  const { supabase, actorId, batchState } = context;
  const key = String(orderId);
  let previous = batchState?.orderDetailsStates?.[key];
  if (previous === undefined) {
    const { data, error } = await withAssistantDbTimeout(
      supabase.from('orders').select('customer_name,customer_phone,customer_address,region').eq('id', orderId).maybeSingle(),
    );
    if (error) throw error;
    if (!data) throw new Error('لم يتم العثور على الطلب.');
    previous = data;
  }
  const next = { ...previous, ...changes };
  const pendingAction = await persistPending(supabase, actorId, 'update_order_details', {
    targetTable: 'orders',
    targetId: key,
    expectedState: previous,
    nextState: next,
  }, { title: `تحديث تفاصيل الطلب #${orderId}`, before: previous, after: next }, batchState);
  if (batchState?.orderDetailsStates) batchState.orderDetailsStates[key] = next;
  return { pending_action: pendingAction };
}

async function createCommentPending(context, actionType, commentId, nextState, preview) {
  const { supabase, actorId, batchState } = context;
  let previous = batchState?.commentStates?.[commentId];
  if (previous === undefined) {
    const { data, error } = await withAssistantDbTimeout(
      supabase.from('product_comments').select('*').eq('id', commentId).maybeSingle(),
    );
    if (error) throw error;
    if (!data) throw new Error('لم يتم العثور على التعليق.');
    previous = data;
  }
  const pendingAction = await persistPending(supabase, actorId, actionType, {
    targetTable: 'product_comments',
    targetId: commentId,
    expectedState: previous,
    nextState,
  }, preview, batchState);
  if (batchState?.commentStates) batchState.commentStates[commentId] = nextState;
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
    const query = args.query.toLocaleLowerCase();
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
  if (name === 'list_categories') {
    const [catalog, siteContent] = await Promise.all([
      loadCatalog(supabase),
      getWriteStoreValue(context, 'site_content'),
    ]);
    return categoriesFrom(catalog, siteContent);
  }
  if (name === 'get_site_settings') {
    if (args.section === 'content') return { section: 'content', value: await getWriteStoreValue(context, 'site_content') };
    if (args.section === 'loyalty') return { section: 'loyalty', value: await loadStoreValue(supabase, 'loyalty_config') };
    if (args.section === 'wheel') return { section: 'wheel', value: await loadStoreValue(supabase, 'wheel_config') };
    const rows = await loadSiteSettings(supabase);
    return args.section ? rows.filter((row) => row.section === args.section) : rows;
  }
  if (name === 'list_orders') {
    let query = supabase.from('orders')
      .select('id,customer_name,customer_email,customer_phone,customer_address,region,payload,products_total,shipping_fee,payment_method,payment_status,currency,status,created_at')
      .order('created_at', { ascending: false }).limit(args.limit);
    if (args.status) query = query.eq('status', args.status);
    const { data, error } = await withAssistantDbTimeout(query);
    if (error) throw error;
    return data || [];
  }
  if (name === 'get_admin_activity') {
    const read = async (table, selection) => {
      const { data, error } = await withAssistantDbTimeout(
        supabase.from(table).select(selection).order('created_at', { ascending: false }).limit(args.limit),
      );
      if (error) throw error;
      return data || [];
    };
    if (args.kind === 'comments') return { comments: await read('product_comments', 'id,product_id,display_name,body,rating,is_approved,created_at') };
    if (args.kind === 'likes') return { likes: await read('product_likes', 'user_id,product_id,created_at') };
    if (args.kind === 'saves') return { saves: await read('product_saves', 'user_id,product_id,created_at') };
    if (args.kind === 'feedback') return { feedback: await read('store_feedback', 'id,kind,name,reply_email,message,created_at') };
    const [comments, likes, saves, feedback] = await Promise.all([
      read('product_comments', 'id,product_id,display_name,body,rating,is_approved,created_at'),
      read('product_likes', 'user_id,product_id,created_at'),
      read('product_saves', 'user_id,product_id,created_at'),
      read('store_feedback', 'id,kind,name,reply_email,message,created_at'),
    ]);
    return { comments, likes, saves, feedback };
  }
  if (name === 'create_product_draft') {
    const catalog = await getWriteCatalog(context);
    const siteContent = await getWriteStoreValue(context, 'site_content');
    const stagedActions = [];
    if (!categoriesFrom(catalog, siteContent).some((category) => category.id === args.category_id)) {
      const nextContent = {
        ...siteContent,
        productTypes: [...new Set([...(Array.isArray(siteContent.productTypes) ? siteContent.productTypes : []), args.category_id])],
      };
      const categoryResult = await createStoreValuePending(context, 'create_category', 'site_content', nextContent, {
        title: 'إضافة تصنيف جديد للمنتج',
        before: siteContent,
        after: nextContent,
      });
      stagedActions.push(categoryResult.pending_action);
    }
    const id = Math.max(0, ...catalog.map((product) => Number(product.id) || 0)) + 1;
    const media = args.image_urls.map((url) => ({ type: 'image', url }));
    if (args.video_url) media.push({ type: 'video', url: args.video_url });
    const colors = args.colors || [];
    const sizes = args.sizes || [];
    const product = {
      id, name: args.name, nameAr: args.name, category: args.category_id, description: args.description,
      price: args.price, originalPrice: args.original_price ?? args.price, stock: args.stock, status: 'draft',
      productType: args.product_type || '', colorName: args.color_name || '', rating: 0, reviews: 0, badge: args.badge || '', image: args.image_urls[0],
      images: args.image_urls.map((img) => ({ color: '', img })), media, sizes: [], colors: [],
    };
    product.colors = colors;
    product.sizes = sizes;
    const pending = await createCatalogPending(context, name, (current) => {
      if (current.some((item) => Number(item.id) === id)) throw new Error('تغيرت قائمة المنتجات. أعد المحاولة.');
      return [...current, product];
    }, { title: 'مسودة منتج جديدة', product }, catalog);
    return stagedActions.length
      ? { pending_actions: [...stagedActions, pending.pending_action] }
      : pending;
  }
  if (name === 'publish_product' || name === 'update_product' || name === 'attach_product_media') {
    const catalog = await getWriteCatalog(context);
    const index = productById(catalog, args.product_id);
    if (index < 0) throw new Error('لم يتم العثور على المنتج.');
    const before = catalog[index];
    const stagedActions = [];
    let after;
    let previewTitle;
    if (name === 'publish_product') {
      if (before.isArchived) throw new Error('لا يمكن نشر منتج مؤرشف؛ استعده من لوحة الإدارة أولاً.');
      if (before.status === 'published') throw new Error('المنتج منشور بالفعل.');
      after = { ...before, status: 'published' };
      previewTitle = 'نشر المنتج';
    } else if (name === 'update_product') {
      if (args.category_id) {
        const siteContent = await getWriteStoreValue(context, 'site_content');
        if (!categoriesFrom(catalog, siteContent).some((category) => category.id === args.category_id)) {
          const nextContent = {
            ...siteContent,
            productTypes: [...new Set([...(Array.isArray(siteContent.productTypes) ? siteContent.productTypes : []), args.category_id])],
          };
          const categoryResult = await createStoreValuePending(context, 'create_category', 'site_content', nextContent, {
            title: 'إضافة تصنيف جديد للمنتج',
            before: siteContent,
            after: nextContent,
          });
          stagedActions.push(categoryResult.pending_action);
        }
      }
      after = { ...before };
      if (args.name !== undefined) { after.name = args.name; after.nameAr = args.name; }
      if (args.nameAr !== undefined) after.nameAr = args.nameAr;
      if (args.price !== undefined) after.price = args.price;
      if (args.originalPrice !== undefined) after.originalPrice = args.originalPrice;
      if (args.description !== undefined) after.description = args.description;
      if (args.category_id !== undefined) after.category = args.category_id;
      if (args.productType !== undefined) after.productType = args.productType;
      if (args.colorName !== undefined) after.colorName = args.colorName;
      if (args.badge !== undefined) after.badge = args.badge;
      if (args.stock !== undefined) after.stock = args.stock;
      if (args.is_active !== undefined) after.status = args.is_active ? 'published' : 'draft';
      if (args.isArchived !== undefined) after.isArchived = args.isArchived;
      if (args.sizes !== undefined) after.sizes = args.sizes;
      if (args.colors !== undefined) after.colors = args.colors;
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
    const productResult = await createCatalogPending(context, name, (current) => {
      const currentIndex = productById(current, args.product_id);
      if (currentIndex < 0) throw new Error('لم يتم العثور على المنتج.');
      const updated = [...current];
      updated[currentIndex] = after;
      return updated;
    }, { title: previewTitle, before, after }, catalog);
    return stagedActions.length
      ? { pending_actions: [...stagedActions, productResult.pending_action] }
      : productResult;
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
    const value = parseJsonSchemaValue(settingSchemas[args.key], args.value);
    const settings = batchState?.settings || await loadSiteSettings(supabase);
    const current = settings.find((setting) => setting.key === args.key)?.value;
    return createSettingPending(context, name, args.key, value, {
      title: 'تحديث إعدادات المتجر', key: args.key, before: current, after: value,
    });
  }
  if (name === 'create_category' || name === 'rename_category' || name === 'delete_category') {
    const [catalog, siteContent] = await Promise.all([
      getWriteCatalog(context),
      getWriteStoreValue(context, 'site_content'),
    ]);
    const productTypes = Array.isArray(siteContent.productTypes) ? siteContent.productTypes : [];
    if (name === 'create_category') {
      if (productTypes.some((type) => type.toLocaleLowerCase() === args.name.toLocaleLowerCase())) {
        throw new Error('هذا التصنيف موجود بالفعل.');
      }
      const nextContent = { ...siteContent, productTypes: [...productTypes, args.name] };
      return createStoreValuePending(context, name, 'site_content', nextContent, {
        title: 'إنشاء تصنيف جديد', before: siteContent, after: nextContent,
      });
    }
    if (!productTypes.includes(args.name) && !catalog.some((product) => product.category === args.name || product.productType === args.name)) {
      throw new Error('لم يتم العثور على هذا التصنيف.');
    }
    if (name === 'delete_category') {
      if (catalog.some((product) => product.category === args.name || product.productType === args.name)) {
        throw new Error('لا يمكن حذف تصنيف مستخدم من المنتجات. انقل المنتجات إلى تصنيف آخر أولاً.');
      }
      const covers = { ...(siteContent.productTypeCovers || {}) };
      delete covers[args.name];
      const nextContent = {
        ...siteContent,
        productTypes: productTypes.filter((type) => type !== args.name),
        productTypeCovers: covers,
      };
      return createStoreValuePending(context, name, 'site_content', nextContent, {
        title: 'حذف تصنيف غير مستخدم', before: siteContent, after: nextContent,
      });
    }
    if (args.name === args.new_name) throw new Error('اكتب اسماً جديداً مختلفاً.');
    if (productTypes.some((type) => type.toLocaleLowerCase() === args.new_name.toLocaleLowerCase() && type !== args.name)) {
      throw new Error('يوجد تصنيف بهذا الاسم بالفعل.');
    }
    const renamedTypes = productTypes.map((type) => type === args.name ? args.new_name : type);
    const covers = { ...(siteContent.productTypeCovers || {}) };
    if (Object.hasOwn(covers, args.name)) {
      covers[args.new_name] = covers[args.name];
      delete covers[args.name];
    }
    const nextContent = { ...siteContent, productTypes: renamedTypes, productTypeCovers: covers };
    const staged = [];
    if (productTypes.includes(args.name)) {
      staged.push((await createStoreValuePending(context, name, 'site_content', nextContent, {
        title: 'إعادة تسمية التصنيف', before: siteContent, after: nextContent,
      })).pending_action);
    }
    const changedCatalog = catalog.map((product) => ({
      ...product,
      ...(product.category === args.name ? { category: args.new_name } : {}),
      ...(product.productType === args.name ? { productType: args.new_name } : {}),
    }));
    if (changedCatalog.some((product, index) => product !== catalog[index])) {
      staged.push((await createCatalogPending(context, name, () => changedCatalog, {
        title: 'تحديث منتجات التصنيف المعاد تسميته',
        before: catalog.filter((product) => product.category === args.name || product.productType === args.name),
        after: changedCatalog.filter((product) => product.category === args.new_name || product.productType === args.new_name),
      }, catalog)).pending_action);
    }
    return { pending_actions: staged };
  }
  if (name === 'update_order_status') return createOrderStatusPending(context, args.order_id, args.status);
  if (name === 'update_order_details') {
    const { order_id: orderId, ...changes } = args;
    return createOrderDetailsPending(context, orderId, changes);
  }
  if (name === 'moderate_product_comment' || name === 'delete_product_comment') {
    const previous = batchState?.commentStates?.[args.comment_id];
    let comment = previous;
    if (comment === undefined) {
      const { data, error } = await withAssistantDbTimeout(
        supabase.from('product_comments').select('*').eq('id', args.comment_id).maybeSingle(),
      );
      if (error) throw error;
      comment = data;
    }
    if (!comment) throw new Error('لم يتم العثور على التعليق.');
    if (name === 'moderate_product_comment') {
      const next = { ...comment, is_approved: args.approved };
      return createCommentPending(context, name, args.comment_id, next, {
        title: args.approved ? 'اعتماد تعليق العميل' : 'إخفاء تعليق العميل',
        before: comment,
        after: next,
      });
    }
    return createCommentPending(context, name, args.comment_id, null, {
      title: 'حذف تعليق العميل',
      before: comment,
      after: null,
    });
  }
  if (name === 'update_store_content') {
    const value = parseStoreContentValue(args.key, args.value);
    const content = await getWriteStoreValue(context, 'site_content');
    const next = { ...content, [args.key]: value };
    return createStoreValuePending(context, name, 'site_content', next, {
      title: `تحديث محتوى المتجر: ${args.key}`,
      before: content[args.key] ?? null,
      after: value,
    });
  }
  if (name === 'update_loyalty_config' || name === 'update_wheel_config') {
    const key = name === 'update_loyalty_config' ? 'loyalty_config' : 'wheel_config';
    const value = parseJsonSchemaValue(name === 'update_loyalty_config' ? loyaltyConfigSchema : wheelConfigSchema, args.value);
    const current = await loadStoreValue(supabase, key);
    return createStoreValuePending(context, name, key, value, {
      title: name === 'update_loyalty_config' ? 'تحديث قواعد الولاء والحملات' : 'تحديث شرائح وجوائز عجلة الحظ',
      before: current,
      after: value,
    }, current);
  }
  if (name === 'prepare_store_notification') {
    const pendingAction = await persistPending(supabase, actorId, 'send_store_notification', {
      targetTable: 'notifications',
      targetId: 'broadcast',
      title: args.title,
      message: args.message,
    }, {
      title: 'إرسال إشعار لجميع المشتركين',
      message: args.message,
      irreversible: true,
    }, batchState);
    return { pending_action: pendingAction };
  }
  if (name === 'undo_last_change') {
    const { data: latest, error } = await withAssistantDbTimeout(supabase.from('change_logs')
      .select('id,action_type,target_table,target_id,previous_state,new_state,created_at')
      .eq('actor_id', actorId).is('undone_at', null).neq('action_type', 'undo').neq('action_type', 'notification_sent')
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

export async function confirmAssistantAction(supabase, actorId, pendingId, options = {}) {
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
  if (pending.action_type === 'send_store_notification') {
    if (typeof options.sendNotification !== 'function') {
      throw Object.assign(new Error('خدمة إرسال الإشعارات غير متاحة على الخادم.'), { status: 503 });
    }
    const confirmedAt = new Date().toISOString();
    const { data: claimed, error: claimError } = await withAssistantDbTimeout(
      supabase.from('assistant_pending_actions').update({ confirmed_at: confirmedAt })
        .eq('id', parsedId).eq('actor_id', actorId).is('confirmed_at', null).is('canceled_at', null)
        .select('id').maybeSingle(),
    );
    if (claimError) throw claimError;
    if (!claimed) throw Object.assign(new Error('تم استخدام معاينة الإشعار أو انتهت صلاحيتها.'), { status: 409 });
    const { data: changeLog, error: logError } = await withAssistantDbTimeout(supabase.from('change_logs').insert({
      actor_id: actorId,
      action_type: 'notification_sent',
      target_table: 'notifications',
      target_id: 'broadcast',
      previous_state: null,
      new_state: { title: pending.payload.title, message: pending.payload.message, status: 'sending' },
    }).select('id').single());
    if (logError) throw logError;
    let delivery;
    try {
      delivery = await options.sendNotification(pending.payload.title, pending.payload.message);
    } catch (error) {
      const { error: updateError } = await withAssistantDbTimeout(supabase.from('change_logs')
        .update({ new_state: { title: pending.payload.title, message: pending.payload.message, status: 'failed' } })
        .eq('id', changeLog.id).eq('actor_id', actorId));
      if (updateError) throw updateError;
      throw error;
    }
    const { error: updateError } = await withAssistantDbTimeout(supabase.from('change_logs')
      .update({ new_state: { title: pending.payload.title, message: pending.payload.message, status: 'sent', delivery } })
      .eq('id', changeLog.id).eq('actor_id', actorId));
    if (updateError) throw updateError;
    return { ok: true, preview: pending.preview, delivery };
  }
  if (pending.action_type === 'undo_last_change') {
    const { data, error: undoError } = await withAssistantDbTimeout(supabase.rpc('assistant_undo_last_change', {
      p_actor_id: actorId,
      p_change_id: pending.payload.changeId,
    }));
    if (undoError) throw undoError;
    if (!data) throw Object.assign(new Error('لا يوجد تغيير سابق يمكن التراجع عنه.'), { status: 409 });
  } else {
    const { targetTable, targetId, expectedState, nextState } = pending.payload;
    const allowedTarget = (
      targetTable === 'store_settings' && ['products', 'site_content', 'loyalty_config', 'wheel_config'].includes(targetId)
    ) || (
      targetTable === 'site_settings' && ['promo_bar', 'contact', 'sections', 'hero'].includes(targetId)
    ) || (
      targetTable === 'orders' && /^\d+$/.test(targetId)
    ) || (
      targetTable === 'product_comments' && z.string().uuid().safeParse(targetId).success
    );
    if (!allowedTarget) {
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

export async function confirmAssistantActions(supabase, actorId, pendingIds, options = {}) {
  const parsedIds = z.array(z.string().uuid()).min(1).max(50).safeParse(pendingIds);
  if (!parsedIds.success || new Set(parsedIds.data || []).size !== parsedIds.data?.length) {
    throw Object.assign(new Error('قائمة المعاينات غير صالحة.'), { status: 400 });
  }
  if (parsedIds.data.length === 1) return confirmAssistantAction(supabase, actorId, parsedIds.data[0], options);
  const { data: pendingActions, error: readError } = await withAssistantDbTimeout(
    supabase.from('assistant_pending_actions').select('id,action_type')
      .eq('actor_id', actorId).in('id', parsedIds.data),
  );
  if (readError) throw readError;
  if ((pendingActions || []).length !== parsedIds.data.length) {
    throw Object.assign(new Error('واحدة أو أكثر من المعاينات غير متاحة.'), { status: 409 });
  }
  if (pendingActions.some((action) => action.action_type === 'send_store_notification')) {
    const results = [];
    for (const id of parsedIds.data) {
      results.push(await confirmAssistantAction(supabase, actorId, id, options));
    }
    clearAssistantContextCache();
    return { ok: true, confirmed_count: results.length, results };
  }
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

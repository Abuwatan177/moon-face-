import assert from 'node:assert/strict';
import test from 'node:test';
import { assistantWebUrl, confirmAssistantAction, executeAssistantTool } from './assistantTools.js';

function fakeSupabase(catalog) {
  const pending = [];
  let liveWrites = 0;
  let catalogReads = 0;
  return {
    pending,
    get catalogReads() { return catalogReads; },
    get liveWrites() { return liveWrites; },
    from(table) {
      const query = {
        key: null,
        inserted: null,
        select() { return this; },
        abortSignal() { return this; },
        delete() { return this; },
        eq(key, value) { if (key === 'key') this.key = value; return this; },
        lt: async () => ({ error: null }),
        maybeSingle: async function () {
          if (table === 'store_settings' && this.key === 'products') catalogReads += 1;
          return { data: table === 'store_settings' && this.key === 'products' ? { value: catalog } : null, error: null };
        },
        insert(value) { this.inserted = value; if (table !== 'assistant_pending_actions') liveWrites += 1; return this; },
        single: async function () {
          pending.push(this.inserted);
          return { data: { id: '12edc105-e218-4f2a-8903-57d58f42dd1b', expires_at: new Date(Date.now() + 60_000).toISOString() }, error: null };
        },
      };
      return query;
    },
  };
}

test('create product draft returns a preview without mutating the live catalog', async () => {
  const catalog = [{ id: 1, name: 'حجاب', category: 'حجاب', price: 20, status: 'published' }];
  const original = structuredClone(catalog);
  const supabase = fakeSupabase(catalog);
  const result = await executeAssistantTool('create_product_draft', {
    name: 'منتج تجريبي',
    price: 35,
    description: 'وصف',
    category_id: 'حجاب',
    stock: 4,
    image_urls: ['https://cdn.example.com/image.webp'],
  }, { supabase, actorId: 'owner-id' });

  assert.equal(result.pending_action.preview.product.status, 'draft');
  assert.equal(supabase.pending.length, 1);
  assert.equal(supabase.pending[0].action_type, 'create_product_draft');
  assert.equal(supabase.liveWrites, 0);
  assert.deepEqual(catalog, original);
});

test('write tool rejects invalid input before touching storage', async () => {
  const supabase = fakeSupabase([]);
  await assert.rejects(
    executeAssistantTool('update_site_setting', { key: 'arbitrary', value: {} }, { supabase, actorId: 'owner-id' }),
    (error) => error.status === 400,
  );
  assert.equal(supabase.pending.length, 0);
  assert.equal(supabase.liveWrites, 0);
});

test('empty or generic product searches return the complete catalog with normalized fields', async () => {
  const catalog = [
    { id: 1, name: 'حجاب وردي', category: 'حجاب', price: 20, stock: 4, status: 'published' },
    { id: 2, nameAr: 'فستان', category_id: 'فساتين', price: 90, stock: 2, status: 'draft', isArchived: true },
  ];
  const supabase = fakeSupabase(catalog);
  for (const input of [
    {},
    { query: null },
    { query: '' },
    { query: 'كل المنتجات الموجودة بالمتجر' },
    { query: 'قائمة المنتجات' },
    { query: 'أسعار المنتجات' },
    { query: 'المنتجات كلها' },
  ]) {
    const result = await executeAssistantTool('search_products', input, { supabase, actorId: 'owner-id' });
    assert.deepEqual(result, [
      { id: 1, name: 'حجاب وردي', price: 20, stock: 4, status: 'published', category_id: 'حجاب', isArchived: false },
      { id: 2, name: 'فستان', price: 90, stock: 2, status: 'draft', category_id: 'فساتين', isArchived: true },
    ]);
  }
});

test('list_products supports optional status and limit while returning all products by default', async () => {
  const catalog = [
    { id: 1, name: 'حجاب وردي', category: 'حجاب', price: 20, stock: 4, status: 'published' },
    { id: 2, name: 'فستان', category: 'فساتين', price: 90, stock: 2, status: 'draft' },
  ];
  const supabase = fakeSupabase(catalog);
  const all = await executeAssistantTool('list_products', {}, { supabase, actorId: 'owner-id' });
  const drafts = await executeAssistantTool('list_products', { status: 'draft' }, { supabase, actorId: 'owner-id' });
  const limited = await executeAssistantTool('list_products', { limit: 1 }, { supabase, actorId: 'owner-id' });

  assert.equal(all.length, 2);
  assert.deepEqual(Object.keys(all[0]), ['id', 'name', 'price', 'stock', 'status', 'category_id', 'isArchived']);
  assert.deepEqual(drafts.map(({ id }) => id), [2]);
  assert.deepEqual(limited.map(({ id }) => id), [1]);
});

test('external links accept HTTP or HTTPS but reject unsafe schemes and credentials', () => {
  assert.equal(assistantWebUrl.parse('http://store.example.com/offers'), 'http://store.example.com/offers');
  assert.equal(assistantWebUrl.parse('https://cdn.example.com/image.webp'), 'https://cdn.example.com/image.webp');
  assert.throws(() => assistantWebUrl.parse('javascript:alert(1)'));
  assert.throws(() => assistantWebUrl.parse('https://user:password@example.com/image.png'));
});

test('banner preview preserves valid HTTP links and refuses invalid destinations', async () => {
  const supabase = fakeSupabase([]);
  const context = {
    supabase,
    actorId: 'owner-id',
    batchState: {
      batchId: 'f46b10a0-5034-47a2-9802-445b08a08e18',
      catalog: [],
      settings: [{ key: 'hero', section: 'storefront', value: {}, updated_at: new Date().toISOString() }],
      expiredActionsCleaned: false,
    },
  };
  const result = await executeAssistantTool('update_banner', {
    slot: 'hero',
    media_url: 'http://assets.example.com/banner.webp',
    media_type: 'image',
    link_url: 'http://store.example.com/offers',
  }, context);

  assert.equal(result.pending_action.preview.after.media[0].url, 'http://assets.example.com/banner.webp');
  assert.equal(result.pending_action.preview.after.linkUrl, 'http://store.example.com/offers');
  assert.equal(supabase.liveWrites, 0);
  await assert.rejects(
    executeAssistantTool('update_banner', {
      slot: 'hero',
      media_url: 'javascript:alert(1)',
      media_type: 'image',
    }, context),
    (error) => error.status === 400,
  );
  assert.equal(supabase.pending.length, 1);
});

test('product updates return a before/after preview and defer mutation', async () => {
  const catalog = [{ id: 8, name: 'منتج', nameAr: 'منتج', category: 'حجاب', price: 20, status: 'published' }];
  const original = structuredClone(catalog);
  const supabase = fakeSupabase(catalog);
  const result = await executeAssistantTool('update_product', { product_id: 8, price: 25 }, { supabase, actorId: 'owner-id' });

  assert.equal(result.pending_action.preview.before.price, 20);
  assert.equal(result.pending_action.preview.after.price, 25);
  assert.equal(supabase.pending.length, 1);
  assert.equal(supabase.liveWrites, 0);
  assert.deepEqual(catalog, original);
});

test('creating a product in a new category returns previews for both changes', async () => {
  const supabase = fakeSupabase([]);
  const result = await executeAssistantTool('create_product_draft', {
    name: 'منتج جديد',
    price: 45,
    category_id: 'عبايات',
    stock: 3,
    image_urls: ['https://cdn.example.com/product.webp'],
  }, { supabase, actorId: 'owner-id' });

  assert.deepEqual(result.pending_actions.map(({ type }) => type), ['create_category', 'create_product_draft']);
  assert.equal(result.pending_actions[0].preview.after.productTypes[0], 'عبايات');
  assert.equal(result.pending_actions[1].preview.product.status, 'draft');
  assert.equal(supabase.pending.length, 2);
  assert.equal(supabase.liveWrites, 0);
});

test('order status changes and store content updates are staged with before/after previews', async () => {
  const supabase = fakeSupabase([]);
  const context = {
    supabase,
    actorId: 'owner-id',
    batchState: {
      batchId: 'f46b10a0-5034-47a2-9802-445b08a08e18',
      catalog: [],
      settings: [],
      storeValues: { site_content: { offersEnabled: true } },
      orderStates: { '42': { status: 'new' } },
      orderDetailsStates: {
        '42': { customer_name: 'سارة', customer_phone: '0599000000', customer_address: 'رام الله', region: 'الوسط' },
      },
      expiredActionsCleaned: false,
    },
  };
  const order = await executeAssistantTool('update_order_status', { order_id: 42, status: 'delivered' }, context);
  const orderDetails = await executeAssistantTool('update_order_details', { order_id: 42, customer_address: 'البيرة' }, context);
  const content = await executeAssistantTool('update_store_content', { key: 'offersEnabled', value: 'false' }, context);
  const setting = await executeAssistantTool('update_site_setting', {
    key: 'promo_bar',
    value: JSON.stringify({ enabled: true, text: 'عرض اليوم', backgroundColor: '#563C2E', textColor: '#FFFFFF', linkUrl: '' }),
  }, context);
  const loyalty = await executeAssistantTool('update_loyalty_config', {
    value: JSON.stringify({ pointsPerCurrency: 1, currencyValuePerPoint: 0.01, campaigns: [] }),
  }, context);

  assert.deepEqual(order.pending_action.preview, {
    title: 'تحديث حالة الطلب #42',
    before: { status: 'new' },
    after: { status: 'delivered' },
  });
  assert.equal(orderDetails.pending_action.preview.before.customer_address, 'رام الله');
  assert.equal(orderDetails.pending_action.preview.after.customer_address, 'البيرة');
  assert.equal(content.pending_action.preview.after, false);
  assert.equal(setting.pending_action.preview.after.enabled, true);
  assert.equal(loyalty.pending_action.preview.after.pointsPerCurrency, 1);
  assert.equal(supabase.pending.length, 5);
  assert.equal(supabase.liveWrites, 0);
  await assert.rejects(
    executeAssistantTool('update_store_content', { key: 'storeLogo', value: 'javascript:alert(1)' }, context),
    (error) => error.status === 400,
  );
});

test('confirmed notification previews dispatch only after owner confirmation and are audited', async () => {
  const pendingAction = {
    id: '12edc105-e218-4f2a-8903-57d58f42dd1b',
    actor_id: 'owner-id',
    action_type: 'send_store_notification',
    payload: { title: 'عرض جديد', message: 'وصلت تشكيلة جديدة' },
    preview: { title: 'إرسال إشعار لجميع المشتركين' },
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    confirmed_at: null,
    canceled_at: null,
  };
  let dispatchCount = 0;
  const logs = [];
  const supabase = {
    from(table) {
      const filters = {};
      let operation = 'select';
      let value;
      const query = {
        select() { return this; },
        eq(field, expected) { filters[field] = expected; return this; },
        is() { return this; },
        update(next) { operation = 'update'; value = next; return this; },
        insert(next) { operation = 'insert'; value = next; return this; },
        maybeSingle: async () => {
          if (table === 'assistant_pending_actions' && operation === 'select') return { data: pendingAction, error: null };
          if (table === 'assistant_pending_actions' && operation === 'update') return { data: { id: pendingAction.id }, error: null };
          return { data: null, error: null };
        },
        single: async () => {
          logs.push(value);
          return { data: { id: 5 }, error: null };
        },
        then(resolve, reject) {
          if (table === 'change_logs' && operation === 'update') logs.push(value);
          return Promise.resolve({ error: null }).then(resolve, reject);
        },
      };
      return query;
    },
  };

  const preview = await executeAssistantTool('prepare_store_notification', {
    title: 'عرض جديد',
    message: 'وصلت تشكيلة جديدة',
  }, { supabase: fakeSupabase([]), actorId: 'owner-id' });
  assert.equal(preview.pending_action.type, 'send_store_notification');
  assert.equal(dispatchCount, 0);

  const confirmed = await confirmAssistantAction(supabase, 'owner-id', pendingAction.id, {
    sendNotification: async (title, message) => {
      dispatchCount += 1;
      assert.equal(title, 'عرض جديد');
      assert.equal(message, 'وصلت تشكيلة جديدة');
      return { sent: 4 };
    },
  });
  assert.equal(confirmed.delivery.sent, 4);
  assert.equal(dispatchCount, 1);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].action_type, 'notification_sent');
  assert.equal(logs[1].new_state.status, 'sent');
});

test('batch product previews chain expected states without rereading the catalog', async () => {
  const catalog = [
    { id: 8, name: 'منتج أول', nameAr: 'منتج أول', category: 'حجاب', price: 20, status: 'published' },
    { id: 9, name: 'منتج ثانٍ', nameAr: 'منتج ثانٍ', category: 'حجاب', price: 30, status: 'published' },
  ];
  const original = structuredClone(catalog);
  const supabase = fakeSupabase(catalog);
  const context = {
    supabase,
    actorId: 'owner-id',
    batchState: {
      batchId: 'f46b10a0-5034-47a2-9802-445b08a08e18',
      catalog: undefined,
      settings: [],
      expiredActionsCleaned: false,
    },
  };
  await executeAssistantTool('update_product', { product_id: 8, price: 25 }, context);
  await executeAssistantTool('update_product', { product_id: 9, price: 35 }, context);

  assert.equal(supabase.catalogReads, 1);
  assert.equal(supabase.pending.length, 2);
  assert.equal(supabase.pending[0].batch_id, context.batchState.batchId);
  assert.deepEqual(supabase.pending[1].payload.expectedState[0], { ...original[0], price: 25 });
  assert.deepEqual(supabase.pending[1].payload.nextState, [{ ...original[0], price: 25 }, { ...original[1], price: 35 }]);
  assert.equal(supabase.liveWrites, 0);
  assert.deepEqual(catalog, original);
});

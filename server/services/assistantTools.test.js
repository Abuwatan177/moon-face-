import assert from 'node:assert/strict';
import test from 'node:test';
import { assistantWebUrl, executeAssistantTool } from './assistantTools.js';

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

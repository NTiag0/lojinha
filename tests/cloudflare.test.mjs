import test from 'node:test';
import assert from 'node:assert/strict';
import { ENTITIES, dispatch, saveEntity, orderCreate, payOrder, cancelOrder,
  expectedCash, stock, entryCreate, restoreBackup, ensureExpenseCategories,
  round, uid, now } from '../cloudflare/business.js';

class MemoryStore {
  constructor() {
    this.records = Object.fromEntries(ENTITIES.map(kind => [kind, []]));
    this.conf = {company: 'Teste', expenseCategoriesVersion: 2};
    this.history = [];
  }
  async all(kind) { return structuredClone(this.records[kind]); }
  async get(kind, id) {
    const doc = this.records[kind].find(row => row.id === id);
    if (!doc) throw new Error('Registro não encontrado');
    return structuredClone(doc);
  }
  async put(kind, input) {
    const doc = structuredClone(input);
    doc.id ??= uid(); doc.createdAt ??= now(); doc.updatedAt = now();
    const index = this.records[kind].findIndex(row => row.id === doc.id);
    if (index < 0) this.records[kind].unshift(doc);
    else this.records[kind][index] = doc;
    return structuredClone(doc);
  }
  async settings() { return structuredClone(this.conf); }
  async saveSettings(conf) { this.conf = structuredClone(conf); }
  async restore(backup) {
    this.history.push({version: 1, records: structuredClone(this.records), settings: {...this.conf}});
    this.records = Object.fromEntries(ENTITIES.map(kind => [kind, []]));
    for (const [kind, rows] of Object.entries(backup.records)) for (const row of rows) await this.put(kind, row);
    this.conf = {...backup.settings};
  }
  async transaction(callback) {
    const before = structuredClone({records: this.records, conf: this.conf, history: this.history});
    try { return await callback(this); }
    catch (error) { Object.assign(this, before); throw error; }
  }
}

async function fixture() {
  const store = new MemoryStore();
  const product = await saveEntity(store, 'products', {name: 'Café', price: 10, cost: 4,
    stock: 10, trackStock: true, fractional: false});
  const method = await saveEntity(store, 'paymentMethods', {name: 'Dinheiro', active: true, fee: 0});
  const pix = await saveEntity(store, 'paymentMethods', {name: 'Pix', active: true, fee: 0});
  const supplier = await saveEntity(store, 'suppliers', {name: 'Fornecedor'});
  return {store, product, method, pix, supplier,
    order: (extra = {}) => orderCreate(store, {items: [{productId: product.id, qty: 2}], ...extra})};
}

test('Cloudflare preserves money rounding and partial payments with cash closing', async () => {
  assert.equal(round(2.5), 2); assert.equal(round(3.5), 4);
  const {store, product, method, order} = await fixture();
  const cash = await dispatch(store, '/api/cash/open', {opening: 50});
  let sale = await order({payments: [{value: 5, methodId: method.id}]});
  assert.equal(sale.total, 2000); assert.equal(sale.paid, 500);
  assert.equal((await store.get('products', product.id)).stock, 8);
  sale = await payOrder(store, sale.id, {value: 15, methodId: method.id});
  assert.equal(sale.paid, 2000); assert.equal(await expectedCash(store, cash), 7000);
  const closed = await dispatch(store, `/api/cash/${cash.id}/close`, {counted: 69});
  assert.equal(closed.difference, -100);
});

test('Cloudflare rolls back stock, movements, order and payments together', async () => {
  const {store, product, method, order} = await fixture();
  await assert.rejects(store.transaction(() => order({items: [
    {productId: product.id, qty: 8}, {productId: product.id, qty: 8}
  ]})), /Estoque insuficiente/);
  assert.equal((await store.get('products', product.id)).stock, 10);
  assert.equal(store.records.orders.length, 0);
  await assert.rejects(store.transaction(() => order({payments: [
    {value: 30, methodId: method.id}
  ]})), /Valor acima/);
  assert.equal((await store.get('products', product.id)).stock, 10);
  assert.equal(store.records.entries.length, 0);
});

test('Cloudflare quotes convert once and cancellation restores stock', async () => {
  const {store, product, order} = await fixture();
  const quote = await order({quote: true});
  assert.equal((await store.get('products', product.id)).stock, 10);
  await dispatch(store, `/api/orders/${quote.id}/convert`, {});
  assert.equal((await store.get('products', product.id)).stock, 8);
  await assert.rejects(dispatch(store, `/api/orders/${quote.id}/convert`, {}));
  await cancelOrder(store, quote.id);
  assert.equal((await store.get('products', product.id)).stock, 10);
  await assert.rejects(cancelOrder(store, quote.id));
});

test('Cloudflare refunds a sale into the current cash register', async () => {
  const {store, method, order} = await fixture();
  const first = await dispatch(store, '/api/cash/open', {opening: 0});
  const sale = await order({payments: [{value: 20, methodId: method.id}]});
  await dispatch(store, `/api/cash/${first.id}/close`, {counted: 20});
  const current = await dispatch(store, '/api/cash/open', {opening: 30});
  await cancelOrder(store, sale.id);
  assert.equal((await store.get('cash', first.id)).expected, 2000);
  assert.equal(await expectedCash(store, current), 1000);
  assert.equal(store.records.entries.length, 2);
});

test('Cloudflare receives and pays supplier purchases once', async () => {
  const {store, product, method, supplier} = await fixture();
  const purchase = await dispatch(store, '/api/purchases', {supplierId: supplier.id,
    items: [{productId: product.id, qty: 3, cost: 4}]});
  await dispatch(store, `/api/purchases/${purchase.id}/receive`, {});
  assert.equal((await store.get('products', product.id)).stock, 13);
  await assert.rejects(dispatch(store, `/api/purchases/${purchase.id}/receive`, {}));
  const entry = store.records.entries[0];
  assert.equal(entry.value, 1200); assert.equal(entry.paid, false);
  await dispatch(store, '/api/purchase-payment', {entryId: entry.id, methodId: method.id});
  assert.equal((await store.get('entries', entry.id)).paid, true);
  await assert.rejects(dispatch(store, '/api/purchase-payment', {entryId: entry.id, methodId: method.id}));
});

test('Cloudflare validates variants, fractional stock, barcode and stock editing', async () => {
  const {store, product, order} = await fixture();
  const shirt = await saveEntity(store, 'products', {name: 'Camiseta', price: 30,
    variants: [{name: 'M', stock: 2}, {name: 'G', stock: 3}]});
  await assert.rejects(stock(store, shirt.id, -1, 'Teste'));
  await stock(store, shirt.id, -1, 'Teste', '', 'M');
  assert.equal((await store.get('products', shirt.id)).stock, 4);
  await assert.rejects(order({items: [{productId: product.id, qty: 0.5}]}));
  await saveEntity(store, 'products', {barcode: '123'}, product.id);
  await assert.rejects(saveEntity(store, 'products', {name: 'Outro', price: 5, barcode: '123'}));
  await assert.rejects(saveEntity(store, 'products', {stock: 2}, product.id));
});

test('Cloudflare preserves discounts, fees, delivery, offers and wholesale prices', async () => {
  const {store, product, order} = await fixture();
  await saveEntity(store, 'coupons', {name: 'TESTE', mode: 'Percentual', value: 10, active: true});
  assert.equal((await order({discount: 1, discountPct: 5, service: 2, deliveryValue: 3, coupon: 'teste'})).total, 2100);
  await saveEntity(store, 'products', {offer: true, offerPrice: 9, wholesaleQty: 3, wholesalePrice: 8}, product.id);
  assert.equal((await order()).total, 1800);
  assert.equal((await order({items: [{productId: product.id, qty: 3}]})).total, 2400);
});

test('Cloudflare supports split payments and adds items only to open orders', async () => {
  const {store, method, pix, product, order} = await fixture();
  await saveEntity(store, 'paymentDiscounts', {name: 'Dinheiro 10%', methodId: method.id, percent: 10, active: true});
  const sale = await order({methodId: method.id, payments: [
    {value: 8, methodId: method.id}, {value: 10, methodId: pix.id}
  ]});
  assert.equal(sale.total, 1800); assert.equal(sale.paid, 1800);
  assert.equal(store.records.entries.length, 2);
  await assert.rejects(dispatch(store, `/api/orders/${sale.id}/add-items`, {items: [{productId: product.id, qty: 1}]}));
  const open = await order({status: 'Aberto'});
  const added = await dispatch(store, `/api/orders/${open.id}/add-items`, {items: [{productId: product.id, qty: 1}]});
  assert.equal(added.total, 3000);
});

test('Cloudflare preserves recurring expense dates, categories and travel', async () => {
  const {store, method} = await fixture();
  store.conf.expenseCategoriesVersion = 0;
  await ensureExpenseCategories(store);
  const category = store.records.financialCategories.find(x => x.name === 'Despesa viagem — Gasolina');
  await entryCreate(store, {name: 'Viagem', type: 'Despesa', value: 100,
    date: '2026-01-31', methodId: method.id, categoryId: category.id,
    trip: 'Busca de produtos', recurrence: 'Mensal', occurrences: 3});
  assert.deepEqual(store.records.entries.map(e => e.date).sort(), ['2026-01-31', '2026-02-28', '2026-03-31']);
  assert.equal(store.records.entries.filter(e => e.paid).length, 1);
  assert.ok(store.records.entries.every(e => e.trip === 'Busca de produtos' && e.categoryId === category.id));
});

test('Cloudflare restores paid entries and retains the complete previous backup', async () => {
  const {store, method} = await fixture();
  await entryCreate(store, {name: 'Aluguel', type: 'Despesa', value: 100, methodId: method.id});
  const backup = {version: 1, settings: await store.settings(), records: structuredClone(store.records)};
  await saveEntity(store, 'clients', {name: 'Depois do backup'});
  await restoreBackup(store, backup);
  assert.equal(store.records.clients.length, 0);
  assert.equal(store.records.entries[0].paid, true);
  assert.equal(store.history.length, 1);
  assert.equal(store.history[0].records.clients.length, 1);
  await assert.rejects(restoreBackup(store, {version: 1, settings: {}, records: {}}));
  assert.equal(store.records.products.length, 1);
});

test('Cloudflare migrates legacy categories without losing paid expense references', async () => {
  const {store, method} = await fixture();
  store.conf.expenseCategoriesVersion = 1;
  const operations = await saveEntity(store, 'financialCategories', {name: 'Despesas operacionais', type: 'Despesa'});
  const travel = await saveEntity(store, 'financialCategories', {name: 'Viagem', type: 'Despesa'});
  const fuel = await saveEntity(store, 'financialCategories', {name: 'Combustível', type: 'Despesa', parentId: travel.id});
  const entry = await entryCreate(store, {name: 'Pago', type: 'Despesa', value: 175, methodId: method.id, categoryId: fuel.id});
  await ensureExpenseCategories(store); await ensureExpenseCategories(store);
  assert.equal((await store.get('financialCategories', fuel.id)).name, 'Despesa viagem — Gasolina');
  assert.equal((await store.get('financialCategories', fuel.id)).parentId, operations.id);
  assert.equal((await store.get('entries', entry.id)).categoryId, fuel.id);
  assert.equal((await store.get('entries', entry.id)).value, 17500);
  assert.equal((await store.get('financialCategories', travel.id)).archived, true);
  await assert.rejects(saveEntity(store, 'financialCategories', {parentId: fuel.id}, operations.id));
});

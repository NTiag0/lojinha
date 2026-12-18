// Monetary values in stored records remain integer cents, matching the Python app.
export const ENTITIES = ['products', 'clients', 'suppliers', 'categories',
  'financialCategories', 'variations', 'deliveries', 'paymentMethods', 'coupons',
  'banners', 'users', 'orderFields', 'clientFields', 'paymentDiscounts', 'tables',
  'purchases', 'cash', 'orders', 'entries', 'movements'];
export const CRUD = new Set(ENTITIES.filter(kind =>
  !['cash', 'orders', 'entries', 'movements', 'purchases'].includes(kind)));

export class ValidationError extends Error {}
export function requireValue(condition, message) {
  if (!condition) throw new ValidationError(message);
}
export function number(value, label = 'Valor', minimum = 0) {
  requireValue(value !== null && value !== undefined &&
    !(typeof value === 'string' && value.trim() === ''), label + ' inválido.');
  const result = Number(value);
  requireValue(Number.isFinite(result) && result >= minimum, label + ' inválido.');
  return result;
}
// Python's round uses ties-to-even. Keep existing invoice and stock arithmetic.
export function round(value, digits = 0) {
  const factor = 10 ** digits;
  const scaled = value * factor;
  const floor = Math.floor(scaled);
  const rounded = scaled - floor === 0.5
    ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(scaled);
  return rounded / factor;
}
export const cents = value => round(number(value) * 100);
export const uid = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
export const now = () => new Date().toISOString();
export function today() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const value = type => parts.find(part => part.type === type).value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}
export function date(value) {
  const text = String(value).slice(0, 10);
  const parsed = new Date(text + 'T00:00:00Z');
  requireValue(/^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === text, 'Data inválida.');
  return text;
}

export function validateProduct(doc) {
  requireValue(String(doc.name ?? '').trim(), 'Informe o título.');
  for (const key of ['price', 'cost', 'stock', 'minStock', 'wholesalePrice',
    'wholesaleQty', 'offerPrice', 'reserved']) doc[key] = number(doc[key] ?? 0, key);
  requireValue(doc.fractional || doc.stock % 1 === 0,
    'Ative a venda fracionada para quantidades decimais.');
  const names = new Set();
  for (const variant of doc.variants ?? []) {
    requireValue(variant.name && !names.has(variant.name), 'Variações precisam de nomes únicos.');
    names.add(variant.name);
    variant.stock = number(variant.stock ?? 0);
    requireValue(doc.fractional || variant.stock % 1 === 0, 'Quantidade da variação deve ser inteira.');
  }
  if (doc.variants?.length) doc.stock = doc.variants.reduce((sum, v) => sum + v.stock, 0);
  requireValue(!doc.offer || doc.offerPrice <= doc.price, 'Oferta deve ser menor que o preço de venda.');
}

export async function saveEntity(store, kind, input, key) {
  requireValue(CRUD.has(kind), 'Cadastro inválido.');
  let data = structuredClone(input);
  if (key) data = {...await store.get(kind, key), ...data, id: key};
  else for (const field of ['id', 'createdAt', 'updatedAt']) delete data[field];
  requireValue(String(data.name ?? '').trim(), 'Informe o nome ou título.');
  if (kind === 'financialCategories' && data.parentId) {
    const parent = await store.get(kind, data.parentId);
    requireValue(data.parentId !== key && !parent.parentId && !parent.archived,
      'Escolha uma categoria principal ativa; subcategorias têm apenas um nível.');
    requireValue(!key || !(await store.all(kind)).some(x => x.parentId === key),
      'Uma categoria com subcategorias não pode ser movida para dentro de outra.');
    requireValue(['Ambos', data.type ?? 'Ambos'].includes(parent.type ?? 'Ambos'),
      'A subcategoria deve ter o mesmo tipo da categoria principal.');
  }
  if (kind === 'products') {
    validateProduct(data);
    const code = (data.barcode ?? '').trim();
    requireValue(!code || !(await store.all(kind)).some(p => p.barcode === code && p.id !== key),
      'Código de barras já cadastrado.');
    if (key) {
      const old = await store.get(kind, key);
      requireValue(JSON.stringify(old.variants ?? null) === JSON.stringify(data.variants ?? null) &&
        Number(old.stock ?? 0) === data.stock,
      'Para mudar quantidades ou variações de um produto existente, use a movimentação de estoque. Crie as variações no cadastro inicial.');
    }
  }
  const saved = await store.put(kind, data);
  if (kind === 'products' && !key && data.stock) {
    await store.put('movements', {productId: saved.id, name: data.name,
      delta: data.stock, balance: data.stock, reason: 'Estoque inicial', date: today()});
  }
  return saved;
}

export async function stock(store, productId, delta, reason, ref = '', variant = '') {
  const product = await store.get('products', productId);
  if (product.type === 'Serviço' || product.trackStock === false) return;
  if (variant) {
    const selected = (product.variants ?? []).find(v => v.name === variant);
    requireValue(selected, 'Variação inexistente.');
    const quantity = number(selected.stock ?? 0) + delta;
    requireValue(quantity >= -0.00001, 'Estoque insuficiente: ' + product.name + ' / ' + variant);
    selected.stock = round(quantity, 6);
    product.stock = product.variants.reduce((sum, v) => sum + Number(v.stock), 0);
  } else {
    requireValue(!product.variants?.length, 'Selecione a variação de ' + product.name);
    const quantity = number(product.stock ?? 0) + delta;
    requireValue(quantity >= -0.00001, 'Estoque insuficiente: ' + product.name);
    product.stock = round(quantity, 6);
  }
  await store.put('products', product);
  await store.put('movements', {productId: product.id, name: product.name, variant,
    delta, balance: product.stock, reason, ref, date: today()});
}

async function prepareItems(store, data) {
  let items = [], base = 0, cost = 0;
  for (const raw of data.items ?? []) {
    const product = await store.get('products', raw.productId);
    const quantity = number(raw.qty, 'Quantidade', 0.000001);
    requireValue(!product.archived, 'Produto arquivado: ' + product.name);
    requireValue(product.fractional || quantity % 1 === 0,
      'Quantidade fracionada não permitida: ' + product.name);
    const variant = String(raw.variant ?? '');
    requireValue(!product.variants?.length || product.variants.some(v => v.name === variant),
      'Selecione a variação de ' + product.name);
    let price = cents(product.offer ? product.offerPrice : product.price);
    if ((product.wholesaleQty ?? 0) > 0 && quantity >= product.wholesaleQty) {
      price = cents(product.wholesalePrice);
    }
    items.push({productId: product.id, name: product.name, qty: quantity, price,
      cost: cents(product.cost ?? 0), variant, receiptNote: product.receiptNote ?? ''});
    base += round(price * quantity);
    cost += round(cents(product.cost ?? 0) * quantity);
  }
  if (data.manual) {
    requireValue(String(data.title ?? '').trim(), 'Informe o título da venda.');
    base = cents(data.value);
    items = [{name: data.title, qty: 1, price: base, cost: 0}];
  }
  requireValue(items.length && base > 0, 'Adicione itens com valor positivo.');
  return {items, base, cost};
}

export async function orderCreate(store, data) {
  const orderId = uid();
  const {items, base, cost} = await prepareItems(store, data);
  let discount = cents(data.discount ?? 0) + round(base * number(data.discountPct ?? 0) / 100);
  const couponCode = String(data.coupon ?? '').trim().toUpperCase();
  if (couponCode) {
    const coupon = (await store.all('coupons')).find(x =>
      x.name.toUpperCase() === couponCode && x.active !== false && !x.archived);
    requireValue(coupon, 'Cupom inválido.');
    requireValue(!coupon.expires || date(coupon.expires) >= today(), 'Cupom expirado.');
    requireValue(base >= cents(coupon.minimum ?? 0), 'Valor mínimo do cupom não atingido.');
    const used = (await store.all('orders')).filter(o =>
      o.coupon === couponCode && !o.quote && o.status !== 'Cancelado').length;
    requireValue(!number(coupon.limit ?? 0) || used < number(coupon.limit),
      'Limite de usos do cupom atingido.');
    discount += coupon.mode === 'Percentual'
      ? round(base * number(coupon.value ?? 0) / 100) : cents(coupon.value ?? 0);
  }
  const methodDiscount = (await store.all('paymentDiscounts')).find(x =>
    !x.archived && x.active !== false && x.methodId === data.methodId);
  if (methodDiscount) discount += round(base * number(methodDiscount.percent ?? 0) / 100);
  const service = cents(data.service ?? 0) + round(base * number(data.servicePct ?? 0) / 100);
  const delivery = cents(data.deliveryValue ?? 0);
  requireValue(discount <= base, 'Desconto maior que o subtotal.');
  const total = base - discount + service + delivery;
  requireValue(total > 0, 'O total precisa ser positivo.');
  const client = data.clientId ?? '', seller = data.sellerId ?? '', table = data.tableId ?? '';
  if (client) await store.get('clients', client);
  if (seller) await store.get('users', seller);
  const quote = Boolean(data.quote);
  const orders = await store.all('orders');
  if (table) {
    await store.get('tables', table);
    requireValue(quote || !orders.some(o => o.tableId === table && !o.quote &&
      !['Concluído', 'Cancelado'].includes(o.status)), 'Mesa já possui um pedido aberto.');
  }
  let order = {id: orderId, number: Math.max(0, ...orders.map(o => o.number ?? 0)) + 1,
    items, subtotal: base, discount, service, delivery, total, cost, paid: 0,
    clientId: client, sellerId: seller, tableId: table,
    date: date(data.date ?? today()), dueDate: date(data.dueDate || data.date || today()),
    notes: String(data.notes ?? ''), internal: String(data.internal ?? ''),
    deliveryMethod: String(data.deliveryMethod ?? ''), quote,
    status: quote ? 'Orçamento' : (data.status ?? 'Concluído'),
    coupon: couponCode, custom: data.custom ?? {}};
  requireValue(['Orçamento', 'Aberto', 'Em preparo', 'Pronto', 'Em entrega', 'Concluído']
    .includes(order.status), 'Status inválido.');
  if (!quote) {
    for (const item of items) {
      if (item.productId) await stock(store, item.productId, -item.qty, 'Venda', orderId, item.variant ?? '');
    }
  }
  await store.put('orders', order);
  if (!quote) for (const payment of data.payments ?? []) order = await payOrder(store, orderId, payment);
  return order;
}

export async function payOrder(store, key, data) {
  const order = await store.get('orders', key);
  requireValue(!order.quote && order.status !== 'Cancelado', 'Pedido não aceita pagamento.');
  const value = cents(data.value);
  requireValue(value > 0 && value <= order.total - order.paid, 'Valor acima do saldo ou inválido.');
  const method = await store.get('paymentMethods', data.methodId);
  requireValue(method.active !== false && !method.archived, 'Forma de pagamento desativada.');
  const paymentDate = date(data.date ?? today());
  const active = (await store.all('cash')).find(x => x.status === 'Aberto');
  const cashId = active && method.name === 'Dinheiro' && paymentDate === today() ? active.id : '';
  await store.put('entries', {name: 'Venda #' + order.number, type: 'Entrada', value,
    date: paymentDate, paid: true, methodId: method.id, methodName: method.name,
    orderId: order.id, cashId, clientId: order.clientId ?? '',
    fee: round(value * number(method.fee ?? 0) / 100)});
  order.paid += value;
  return store.put('orders', order);
}

export async function cancelOrder(store, key) {
  const order = await store.get('orders', key);
  requireValue(order.status !== 'Cancelado', 'Pedido já cancelado.');
  if (!order.quote) {
    for (const item of order.items) {
      if (item.productId) await stock(store, item.productId, item.qty,
        'Cancelamento de venda', key, item.variant ?? '');
    }
    const active = (await store.all('cash')).find(x => x.status === 'Aberto');
    for (const entry of await store.all('entries')) {
      if (entry.orderId === key && entry.type === 'Entrada' && !entry.voided) {
        await store.put('entries', {name: 'Estorno da venda #' + order.number,
          type: 'Despesa', value: entry.value, paid: true, date: today(),
          methodId: entry.methodId ?? '', methodName: entry.methodName ?? '',
          orderId: key, refund: true,
          cashId: active && entry.methodName === 'Dinheiro' ? active.id : ''});
      }
    }
  }
  order.status = 'Cancelado';
  order.paid = 0;
  return store.put('orders', order);
}

export async function entryCreate(store, data) {
  const value = cents(data.value);
  requireValue(value > 0 && String(data.name ?? '').trim(), 'Informe título e valor positivo.');
  requireValue(['Entrada', 'Despesa'].includes(data.type), 'Tipo inválido.');
  if (data.categoryId) {
    const category = await store.get('financialCategories', data.categoryId);
    requireValue(!category.archived && ['Ambos', data.type].includes(category.type ?? 'Ambos'),
      'Selecione uma categoria compatível com o lançamento.');
  }
  const method = await store.get('paymentMethods', data.methodId);
  requireValue(method.active !== false && !method.archived, 'Forma de pagamento desativada.');
  const paid = Boolean(data.paid ?? true), entryDate = date(data.date ?? today());
  const active = (await store.all('cash')).find(x => x.status === 'Aberto');
  const result = await store.put('entries', {name: data.name, type: data.type, value,
    paid, date: entryDate, methodId: method.id, methodName: method.name,
    categoryId: data.categoryId ?? '', trip: data.type === 'Despesa' ? String(data.trip ?? '').trim() : '',
    supplierId: data.supplierId ?? '', notes: data.notes ?? '',
    cashId: active && paid && method.name === 'Dinheiro' && entryDate === today() ? active.id : ''});
  const recurrence = data.recurrence ?? 'Não repete';
  const count = Math.trunc(number(data.occurrences ?? 1, 'Valor', 1));
  requireValue(count <= 60, 'Use até 60 ocorrências.');
  for (let index = 1; index < (recurrence === 'Não repete' ? 1 : count); index++) {
    const start = new Date(entryDate + 'T00:00:00Z');
    let nextDate;
    if (recurrence === 'Mensal') {
      const month = start.getUTCMonth() + index;
      const last = new Date(Date.UTC(start.getUTCFullYear(), month + 1, 0)).getUTCDate();
      nextDate = new Date(Date.UTC(start.getUTCFullYear(), month, Math.min(start.getUTCDate(), last)));
    } else {
      requireValue(['Semanal', 'Diária'].includes(recurrence), 'Recorrência inválida.');
      nextDate = new Date(start.getTime() + index * (recurrence === 'Semanal' ? 7 : 1) * 86400000);
    }
    const future = {...result, date: nextDate.toISOString().slice(0, 10),
      paid: false, cashId: '', recurrenceId: result.id};
    for (const field of ['id', 'createdAt', 'updatedAt']) delete future[field];
    await store.put('entries', future);
  }
  return result;
}

export async function expectedCash(store, cash) {
  let total = cash.opening;
  for (const entry of await store.all('entries')) {
    if (entry.cashId === cash.id && entry.paid && !entry.voided) {
      total += entry.value * (entry.type === 'Entrada' ? 1 : -1);
    }
  }
  return total;
}

export async function restoreBackup(store, backup) {
  requireValue(backup?.version === 1 && backup.settings && typeof backup.settings === 'object' &&
    !Array.isArray(backup.settings) && backup.records &&
    Object.keys(backup.records).sort().join() === [...ENTITIES].sort().join(),
  'Este arquivo não é um backup válido da Lojinha.');
  const known = {};
  for (const [kind, rows] of Object.entries(backup.records)) {
    requireValue(Array.isArray(rows) && rows.length <= 100000, 'Backup inválido.');
    known[kind] = new Set();
    for (const row of rows) {
      requireValue(row && typeof row === 'object' && typeof row.id === 'string' &&
        row.id && !known[kind].has(row.id), 'Registro inválido no backup.');
      known[kind].add(row.id);
      if (kind === 'products') validateProduct(structuredClone(row));
      if (['orders', 'entries', 'cash', 'purchases'].includes(kind)) {
        for (const field of ['total', 'paid', 'value', 'opening', 'counted', 'cost']) {
          if (field in row) requireValue((Number.isInteger(row[field]) || typeof row[field] === 'boolean') && row[field] >= 0,
            'Valores monetários inválidos no backup.');
        }
      }
      if (kind === 'orders') requireValue(Array.isArray(row.items) &&
        (row.paid ?? 0) <= (row.total ?? 0), 'Pedido inválido no backup.');
    }
  }
  for (const order of backup.records.orders) {
    for (const item of order.items) requireValue(item && typeof item === 'object' &&
      (!item.productId || known.products.has(item.productId)), 'Produto do pedido não encontrado no backup.');
  }
  await store.restore(backup);
  await ensureExpenseCategories(store);
  return {ok: true};
}

export async function ensureExpenseCategories(store) {
  const conf = await store.settings();
  if ((conf.expenseCategoriesVersion ?? 0) >= 2) return;
  const categories = await store.all('financialCategories');
  const legacy = conf.expenseCategoriesVersion === 1;
  for (const category of categories) {
    if (!category.type && ['Vendas', 'Outras entradas', 'Compras', 'Despesas operacionais'].includes(category.name)) {
      category.type = ['Vendas', 'Outras entradas'].includes(category.name) ? 'Entrada' : 'Despesa';
      await store.put('financialCategories', category);
    }
  }
  async function ensure(name, parentId = '') {
    let existing = categories.find(x => !x.archived && x.name.toLowerCase() === name.toLowerCase() &&
      (x.parentId ?? '') === parentId && x.type !== 'Entrada');
    if (!existing) {
      existing = await store.put('financialCategories', {name, type: 'Despesa', parentId});
      categories.push(existing);
    }
    return existing;
  }
  const operations = await ensure('Despesas operacionais');
  const travel = legacy ? categories.find(x => x.name === 'Viagem' && !x.parentId && !x.archived) : null;
  const choices = [
    ['Frete de mercadoria', 'Frete para buscar produtos', travel?.id ?? null],
    ['Aluguel', 'Aluguel', ''], ['Conta de água', 'Água', ''],
    ['Conta de energia', 'Luz', ''], ['Conta de internet', 'Internet', ''],
    ['Despesa viagem — Alimentação', 'Alimentação', travel?.id ?? null],
    ['Despesa viagem — Gasolina', 'Combustível', travel?.id ?? null]
  ];
  for (const [name, oldName, oldParent] of choices) {
    const existing = categories.find(x => !x.archived && x.name === name && x.parentId === operations.id);
    const old = categories.find(x => legacy && !x.archived && x.name === oldName &&
      oldParent !== null && (x.parentId ?? '') === oldParent);
    if (old && !existing) {
      Object.assign(old, {name, parentId: operations.id, type: 'Despesa'});
      await store.put('financialCategories', old);
    } else await ensure(name, operations.id);
  }
  if (travel) {
    for (const category of categories) {
      if (category.id === travel.id || category.parentId === travel.id) {
        category.archived = true;
        await store.put('financialCategories', category);
      }
    }
  }
  conf.expenseCategoriesVersion = 2;
  await store.saveSettings(conf);
}

export async function dispatch(store, path, data) {
  const parts = path.replace(/^\/+|\/+$/g, '').split('/').slice(1);
  const [kind, key, action] = parts;
  if (parts.length === 1) {
    if (kind === 'restore') return restoreBackup(store, data.backup);
    if (kind === 'settings') {
      const conf = {...await store.settings(), ...data};
      await store.saveSettings(conf);
      return conf;
    }
    if (kind === 'orders') return orderCreate(store, data);
    if (kind === 'entries') return entryCreate(store, data);
  }
  if (parts.length === 3 && kind === 'orders') {
    if (action === 'pay') return payOrder(store, key, data);
    if (action === 'cancel') return cancelOrder(store, key);
    const order = await store.get('orders', key);
    if (action === 'add-items') {
      requireValue(!order.quote && !['Cancelado', 'Concluído'].includes(order.status),
        'Adicione itens somente a pedidos abertos.');
      const {items, base, cost} = await prepareItems(store, data);
      for (const item of items) if (item.productId) await stock(store, item.productId,
        -item.qty, 'Item adicionado ao pedido', key, item.variant ?? '');
      order.items.push(...items);
      order.subtotal += base; order.total += base; order.cost += cost;
      if (data.notes) order.internal = ((order.internal ?? '') + '\n' + String(data.notes)).trim();
      return store.put('orders', order);
    }
    if (action === 'status') {
      requireValue(!order.quote && order.status !== 'Cancelado' &&
        ['Aberto', 'Em preparo', 'Pronto', 'Em entrega', 'Concluído'].includes(data.status), 'Transição inválida.');
      order.status = data.status;
      return store.put('orders', order);
    }
    if (action === 'convert') {
      requireValue(order.quote && order.status !== 'Cancelado', 'Orçamento já convertido ou cancelado.');
      for (const item of order.items) if (item.productId) await stock(store, item.productId,
        -item.qty, 'Conversão de orçamento', key, item.variant ?? '');
      order.quote = false; order.status = 'Aberto';
      return store.put('orders', order);
    }
  }
  if (parts.length === 3 && kind === 'entries') {
    const entry = await store.get('entries', key);
    requireValue(!entry.orderId && !entry.purchaseId, 'Use o pedido associado para alterar este lançamento.');
    requireValue(!entry.voided, 'Lançamento já cancelado.');
    if (action === 'settle') {
      requireValue(!entry.paid, 'Lançamento já pago.');
      entry.paid = true; entry.date = date(data.date ?? today());
      const active = (await store.all('cash')).find(x => x.status === 'Aberto');
      entry.cashId = active && entry.methodName === 'Dinheiro' && entry.date === today() ? active.id : '';
    } else {
      requireValue(action === 'cancel', 'Ação inválida.');
      entry.voided = true;
    }
    return store.put('entries', entry);
  }
  if (parts.length === 1 && kind === 'stock') {
    const delta = number(Math.abs(Number(data.delta ?? 0))) * (Number(data.delta ?? 0) > 0 ? 1 : -1);
    requireValue(delta !== 0, 'Informe uma quantidade diferente de zero.');
    const product = await store.get('products', data.productId);
    requireValue(product.fractional || delta % 1 === 0, 'Quantidade deve ser inteira.');
    await stock(store, product.id, delta, String(data.reason ?? 'Ajuste manual'), '', data.variant ?? '');
    return {ok: true};
  }
  if (parts.length === 2 && kind === 'cash' && key === 'open') {
    requireValue(!(await store.all('cash')).some(x => x.status === 'Aberto'), 'Já existe um caixa aberto.');
    return store.put('cash', {name: data.name || 'Caixa principal', opening: cents(data.opening ?? 0),
      status: 'Aberto', openedAt: now()});
  }
  if (parts.length === 3 && kind === 'cash' && action === 'close') {
    const cash = await store.get('cash', key);
    requireValue(cash.status === 'Aberto', 'Caixa já fechado.');
    Object.assign(cash, {status: 'Fechado', closedAt: now(), counted: cents(data.counted ?? 0),
      expected: await expectedCash(store, cash), notes: data.notes ?? ''});
    cash.difference = cash.counted - cash.expected;
    return store.put('cash', cash);
  }
  if (parts.length === 1 && kind === 'purchases') {
    await store.get('suppliers', data.supplierId);
    const items = [];
    for (const raw of data.items ?? []) {
      const product = await store.get('products', raw.productId);
      const quantity = number(raw.qty, 'Valor', 0.000001);
      requireValue(product.fractional || quantity % 1 === 0, 'Quantidade deve ser inteira.');
      requireValue(!product.variants?.length || product.variants.some(v => v.name === raw.variant),
        'Selecione a variação.');
      items.push({productId: product.id, name: product.name, qty: quantity,
        cost: cents(raw.cost ?? product.cost ?? 0), variant: raw.variant ?? ''});
    }
    requireValue(items.length, 'Adicione produtos ao pedido.');
    return store.put('purchases', {supplierId: data.supplierId, items, status: 'Pendente',
      total: items.reduce((sum, item) => sum + round(item.cost * item.qty), 0),
      date: date(data.date ?? today()), notes: data.notes ?? ''});
  }
  if (parts.length === 3 && kind === 'purchases') {
    const purchase = await store.get('purchases', key);
    requireValue(purchase.status === 'Pendente', 'Pedido já processado.');
    if (action === 'cancel') purchase.status = 'Cancelado';
    else if (action === 'receive') {
      for (const item of purchase.items) await stock(store, item.productId, item.qty,
        'Recebimento de fornecedor', purchase.id, item.variant ?? '');
      purchase.status = 'Recebido';
      if (purchase.total > 0) await store.put('entries', {name: 'Compra de fornecedor',
        type: 'Despesa', value: purchase.total, date: today(), paid: false,
        purchaseId: purchase.id, supplierId: purchase.supplierId, methodName: 'A combinar'});
    } else throw new ValidationError(action === 'pay' ? 'Receba o pedido primeiro.' : 'Ação inválida.');
    return store.put('purchases', purchase);
  }
  if (parts.length === 1 && kind === 'purchase-payment') {
    const entry = await store.get('entries', data.entryId);
    requireValue(entry.purchaseId && !entry.paid, 'Compra já paga ou inválida.');
    const method = await store.get('paymentMethods', data.methodId);
    Object.assign(entry, {paid: true, methodId: method.id, methodName: method.name, date: today()});
    const active = (await store.all('cash')).find(x => x.status === 'Aberto');
    entry.cashId = active && method.name === 'Dinheiro' ? active.id : '';
    return store.put('entries', entry);
  }
  if ([1, 2].includes(parts.length) && CRUD.has(kind)) return saveEntity(store, kind, data, key);
  throw new ValidationError('Operação não encontrada.');
}

var assert = require('node:assert/strict');
var test = require('node:test');
var invoice = require('../lib/invoice');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');
var store = require('../lib/store');
var orderRoutes = require('../routes/orders');
var reportRoutes = require('../routes/reports');

function post(router, path, body, params) {
  var layer = router.stack.find(function (entry) {
    return entry.route.path === path && entry.route.methods.post;
  });
  var response = {
    statusCode: 200,
    status: function (code) {
      this.statusCode = code;
      return this;
    },
    json: function (data) { this.body = data; }
  };
  layer.route.dispatch({ method: 'POST', body: body, params: params }, response);
  return response;
}

test('printable invoice and GST reconciliation agree with a mixed-rate coupon bill', function () {
  var order = {
    id: 1,
    coupon: 'SAVE10',
    items: [
      { name: 'Rice', hsn: '1006', qty: 2, price: 200 },
      { name: 'Ghee', hsn: '0405', qty: 1, price: 200 }
    ],
    subtotal: 600,
    discount: 60,
    tax: 39.6,
    total: 579.6
  };
  var figures = invoice.computeInvoiceFigures(order);
  assert.deepStrictEqual([figures.total, figures.tax], [579.6, 39.6]);
  assert.deepStrictEqual([figures.cgst, figures.sgst], [19.8, 19.8]);
  assert.deepStrictEqual(figures.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[5, 18], [12, 21.6]]);

  var html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹579\.60/);
  assert.match(html, /Total GST\)<\/td><td class="r">₹39\.60/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
  var report = reports.getGstReconciliation({ orders: [order] });
  assert.strictEqual(report.rows[0].matched, true);
  assert.strictEqual(report.totalDelta, 0);
});

test('mixed HSN checkout, khata, invoice and reconciliation agree on the discounted bill', function (t) {
  var db = {
    nextOrderId: 1,
    orders: [],
    customers: [{ id: 1, name: 'Test customer', creditLimit: 1000 }],
    products: [
      { id: 1, name: 'Rice', hsn: '1006', price: 200, stock: 10 },
      { id: 2, name: 'Ghee', hsn: '0405', price: 200, stock: 10 }
    ]
  };
  t.mock.method(store, 'read', function () { return db; });
  var write = t.mock.method(store, 'write', function (saved) {
    assert.strictEqual(saved, db);
  });

  var cart = {
    items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }],
    coupon: ' save10 ',
    paymentMode: 'khata',
    customerId: 1
  };
  var preview = post(reportRoutes, '/pricing/preview', cart).body.totals;
  assert.deepStrictEqual(preview, {
    subtotal: 600, discount: 60, taxable: 540, tax: 39.6,
    cgst: 19.8, sgst: 19.8, total: 579.6,
    lines: [
      { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 400,
        discount: 40, taxable: 360, tax: 18, net: 378 },
      { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12, gross: 200,
        discount: 20, taxable: 180, tax: 21.6, net: 201.6 }
    ]
  });

  var placed = post(orderRoutes, '/orders', cart);
  assert.strictEqual(placed.statusCode, 201);
  assert.strictEqual(write.mock.callCount(), 1);
  var order = db.orders[0];
  assert.strictEqual(placed.body, order);
  assert.deepStrictEqual([order.coupon, order.subtotal, order.discount, order.tax, order.total],
    ['SAVE10', 600, 60, 39.6, 579.6]);
  assert.strictEqual(db.customers[0].totalBilled, 579.6);
  assert.strictEqual(db.customers[0].balance, 579.6);
  assert.deepStrictEqual(db.products.map(function (product) { return product.stock; }), [8, 9]);

  assert.deepStrictEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 600, discount: 60, tax: 39.6, cgst: 19.8, sgst: 19.8, total: 579.6,
    rows: [
      { name: 'Rice', sku: '-', hsn: '1006', qty: 2, price: 200, gstPercent: 5, line: 400, lineTax: 18 },
      { name: 'Ghee', sku: '-', hsn: '0405', qty: 1, price: 200, gstPercent: 12, line: 200, lineTax: 21.6 }
    ]
  });
  var html = invoice.render(order);
  assert.match(html, /Total GST\)<\/td><td class="r">₹39\.60/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹579\.60/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  assert.deepStrictEqual(reports.getGstReconciliation(db), {
    totalChecked: 1, mismatchCount: 0, totalDelta: 0,
    rows: [{ orderId: 1, date: order.date, customer: 'Test customer', coupon: 'SAVE10',
      ledgerSubtotal: 600, ledgerDiscount: 60, ledgerTax: 39.6, ledgerTotal: 579.6,
      invoiceDiscount: 60, invoiceTax: 39.6, invoiceTotal: 579.6, delta: 0, matched: true }]
  });
});

test('invoice respects the same coupon caps, minimums and expiry as checkout', function () {
  [
    { coupon: 'SAVE10', price: 2000, expected: [150, 333, 2183] },
    { coupon: 'FLAT50', price: 100, expected: [0, 18, 118] },
    { coupon: 'DIWALI20', price: 1000, expected: [0, 180, 1180] }
  ].forEach(function (example) {
    var items = [{ name: 'Tea', hsn: '0902', qty: 1, price: example.price }];
    var checkout = pricing.computeTotals(items, example.coupon);
    var printed = invoice.computeInvoiceFigures({ items: items, coupon: example.coupon });
    assert.deepStrictEqual([checkout.discount, checkout.tax, checkout.total], example.expected, example.coupon);
    assert.deepStrictEqual([printed.discount, printed.tax, printed.total], example.expected, example.coupon);
  });
});

test('invoice interprets percentage, decimal and zero GST rates the same as checkout', function () {
  [
    { gstRate: 5, expected: [5, 5] },
    { gstRate: 0.05, expected: [5, 5] },
    { gstRate: 0, expected: [0, 0] }
  ].forEach(function (example) {
    var items = [{ name: 'Item', hsn: '0405', qty: 1, price: 100, gstRate: example.gstRate }];
    var checkout = pricing.computeTotals(items);
    var printed = invoice.computeInvoiceFigures({ items: items });
    assert.deepStrictEqual([checkout.lines[0].gstPercent, checkout.tax], example.expected);
    assert.deepStrictEqual([printed.rows[0].gstPercent, printed.tax], example.expected);
  });
});

test('invoice sums rounded line GST and splits odd cents the same as checkout', function () {
  var items = ['A', 'B', 'C'].map(function (name) { return { name: name, qty: 1, price: 0.03 }; });
  var checkout = pricing.computeTotals(items);
  var printed = invoice.computeInvoiceFigures({ items: items });
  assert.deepStrictEqual([checkout.tax, checkout.cgst, checkout.sgst, checkout.total], [0.03, 0.02, 0.01, 0.12]);
  assert.deepStrictEqual(printed.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01, 0.01]);
  assert.deepStrictEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.03, 0.02, 0.01, 0.12]);
});

test('CURRENT BEHAVIOUR: a tax-only mismatch counts in reconciliation without an invoice notice', function () {
  var order = { id: 1, items: [{ name: 'Tea', qty: 1, price: 100 }], subtotal: 100, discount: 0, tax: 17.99, total: 118 };
  var report = reports.getGstReconciliation({ orders: [order] });
  assert.strictEqual(report.mismatchCount, 1);
  assert.strictEqual(report.totalDelta, 0);
  assert.strictEqual(report.rows[0].matched, false);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('reconciliation excludes cancelled orders and sums absolute total differences', function () {
  var items = [{ name: 'Tea', qty: 1, price: 100 }];
  var orders = [
    { id: 1, items: items, subtotal: 100, discount: 0, tax: 18, total: 118 },
    { id: 2, items: items, subtotal: 100, discount: 0, tax: 18, total: 117.99, status: 'pending' },
    { id: 3, items: items, subtotal: 100, discount: 0, tax: 18, total: 118.01 },
    { id: 4, items: items, subtotal: 100, discount: 0, tax: 18, total: 100, status: 'cancelled' }
  ];
  var report = reports.getGstReconciliation({ orders: orders });
  assert.strictEqual(report.totalChecked, 3);
  assert.strictEqual(report.mismatchCount, 2);
  assert.strictEqual(report.totalDelta, 0.02);
  assert.deepStrictEqual(report.rows.map(function (row) { return [row.orderId, row.delta, row.matched]; }),
    [[1, 0, true], [2, 0.01, false], [3, -0.01, false]]);
});

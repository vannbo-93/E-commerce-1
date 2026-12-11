/** @format */
// اختبارات صحة البيانات في الطلبات (PLAYBOOK §14): المخزون، والـ transaction، والإلغاء.
// تعمل على MongoDB حقيقي في الذاكرة بصيغة replica set (الـ transactions تشترطها)،
// لا على قاعدة الإنتاج أبدًا. التشغيل: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Product from "../src/models/productModel.js";
import Cart from "../src/models/cartModel.js";
import Address from "../src/models/addressModel.js";
import User from "../src/models/userModel.js";
import Order from "../src/models/orderModel.js";
import "../src/models/counterModel.js";
import {
  createOrder,
  cancelMyOrder,
  updateOrderStatus,
} from "../src/services/orderService.js";
import { AppError } from "../src/utils/AppError.js";
import { useTestDb, connectTestDb } from "./helpers/db.js";

useTestDb();

// ===================== أدوات =====================

let seq = 0;

const makeCustomer = async () => {
  seq += 1;
  const user = await User.create({
    username: `customer${seq}`,
    email: `customer${seq}@test.local`,
    password: "test-password",
  });
  const address = await Address.create({
    user: user._id,
    fullName: "Test Customer",
    phone: "0600000000",
    city: "Rabat",
    street: "1 Test Street",
    isDefault: true,
  });
  return { userId: user._id.toString(), addressId: address._id.toString() };
};

const makeProduct = (stock: number, price = 100) =>
  Product.create({
    name: `Product ${++seq}`,
    description: "Test product",
    price,
    category: new mongoose.Types.ObjectId(),
    brand: new mongoose.Types.ObjectId(),
    images: ["https://example.test/p.png"],
    stock,
  });

const fillCart = (
  userId: string,
  items: { product: mongoose.Types.ObjectId; quantity: number }[],
) => Cart.create({ user: userId, items });

const stockOf = async (id: mongoose.Types.ObjectId) =>
  (await Product.findById(id).lean())!.stock;

const cartSize = async (userId: string) =>
  (await Cart.findOne({ user: userId }).lean())?.items.length ?? 0;

const statusOf = (err: unknown) =>
  err instanceof AppError ? err.statusCode : undefined;

// ===================== الاختبارات =====================

test("طلب ناجح: يخصم المخزون، يفرّغ السلة، ويحفظ لقطة السعر", async () => {
  const { userId, addressId } = await makeCustomer();
  const product = await makeProduct(5, 120);
  await fillCart(userId, [{ product: product._id, quantity: 2 }]);

  const order = await createOrder(userId, addressId, "cod");

  assert.equal(order.status, "pending");
  assert.equal(order.total, 240);
  assert.equal(order.items[0]!.price, 120);
  assert.equal(await stockOf(product._id), 3);
  assert.equal(await cartSize(userId), 0);
  assert.equal(await Order.countDocuments(), 1);
});

test("زبونان متزامنان على آخر قطعة: ينجح واحد فقط، والمخزون لا ينزل تحت الصفر", async () => {
  const a = await makeCustomer();
  const b = await makeCustomer();
  const product = await makeProduct(1);
  await fillCart(a.userId, [{ product: product._id, quantity: 1 }]);
  await fillCart(b.userId, [{ product: product._id, quantity: 1 }]);

  const results = await Promise.allSettled([
    createOrder(a.userId, a.addressId, "cod"),
    createOrder(b.userId, b.addressId, "cod"),
  ]);

  const ok = results.filter((r) => r.status === "fulfilled");
  const failed = results.filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(statusOf(failed[0]!.reason), 409);

  assert.equal(await stockOf(product._id), 0);
  assert.equal(await Order.countDocuments(), 1);
  // الخاسر يحتفظ بسلته: الـ transaction أُلغيت كلها
  const loser = ok[0] === results[0] ? b : a;
  assert.equal(await cartSize(loser.userId), 1);
});

test("ضغطة مزدوجة من نفس الزبون: طلب واحد فقط", async () => {
  const { userId, addressId } = await makeCustomer();
  const product = await makeProduct(10);
  await fillCart(userId, [{ product: product._id, quantity: 2 }]);

  const results = await Promise.allSettled([
    createOrder(userId, addressId, "cod"),
    createOrder(userId, addressId, "cod"),
  ]);

  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(await Order.countDocuments(), 1);
  assert.equal(await stockOf(product._id), 8);
});

test("فشل بعد خصم المخزون: لا شيء يتغيّر (المخزون والسلة كما كانا)", async () => {
  const { userId, addressId } = await makeCustomer();
  const p1 = await makeProduct(5);
  const p2 = await makeProduct(5);
  await fillCart(userId, [
    { product: p1._id, quantity: 2 },
    { product: p2._id, quantity: 1 },
  ]);

  // يفتعل فشل الخطوة الأخيرة (حفظ الطلب) بعد أن خُصم المخزون وفُرّغت السلة:
  // طلب قديم يحمل رقم الطلب التالي (1001) ← خطأ duplicate key من الفهرس الفريد.
  // بلا transaction كان هذا يترك مخزونًا مخصومًا وسلة فارغة
  await Order.collection.insertOne({ orderNumber: 1001 });

  await assert.rejects(createOrder(userId, addressId, "cod"));

  assert.equal(await stockOf(p1._id), 5);
  assert.equal(await stockOf(p2._id), 5);
  assert.equal(await cartSize(userId), 2);
  assert.equal(await Order.countDocuments({ user: userId }), 0);
});

test("مخزون غير كافٍ لمنتج ثانٍ: المنتج الأول لا يبقى مخصومًا", async () => {
  const { userId, addressId } = await makeCustomer();
  const enough = await makeProduct(5);
  const short = await makeProduct(1);
  await fillCart(userId, [
    { product: enough._id, quantity: 2 },
    { product: short._id, quantity: 3 },
  ]);

  await assert.rejects(createOrder(userId, addressId, "cod"), (err) => {
    assert.equal(statusOf(err), 409);
    return true;
  });

  assert.equal(await stockOf(enough._id), 5);
  assert.equal(await stockOf(short._id), 1);
  assert.equal(await cartSize(userId), 2);
});

test("إلغاء الزبون: الحالة cancelled والمخزون يعود، ولا يُلغى مرتين", async () => {
  const { userId, addressId } = await makeCustomer();
  const product = await makeProduct(5);
  await fillCart(userId, [{ product: product._id, quantity: 3 }]);
  const order = await createOrder(userId, addressId, "cod");
  assert.equal(await stockOf(product._id), 2);

  const cancelled = await cancelMyOrder(userId, order._id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(await stockOf(product._id), 5);

  // إلغاء ثانٍ يُرفض، والمخزون لا يُرجَع مرتين
  await assert.rejects(cancelMyOrder(userId, order._id), (err) => {
    assert.equal(statusOf(err), 400);
    return true;
  });
  assert.equal(await stockOf(product._id), 5);
});

test("إلغاء الأدمن بعد التأكيد: المخزون يعود، والتسليم بعدها مرفوض", async () => {
  const { userId, addressId } = await makeCustomer();
  const product = await makeProduct(4);
  await fillCart(userId, [{ product: product._id, quantity: 4 }]);
  const order = await createOrder(userId, addressId, "cod");

  await updateOrderStatus(order._id, "confirmed", "");
  const cancelled = await updateOrderStatus(order._id, "cancelled", "test");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(await stockOf(product._id), 4);

  await assert.rejects(updateOrderStatus(order._id, "shipped", ""));
  assert.equal(await stockOf(product._id), 4);
});

// يقطع الاتصال ثم يعيده قبل أن ينتهي، فالاختبارات التالية تجد اتصالًا سليمًا
test("انقطاع الاتصال بـ DB في منتصف الطلب: لا مخزون مخصوم ولا سلة مفرغة بعد العودة", async (t) => {
  const { userId, addressId } = await makeCustomer();
  const product = await makeProduct(5);
  await fillCart(userId, [{ product: product._id, quantity: 2 }]);

  // يحاكي موت الدالة أو انقطاع الشبكة بعد خصم المخزون وقبل حفظ الطلب.
  // هنا لا يستطيع أي catch أن يُرجع شيئًا (لا اتصال)، فالضمان الوحيد هو الـ transaction
  t.mock.method(Order, "create", async () => {
    await mongoose.disconnect();
    throw new Error("simulated crash: connection lost");
  });

  await assert.rejects(createOrder(userId, addressId, "cod"));

  t.mock.restoreAll();
  await connectTestDb();

  assert.equal(await stockOf(product._id), 5);
  assert.equal(await cartSize(userId), 1);
  assert.equal(await Order.countDocuments(), 0);
});

test("إلغاء الزبون والأدمن في نفس اللحظة: المخزون يُرجَع مرة واحدة فقط", async () => {
  const { userId, addressId } = await makeCustomer();
  const product = await makeProduct(3);
  await fillCart(userId, [{ product: product._id, quantity: 3 }]);
  const order = await createOrder(userId, addressId, "cod");

  const results = await Promise.allSettled([
    cancelMyOrder(userId, order._id),
    updateOrderStatus(order._id, "cancelled", "admin"),
  ]);

  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(await stockOf(product._id), 3);
});

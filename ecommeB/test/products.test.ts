/** @format */
// اختبارات القوائم والفهارس (GUIDE §0: "index و EXPLAIN قبل أي حل كبير"):
// - كل قائمة منتجات لها حد أعلى، حتى بلا limit.
// - استعلامات صفحة المتجر تستعمل فهرسًا (IXSCAN) ولا ترتّب في الذاكرة (SORT).
// - سكربت db:indexes يبني الفهارس فعلًا على قاعدة فارغة.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import mongoose from "mongoose";

import Product from "../src/models/productModel.js";
import Order from "../src/models/orderModel.js";
import "../src/models/categoryModel.js";
import "../src/models/subCategoryModel.js";
import "../src/models/brandModel.js";
import {
  listProducts,
  parseProductListQuery,
} from "../src/services/productService.js";
import { useTestDb, testDbUri, DB_NAME } from "./helpers/db.js";

useTestDb();

const categories = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
const brands = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];

const seedProducts = (count: number) =>
  Product.insertMany(
    Array.from({ length: count }, (_, i) => ({
      name: `Product ${i}`,
      description: "Test product",
      price: 10 + (i % 50),
      category: categories[i % 2],
      brand: brands[i % 2],
      images: ["https://example.test/p.png"],
      stock: 5,
      rating: { value: i % 5, count: i },
    })),
  );

// الخطة الفائزة فقط كنص (rejectedPlans فيها SORT و COLLSCAN طبيعيًا).
// النص يغطي شكلي الـ planner (الكلاسيكي و SBE) دون الاعتماد على بنيتها
const planOf = async (query: mongoose.Query<unknown, unknown>) => {
  const explain = (await query.explain("queryPlanner")) as {
    queryPlanner: { winningPlan: unknown };
  };
  return JSON.stringify(explain.queryPlanner.winningPlan);
};

const assertUsesIndex = (plan: string, label: string) => {
  assert.ok(plan.includes("IXSCAN"), `${label}: expected IXSCAN\n${plan}`);
  assert.ok(!plan.includes("COLLSCAN"), `${label}: full collection scan`);
  assert.ok(
    !plan.includes('"stage":"SORT"'),
    `${label}: sort done in memory, not from the index`,
  );
};

// ===================== الحد الأعلى =====================

test("بلا limit: صفحة افتراضية من 12 منتجًا، لا كل المنتجات", async () => {
  await seedProducts(60);
  const result = await listProducts(parseProductListQuery({}));
  assert.equal(result.products.length, 12);
  assert.equal(result.limit, 12);
  assert.equal(result.total, 60);
  assert.equal(result.pages, 5);
});

test("limit أكبر من الحد: يُقصّ إلى 50، حتى لو استُدعيت الخدمة مباشرة", async () => {
  await seedProducts(60);
  const viaQuery = await listProducts(parseProductListQuery({ limit: "1000" }));
  assert.equal(viaQuery.products.length, 50);

  const direct = await listProducts({ limit: 1000 });
  assert.equal(direct.products.length, 50);
});

test("الصفحة الأخيرة: الباقي فقط", async () => {
  await seedProducts(30);
  const result = await listProducts(
    parseProductListQuery({ limit: "12", page: "3" }),
  );
  assert.equal(result.products.length, 6);
  assert.equal(result.page, 3);
});

// ===================== الفهارس (EXPLAIN) =====================

test("صفحة المتجر: كل فلتر وترتيب أساسي يستعمل فهرسًا", async () => {
  await seedProducts(200);

  const cases: [string, Record<string, unknown>, Record<string, 1 | -1>][] = [
    ["category + newest", { category: categories[0] }, { _id: -1 }],
    ["brand + newest", { brand: brands[1] }, { _id: -1 }],
    ["price ascending", {}, { price: 1, _id: -1 }],
    ["price descending", {}, { price: -1, _id: 1 }],
    ["price range", { price: { $gte: 20, $lte: 30 } }, { price: 1, _id: -1 }],
    [
      "rating",
      {},
      { "rating.value": -1, "rating.count": -1, _id: -1 },
    ],
  ];

  for (const [label, filter, sort] of cases) {
    const plan = await planOf(Product.find(filter).sort(sort).limit(12));
    assertUsesIndex(plan, label);
  }
});

test("لوحة الأدمن: الطلبات حسب الحالة، الأحدث أولًا، من الفهرس", async () => {
  // بيانات حقيقية ضرورية: على collection فارغة تتعادل الخطط ويختار MongoDB أيًّا منها
  await Order.collection.insertMany(
    Array.from({ length: 300 }, (_, i) => ({
      orderNumber: i,
      status: ["pending", "confirmed", "shipped"][i % 3],
    })),
  );
  const plan = await planOf(
    Order.find({ status: "pending" }).sort({ _id: -1 }).limit(20),
  );
  assertUsesIndex(plan, "orders by status");
});

// ===================== سكربت الإنتاج =====================

test("npm run db:indexes يبني الفهارس على قاعدة فارغة", async () => {
  // قاعدة منفصلة بلا أي فهرس، كما تكون Atlas قبل أول تشغيل
  const dbName = "indexes-script-test";
  const uri = testDbUri().replace(/\/(\?|$)/, `/${dbName}$1`);

  const run = promisify(execFile);
  const { stdout } = await run(
    process.execPath,
    ["--import", "tsx", "src/scripts/createIndexes.ts"],
    { env: { ...process.env, MONGO_URI: uri }, cwd: process.cwd() },
  );
  assert.match(stdout, new RegExp(`Connected to database "${dbName}"`));
  assert.doesNotMatch(stdout, /✖/);

  const names = Object.keys(
    await mongoose.connection
      .useDb(dbName)
      .collection("products")
      .indexInformation(),
  );
  for (const expected of [
    "category_1__id_-1",
    "brand_1__id_-1",
    "price_1__id_-1",
    "rating.value_-1_rating.count_-1__id_-1",
  ]) {
    assert.ok(names.includes(expected), `missing index ${expected}: ${names}`);
  }
  assert.ok(DB_NAME !== dbName);
});

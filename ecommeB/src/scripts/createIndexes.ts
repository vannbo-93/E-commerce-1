/** @format */
// يبني كل الفهارس المعرّفة في الموديلات على القاعدة التي يشير إليها MONGO_URI.
// لماذا سكربت: في الإنتاج لا تُبنى الفهارس عند تشغيل الـ API (كانت تبطئ كل بداية
// باردة على Vercel)، فأي فهرس جديد في موديل لا يصل إلى Atlas إلا بتشغيل هذا.
//
// التشغيل بعد كل deploy يضيف فهرسًا:  npm run db:indexes
//
// createIndexes لا syncIndexes: يضيف الناقص فقط، ولا يحذف أي فهرس موجود في القاعدة
// (syncIndexes يحذف ما ليس في الموديل، ومنه أي فهرس أُضيف يدويًا من Atlas).
// بناء فهرس على collection موجودة آمن أثناء عمل الموقع (MongoDB 4.2+ لا يقفلها).
import "dotenv/config";
import mongoose from "mongoose";

import "../models/addressModel.js";
import "../models/brandModel.js";
import "../models/cartModel.js";
import "../models/categoryModel.js";
import "../models/contactMessageModel.js";
import "../models/counterModel.js";
import "../models/newsletterModel.js";
import "../models/orderModel.js";
import "../models/productModel.js";
import "../models/reviewModel.js";
import "../models/subCategoryModel.js";
import "../models/userModel.js";
import "../models/wishlistModel.js";

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("MONGO_URI is not set");
    process.exit(1);
  }

  await mongoose.connect(uri, { autoIndex: false });
  // اسم القاعدة فقط (لا الرابط: فيه كلمة المرور)، ليتأكد من يشغّله أنها القاعدة المقصودة
  console.log(`Connected to database "${mongoose.connection.name}"`);

  let failed = 0;
  for (const model of Object.values(mongoose.models)) {
    try {
      await model.createIndexes();
      const names = Object.keys(await model.collection.indexInformation());
      console.log(`✔ ${model.modelName}: ${names.join(", ")}`);
    } catch (err) {
      // الفشل الشائع: فهرس unique وبيانات مكررة موجودة. يُبلَّغ ويُكمل الباقي
      failed += 1;
      console.error(`✖ ${model.modelName}:`, (err as Error).message);
    }
  }

  await mongoose.disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error("Failed to create indexes:", err);
  await mongoose.disconnect();
  process.exit(1);
});

/** @format */
// قاعدة MongoDB حقيقية في الذاكرة (replica set: الـ transactions تشترطها)،
// مشتركة بين ملفات الاختبار. لا تلمس قاعدة الإنتاج أبدًا.
import { before, after, beforeEach } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

export const DB_NAME = "shop-test";

let replSet: MongoMemoryReplSet;

export const testDbUri = () => replSet.getUri();

export const connectTestDb = () =>
  mongoose.connect(replSet.getUri(), { dbName: DB_NAME });

// يسجّل before / after / beforeEach في ملف الاختبار الذي يستدعيه
export const useTestDb = () => {
  before(async () => {
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: "wiredTiger" },
    });
    await connectTestDb();
  });

  after(async () => {
    await mongoose.disconnect();
    await replSet.stop();
  });

  // قاعدة نظيفة لكل اختبار، مع الـ collections والفهارس جاهزة قبل أي transaction
  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
    await Promise.all(
      Object.values(mongoose.models).map(async (m) => {
        await m.createCollection();
        await m.syncIndexes();
      }),
    );
  });
};

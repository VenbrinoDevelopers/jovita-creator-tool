import { createConnection } from 'mongoose';

/** Explicit migration for the unique sparse index that rejected a second empty alias array. */
async function main(): Promise<void> {
  const connection = await createConnection(process.env.DATABASE_URL ?? 'mongodb://127.0.0.1:27017',
    { dbName: process.env.DATABASE_NAME ?? 'jovita_broker' }).asPromise();
  try {
    const operations = connection.collection('broker_operations');
    const current = (await operations.indexes()).find(index => index.name === 'manifestAliases_1');
    if (current?.unique && current.partialFilterExpression?.manifestAliases?.$type === 'string') {
      process.stdout.write('Manifest alias index already repaired\n');
      return;
    }
    const duplicates = await operations.aggregate([
      { $unwind: '$manifestAliases' },
      { $match: { manifestAliases: { $type: 'string' } } },
      { $group: { _id: '$manifestAliases', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 1 },
    ]).toArray();
    if (duplicates.length) throw new Error('Duplicate manifest aliases must be resolved before replacing the index');
    if (current) await operations.dropIndex('manifestAliases_1');
    await operations.createIndex({ manifestAliases: 1 }, {
      name: 'manifestAliases_1', unique: true,
      partialFilterExpression: { manifestAliases: { $type: 'string' } },
    });
    process.stdout.write('Manifest alias index repaired\n');
  } finally { await connection.close(); }
}

await main();

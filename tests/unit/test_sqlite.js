'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 1. Prefix-only module check: bare require('sqlite') must fail
assert.throws(() => require('sqlite'), { code: 'MODULE_NOT_FOUND' });

const sqlite = require('node:sqlite');
const { DatabaseSync, StatementSync, backup, constants } = sqlite;

assert.strictEqual(typeof DatabaseSync, 'function');
assert.strictEqual(typeof StatementSync, 'function');
assert.strictEqual(typeof backup, 'function');
assert.strictEqual(constants.SQLITE_CHANGESET_OMIT, 0);
assert.strictEqual(constants.SQLITE_CHANGESET_REPLACE, 1);
assert.strictEqual(constants.SQLITE_CHANGESET_ABORT, 2);

// 2. StatementSync cannot be constructed directly
assert.throws(() => new StatementSync(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });

async function main() {
  // 3. In-memory CRUD, null-prototype rows, positional & named params, BigInt, Blobs
  const db = new DatabaseSync(':memory:');
  assert.strictEqual(db.isOpen, true);
  assert.strictEqual(db.isTransaction, false);
  assert.strictEqual(db.location(), null);

  assert.strictEqual(
    db.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        price REAL DEFAULT 0.0,
        tag TEXT UNIQUE,
        payload BLOB
      ) STRICT;
    `),
    undefined
  );

  const ins = db.prepare('INSERT INTO items (name, price, tag, payload) VALUES (?, ?, ?, ?)');
  const r1 = ins.run('Widget', 9.99, 'w1', new Uint8Array([1, 2, 3, 4]));
  assert.strictEqual(r1.changes, 1);
  assert.strictEqual(r1.lastInsertRowid, 1);

  const r2 = ins.run('Gadget', 19.5, 'g1', null);
  assert.strictEqual(r2.changes, 1);
  assert.strictEqual(r2.lastInsertRowid, 2);

  // UNIQUE constraint error shape
  assert.throws(
    () => ins.run('Dup', 1.0, 'w1', null),
    (err) => err.code === 'ERR_SQLITE_ERROR' && err.errcode === 2067 && err.errstr === 'constraint failed'
  );

  // NOT NULL constraint error shape
  assert.throws(
    () => ins.run(null, 1.0, 'n1', null),
    (err) => err.code === 'ERR_SQLITE_ERROR' && err.errcode === 1299
  );

  // Query rows are null-prototype objects by default
  const selOne = db.prepare('SELECT id, name, price, payload FROM items WHERE id = :id');
  const row = selOne.get({ id: 1 });
  assert.strictEqual(Object.getPrototypeOf(row), null);
  assert.strictEqual(row.id, 1);
  assert.strictEqual(row.name, 'Widget');
  assert.strictEqual(row.price, 9.99);
  assert.ok(row.payload instanceof Uint8Array);
  assert.deepStrictEqual(Array.from(row.payload), [1, 2, 3, 4]);
  assert.strictEqual(selOne.sourceSQL, 'SELECT id, name, price, payload FROM items WHERE id = :id');
  assert.strictEqual(selOne.expandedSQL, 'SELECT id, name, price, payload FROM items WHERE id = 1');

  // setReturnArrays + setReadBigInts
  selOne.setReturnArrays(true);
  selOne.setReadBigInts(true);
  const arrRow = selOne.get({ ':id': 2 });
  assert.ok(Array.isArray(arrRow));
  assert.strictEqual(arrRow[0], 2n);
  assert.strictEqual(arrRow[1], 'Gadget');

  // iterate()
  const selAll = db.prepare('SELECT id, name FROM items ORDER BY id ASC');
  const names = [];
  for (const it of selAll.iterate()) {
    names.push(it.name);
  }
  assert.deepStrictEqual(names, ['Widget', 'Gadget']);

  // ALTER TABLE ADD / DROP COLUMN reflected in prepared statements
  db.exec('ALTER TABLE items ADD COLUMN stock INTEGER DEFAULT 10');
  const afterAdd = db.prepare('SELECT * FROM items WHERE id = 1').get();
  assert.strictEqual(afterAdd.stock, 10);
  db.exec('ALTER TABLE items DROP COLUMN stock');
  const afterDrop = db.prepare('SELECT * FROM items WHERE id = 1').get();
  assert.strictEqual('stock' in afterDrop, false);

  // Transactions & savepoints
  db.exec('BEGIN');
  assert.strictEqual(db.isTransaction, true);
  db.prepare('UPDATE items SET price = 42.0 WHERE id = 1').run();
  db.exec('SAVEPOINT sp1');
  db.prepare('DELETE FROM items WHERE id = 2').run();
  db.exec('ROLLBACK TO sp1');
  db.exec('COMMIT');
  assert.strictEqual(db.isTransaction, false);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS cnt FROM items').get().cnt, 2);
  assert.strictEqual(db.prepare('SELECT price FROM items WHERE id = 1').get().price, 42.0);

  // Tag store
  const tag = db.createTagStore(10);
  const found = tag.get`SELECT name FROM items WHERE id = ${2}`;
  assert.strictEqual(found.name, 'Gadget');
  tag.clear();

  // Finalized statement throws ERR_INVALID_STATE
  selOne.close();
  assert.throws(() => selOne.get({ id: 1 }), { code: 'ERR_INVALID_STATE' });

  // File persistence & backup()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-sqlite-'));
  const dbFile = path.join(tmpDir, 'test.db');
  const backupFile = path.join(tmpDir, 'backup.db');
  try {
    const fdb = new DatabaseSync(dbFile);
    assert.strictEqual(fdb.location(), dbFile);
    fdb.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)');
    fdb.prepare('INSERT INTO kv VALUES (?, ?)').run('hello', 'world');
    let progressCalled = false;
    const pages = await backup(fdb, backupFile, {
      progress(info) {
        progressCalled = info.remainingPages === 0;
      },
    });
    assert.ok(pages >= 1);
    assert.strictEqual(progressCalled, true);
    fdb.close();
    assert.strictEqual(fdb.isOpen, false);

    // Reopen persisted file and backup file
    const fdb2 = new DatabaseSync(dbFile, { readOnly: true });
    assert.strictEqual(fdb2.prepare('SELECT v FROM kv WHERE k = ?').get('hello').v, 'world');
    assert.throws(
      () => fdb2.exec("INSERT INTO kv VALUES ('a', 'b')"),
      (err) => err.code === 'ERR_SQLITE_ERROR' && err.errcode === 8
    );
    fdb2.close();

    const bdb = new DatabaseSync(backupFile);
    assert.strictEqual(bdb.prepare('SELECT v FROM kv WHERE k = ?').get('hello').v, 'world');
    bdb.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  db.close();
  console.log('ALL SQLITE TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import sqlite from 'node:sqlite';

const db = new sqlite.Database(':memory:');

// Test 1: TEXT PRIMARY KEY allows NULL
db.exec('CREATE TABLE test_null_text (id TEXT PRIMARY KEY, value TEXT)');
db.prepare('INSERT INTO test_null_text (value) VALUES (?)').run('test');
const nullResult = db.prepare('SELECT * FROM test_null_text').get();
console.log('TEXT PRIMARY KEY allows NULL:', nullResult);

// Test 2: INTEGER PRIMARY KEY auto-generates
db.exec('CREATE TABLE test_null_int (id INTEGER PRIMARY KEY, value TEXT)');
db.prepare('INSERT INTO test_null_int (value) VALUES (?)').run('test');
const intResult = db.prepare('SELECT * FROM test_null_int').get();
console.log('INTEGER PRIMARY KEY auto-generates:', intResult);

// Test 3: WITHOUT ROWID requires explicit value
db.exec('CREATE TABLE test_without_rowid (id TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID');
try {
  db.prepare('INSERT INTO test_without_rowid (value) VALUES (?)').run('test');
  console.log('WITHOUT ROWID allows NULL: true');
} catch (e) {
  console.log('WITHOUT ROWID rejects NULL:', e.message);
}

db.close();

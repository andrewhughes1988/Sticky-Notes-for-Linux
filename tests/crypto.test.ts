import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import {
  AesGcmNoteCipher,
  generateDataEncryptionKey,
  KeyringUnlockError,
  unlockNoteEncryptionKey,
} from '../src/main/crypto';
import { DatabaseService } from '../src/main/database';

test('AesGcmNoteCipher encrypts with unique IVs, authenticates AAD, and detects tampering', () => {
  const key = generateDataEncryptionKey();
  const cipher = new AesGcmNoteCipher(key);

  const enc1 = cipher.encrypt('Secret meeting notes', 'note-1:content_plain');
  const enc2 = cipher.encrypt('Secret meeting notes', 'note-1:content_plain');
  assert.ok(cipher.isEncrypted(enc1));
  assert.notEqual(enc1, enc2); // unique random 96-bit IV per write
  assert.equal(cipher.decrypt(enc1, 'note-1:content_plain'), 'Secret meeting notes');

  // Swapping AAD (different note or field) must fail authentication
  assert.throws(() => cipher.decrypt(enc1, 'note-2:content_plain'));
  assert.throws(() => cipher.decrypt(enc1, 'note-1:title'));

  // Wrong key must fail authentication
  const otherCipher = new AesGcmNoteCipher(generateDataEncryptionKey());
  assert.throws(() => otherCipher.decrypt(enc1, 'note-1:content_plain'));

  // Tampering with ciphertext byte must fail authentication
  const tampered = enc1.slice(0, -2) + (enc1.endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => cipher.decrypt(tampered, 'note-1:content_plain'));
});

test('startup reports actionable guidance when the desktop keyring cannot unlock notes', () => {
  const keyring = {
    isAvailable: () => true,
    backendName: () => 'gnome-libsecret',
    seal: (secretHex: string) => secretHex,
    unseal: () => {
      throw new Error('keyring is locked');
    },
  };

  assert.throws(
    () => unlockNoteEncryptionKey(keyring, 'wrapped-key'),
    (error: unknown) => {
      assert.ok(error instanceof KeyringUnlockError);
      assert.match(error.userMessage, /unlock your desktop keyring/i);
      assert.match(error.userMessage, /available to this session/i);
      return true;
    }
  );
});

test('startup classifies a missing or unavailable keyring as an unlock error', () => {
  const keyring = {
    isAvailable: () => false,
    backendName: () => 'basic_text',
    seal: (secretHex: string) => secretHex,
    unseal: (sealedBase64: string) => sealedBase64,
  };

  assert.throws(() => unlockNoteEncryptionKey(keyring, 'wrapped-key'), KeyringUnlockError);
  assert.throws(() => unlockNoteEncryptionKey(keyring, null), KeyringUnlockError);
});

test('DatabaseService encryption-at-rest eliminates plaintext on disk, preserves search, and toggles cleanly', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticky-notes-enc-'));
  const dbPath = path.join(tempDir, 'encrypted.db');
  const secretPhrase = 'UltraSecretProjectPhoenix2026';

  try {
    const db = new DatabaseService(dbPath);
    const note = db.createNote({
      id: 'enc-note-1',
      title: 'Confidential',
      content_html: `<p>${secretPhrase}</p>`,
      content_plain: secretPhrase,
      color: 'yellow',
    });

    const key = generateDataEncryptionKey();
    const cipher = new AesGcmNoteCipher(key);
    db.enableEncryption(cipher, 'wrapped-key-blob');
    assert.equal(db.isEncryptionEnabled(), true);

    // Search, preview, read, update, soft-delete, and restore all work transparently while encrypted
    assert.equal(db.getNoteById(note.id)?.content_plain, secretPhrase);
    assert.equal(db.getNotePreviews({ search: 'Phoenix' })[0]?.id, note.id);
    assert.match(db.getNotePreviews({ search: 'Phoenix' })[0]?.preview ?? '', /Phoenix/);

    db.updateNote(note.id, {
      content_html: `<p>${secretPhrase} Updated</p>`,
      content_plain: `${secretPhrase} Updated`,
    });
    assert.equal(db.getNoteById(note.id)?.content_plain, `${secretPhrase} Updated`);

    db.deleteNote(note.id);
    assert.equal(db.getDeletedNotes().length, 1);
    assert.equal(db.getDeletedNotes()[0]?.preview, `${secretPhrase} Updated`);
    db.restoreNote(note.id);
    assert.equal(db.getNotePreviews({ search: 'Updated' })[0]?.id, note.id);

    db.close();

    // Verify raw SQLite file on disk contains ZERO plaintext occurrences of secretPhrase
    const rawFile = fs.readFileSync(dbPath);
    assert.equal(rawFile.includes(Buffer.from(secretPhrase, 'utf8')), false);

    // Verify raw SQLite notes table stores enc:v1: ciphertext and FTS5 table is empty
    const inspect = new Database(dbPath, { readonly: true });
    try {
      const row = inspect
        .prepare('SELECT title, content_html, content_plain FROM notes WHERE id = ?')
        .get(note.id) as { title: string; content_html: string; content_plain: string };
      assert.ok(row.title.startsWith('enc:v1:'));
      assert.ok(row.content_html.startsWith('enc:v1:'));
      assert.ok(row.content_plain.startsWith('enc:v1:'));
      assert.deepEqual(inspect.prepare('SELECT COUNT(*) AS n FROM notes_fts_docsize').get(), { n: 0 });
      assert.deepEqual(
        inspect.prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH '\"Phoenix\"'").all(),
        []
      );
    } finally {
      inspect.close();
    }

    // Reopening encrypted DB fails closed until unlocked with the right cipher
    const lockedDb = new DatabaseService(dbPath);
    try {
      assert.equal(lockedDb.isEncryptionEnabled(), true);
      assert.throws(() => lockedDb.getNoteById(note.id), /locked/i);
      assert.throws(() => lockedDb.unlockWithCipher(new AesGcmNoteCipher(generateDataEncryptionKey())));

      lockedDb.unlockWithCipher(new AesGcmNoteCipher(key));
      assert.equal(lockedDb.getNoteById(note.id)?.content_plain, `${secretPhrase} Updated`);

      // Disabling encryption restores plaintext + FTS5 index cleanly
      lockedDb.disableEncryption();
      assert.equal(lockedDb.isEncryptionEnabled(), false);
      assert.equal(lockedDb.getNotePreviews({ search: 'Phoenix' })[0]?.id, note.id);
    } finally {
      lockedDb.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Enabling encryption removes plaintext pre-upgrade backups and nothing else', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticky-notes-enc-backups-'));
  const dbPath = path.join(tempDir, 'notes.db');
  try {
    const db = new DatabaseService(dbPath);
    db.createNote({ id: 'n1', title: 'Secret', content_plain: 'plaintext secret' });
    const backup = `${dbPath}.pre-v4-6a4e4829-7922-4515-b006-c0b35395e98e.bak`;
    fs.writeFileSync(backup, 'plaintext secret', { mode: 0o600 });
    const unrelated = path.join(tempDir, 'notes.db.manual-copy.bak');
    fs.writeFileSync(unrelated, 'keep me');
    assert.equal(db.listMigrationBackups().length, 1);

    db.enableEncryption(new AesGcmNoteCipher(generateDataEncryptionKey()), 'wrapped-key');

    assert.equal(fs.existsSync(backup), false);
    assert.equal(db.listMigrationBackups().length, 0);
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep me');
    db.close();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Encrypted previews page the same as unencrypted ones, with and without search', () => {
  const db = new DatabaseService(':memory:');
  try {
    for (let i = 0; i < 5; i++) {
      db.createNote({ id: `n${i}`, content_plain: `note ${i}${i % 2 ? ' odd' : ''}`, updated_at: 1000 + i });
    }
    const pages = () => ({
      first: db.getNotePreviews({ limit: 2, offset: 0 }).map((n) => n.id),
      second: db.getNotePreviews({ limit: 2, offset: 2 }).map((n) => n.id),
      last: db.getNotePreviews({ limit: 2, offset: 4 }).map((n) => n.id),
      search: db.getNotePreviews({ search: 'odd', limit: 1, offset: 1 }).map((n) => n.id),
    });
    const plain = pages();
    db.enableEncryption(new AesGcmNoteCipher(generateDataEncryptionKey()), 'wrapped-key');
    assert.deepEqual(pages(), plain);
    assert.deepEqual(plain.first, ['n4', 'n3']);
    assert.deepEqual(plain.last, ['n0']);
    assert.deepEqual(plain.search, ['n1']);
  } finally {
    db.close();
  }
});

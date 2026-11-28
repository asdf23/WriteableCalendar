import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import ICAL from 'ical.js';

const require = createRequire(import.meta.url);
const implementations = [['ESM', ICAL], ['CommonJS', require('ical.js')]];

function checkFolding(library, input) {
  const folded = library.helpers.foldline(input);
  assert.equal(folded.split(`${library.newLineChar} `).join(''), input);
  const lines = folded.split(library.newLineChar);
  for (const [index, line] of lines.entries()) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= library.foldLength, 'physical line exceeds byte limit');
    if (index > 0) assert.ok(line.startsWith(' '), 'continuation needs a leading space');
    // A UTF-16 surrogate pair must never be split across physical lines.
    assert.doesNotMatch(line, /[\uD800-\uDBFF]$/u);
    assert.doesNotMatch(line, /^ ?[\uDC00-\uDFFF]/u);
  }
  return folded;
}

for (const [name, library] of implementations) {
  test(`${name}: ASCII boundaries include the continuation space`, () => {
    for (const length of [0, 1, 74, 75, 76, 148, 149, 150, 223, 224]) {
      checkFolding(library, 'A'.repeat(length));
    }
    assert.equal(library.helpers.foldline('A'.repeat(75)), 'A'.repeat(75));
    assert.equal(library.helpers.foldline('A'.repeat(150)),
      `${'A'.repeat(75)}\r\n ${'A'.repeat(74)}\r\n A`);
  });

  test(`${name}: UTF-8 boundaries preserve non-ASCII calendar text`, () => {
    for (let prefix = 0; prefix < 76; prefix++) {
      for (const character of ['é', '日', '🖊']) {
        checkFolding(library, 'A'.repeat(prefix) + character.repeat(120));
      }
    }
    checkFolding(library, 'SUMMARY:予定 – café 🖊 '.repeat(100));
  });

  test(`${name}: configured folding length and newline are respected`, () => {
    const { foldLength, newLineChar } = library;
    try {
      library.foldLength = 12;
      library.newLineChar = '\n';
      checkFolding(library, 'SUMMARY:予定 🖊 café'.repeat(20));
      // Even an impossible byte limit must consume a character, never loop.
      library.foldLength = 1;
      assert.equal(library.helpers.foldline('🖊日A'), '🖊\n 日\n A');
    } finally {
      library.foldLength = foldLength;
      library.newLineChar = newLineChar;
    }
  });

  test(`${name}: a multi-megabyte handwriting attachment survives export and parse`, () => {
    const payload = JSON.stringify(Array.from({ length: 600 }, (_, index) => ({
      id: `stroke-${index}`, tool: 'pen',
      samples: Array.from({ length: 100 }, () => [0.123456, 0.654321, 0.75, 1795287249000]).flat(),
    })));
    assert.ok(payload.length > 2 * 1024 * 1024);
    const calendar = new library.Component('vcalendar');
    calendar.addPropertyWithValue('version', '2.0');
    const event = new library.Component('vevent');
    event.addPropertyWithValue('uid', 'event-1');
    event.addPropertyWithValue('summary', '予定 – café 🖊');
    calendar.addSubcomponent(event);
    const journal = new library.Component('vjournal');
    journal.addPropertyWithValue('uid', 'ink-1');
    journal.addPropertyWithValue('x-boox-landscape-month', '2026-11');
    const binary = new library.Binary('');
    binary.setEncodedValue(payload);
    const attachment = new library.Property('attach');
    attachment.setParameter('fmttype', 'application/json');
    attachment.setParameter('encoding', 'BASE64');
    attachment.setValue(binary);
    journal.addProperty(attachment);
    calendar.addSubcomponent(journal);
    const text = calendar.toString();
    for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
    const reopened = new library.Component(library.parse(text));
    assert.equal(reopened.getFirstSubcomponent('vevent').getFirstPropertyValue('summary'), '予定 – café 🖊');
    const ink = reopened.getFirstSubcomponent('vjournal');
    assert.equal(ink.getFirstPropertyValue('x-boox-landscape-month'), '2026-11');
    assert.equal(ink.getFirstPropertyValue('attach').decodeValue(), payload);
  });
}

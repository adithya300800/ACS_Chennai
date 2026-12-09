// describeError — the one-line error summary every app_log row uses.
//
// Why this exists: a bug fired 406 times and every durable row said
// `{"name":"PrismaClientValidationError","message":""}` — recorded, but
// undiagnosable without reproducing the query by hand. The cause was
// `err.message.split('\n')[0]`: Prisma validation errors OPEN with a newline,
// so the "first line" is empty while the actual reason sits on the LAST line.
//
// Two contracts are pinned here, and they pull against each other:
//
//   1. A message that embeds a stack must NOT leak a frame into app_log.
//      safeAsync.test.js pins "first line only, no stack pollution" — an
//      earlier version of describeError appended the last line unconditionally
//      and put `at Object.<anonymous>` into the row.
//   2. A message that opens blank must still yield the reason, or fix #4 is
//      pointless.
//
// So the rule is: first line, EXCEPT when the message opens blank.

'use strict';

const { describeError } = require('../errors');

describe('describeError — one safe line for an app_log row', () => {
  it('returns the first line for an ordinary single-line error', () => {
    expect(describeError(new Error('connect ECONNREFUSED'))).toBe('connect ECONNREFUSED');
  });

  it('does NOT leak a stack frame embedded in .message', () => {
    // The pinned safeAsync contract. The first line is usable, so the last
    // line (a V8 frame) must be ignored.
    const err = new Error('line one\nline two\nline three\nat Object.<anonymous>');
    expect(describeError(err)).toBe('line one');
  });

  it('falls back to the LAST non-empty line when the message opens blank', () => {
    // The Prisma shape, verbatim. This is the case the whole helper exists for.
    const err = new Error(
      '\nInvalid `prisma.drawing.findMany()` invocation:\n\n{\n'
      + '  where: { projectId: { not: String } }\n}\n\n'
      + 'Argument `not` must not be null.',
    );
    err.name = 'PrismaClientValidationError';
    expect(describeError(err)).toBe('Argument `not` must not be null.');
  });

  it('never returns an empty string for an error that HAS a message', () => {
    // The regression guard: whatever the shape, a row must not say "".
    const shapes = [
      new Error('plain'),
      new Error('  leading whitespace  '),
      new Error('\n\nonly after blank lines\n'),
    ];
    for (const err of shapes) {
      expect(describeError(err)).not.toBe('');
    }
  });

  it('returns "" for an empty or absent message rather than throwing', () => {
    expect(describeError(new Error(''))).toBe('');
    expect(describeError(undefined)).toBe('');
    expect(describeError(null)).toBe('');
    expect(describeError({})).toBe('');
  });

  it('bounds the result so one pathological message cannot bloat the row', () => {
    expect(describeError(new Error('x'.repeat(5000))).length).toBe(300);
  });
});

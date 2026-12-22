import { test, expect } from 'bun:test';
import { makeLogger } from '../src/log.ts';
import { runtimeConfig } from '../src/config.ts';

function capture(level: Parameters<typeof makeLogger>[0]) {
  const lines: string[] = [];
  const log = makeLogger(level, { write: line => { lines.push(line); } });
  return { log, lines, records: () => lines.map(line => JSON.parse(line)) };
}

test('writes one JSON line with a time, a named level and allowed fields', () => {
  const { log, lines, records } = capture('info');
  log('Gateway API request.', { level: 'info', operation: 'getStatus', status: 200, durationMs: 3 });
  log('Something failed.');
  expect(lines.every(line => line.endsWith('\n') && line.indexOf('\n') === line.length - 1)).toBe(true);
  const [request, failure] = records();
  expect(request).toEqual({ level: 'info', time: expect.any(String), msg: 'Gateway API request.', operation: 'getStatus', status: 200, durationMs: 3 });
  expect(new Date(request.time).toISOString()).toBe(request.time);
  expect(failure).toEqual({ level: 'warn', time: expect.any(String), msg: 'Something failed.' });
});

test('drops lines below the configured level', () => {
  const { log, records } = capture('warn');
  log('debug', { level: 'debug' });
  log('info', { level: 'info' });
  log('error', { level: 'error' });
  expect(records().map(record => record.msg)).toEqual(['error']);
  const silent = capture('silent');
  silent.log('error', { level: 'error' });
  expect(silent.lines).toEqual([]);
});

test('drops unknown fields and values that could be identifiers without losing the line', () => {
  const { log, lines, records } = capture('debug');
  const unsafe = { reason: '15550123456@s.whatsapp.net', operation: '15550123456', rows: 2, phone: '15550123456', text: 'private message' };
  log('Stored.', unsafe);
  expect(records()[0]).toEqual({ level: 'warn', time: expect.any(String), msg: 'Stored.', rows: 2 });
  expect(lines.join('')).not.toMatch(/15550123456|private message/);
});

test('LOG_LEVEL defaults to info and rejects unknown levels', () => {
  expect(runtimeConfig({}).logLevel).toBe('info');
  expect(runtimeConfig({ LOG_LEVEL: '' }).logLevel).toBe('info');
  expect(runtimeConfig({ LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
  expect(() => runtimeConfig({ LOG_LEVEL: 'verbose' })).toThrow('Set LOG_LEVEL to debug, info, warn, error or silent.');
});

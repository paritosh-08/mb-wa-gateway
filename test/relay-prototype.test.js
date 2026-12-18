import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTestRelay, fileClaims } from '../prototype/relay.js';

const peer = '1001@lid'; // Synthetic fixture, not a real WhatsApp ID.
const target = { botId: 'fixture-private-bot', serviceId: 'fixture-aiswini' };
const now = 1_800_000_000_000;
const packet = (id = 'fake-1', jid = peer, content = { conversation: 'synthetic message' }) => ({
  key: { id, remoteJid: jid, fromMe: false }, message: content, messageTimestamp: now / 1000,
});
const input = (message, props = {}) => ({ event: { type: 'notify', messages: [message] }, stored: true, ...props });

async function fixture(t, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wa-relay-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const posts = [], replies = [];
  let consent = { peer, ...target, enabled: true, enabledAt: now - 60_000 };
  const claimDir = join(dir, 'claims');
  const common = {
    peer, ...target, now: () => now,
    consent: async () => consent,
    postAndWait: async request => {
      posts.push(request);
      return { requestId: request.requestId, ...target, text: 'synthetic reply' };
    },
    reply: async response => { replies.push(response); },
    ...opts,
  };
  const restart = () => makeTestRelay({ ...common, claim: fileClaims(claimDir) });
  return { handle: restart(), restart, claimDir, posts, replies, setConsent: value => { consent = value; } };
}

test('one authorized live direct text reaches the fixed bot and replies only to the configured peer', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.handle(input(packet())), [{ state: 'replied' }]);
  const requestId = f.posts[0].requestId;
  assert.match(requestId, /^[0-9a-f]{64}$/);
  assert.deepEqual(f.posts, [{ botId: target.botId, requestId, text: 'synthetic message' }]);
  assert.deepEqual(f.replies, [{ peer, ...target, requestId, text: 'synthetic reply' }]);
});

test('groups, other DMs, alternate JIDs, own echoes, replay, outgoing history, media and unstored batches never relay', async t => {
  const f = await fixture(t);
  const other = packet('alt','7000@s.whatsapp.net'); other.key.remoteJidAlt = peer;
  const own = packet('own'); own.key.fromMe = true;
  const unknown = packet('unknown'); delete unknown.key.fromMe;
  const old = packet('old'); old.messageTimestamp -= 120;
  const future = packet('future'); future.messageTimestamp += 600;
  const invalid = packet('invalid'); invalid.messageTimestamp = 'abc';
  const inputs = [input(packet('group','123@g.us')), input(packet('other','9999@lid')), input(other), input(own), input(unknown),
    input(old), input(future), input(invalid), input(packet('escaped','status@broadcast')),
    input(packet('image',peer,{ imageMessage:{ caption:'do not relay' } })),
    input(packet('view-once',peer,{ viewOnceMessage:{ message:{ conversation:'do not relay' } } })),
    input(packet('ephemeral',peer,{ ephemeralMessage:{ message:{ conversation:'do not relay' } } })),
    input(packet('oversized',peer,{ conversation:'x'.repeat(4001) })), input(packet(),{stored:false}),
    input(packet(), { event:{type:'append',messages:[packet()]} }),
    input(packet(), { event:{type:'notify', requestId:'recovery',messages:[packet()]} }),
    input(packet(), { event:{type:'notify',messages:[]} }),
  ];
  for (const event of inputs) assert.deepEqual(await f.handle(event), []);
  assert.deepEqual(f.posts, []);
  assert.deepEqual(f.replies, []);
});

test('no opt-in, wrong scope, or revoked service-account consent fails closed', async t => {
  const f = await fixture(t);
  const permit = { peer, ...target, enabled: true, enabledAt: now - 1000 };
  for (const scope of [null, { ...permit, enabled:false }, { ...permit, botId:'another-bot' },
    { ...permit, peer:'2002@lid' }, { ...permit, serviceId:'wrong-service' }, { ...permit, enabledAt:now + 1000 }]) {
    f.setConsent(scope);
    assert.deepEqual(await f.handle(input(packet())), [{ state:'not-authorized' }]);
  }
  assert.deepEqual(f.posts, []);
  f.setConsent(permit);
  assert.deepEqual(await f.handle(input(packet())), [{ state:'replied' }]);
});

test('opt-out during processing prevents delivery of an otherwise valid reply', async t => {
  let f;
  f = await fixture(t, { postAndWait: async request => {
    f.setConsent(null);
    return { requestId:request.requestId, ...target, text:'do not reply' };
  } });
  assert.deepEqual(await f.handle(input(packet())), [{ state:'not-authorized' }]);
  assert.deepEqual(f.replies, []);
});

test('a misrouted or uncorrelated bot response never goes back to WhatsApp', async t => {
  for (const bad of [{botId:'public-or-wrong-bot'}, {serviceId:'unrelated-account'}, {requestId:'some-other-message'},
    {text:''}, {text:' '.repeat(4001)}, {text:{attachment:'no'}}]) {
    const f = await fixture(t, { postAndWait: async request => ({ requestId:request.requestId, ...target, text:'reply', ...bad }) });
    assert.deepEqual(await f.handle(input(packet())), [{ state:'rejected-reply' }]);
    assert.deepEqual(f.replies, []);
  }
});

test('concurrent redelivery and process restart do not resend; durable claims contain no text or IDs', async t => {
  const f = await fixture(t);
  const race = await Promise.all([f.handle(input(packet())), f.handle(input(packet()))]);
  assert.deepEqual(race.flat().map(x => x.state).sort(), ['duplicate','replied']);
  assert.deepEqual(await f.restart()(input(packet())), [{ state:'duplicate' }]);
  assert.equal(f.posts.length, 1);
  assert.equal(f.replies.length, 1);
  const files = await readdir(f.claimDir);
  assert.deepEqual(files, [f.posts[0].requestId]);
  assert.equal((await readFile(join(f.claimDir, files[0]))).length, 0);
});

test('ambiguous delivery errors do not retry automatically, and adjacent messages remain independent', async t => {
  let posts = 0;
  const f = await fixture(t, { postAndWait: async request => {
    if (++posts === 1) throw Error('simulated timeout');
    return { requestId:request.requestId, ...target, text:'synthetic reply' };
  } });
  const event = { type:'notify', messages:[packet('first'), packet('second')] };
  assert.deepEqual(await f.handle({event,stored:true}), [{state:'delivery-unknown'},{state:'replied'}]);
  assert.deepEqual(await f.restart()(input(packet('first'))), [{state:'duplicate'}]);
  assert.equal(posts,2);
  assert.equal(f.replies.length,1);
});

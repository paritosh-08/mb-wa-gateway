import test from 'node:test';
import assert from 'node:assert/strict';
import { makePrivateArchive } from '../src/archive.ts';

const ref = { chatId: '2000@g.us', messageId: 'fixture-msg' };
const owner = { kind: 'person', id: 'fixture-enba' };
const service = { kind: 'service-account', id: 'fixture-aiswini' };

function fixture() {
  let policy = { ownerId: owner.id, serviceGrant: null };
  const calls = [];
  let afterFetch = () => {};
  const backend = async (kind, value) => {
    calls.push([kind, value]);
    afterFetch();
    return kind === 'message' ? 'fixture text' : Buffer.from('fixture bytes');
  };
  const archive = makePrivateArchive({
    loadAccess: () => policy,
    readMessage: ref => backend('message', ref),
    readAttachment: ref => backend('attachment', ref),
  });
  return { archive, calls, grant: (grantedBy = owner.id) => { policy = { ...policy, serviceGrant: { serviceId: service.id, grantedBy } }; },
    after: fn => { afterFetch = fn; }, revoke: () => { policy = { ...policy, serviceGrant: null }; } };
}

test('only the owner reads rows and private attachments by default', async () => {
  const { archive, calls } = fixture();
  for (const read of [archive.message, archive.attachment]) {
    for (const actor of [null, service, { ...owner, id: 'fixture-outsider' }, { ...owner, kind: 'service-account' }]) {
      assert.deepEqual(await read(actor, ref), { state: 'denied' });
    }
    assert.deepEqual(await read(owner, { ...ref, url: 'https://example.invalid/attachment' }), { state: 'denied' });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await archive.message(owner, ref), { state: 'ok', data: 'fixture text' });
  assert.deepEqual(await archive.attachment(owner, ref), { state: 'ok', data: Buffer.from('fixture bytes') });
});

test('only a valid owner grant allows the exact service identity, and revocation stops both reads', async () => {
  const f = fixture();
  f.grant('fixture-outsider');
  assert.deepEqual(await f.archive.message(service, ref), { state: 'denied' });
  assert.equal(f.calls.length, 0);
  f.grant();
  for (const read of [f.archive.message, f.archive.attachment]) {
    assert.deepEqual(await read({ ...service, kind: 'person' }, ref), { state: 'denied' });
    assert.equal((await read(service, ref)).state, 'ok');
  }
  f.revoke();
  for (const read of [f.archive.message, f.archive.attachment]) assert.deepEqual(await read(service, ref), { state: 'denied' });
  assert.equal(f.calls.length, 2);
});

test('does not hand out bytes if the service grant is revoked during a read', async () => {
  const f = fixture();
  f.grant();
  f.after(f.revoke);
  assert.deepEqual(await f.archive.attachment(service, ref), { state: 'denied' });
  assert.equal(f.calls.length, 1);
});

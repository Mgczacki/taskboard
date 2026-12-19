import assert from 'node:assert/strict';
import test from 'node:test';
import { findTask, fromOwner, machineOf, slug, toLocal, toOwner, toStored, type Fleet } from '../server/addresses.ts';

const A = 'aaaaaaaa-1111-4111-8111-111111111111', B = 'bbbbbbbb-2222-4222-8222-222222222222', C = 'cccccccc-3333-4333-8333-333333333333';
const fleet: Fleet = { self: { name: 'MacBook', identity: A }, peers: [{ id: 'studio', name: 'Mac Studio', identity: B }, { id: 'old', name: 'Old', identity: undefined }] };
const studio = fleet.peers[0];
const tasks = [{ id: 'fix-1', num: 1 }, { id: 'studio~fix-1', num: 1, machine: { id: 'studio' } }, { id: 'studio~build-7', num: 7, machine: { id: 'studio' } }];

test('the same number on two machines is two tasks', () => {
  assert.equal(findTask('1', tasks, fleet).id, 'fix-1');
  assert.equal(findTask('#1', tasks, fleet).id, 'fix-1');
  assert.equal(findTask('macbook#1', tasks, fleet).id, 'fix-1');
  assert.equal(findTask('studio#1', tasks, fleet).id, 'studio~fix-1');
  assert.equal(findTask('Mac Studio#1', tasks, fleet).id, 'studio~fix-1');
  assert.equal(findTask('bbbbbbbb#1', tasks, fleet).id, 'studio~fix-1');
  assert.equal(findTask('studio~fix-1', tasks, fleet).id, 'studio~fix-1');
  assert.equal(findTask(`${B}~build-7`, tasks, fleet).id, 'studio~build-7');
  assert.equal(findTask(`${A}~fix-1`, tasks, fleet).id, 'fix-1');
});
test('a number alone never reaches a task of another machine', () => {
  assert.throws(() => findTask('7', tasks, fleet), /studio#7/);
  assert.throws(() => findTask('nowhere#1', tasks, fleet), /No machine nowhere/);
});
test('two machines with one name need the identity', () => {
  const twins: Fleet = { self: fleet.self, peers: [studio, { id: 'studio-2', name: 'Mac Studio', identity: C }] };
  assert.throws(() => machineOf('mac studio', twins), /More than one machine/);
  assert.equal(machineOf('cccccc', twins), 'studio-2');
  assert.equal(slug('Mac Studio'), 'mac-studio');
});
test('ids change between this server, the group file and the machine of the group', () => {
  assert.equal(toStored('fix-1', fleet), 'fix-1');
  assert.equal(toStored('studio~fix-1', fleet), `${B}~fix-1`);
  assert.equal(toStored(`${A}~fix-1`, fleet), 'fix-1');
  assert.equal(toLocal(`${B}~fix-1`, fleet), 'studio~fix-1');
  assert.equal(toLocal(`${C}~x`, fleet), `${C}~x`);
  assert.equal(toOwner('fix-1', studio, fleet), `${A}~fix-1`);
  assert.equal(toOwner('studio~fix-1', studio, fleet), 'fix-1');
  assert.equal(fromOwner('fix-1', studio, fleet), 'studio~fix-1');
  assert.equal(fromOwner(`${A}~fix-1`, studio, fleet), 'fix-1');
  assert.throws(() => toStored('old~x', fleet), /did not report its identity/);
});

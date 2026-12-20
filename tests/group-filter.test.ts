import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hideKey, mergeOrder, parseFilter, pickMachine, setHidden, splitGroups, tasksOfShown } from '../web/src/groupFilter.ts';

const on = (id: string) => ({ id, name: id });
const group = (id: string, tasks: string[], machine?: string) => ({ id, name: id, color: '#fff', created: '2026-12-20', tasks, ...(machine ? { machine: on(machine) } : {}) });
const groups = [group('one', ['1']), group('two', ['2']), group('a~x', ['3'], 'a'), group('b~y', ['4', '1'], 'b')];
const known = ['local', 'a', 'b'];
const all = parseFilter(null);
const ids = (f: typeof all, k = known) => splitGroups(groups, f, k).shown.map(g => g.id);

test('no choice shows all groups; a click shows one machine; more clicks add machines', () => {
  assert.deepEqual(ids(all), ['one', 'two', 'a~x', 'b~y']);
  const a = pickMachine(all, 'a', known);
  assert.deepEqual(ids(a), ['a~x']);
  const ab = pickMachine(a, 'b', known);
  assert.deepEqual(ids(ab), ['a~x', 'b~y']);
  assert.equal(splitGroups(groups, ab, known).other, 2);
  assert.deepEqual(ids(pickMachine(ab, 'a', known)), ['b~y']);
});

test('taking out the last machine, or choosing every machine, shows all', () => {
  const a = pickMachine(all, 'a', known);
  assert.deepEqual(pickMachine(a, 'a', known).machines, []);
  assert.deepEqual(pickMachine(pickMachine(a, 'b', known), 'local', known).machines, []);
});

test('a chosen machine that was removed does not leave an empty list', () => {
  assert.deepEqual(ids({ machines: ['gone'], hidden: [] }), ['one', 'two', 'a~x', 'b~y']);
});

test('a hidden group leaves the list and comes back; a new group with its id is not hidden', () => {
  const f = setHidden(all, groups[1], true);
  assert.deepEqual(ids(f), ['one', 'a~x', 'b~y']);
  assert.deepEqual(splitGroups(groups, f, known).hidden.map(g => g.id), ['two']);
  assert.deepEqual(setHidden(f, groups[1], false), all);
  assert.ok(!f.hidden.includes(hideKey({ ...groups[1], created: '2026-12-21' })));
});

test('the graph keeps tasks of shown groups and tasks in no group', () => {
  const tasks = ['1', '2', '3', '4', '5'].map(id => ({ id }));
  assert.deepEqual(tasksOfShown(tasks, groups, [groups[3]]).map(t => t.id), ['1', '4', '5']);
});

test('moving a visible tab keeps the places of the groups out of view', () => {
  assert.deepEqual(mergeOrder(['a', 'b', 'c', 'd'], ['d', 'a', 'c']), ['d', 'b', 'a', 'c']);
});

test('damaged saved text means all groups', () => {
  for (const s of ['{', 'null', '[]', '{"machines":3,"hidden":[1]}']) assert.deepEqual(parseFilter(s), all);
});

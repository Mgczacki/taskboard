import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allMachines, hideKey, hideMachine, machinesOff, mergeOrder, offInView, onMachines, onlyMachine, parseFilter, setHidden, splitGroups, tasksOfShown } from '../web/src/groupFilter.ts';

const on = (id: string) => ({ id, name: id });
const group = (id: string, tasks: string[], machine?: string) => ({ id, name: id, color: '#fff', created: '2026-12-20', tasks, ...(machine ? { machine: on(machine) } : {}) });
const groups = [group('one', ['1']), group('two', ['2']), group('a~x', ['3'], 'a'), group('b~y', ['4', '1'], 'b')];
const known = ['local', 'a', 'b'];
const all = parseFilter(null);
const ids = (f: typeof all, k = known) => splitGroups(groups, f, k).shown.map(g => g.id);

test('Only shows one machine, and the same click again shows all', () => {
  assert.deepEqual(ids(all), ['one', 'two', 'a~x', 'b~y']);
  const a = onlyMachine(all, 'a', known);
  assert.deepEqual(ids(a), ['a~x']);
  assert.equal(splitGroups(groups, a, known).other, 3);
  assert.deepEqual(ids(onlyMachine(a, 'b', known)), ['b~y']);
  assert.deepEqual(onlyMachine(a, 'a', known), all);
  assert.deepEqual(allMachines(a), all);
});

test('Hide takes out machines, but never the last one', () => {
  const a = hideMachine(all, 'a', true, known), ab = hideMachine(a, 'b', true, known);
  assert.deepEqual(ids(a), ['one', 'two', 'b~y']);
  assert.deepEqual(ids(ab), ['one', 'two']);
  assert.equal(hideMachine(ab, 'local', true, known), ab);
  assert.deepEqual(ids(hideMachine(ab, 'a', false, known)), ['one', 'two', 'a~x']);
  // Show on a machine that Only left out adds it
  assert.deepEqual(ids(hideMachine(onlyMachine(all, 'a', known), 'b', false, known)), ['a~x', 'b~y']);
});

test('a machine paired later shows after Hide and not after Only', () => {
  const later = [...known, 'c'];
  assert.deepEqual([...machinesOff(hideMachine(all, 'a', true, known), later)], ['a']);
  assert.ok(machinesOff(onlyMachine(all, 'a', known), later).has('c'));
});

test('a choice saved before machines could be hidden stays valid', () => {
  assert.deepEqual(ids(parseFilter('{"machines":["a","b"],"hidden":[]}')), ['a~x', 'b~y']);
});

test('tasks follow the machine they run on', () => {
  const tasks = [{ id: '1' }, { id: 'a~3', machine: { id: 'a' } }], off = new Set(['a']);
  assert.deepEqual(onMachines(tasks, off).map(t => t.id), ['1']);
  assert.equal(onMachines(tasks, new Set()), tasks);
  assert.deepEqual([...offInView('live', groups, off)], ['a']);
  assert.deepEqual([...offInView('g:one', groups, off)], ['a']);
  // a hand-picked view and a group of a hidden machine show all their tasks
  assert.equal(offInView('t:a~3', groups, off).size, 0);
  assert.equal(offInView('g:a~x', groups, off).size, 0);
});

test('a chosen machine that was removed does not leave an empty list', () => {
  assert.deepEqual(ids({ machines: ['gone'], off: ['gone'], hidden: [] }), ['one', 'two', 'a~x', 'b~y']);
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

// How the page writes a task and a group. Each machine counts its own task numbers, and two machines can have a group
// with the same name, so a task or a group of another machine shows its machine. The same forms work in tb (bin/tb).
// id: the key of the machine on this server. address: its own name, or name-d93b when two machines have one name.
type On = { machine?: { id: string; name: string; address?: string } };
// #12 on this machine, studio#12 on the paired machine studio
export const taskRef = (t: On & { num: number }) => `${t.machine ? t.machine.address || t.machine.id : ''}#${t.num}`;
// The task name in a notice that has only the number: a number of this machine, or the whole studio#12
export const refOf = (num: number | string) => String(num).includes('#') ? String(num) : `#${num}`;
export const numOf = (t: On & { num: number }) => t.machine ? taskRef(t) : t.num;
// Release, or "Release · Studio" for a group that the machine Studio owns
export const groupLabel = (g: On & { name: string }) => g.machine ? `${g.name} · ${g.machine.name}` : g.name;

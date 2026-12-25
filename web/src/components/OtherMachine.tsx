// The line above a card of a paired machine (server/peer-cards.ts): which machine has the card. While that machine is
// offline, the buttons of the card are off.
import type { ReactNode } from 'react';
import type { OnMachine } from '../api';
import { useStoreValue } from '../api';

export const OtherMachine = ({ of, children }: { of: OnMachine; children: ReactNode }) => of.machine ? <Remote machine={of.machine}>{children}</Remote> : <>{children}</>;
function Remote({ machine, children }: { machine: NonNullable<OnMachine['machine']>; children: ReactNode }) {
  const machines = useStoreValue(s => s.machines);
  const offline = machines.some(m => m.id === machine.id && !m.online);
  return <>
    <div className="on-machine"><span className="chip">On {machine.name}</span>{offline && <span className="sub">This machine is offline. The card shows its last known state.</span>}</div>
    <fieldset className="on-machine-card" disabled={offline}>{children}</fieldset>
  </>;
}

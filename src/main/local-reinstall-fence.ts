// Process-lifetime admission fence. Existing outer calls retain their nested-call custody.
// Never persists across process boundaries; the durable operation owns the restart instead.
let closed = false;
let incompleteDrain = false;
export function localReinstallAdmissionClosed(): boolean { return closed; }
export function setLocalReinstallAdmissionClosed(value: boolean): void {
  if (value !== closed) incompleteDrain = false;
  closed = value;
}
export function markLocalReinstallDrainIncomplete(): void { if (closed) incompleteDrain = true; }
export function localReinstallDrainIncomplete(): boolean { return incompleteDrain; }
export const LOCAL_REINSTALL_REFUSAL = 'LOCAL_REINSTALL_PREPARING: this installation is being checkpointed. No local operation was run. Do not repeat completed work; continue when the same chat is restored.';

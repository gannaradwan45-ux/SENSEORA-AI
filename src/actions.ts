import type { ActionName } from './model'

export const actionInfo: Record<ActionName, { label: string; description: string }> = {
  CLOSE_GAS_VALVE: { label: 'Close gas valve', description: 'Shuts the gas valve' },
  ENABLE_ECO_MODE: { label: 'Enable eco mode', description: 'Reduces energy consumption' },
  ACTIVATE_COOLING: { label: 'Turn on cooling', description: 'Starts cooling' },
  ACTIVATE_DEHUMIDIFIER: { label: 'Turn on dehumidifier', description: 'Lowers humidity' },
  SET_ROOM_LIGHT: { label: 'Toggle room light', description: 'Switches the room light' },
}

export type Devices = { gasValveClosed: boolean; ecoMode: boolean; cooling: boolean; dehumidifier: boolean; roomLight: boolean }
let devices: Devices = { gasValveClosed: false, ecoMode: false, cooling: false, dehumidifier: false, roomLight: false }

export const getDevices = (): Devices => ({ ...devices })

/** Local device state. Member 2: replace the body with a Firestore write when the real devices/simulator exist. */
export async function executeAction(name: ActionName): Promise<void> {
  const next = { ...devices }
  if (name === 'CLOSE_GAS_VALVE') next.gasValveClosed = true
  if (name === 'ENABLE_ECO_MODE') next.ecoMode = true
  if (name === 'ACTIVATE_COOLING') next.cooling = true
  if (name === 'ACTIVATE_DEHUMIDIFIER') next.dehumidifier = true
  if (name === 'SET_ROOM_LIGHT') next.roomLight = !next.roomLight
  devices = next
}
export function resetDevices() { devices = { gasValveClosed: false, ecoMode: false, cooling: false, dehumidifier: false, roomLight: false } }

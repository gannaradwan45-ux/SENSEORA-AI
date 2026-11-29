import { firebaseAssistant } from './assistant'
import { createDemoTelemetry, demoAssistant } from './demo'
import { firebaseConfigured } from './firebase'
import type { AssistantAdapter, TelemetryAdapter } from './model'

// Member 3: the real assistant is used automatically when .env has the Firebase keys; otherwise the demo one.
// Member 2: replace `telemetry` with the Firestore adapter and set demoTelemetry to false.
export const services: {
  telemetry: TelemetryAdapter
  assistant: AssistantAdapter
  demoTelemetry: boolean
  demoAssistant: boolean
} = {
  telemetry: createDemoTelemetry(),
  assistant: firebaseConfigured ? firebaseAssistant : demoAssistant,
  demoTelemetry: true,
  demoAssistant: !firebaseConfigured,
}

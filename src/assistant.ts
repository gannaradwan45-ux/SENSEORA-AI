import { GoogleAIBackend, InferenceMode, InferenceSource, getAI, getGenerativeModel } from 'firebase/ai'
import type { GenerativeModel } from 'firebase/ai'
import { getDevices } from './actions'
import { firebaseApp } from './firebase'
import { actionNames, readingSeverity, sensorKeys, sensors } from './model'
import type { ActionName, AssistantAdapter, Mode, Reply, Snapshot } from './model'

// Change the model from .env (VITE_CLOUD_MODEL) without touching the code.
const CLOUD_MODEL = import.meta.env.VITE_CLOUD_MODEL || 'gemini-3.1-flash-lite'
const TIMEOUT_MS = 20000 // the SDK default is 180 s, far too long to wait before the safety fallback

// ---------------------------------------------------------------- models
// On-device (Chrome Prompt API / Gemini Nano) only receives the prompt text: the SDK ignores
// tools and responseSchema there. So we do NOT use native function calling. The model returns
// JSON {reply, action} and we validate `action` against a whitelist ourselves (works in both paths).
const SYSTEM = `You are the SENSEORA smart-home safety assistant.
Rules:
1. Use ONLY the numbers in SENSOR_CONTEXT. Never invent, estimate, round or compute any other number. If a value is missing say you do not have it.
2. Explain the problem briefly (1-3 short sentences, no lists, no markdown) and suggest one safe step.
3. Reply in the same language as the user's question (Arabic or English).
4. If, and only if, one device action clearly fits the request or the danger, set "action" to one of: ${actionNames.join(', ')}. Otherwise null.
   CLOSE_GAS_VALVE: gas leak. ENABLE_ECO_MODE: high energy. ACTIVATE_COOLING: high temperature. ACTIVATE_DEHUMIDIFIER: high humidity. SET_ROOM_LIGHT: user asks about the room light.
5. For a gas leak also tell the user not to use flames or switches and to ventilate.
Output ONLY one JSON object: {"reply": string, "action": string | null}`

const models = new Map<string, GenerativeModel>()
function getModel(mode: (typeof InferenceMode)[keyof typeof InferenceMode]) {
  let model = models.get(mode)
  if (!model && firebaseApp) {
    const ai = getAI(firebaseApp, { backend: new GoogleAIBackend() })
    model = getGenerativeModel(ai, {
      mode,
      // Chrome's Prompt API warns when no language is declared; on-device output is limited to a few languages.
      onDeviceParams: { createOptions: { expectedInputs: [{ type: 'text', languages: ['en'] }], expectedOutputs: [{ type: 'text', languages: ['en'] }] } },
      inCloudParams: {
        model: CLOUD_MODEL,
        systemInstruction: SYSTEM,
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
      },
    })
    models.set(mode, model)
  }
  return model
}

// The on-device model may need a download and must be started after a user gesture.
// We start it without awaiting; until it is ready the SDK falls back to the cloud by itself.
const warmed = new Set<GenerativeModel>()
function warmUp(model: GenerativeModel) {
  if (warmed.has(model)) return
  warmed.add(model)
  model.initializeDeviceModel().catch(() => {})
}

// ---------------------------------------------------------------- grounding
const asciiDigits = (text: string) => text.replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
const numbersIn = (text: string) => (asciiDigits(text).match(/\d+(?:[.,]\d+)?/g) ?? []).map(n => Number(n.replace(',', '.')))

function allowedNumbers(snapshot: Snapshot) {
  const set = new Set<number>()
  for (const key of sensorKeys) { set.add(snapshot.values[key]); set.add(sensors[key].threshold) }
  return set
}

/** Rejects replies that contain a number that is not a reading or a threshold from the context. */
export function usesOnlyContextNumbers(reply: string, snapshot: Snapshot) {
  const allowed = allowedNumbers(snapshot)
  return numbersIn(reply).every(n => allowed.has(n))
}

function buildPrompt(question: string, snapshot: Snapshot) {
  const devices = getDevices()
  const context = {
    readingTime: snapshot.timestamp,
    scenario: snapshot.scenario,
    readings: Object.fromEntries(sensorKeys.map(k => [k, {
      label: sensors[k].label, value: snapshot.values[k], unit: sensors[k].unit,
      threshold: sensors[k].threshold, status: readingSeverity(k, snapshot.values[k]) ?? 'Normal',
    }])),
    devices,
  }
  // The system text is repeated in the prompt because the on-device path does not receive systemInstruction.
  return `${SYSTEM}\n\nSENSOR_CONTEXT:\n${JSON.stringify(context)}\n\nUSER_QUESTION:\n${question}`
}

function parseModelOutput(text: string): { reply: string; action: ActionName | undefined } | undefined {
  const start = text.indexOf('{'), end = text.lastIndexOf('}')
  let reply = text.trim(), action: unknown = null
  if (start !== -1 && end > start) {
    try {
      const data = JSON.parse(text.slice(start, end + 1))
      if (typeof data.reply === 'string') { reply = data.reply.trim(); action = data.action }
    } catch { /* fall through: use the raw text as the reply */ }
  }
  if (!reply) return
  const valid = actionNames.find(name => name === action)
  return { reply, action: valid }
}

// ---------------------------------------------------------------- safety net + local fallback
const isArabic = (text: string) => /[\u0600-\u06FF]/.test(text)
const needsDeepAnalysis = (q: string) => q.length > 220 || /why|explain|analy[sz]e|compare|trend|لماذا|ليه|حلل|تحليل|قارن/i.test(q)

const actionFor: Record<string, ActionName> = { gas: 'CLOSE_GAS_VALVE', energy: 'ENABLE_ECO_MODE', temperature: 'ACTIVATE_COOLING', humidity: 'ACTIVATE_DEHUMIDIFIER' }

/** Do not rely on the model alone for a gas leak: always offer the valve action while it is open. */
function withSafetyAction(snapshot: Snapshot, action?: ActionName) {
  const gasHigh = readingSeverity('gas', snapshot.values.gas) && !getDevices().gasValveClosed
  if (action === 'CLOSE_GAS_VALVE' && getDevices().gasValveClosed) return undefined
  return action ?? (gasHigh ? 'CLOSE_GAS_VALVE' : undefined)
}

function rulesReply(question: string, snapshot: Snapshot): { reply: string; action?: ActionName } {
  const ar = isArabic(question)
  const high = sensorKeys.filter(k => readingSeverity(k, snapshot.values[k]))
  if (!high.length) {
    const summary = sensorKeys.map(k => `${sensors[k].label}: ${snapshot.values[k]} ${sensors[k].unit}`).join(' | ')
    return { reply: ar ? `كل القراءات في الحدود الطبيعية. ${summary}` : `All readings are within range. ${summary}` }
  }
  const k = high[0]
  const v = `${snapshot.values[k]} ${sensors[k].unit}`, t = `${sensors[k].threshold} ${sensors[k].unit}`
  const steps: Record<string, [string, string]> = {
    gas: ['Do not use flames or switches, ventilate the room and close the gas valve.', 'لا تستخدم لهب أو مفاتيح كهرباء، هوّي المكان واقفل محبس الغاز.'],
    temperature: ['Turn on cooling and check nearby heat sources.', 'شغّل التبريد وراجع مصادر الحرارة القريبة.'],
    humidity: ['Turn on the dehumidifier and ventilate.', 'شغّل مزيل الرطوبة وهوّي المكان.'],
    energy: ['Enable eco mode and switch off heavy appliances.', 'فعّل وضع توفير الطاقة وافصل الأجهزة الثقيلة.'],
  }
  const [en, arabic] = steps[k]
  const label = sensors[k].label
  return {
    reply: ar ? `${label} الحالي ${v} وهو فوق الحد (${t}). ${arabic}` : `${label} is ${v}, above the limit of ${t}. ${en}`,
    action: actionFor[k],
  }
}

// ---------------------------------------------------------------- adapter
export const firebaseAssistant: AssistantAdapter = {
  async askAssistant(question, snapshot, preferredMode: Mode): Promise<Reply> {
    const start = performance.now()
    const done = (reply: Omit<Reply, 'latencyMs' | 'readingTimestamp'>): Reply =>
      ({ ...reply, latencyMs: Math.round(performance.now() - start), readingTimestamp: snapshot.timestamp })

    // UI preference -> SDK mode. Deep questions go straight to the cloud.
    // Arabic goes to the cloud: Chrome's on-device model does not output Arabic (en, es, ja, fr, de only).
    const mode = preferredMode === 'IN_CLOUD' || isArabic(question) || needsDeepAnalysis(question) ? InferenceMode.ONLY_IN_CLOUD : InferenceMode.PREFER_ON_DEVICE
    try {
      const model = getModel(mode)
      if (!model) throw new Error('Firebase is not configured')
      if (mode === InferenceMode.PREFER_ON_DEVICE) warmUp(model)

      const result = await model.generateContent(buildPrompt(question, snapshot), { timeout: TIMEOUT_MS })
      // The real execution source reported by the SDK, not the one we asked for.
      const executionMode: Mode = result.response.inferenceSource === InferenceSource.ON_DEVICE ? 'ON_DEVICE' : 'IN_CLOUD'

      const parsed = parseModelOutput(result.response.text())
      if (!parsed || !usesOnlyContextNumbers(parsed.reply, snapshot)) throw new Error('Reply rejected by the grounding check')
      return done({ answer: parsed.reply, executionMode, action: withSafetyAction(snapshot, parsed.action), engine: 'AI' })
    } catch (error) {
      console.warn('[assistant] AI reply unavailable, using local safety rules:', error)
      const local = rulesReply(question, snapshot)
      return done({ answer: local.reply, executionMode: 'ON_DEVICE', action: withSafetyAction(snapshot, local.action), engine: 'RULES' })
    }
  },
}

// #1068 — the FINE service taxonomy (llm / voice / inference / …), exposed per-service on
// `/api/v1/status` as `group` so external consumers that can't import the frontend bundle can derive
// category breakdowns from data (the aiwatch-reports#98 report-breakdown automation is the driver).
//
// This MIRRORS `SERVICE_CATEGORIES.<group>.ids` in `src/utils/constants.js` — the frontend can't be
// imported into the worker bundle (`constants.js` reads `import.meta.env`), so the membership is
// duplicated here and pinned ↔ that source by `service-groups-sync.test.ts`. A drift fails CI, so a
// new service can't be added to one side only.
//
// `all` is a UI-only filter (ids:null) and is intentionally absent here.

export type ServiceGroup =
  | 'llm' | 'agents' | 'voice' | 'inference' | 'search' | 'observability' | 'video' | 'image' | 'builders' | 'apps'

/** group → member service ids. Same shape + order as SERVICE_CATEGORIES for a clean cross-check. */
export const GROUP_MEMBERS: Record<ServiceGroup, readonly string[]> = {
  llm: ['claude', 'openai', 'gemini', 'xai', 'mistral', 'bedrock', 'azureopenai', 'cohere', 'groq', 'together', 'fireworks', 'cerebras', 'perplexity', 'deepseek', 'kimi', 'openrouter', 'kilogateway'],
  agents: ['claudecode', 'codex', 'cursor', 'copilot', 'windsurf', 'junie', 'kimicode'],
  voice: ['elevenlabs', 'assemblyai', 'deepgram', 'fishaudio', 'speechmatics'],
  inference: ['huggingface', 'replicate', 'fal', 'modal', 'voyageai', 'jina', 'pinecone', 'turbopuffer', 'twelvelabs', 'lyceum'],
  search: ['tavily', 'firecrawl'],
  observability: ['langsmith', 'helicone', 'langfuse'],
  video: ['runway', 'luma'],
  image: ['stability', 'bfl'],
  builders: ['lovable', 'v0', 'aistudio'],
  apps: ['claudeai', 'chatgpt', 'deepseekapp', 'grok', 'kimiapp', 'grokbot'],
}

/** The dashboard's English `filter.<group>` labels (src/locales/en.js), pinned by service-groups-sync.test.ts. */
export const GROUP_LABEL: Record<ServiceGroup, string> = {
  llm: 'LLM APIs',
  agents: 'Coding Agents',
  voice: 'Voice',
  inference: 'Inference & Infra',
  search: 'Search',
  observability: 'Observability',
  video: 'Video',
  image: 'Image',
  builders: 'App Builders',
  apps: 'AI Apps',
}

const ID_TO_GROUP: Record<string, ServiceGroup> = Object.fromEntries(
  (Object.entries(GROUP_MEMBERS) as [ServiceGroup, readonly string[]][])
    .flatMap(([group, ids]) => ids.map((id) => [id, group] as const)),
)

/** The fine category for a service id, or `undefined` if unmapped (the sync test guarantees every
 *  monitored SERVICES id IS mapped, so this is `undefined` only for a genuinely unknown id). */
export function serviceGroupOf(id: string): ServiceGroup | undefined {
  return ID_TO_GROUP[id]
}

// Official status page URL per monitored service — the "Status Page ↗" link on ServiceDetails.
//
// This is a hand-mirror of `statusUrl` in worker/src/services.ts (the SPA can't import the Worker
// bundle). #1004 extracted it from ServiceDetails.jsx so the mirror can be PINNED: JetBrains moved
// Junie's status page and this copy had to be updated by hand, with nothing failing if it wasn't —
// the link would have kept pointing at a 301'd host. The "mirrors the worker config" block in
// worker/src/__tests__/junie-migration.test.ts now asserts every id against the canonical config.
export const STATUS_URL = {
  claude:      'https://status.claude.com',
  openai:      'https://status.openai.com',
  gemini:      'https://aistudio.google.com/status',
  mistral:     'https://status.mistral.ai',
  cohere:      'https://status.cohere.ai',
  groq:        'https://status.groq.com',
  together:    'https://status.together.ai',
  fireworks:   'https://status.fireworks.ai',
  cerebras:    'https://status.cerebras.ai',
  perplexity:  'https://status.perplexity.ai',
  huggingface: 'https://status.huggingface.co',
  replicate:   'https://www.cloudflarestatus.com/services?search=replicate',
  fal:         'https://status.fal.ai',
  elevenlabs:  'https://status.elevenlabs.io',
  xai:         'https://status.x.ai',
  deepseek:    'https://status.deepseek.com',
  kimi:        'https://status.moonshot.cn',
  openrouter:  'https://status.openrouter.ai',
  kilogateway: 'https://status.kilo.ai', // #2197
  bedrock:     'https://health.aws.amazon.com/health/status',
  pinecone:    'https://status.pinecone.io',
  turbopuffer: 'https://status.turbopuffer.com',
  stability:   'https://status.stability.ai',
  bfl:         'https://status.bfl.ml',
  voyageai:    'https://voyageai-status.statuspage.io',
  jina:        'https://status.jina.ai',
  modal:       'https://status.modal.com',
  twelvelabs:  'https://status.twelvelabs.io',
  lyceum:      'https://status.lyceum.technology', // #1979
  tavily:      'https://status.tavily.com', // #392
  firecrawl:   'https://status.firecrawl.dev', // #2143
  langsmith:   'https://global.status.smith.langchain.com/gcp-us',
  helicone:    'https://status.helicone.ai',
  langfuse:    'https://status.langfuse.com',
  runway:      'https://status.runwayml.com',
  luma:        'https://status.lumalabs.ai',
  assemblyai:  'https://status.assemblyai.com',
  deepgram:    'https://status.deepgram.com',
  fishaudio:   'https://status.fish.audio',
  speechmatics: 'https://status.speechmatics.com',
  azureopenai: 'https://azure.status.microsoft/en-us/status',
  claudeai:    'https://status.claude.com',
  chatgpt:     'https://status.openai.com',
  deepseekapp: 'https://status.deepseek.com',
  grok:        'https://status.x.ai',
  kimiapp:     'https://status.moonshot.cn',
  grokbot:     'https://status.cursor.com',
  claudecode:  'https://status.claude.com',
  copilot:     'https://githubstatus.com',
  cursor:      'https://status.cursor.com',
  windsurf:    'https://www.devinstatus.com',
  junie:       'https://status.jetbrains.cloud', // #1004 — moved off status.jetbrains.ai (Atlassian → incident.io)
  codex:       'https://status.openai.com',
  kimicode:    'https://status.moonshot.cn', // #1690
  lovable:     'https://status.lovable.dev',
  v0:          'https://v0-status.com',
  aistudio: 'https://aistudio.google.com/status',
}

// #717 — services that link MORE THAN ONE status page. Gemini's status merges two upstream feeds
// (AI Studio + Google Cloud / Vertex), so both are linked. Services absent here fall back to the
// single STATUS_URL.
export const STATUS_SOURCES = {
  gemini: [
    { url: 'https://aistudio.google.com/status', labelKey: 'svc.status.linkAistudio' },
    { url: 'https://status.cloud.google.com',    labelKey: 'svc.status.linkGcloud' },
  ],
  lyceum: [
    { url: 'https://status.lyceum.technology', labelKey: 'svc.status.linkLyceum' },
    { url: 'https://lyceum-status.instatus.com', labelKey: 'svc.status.linkLyceumInstatus' },
  ],
}

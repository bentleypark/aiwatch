import { SUBSTITUTES, substituteFaqAnswer } from '../_shared/substitutes'
import { SERVICE_ID_TO_SLUG, SLUG_TO_SERVICE } from './slug-map'

// Per-service SEO content for "Is X Down?" pages

export interface ServiceSEO {
  displayName: string
  description: string
  insight?: string
  whenDown: string
  faqs: Array<{ q: string; a: string }>
  outageFrequencyFaq?: string
  errors?: {
    source: { label: string; url: string }
    items: Array<{ message: string; side?: 'provider' | 'yours'; meaning: string; fix: string }>
  }
}

// #1753 — the alternatives answer of a listed service is generated from the same list the card reads.
const serviceName = (id: string) => SLUG_TO_SERVICE[SERVICE_ID_TO_SLUG[id]]?.name ?? id
const substitutesAnswer = (id: string, displayName: string) => substituteFaqAnswer(displayName, SUBSTITUTES[id], serviceName)

const SEO_CONTENT: Record<string, ServiceSEO> = {
  // #1164 — keyed by URL slug (matches SLUG_TO_SERVICE); 'claude'/'openai' moved to
  // 'claude-api'/'openai-api' when those slugs were repurposed as provider-family group pages.
  'claude-api': {
    displayName: 'Claude',
    description: 'Claude is a large language model API developed by Anthropic. It powers applications ranging from chatbots to code generation tools, offering multiple model tiers for different performance and cost trade-offs.',
    whenDown: 'When Claude API is down, developers may experience API request failures, increased latency, or model unavailability. Applications built on the Claude API will be unable to generate responses.',
    outageFrequencyFaq: 'How often does Claude API go down?',
    faqs: [
      { q: 'Is Claude API down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Claude API every 5 minutes and shows real-time operational status, uptime percentage, and recent incidents.' },
      { q: 'How do I check Claude API status?', a: 'You can check Claude API status on this page (updated every 5 minutes), on the official Anthropic status page at status.claude.com, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What should I do when Claude API is down?', a: 'Consider switching to an alternative LLM API such as OpenAI or Gemini. AIWatch provides real-time fallback recommendations based on which services are currently operational and reliable.' },
      { q: 'What does Claude API error 529 overloaded_error mean?', a: 'A 529 overloaded_error means the API is temporarily overloaded. Anthropic\'s documentation says it can occur when the API has high traffic across all users, so it is not a rate limit on your account (that is a 429). Retry with exponential backoff, and check the live status at the top of this page.' },
    ],
    errors: {
      source: { label: 'Anthropic API error reference', url: 'https://platform.claude.com/docs/en/api/errors' },
      items: [
        { message: '529 overloaded_error', side: 'provider', meaning: 'The API is temporarily overloaded. Anthropic notes it can occur when the API has high traffic across all users.', fix: 'Retry with exponential backoff. The official SDKs retry it automatically, twice by default.' },
        { message: '500 api_error', side: 'provider', meaning: 'An unexpected error inside Anthropic\'s systems.', fix: 'Retry with exponential backoff. If it persists, contact Anthropic support with the request ID.' },
        { message: '504 timeout_error', side: 'provider', meaning: 'The request timed out while processing.', fix: 'Use the streaming Messages API for long-running requests.' },
        { message: '429 rate_limit_error', side: 'yours', meaning: 'Your organization hit a rate limit, its usage tier\'s monthly spend cap, or a spend limit on the Claude Code workspace.', fix: 'Wait for the retry-after header. A spend-cap 429 has no retry-after header and keeps failing until access resumes.' },
        { message: '400 invalid_request_error', side: 'yours', meaning: 'A problem with the format or content of your request. Also returned when usage reaches a spend limit you set.', fix: 'Read the error message and fix the request.' },
        { message: '401 authentication_error', side: 'yours', meaning: 'The API key is malformed, revoked, or expired.', fix: 'Check which API key the request is using.' },
        { message: '402 billing_error', side: 'yours', meaning: 'A problem with your billing or payment information.', fix: 'Check your payment details in the Claude Console.' },
        { message: '403 permission_error', side: 'yours', meaning: 'Your API key does not have permission to use the resource.', fix: 'Check your organization\'s access and workspace settings in the Claude Console.' },
        { message: '413 request_too_large', side: 'yours', meaning: 'The request exceeds the maximum size (32 MB for the Messages API).', fix: 'Send a smaller request.' },
      ],
    },
  },
  chatgpt: {
    displayName: 'ChatGPT',
    description: 'ChatGPT is a conversational AI assistant by OpenAI, available on web, iOS, Android, and desktop. Used by millions for writing, research, coding, and creative tasks, it is powered by OpenAI\'s latest language models.',
    insight: 'ChatGPT and OpenAI API are tracked separately by AIWatch. A ChatGPT outage does not always mean the API is down — and vice versa.',
    whenDown: 'When ChatGPT is down, users cannot access the web interface for conversations, file uploads, or image generation. Mobile apps and API integrations through the OpenAI platform may also be affected.',
    outageFrequencyFaq: 'How often does ChatGPT go down?',
    faqs: [
      { q: 'Is ChatGPT down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors ChatGPT every 5 minutes and shows real-time operational status, uptime percentage, and recent incidents.' },
      { q: 'Why is ChatGPT not working?', a: 'ChatGPT may be experiencing server issues, high traffic, or a planned maintenance. Check the recent incidents section on this page for details on any ongoing issues.' },
      { q: 'What are alternatives to ChatGPT?', a: 'When ChatGPT is down, claude.ai, Grok, or the DeepSeek App are other AI chat apps that AIWatch monitors. AIWatch shows which AI chat services are currently operational.' },
      { q: 'What does "Something went wrong" mean in ChatGPT?', a: 'OpenAI describes it as a general error that may indicate a temporary server issue or a problem with your local setup. Refresh the page or start a new chat, and check the live status at the top of this page for a known outage.' },
    ],
    errors: {
      source: { label: 'OpenAI Help Center: Troubleshooting ChatGPT Error Messages', url: 'https://help.openai.com/en/articles/7996703-troubleshooting-chatgpt-error-messages' },
      items: [
        { message: 'Something went wrong.', meaning: 'A general error that may indicate a temporary server issue or a problem with your local setup.', fix: 'Refresh the page or start a new chat. If it repeats, clear your browser cache, try a private window, disable extensions, or turn off a VPN.' },
        { message: 'There was an error generating a response.', meaning: 'ChatGPT was unable to produce an answer. It may be a one-time error.', fix: 'Click Regenerate. If it repeats, restart your browser or device, disable VPNs or proxies, or try another network.' },
        { message: 'A network error occurred.', meaning: 'Your device is unable to establish a reliable connection to OpenAI\'s servers.', fix: 'Disable VPNs or proxies, try a different browser or a private window, or switch networks.' },
        { message: 'There was a problem preparing your chat.', meaning: 'Usually a browser extension or URL blocker interfering with loading the page.', fix: 'Disable extensions that block scripts or modify page content, or open ChatGPT in a private window or another browser.' },
        { message: 'Stuck on "Thinking…" or an endless spinner', meaning: 'ChatGPT is taking a long time to respond, seems stuck, or is unresponsive.', fix: 'Wait 30–60 seconds, then click Stop generating and Regenerate. If it persists, start a new chat or refresh the page.' },
      ],
    },
  },
  gemini: {
    displayName: 'Gemini',
    description: 'Gemini is Google\'s multimodal AI model API, capable of processing text, images, audio, and video. It powers Google AI Studio and is available on Google Cloud for enterprise applications.',
    insight: 'Google does not publish official uptime percentages for Gemini on their public status pages. AIWatch tracks Gemini through Google AI Studio status (aistudio.google.com/status) and Google Cloud incident feeds in parallel so both the direct API and the Google Cloud surface are covered.',
    whenDown: 'When Gemini API is down, applications using Google\'s AI models will fail to process requests. This affects both direct API users and services built on Google AI Studio or Google Cloud.',
    faqs: [
      { q: 'Is Gemini API down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Gemini API every 5 minutes using Google AI Studio status data and Google Cloud incident feeds.' },
      { q: 'How do I check Google Gemini status?', a: 'You can check Gemini status on this page, on Google AI Studio status at aistudio.google.com/status, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What alternatives are there to Gemini?', a: 'When Gemini is down, consider Claude API by Anthropic or OpenAI API as alternatives. AIWatch provides real-time fallback recommendations.' },
      { q: 'Does Gemini downtime affect Google AI Studio?', a: 'A Gemini API outage can affect Google AI Studio, which runs on Gemini models. Check this page to see whether the API is currently operational.' },
    ],
  },
  'github-copilot': {
    displayName: 'GitHub Copilot',
    description: 'GitHub Copilot is GitHub\'s AI coding assistant. It provides real-time code suggestions, chat assistance, and automated pull request reviews.',
    insight: 'GitHub Copilot incidents can overlap with broader GitHub infrastructure issues. AIWatch tracks Copilot-specific incidents separately.',
    whenDown: 'When GitHub Copilot is down, developers lose AI code completions and chat assistance. Copilot cloud agent sessions and automated reviews will also be unavailable.',
    faqs: [
      { q: 'Is GitHub Copilot down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors GitHub Copilot every 5 minutes using GitHub Status data.' },
      { q: 'Why is Copilot not suggesting code?', a: 'Copilot may be experiencing service issues. Check this page for current status. Also verify your subscription is active and your IDE extension is up to date.' },
      { q: 'What can I use instead of GitHub Copilot?', a: 'When Copilot is down, Grok Build (Cursor) and Windsurf (Devin Desktop) are alternative AI coding assistants. Claude Code by Anthropic is another option for terminal-based AI coding.' },
      { q: 'Does GitHub Copilot downtime affect GitHub?', a: 'Copilot outages may coincide with broader GitHub infrastructure issues. Check the incidents section for details on whether the outage is Copilot-specific or platform-wide.' },
    ],
  },
  cursor: {
    displayName: 'Grok Build (Cursor)',
    description: 'Grok Build is SpaceXSI\'s AI coding product: a desktop app for working with coding agents, plus cloud agents and a companion terminal product. SpaceXSI announced on 2026-11-30 that Cursor is now Grok Build.',
    insight: 'Grok Build depends on upstream model providers as well as its own models, so outages can originate from either its own infrastructure or its AI backends. AIWatch monitors it independently — when Grok Build (Cursor) reports an issue, check the AIWatch dashboard to see whether a provider it uses is also down.',
    whenDown: 'When Grok Build (Cursor) is down, developers cannot use AI features including code completions, chat, and intelligent editing.',
    faqs: [
      { q: 'Is Grok Build (Cursor) down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Grok Build (Cursor) every 5 minutes and shows real-time operational status.' },
      { q: 'Why is Grok Build (Cursor) not working?', a: 'Its AI features may be down due to server issues or an upstream model provider outage. Check this page for current status details.' },
      { q: 'What are alternatives to Grok Build (Cursor)?', a: 'When Grok Build (Cursor) is down, GitHub Copilot, Windsurf (Devin Desktop), or Claude Code are alternative AI coding tools. AIWatch shows which are currently operational.' },
      { q: 'Is Grok Build (Cursor) down because of an upstream model provider?', a: 'It relies on external model providers as well as its own models. Check the AIWatch dashboard at ai-watch.dev to see whether a provider it uses is also experiencing issues.' },
      { q: 'Are Cursor and Grok Build the same product?', a: 'Yes. SpaceXSI announced on 2026-11-30 that Cursor is now Grok Build. cursor.com still answers, and status.cursor.com now redirects to status.x.ai. Incidents the official feed tags "Grok (Build)" are listed on the Grok page, not here.' },
    ],
  },
  'claude-code': {
    displayName: 'Claude Code',
    description: 'Claude Code is Anthropic\'s coding agent. It understands entire codebases and can edit files, run commands, and manage git workflows autonomously using Claude models.',
    insight: 'Claude Code shares Anthropic\'s status page with Claude API and claude.ai. When evaluating Claude Code reliability, check both the Claude Code status and the Claude API status on AIWatch.',
    whenDown: 'When Claude Code is down, developers cannot use AI-assisted coding. Code generation, file editing, command execution, and codebase Q&A features will be unavailable. Consider using an alternative coding agent until the service recovers.',
    faqs: [
      { q: 'Is Claude Code down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Claude Code every 5 minutes and shows real-time operational status, uptime percentage, and recent incidents.' },
      { q: 'Why is Claude Code not working?', a: 'Claude Code\'s default backend is Anthropic\'s Claude API, so a Claude API incident (model errors, rate limiting) can reach Claude Code too. Check this page for current status.' },
      { q: 'What can I use instead of Claude Code?', a: 'When Claude Code is down, GitHub Copilot, Grok Build (Cursor), or Windsurf (Devin Desktop) are alternative AI coding tools. AIWatch shows which are currently operational.' },
      { q: 'Is Claude Code down because of Claude API?', a: 'Not always — enterprise deployments can route inference through a cloud provider instead. Check the AIWatch dashboard at ai-watch.dev to see if Claude API is also experiencing issues — they often share the same incidents.' },
      { q: 'What does "API Error: Repeated 529 Overloaded errors" mean in Claude Code?', a: 'The API is temporarily at capacity across all users, and Claude Code has already retried several times. It is not your usage limit. Try again in a few minutes or switch models with /model, and check this page for an active incident.' },
      { q: 'What does "API Error: 500 Internal server error" mean in Claude Code?', a: 'It is a server-side failure inside the API, not caused by your prompt, settings, or account. Wait a minute and send your message again, and check this page for an active incident.' },
    ],
    errors: {
      source: { label: 'Claude Code error reference', url: 'https://code.claude.com/docs/en/errors' },
      items: [
        { message: 'API Error: Repeated 529 Overloaded errors', side: 'provider', meaning: 'The API is temporarily at capacity across all users. Claude Code has already retried several times. It is not your usage limit and does not count against your quota.', fix: 'Try again in a few minutes, or run /model and switch models — capacity is tracked per model.' },
        { message: 'API Error: 500 Internal server error', side: 'provider', meaning: 'An unexpected failure inside the API. It is not caused by your prompt, settings, or account.', fix: 'Wait a minute, then send your message again. If it persists with no posted incident, run /feedback.' },
        { message: 'API Error: Request rejected (429)', side: 'yours', meaning: 'You hit the rate limit configured for your API key, Amazon Bedrock project, or Google Cloud project.', fix: 'Run /status to confirm the active credential, check the limits in your provider console, or reduce concurrency.' },
        { message: 'There\'s an issue with the selected model', side: 'yours', meaning: 'A problem with the currently selected model — for example, it is not recognized or not available to you.', fix: 'Run /model and select a different model, and confirm the model is available on your plan or credentials.' },
      ],
    },
  },
  'claude-ai': {
    displayName: 'claude.ai',
    description: 'claude.ai is Anthropic\'s AI assistant, available on the web, on iOS and Android, and as desktop apps. It provides direct access to Claude models for conversations, document analysis, coding assistance, and creative tasks — no API key required.',
    insight: 'claude.ai shares Anthropic\'s status page with Claude API and Claude Code, but has its own component there. An API-level outage will typically affect claude.ai as well. However, claude.ai can experience app-specific issues (login, file upload, rendering) independently of the API. This page follows the claude.ai and Claude Cowork components on that status page.',
    whenDown: 'When claude.ai is down, users cannot access conversations, file uploads, or artifact generation. Claude API and Claude Code may still function independently if the issue is client-specific.',
    faqs: [
      { q: 'Is claude.ai down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors claude.ai every 5 minutes and shows real-time operational status, uptime percentage, and recent incidents.' },
      { q: 'Why is claude.ai not working?', a: 'claude.ai may be experiencing web server issues, authentication problems, or upstream Claude API outages. Check this page for current status and the AIWatch dashboard to see if Claude API is also affected.' },
      { q: 'What can I use instead of claude.ai?', a: 'When claude.ai is down, ChatGPT, Grok, or the DeepSeek App are other AI chat apps that AIWatch monitors. AIWatch shows which AI chat services are currently operational.' },
      { q: 'Is claude.ai down because of Claude API?', a: 'claude.ai depends on Claude API models but can also have web-specific issues. Check the AIWatch dashboard at ai-watch.dev to see if Claude API is also experiencing issues — they often share the same incidents.' },
    ],
  },
  'openai-api': {
    displayName: 'OpenAI',
    description: 'OpenAI API provides access to OpenAI\'s language, image, and audio models.',
    insight: 'OpenAI API and ChatGPT are monitored separately by AIWatch. An API outage may not affect ChatGPT and vice versa.',
    whenDown: 'When OpenAI API is down, applications using language, embedding, or image generation models will fail. This affects third-party apps, chatbots, and developer tools that rely on OpenAI as their backend.',
    faqs: [
      { q: 'Is OpenAI API down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors OpenAI API every 5 minutes and shows real-time operational status, uptime percentage, and recent incidents.' },
      { q: 'Is this affecting ChatGPT too?', a: 'OpenAI API and ChatGPT are tracked separately. Check the AIWatch dashboard at ai-watch.dev to see if both are affected or just one.' },
      { q: 'What should I do when OpenAI API is down?', a: 'Consider switching to Claude API by Anthropic or Gemini API by Google as alternatives. AIWatch provides real-time fallback recommendations based on current availability.' },
      { q: 'How do I check OpenAI API status?', a: 'You can check OpenAI status on this page (updated every 5 minutes), on the official OpenAI status page at status.openai.com, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What does OpenAI API error 503 "Model temporarily overloaded" mean?', a: 'OpenAI\'s documentation says the requested model is temporarily overloaded. Follow the Retry-After header when present, then retry the request, and check the live status at the top of this page.' },
    ],
    errors: {
      source: { label: 'OpenAI API error codes', url: 'https://developers.openai.com/api/docs/guides/error-codes' },
      items: [
        { message: '503 Model temporarily overloaded', side: 'provider', meaning: 'The requested model is temporarily overloaded.', fix: 'Follow the Retry-After header when present, then retry your request.' },
        { message: '500 The server had an error while processing your request', side: 'provider', meaning: 'An issue on OpenAI\'s servers.', fix: 'Retry after a brief wait, and contact OpenAI if the issue persists.' },
        { message: '429 Rate limit reached for requests', side: 'yours', meaning: 'You are sending requests too quickly.', fix: 'Pace your requests and follow the Retry-After header.' },
        { message: '429 Slow down', side: 'yours', meaning: 'Your request rate increased too quickly.', fix: 'Follow the Retry-After header, reduce your request rate, then increase it gradually.' },
        { message: '429 Credit balance exhausted', side: 'yours', meaning: 'Your organization has no prepaid credits remaining.', fix: 'Add credits to continue using the API.' },
        { message: '429 Spend limit or usage limit reached', side: 'yours', meaning: 'Your organization or project reached its enforced spend limit, or your organization reached its OpenAI-assigned usage limit.', fix: 'Increase or remove the spend limit, or request a higher approved usage limit.' },
        { message: '401 Invalid Authentication / Incorrect API key provided', side: 'yours', meaning: 'The API key or requesting organization is not correct.', fix: 'Check the API key and organization the request is using.' },
        { message: '401 IP not authorized', side: 'yours', meaning: 'Your request IP does not match the IP allowlist for your project or organization.', fix: 'Send the request from an allowed IP, or update the allowlist.' },
        { message: '403 Country, region, or territory not supported', side: 'yours', meaning: 'You are accessing the API from an unsupported country, region, or territory.', fix: 'See OpenAI\'s list of supported countries and territories.' },
      ],
    },
  },
  'devin-desktop': {
    displayName: 'Windsurf (Devin Desktop)',
    description: 'Devin Desktop is Cognition\'s AI code editor, with a coding agent and Tab completions.',
    insight: 'Devin Desktop shares its status page with Devin Cloud.',
    whenDown: 'Not every incident takes the whole editor down: some past Windsurf incidents named a single model, so a different model may still work.',
    faqs: [
      { q: 'Is Windsurf down right now?', a: 'Check the live status indicator at the top of this page. AIWatch checks it every 5 minutes.' },
      { q: 'Why is Windsurf not working?', a: 'If this page shows an open incident, the problem is on Cognition\'s side.' },
      { q: 'What are alternatives to Windsurf?', a: 'Grok Build (Cursor), GitHub Copilot, and Claude Code are other AI coding tools. AIWatch shows which are currently operational.' },
      { q: 'Are Windsurf and Devin Desktop the same product?', a: 'Yes. Cognition renamed Windsurf to Devin Desktop, and windsurf.com now redirects to devin.ai/desktop.' },
    ],
  },
  junie: {
    displayName: 'Junie',
    description: 'Junie is JetBrains\' AI coding agent. It autonomously plans and edits code through chat, using the JetBrains AI service or a model provider you connect yourself.',
    insight: 'Junie shares the JetBrains Cloud Platform status page with JetBrains\' other AI products and the upstream model providers.',
    whenDown: 'When Junie is down, users lose autonomous code edits, chat-driven planning, and multi-step refactors.',
    faqs: [
      { q: 'Is Junie down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Junie every 5 minutes via the JetBrains Cloud Platform status feed and shows real-time operational status.' },
      { q: 'Why are Junie\'s AI features not working?', a: 'Junie may be down due to JetBrains-specific issues or an upstream model provider outage.' },
      { q: 'What are alternatives to Junie?', a: 'When Junie is down, Grok Build (Cursor), Claude Code, GitHub Copilot, Codex, or Windsurf (Devin Desktop) are alternative AI coding agents. AIWatch shows which are currently operational.' },
      { q: 'Does Junie work in every JetBrains IDE?', a: 'No — JetBrains ships the Junie plugin for a subset of its IDEs, each with its own minimum version. Check JetBrains\' documentation for the one you use.' },
    ],
  },
  'kimi-code': {
    displayName: 'Kimi Code',
    description: 'Kimi Code is Moonshot AI\'s AI coding service, included in Kimi membership benefits. It reads code, edits files and runs commands through the Kimi Code Desktop app, the CLI and a VS Code extension, and subscribers can also use an API key in third-party tools such as Claude Code.',
    insight: 'Kimi Code shares status.moonshot.cn with Moonshot AI\'s Kimi API and Kimi App. AIWatch follows the page\'s Kimi Code group, and Moonshot publishes the incident titles in Chinese.',
    whenDown: 'When Kimi Code is down, the Kimi Code Desktop app, the CLI, the VS Code extension and third-party tools that use a Kimi Code API key may fail or respond slowly.',
    faqs: [
      { q: 'Is Kimi Code down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Kimi Code every 5 minutes via the Moonshot AI status page and shows real-time operational status.' },
      { q: 'Why is Kimi Code slow today?', a: 'Moonshot AI\'s status page records Kimi Code slowdowns as incidents on the affected model, such as elevated time to first token or reduced output speed. Check this page for active incidents.' },
      { q: 'What are alternatives to Kimi Code?', a: 'When Kimi Code is down, Claude Code, Codex, Grok Build (Cursor), GitHub Copilot, or Windsurf (Devin Desktop) are alternative AI coding agents. AIWatch shows which are currently operational.' },
      { q: 'Is Kimi Code the same as the Kimi API or the Kimi app?', a: 'No. Moonshot AI lists Kimi Code as its own group on the shared status page, separate from the Kimi API and the Kimi app, and AIWatch tracks it as a separate service.' },
    ],
  },
  // Phase B — LLM APIs (#263)
  mistral: {
    displayName: 'Mistral',
    description: 'Mistral API provides access to open-weight and proprietary language models from Mistral AI, a Paris-based AI company. Models include Mistral Large, Codestral, and various smaller open-source releases.',
    insight: 'Mistral runs its status page on Rootly, and publishes at an unusually fine grain: individual models get their own incident entries. Its raw incident count therefore looks high next to providers that fold everything into one record per event, and the two numbers are not comparable.',
    whenDown: 'When Mistral API is down, developers using Mistral Large, Codestral, or open-source model endpoints will see request failures. Mistral Vibe (formerly Le Chat) and other Mistral-powered apps may also be affected.',
    faqs: [
      { q: 'Is Mistral API down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Mistral every 5 minutes and shows real-time operational status, uptime percentage, and recent incidents.' },
      { q: 'How do I check Mistral status?', a: 'You can check Mistral status on this page, on the official Mistral status page at status.mistral.ai, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What are alternatives to Mistral?', a: 'OpenAI, Claude, or Gemini are alternative LLM APIs AIWatch also tracks. AIWatch shows current availability for each.' },
      { q: 'Does Mistral downtime affect Le Chat?', a: 'It can. Le Chat is now called Mistral Vibe, and Mistral has resolved incidents whose fix covered both its API services and the app. Mistral\'s status page lists Vibe as its own component, while this page tracks the API components only, so a Vibe-only incident is not shown here.' },
    ],
  },
  cohere: {
    displayName: 'Cohere',
    description: 'Cohere provides enterprise-grade language models specializing in retrieval-augmented generation (RAG), reranking, and multilingual embeddings.',
    whenDown: 'When Cohere is down, applications relying on Chat, Embed, or Rerank endpoints will fail. Enterprise search and RAG applications built on Cohere will not return results.',
    faqs: [
      { q: 'Is Cohere down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Cohere every 5 minutes and shows real-time operational status.' },
      { q: 'How do I check Cohere status?', a: 'You can check Cohere status on this page, on the official Cohere status page at status.cohere.com, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'Are Cohere embeddings affected during incidents?', a: 'Cohere\'s status page lists its embed models as components separate from its generative models. Check this page for the current overall status, and the official status page for component-level breakdowns.' },
      { q: 'What can I use instead of Cohere?', a: substitutesAnswer('cohere', 'Cohere') },
    ],
  },
  groq: {
    displayName: 'GroqCloud',
    description: 'GroqCloud provides ultra-low-latency inference for open-source LLMs using custom LPU hardware.',
    whenDown: 'When GroqCloud is down, applications relying on its low-latency inference (real-time voice, streaming chat, agentic loops) lose their inference backend.',
    faqs: [
      { q: 'Is GroqCloud down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors GroqCloud every 5 minutes and shows real-time operational status, uptime, and response time data.' },
      { q: 'Why is Groq slow today?', a: 'Check this page for any active incidents, and the AIWatch dashboard for probe-based response time trends.' },
      { q: 'What are alternatives to Groq?', a: 'For hosted open-model inference, Together AI, Fireworks AI, and Cerebras are alternatives AIWatch also tracks. AIWatch shows current availability for each.' },
      { q: 'How do I check Groq status?', a: 'You can check Groq status on this page, on the official Groq status page at groqstatus.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  together: {
    displayName: 'Together AI',
    description: 'Together AI provides hosted inference for open-source models with both shared and dedicated endpoints.',
    insight: 'Together AI publishes per-model incidents, so the same outage can show up as multiple separate entries. AIWatch merges concurrent Together incidents into single grouped alerts to avoid alert noise.',
    whenDown: 'When Together AI is down, developers lose access to a wide range of open-source models simultaneously. Fine-tuning jobs, serverless endpoints, and dedicated deployments may all be affected depending on the incident scope.',
    faqs: [
      { q: 'Is Together AI down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Together AI every 5 minutes and shows real-time operational status.' },
      { q: 'Why does Together AI list so many incidents?', a: 'Together reports per-model incidents, so a single underlying issue can produce multiple entries. AIWatch groups concurrent incidents in alerts; check the official status page for per-model detail.' },
      { q: 'What are alternatives to Together AI?', a: 'Fireworks AI, GroqCloud, and Cerebras are alternative open-source model platforms. AIWatch shows current availability across all of them.' },
      { q: 'How do I check Together AI status?', a: 'You can check Together status on this page, on the official Together status page at status.together.ai, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  fireworks: {
    displayName: 'Fireworks AI',
    description: 'Fireworks AI offers fast, scalable inference for open-source LLMs and image models, plus fine-tuning and dedicated deployments.',
    whenDown: 'When Fireworks AI is down, developers lose hosted inference for open-source models. Production apps relying on Fireworks for serverless or dedicated endpoints will see request failures.',
    faqs: [
      { q: 'Is Fireworks AI down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Fireworks every 5 minutes and shows real-time operational status.' },
      { q: 'How do I check Fireworks AI status?', a: 'You can check Fireworks status on this page, on the official Fireworks status page at status.fireworks.ai, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What are alternatives to Fireworks AI?', a: 'Together AI, GroqCloud, and Cerebras offer similar hosted open-source model inference. AIWatch shows current availability and reliability rankings.' },
      { q: 'Is Fireworks faster than Together AI?', a: 'Check AIWatch ranking at ai-watch.dev/#ranking to compare uptime and probe response times.' },
    ],
  },
  cerebras: {
    displayName: 'Cerebras Inference',
    description: 'Cerebras Inference serves open-source LLMs on its wafer-scale hardware. It is a direct alternative to GroqCloud, Together AI, and Fireworks AI for latency-sensitive workloads.',
    insight: 'Cerebras runs its status page on Atlassian Statuspage with one component per served model. Any single model degrading marks Cerebras degraded, so model-specific outages are not under-reported.',
    whenDown: 'When Cerebras Inference is down, apps relying on its high-throughput endpoints lose hosted inference for the affected open-source model. Streaming and high-volume batch workloads see request failures.',
    faqs: [
      { q: 'Is Cerebras Inference down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Cerebras every 5 minutes — taking the worst status across all model components — and shows real-time operational status.' },
      { q: 'How do I check Cerebras status?', a: 'You can check Cerebras status on this page, on the official status page at status.cerebras.ai, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What are alternatives to Cerebras Inference?', a: 'GroqCloud, Together AI, and Fireworks AI offer hosted inference for open-source models. AIWatch shows current availability for each.' },
      { q: 'Why is one Cerebras model down but not others?', a: 'Cerebras publishes per-model status components, so a rollout or capacity issue can affect just one model (e.g. GPT-OSS-120B) while the rest stay operational. AIWatch surfaces the worst-of, so the service shows degraded even if only one model is affected.' },
    ],
  },
  perplexity: {
    displayName: 'Perplexity',
    description: 'Perplexity is an AI-powered answer engine combining LLMs with real-time web search. It offers consumer search at perplexity.ai and an API for developers to access its search-augmented generation capabilities.',
    insight: 'Perplexity moved its status page to incident.io in September 2026, which publishes per-component outage records.',
    whenDown: 'When Perplexity is down, the consumer search interface (perplexity.ai), the developer API, or both may fail to return answers. Apps built on Perplexity API for search-augmented generation will lose their search capability.',
    faqs: [
      { q: 'Is Perplexity down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Perplexity every 5 minutes and shows real-time operational status.' },
      { q: 'Why is Perplexity not working?', a: 'Perplexity may be experiencing search index issues, LLM backend outages, or rate limiting. Check this page for any active incidents.' },
      { q: 'What are alternatives to Perplexity?', a: 'For search-grounded answers over an API, the OpenAI, Claude, and Gemini APIs offer web search. AIWatch shows current availability for each.' },
      { q: 'How do I check Perplexity status?', a: 'You can check Perplexity status on this page, on the official Perplexity status page at status.perplexity.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  // #1165 — key renamed 'xai' → 'xai-api' (id unchanged: 'xai'): /is-xai-down is now the SpaceXSI/Grok
  // family group page, mirroring #1164's claude/openai repurposing, now that Grok's consumer app
  // (iOS/Android/Web) is tracked separately at 'grok' below.
  'xai-api': {
    displayName: 'SpaceXSI API',
    description: 'SpaceXSI provides the Grok family of language models through a developer API. This page tracks the API used by developers; the consumer Grok app is monitored separately.',
    insight: 'SpaceXSI publishes incidents through its status feed rather than a typical Statuspage interface, so AIWatch parses a different format.',
    whenDown: 'When the SpaceXSI API is down, applications and integrations using Grok models for real-time data analysis or chat will fail. The consumer Grok app may still be operational even during an API outage, since the two surfaces can fail independently.',
    faqs: [
      { q: 'Is the SpaceXSI Grok API down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors the SpaceXSI API every 5 minutes and shows real-time operational status.' },
      { q: 'Is this the same as the Grok app?', a: 'No. This page tracks the developer API (api.x.ai). The consumer Grok app has its own page — AIWatch monitors the two surfaces separately because they can fail independently.' },
      { q: 'How do I check SpaceXSI API status?', a: 'You can check SpaceXSI status on this page, on the official SpaceXSI status page at status.x.ai, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What are alternatives to the SpaceXSI API?', a: 'For a general LLM API, OpenAI, Claude, or Gemini are alternatives AIWatch also tracks. AIWatch shows current availability for each.' },
    ],
  },
  // Grok (#1165/#1585) — SpaceXSI's consumer surfaces, the api-vs-app split mirror of DeepSeek
  // API↔DeepSeek App ('deepseek-app' below).
  grok: {
    displayName: 'Grok',
    description: 'Grok is SpaceXSI\'s AI assistant — available on grok.com, iOS, Android, X, Office/Workspace plugins, and Grok Build. It is distinct from the SpaceXSI developer API; AIWatch tracks these Grok surfaces here and the API separately.',
    insight: 'The official status page tags incidents by affected surface, and AIWatch scopes this page to Grok on grok.com, mobile, X, Office/Workspace plugins, and Build — so a Grok-only incident shows here even when the developer API stays healthy, and vice versa.',
    whenDown: 'When Grok is down, users cannot start or continue conversations on grok.com, in its mobile apps, X, Office/Workspace plugins, or Grok Build. These surfaces can fail independently or together depending on the cause; the SpaceXSI API may still be operational for developers.',
    faqs: [
      { q: 'Is Grok down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Grok\'s app surfaces and shows real-time operational status from the official status feed.' },
      { q: 'Is this the same as the SpaceXSI API?', a: 'No. This page tracks Grok\'s app surfaces. The developer API has its own page — AIWatch monitors the two surfaces separately because they can fail independently.' },
      { q: 'Why is Grok not responding?', a: 'Grok may be experiencing high traffic, a backend incident, or maintenance affecting one or more of its app surfaces. Check this page for current status and recent incident history.' },
      { q: 'What are alternatives to Grok?', a: 'When Grok is down, ChatGPT, claude.ai, or the DeepSeek App are other AI chat apps that AIWatch monitors. AIWatch shows which AI chat services are currently operational.' },
    ],
  },
  deepseek: {
    displayName: 'DeepSeek',
    description: 'DeepSeek API provides access to DeepSeek\'s language models. DeepSeek is a Chinese AI lab.',
    insight: 'DeepSeek migrated their status page to Flashduty in May 2026. The platform blocks plain server requests, so AIWatch reads DeepSeek\'s official Flashduty status feed via a browser-rendered fetch, alongside a direct API latency probe.',
    whenDown: 'When DeepSeek API is down, applications relying on its models will fail.',
    faqs: [
      { q: 'Is DeepSeek API down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors DeepSeek every 5 minutes and shows real-time operational status.' },
      { q: 'Why is DeepSeek slow today?', a: 'Check this page for active incidents, and the AIWatch dashboard for probe response times.' },
      { q: 'What are alternatives to DeepSeek?', a: substitutesAnswer('deepseek', 'DeepSeek') },
      { q: 'How do I check DeepSeek status?', a: 'You can check DeepSeek status on this page, on the official DeepSeek status page at status.deepseek.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  kimi: {
    displayName: 'Kimi API',
    description: 'Kimi API is the developer platform from Moonshot AI, a Chinese AI lab, at platform.kimi.com. It serves the Kimi models and is compatible with the OpenAI and Anthropic API formats.',
    insight: 'The Moonshot status page covers both the Kimi API and the Kimi app. This page tracks the API components only; the Kimi app has its own page.',
    whenDown: 'When the Kimi API is down, applications calling Moonshot\'s models through the API will fail.',
    faqs: [
      { q: 'Is Kimi API down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors the Kimi Open API every 5 minutes and shows real-time operational status.' },
      { q: 'Is this the same as the Kimi app?', a: 'No. This page tracks the developer API (platform.kimi.com). The Kimi app at kimi.com has its own page, because Moonshot\'s status page lists the two under separate components.' },
      { q: 'What are alternatives to Kimi API?', a: substitutesAnswer('kimi', 'Kimi API') },
      { q: 'How do I check Kimi API status?', a: 'You can check Kimi API status on this page, on the official Moonshot status page at status.moonshot.cn, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  openrouter: {
    displayName: 'OpenRouter',
    description: 'OpenRouter is a unified API gateway providing access to hundreds of models from multiple providers (OpenAI, Anthropic, Google, Mistral, Meta, etc.) through a single endpoint. It handles routing, fallbacks, and per-model pricing.',
    insight: 'OpenRouter outages can originate from upstream provider issues rather than OpenRouter itself, since it brokers requests to many backends. AIWatch tracks OpenRouter\'s gateway availability — when OpenRouter is down, individual upstream models may still be reachable directly.',
    whenDown: 'When OpenRouter is down, applications using its unified gateway lose access to all routed models simultaneously. Apps with direct fallback logic to original provider APIs may continue working; apps relying on OpenRouter\'s routing will break.',
    faqs: [
      { q: 'Is OpenRouter down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors OpenRouter every 5 minutes and shows real-time operational status.' },
      { q: 'Why is OpenRouter not working?', a: 'OpenRouter may be experiencing gateway issues or its upstream model providers may be having outages. Check this page and the AIWatch dashboard to see which underlying providers are affected.' },
      { q: 'What can I use instead of OpenRouter?', a: substitutesAnswer('openrouter', 'OpenRouter') },
      { q: 'How do I check OpenRouter status?', a: 'You can check OpenRouter status on this page, on the official OpenRouter status page at status.openrouter.ai, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  'kilo-gateway': {
    displayName: 'Kilo AI Gateway',
    description: 'Kilo AI Gateway is Kilo\'s hosted model router: one OpenAI-compatible API at ai-gateway.kilo.ai and one API key for hundreds of models from providers such as Anthropic, OpenAI, Google and Mistral. It also accepts your own provider keys (BYOK).',
    insight: 'Kilo\'s status page also covers the Kilo website, Kilo Cloud Platform (app.kilo.ai), KiloClaw and Kilo Bot. AIWatch follows the page\'s Kilo AI Gateway component and the incidents filed on the gateway; an incident tagged only to Kilo Cloud Platform is shown for reference and not counted.',
    whenDown: 'When Kilo AI Gateway is down, applications that call models through ai-gateway.kilo.ai may get errors or slow responses. Kilo has also filed incidents where a single model or a single upstream provider was unavailable.',
    faqs: [
      { q: 'Is Kilo AI Gateway down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Kilo AI Gateway every 5 minutes via the Kilo status page and shows real-time operational status.' },
      { q: 'What can I use instead of Kilo AI Gateway?', a: substitutesAnswer('kilogateway', 'Kilo AI Gateway') },
      { q: 'Is Kilo AI Gateway the same as Kilo Code?', a: 'No. Kilo Code is Kilo\'s coding agent; Kilo AI Gateway is a model API any OpenAI-compatible client can call.' },
      { q: 'How do I check Kilo AI Gateway status?', a: 'You can check Kilo AI Gateway status on this page, on the official Kilo status page at status.kilo.ai, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  // Voice & Speech AI (#263)
  elevenlabs: {
    displayName: 'ElevenLabs',
    description: 'ElevenLabs provides text-to-speech, speech-to-text, and voice cloning APIs used in audiobooks, podcasts, conversational AI, and accessibility apps.',
    whenDown: 'When ElevenLabs is down, applications relying on text-to-speech generation, voice cloning, or conversational voice agents will fail. Audiobook pipelines, podcast generators, and voice-first apps lose their primary capability.',
    faqs: [
      { q: 'Is ElevenLabs down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors ElevenLabs every 5 minutes and shows real-time operational status.' },
      { q: 'Why is ElevenLabs voice generation failing?', a: 'ElevenLabs may be experiencing TTS API issues, capacity limits, or specific model unavailability. Check this page for active incidents.' },
      { q: 'What are alternatives to ElevenLabs?', a: 'For text-to-speech, Deepgram and Fish Audio are alternatives AIWatch also tracks. AIWatch shows current availability for each voice service.' },
      { q: 'How do I check ElevenLabs status?', a: 'You can check ElevenLabs status on this page, on the official ElevenLabs status page at status.elevenlabs.io, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  assemblyai: {
    displayName: 'AssemblyAI',
    description: 'AssemblyAI provides production-grade speech-to-text APIs with features like speaker diarization, sentiment analysis, and topic detection.',
    whenDown: 'When AssemblyAI is down, applications submitting transcription jobs (asynchronous or streaming) will fail. Meeting recorders, captioning services, and call analytics pipelines will queue or drop work.',
    faqs: [
      { q: 'Is AssemblyAI down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors AssemblyAI every 5 minutes and shows real-time operational status.' },
      { q: 'Why is AssemblyAI transcription failing?', a: 'AssemblyAI may be experiencing asynchronous or streaming API issues. Check this page for active incidents and the official status page for component-level detail.' },
      { q: 'What are alternatives to AssemblyAI?', a: 'For speech-to-text, Deepgram and Speechmatics are alternatives AIWatch also tracks. AIWatch shows current availability for each speech service.' },
      { q: 'How do I check AssemblyAI status?', a: 'You can check AssemblyAI status on this page, on the official AssemblyAI status page at status.assemblyai.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  deepgram: {
    displayName: 'Deepgram',
    description: 'Deepgram provides speech-to-text, text-to-speech, and voice agent APIs built for real-time use cases like voice agents and live transcription.',
    insight: 'AIWatch tracks Deepgram\'s overall API availability via probe-based health checks alongside official status.',
    whenDown: 'When Deepgram is down, applications using real-time transcription for voice agents, live captions, or contact center streaming will lose their core functionality. Batch transcription jobs may queue but live UX breaks immediately.',
    faqs: [
      { q: 'Is Deepgram down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Deepgram every 5 minutes and shows real-time operational status.' },
      { q: 'Why is Deepgram streaming not working?', a: 'Deepgram streaming may be affected by regional network issues or capacity constraints. Check this page for active incidents.' },
      { q: 'What are alternatives to Deepgram?', a: 'For speech-to-text, AssemblyAI and Speechmatics are alternatives; for text-to-speech, ElevenLabs and Fish Audio. AIWatch shows current availability for each.' },
      { q: 'How do I check Deepgram status?', a: 'You can check Deepgram status on this page, on the official Deepgram status page at status.deepgram.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  'fish-audio': {
    displayName: 'Fish Audio',
    description: 'Fish Audio provides text-to-speech, voice cloning, and speech-to-text APIs, served through its Platform API and Text-to-Speech API.',
    whenDown: 'When Fish Audio is down, text-to-speech generation and voice cloning requests fail, so voice agents, narration pipelines, and apps that synthesize speech on demand lose their audio output.',
    faqs: [
      { q: 'Is Fish Audio down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Fish Audio every 5 minutes and shows real-time operational status.' },
      { q: 'Why is Fish Audio text-to-speech failing?', a: 'Fish Audio lists each TTS model separately on its status page, so one model can be down while others work. Check this page for active incidents, then try another model or verify your API key and credit balance.' },
      { q: 'What are alternatives to Fish Audio?', a: 'For text-to-speech, ElevenLabs and Deepgram are alternatives AIWatch also tracks. AIWatch shows current availability for each voice service.' },
      { q: 'How do I check Fish Audio status?', a: 'You can check Fish Audio status on this page, on the official Fish Audio status page at status.fish.audio, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  speechmatics: {
    displayName: 'Speechmatics',
    description: 'Speechmatics provides speech-to-text through realtime and batch transcription APIs, with a text-to-speech API in preview, and also ships its engine for on-premises deployment.',
    insight: 'AIWatch tracks Speechmatics through its official status page, plus a probe of the batch jobs API.',
    whenDown: 'When Speechmatics is down, realtime transcription sessions and batch transcription jobs fail, so live captioning, voice agents, and transcription pipelines that depend on it stop producing text.',
    faqs: [
      { q: 'Is Speechmatics down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Speechmatics every 5 minutes and shows real-time operational status.' },
      { q: 'Why is Speechmatics transcription failing?', a: 'Speechmatics lists each batch region (EU, US, AU) and each realtime region (US, EU) separately on its status page, so one region can be affected while others work. Check this page for active incidents and the regional breakdown.' },
      { q: 'What are alternatives to Speechmatics?', a: 'For speech-to-text, AssemblyAI and Deepgram are alternatives AIWatch also tracks. AIWatch shows current availability for each speech service.' },
      { q: 'How do I check Speechmatics status?', a: 'You can check Speechmatics status on this page, on the official Speechmatics status page at status.speechmatics.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  // Inference & infrastructure (#263)
  huggingface: {
    displayName: 'Hugging Face',
    description: 'Hugging Face hosts an open-source AI model hub plus Inference Providers, Inference Endpoints, datasets, and Spaces (deployed apps).',
    insight: 'Hugging Face has multiple distinct services that can fail independently. Its status page does not list Inference Providers as a component, so an Inference Providers outage shows here only if Hugging Face posts an incident for it.',
    whenDown: 'When Hugging Face is down, apps loading models programmatically or using hosted inference endpoints will fail.',
    faqs: [
      { q: 'Is Hugging Face down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Hugging Face every 5 minutes and shows real-time operational status.' },
      { q: 'Why can\'t I download models from Hugging Face?', a: 'Model downloads use the Hub API which can fail independently of Inference. Check this page and the official status page for component-level detail.' },
      { q: 'What are alternatives to Hugging Face?', a: 'For inference, Replicate, Together AI, and Modal are alternatives. For model storage, models can be cached locally. AIWatch shows current availability across providers.' },
      { q: 'How do I check Hugging Face status?', a: 'You can check Hugging Face status on this page, on the official Hugging Face status page at status.huggingface.co, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  replicate: {
    displayName: 'Replicate',
    description: 'Replicate runs AI models via a simple HTTP API, billing most of them by the second of compute time.',
    insight: 'Replicate is now monitored through Cloudflare Status. AIWatch uses the exact Replicate component for its current health and only active or resolved incidents explicitly attached to that component; page-wide Cloudflare incidents and title matches are not attributed to Replicate. Cloudflare Status publishes no uptime data for this service, so AIWatch shows no uptime percentage for it.',
    whenDown: 'When Replicate is down, apps using its API for image generation, video synthesis, audio transcription, or custom model inference will fail.',
    faqs: [
      { q: 'Is Replicate down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Replicate every 5 minutes and shows real-time operational status.' },
      { q: 'Why is my Replicate prediction stuck?', a: 'Replicate predictions can queue during capacity spikes. Check this page for active platform incidents; if the platform is healthy, the issue may be specific to your chosen model.' },
      { q: 'What are alternatives to Replicate?', a: 'For image generation, Stability AI offers direct API access. For general inference, Modal is an alternative. AIWatch shows current availability.' },
      { q: 'How do I check Replicate status?', a: 'You can check Replicate status on this page, on Cloudflare Status, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  fal: {
    displayName: 'fal.ai',
    description: 'fal.ai is a serverless generative-media inference platform that runs image, video, audio, and 3D models over a single fast API. It is built for real-time creative tools where low-latency generation matters.',
    insight: 'fal runs its models on a shared serverless engine, so a single model can degrade without taking down the whole platform.',
    whenDown: 'When fal.ai is down, apps calling its inference API for image, video, audio, or 3D generation will see failed or queued requests. Real-time creative tools built on fal lose their generation backend until it recovers.',
    faqs: [
      { q: 'Is fal.ai down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors fal.ai every 5 minutes and shows real-time operational status.' },
      { q: 'Why is my fal.ai request slow or queued?', a: 'fal requests can queue during GPU capacity spikes. Check this page for active platform incidents; if the platform is healthy, the issue may be specific to the model you are calling.' },
      { q: 'What are alternatives to fal.ai?', a: 'For serverless model inference, Replicate and Modal are alternatives. AIWatch shows current availability across providers.' },
      { q: 'How do I check fal.ai status?', a: 'You can check fal.ai status on this page, on the official fal status page at status.fal.ai, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  pinecone: {
    displayName: 'Pinecone',
    description: 'Pinecone is a fully-managed vector database for production-grade similarity search and retrieval-augmented generation (RAG).',
    insight: 'Pinecone is region-specific — outages can affect specific environments (us-east-1, eu-west-1, etc.) without breaking the global platform.',
    whenDown: 'When Pinecone is down, applications relying on vector search for RAG, semantic search, or recommendations will fail. AI agents that depend on long-term memory or knowledge retrieval will lose context.',
    faqs: [
      { q: 'Is Pinecone down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Pinecone every 5 minutes and shows real-time operational status.' },
      { q: 'Why is Pinecone slow today?', a: 'Pinecone latency can be affected by region-specific issues, index size, or query patterns. Check this page for active incidents.' },
      { q: 'What are alternatives to Pinecone?', a: 'For vector search, turbopuffer is a managed vector database AIWatch also tracks. AIWatch shows current availability.' },
      { q: 'How do I check Pinecone status?', a: 'You can check Pinecone status on this page, on the official Pinecone status page at status.pinecone.io, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  turbopuffer: {
    displayName: 'turbopuffer',
    description: 'turbopuffer is a serverless vector and full-text search database built directly on object storage. It powers retrieval-augmented generation (RAG), semantic search, and AI agent memory.',
    insight: 'turbopuffer is region-specific — its status page lists each region (aws-us-east-1, gcp-us-central1, etc.) as its own component alongside an overall status, so an outage can affect one region without breaking the platform.',
    whenDown: 'When turbopuffer is down, applications relying on vector search for RAG, semantic search, or recommendations will fail. AI agents and code tools that depend on long-term memory or knowledge retrieval will lose context until service recovers.',
    faqs: [
      { q: 'Is turbopuffer down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors turbopuffer every 5 minutes and shows real-time operational status.' },
      { q: 'Why is turbopuffer slow today?', a: 'turbopuffer latency can be affected by region-specific issues, namespace size, or query patterns. Check this page for active incidents.' },
      { q: 'What are alternatives to turbopuffer?', a: 'For vector search, Pinecone is a fully-managed vector database AIWatch also tracks. AIWatch shows current availability.' },
      { q: 'How do I check turbopuffer status?', a: 'You can check turbopuffer status on this page, on the official turbopuffer status page at status.turbopuffer.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  stability: {
    displayName: 'Stability AI',
    description: 'Stability AI develops the Stable Diffusion family of image models and provides API access for image generation, editing, and upscaling.',
    whenDown: 'When Stability AI is down, apps generating images, doing image-to-image transformation, or upscaling will fail. Creative pipelines and design tools that integrate Stable Image API lose their generation capability.',
    faqs: [
      { q: 'Is Stability AI down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Stability AI every 5 minutes and shows real-time operational status.' },
      { q: 'Why is Stable Diffusion API failing?', a: 'Stability may be experiencing API capacity issues, specific model degradation, or upstream infrastructure issues. Check this page for active incidents.' },
      { q: 'What are alternatives to Stability AI?', a: 'For image generation, Replicate hosts FLUX and other image models, and OpenAI provides image generation via the API. AIWatch shows current availability.' },
      { q: 'How do I check Stability AI status?', a: 'You can check Stability status on this page, on the official Stability status page at status.stability.ai, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  flux: {
    displayName: 'Black Forest Labs (FLUX)',
    description: 'Black Forest Labs develops the FLUX family of generative models and provides API access at api.bfl.ai for image and video generation and editing.',
    whenDown: 'When FLUX is down, apps generating or editing images or video via api.bfl.ai will fail. Creative pipelines and design tools that integrate the FLUX API lose their generation capability until service recovers.',
    faqs: [
      { q: 'Is FLUX down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Black Forest Labs every 5 minutes and shows real-time operational status.' },
      { q: 'Why is the FLUX API failing?', a: 'Black Forest Labs may be experiencing high demand, specific model-tier degradation, or upstream infrastructure issues. Check this page for active incidents.' },
      { q: 'What are alternatives to FLUX?', a: 'For image generation, Stability AI provides the Stable Diffusion API, Replicate hosts FLUX and other image models, and OpenAI provides image generation via the API. AIWatch shows current availability.' },
      { q: 'How do I check Black Forest Labs status?', a: 'You can check FLUX status on this page, on the official Black Forest Labs status page at status.bfl.ml, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  voyageai: {
    displayName: 'Voyage AI',
    description: 'Voyage AI provides embedding and reranking APIs optimized for retrieval-augmented generation (RAG).',
    whenDown: 'When Voyage AI is down, RAG pipelines using its embeddings for search or reranking for relevance will degrade — searches may continue using stale embeddings but reranking quality will drop without the API.',
    faqs: [
      { q: 'Is Voyage AI down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Voyage AI every 5 minutes and shows real-time operational status.' },
      { q: 'How do I check Voyage AI status?', a: 'You can check Voyage status on this page, on the official MongoDB status page at status.mongodb.com, which lists the Voyage AI models, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What are alternatives to Voyage AI?', a: 'For embeddings and reranking, Jina AI and Cohere offer similar capabilities. OpenAI provides general-purpose embeddings as well. AIWatch shows current availability.' },
      { q: 'Does Voyage AI downtime affect RAG search?', a: 'Yes — both initial embedding and rerank steps depend on Voyage. Pipelines without cached embeddings or fallback rerankers will degrade. Check this page for current status.' },
    ],
  },
  jina: {
    displayName: 'Jina AI',
    description: 'Jina AI provides embedding and reranking APIs (jina-embeddings, jina-reranker) for retrieval-augmented generation (RAG) and semantic search, plus the Reader (r.jina.ai) and Search (s.jina.ai) endpoints.',
    insight: 'Jina AI posts an automated latency incident per model on its Atlassian status page.',
    whenDown: 'When Jina AI is down, RAG pipelines that embed queries or rerank results through its API will degrade — new documents cannot be indexed and search relevance drops until the API recovers.',
    faqs: [
      { q: 'Is Jina AI down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Jina AI every 5 minutes and shows real-time operational status.' },
      { q: 'How do I check Jina AI status?', a: 'You can check Jina AI status on this page, on the official Jina AI status page at status.jina.ai, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What are alternatives to Jina AI?', a: 'For embeddings and reranking, Voyage AI and Cohere offer similar capabilities. OpenAI provides general-purpose embeddings as well. AIWatch shows current availability.' },
      { q: 'Why is no alternative suggested during some Jina AI outages?', a: 'During a Jina AI outage, AIWatch suggests Voyage AI only when a text-embedding or reranker model is affected. An outage of any other Jina AI component is shown on this page without a suggestion.' },
    ],
  },
  modal: {
    displayName: 'Modal',
    description: 'Modal is a serverless cloud platform for running Python AI workloads, training jobs, and custom inference endpoints.',
    whenDown: 'When Modal is down, scheduled jobs won\'t fire, deployed inference endpoints will return errors, and new code deployments will fail. Apps relying on Modal for batch ML inference or training pipelines lose execution capability.',
    faqs: [
      { q: 'Is Modal down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Modal every 5 minutes and shows real-time operational status.' },
      { q: 'Why is my Modal function failing?', a: 'Function-level failures may not show as platform incidents. Check this page for platform status, and the official Modal logs for function-specific issues.' },
      { q: 'What are alternatives to Modal?', a: 'For serverless ML, Replicate and Hugging Face Spaces are alternatives. AIWatch shows current availability across inference providers.' },
      { q: 'How do I check Modal status?', a: 'You can check Modal status on this page, on the official Modal status page at status.modal.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  tavily: {
    displayName: 'Tavily',
    description: 'Tavily provides a web search API built for AI agents and LLM applications, with Search, Extract, Crawl, Map and Research endpoints and a hosted MCP server.',
    whenDown: 'When Tavily is down, agents and RAG pipelines that ground answers in live web results lose their search step — tool calls return errors, so answers fall back to the model\'s own knowledge or fail outright until the API recovers.',
    faqs: [
      { q: 'Is Tavily down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Tavily every 5 minutes and shows real-time operational status.' },
      { q: 'Is the Tavily MCP server covered?', a: 'Yes — this page tracks both the Tavily API and the hosted Tavily MCP server, the two components on Tavily\'s status page that developers call directly.' },
      { q: 'What are alternatives to Tavily?', a: 'For web search and page extraction, Firecrawl offers search, scrape and crawl endpoints. AIWatch shows current availability.' },
      { q: 'How do I check Tavily status?', a: 'You can check Tavily status on this page, on the official Tavily status page at status.tavily.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  firecrawl: {
    displayName: 'Firecrawl',
    description: 'Firecrawl provides an API that turns websites into LLM-ready data, with scrape, crawl, map, search and extract endpoints.',
    whenDown: 'When Firecrawl is down, scrape and crawl jobs fail or stall, so ingestion pipelines stop picking up new pages and agents that read the web through it lose that step until the API recovers.',
    faqs: [
      { q: 'Is Firecrawl down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Firecrawl every 5 minutes and shows real-time operational status.' },
      { q: 'Why is Firecrawl /scrape timing out?', a: 'Firecrawl posts /scrape timeouts and latency degradation as incidents on its status page, so check this page for an active one first. If none is open, the slowness may come from the site you are scraping.' },
      { q: 'What are alternatives to Firecrawl?', a: 'For web search and page extraction, Tavily offers search, extract and crawl endpoints. AIWatch shows current availability.' },
      { q: 'How do I check Firecrawl status?', a: 'You can check Firecrawl status on this page, on the official Firecrawl status page at status.firecrawl.dev, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  langchain: {
    displayName: 'LangChain (LangSmith)',
    description: 'LangSmith is LangChain\'s hosted observability, evaluation, and prompt-management platform for LLM applications and agents. Developers use it to trace runs, debug chains, evaluate prompts, and monitor agents in production.',
    whenDown: 'When LangSmith is down, trace ingestion stalls so production runs stop appearing in dashboards, evaluations and prompt experiments fail to record, and teams lose live observability into their agents — though the underlying LLM calls themselves can keep working.',
    faqs: [
      { q: 'Is LangChain down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors LangSmith every 5 minutes and shows real-time operational status.' },
      { q: 'Is LangChain the same as LangSmith?', a: 'LangChain is the open-source framework; LangSmith is LangChain\'s hosted observability and evaluation platform with its own status page. This page tracks the LangSmith platform.' },
      { q: 'Why are my LangSmith traces not showing up?', a: 'Missing traces can indicate a run-ingestion incident even when the app loads. Check this page for active ingestion incidents, then verify your API key and project configuration.' },
      { q: 'What are alternatives to LangSmith?', a: 'For LLM observability, Langfuse and Helicone are alternatives. AIWatch shows current availability across the AI stack.' },
      { q: 'How do I check LangSmith status?', a: 'You can check status on this page, on the official LangSmith status page at status.smith.langchain.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  helicone: {
    displayName: 'Helicone',
    description: 'Helicone is an open-source LLM observability and gateway platform. Developers route LLM requests through it to log, monitor, cache, and analyze usage, latency, and cost across providers.',
    whenDown: 'When Helicone is down, requests proxied through its gateway can fail or stall, and logging/analytics ingestion stops — so teams lose live observability into their LLM traffic, and a hard gateway outage can break the request path itself if not bypassed.',
    faqs: [
      { q: 'Is Helicone down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Helicone every 5 minutes and shows real-time operational status.' },
      { q: 'Why are my Helicone logs not appearing?', a: 'Missing logs can indicate a logging-pipeline incident even when the app loads. Check this page for active incidents, then verify your API key and integration.' },
      { q: 'What are alternatives to Helicone?', a: 'For LLM observability, LangSmith and Langfuse are alternatives. AIWatch shows current availability across the AI stack.' },
      { q: 'How do I check Helicone status?', a: 'You can check status on this page, on the official Helicone status page at status.helicone.ai, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  langfuse: {
    displayName: 'Langfuse',
    description: 'Langfuse is an open-source LLM engineering platform for tracing, evaluation, prompt management, and metrics. Developers use it to debug and monitor LLM applications and agents in production.',
    whenDown: 'When Langfuse is down, trace ingestion stalls so runs stop appearing, prompt and evaluation workflows fail to record, and teams lose live observability into their LLM apps — though the underlying LLM calls can keep working.',
    faqs: [
      { q: 'Is Langfuse down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Langfuse every 5 minutes and shows real-time operational status.' },
      { q: 'Why are my Langfuse traces not showing up?', a: 'Missing traces can indicate an ingestion incident even when the app loads. Check this page for active incidents, then verify your API keys and SDK configuration.' },
      { q: 'What are alternatives to Langfuse?', a: 'For LLM observability, LangSmith and Helicone are alternatives. AIWatch shows current availability across the AI stack.' },
      { q: 'How do I check Langfuse status?', a: 'You can check status on this page, on the official Langfuse status page at status.langfuse.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  runway: {
    displayName: 'Runway',
    description: 'Runway is a hosted generative-video AI platform used to generate and edit video from text and image prompts. Developers reach it through the web app and its API.',
    whenDown: 'When Runway is down, video-generation jobs queue or fail, the editor stops rendering, and API requests return errors — so production pipelines that depend on generated video stall until it recovers.',
    faqs: [
      { q: 'Is Runway down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Runway every 5 minutes and shows real-time operational status.' },
      { q: 'Why are my Runway video generations failing?', a: 'Failed or stuck generations can indicate a Public API or Backend incident even when the app loads. Check this page for active incidents, then verify your API key and credit balance.' },
      { q: 'What are alternatives to Runway?', a: 'For generative video, Luma Dream Machine is an alternative; for image generation, Stability AI and Replicate. AIWatch shows current availability across the AI stack.' },
      { q: 'How do I check Runway status?', a: 'You can check status on this page, on the official Runway status page at status.runwayml.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  luma: {
    displayName: 'Luma (Dream Machine)',
    description: 'Luma AI\'s Dream Machine is a generative-video AI that creates and extends video from text and image prompts, via the web app and Luma\'s API.',
    whenDown: 'When Luma is down, Dream Machine generations queue or fail and the editor stops rendering, so production pipelines that depend on Luma-generated video stall until it recovers.',
    faqs: [
      { q: 'Is Luma down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Luma (Dream Machine) every 5 minutes and shows real-time operational status.' },
      { q: 'Is Luma the same as Dream Machine?', a: 'Dream Machine is Luma AI\'s video-generation product. This page tracks the Luma / Dream Machine status.' },
      { q: 'Why are my Dream Machine video generations failing?', a: 'Failed or stuck generations can indicate an API or model incident even when the app loads. Check this page for active incidents, then verify your API key and credit balance.' },
      { q: 'What are alternatives to Luma?', a: 'For generative video, Runway is an alternative AIWatch also tracks. AIWatch shows current availability across the AI stack.' },
      { q: 'How do I check Luma / Dream Machine status?', a: 'You can check status on this page, on the official Luma status page at status.lumalabs.ai, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  // AI apps (#263)
  // DeepSeek App (#619) — the consumer chat app (chat.deepseek.com + the "DeepSeek - AI Assistant"
  // mobile app), distinct from the 'deepseek' (DeepSeek API) page for developers.
  'deepseek-app': {
    displayName: 'DeepSeek App',
    description: 'DeepSeek App is DeepSeek\'s consumer AI assistant — the chat experience at chat.deepseek.com and the "DeepSeek - AI Assistant" mobile apps on iOS and Android. It is distinct from the DeepSeek API used by developers; AIWatch tracks the consumer chat surface here and the API separately.',
    whenDown: 'When the DeepSeek App is down, users cannot start or continue conversations on the web chat or mobile apps. The DeepSeek API is often affected by the same incident, since DeepSeek files many outages against both Web and API; check the DeepSeek API page as well.',
    faqs: [
      { q: 'Is the DeepSeek App down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors the DeepSeek App every 5 minutes and shows real-time operational status from DeepSeek\'s official status feed.' },
      { q: 'Is this the same as the DeepSeek API?', a: 'No. This page tracks the consumer chat app (chat.deepseek.com and the mobile apps). The developer API has its own page — AIWatch monitors the two surfaces separately because they can fail independently.' },
      { q: 'Why is the DeepSeek App not loading?', a: 'The DeepSeek App may be experiencing high traffic, a backend incident, or maintenance. Check this page for current status and recent incident history.' },
      { q: 'What are alternatives to the DeepSeek App?', a: 'When the DeepSeek App is down, ChatGPT, claude.ai, or Grok are other AI chat apps that AIWatch monitors. AIWatch shows which AI chat services are currently operational.' },
    ],
  },
  // #1731 — Kimi consumer app, the api-vs-app split mirror of 'kimi' above.
  'kimi-app': {
    displayName: 'Kimi App',
    description: 'Kimi is the AI assistant from Moonshot AI, available at kimi.com and as mobile and desktop apps. This page tracks the consumer app; the Kimi API for developers is monitored separately.',
    whenDown: 'When the Kimi app is down, chat, search, file uploads, or sign-in at kimi.com and in the Kimi apps may fail. Apps built on the Kimi API are tracked on a separate page.',
    faqs: [
      { q: 'Is Kimi down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors the Kimi app every 5 minutes and shows real-time operational status.' },
      { q: 'Why does Kimi show frequent short incidents?', a: 'Moonshot\'s status page opens an incident for short error spikes on individual components, such as search. This page\'s status follows the worst of the app\'s components, and those incidents also count in the Incidents part of the AIWatch Score.' },
      { q: 'Does a Kimi app outage affect the Kimi API?', a: 'Not necessarily. Moonshot\'s status page lists the API under separate components, and the Kimi API has its own page on AIWatch.' },
      { q: 'What are alternatives to Kimi?', a: 'ChatGPT, claude.ai, and DeepSeek App are other AI apps AIWatch tracks. AIWatch shows current availability for each.' },
      { q: 'How do I check Kimi status?', a: 'You can check Kimi status on this page, on the official Moonshot status page at status.moonshot.cn, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  // #1837 — sources: x.ai/bot/guides/grok-bot-101 (product, cloud computer, phone + desktop, Cursor
  // connection) and the `grokbot` config (Cursor's status page, Grok Bot component, no uptime, no probe).
  'grok-bot': {
    displayName: 'Grok Bot',
    description: 'Grok Bot is SpaceXSI\'s personal assistant agent. Each bot has its own computer in the cloud, which users reach from their phone or desktop. It is a separate product from the Grok chat app and from Grok Build (Cursor).',
    insight: 'Grok Bot is listed as a component on Grok Build (Cursor)\'s status page (status.cursor.com, which now redirects to status.x.ai). AIWatch reads the Grok Bot component and its incidents from that page.',
    whenDown: 'When Grok Bot is down, bots may respond slowly or not at all, routines may not run, and bot computers may be unreachable or fail to reset.',
    faqs: [
      { q: 'Is Grok Bot down right now?', a: 'Check the live status indicator at the top of this page. AIWatch checks the Grok Bot component on the official status page every 5 minutes.' },
      { q: 'Is this the same as Grok?', a: 'No. Grok is the chat app on grok.com, mobile and X, and has its own page on AIWatch. Grok Bot is an agent with its own cloud computer, tracked on this page.' },
      { q: 'What are alternatives to Grok Bot?', a: 'ChatGPT and claude.ai are other AI apps AIWatch tracks. AIWatch shows current availability for each.' },
      { q: 'How do I check Grok Bot status?', a: 'You can check Grok Bot status on this page, on the official status page at status.x.ai, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  // Coding agents (#294) — "OpenAI Codex" on this page means the current coding
  // agent product, not the code-generation API OpenAI retired in 2023.
  codex: {
    displayName: 'Codex',
    description: 'Codex is OpenAI\'s coding agent, using frontier OpenAI models to plan and execute multi-step code changes.',
    insight: 'AIWatch tracks Codex independently of ChatGPT and the OpenAI API, so an incident\'s impact scope is visible per surface.',
    whenDown: 'When Codex is down, developers lose the coding agent — multi-step planning, file edits, and task execution all fail. The underlying OpenAI models may still be reachable via the API for other uses.',
    faqs: [
      { q: 'Is Codex down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Codex every 5 minutes across its published surfaces and shows real-time operational status.' },
      { q: 'Is this the old Codex code-generation API?', a: 'No. This page tracks the current OpenAI Codex coding agent. The older code-generation API was retired in 2023 and is not what AIWatch monitors here.' },
      { q: 'Why is Codex not working?', a: 'If this page shows an open incident, the problem is on OpenAI\'s side.' },
      { q: 'What are alternatives to Codex?', a: 'When Codex is down, Claude Code, GitHub Copilot, Grok Build (Cursor), or Windsurf (Devin Desktop) are alternative coding agents. AIWatch shows which are currently operational.' },
    ],
  },
  // #2175 — sources: docs.lovable.dev/introduction/welcome (product), read 2026-12-11, and
  // status.lovable.dev (components and outage windows), read 2026-12-24.
  lovable: {
    displayName: 'Lovable',
    description: 'Lovable is a development platform for building and deploying web applications from natural-language prompts. Its status page lists chat, app hosting, a built-in backend, an API, an MCP server, and desktop and mobile apps.',
    insight: 'AIWatch computes Lovable\'s uptime from the outage times on its status page. This page\'s status follows the worst of the components Lovable lists there, except Credits and billing.',
    whenDown: 'When Lovable is down, building and editing apps may fail. Lovable lists hosting for published apps and preview links as their own components, so a problem with chat or building does not necessarily affect a site that is already published.',
    faqs: [
      { q: 'Is Lovable down right now?', a: 'Check the live status indicator at the top of this page. AIWatch checks Lovable\'s official status page every 5 minutes.' },
      { q: 'Are my published Lovable sites down too?', a: 'Not necessarily. Lovable\'s status page lists Hosting, which covers published apps, separately from Chat, where apps are built, so check which component the incident names.' },
      { q: 'What are alternatives to Lovable?', a: 'v0 and AI Studio are the other AI app builders AIWatch monitors. AIWatch shows their current availability.' },
      { q: 'How do I check Lovable status?', a: 'You can check Lovable status on this page, on the official status page at status.lovable.dev, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  // #2175 — sources: v0.app/docs (product) and v0-status.com (components), read 2026-12-11.
  v0: {
    displayName: 'v0',
    description: 'v0 is Vercel\'s AI agent for creating code and full-stack apps from prompts. Its status page lists the website, an iOS app, and the v0 Platform API.',
    insight: 'AIWatch reads v0\'s own status page at v0-status.com (status.v0.dev redirects there) and counts its three components: Website, Platform API and iOS App.',
    whenDown: 'When v0 is down, creating or editing apps in v0 may fail, and integrations that call the v0 Platform API may return errors.',
    faqs: [
      { q: 'Is v0 down right now?', a: 'Check the live status indicator at the top of this page. AIWatch checks v0\'s official status page every 5 minutes.' },
      { q: 'Is a v0 outage the same as a Vercel outage?', a: 'Not necessarily. v0 has its own status page, separate from Vercel\'s, and this page follows v0\'s.' },
      { q: 'What are alternatives to v0?', a: 'Lovable and AI Studio are the other AI app builders AIWatch monitors. AIWatch shows their current availability.' },
      { q: 'How do I check v0 status?', a: 'You can check v0 status on this page, on the official status page at v0-status.com, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  // #2179 — sources: ai.google.dev/gemini-api/docs/aistudio-build-mode (product) and the AI Studio status
  // feed behind aistudio.google.com/status (incidents), read 2026-12-14.
  'ai-studio': {
    displayName: 'AI Studio',
    description: 'Google AI Studio is Google\'s web app for working with Gemini models. Its Build mode creates web apps and native Android apps from natural-language prompts.',
    insight: 'AIWatch reads the AI Studio status feed at aistudio.google.com/status and lists the incidents Google files under its Google AI Studio component, such as Build, billing and API keys. The feed publishes no uptime figure, so AIWatch shows none for it.',
    whenDown: 'When AI Studio is down, the web app, its Build mode, or its billing and API key pages may fail. Gemini API incidents have their own page; an incident Google files for both appears on both.',
    faqs: [
      { q: 'Is AI Studio down right now?', a: 'Check the live status indicator at the top of this page. AIWatch checks the AI Studio status feed every 5 minutes.' },
      { q: 'Does this page cover the Gemini API?', a: 'Only incidents Google also files under AI Studio. Gemini API incidents are on the Gemini API page.' },
      { q: 'What are alternatives to AI Studio?', a: 'Lovable and v0 are the other AI app builders AIWatch monitors. AIWatch shows their current availability.' },
      { q: 'How do I check AI Studio status?', a: 'You can check it on this page, on the official status page at aistudio.google.com/status, or on the AIWatch dashboard at ai-watch.dev.' },
    ],
  },
  twelvelabs: {
    displayName: 'Twelve Labs',
    description: 'Twelve Labs is a video understanding AI platform that provides search, embed, and analyze capabilities over video using the Marengo and Pegasus foundation models. It enables developers to build applications that can search within videos, generate embeddings, and analyze video content.',
    insight: 'Twelve Labs is a video understanding API focused on search, embed, and analyze workflows — not video generation. It uses an Atlassian Statuspage (status.twelvelabs.io).',
    whenDown: 'When Twelve Labs API is down, applications relying on video search, embedding, or analysis capabilities will be unable to process video content. Video indexing tasks and search queries will fail or timeout.',
    outageFrequencyFaq: 'How often does Twelve Labs go down?',
    faqs: [
      { q: 'Is Twelve Labs API down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Twelve Labs every 5 minutes and shows real-time operational status, uptime percentage, and recent incidents.' },
      { q: 'How do I check Twelve Labs status?', a: 'You can check Twelve Labs status on this page (updated every 5 minutes), on the official status page at status.twelvelabs.io, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What should I do when Twelve Labs API is down?', a: 'If Twelve Labs is experiencing downtime, consider checking the official status page for updates. For video understanding workflows, you may need to wait for the service to recover or implement retry logic with exponential backoff.' },
      { q: 'Does Twelve Labs generate video?', a: 'No. Twelve Labs is a video understanding API for searching, embedding, and analyzing existing video.' },
    ],
  },
  lyceum: {
    displayName: 'Lyceum',
    description: 'Lyceum is an inference provider for open-source models. Its site describes running them through one API billed per token, and on dedicated GPUs as usage grows.',
    insight: 'Lyceum publishes its status on an Instatus page, which AIWatch reads for uptime and incidents. AIWatch counts its two API components, Serverless Inference API and API Gateway.',
    whenDown: 'When the Lyceum inference API is down, requests to its models fail or time out. If your application depends on Lyceum, check which of the counted components is affected on this page before changing anything.',
    faqs: [
      { q: 'Is Lyceum down right now?', a: 'Check the live status indicator at the top of this page. AIWatch monitors Lyceum every 5 minutes and shows real-time operational status, uptime percentage, and recent incidents.' },
      { q: 'How do I check Lyceum status?', a: 'You can check Lyceum status on this page (updated every 5 minutes), on the official status page at status.lyceum.technology, or on the AIWatch dashboard at ai-watch.dev.' },
      { q: 'What should I do when Lyceum is down?', a: 'If Lyceum is experiencing downtime, check the official status page for updates. For production workloads, retry with exponential backoff and keep a second inference provider configured.' },
      { q: 'What can I use instead of Lyceum?', a: substitutesAnswer('lyceum', 'Lyceum') },
      { q: 'Which Lyceum components does AIWatch count?', a: 'Two: Serverless Inference API and API Gateway. Model Inference, which reports Lyceum\'s own test requests to individual models, is not counted, so failures limited to some models may not appear here. The dashboard, website and docs are not counted either.' },
    ],
  },
}

export function getSEOContent(slug: string): ServiceSEO | null {
  return SEO_CONTENT[slug] ?? null
}

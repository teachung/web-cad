import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModel } from 'ai'

import type { AcApLlmSettings } from '../storage/AcApLlmConfigStore.js'
import { ACAP_LLM_ANTHROPIC_BROWSER_ACCESS_HEADER } from './anthropicBrowserAccess.js'
import { acapLlmResolveHttpTransport } from './httpTransport.js'
import { acapLlmNormalizeBaseUrl } from './normalizeLlmBaseUrl.js'
import { acapLlmCreateOpenAiCompatibleFetch } from './openAiCompatibleFetch.js'
import {
  ACAP_LLM_POE_FEATURE_HEADER,
  acapLlmIsPoeEndpoint,
  acapLlmResolvePoeBaseUrl
} from './poeSupport.js'

/**
 * Instantiates an AI SDK language model from resolved LLM settings.
 *
 * Selects the Anthropic Messages, OpenAI Responses or OpenAI Chat Completions
 * implementation based on {@link AcApLlmSettings.protocol}.
 *
 * @param settings - Provider, protocol, API key, base URL, and model id.
 * @returns A configured {@link LanguageModel}.
 * @throws When {@link AcApLlmSettings.apiKey} is empty.
 */
export function acapLlmCreateModel(settings: AcApLlmSettings): LanguageModel {
  if (!settings.apiKey.trim()) {
    throw new Error(
      'API key is required. Run LLMSETTINGS to configure a model.'
    )
  }

  const normalizedBaseUrl = acapLlmNormalizeBaseUrl(settings.baseUrl)
  const isPoe = acapLlmIsPoeEndpoint(settings.provider, normalizedBaseUrl)
  const baseURL = isPoe
    ? acapLlmResolvePoeBaseUrl(normalizedBaseUrl)
    : normalizedBaseUrl
  const fetchImpl = acapLlmResolveHttpTransport()

  if (settings.protocol === 'anthropic-messages') {
    const anthropic = createAnthropic({
      apiKey: settings.apiKey,
      baseURL,
      fetch: fetchImpl,
      headers: ACAP_LLM_ANTHROPIC_BROWSER_ACCESS_HEADER
    })
    return anthropic(settings.model)
  }

  if (settings.protocol === 'openai-responses') {
    const openai = createOpenAI({
      apiKey: settings.apiKey,
      baseURL,
      fetch: fetchImpl
    })
    return openai.responses(settings.model)
  }

  if (settings.kind === 'builtin' && settings.provider === 'openai') {
    const openai = createOpenAI({
      apiKey: settings.apiKey,
      baseURL,
      fetch: fetchImpl
    })
    return openai.chat(settings.model)
  }

  // DeepSeek text API, DeepSeek VL, Poe, and other OpenAI-compatible endpoints
  // use /chat/completions and reject the `developer` role that AI SDK 5 may emit.
  const openai = createOpenAI({
    apiKey: settings.apiKey,
    baseURL,
    fetch: acapLlmCreateOpenAiCompatibleFetch(fetchImpl),
    ...(isPoe ? { headers: ACAP_LLM_POE_FEATURE_HEADER } : {})
  })
  return openai.chat(settings.model)
}

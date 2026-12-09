import { acapLlmCreateModel } from '../src/model/AcApLlmModelFactory'
import { acapLlmSetHttpTransport } from '../src/model/httpTransport'
import {
  ACAP_LLM_POE_FEATURE_HEADER,
  acapLlmIsPoeEndpoint
} from '../src/model/poeSupport'
import {
  ACAP_LLM_BUILTIN_PROVIDER_IDS,
  ACAP_LLM_BUILTIN_PROVIDERS
} from '../src/storage/AcApLlmModelCatalog'

describe('Poe provider support', () => {
  afterEach(() => acapLlmSetHttpTransport(undefined))

  it('registers Poe as a built-in OpenAI-compatible provider', () => {
    expect(ACAP_LLM_BUILTIN_PROVIDER_IDS).toContain('poe')
    expect(ACAP_LLM_BUILTIN_PROVIDERS.poe.protocol).toBe('openai-chat')
    expect(ACAP_LLM_BUILTIN_PROVIDERS.poe.baseUrl).toBe(
      'https://api.poe.com/v1'
    )
    expect(ACAP_LLM_BUILTIN_PROVIDERS.poe.models.length).toBeGreaterThan(0)
  })

  it('detects Poe endpoints by provider id, api.poe.com host, or /api/poe proxy', () => {
    expect(acapLlmIsPoeEndpoint('poe', 'https://custom.example/v1')).toBe(true)
    expect(acapLlmIsPoeEndpoint('custom', 'https://api.poe.com/v1')).toBe(true)
    expect(acapLlmIsPoeEndpoint('custom', '/api/poe')).toBe(true)
    expect(
      acapLlmIsPoeEndpoint('custom', 'https://my-app.vercel.app/api/poe')
    ).toBe(true)
    expect(acapLlmIsPoeEndpoint('deepseek', 'https://api.deepseek.com/v1')).toBe(
      false
    )
  })

  it('sends poe-feature: chat-completions-strict header for Poe chat requests', async () => {
    const capturedHeaders: Record<string, string>[] = []
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const record: Record<string, string> = {}
      headers.forEach((value, key) => {
        record[key.toLowerCase()] = value
      })
      capturedHeaders.push(record)

      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1700000000,
          model: 'Claude-Sonnet-4.6',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' }
        }
      )
    })

    acapLlmSetHttpTransport(fetchMock as unknown as typeof fetch)

    const model = acapLlmCreateModel({
      provider: 'poe',
      kind: 'builtin',
      protocol: 'openai-chat',
      apiKey: 'poe-test-key',
      baseUrl: 'https://api.poe.com/v1',
      model: 'Claude-Sonnet-4.6'
    })

    if (typeof model === 'string') {
      throw new Error('Expected LanguageModelV2/V3 object')
    }

    await model.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello' }]
        }
      ]
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(capturedHeaders[0]['poe-feature']).toBe(
      ACAP_LLM_POE_FEATURE_HEADER['poe-feature']
    )
    expect(capturedHeaders[0]['poe-feature']).toBe('chat-completions-strict')
  })
})

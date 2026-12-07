import type {} from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-custom-instruction': {
      readonly kind: 'dsh-custom-instruction'
      readonly ownerSessionId: string
      readonly action: 'apply' | 'revoke' | 'fork-revoke'
      readonly ruleKey: string
      readonly ruleType?: 'session' | 'model'
      readonly revision: string
      readonly provider?: string
      readonly model?: string
      readonly targetMessageId?: string
    }
  }
}

export {}

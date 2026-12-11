import OpenAICompatible, { type OpenAICompatibleSettings } from '../../../models/openai-compatible'
import type { ModelDependencies } from '../../../types/adapters'
import { normalizeOpenAIApiHostAndPath } from '../../../utils/llm_utils'

export default class LMStudio extends OpenAICompatible {
  public name = 'LM Studio'

  constructor(options: OpenAICompatibleSettings, dependencies: ModelDependencies) {
    const apiHost = normalizeOpenAIApiHostAndPath({ apiHost: options.apiHost }).apiHost
    super({ ...options, apiHost }, dependencies)
  }
}

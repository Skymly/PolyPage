import { validTextConfiguration } from '../shared/providerValidation';
import type { Settings } from '../shared/types';
import { buildFailoverChain } from '../translation/context';

/** A non-native configuration error ends pipeline failover. Checking only
 * a later usable candidate could still strand an uploaded transcription. */
export function asrTextError(settings: Settings, supportsText?: boolean): string | undefined {
  if (supportsText !== false) return;
  const candidate = buildFailoverChain(settings, settings.activeProviderId)
    .map(id => settings.providers.find(p => p.id === id))
    .find(p => p && p.type !== 'native-host');
  if (!candidate || !validTextConfiguration(candidate)) {
    return '当前网关后端只支持转写，请检查首个备用文本翻译服务的地址、模型和必填密钥。音频尚未上传。';
  }
}

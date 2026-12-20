export function firefoxProbeFailure(probe, expectedTranslation) {
  if (probe?.error) return probe.error;
  const status = probe?.status;
  if (status?.installed === false) {
    return status.reason || status.error || 'connectNative failed; treated as not installed';
  }
  if (status?.installed !== true || status.protocol !== 2) {
    return 'host-status did not report protocol 2; failover path remains available';
  }
  const text = probe.translate?.results?.fx1;
  if (probe.translate?.actualProviderId && probe.translate.actualProviderId !== 'fx-native') {
    return 'fx1 was served by a fallback provider';
  }
  if (typeof text !== 'string' || !text.trim() || Object.keys(probe.translate?.errors ?? {}).length > 0) {
    return 'native-host translate did not return a successful fx1 result';
  }
  if (expectedTranslation !== undefined && text !== expectedTranslation) {
    return 'native-host fx1 translation did not match the fixture';
  }
  return null;
}

export function firefoxExitCode(result, expectedTranslation) {
  if (!result.addonLoaded || result.failed) return 1;
  if (result.timedOut || result.degraded) return 3;
  return firefoxProbeFailure({ status: result.hostStatus, translate: result.translate }, expectedTranslation) ? 3 : 0;
}

export function verifiedFallback(probe, count) {
  return probe?.status?.installed === false && probe.translate?.actualProviderId === 'fx-fallback' &&
    probe.translate.results?.fx1 === 'Firefox loopback fallback.' && count === 1 &&
    !Object.keys(probe.translate.errors ?? {}).length &&
    !!probe.reason && probe.reason.includes('未检测到网关') && !!probe.compat;
}

export function verifiedNativeFixture(probe, expected, { nativeRequests, fallbackRequests, logged }) {
  return firefoxProbeFailure(probe, expected) === null &&
    probe.status.browser === 'firefox' && probe.reason?.includes('protocol 2') === true &&
    probe.compat?.includes('ping 成功') === true &&
    nativeRequests === 1 && fallbackRequests === 0 && logged === true;
}

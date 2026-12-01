export class ProviderError extends Error {
  constructor(kind, httpStatus) {
    super(kind);
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
}

export function providerHint(kind, status) {
  if (kind === 'http') {
    if (status === 401 || status === 403) return 'Check API key and permissions';
    if (status === 404 || status === 405) return 'Check endpoint path, HTTP method, and model name';
    if (status === 429) return 'Rate limited or quota exceeded';
    if (status >= 500) return 'Upstream service returned a server error';
    return 'Check request payload and service protocol';
  }
  return {
    timeout: 'Request timed out; check service load or *_TIMEOUT_MS',
    protocol: 'Response did not match the configured protocol',
    upstream: 'Upstream reported an in-stream error',
    network: 'Connection or stream read failed; check endpoint URL and network',
    empty: 'Upstream returned no usable audio samples or text',
    limit: 'Response exceeded gateway safety limits',
    unreachable: 'Breeze TTS is unreachable; check BREEZE_URL host and port',
    probe_timeout: 'TCP probe timed out after 4s; check Breeze TTS availability',
    invalid_request: 'Check registered voice ID and multipart form parameters',
    voice_not_found: 'BREEZE_VOICE not found on Breeze TTS server',
    busy: 'Breeze TTS synthesis slot busy; reduce TTS_PREFETCH to 1 or retry',
    non_audio_json: 'TTS endpoint returned JSON instead of audio; check BREEZE_URL',
    compressed_audio: 'Breeze adapter expects PCM/WAV; configure uncompressed output',
    non_audio: 'TTS endpoint returned non-audio content',
    stt_worker: 'Local STT worker failed to start or exited unexpectedly',
    stt_recognizer: 'Local STT worker failed to recognize this audio segment',
    stt_temp: 'Failed to write or clean up temporary WAV file',
  }[kind] || 'Check provider configuration';
}

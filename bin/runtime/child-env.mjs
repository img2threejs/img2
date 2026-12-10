// Common identity/platform/TLS environment; the TypeSafe key is only for explicitly selected Jev invocations.
const JEV_KEY = 'TYPESAFE_API_KEY'
const PASS = new Set([
  'HOME', 'USER', 'LOGNAME', 'LANG', 'TERM', 'TMPDIR', 'TZ', 'NO_COLOR', 'PATH',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
])

export function childEnv(base, { jev = false } = {}) {
  const env = {}
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && (PASS.has(key) || /^LC_[A-Z_]+$/.test(key) || (jev && key === JEV_KEY))) env[key] = value
  }
  return env
}

// Tool launchers that need the user's broader environment still do not need Jev's key.
export function withoutJevKey(base = process.env) {
  if (!Object.hasOwn(base, JEV_KEY)) return base
  const env = { ...base }
  delete env[JEV_KEY]
  return env
}

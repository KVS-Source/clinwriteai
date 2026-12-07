// Re-export shim — the real logic now lives in resolve-api-key.ts.
// Kept so existing imports (`resolveAnthropicKey`) keep working while
// the rest of the system is migrated to `resolveApiKey(..., 'anthropic')`.

export { resolveAnthropicKey } from './resolve-api-key.js'
